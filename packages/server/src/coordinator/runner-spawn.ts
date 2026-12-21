// packages/server/src/coordinator/runner-spawn.ts
//
// NOT-1302: run Dealer attempts via leased Runner jobs behind a flag.
// NOT-1315: the flag now gates *remote access*, not local fallback. Attempts
// require the Runner: with `AGENT_DEALER_RUNNER_ENABLED=1` the developer /
// reviewer / operator `deps.spawn` seam submits a v1 Runner job; without it
// the dispatchers fail closed with a coded `runner_required` error and no
// local child is ever spawned (remote access stays OFF by default —
// NOT-1288's posture — but local worker execution no longer exists as a
// fallback). An enabled-but-unreachable Runner leaves the attempt queued /
// recoverable on its persisted job id (transient submit/poll retries below),
// never silently local.
//
// The job carries the temp-ref contract from NOT-1301: the disposable worker
// may write only `refs/heads/runner/<issue>/<attempt>` and return its exact
// HEAD; the coordinator imports and verifies that ref (fence, exact head,
// descendant-of-base) before advancing the real branch, and only the
// coordinator pushes/opens PRs. There is no local pid to poll (`onSpawn`
// never fires remotely) and no local log to tail: liveness is the Runner
// lease, and the transcript arrives as sequenced chunks behind a persisted
// cursor on the worker session, so a coordinator restart resumes the stream
// from the cursor without resubmitting the job or replaying chunks. While
// the Runner reports `queued` (waiting for capacity) the wait is unbounded —
// a dead/absent local pid is not evidence against a queued remote attempt.
// A lost Runner lease surfaces as a failed spawn and is recovered by the
// existing Dealer policy (work-item CAS + infra budget), exactly once.
// Cancellation (the attempt's AbortSignal) is forwarded to the Runner.
//
// Every signed-in runtime attempt goes through its permitted per-job
// profile: runtime/model/effort/policy/deckId come from the frozen profile
// snapshot the effect already passes to spawn, the Deck grant profile is
// `edit` for developer/operator and `readonly` for reviewer, and `repo`
// restricts the job's credentials to the attempt's repository. Local bearer
// material (the NOT-1338 scoped grant token, MCP env) is never put on the
// job: the Runner mints/adopts its own worker grant for the run.
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PermissionPolicy, ReasoningEffort, Runtime } from "@agent-dealer/shared";
import { getAgentDeckApiUrl } from "../adapters/agent-deck.js";
import { fetchDeckAllowed } from "../test-support/deck-isolation.js";
import { runnerAttemptRef } from "../adapters/git-worktree.js";
import {
  cleanupRunnerAttemptForCheckout,
  importRunnerAttemptForCheckout,
  type IssueRepoResolution,
} from "../adapters/managed-repo.js";
import {
  RUNNER_PLACEMENT_METADATA_KEY,
  RUNNER_REQUIRED_PLACEMENT,
  getWorkerSession,
  mergeSessionMetadata,
  recordRunnerQueuedAt,
} from "../repository/worker-sessions.js";
import { getIssue } from "../repository/issues.js";
import { appendWorkflowEvent, hasRunnerQueuedEvent } from "../repository/workflow-events.js";
import type {
  DeveloperSpawn,
  DeveloperSpawnInput,
  DeveloperSpawnResult,
  ReviewerSpawn,
} from "./spawn.js";
import type { DeckJobGrantProfile } from "../adapters/agent-deck-grant.js";

const runGit = promisify(execFile);

export const RUNNER_ENABLED_ENV = "AGENT_DEALER_RUNNER_ENABLED";

/** Remote placement is opt-in; anything but an explicit truthy value is off. */
export function isRemoteRunnerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[RUNNER_ENABLED_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/** NOT-1315: coded failure for an attempt dispatched with the Runner off. */
export const RUNNER_REQUIRED_CODE = "runner_required";

/**
 * NOT-1315: attempts require the Runner. Thrown before any child exists and
 * before any Runner contact when `AGENT_DEALER_RUNNER_ENABLED` is not an
 * explicit truthy value — the attempt stays queued/recoverable at Dealer
 * policy level instead of falling back to a local CLI spawn.
 */
export class RunnerRequiredError extends Error {
  readonly code = RUNNER_REQUIRED_CODE;
  constructor(
    message = `runner_required: attempts require the Runner (${RUNNER_ENABLED_ENV}=1); local worker execution was removed (NOT-1315)`
  ) {
    super(message);
    this.name = "RunnerRequiredError";
  }
}

/** Fail closed unless remote placement was explicitly enabled. */
export function assertRemoteRunnerEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (!isRemoteRunnerEnabled(env)) throw new RunnerRequiredError();
}

export type RunnerJobRole = "developer" | "reviewer" | "operator" | "verification";
export type RunnerJobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "lost"
  | "cancelled";

/** The v1 job submitted to the Runner. No env/secrets/bearer fields — ever. */
export interface RunnerJobV1 {
  version: 1;
  /** Deterministic per attempt (`dealer:<sessionId>`) so a resubmit dedupes. */
  jobId: string;
  issueId: string;
  /** Fence segment of the temp ref — the Dealer session id. */
  attemptId: string;
  role: RunnerJobRole;
  /** Attempt repo identity; the job's credentials are restricted to it. */
  repo: string;
  baseSha: string | null;
  /** `refs/heads/runner/<issue>/<attempt>` — the worker's only write. */
  ref: string;
  /** Coordinator-only publish target, carried for verification context. */
  realBranch: string | null;
  /** Agent runtime for attempt jobs; null for `verification` jobs, which run
   * shell commands directly (expectedSha/commands/weight below) — no CLI. */
  runtime: Runtime | null;
  model: string | null;
  effort: ReasoningEffort | null;
  permissionPolicy: PermissionPolicy;
  deckId: string | null;
  deckCorrelationId: string | null;
  deckGrantProfile: DeckJobGrantProfile;
  prompt: string;
  timeoutMs: number;
  /** Verification jobs only (NOT-1303): the exact SHA the commands must run —
   * and report — against. Equals baseSha; kept explicit so the executor's
   * contract does not depend on attempt-job semantics. */
  expectedSha?: string;
  /** Verification jobs only: the coordinator-decided command list. */
  commands?: string[];
  /** Verification jobs only: scheduling weight (one unit per command). */
  weight?: number;
}

export interface RunnerJobResult {
  ref: string;
  headSha: string;
  baseSha: string | null;
  exitCode: number;
  /** Verification jobs only (NOT-1303): one outcome per submitted command. */
  commands?: Array<{
    command: string;
    outcome: "passed" | "failed" | "unknown";
    detail?: string;
    artifacts?: string[];
  }>;
  /** Verification jobs only: artifacts the job produced (logs, reports). */
  artifacts?: string[];
}

export interface RunnerJobView {
  jobId: string;
  status: RunnerJobStatus;
  /** Last delivered event seq (the resume cursor). */
  cursor: number;
  events: { seq: number; chunk: string }[];
  queuedAtRunner: string | null;
  result: RunnerJobResult | null;
  error: string | null;
}

/** The Runner transport. Tests inject a double; production uses HTTP below. */
export interface RunnerJobClient {
  submit(job: RunnerJobV1): Promise<RunnerJobView>;
  get(jobId: string, cursor: number): Promise<RunnerJobView>;
  cancel(jobId: string): Promise<void>;
}

/** A transport failure worth retrying (Runner briefly unreachable). Other
 * errors propagate: the effect fails and Dealer policy decides the retry. */
export class RunnerTransientError extends Error {
  readonly transient = true;
  constructor(message: string) {
    super(message);
    this.name = "RunnerTransientError";
  }
}

/**
 * Production transport over the Agent Deck API (`/api/runner/jobs`), through
 * the same test-guarded fetch every Deck call uses. Error messages carry
 * statuses only — never the job prompt or any credential material.
 */
export const httpRunnerJobClient: RunnerJobClient = {
  async submit(job) {
    const res = await fetchDeckAllowed(`${getAgentDeckApiUrl()}/api/runner/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-agent-deck-client": "dealer" },
      body: JSON.stringify(job),
      signal: AbortSignal.timeout(10_000),
    }).catch((err) => {
      throw new RunnerTransientError(`runner submit unreachable: ${err instanceof Error ? err.message : String(err)}`);
    });
    if (!res.ok) throw new Error(`runner submit failed: HTTP ${res.status}`);
    return (await res.json()) as RunnerJobView;
  },
  async get(jobId, cursor) {
    const res = await fetchDeckAllowed(
      `${getAgentDeckApiUrl()}/api/runner/jobs/${encodeURIComponent(jobId)}?cursor=${cursor}`,
      { headers: { "x-agent-deck-client": "dealer" }, signal: AbortSignal.timeout(10_000) }
    ).catch((err) => {
      throw new RunnerTransientError(`runner poll unreachable: ${err instanceof Error ? err.message : String(err)}`);
    });
    if (!res.ok) throw new Error(`runner poll failed: HTTP ${res.status}`);
    return (await res.json()) as RunnerJobView;
  },
  async cancel(jobId) {
    await fetchDeckAllowed(`${getAgentDeckApiUrl()}/api/runner/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-agent-deck-client": "dealer" },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  },
};

let runnerClientOverride: RunnerJobClient | null = null;

/** Test seam: replace the production Runner transport (and clear with null). */
export function setRunnerJobClientForTests(client: RunnerJobClient | null): void {
  runnerClientOverride = client;
}

export function getRunnerJobClient(): RunnerJobClient {
  return runnerClientOverride ?? httpRunnerJobClient;
}

// ---------------------------------------------------------------------------
// Persisted per-session Runner state (metadata_json): job id + stream cursor.
// The cursor only advances after its chunks are appended to the session log,
// so a restart resumes strictly after durable evidence — never replaying a
// chunk and never skipping one.
// ---------------------------------------------------------------------------

export interface RunnerSessionState {
  jobId: string;
  cursor: number;
  state: RunnerJobStatus | null;
}

export function readRunnerState(sessionId: string): RunnerSessionState | null {
  const session = getWorkerSession(sessionId);
  if (!session?.metadataJson) return null;
  try {
    const meta = JSON.parse(session.metadataJson) as Record<string, unknown>;
    const jobId = meta.runnerJobId;
    if (typeof jobId !== "string" || !jobId) return null;
    const cursor = typeof meta.runnerCursor === "number" && Number.isFinite(meta.runnerCursor) ? meta.runnerCursor : 0;
    const state = typeof meta.runnerState === "string" ? (meta.runnerState as RunnerJobStatus) : null;
    return { jobId, cursor, state };
  } catch {
    return null;
  }
}

export function persistRunnerState(
  sessionId: string,
  patch: { jobId?: string; cursor?: number; state?: RunnerJobStatus }
): void {
  const fields: Record<string, unknown> = {};
  if (patch.jobId !== undefined) {
    fields.runnerJobId = patch.jobId;
    // NOT-1315 (repair): a persisted job also carries the durable placement
    // marker (worker-loop stamps it at session creation; this keeps the two
    // in step for any session that reaches a job without that stamp).
    fields[RUNNER_PLACEMENT_METADATA_KEY] = RUNNER_REQUIRED_PLACEMENT;
  }
  if (patch.cursor !== undefined) fields.runnerCursor = patch.cursor;
  if (patch.state !== undefined) fields.runnerState = patch.state;
  if (Object.keys(fields).length === 0) return;
  mergeSessionMetadata(sessionId, fields);
}

/** Best-effort Runner status for recovery: null when the Runner cannot be
 * asked (recovery then falls through to its existing local-evidence policy
 * rather than holding a lease forever on an unreachable Runner). */
export async function queryRunnerJob(
  client: RunnerJobClient,
  jobId: string,
  cursor: number
): Promise<RunnerJobView | null> {
  try {
    return await client.get(jobId, cursor);
  } catch {
    return null;
  }
}

/**
 * NOT-1308 repair: durable queue evidence for a job submitted by a
 * PREDECESSOR session. The job id's attempt segment is the submitting
 * session id (`dealer:<attemptId>`, minted by `buildJob`), so a successor
 * adopting the job can consult the predecessor's own rows — its
 * `queued_at_runner` stamp, its persisted queued runner state, or its
 * durable `runner.queued` transition — none of which the successor's own
 * session rows carry. Without this, a job that queued under the
 * predecessor and succeeded while Dealer was down is first seen by the
 * successor at a terminal state and never emits `runner.started`.
 */
function predecessorJobSawQueued(jobId: string | null, sessionId: string): boolean {
  if (!jobId?.startsWith("dealer:")) return false;
  const predecessorId = jobId.slice("dealer:".length);
  if (!predecessorId || predecessorId === sessionId) return false;
  if (getWorkerSession(predecessorId)?.queuedAtRunner != null) return true;
  if (readRunnerState(predecessorId)?.state === "queued") return true;
  return hasRunnerQueuedEvent(predecessorId);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface RemoteSpawnOpts {
  pollIntervalMs?: number;
  /** NOT-1315 (repair): retry/poll scheduler seam (mirrors the verification
   * runner's `pollSleep`). Production sleeps for real; tests inject a gate
   * they open by hand so outage retries are driven deterministically with
   * virtual time — no wall-clock waits, no scheduling dependence. */
  pollSleep?: (ms: number) => Promise<void>;
}

/**
 * NOT-1302: the temp-ref contract's base for a remote job is the attempt's
 * current input tip (the worktree HEAD the session inherited, including any
 * commits a reused issue branch already carries) — never the merge base
 * against the base branch. A merge-base job would silently drop those
 * commits: its head could not fast-forward the real branch and the fenced
 * import would reject a valid retry.
 */
export function resolveRunnerBaseSha(
  inputTipSha: string | null | undefined,
  fallbackSha: string | null | undefined
): string | null {
  return inputTipSha ?? fallbackSha ?? null;
}

function assertRemoteProfile(input: DeveloperSpawnInput, role: RunnerJobRole): void {
  if (!input.issueId) throw new Error("remote runner spawn requires the issue id (temp-ref fence)");
  if (!input.repo) throw new Error("remote runner spawn requires the attempt repo (credential scope)");
  const expected: DeckJobGrantProfile = role === "reviewer" ? "readonly" : "edit";
  if (input.deckGrantProfile && input.deckGrantProfile !== expected) {
    throw new Error(
      `remote runner spawn profile mismatch: role ${role} requires the ${expected} per-job profile, got ${input.deckGrantProfile}`
    );
  }
}

function buildJob(input: DeveloperSpawnInput, role: RunnerJobRole): RunnerJobV1 {
  const issueId = input.issueId!;
  const ref = runnerAttemptRef(issueId, input.sessionId);
  return {
    version: 1,
    jobId: `dealer:${input.sessionId}`,
    issueId,
    attemptId: input.sessionId,
    role,
    repo: input.repo!,
    baseSha: input.baseSha ?? null,
    ref,
    realBranch: input.realBranch ?? null,
    runtime: input.runtime,
    model: input.model ?? null,
    effort: input.effort ?? null,
    permissionPolicy: input.policy,
    deckId: input.deckId ?? null,
    deckCorrelationId: input.deckCorrelationId ?? null,
    deckGrantProfile: role === "reviewer" ? "readonly" : "edit",
    prompt: input.prompt,
    timeoutMs: input.timeoutMs,
  };
}

/**
 * The remote spawn core shared by developer/reviewer/operator. Resumable:
 * a persisted job id (this session's metadata, or `runnerJobId` carried by a
 * recovery requeue) is polled from its cursor instead of resubmitted.
 */
export function createRemoteSpawn(
  client: RunnerJobClient,
  opts: RemoteSpawnOpts = {}
): DeveloperSpawn {
  const pollIntervalMs = opts.pollIntervalMs ?? 250;
  const pollSleep = opts.pollSleep ?? sleep;
  return async (input: DeveloperSpawnInput): Promise<DeveloperSpawnResult> => {
    const role: RunnerJobRole = input.role ?? "developer";
    assertRemoteProfile(input, role);
    const logPath = input.logPath ?? `${input.sessionId}-runner.ndjson`;
    const persisted = readRunnerState(input.sessionId);
    const resumeJobId = input.runnerJobId ?? persisted?.jobId ?? null;
    // Resume strictly after the durable cursor — same session (persisted
    // metadata) or successor session (cursor carried by the recovery
    // requeue). Resetting to seq 0 on a cross-session resume would refetch
    // and re-append the whole stream; instead the successor seeds its log
    // from the predecessor's durably appended transcript (below) and polls
    // on from the cursor.
    const crossSession = resumeJobId !== null && resumeJobId !== persisted?.jobId;
    // Same-job re-entry (a second crash of an adopting successor): the cursor
    // this session persisted after appending later chunks is durable and
    // newer than the predecessor cursor recovery keeps re-carrying in the
    // payload, so it wins. The carried cursor is only the initial seed for
    // a first cross-session adoption (no persisted state for this job yet).
    const sameJobPersisted =
      resumeJobId !== null && persisted?.jobId === resumeJobId ? persisted : null;
    let cursor = sameJobPersisted
      ? sameJobPersisted.cursor
      : resumeJobId
        ? (input.runnerCursor ?? 0)
        : 0;
    if (crossSession && input.runnerPriorLogPath && input.runnerPriorLogPath !== logPath) {
      try {
        const prior = fs.readFileSync(input.runnerPriorLogPath, "utf8");
        const existing = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
        if (prior && !existing) fs.writeFileSync(logPath, prior, "utf8");
      } catch {
        // Seeding is best-effort composition: the cursor still resumes
        // without refetch, and the predecessor log remains on disk.
      }
    }
    if (resumeJobId) {
      // Adopt the job onto THIS session durably before polling, so a second
      // crash recovers from the successor's own metadata, not the dead one.
      persistRunnerState(input.sessionId, { jobId: resumeJobId, cursor });
    }
    let jobId: string;
    let job: RunnerJobV1 | null = null;

    const appendEvents = (events: { seq: number; chunk: string }[]): void => {
      const fresh = events.filter((e) => e.seq > cursor).sort((a, b) => a.seq - b.seq);
      if (fresh.length === 0) return;
      fs.appendFileSync(logPath, fresh.map((e) => e.chunk).join(""), "utf8");
      cursor = fresh[fresh.length - 1]!.seq;
      persistRunnerState(input.sessionId, { cursor });
    };
    const transcript = (): string => {
      try {
        return fs.readFileSync(logPath, "utf8");
      } catch {
        return "";
      }
    };
    // NOT-1308: stamp the session's queued_at_runner (set-once, NOT-1302) and
    // append the durable `runner.queued` feed transition beside it. The
    // idempotency key makes repeated polls/restarts converge on one row, so
    // feed subscribers can replay (and reconnect after) the queue wait.
    // Whether this job was ever observed queued (this invocation, a
    // persisted queued state, the session's queued_at_runner stamp, the
    // recovery-carried flag, or — for a cross-session adoption — the
    // PREDECESSOR session's durable queue evidence keyed by the job id).
    // Only a job that queued needs a later replayable `running`
    // transition: one that ran immediately already has `worker.started`
    // (emitted by worker-loop before the spawn) as its running row.
    let sawQueued =
      persisted?.state === "queued" ||
      getWorkerSession(input.sessionId)?.queuedAtRunner != null ||
      input.runnerSawQueued === true ||
      predecessorJobSawQueued(resumeJobId, input.sessionId);
    const recordQueued = (atIso: string): void => {
      sawQueued = true;
      recordRunnerQueuedAt(input.sessionId, atIso);
      const session = getWorkerSession(input.sessionId);
      if (!session) return;
      appendWorkflowEvent({
        issueId: session.issueId,
        workerSessionId: input.sessionId,
        type: "runner.queued",
        actorType: "system",
        stage: getIssue(session.issueId)?.status ?? "ready",
        payload: { reason: "runner_capacity", queuedAtRunner: atIso },
        idempotencyKey: `runner-queued:${input.sessionId}`,
      });
    };
    // NOT-1308: leaving the Runner queue is a replayable feed transition.
    // `worker.started` was emitted before `runner.queued` and remote
    // spawns never invoke `onSpawn`, so without this row a subscriber
    // reconnecting after the queued cursor could never observe the job
    // start running. Keyed by job id (not session) so a successor session
    // adopting the job converges on the same single row.
    const recordRunning = (): void => {
      const session = getWorkerSession(input.sessionId);
      if (!session) return;
      appendWorkflowEvent({
        issueId: session.issueId,
        workerSessionId: input.sessionId,
        type: "runner.started",
        actorType: "system",
        stage: getIssue(session.issueId)?.status ?? "ready",
        payload: { reason: "runner_running" },
        idempotencyKey: `runner-started:${jobId}`,
      });
    };
    const finish = (
      view: RunnerJobView,
      patch: { exitCode?: number; timedOut?: boolean; lost?: boolean; cancelled?: boolean }
    ): DeveloperSpawnResult => ({
      exitCode: patch.exitCode ?? 1,
      transcript: transcript(),
      logPath,
      timedOut: patch.timedOut ?? false,
      runner: {
        jobId: view.jobId,
        ref: view.result?.ref ?? job?.ref ?? null,
        headSha: view.result?.headSha ?? null,
        baseSha: view.result?.baseSha ?? job?.baseSha ?? null,
        ...(patch.lost ? { lost: true } : {}),
        ...(patch.cancelled ? { cancelled: true } : {}),
      },
    });

    if (resumeJobId) {
      jobId = resumeJobId;
    } else {
      const newJob = buildJob(input, role);
      job = newJob;
      jobId = newJob.jobId;
      // Durable-before-dispatch: persist the submission identity BEFORE the
      // Runner is contacted, so a crash (or a lost response) after acceptance
      // still leaves this session queryable/adoptable by job id — recovery
      // can poll or carry the accepted job instead of orphaning it and
      // resubmitting the attempt under a fresh identity.
      persistRunnerState(input.sessionId, { jobId, cursor });
      let submitted: RunnerJobView | null = null;
      while (submitted === null) {
        if (input.signal?.aborted) {
          await client.cancel(jobId).catch(() => undefined);
          persistRunnerState(input.sessionId, { state: "cancelled" });
          return {
            exitCode: 1,
            transcript: transcript(),
            logPath,
            timedOut: false,
            runner: { jobId, ref: newJob.ref, headSha: null, baseSha: newJob.baseSha, cancelled: true },
          };
        }
        try {
          submitted = await client.submit(newJob);
        } catch (err) {
          // Ambiguous outcome: the Runner may have accepted before the
          // response was lost. Adopt the same idempotent job by id when it
          // is queryable; retry transient submit failures against the same
          // deterministic job instead of failing into a fresh identity. The
          // pre-dispatch persist above is what makes the adopt queryable
          // after a crash, not just within this invocation.
          const adopted = await queryRunnerJob(client, jobId, cursor);
          if (adopted) {
            submitted = adopted;
            break;
          }
          if (err instanceof RunnerTransientError) {
            await pollSleep(pollIntervalMs);
            continue;
          }
          throw err;
        }
      }
      appendEvents(submitted.events);
      persistRunnerState(input.sessionId, { jobId, cursor, state: submitted.status });
      // A submit/adopt response that already carries a queue stamp is
      // durable evidence the job queued, even if this poll lands terminal.
      if (submitted.queuedAtRunner != null) sawQueued = true;
      if (submitted.status === "queued") {
        recordQueued(submitted.queuedAtRunner ?? new Date().toISOString());
      } else if (sawQueued) {
        recordRunning();
      }
      if (submitted.status === "succeeded" || submitted.status === "failed" || submitted.status === "timed_out" || submitted.status === "lost" || submitted.status === "cancelled") {
        return terminalResult(submitted, job);
      }
    }

    for (;;) {
      if (input.signal?.aborted) {
        await client.cancel(jobId).catch(() => undefined);
        persistRunnerState(input.sessionId, { state: "cancelled" });
        return {
          exitCode: 1,
          transcript: transcript(),
          logPath,
          timedOut: false,
          runner: { jobId, ref: job?.ref ?? null, headSha: null, baseSha: job?.baseSha ?? null, cancelled: true },
        };
      }
      let view: RunnerJobView;
      try {
        view = await client.get(jobId, cursor);
      } catch (err) {
        if (err instanceof RunnerTransientError) {
          await pollSleep(pollIntervalMs);
          continue;
        }
        throw err;
      }
      appendEvents(view.events);
      if (view.status === "queued") {
        // Waiting for Runner capacity: no Dealer-side timeout, ever. Only an
        // abort (lease loss upstream) or a Runner lease loss ends this wait.
        recordQueued(view.queuedAtRunner ?? new Date().toISOString());
        persistRunnerState(input.sessionId, { jobId, state: "queued" });
        await pollSleep(pollIntervalMs);
        continue;
      }
      // A running/terminal view that still carries the Runner's queue
      // stamp proves the job queued at some point — including a job this
      // session first observes after leaving the queue (cross-session
      // adoption whose predecessor evidence is unavailable).
      if (view.queuedAtRunner != null) sawQueued = true;
      persistRunnerState(input.sessionId, { jobId, cursor, state: view.status });
      if (view.status === "running") {
        if (sawQueued) recordRunning();
        await pollSleep(pollIntervalMs);
        continue;
      }
      // A queued job observed only at a terminal state still ran — emit
      // the running transition before the terminal result so replay
      // after the queued cursor stays contiguous.
      if (sawQueued) recordRunning();
      return terminalResult(view, job);
    }

    function terminalResult(view: RunnerJobView, submittedJob: RunnerJobV1 | null): DeveloperSpawnResult {
      persistRunnerState(input.sessionId, { jobId: view.jobId, cursor, state: view.status });
      switch (view.status) {
        case "succeeded":
          return finish(view, { exitCode: view.result?.exitCode ?? 0 });
        case "timed_out":
          return finish(view, { exitCode: 1, timedOut: true });
        case "lost":
          return finish(view, { exitCode: 1, lost: true });
        case "cancelled":
          return finish(view, { exitCode: 1, cancelled: true });
        default:
          return finish(view, { exitCode: 1 });
      }
    }
  };
}

/**
 * Runner-required dispatchers used as the effects' default `deps.spawn`
 * (NOT-1315). There is no local fallback: with the Runner disabled the
 * dispatch fails closed (`runner_required`, no child, no Runner contact);
 * with it enabled the attempt is always a leased Runner job, and a Runner
 * outage leaves it queued/recoverable on its persisted job id.
 */
export const developerSpawnDispatcher: DeveloperSpawn = async (input) => {
  assertRemoteRunnerEnabled();
  return createRemoteSpawn(getRunnerJobClient())(input);
};

export const reviewerSpawnDispatcher: ReviewerSpawn = async (input) => {
  assertRemoteRunnerEnabled();
  return createRemoteSpawn(getRunnerJobClient())({ ...input, role: input.role ?? "reviewer" });
};

export type RunnerRefImportOutcome =
  | { ok: true; sha: string; ref: string; cleanupError: string | null }
  | { ok: false; reason: string };

/**
 * NOT-1302 coordinator side of a successful remote attempt: import the
 * worker's fenced temporary ref into the resolved checkout (NOT-1301
 * verification: fence, exact head, descendant-of-base, fast-forward only),
 * optionally converge the local worktree onto the imported SHA, then clean
 * the temporary ref up. The real branch moves only on a verified import;
 * every rejection leaves it untouched and preserves the temporary ref.
 */
export async function importSpawnedRunnerRef(opts: {
  checkout: IssueRepoResolution;
  spawned: DeveloperSpawnResult;
  issueId: string;
  sessionId: string;
  realBranch: string;
  worktreePath?: string;
  remote?: string;
}): Promise<RunnerRefImportOutcome> {
  const runner = opts.spawned.runner;
  if (!runner?.ref || !runner.headSha) {
    return { ok: false, reason: "remote spawn produced no temporary ref / head to import" };
  }
  if (!runner.baseSha) {
    return { ok: false, reason: "remote spawn produced no base SHA to verify the import against" };
  }
  // A successor session adopting a predecessor's job imports under the
  // JOB's fence (the attempt that submitted it), not its own session id:
  // the temporary ref was minted for the submitting attempt, and the job
  // id (`dealer:<attemptId>`) is the coordinator-verifiable link between
  // the adopted job and its ref.
  const attemptFromJob = runner.jobId.startsWith("dealer:")
    ? runner.jobId.slice("dealer:".length)
    : null;
  const imported = await importRunnerAttemptForCheckout({
    checkout: opts.checkout,
    remote: opts.remote,
    ref: runner.ref,
    expectedIssueId: opts.issueId,
    expectedAttemptId: attemptFromJob ?? opts.sessionId,
    expectedBaseSha: runner.baseSha,
    expectedHeadSha: runner.headSha,
    realBranch: opts.realBranch,
  });
  if (!imported.ok) {
    return { ok: false, reason: `runner attempt import rejected (${imported.code}): ${imported.reason}` };
  }
  if (opts.worktreePath) {
    try {
      await runGit("git", ["reset", "--hard", imported.sha], { cwd: opts.worktreePath, encoding: "utf8" });
      await runGit("git", ["clean", "-fd"], { cwd: opts.worktreePath, encoding: "utf8" });
    } catch (err) {
      return {
        ok: false,
        reason: `imported ${imported.sha.slice(0, 7)} onto ${opts.realBranch} but the worktree did not converge: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const cleanup = await cleanupRunnerAttemptForCheckout({
    checkout: opts.checkout,
    remote: opts.remote,
    ref: runner.ref,
  });
  return {
    ok: true,
    sha: imported.sha,
    ref: runner.ref,
    // Cleanup is idempotent housekeeping after a durable import; a failure
    // leaves the temp ref for inspection/recovery, never un-imports work.
    cleanupError: cleanup.ok ? null : cleanup.reason,
  };
}
