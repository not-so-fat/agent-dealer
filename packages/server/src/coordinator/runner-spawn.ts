import { RunnerSilence } from "./session-timeouts.js";
// packages/server/src/coordinator/runner-spawn.ts
//
// NOT-1302: run Dealer attempts via leased Runner jobs behind a flag.
// NOT-1452: Dealer declares jobs and holds no placement setting. With
// `AGENT_DEALER_RUNNER_ENABLED=1` the developer / reviewer / operator
// `deps.spawn` seam submits a contract-v2 Runner job to the configured
// Runner (NOT-1414); with no Runner configured (standalone Dealer) the
// same job runs on Dealer's own host through the in-process
// `@not-so-fat/agent-runner` dispatcher + local worker
// (`createLocalRunnerJobClient` below) — no setting, no extra service.
// A self-contained job (managed-repo developer/reviewer attempt on a
// node CLI runtime) carries `placement: {remote: true}` and Runner
// decides where it runs; Dealer never sends a host.
//
// Dispatcher transport (direct Runner submission): Deck 3.0.0 has no
// `/api/runner/jobs` route (loopback :1110 answers 404), so the production
// transport submits straight to the agent-runner dispatcher: `submit` and
// `cancel` through its authenticated CLI (once per job), and the
// status/event poll in-process over loopback HTTP (NOT-1838 — one
// long-lived `createSubmitClient`/`createHttpTransport`, no CLI process
// per poll). See `runnerCliJobClient` below and docs/RUNNER_DISPATCHER.md. The Dealer
// `RunnerJobClient` interface and the attempt state machine are unchanged;
// only the wire mapping to the Runner v2 job contract (`contract/` in this
// repo, copied from agent-runner) is new. Dealer marks a self-contained
// job with placement `{remote: true}` and Runner decides where it runs
// (NOT-1451/NOT-1452); every other job carries no placement.
//
// The job carries the temp-ref contract from NOT-1301: the disposable worker
// may write only `refs/heads/runner/<issue>/<attempt>` — the Runner node's
// fenced push publishes HEAD there (the wire terminal event carries no head
// SHA, so the adapter resolves it from the remote temp ref) — and the
// coordinator imports and verifies that ref (fence, exact head,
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
// snapshot the effect already passes to spawn, the job profile is
// `edit` for developer/operator and `readonly` for reviewer, and `repo`
// restricts the job's credentials to the attempt's repository. NOT-1392:
// the Runner job carries the assigned deck (profile deckId — the only Deck
// input) and the worker binds it through the local MCP header. Dealer does
// no Deck authorization (Agent Deck 4.0.0, NOT-1393): no grant and no MCP
// material ever rides the job.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PermissionPolicy, ReasoningEffort, Runtime } from "@agent-dealer/shared";
import { PushHookRefusedError, pushCommitToRef, runnerAttemptRef } from "../adapters/git-worktree.js";
import { getDataDir } from "../db/index.js";
import { coordinatorLocalPaths, SELF_CONTAINED_PROMPT_LOCAL_PATH_CODE } from "./coordinator-local-paths.js";
import {
  adoptRunnerAttemptForCheckout,
  cleanupRunnerAttemptForCheckout,
  type IssueRepoResolution,
} from "../adapters/managed-repo.js";
import { getAgentDeckMcpUrl } from "../adapters/agent-deck.js";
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
import { BROWSER_TOOL_REQUIREMENT, VISUAL_QA_DIR_NAME } from "./visual-qa.js";

const runGit = promisify(execFile);

export const RUNNER_ENABLED_ENV = "AGENT_DEALER_RUNNER_ENABLED";

/** Remote placement is opt-in; anything but an explicit truthy value is off.
 * With it off, Dealer runs attempts on its own host (standalone). */
export function isRemoteRunnerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[RUNNER_ENABLED_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export type RunnerJobRole = "developer" | "reviewer" | "operator" | "verification";

const SHA40_RE = /^[0-9a-f]{40}$/i;

/**
 * Canonical `owner/repo` for a Dealer repo identity (`owner/repo`,
 * `github.com/owner/repo`, the equivalent https/ssh GitHub forms), or null
 * when the value cannot name a disposable GitHub workspace. Mirrors the
 * Runner's own repository normalization; anything else (local paths,
 * credential-bearing URLs, other hosts) is not portable workspace input.
 */
export function canonicalRunnerRepository(repo: string | null | undefined): string | null {
  if (typeof repo !== "string") return null;
  let value = repo.trim();
  if (!value || value !== repo) return null;
  if (value.includes("://")) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password) return null;
    value = url.pathname.replace(/^\/+/, "");
  } else if (value.startsWith("git@github.com:")) {
    value = value.slice("git@github.com:".length);
  } else if (value.startsWith("github.com/")) {
    value = value.slice("github.com/".length);
  }
  value = value.replace(/\.git$/, "").replace(/\/+$/, "");
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value);
  if (!match || match[1].startsWith(".") || match[2] === "." || match[2] === "..") return null;
  return `${match[1]}/${match[2]}`.toLowerCase();
}

/**
 * NOT-1452: a job is self-contained when Dealer can declare it without any
 * coordinator-local path and it runs as a node CLI attempt anywhere:
 * developer or reviewer role (operator rounds are control work on the
 * dispatcher's host), a canonical `owner/repo` workspace at an exact
 * 40-hex SHA, and a node-runnable runtime (`muse_code` is deck-bound).
 * Self-contained jobs carry placement `{remote: true}` — Dealer declares
 * the job self-contained and Runner decides where it runs. Dealer never
 * sends a host and holds no placement setting.
 */
export const SELF_CONTAINED_RUNTIMES: readonly string[] = ["claude_code", "codex_local", "cursor_local"];

export function isSelfContainedRunnerJob(job: Pick<RunnerJobV1, "role" | "repo" | "baseSha" | "runtime">): boolean {
  if (job.role !== "developer" && job.role !== "reviewer") return false;
  if (!job.runtime || !SELF_CONTAINED_RUNTIMES.includes(job.runtime)) return false;
  if (!canonicalRunnerRepository(job.repo ?? null)) return false;
  if (!job.baseSha || !SHA40_RE.test(job.baseSha)) return false;
  return true;
}

/**
 * NOT-1452 build-time guard: a self-contained job may run on any capable
 * node, so its prompt must not name this coordinator's home directory or
 * Dealer data directory — a node elsewhere could not resolve such a path,
 * and a prompt that depends on one is not self-contained. Throws a coded
 * error before the job is submitted (no dispatcher contact).
 */
export class SelfContainedPromptLocalPathError extends Error {
  readonly code = SELF_CONTAINED_PROMPT_LOCAL_PATH_CODE;
  constructor(detail: string) {
    super(`${SELF_CONTAINED_PROMPT_LOCAL_PATH_CODE}: self-contained job prompt contains ${detail}`);
    this.name = "SelfContainedPromptLocalPathError";
  }
}

export function assertSelfContainedPrompt(
  job: Pick<RunnerJobV1, "role" | "repo" | "baseSha" | "runtime" | "prompt">,
  dirs: { homeDir: string; dataDir: string }
): void {
  if (!isSelfContainedRunnerJob(job)) return;
  const prompt = job.prompt ?? "";
  for (const [label, dir] of [["the coordinator home directory", dirs.homeDir], ["Dealer's data directory", dirs.dataDir]] as const) {
    if (dir && prompt.includes(dir)) throw new SelfContainedPromptLocalPathError(label);
  }
}

/** Directories a self-contained prompt must never name (NOT-1452 guard).
 * Resolved through the same pure resolver redaction uses (via
 * `coordinatorLocalPaths`), so the guard forbids exactly the paths
 * `redactCoordinatorLocalPaths` removes — no mkdir side effect here. */
function runnerPromptGuardDirs(): { homeDir: string; dataDir: string } {
  return coordinatorLocalPaths();
}

export type RunnerJobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "lost"
  | "cancelled";

/** The Dealer-side job the v2 wire builder maps. No env/secrets/bearer fields — ever. */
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
   * shell commands directly (expectedSha/commands below) — no CLI. */
  runtime: Runtime | null;
  model: string | null;
  effort: ReasoningEffort | null;
  permissionPolicy: PermissionPolicy;
  deckId: string | null;
  deckCorrelationId: string | null;
  jobProfile: "readonly" | "edit";
  prompt: string;
  timeoutMs: number;
  /** Verification jobs only (NOT-1303): the exact SHA the commands must run —
   * and report — against. Equals baseSha; kept explicit so the executor's
   * contract does not depend on attempt-job semantics. */
  expectedSha?: string;
  /** Verification jobs only: the coordinator-decided command list. */
  commands?: string[];
  /**
   * NOT-1458: developer jobs carry the frozen ticket files; reviewer jobs
   * carry staged visual evidence (screenshots/summary) for a self-contained
   * review. The node delivers each into its checkout at `path` before the
   * agent starts. `storedPath` is Dealer-local bytes handed to Runner at
   * submit; only `{path, sha256, sizeBytes}` rides the wire job.
   */
  inputFiles?: Array<{ path: string; sha256: string; sizeBytes: number; storedPath?: string }>;
  /**
   * NOT-1822: capability requirements the job requests from the Runner
   * (e.g. `["tool:browser"]` for a UI developer job when a browser provider
   * is offered). Only a non-empty list is carried; every other job submits
   * with no requirement. On the wire it rides top-level `requires` — the
   * field the pinned Runner 0.15.0 contract ships (`contract/job.schema.json`)
   * and the one its node selection reads for placement and browser attach —
   * plus an `audit.requires` copy kept for traceability.
   */
  requires?: string[];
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
  nodeId?: string;
  failure?: Record<string, unknown>;
  jobId: string;
  status: RunnerJobStatus;
  /** Last delivered event seq (the resume cursor). */
  cursor: number;
  events: { seq: number; chunk: string }[];
  queuedAtRunner: string | null;
  /**
   * NOT-1389: the Runner's wait reason from the queued status event
   * (`payload.reason`), exposed so a queued wait explains itself instead of
   * collapsing to a generic capacity wait. Null when the Runner sent no
   * queued reason. Optional so injected test doubles need not supply it.
   */
  queuedReason?: string | null;
  result: RunnerJobResult | null;
  error: string | null;
}

/** The Runner transport. Tests inject a double; production uses the CLI
 * client (Runner configured) or the in-process local client (standalone). */
export interface RunnerJobClient {
  /** True only for the standalone in-process client (NOT-1452): its jobs
   * run on this host, so the base-pin publish applies exactly as for the
   * configured-Runner CLI client. Injected test doubles never set it. */
  readonly localStandalone?: boolean;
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
 * The dispatcher has no record of the job id (`job_not_found`). For a job
 * that was persisted before dispatch but never accepted (coordinator exit
 * or an outage in that window) this is recoverable: the resume path
 * idempotently resubmits the same deterministic job. Carries the job id
 * only — never prompt or credential material.
 */
export class RunnerJobNotFoundError extends Error {
  readonly code = "job_not_found";
  readonly jobId: string | null;
  constructor(message = "runner job failed: job_not_found", jobId: string | null = null) {
    super(message);
    this.name = "RunnerJobNotFoundError";
    this.jobId = jobId;
  }
}

/** True for a dispatcher `job_not_found` failure, including plain coded errors from injected clients. */
export function isRunnerJobNotFoundError(err: unknown): boolean {
  if (err instanceof RunnerJobNotFoundError) return true;
  return err instanceof Error && !(err instanceof RunnerTransientError) && /job_not_found/.test(err.message);
}

/**
 * Dispatcher authentication/configuration is missing or malformed. This is
 * a terminal configuration failure (never retried on the persisted job and
 * never a local fallback): the message names the missing variable only —
 * values are never logged or echoed.
 */
export class RunnerConfigError extends Error {
  readonly code = "runner_auth_not_configured";
  constructor(message: string) {
    super(message);
    this.name = "RunnerConfigError";
  }
}

/**
 * Terminal refusal to submit a verification job over the agent-runner CLI:
 * the Runner node has no trusted command-executor role — it ignores the
 * audit record and launches an agent from `job.prompt`, so per-command
 * outcomes could only ever be whatever the agent voluntarily reported.
 * Trusted `VerificationJobV1` execution requires a Runner-side executor
 * (`createIsolatedVerificationRunnerClient` in verification-runner.ts);
 * until the Runner ships one, verification over this transport fails
 * closed (blocked outcome, no receipt) instead of fabricating a pass.
 */
export class RunnerVerificationUnsupportedError extends Error {
  readonly code = "runner_verification_unsupported";
  constructor(
    message = "runner_verification_unsupported: verification jobs require a trusted Runner-side command executor; the agent-runner CLI launches agents from the prompt and cannot execute verification commands"
  ) {
    super(message);
    this.name = "RunnerVerificationUnsupportedError";
  }
}

/**
 * NOT-1389: the dispatcher answered with a job `status` Dealer does not
 * know. This is a terminal contract error, never a queue wait: mapping an
 * unrecognized status to `queued` hid Runner-side states (and would have
 * parked the attempt forever), so the wire mapping throws instead. The
 * message carries the offending status string only — no job material.
 */
export class RunnerUnknownStatusError extends Error {
  readonly code = "runner_unknown_status";
  readonly status: string;
  constructor(status: unknown) {
    super(`runner_unknown_status: unknown Runner job status ${JSON.stringify(typeof status === "string" ? status : status ?? null)}`);
    this.name = "RunnerUnknownStatusError";
    this.status = typeof status === "string" ? status : String(status ?? "");
  }
}

/**
 * NOT-1838: the dispatcher answered with a protocol envelope (or a
 * status/event payload) shaped for a different agent-runner protocol
 * version than Dealer's in-process client speaks. Terminal and named —
 * a version-skewed dispatcher must fail loudly here, never park the
 * attempt in a silent queue wait. Carries the two version strings only.
 */
export class RunnerProtocolMismatchError extends Error {
  readonly code = "runner_protocol_mismatch";
  readonly serverVersion: string | null;
  readonly expectedVersion: string | null;
  constructor(serverVersion: unknown, expectedVersion: unknown, detail?: string) {
    const server = typeof serverVersion === "string" ? serverVersion : null;
    const expected = typeof expectedVersion === "string" ? expectedVersion : null;
    super(
      `runner_protocol_mismatch: dispatcher protocol version ${JSON.stringify(server)} does not match Dealer's agent-runner client version ${JSON.stringify(expected)}${detail ? ` (${detail})` : ""}`
    );
    this.name = "RunnerProtocolMismatchError";
    this.serverVersion = server;
    this.expectedVersion = expected;
  }
}

/**
 * NOT-1389: a wire job without a deck. The deck is the attempt's frozen
 * profile binding; inventing a stand-in deck (`"dealer"`) silently routed
 * the job to the wrong deck, so a missing/blank deck is a submit error
 * raised before any dispatcher contact.
 */
export class RunnerMissingDeckError extends Error {
  readonly code = "runner_missing_deck";
  constructor(jobId?: string) {
    super(
      `runner_missing_deck: missing deckId${jobId ? ` for job ${jobId}` : ""}: submitting a Runner job requires the attempt's deck`
    );
    this.name = "RunnerMissingDeckError";
  }
}

/**
 * NOT-1414: the Runner rejected a submit with code `unschedulable` — no
 * node can run this job (its client/model/placement combination matches no
 * live node). Unlike a transient outage this is not worth retrying: the
 * spawn seam surfaces it immediately (no resubmit loop) and Dealer holds
 * the issue on its infrastructure path with Runner's reason shown.
 * `reason` is Runner's own explanation, sanitized to one bounded line.
 */
export class RunnerUnschedulableError extends Error {
  readonly code = "unschedulable";
  readonly reason: string;
  constructor(reason: string) {
    const clean = String(reason ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 500);
    super(`unschedulable: ${clean || "Runner cannot schedule this job on any node"}`);
    this.name = "RunnerUnschedulableError";
    this.reason = clean || "Runner cannot schedule this job on any node";
  }
}

/** True for a Runner `unschedulable` submit rejection, including plain coded errors from injected clients. */
export function isRunnerUnschedulableError(err: unknown): boolean {
  if (err instanceof RunnerUnschedulableError) return true;
  if (!(err instanceof Error) || err instanceof RunnerTransientError) return false;
  const code = (err as { code?: unknown }).code;
  return code === "unschedulable" || /^unschedulable:/.test(err.message);
}

/** Runner's unschedulable explanation carried by a typed (or plain coded) error. */
export function runnerUnschedulableReason(err: unknown): string {
  if (err instanceof RunnerUnschedulableError) return err.reason;
  const message = err instanceof Error ? err.message : String(err ?? "");
  return message.replace(/^unschedulable:\s*/, "").trim();
}

/**
 * Runner's capped client, read from a queued job's wait reason. Runner owns
 * capacity: a node whose client is inside its usage-limit window answers
 * `not_now` with `<runtime>: usage limited (capped) until <reset>`, and the
 * queued status reads `waiting: <node>: <verdict>; <node>: <verdict>…`.
 */
export interface RunnerReportedUsageCap {
  /** ISO reset Runner gave — the earliest across capped nodes. */
  until: string;
  /** Runner's own wait text, bounded to one line. */
  reason: string;
}

const RUNNER_CAP_VERDICT = /^(?:[^:;]+:\s*)?([a-z0-9_-]+):\s*usage limited \(capped\) until\s+(\S+)$/i;

/**
 * The job is held only by its client's usage cap when EVERY node verdict in
 * Runner's queued reason is that cap for the job's launch runtime. Any other
 * verdict (an offline node, a draining node, "eligible on node X", no nodes)
 * means the job can still run without the cap lifting, so it keeps waiting.
 * Returns null for anything else, including an unparseable or past reset.
 */
export function runnerReportedUsageCap(
  queuedReason: string | null | undefined,
  launchRuntime: string | null,
  nowMs = Date.now()
): RunnerReportedUsageCap | null {
  if (typeof queuedReason !== "string" || !launchRuntime) return null;
  const clean = queuedReason.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  const body = clean.replace(/^waiting:\s*/i, "");
  const verdicts = body.split(";").map((v) => v.trim()).filter(Boolean);
  if (verdicts.length === 0) return null;
  let earliest = Number.POSITIVE_INFINITY;
  for (const verdict of verdicts) {
    const m = RUNNER_CAP_VERDICT.exec(verdict);
    if (!m || m[1]!.toLowerCase() !== launchRuntime.toLowerCase()) return null;
    const resetMs = Date.parse(m[2]!);
    if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;
    earliest = Math.min(earliest, resetMs);
  }
  return { until: new Date(earliest).toISOString(), reason: clean.slice(0, 500) };
}

/**
 * NOT-1361: render a Runner terminal `failure: { code, reason, stderrTail }`
 * as one Dealer failure line leading with `<code>: <reason>`, followed by the
 * bounded stderr tail when present. Returns null when the failure carries
 * neither a code nor a reason (older Runner, or a tail-only failure) so
 * callers keep their legacy reason text byte-for-byte. Callers redact and
 * bound the result before persisting it.
 */
export function runnerFailureDiagnostic(
  failure: Record<string, unknown> | undefined | null
): string | null {
  if (!failure || typeof failure !== "object" || Array.isArray(failure)) return null;
  const code = typeof failure.code === "string" && failure.code.trim() ? failure.code.trim() : null;
  const reason = typeof failure.reason === "string" && failure.reason.trim() ? failure.reason.trim() : null;
  const head = code && reason ? `${code}: ${reason}` : (code ?? reason);
  if (!head) return null;
  const tail =
    typeof failure.stderrTail === "string" && failure.stderrTail.trim()
      ? failure.stderrTail.trim()
      : null;
  return tail ? `${head}: ${tail}` : head;
}

/**
 * NOT-1416: a coded Runner setup failure — the job died before any agent
 * ran (workspace preparation/checkout, credential scope, launch setup).
 * Runner reports workspace-prep failures as `failure.code:
 * workspace_*` with a `<code>: <message>` reason and NO `run setup
 * failed:` prefix (node.js workspace-preparer path), so the legacy
 * prefix test alone misreads them as ordinary crashes and loses the
 * setup-failure retry backoff. The derived `run_setup_failed` code
 * covers the prefixed path's coded form.
 */
export function isRunnerSetupFailureCode(code: unknown): boolean {
  return typeof code === "string" && (code === "run_setup_failed" || code.startsWith("workspace_"));
}

export const RUNNER_BIN_ENV = "AGENT_DEALER_RUNNER_BIN";
const RUNNER_OWNER_ENV = "AGENT_RUNNER_OWNER_ID";
const RUNNER_GRANT_ID_ENV = "AGENT_RUNNER_GRANT_ID";
const RUNNER_GRANT_REFERENCE_ENV = "AGENT_RUNNER_GRANT_REFERENCE";

export interface RunnerDispatcherConfig {
  bin: string;
  ownerId: string;
  grantId: string;
  accountId: string;
}

/**
 * Authenticated dispatcher configuration, read from the environment at call
 * time. The CLI itself owns authentication against the dispatcher
 * (`AGENT_RUNNER_OWNER_ID` + `AGENT_RUNNER_GRANT_REFERENCE`, optionally
 * `AGENT_RUNNER_GRANT_ID` / leader configuration). The v2 job carries no
 * owner/grant fields (Runner's submit door derives them from the grant),
 * but Dealer still fails closed here when the CLI's authentication
 * variables are missing, before any invocation. A
 * `leader:<name>` owner derives its grant id exactly as the Runner CLIs do
 * (`grant-leader-<name>-edit-1`) unless `AGENT_RUNNER_GRANT_ID` overrides.
 */
export function resolveRunnerDispatcherConfig(env: NodeJS.ProcessEnv = process.env): RunnerDispatcherConfig {
  const ownerId = env[RUNNER_OWNER_ENV]?.trim();
  if (!ownerId) {
    throw new RunnerConfigError(
      `runner dispatcher authentication is not configured: set ${RUNNER_OWNER_ENV} (and the grant credential env) — see docs/RUNNER_DISPATCHER.md`
    );
  }
  // The CLI authenticates with the grant *reference* credential; without
  // it every submission is rejected as owner_unauthorized by the CLI, so
  // fail closed here naming the missing variable (value never echoed).
  if (!env[RUNNER_GRANT_REFERENCE_ENV]?.trim()) {
    throw new RunnerConfigError(
      `runner dispatcher authentication is not configured: set ${RUNNER_GRANT_REFERENCE_ENV} — see docs/RUNNER_DISPATCHER.md`
    );
  }
  let grantId = env[RUNNER_GRANT_ID_ENV]?.trim() || null;
  if (!grantId && ownerId.startsWith("leader:")) {
    const name = ownerId.slice("leader:".length);
    if (name) grantId = `grant-leader-${name}-edit-1`;
  }
  if (!grantId) {
    throw new RunnerConfigError(
      `runner dispatcher authentication is not configured: set ${RUNNER_GRANT_ID_ENV} for owner ${ownerId} — see docs/RUNNER_DISPATCHER.md`
    );
  }
  return {
    bin: env[RUNNER_BIN_ENV]?.trim() || env.AGENT_RUNNER_BIN?.trim() || "agent-runner",
    ownerId,
    grantId,
    accountId: env.AGENT_RUNNER_ACCOUNT_ID?.trim() || ownerId,
  };
}

/** Encode a Runner cursor (`v1.<base64url {jobId, afterSeq}>`) from Dealer's numeric seq cursor. */
export function encodeRunnerCursor(jobId: string, afterSeq: number): string {
  return `v1.${Buffer.from(JSON.stringify({ jobId, afterSeq }), "utf8").toString("base64url")}`;
}

export function decodeRunnerCursor(encoded: unknown): { jobId: string; afterSeq: number } | null {
  if (typeof encoded !== "string" || !encoded.startsWith("v1.")) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded.slice(3), "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof parsed.jobId !== "string" || !Number.isInteger(parsed.afterSeq)) return null;
    return { jobId: parsed.jobId, afterSeq: parsed.afterSeq as number };
  } catch {
    return null;
  }
}

const RUNNER_CHILD_ENV_PREFIXES = ["AGENT_RUNNER_", "RUNNER_DISPATCHER_", "RUNNER_NODE_"] as const;
const RUNNER_CHILD_ENV_KEYS = new Set(["AGENT_RUNNER_BIN"]);

/**
 * Child environment for the dispatcher CLI: PATH plus the Runner
 * authentication/dispatcher variables only. Ambient coordinator secrets
 * (cloud keys, gh tokens, …) are never forwarded, and no value is ever
 * logged — the CLI child receives them solely to authenticate.
 */
function runnerChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  if (env.PATH) child.PATH = env.PATH;
  if (process.platform === "win32" && env.SystemRoot) child.SystemRoot = env.SystemRoot;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (RUNNER_CHILD_ENV_KEYS.has(key) || RUNNER_CHILD_ENV_PREFIXES.some((p) => key.startsWith(p))) {
      child[key] = value;
    }
  }
  return child;
}

interface RunnerWireJobLike {
  [key: string]: unknown;
}

/**
 * Dealer runtime -> agent-runner launch runtime. The Runner node selects
 * its launch adapter from `job.clientId` (service.js: a clientId naming a
 * launch runtime wins, anything else uses the node default), so the wire
 * `clientId` MUST carry this mapped value — a constant `dealer` clientId
 * would run every attempt (Codex, Cursor, …) through the node default.
 */
export const RUNNER_LAUNCH_RUNTIME_BY_DEALER_RUNTIME: Readonly<Record<string, string>> = {
  claude_code: "claude",
  codex_local: "codex",
  cursor_local: "cursor",
  muse_code: "muse",
};

export function runnerLaunchRuntimeFor(runtime: string | null | undefined): string | null {
  if (!runtime) return null;
  return RUNNER_LAUNCH_RUNTIME_BY_DEALER_RUNTIME[runtime] ?? null;
}

function runnerTempRefContract(job: RunnerJobV1): string {
  const tempBranch = job.ref.startsWith("refs/heads/") ? job.ref.slice("refs/heads/".length) : job.ref;
  if (job.role === "verification") {
    // Unreachable via the production client (submit refuses verification
    // jobs); kept fail-closed so no wire job can claim otherwise.
    throw new RunnerVerificationUnsupportedError();
  }
  if (job.jobProfile === "edit") {
    const lines = [
      "",
      "---",
      "Runner attempt contract:",
      `- This is a disposable checkout of ${job.baseSha ?? "(base)"} on branch ${tempBranch}; commit your work there.`,
      `- On successful completion the Runner node publishes your HEAD to exactly ${job.ref} through its fenced credential; do not push any ref yourself.`,
      "- Never push, merge or otherwise write the real branch, main, or any other ref; the coordinator imports and verifies the temp ref itself.",
      "- If you cannot complete the work on this branch, fail the attempt instead of writing any other ref.",
    ];
    // NOT-1847: a gated UI developer job's screenshots return on the temp
    // ref as ONE transport commit on top of the final code commit,
    // containing only the captured PNGs. The coordinator strips it at
    // import (pushed head = code HEAD, tree carries no visual path) and
    // extracts the PNGs for validation/reviewer staging. The receipt
    // names the CODE commit beneath the transport commit.
    if (job.requires?.includes(BROWSER_TOOL_REQUIREMENT)) {
      lines.push(
        `- Visual QA transport (only when you capture screenshots for a verified receipt): after your final code commit, capture the PNGs under ${VISUAL_QA_DIR_NAME}/ at that HEAD, then make ONE additional transport commit containing ONLY those PNG files (\`git add -f ${VISUAL_QA_DIR_NAME}/<name>.png ...\` and commit it) on top of the code commit. Name the CODE commit (the parent of the transport commit) as \`head:\` in your Visual QA receipt, not the transport commit. The coordinator strips the transport commit before push, so screenshots never land in the PR branch.`
      );
    }
    return lines.join("\n");
  }
  return [
    "",
    "---",
    "Runner attempt contract:",
    `- This is a disposable checkout of ${job.baseSha ?? "(base)"}; work only there.`,
    "- Publish nothing: never push, merge or otherwise write the real branch, main, or any other ref.",
  ].join("\n");
}

/**
 * NOT-1414: map a Dealer `RunnerJobV1` onto the agent-runner contract-v2
 * wire job (the copy in this repo's `contract/`). Dealer decides the job
 * content; Runner-known facts (owner, grant, account, idempotency,
 * createdAt) are taken from the authenticated grant at Runner's submit
 * door and are never stamped here. The workspace is the disposable repo
 * checkout at the exact base SHA (no coordinator local path rides the
 * job). The dispatcher `config` is accepted for call compatibility but no
 * longer contributes wire fields.
 * Exported for fixture inspection of the production mapping.
 */
export function toRunnerWireJob(job: RunnerJobV1, _config?: RunnerDispatcherConfig): RunnerWireJobLike {
  // agent-runner has no trusted command-executor role: its nodes ignore
  // the audit record and launch an agent from job.prompt. A verification
  // job submitted here could therefore never produce trusted per-command
  // outcomes — refuse it before any wire job exists (fail closed; the
  // coordinator's verification gate blocks instead of advancing on an
  // agent's say-so). See RunnerVerificationUnsupportedError.
  if (job.role === "verification") throw new RunnerVerificationUnsupportedError();
  // NOT-1389: the deck is part of the frozen per-job profile. A missing or
  // blank deck is a submit error — never silently replaced with a
  // hard-coded deck that would route the job somewhere it does not belong.
  const deckId = typeof job.deckId === "string" ? job.deckId.trim() : "";
  if (!deckId) throw new RunnerMissingDeckError(job.jobId);
  const launchRuntime = runnerLaunchRuntimeFor(job.runtime);
  if (!launchRuntime) {
    throw new Error(
      `unsupported runtime ${JSON.stringify(job.runtime ?? null)}: cannot map to a Runner launch runtime (clientId)`
    );
  }
  // NOT-1452: Dealer declares a self-contained job by carrying
  // placement {remote: true} — Runner then runs it on any capable node
  // (least busy first, NOT-1451). Dealer never sends a host. Every other
  // job carries no placement and takes Runner's default host.
  const selfContained = isSelfContainedRunnerJob(job);
  assertSelfContainedPrompt(job, runnerPromptGuardDirs());
  const mode: "edit" | "readonly" = job.jobProfile === "edit" ? "edit" : "readonly";
  const repository = canonicalRunnerRepository(job.repo);
  const tempBranch = job.ref.startsWith("refs/heads/") ? job.ref.slice("refs/heads/".length) : job.ref;
  const pinnedShaRaw = job.expectedSha ?? job.baseSha;
  const pinnedSha = pinnedShaRaw && SHA40_RE.test(pinnedShaRaw) ? pinnedShaRaw.toLowerCase() : null;
  // Real workspace contract: workspace.ref is the exact credential/publish
  // scope and workspace.sha pins the checkout. Edit jobs therefore
  // authorize the temp BRANCH and pin the base SHA; a SHA-valued ref would
  // be a detached checkout with no branch the fenced push may publish to.
  // Readonly reviewer jobs publish nothing, so their scope is the exact
  // detached base SHA checkout.
  const workspace: Record<string, unknown> = {};
  if (repository) workspace.repository = repository;
  workspace.ref = mode === "edit" ? tempBranch : (pinnedSha ?? tempBranch);
  if (pinnedSha) workspace.sha = pinnedSha;
  // Model and effort each ride the wire in exactly one place (top-level),
  // only as a non-empty string: v2 requires a non-empty string whenever
  // the property is present, so null/"" /whitespace count as unset and are
  // omitted entirely (the node applies its runtime default). A set value
  // is sent trimmed. There is no second audit copy to disagree with them.
  const wireModel = typeof job.model === "string" && job.model.trim() ? job.model.trim() : null;
  const wireEffort = typeof job.effort === "string" && job.effort.trim() ? job.effort.trim() : null;
  return {
    contractVersion: "2.0.0",
    id: `dealer:${job.attemptId}`,
    // The node selects its launch adapter from clientId (see
    // RUNNER_LAUNCH_RUNTIME_BY_DEALER_RUNTIME).
    clientId: launchRuntime,
    mode,
    deckId,
    workspace,
    prompt: job.prompt + runnerTempRefContract(job),
    ...(wireModel ? { model: wireModel } : {}),
    ...(wireEffort ? { effort: wireEffort } : {}),
    // NOT-1822: the capability request rides top-level `requires`, the
    // field the pinned Runner 0.15.0 contract ships and its node selection
    // reads (placement + browser attach). Only a non-empty list is sent;
    // every other job carries no `requires` key at all.
    ...(job.requires && job.requires.length > 0 ? { requires: [...job.requires] } : {}),
    // Placement rides only a self-contained job (NOT-1452): Dealer
    // declares the job self-contained and Runner decides where it runs.
    // No `result`: Dealer judges its own reports. Permission narrowing
    // is implied by `mode`.
    ...(selfContained ? { placement: { remote: true } } : {}),
    // NOT-1458: a developer job lists its frozen ticket files and a
    // reviewer job lists its staged visual evidence; Runner delivers the
    // staged bytes into the node's checkout at these paths. Operator and
    // file-free jobs carry no `inputFiles` key.
    ...((job.role === "developer" || job.role === "reviewer") && job.inputFiles && job.inputFiles.length > 0
      ? {
          inputFiles: job.inputFiles.map((f) => ({
            path: f.path,
            sha256: f.sha256,
            sizeBytes: f.sizeBytes,
          })),
        }
      : {}),
    audit: {
      role: job.role,
      issueId: job.issueId,
      attemptId: job.attemptId,
      // NOT-1822: the pilot capability request (e.g. tool:browser) also
      // rides the audit record for traceability; the scheduling copy is the
      // top-level `requires` above, which Runner 0.15.0 reads for node
      // selection and browser attach. Absent entirely when the job carries
      // none.
      ...(job.requires && job.requires.length > 0 ? { requires: [...job.requires] } : {}),
    },
  };
}

type RunnerWireStatus = "queued" | "running" | "completed" | "failed" | "canceled" | "lost";

/**
 * NOT-1389: an unrecognized wire status is a contract error
 * (`RunnerUnknownStatusError`), never an implicit `queued` — a status
 * Dealer cannot classify must surface loudly instead of parking the
 * attempt in an unbounded queue wait.
 */
function mapRunnerStatus(status: unknown): RunnerJobStatus {
  switch (status as RunnerWireStatus) {
    case "queued":
    case "running":
    case "failed":
    case "lost":
      return status as RunnerJobStatus;
    case "completed":
      return "succeeded";
    case "canceled":
      return "cancelled";
    default:
      throw new RunnerUnknownStatusError(status);
  }
}

interface RunnerWireEvent {
  nodeId?: unknown;
  seq?: unknown;
  kind?: unknown;
  ts?: unknown;
  payload?: Record<string, unknown>;
}

function wireEventsOf(payload: Record<string, unknown>): RunnerWireEvent[] {
  return Array.isArray(payload.events) ? (payload.events as RunnerWireEvent[]) : [];
}

function terminalEventOf(events: RunnerWireEvent[]): RunnerWireEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.kind === "terminal") return events[i]!;
  }
  return null;
}

interface SubmittedRunnerJobContext {
  jobId: string;
  role: RunnerJobRole;
  repo: string;
  ref: string;
  baseSha: string | null;
  expectedSha?: string;
  commands?: string[];
  /** Full deterministic job, durably persisted before dispatch so a
   * restart before dispatcher acceptance can resubmit the identical job
   * (same id/ref/prompt) instead of stranding on `job_not_found`. */
  job?: RunnerJobV1;
}

function submittedContextOf(job: RunnerJobV1): SubmittedRunnerJobContext {
  return {
    jobId: job.jobId,
    role: job.role,
    repo: job.repo,
    ref: job.ref,
    baseSha: job.baseSha ?? null,
    ...(job.expectedSha !== undefined ? { expectedSha: job.expectedSha } : {}),
    ...(job.commands !== undefined ? { commands: [...job.commands] } : {}),
  };
}

const submittedWireJobs = new Map<string, RunnerJobV1>();

/** Durable (session-metadata) copy of a submitted job's identity fields,
 * keyed by job id on the attempt session. A coordinator restart loses the
 * in-memory map above; this record is what lets a resumed poll still
 * reconstruct the result (temp ref, pinned SHA, verification commands)
 * and resolve the pushed head — never by guessing from wire events. */
function submittedJobRecordKey(jobId: string): string {
  return `runnerSubmittedJob:${jobId}`;
}

function persistSubmittedJobRecord(job: RunnerJobV1): void {
  try {
    mergeSessionMetadata(job.attemptId, {
      // Identity fields plus the full deterministic job: the full copy is
      // what a pre-acceptance restart resubmits (session metadata only —
      // never logged, never sent anywhere but the dispatcher submit).
      [submittedJobRecordKey(job.jobId)]: JSON.stringify({ ...submittedContextOf(job), job }),
    });
  } catch {
    // Best-effort durability: the in-memory map still serves this process;
    // a missing session row (direct client use) has nowhere to persist.
  }
}

function sessionIdFromRunnerJobId(jobId: string): string | null {
  if (jobId.startsWith("dealer-verify:")) {
    const rest = jobId.slice("dealer-verify:".length);
    const idx = rest.lastIndexOf(":");
    return idx > 0 ? rest.slice(0, idx) : null;
  }
  if (jobId.startsWith("dealer:")) return jobId.slice("dealer:".length) || null;
  return null;
}

function readSubmittedJobRecord(jobId: string): SubmittedRunnerJobContext | null {
  const sessionId = sessionIdFromRunnerJobId(jobId);
  if (!sessionId) return null;
  const session = getWorkerSession(sessionId);
  if (!session?.metadataJson) return null;
  try {
    const meta = JSON.parse(session.metadataJson) as Record<string, unknown>;
    const raw = meta[submittedJobRecordKey(jobId)];
    if (typeof raw !== "string") return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.jobId !== jobId) return null;
    if (typeof parsed.role !== "string" || typeof parsed.repo !== "string" || typeof parsed.ref !== "string") return null;
    const rawJob = parsed.job;
    const job =
      rawJob && typeof rawJob === "object" && !Array.isArray(rawJob)
        ? (rawJob as Record<string, unknown>)
        : null;
    const validJob =
      job && job.jobId === jobId && typeof job.prompt === "string" && typeof job.role === "string" &&
      typeof job.repo === "string" && typeof job.ref === "string" && typeof job.attemptId === "string"
        ? (job as unknown as RunnerJobV1)
        : null;
    return {
      jobId,
      role: parsed.role as RunnerJobRole,
      repo: parsed.repo,
      ref: parsed.ref,
      baseSha: typeof parsed.baseSha === "string" ? parsed.baseSha : null,
      ...(typeof parsed.expectedSha === "string" ? { expectedSha: parsed.expectedSha } : {}),
      ...(Array.isArray(parsed.commands)
        ? { commands: parsed.commands.filter((c): c is string => typeof c === "string") }
        : {}),
      ...(validJob ? { job: validJob } : {}),
    };
  } catch {
    return null;
  }
}

function rememberSubmittedJob(job: RunnerJobV1): void {
  submittedWireJobs.set(job.jobId, job);
  persistSubmittedJobRecord(job);
  if (submittedWireJobs.size > 256) {
    const oldest = submittedWireJobs.keys().next().value;
    if (oldest) submittedWireJobs.delete(oldest);
  }
}

/** Test seam: drop the in-memory submitted-job map (records persist). */
export function clearSubmittedRunnerJobsForTests(): void {
  submittedWireJobs.clear();
}

function submittedContextFor(jobId: string): SubmittedRunnerJobContext | null {
  const inMemory = submittedWireJobs.get(jobId);
  if (inMemory) return submittedContextOf(inMemory);
  return readSubmittedJobRecord(jobId);
}

interface CliResult {
  stdout: string;
}

/**
 * Run one dispatcher CLI command (argv array only — never a shell string, so
 * prompt/job content can never be interpreted as a program). Classifies
 * failures: an absent/unreachable dispatcher is transient (the persisted
 * job id drives the existing retry state machine); recognized service
 * codes surface as terminal errors carrying the code only, never raw
 * stderr (which could echo request material).
 */
async function runRunnerCli(
  config: RunnerDispatcherConfig,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number; jobFile?: string } = {}
): Promise<CliResult> {
  const exec = promisify(execFile);
  try {
    const { stdout } = await exec(config.bin, args, {
      env: opts.env ?? runnerChildEnv(process.env),
      timeout: opts.timeoutMs ?? 15_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: String(stdout) };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown; killed?: unknown };
    const stderrText = typeof e.stderr === "string" ? e.stderr : "";
    let code: string | null = null;
    let message: string | null = null;
    try {
      const parsed = JSON.parse(stderrText.trim()) as { error?: { code?: unknown; message?: unknown } };
      if (typeof parsed?.error?.code === "string") code = parsed.error.code;
      if (typeof parsed?.error?.message === "string" && parsed.error.message.trim()) message = parsed.error.message;
    } catch {
      // Non-JSON stderr: classify by spawn failure below.
    }
    if (code === "transport_error" || code === null) {
      const detail =
        e.code === "ENOENT"
          ? `runner CLI not found (${config.bin})`
          : e.killed
            ? "runner CLI timed out"
            : "runner dispatcher unreachable";
      throw new RunnerTransientError(`${detail} while running agent-runner ${args[0] ?? ""}`.trim());
    }
    if (code === "job_not_found") {
      throw new RunnerJobNotFoundError(
        `runner ${args[0] ?? "job"} failed: job_not_found`,
        args[0] === "status" || args[0] === "cancel" ? (args[1] ?? null) : null
      );
    }
    if (code === "unschedulable") {
      // NOT-1414: Runner rejected the job as unschedulable on every node.
      // Carry Runner's own reason (message) to the hold path; never a
      // transient retry.
      throw new RunnerUnschedulableError(message ?? "Runner cannot schedule this job on any node");
    }
    const reason = args[0] === "submit" && message ? `: ${message.trim()}` : "";
    throw new Error(`runner ${args[0] ?? "job"} failed: ${code}${reason}`);
  }
}

function parseCliJson(stdout: string, command: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new Error(`runner ${command} returned malformed output`);
}

const TERMINAL_RUNNER_STATUSES: ReadonlySet<RunnerJobStatus> = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "lost",
  "cancelled",
]);

function viewFromWire(
  jobId: string,
  payload: Record<string, unknown>,
  fallbackCursor: number,
  submitted: SubmittedRunnerJobContext | null
): RunnerJobView {
  const events = wireEventsOf(payload);
  const mappedEvents = events
    .filter((e) => Number.isInteger(e.seq))
    .sort((a, b) => (a.seq as number) - (b.seq as number))
    .map((e) => ({
      seq: e.seq as number,
      chunk: e.kind === "log" && typeof e.payload?.text === "string" ? (e.payload.text as string) : "",
    }));
  const status = mapRunnerStatus(payload.status);
  const decoded = decodeRunnerCursor(payload.cursor);
  const cursor =
    decoded?.afterSeq ??
    (typeof payload.seq === "number" ? payload.seq : undefined) ??
    (mappedEvents.length ? mappedEvents[mappedEvents.length - 1]!.seq : fallbackCursor);
  const terminal = terminalEventOf(events);
  const queuedEvent = [...events].reverse().find((e) => e.kind === "status" && e.payload?.status === "queued");
  const queuedTs = typeof queuedEvent?.ts === "number" ? new Date(queuedEvent.ts).toISOString() : null;
  // NOT-1389: expose the Runner's wait reason. It rides the queued status
  // EVENT's payload; a queued snapshot may also carry it top-level. The
  // latest queued event wins when a batch carries more than one.
  const queuedReason =
    typeof queuedEvent?.payload?.reason === "string" && queuedEvent.payload.reason
      ? (queuedEvent.payload.reason as string)
      : status === "queued" && typeof payload.reason === "string" && payload.reason
        ? (payload.reason as string)
        : null;
  const snapshotTs = typeof payload.ts === "number" ? new Date(payload.ts).toISOString() : null;
  // Artifact events carry only an artifactRef (mediaType/sizeBytes) — they
  // are evidence pointers for the result, never a head SHA source.
  const artifacts: string[] = [];
  for (const e of events) {
    if (e.kind === "artifact" && typeof e.payload?.artifactRef === "string" && e.payload.artifactRef) {
      if (!artifacts.includes(e.payload.artifactRef)) artifacts.push(e.payload.artifactRef);
    }
  }
  let result: RunnerJobResult | null = null;
  if (terminal || TERMINAL_RUNNER_STATUSES.has(status)) {
    const tp = (terminal?.payload ?? {}) as Record<string, unknown>;
    let exitCode = typeof tp.exitCode === "number" ? tp.exitCode : status === "succeeded" ? 0 : 1;
    // Terminal diagnostics are not publication evidence — ref and
    // head are reconstructed from the submitted job, never the terminal
    // payload: ref is the fenced temp ref we submitted; head is the pinned
    // SHA for verification, the reviewed tip for readonly reviewers, and
    // (for edit attempts) resolved async from the pushed temp ref by the
    // CLI client below. Anything unresolvable stays null and the import
    // fence fails closed downstream.
    let headSha: string | null = null;
    if (submitted) {
      if (submitted.role === "verification") {
        const pinned = submitted.expectedSha ?? submitted.baseSha;
        headSha = pinned && SHA40_RE.test(pinned) ? pinned.toLowerCase() : null;
      } else if (submitted.role === "reviewer") {
        headSha = submitted.baseSha && SHA40_RE.test(submitted.baseSha) ? submitted.baseSha.toLowerCase() : null;
      }
    }
    let commands: RunnerJobResult["commands"];
    if (submitted?.role === "verification" && submitted.commands && submitted.commands.length > 0) {
      // The agent-runner node has no trusted command executor, so no log
      // text (agent-emitted markers included) can ever prove a command
      // passed. A resumed/legacy verification view reports every command
      // unknown and a nonzero exit — the receipt gate blocks on it.
      commands = submitted.commands.map((command) => ({
        command,
        outcome: "unknown" as const,
        detail: "runner_verification_unsupported: no trusted command executor on agent-runner",
      }));
      exitCode = 1;
    }
    result = {
      ref: submitted?.ref ?? "",
      headSha: headSha as unknown as string,
      baseSha: submitted?.baseSha ?? null,
      exitCode,
      ...(commands ? { commands } : {}),
      ...(artifacts.length ? { artifacts } : {}),
    };
  }
  const nodeId = terminal?.nodeId ?? payload.nodeId;
  const failure = terminal?.payload?.failure ?? payload.failure;
  return {
    ...(typeof nodeId === "string" ? { nodeId } : {}),
    ...(failure && typeof failure === "object" && !Array.isArray(failure)
      ? { failure: failure as Record<string, unknown> } : {}),
    jobId: typeof payload.jobId === "string" ? payload.jobId : jobId,
    status,
    cursor,
    events: mappedEvents,
    queuedAtRunner: queuedTs ?? (status === "queued" ? snapshotTs : null),
    queuedReason,
    result,
    error:
      typeof payload.reason === "string"
        ? payload.reason
        : typeof terminal?.payload?.reason === "string"
          ? (terminal.payload.reason as string)
          : status === "queued"
            ? queuedReason
            : null,
  };
}

export const RUNNER_REMOTE_URL_ENV = "AGENT_DEALER_RUNNER_REMOTE_URL";

/**
 * Remote URL whose temp ref the coordinator resolves the pushed head from:
 * an explicit operator override (fixtures / non-GitHub remotes), else the
 * canonical `https://github.com/<owner>/<repo>.git` for the job's repo.
 * Overrides are operator configuration, never job-supplied data.
 */
function resolveRunnerRemoteUrl(repo: string): string | null {
  const override = process.env[RUNNER_REMOTE_URL_ENV]?.trim();
  if (override) {
    if (override.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(override)) return null;
    return override;
  }
  const canonical = canonicalRunnerRepository(repo);
  return canonical ? `https://github.com/${canonical}.git` : null;
}

/**
 * Resolve the head the Runner node fenced-pushed to the attempt's temp ref
 * (`git ls-remote <url> <ref>`, argv array — no shell). The wire terminal
 * event never carries this SHA; the remote temp ref is the ground truth
 * the coordinator's import fence verifies anyway. Any failure returns
 * null (fail closed: no import), and error detail is never surfaced.
 */
async function resolvePushedRunnerHeadSha(context: SubmittedRunnerJobContext): Promise<string | null> {
  const url = resolveRunnerRemoteUrl(context.repo);
  if (!url) return null;
  try {
    const { stdout } = await runGit("git", ["ls-remote", url, context.ref], {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    });
    for (const line of String(stdout).split("\n")) {
      const match = /^([0-9a-f]{40})\t(\S+)\s*$/.exec(line.trim());
      if (match && match[2] === context.ref) return match[1]!.toLowerCase();
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * NOT-1390: resolve the head a node fenced-pushed before an unsuccessful
 * edit terminal (failed / timed_out / cancelled). The wire terminal still
 * carries no SHA — the remote temp ref is the ground truth, exactly as for
 * a succeeded job. A head equal to the base pin is the coordinator's own
 * pre-submit export, not published work, so it resolves to null (stale):
 * callers must not treat it as progress. Succeeded jobs keep the historical
 * behaviour (the pin itself is a legitimate no-progress head there).
 */
async function resolveUnsuccessfulPublishedHead(
  context: SubmittedRunnerJobContext | null,
  status: RunnerJobStatus
): Promise<string | null> {
  if (!context) return null;
  if (context.role !== "developer" && context.role !== "operator") return null;
  const head = await resolvePushedRunnerHeadSha(context);
  if (!head) return null;
  if (status !== "succeeded" && context.baseSha && head === context.baseSha.toLowerCase()) return null;
  return head;
}

/**
 * Async result reconstruction the synchronous wire mapping cannot do: an
 * edit attempt's head is resolved from the remote temp ref the node
 * pushed. (Verification results are never reconstructed from log text —
 * see viewFromWire.) Events/cursor returned to the caller are untouched;
 * only `result` is enriched.
 */
async function enrichRunnerView(
  view: RunnerJobView,
  context: SubmittedRunnerJobContext | null
): Promise<RunnerJobView> {
  if (!view.result || !context) return view;
  let result = view.result;
  if (
    (context.role === "developer" || context.role === "operator") &&
    !result.headSha &&
    (view.status === "succeeded" ||
      view.status === "failed" ||
      view.status === "timed_out" ||
      view.status === "cancelled")
  ) {
    const head = await resolveUnsuccessfulPublishedHead(context, view.status);
    if (head) result = { ...result, headSha: head };
  }
  return result === view.result ? view : { ...view, result };
}

/**
 * NOT-1838: the in-process status poll. `get` used to spawn one
 * `agent-runner status` CLI process per active attempt per poll
 * interval; the process start (loading the whole Runner to send one
 * HTTP request) was the CPU cost. Dealer now keeps one long-lived
 * `createSubmitClient({ transport: createHttpTransport(...) })` from
 * the same endpoint/owner/grant settings it passes to the CLI, and
 * calls `client.resume(jobId, { cursor })` — the exact RPC the CLI's
 * `status --cursor` sends (`job.resume` on `POST /v1/rpc`). `submit`
 * and `cancel` stay on the CLI (once per job).
 *
 * This is only sound because Dealer's `@not-so-fat/agent-runner`
 * dependency is pinned to the same commit the box deploys (v0.16.0,
 * `105b41a…`): the in-process client validates snapshots/events with
 * its own protocol schemas, so a stale pin would speak a dead
 * protocol. A dispatcher whose envelope version still differs fails
 * with `RunnerProtocolMismatchError`, never a silent queue wait.
 */
interface RunnerPollResumeResult {
  events?: unknown[];
  cursor?: unknown;
  status?: Record<string, unknown>;
}

interface RunnerPollClientLike {
  resume(jobId: string, opts: { cursor: string; timeoutMs?: number }): Promise<RunnerPollResumeResult>;
  status?(jobId: string, opts?: { timeoutMs?: number }): Promise<Record<string, unknown>>;
}

interface RunnerPollClientHandle {
  client: RunnerPollClientLike;
  /** The protocol version the bundled client speaks (envelope check). */
  expectedVersion: string | null;
  /**
   * The protocol mismatch belonging to the poll request currently
   * executing in this async context, if any. For the real handle this
   * reads the per-request scope `get` opens around each resume/status
   * call, so concurrent polls never observe each other's mismatch.
   * Test fakes return their own closure value instead.
   */
  protocolMismatch(): RunnerProtocolMismatchError | null;
}

/**
 * NOT-1838 repair: one scope per poll request. The long-lived poll
 * handle is shared by every active job, so a mismatch recorded in
 * handle-wide mutable state let concurrent polls receive each other's
 * outcome — a valid response clearing the record turned a skewed
 * poll transient, and a skewed response poisoned a valid poll. The
 * scope travels with the request's async context instead: the fetch
 * seam records the mismatch (and the raw wire status, for the
 * unknown-status mapping below) on the scope of the request that
 * produced it, and `get` reads only its own scope.
 */
interface RunnerPollRequestScope {
  mismatch: RunnerProtocolMismatchError | null;
  rawStatus: string | null;
}

const runnerPollRequestScope = new AsyncLocalStorage<RunnerPollRequestScope>();

type RunnerPollClientFactory = (
  config: RunnerDispatcherConfig,
  env: NodeJS.ProcessEnv
) => Promise<RunnerPollClientHandle>;

let runnerPollClientFactoryForTests: RunnerPollClientFactory | null = null;
let runnerPollClientCache: { key: string; handle: Promise<RunnerPollClientHandle> } | null = null;

/** Test seam: inject a fake poll client (or restore the real one with null). */
export function setRunnerPollClientFactoryForTests(factory: RunnerPollClientFactory | null): void {
  runnerPollClientFactoryForTests = factory;
  runnerPollClientCache = null;
}

let runnerPollModulesPromise: Promise<{
  createSubmitClient: (opts: Record<string, unknown>) => RunnerPollClientLike;
  createHttpTransport: (opts: Record<string, unknown>) => unknown;
  PROTOCOL_NAME: string;
  PROTOCOL_VERSION: string;
  createLeaderGrant: (name: string, opts: { reference: string; deckIds: string[] }) => { id: string };
}> | null = null;

function loadRunnerPollModules(): Promise<{
  createSubmitClient: (opts: Record<string, unknown>) => RunnerPollClientLike;
  createHttpTransport: (opts: Record<string, unknown>) => unknown;
  PROTOCOL_NAME: string;
  PROTOCOL_VERSION: string;
  createLeaderGrant: (name: string, opts: { reference: string; deckIds: string[] }) => { id: string };
}> {
  runnerPollModulesPromise ??= (async () => {
    const [clientMod, httpMod, protocolMod] = await Promise.all([
      importRunnerModule("@not-so-fat/agent-runner/client"),
      importRunnerModule("@not-so-fat/agent-runner/http"),
      importRunnerModule("@not-so-fat/agent-runner/protocol"),
    ]);
    return {
      createSubmitClient: clientMod.createSubmitClient,
      createHttpTransport: httpMod.createHttpTransport,
      PROTOCOL_NAME: protocolMod.PROTOCOL_NAME,
      PROTOCOL_VERSION: protocolMod.PROTOCOL_VERSION,
      createLeaderGrant: protocolMod.createLeaderGrant,
    };
  })();
  return runnerPollModulesPromise;
}

/**
 * The configured leader's provisioned deck ids from
 * `AGENT_RUNNER_LEADERS` (`<name>:<deck>[|<deck>...]` entries separated
 * by commas) — the same parsing the Runner CLI's `httpClient` does, so
 * a configured `leader:<name>` owner authenticates in-process with its
 * full deck-bound grant exactly as the CLI would. Null when the owner
 * is not a configured leader. A malformed entry fails closed naming
 * the variable (values are never echoed).
 */
function runnerConfiguredLeaderDeckIds(env: NodeJS.ProcessEnv, ownerId: string): string[] | null {
  if (!ownerId.startsWith("leader:")) return null;
  const name = ownerId.slice("leader:".length);
  const raw = env.AGENT_RUNNER_LEADERS?.trim();
  if (!raw) return null;
  const seen = new Set<string>();
  let found: string[] | null = null;
  for (const part of raw.split(",")) {
    const entry = part.trim();
    const separator = entry.indexOf(":");
    const entryName = separator > 0 ? entry.slice(0, separator).trim() : "";
    const decksPart = separator > 0 ? entry.slice(separator + 1) : "";
    const deckIds = decksPart ? decksPart.split("|").map((deck) => deck.trim()) : [];
    if (!entryName || deckIds.length === 0 || deckIds.some((deckId) => !deckId)) {
      throw new RunnerConfigError(
        "runner dispatcher authentication is not configured: AGENT_RUNNER_LEADERS entries must be <name>:<deck>[|<deck>...] with no empty deck entries"
      );
    }
    if (seen.has(entryName)) {
      throw new RunnerConfigError(
        "runner dispatcher authentication is not configured: AGENT_RUNNER_LEADERS lists a duplicate leader"
      );
    }
    seen.add(entryName);
    if (entryName === name) found = deckIds;
  }
  return found;
}

async function createRealRunnerPollClient(
  config: RunnerDispatcherConfig,
  env: NodeJS.ProcessEnv
): Promise<RunnerPollClientHandle> {
  const mods = await loadRunnerPollModules();
  const endpoint = env.AGENT_RUNNER_DISPATCHER?.trim() || "127.0.0.1:2210";
  const reference = env[RUNNER_GRANT_REFERENCE_ENV]?.trim() ?? "";
  // The HTTP transport discards the dispatcher's response envelope
  // (protocol/version) and synthesizes its own, so the version check
  // rides the fetch seam: a mismatched envelope is recorded on the
  // requesting poll's own scope (and the fetch rejected, which the
  // submit client surfaces as a transport error) and `get` rethrows
  // that scope's mismatch as the named error. The record is strictly
  // per-request — never handle-wide mutable state — because one
  // long-lived handle serves every active job concurrently: a valid
  // response must not clear another poll's mismatch, and a skewed
  // response must not poison a valid poll.
  const checkingFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input as Parameters<typeof fetch>[0], init);
    let thisMismatch: RunnerProtocolMismatchError | null = null;
    try {
      const body = JSON.parse(await response.clone().text()) as Record<string, unknown>;
      if (body && typeof body === "object" && ("version" in body || "protocol" in body)) {
        const scope = runnerPollRequestScope.getStore();
        // Capture the raw wire status for this request before any
        // validation: the submit client rejects an unknown status
        // snapshot (`invalid_status`) before Dealer's wire mapping can
        // name it, so `get` recovers the offending string from here
        // and keeps the `RunnerUnknownStatusError` handling.
        const payload = body.payload as Record<string, unknown> | undefined;
        const wireStatus = (payload?.status as Record<string, unknown> | undefined)?.status;
        if (scope && typeof wireStatus === "string") scope.rawStatus = wireStatus;
        if (body.protocol !== mods.PROTOCOL_NAME || body.version !== mods.PROTOCOL_VERSION) {
          thisMismatch = new RunnerProtocolMismatchError(body.version ?? null, mods.PROTOCOL_VERSION);
          if (scope) scope.mismatch = thisMismatch;
          throw new Error("runner protocol mismatch");
        }
      }
    } catch (err) {
      if (thisMismatch) throw err;
      // Non-JSON bodies fall through: the transport reports them.
    }
    return response;
  };
  const transport = mods.createHttpTransport({ endpoint, fetchFn: checkingFetch });
  let client: RunnerPollClientLike;
  const leaderDeckIds = runnerConfiguredLeaderDeckIds(env, config.ownerId);
  if (leaderDeckIds) {
    const name = config.ownerId.slice("leader:".length);
    const grant = mods.createLeaderGrant(name, { reference, deckIds: leaderDeckIds });
    const envGrantId = env[RUNNER_GRANT_ID_ENV]?.trim();
    if (envGrantId && envGrantId !== grant.id) {
      throw new RunnerConfigError(
        `runner dispatcher authentication is not configured: ${RUNNER_GRANT_ID_ENV} does not match the leader grant for owner ${config.ownerId}`
      );
    }
    client = mods.createSubmitClient({ transport, grant, ownerId: config.ownerId });
  } else {
    client = mods.createSubmitClient({
      transport,
      ownerId: config.ownerId,
      grantId: config.grantId,
      authReference: reference,
    });
  }
  return {
    client,
    expectedVersion: mods.PROTOCOL_VERSION,
    protocolMismatch: () => runnerPollRequestScope.getStore()?.mismatch ?? null,
  };
}

/**
 * The one long-lived poll client for the current dispatcher
 * configuration (endpoint + owner + grant), rebuilt when the
 * configuration changes. The cache key never leaves the process and
 * the grant reference is never logged.
 */
function runnerPollClientFor(
  config: RunnerDispatcherConfig,
  env: NodeJS.ProcessEnv = process.env
): Promise<RunnerPollClientHandle> {
  const key = JSON.stringify([
    env.AGENT_RUNNER_DISPATCHER?.trim() || "",
    config.ownerId,
    config.grantId,
    env[RUNNER_GRANT_REFERENCE_ENV]?.trim() || "",
    env.AGENT_RUNNER_LEADERS?.trim() || "",
  ]);
  if (runnerPollClientFactoryForTests) {
    runnerPollClientCache ??= {
      key,
      handle: runnerPollClientFactoryForTests(config, env),
    };
    if (runnerPollClientCache.key !== key) {
      runnerPollClientCache = { key, handle: runnerPollClientFactoryForTests(config, env) };
    }
    return runnerPollClientCache.handle;
  }
  if (!runnerPollClientCache || runnerPollClientCache.key !== key) {
    runnerPollClientCache = { key, handle: createRealRunnerPollClient(config, env) };
    // A failed creation (e.g. an unbuilt package) must not poison the
    // cache forever: drop it so the next poll retries the import.
    runnerPollClientCache.handle.catch(() => {
      if (runnerPollClientCache?.key === key) runnerPollClientCache = null;
    });
  }
  return runnerPollClientCache.handle;
}

/**
 * Map an in-process poll failure onto the handling the CLI status poll
 * produced: an unreachable dispatcher is transient (the attempt keeps
 * retrying on its persisted job id), `job_not_found` keeps its typed
 * recovery error, an unknown job status keeps
 * `RunnerUnknownStatusError` (the pinned client validates snapshots
 * before Dealer's wire mapping can see the status, so an
 * `invalid_status` rejection caused by an unrecognized status string
 * is recovered here from the request scope's raw wire status), any
 * other invalid snapshot/event is the named protocol mismatch, and
 * recognized service codes surface by code only. The mismatch (when
 * present) is the one recorded on this poll's own request scope —
 * never another concurrent poll's.
 */
function mapRunnerPollError(
  err: unknown,
  jobId: string,
  handle: RunnerPollClientHandle | null,
  scope?: RunnerPollRequestScope | null
): Error {
  const mismatch = scope?.mismatch ?? handle?.protocolMismatch() ?? null;
  if (mismatch) return mismatch;
  if (err instanceof RunnerProtocolMismatchError || err instanceof RunnerConfigError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  const codeText = typeof code === "string" ? code : null;
  if (codeText === "transport_error") {
    return new RunnerTransientError("runner dispatcher unreachable while running agent-runner status");
  }
  if (codeText === "job_not_found") {
    return new RunnerJobNotFoundError("runner status failed: job_not_found", jobId);
  }
  if (codeText === "unschedulable") {
    return new RunnerUnschedulableError(err instanceof Error ? err.message : "Runner cannot schedule this job on any node");
  }
  if (codeText === "invalid_status") {
    const rawStatus = scope?.rawStatus ?? null;
    const message = err instanceof Error ? err.message : "";
    const dealerKnown = ["queued", "running", "completed", "failed", "canceled", "lost"];
    if ((rawStatus !== null && !dealerKnown.includes(rawStatus)) || /status must be one of/.test(message)) {
      return new RunnerUnknownStatusError(rawStatus);
    }
    return new RunnerProtocolMismatchError(null, handle?.expectedVersion ?? null, codeText);
  }
  if (codeText === "invalid_event") {
    return new RunnerProtocolMismatchError(null, handle?.expectedVersion ?? null, codeText);
  }
  return new Error(`runner status failed: ${codeText ?? "service_error"}`);
}

/**
 * Production transport over the authenticated agent-runner CLI for
 * `submit`/`cancel` (once per job) and the in-process HTTP client for
 * the status/event poll (`get`, every poll interval). Error messages
 * carry codes only — never the job prompt or any credential material.
 * An unavailable dispatcher surfaces as `RunnerTransientError` so the
 * existing state machine keeps the attempt queued/recoverable on its
 * persisted job id. (Standalone Dealer never reaches this client:
 * with no Runner configured, `getRunnerJobClient` returns the
 * in-process local client.)
 */
export const runnerCliJobClient: RunnerJobClient = {
  async submit(job) {
    const config = resolveRunnerDispatcherConfig();
    const wire = toRunnerWireJob(job, config);
    rememberSubmittedJob(job);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-job-"));
    const jobPath = path.join(dir, "job.json");
    try {
      // The job file carries the prompt: private (0600) and removed after
      // the invocation, passsed by path in argv — never via a shell string.
      fs.writeFileSync(jobPath, JSON.stringify(wire), { mode: 0o600 });
      // NOT-1458: the frozen ticket files travel with the job — one
      // `--input-file <path>=<stored file>` per declared entry; the CLI
      // stages the local bytes with the dispatcher under its claim fence.
      const submitArgs = ["submit", "--job", jobPath];
      if ((job.role === "developer" || job.role === "reviewer") && job.inputFiles) {
        for (const f of job.inputFiles) {
          if (!f.storedPath) {
            throw new Error(`runner input file ${f.path} has no stored bytes to submit`);
          }
          submitArgs.push("--input-file", `${f.path}=${f.storedPath}`);
        }
      }
      const { stdout } = await runRunnerCli(config, submitArgs);
      const payload = parseCliJson(stdout, "submit");
      return enrichRunnerView(viewFromWire(job.jobId, payload, 0, submittedContextOf(job)), submittedContextOf(job));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  async get(jobId, cursor) {
    const config = resolveRunnerDispatcherConfig();
    const context = submittedContextFor(jobId);
    let handle: RunnerPollClientHandle | null = null;
    // This poll's own scope: the fetch seam records this request's
    // protocol mismatch and raw wire status here, never on handle-wide
    // state shared with concurrent polls (see RunnerPollRequestScope).
    const scope: RunnerPollRequestScope = { mismatch: null, rawStatus: null };
    let resumed: RunnerPollResumeResult;
    try {
      const pollHandle = await runnerPollClientFor(config);
      handle = pollHandle;
      resumed = await runnerPollRequestScope.run(scope, async () => {
        try {
          return await pollHandle.client.resume(jobId, {
            cursor: encodeRunnerCursor(jobId, cursor),
            timeoutMs: 15_000,
          });
        } catch (err) {
          // Test fakes surface their mismatch through the handle rather
          // than the scope; capture it onto this request's scope while
          // still inside it (the real handle reads the scope itself).
          scope.mismatch ??= pollHandle.protocolMismatch();
          throw err;
        }
      });
    } catch (err) {
      if (err instanceof RunnerConfigError || err instanceof RunnerProtocolMismatchError) throw err;
      const mismatch = scope.mismatch ?? handle?.protocolMismatch() ?? null;
      if (mismatch) throw mismatch;
      // Client construction failures (package import, fetch seam) are
      // transport failures to the poll loop: transient, exactly like an
      // unreachable dispatcher on the CLI path. Coded resume failures
      // (job_not_found, invalid_status, …) map by code instead.
      const code = (err as { code?: unknown } | null)?.code;
      if (typeof code !== "string") {
        throw new RunnerTransientError("runner dispatcher unreachable while running agent-runner status");
      }
      throw mapRunnerPollError(err, jobId, handle, scope);
    }
    const ownMismatch = scope.mismatch ?? handle.protocolMismatch();
    if (ownMismatch) throw ownMismatch;
    // Mirror the CLI's `status --cursor`: resume first, and only fall
    // back to a plain status fetch when the resume reply carried no
    // snapshot (the post-resume snapshot is the current one).
    let snapshot = resumed.status;
    if (!snapshot && handle.client.status) {
      const pollHandle = handle;
      try {
        snapshot = await runnerPollRequestScope.run(scope, async () => {
          try {
            return await pollHandle.client.status!(jobId, { timeoutMs: 15_000 });
          } catch (err) {
            scope.mismatch ??= pollHandle.protocolMismatch();
            throw err;
          }
        });
      } catch (err) {
        throw mapRunnerPollError(err, jobId, handle, scope);
      }
      if (scope.mismatch) throw scope.mismatch;
    }
    const payload = {
      ...(snapshot ?? {}),
      events: Array.isArray(resumed.events) ? resumed.events : [],
      cursor: resumed.cursor,
    } as Record<string, unknown>;
    return enrichRunnerView(viewFromWire(jobId, payload, cursor, context), context);
  },
  async cancel(jobId) {
    try {
      const config = resolveRunnerDispatcherConfig();
      await runRunnerCli(config, ["cancel", jobId], { timeoutMs: 10_000 });
    } catch {
      // Best-effort by contract: cancellation forwarding never fails the attempt.
    }
  },
};

/**
 * @deprecated name kept for existing importers (verification-runner);
 * the transport is the direct dispatcher CLI client above, not Deck HTTP.
 */
export const httpRunnerJobClient: RunnerJobClient = runnerCliJobClient;

// ---------------------------------------------------------------------------
// NOT-1452 standalone mode: with no Runner configured, the same contract-v2
// job runs on Dealer's own host through the Runner package's in-process
// JobDispatcher (`@not-so-fat/agent-runner/jobs`) and local worker
// (`createLocalWorker`) — no sockets, no grants, no dispatcher address to
// configure. State (dispatcher DB, node scratch) lives under Dealer's data
// directory. One job shape serves both paths: `toRunnerWireJob` builds the
// wire job, the dispatcher validates/stores it, a pull node enrolled on the
// in-process dispatcher claims it, and the local worker prepares the
// disposable workspace, runs the runtime CLI adapter, and fenced-pushes
// the temp ref exactly as a configured-Runner node does — so the
// coordinator's import/publish path is identical. The Runner package is
// loaded lazily (dynamic import) so importing this module never requires
// it; it is a server dependency and the modules' construction is the
// first touch of `node:sqlite`.
// ---------------------------------------------------------------------------

/** Options for the standalone local client. Production passes none;
 * fixtures inject their git transport / credential provider / env. */
export interface LocalRunnerJobClientOpts {
  /** Root for dispatcher DB + worker scratch (default: `<dataDir>/runner-local`). */
  rootDir?: string;
  /** Environment the launch adapters and capability discovery read
   * (default: `process.env`). */
  parentEnv?: NodeJS.ProcessEnv;
  /** Enrolled capability view (default: real discovery over `parentEnv`). */
  capabilitiesView?: unknown;
  /** Workspace-preparer credential provider (default: the host's
   * `gh auth token` provider, `defaultLocalRunnerCredentialProvider`). */
  credentialProvider?: unknown;
  /** Workspace-preparer git runner (default: the production spawn runner). */
  runGit?: unknown;
  /** Claim poll cadence while idle (default 100ms). */
  pollMs?: number;
  /** NOT-1471: the standalone Deck key — one Agent Deck key whose deck
   * list covers every agent's deck. Default: `AGENT_DEALER_DECK_KEY` in
   * the client environment (`~/.agent-dealer/.env` in production). The
   * key is stored only in the local dispatcher's key store and reaches
   * the worker on the claim; it never rides the wire job. */
  deckKey?: string;
  /** NOT-1471: Deck MCP endpoint for the local worker's Deck binding.
   * Default: Dealer's own Deck MCP URL (`getAgentDeckMcpUrl()`). */
  deckMcpUrl?: string;
}

/** NOT-1471: where standalone Dealer reads its one Agent Deck key. */
export const DEALER_DECK_KEY_ENV = "AGENT_DEALER_DECK_KEY";

/**
 * NOT-1471: Deck scope variables a standalone worker must never inherit
 * from Dealer's own process env. When Dealer itself runs inside a Deck
 * session (started from a leader/worker shell), `AGENT_DECK_ID` /
 * `AGENT_DECK_WORKSPACE_ROOT` name THAT session's deck — inheriting them
 * bound the worker to the wrong deck. The launch adapter sets the
 * correct job-scope values itself from the job spec; these names are
 * scrubbed from the parent env handed to discovery/adapters so the
 * inherited values can never win.
 */
export const STANDALONE_DECK_SCOPE_ENV_KEYS = [
  "AGENT_DECK_ID",
  "AGENT_DECK_DECK_ID",
  "AGENT_DECK_WORKSPACE",
  "AGENT_DECK_WORKSPACE_ROOT",
  "AGENT_DECK_RUN_TOKEN",
] as const;

export function scrubStandaloneDeckScopeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = { ...env };
  for (const key of STANDALONE_DECK_SCOPE_ENV_KEYS) delete scrubbed[key];
  return scrubbed;
}

/**
 * NOT-1471: the configured standalone Deck key — explicit option first,
 * then `AGENT_DEALER_DECK_KEY` in the client environment. Null when unset
 * (blank counts as unset). The value is a secret: callers must never log
 * it or place it on the wire job/prompt/events.
 */
export function resolveStandaloneDeckKey(opts: LocalRunnerJobClientOpts = {}): string | null {
  const direct = typeof opts.deckKey === "string" ? opts.deckKey.trim() : "";
  if (direct) return direct;
  const env = opts.parentEnv ?? process.env;
  const fromEnv = typeof env[DEALER_DECK_KEY_ENV] === "string" ? env[DEALER_DECK_KEY_ENV]!.trim() : "";
  return fromEnv || null;
}

/**
 * NOT-1471: standalone Dealer has no Deck key for the job's deck. The
 * attempt is refused before any CLI launch — launching anyway would bind
 * whatever deck the host's Agent Deck defaults to, which is how the
 * 1.8.0 smoke silently ran against the wrong deck. The message names
 * the deck UUID and the fix; it never carries key material (there is
 * none configured).
 */
export class StandaloneDeckKeyMissingError extends Error {
  readonly code = "deck_key_missing";
  readonly deckId: string;
  constructor(deckId: string) {
    super(
      `deck_key_missing: standalone Dealer holds no Deck key for deck ${deckId}; ` +
      `set ${DEALER_DECK_KEY_ENV} in Dealer's environment (e.g. ~/.agent-dealer/.env) to an Agent Deck key ` +
      `whose deck list covers ${deckId} — refusing to launch a worker bound to Agent Deck's default deck`
    );
    this.name = "StandaloneDeckKeyMissingError";
    this.deckId = deckId;
  }
}

interface LocalRunnerRuntime {
  dispatcher: any;
  pull: any;
  workers: Map<string, any>;
  running: Set<Promise<unknown>>;
  timer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  /** Largest single stageInputFile piece the pinned Runner accepts. */
  inputFileChunkBytes: number;
}

const LOCAL_PRINCIPAL = { ownerId: "dealer-local" } as const;
const LOCAL_NODE_ID = "dealer-local-node";

async function importRunnerModule(spec: string): Promise<any> {
  // Variable specifier: resolved by Node from this package's
  // node_modules at runtime; keeps the (untyped) JS package out of the
  // type-checker's module graph.
  return import(/* @vite-ignore */ spec);
}

/**
 * The standalone local runtime loads `@not-so-fat/agent-runner/jobs`,
 * whose durable queue persists through `node:sqlite` (added in Node
 * 22.5.0). Dealer's `engines` floor says so; this guard turns a runtime
 * that ignored `engines` (e.g. `--ignore-engines`, a tarball install)
 * into a coded, actionable error at first standalone use instead of an
 * opaque module-load failure deep inside the Runner package.
 */
export function assertLocalRunnerNodeSupported(nodeVersion: string = process.version): void {
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/.exec(nodeVersion.trim());
  const actual: [number, number, number] = parts
    ? [Number(parts[1]), Number(parts[2]), Number(parts[3])]
    : [0, 0, 0];
  const minimum: [number, number, number] = [22, 5, 0];
  const tooOld = actual[0] !== minimum[0]
    ? actual[0] < minimum[0]
    : actual[1] !== minimum[1]
      ? actual[1] < minimum[1]
      : actual[2] < minimum[2];
  if (tooOld) {
    const err = new Error(
      `standalone local Runner requires Node >= 22.5.0 (node:sqlite durable job queue); ` +
      `this runtime is ${nodeVersion} — upgrade Node or configure a Runner (AGENT_DEALER_RUNNER_ENABLED=1) so attempts submit remotely`
    ) as Error & { code?: string };
    err.code = "runner_local_node_unsupported";
    throw err;
  }
}

export function defaultLocalRunnerCredentialProvider(env: NodeJS.ProcessEnv): (req: any) => Promise<any> {
  // The host's own `gh` login token, used only by this host's local
  // workspace preparer (clone + fenced push) — in standalone mode the
  // token never leaves the host, so any token format a default
  // `gh auth login` yields is accepted: the OAuth `gho_…` token it
  // issues by default, a classic `ghp_…` PAT (accepted everywhere else
  // in Dealer), the other `gh[pousr]_` families, and fine-grained
  // `github_pat_…` PATs. (A remote Runner node narrows this to
  // fine-grained tokens because its credential crosses to the node;
  // standalone has no crossing to guard.)
  return async ({ repository, ref, sha, mode }: any) => {
    const canPush = mode === "edit";
    if (canPush && !/^runner\/[^/]+\/[^/]+$/.test(ref)) {
      const err = new Error("edit jobs require a runner/<issue>/<session> branch") as Error & { code?: string };
      err.code = "workspace_push_denied";
      throw err;
    }
    const ghEnv: NodeJS.ProcessEnv = { GH_PROMPT_DISABLED: "1" };
    for (const key of ["PATH", "HOME", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"]) {
      if (env[key]) ghEnv[key] = env[key];
    }
    let token = "";
    try {
      const { stdout } = await promisify(execFile)("gh", ["auth", "token", "--hostname", "github.com"], { env: ghEnv, encoding: "utf8" });
      token = String(stdout).trim();
    } catch {
      token = "";
    }
    if (!/^(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+$/.test(token)) {
      const err = new Error("configure the host's gh login (`gh auth login`) so a GitHub token is available to standalone attempts") as Error & { code?: string };
      err.code = "workspace_auth_failed";
      throw err;
    }
    return { repository, ref, sha, canPush, token };
  };
}

async function startLocalRunnerRuntime(opts: LocalRunnerJobClientOpts): Promise<LocalRunnerRuntime> {
  assertLocalRunnerNodeSupported();
  const [jobsMod, leasesMod, nodeMod, adaptersMod, workspaceMod, protocolMod, serviceMod] = await Promise.all([
    importRunnerModule("@not-so-fat/agent-runner/jobs"),
    importRunnerModule("@not-so-fat/agent-runner/leases"),
    importRunnerModule("@not-so-fat/agent-runner/node"),
    importRunnerModule("@not-so-fat/agent-runner/adapters"),
    importRunnerModule("@not-so-fat/agent-runner/workspace"),
    importRunnerModule("@not-so-fat/agent-runner/protocol"),
    importRunnerModule("@not-so-fat/agent-runner/service"),
  ]);
  // NOT-1471: scrub Dealer's own Deck scope env before it reaches
  // capability discovery or any launch adapter — inherited
  // AGENT_DECK_ID / AGENT_DECK_WORKSPACE_ROOT would bind the worker to
  // Dealer's deck instead of the job's deck.
  const parentEnv = scrubStandaloneDeckScopeEnv(opts.parentEnv ?? process.env);
  const rootDir = opts.rootDir ?? path.join(getDataDir(), "runner-local");
  const scratchRoot = path.join(rootDir, "scratch");
  fs.mkdirSync(scratchRoot, { recursive: true });
  const dispatcher = jobsMod.createJobDispatcher({ path: path.join(rootDir, "dispatcher.db") });
  const capabilitiesView =
    opts.capabilitiesView ?? adaptersMod.discoverLocalCapabilities({ env: parentEnv });
  const enrolment = await dispatcher.createEnrolmentToken({ nodeId: LOCAL_NODE_ID });
  const snapshot = () => ({
    os: `${process.platform}/${process.arch}`,
    labels: {},
    runnerVersion: protocolMod.PROTOCOL_VERSION,
    runtimeCapabilities: capabilitiesView,
  });
  const pull = leasesMod.createPullNode({
    dispatcher,
    nodeId: LOCAL_NODE_ID,
    enrolmentToken: enrolment.enrolmentToken,
    enrol: {
      capabilities: ["read", "write"],
      labels: {},
      os: `${process.platform}/${process.arch}`,
      runnerVersion: protocolMod.PROTOCOL_VERSION,
      runtimeCapabilities: capabilitiesView,
    },
    snapshot,
  });
  await pull.enrol();
  pull.start();
  const workspacePreparer = workspaceMod.createWorkspacePreparer({
    credentialProvider: opts.credentialProvider ?? defaultLocalRunnerCredentialProvider(parentEnv),
    ...(opts.runGit ? { runGit: opts.runGit } : {}),
    scratchRoot,
  });
  const workers = new Map<string, any>();
  // NOT-1471: the local worker's Deck binding. The endpoint is Dealer's
  // own Deck MCP URL, resolved through agent-runner's endpoint resolver
  // (which normalizes it to .../mcp); `nodeDeckOptions` then supplies
  // the per-job Deck launch entry (job deck + workspace scope headers,
  // Authorization bearer template when the claim carries the key) and
  // the pre-launch bind check that runs before any CLI spawn. Without
  // these options the CLI fell back to the host's global agent-deck
  // registration and bound Agent Deck's default deck.
  const deckMcpUrl = opts.deckMcpUrl ?? getAgentDeckMcpUrl();
  const deckEndpoint =
    typeof serviceMod?.resolveNodeDeckEndpoint === "function"
      ? serviceMod.resolveNodeDeckEndpoint({ AGENT_RUNNER_DECK_MCP_URL: deckMcpUrl })
      : null;
  const workerFor = (runtime: string): any => {
    let worker = workers.get(runtime);
    if (!worker) {
      const deckOptions: Record<string, any> =
        deckEndpoint && typeof serviceMod?.nodeDeckOptions === "function"
          ? { ...serviceMod.nodeDeckOptions(runtime, deckEndpoint) }
          : {};
      // Name the deck on a refused bind: Deck's own refusal text (already
      // key-sanitized by agent-runner) rarely states which deck was
      // refused, and the attempt must say. The key value is never added.
      if (typeof deckOptions.deckPreflightFor === "function") {
        const innerPreflightFor = deckOptions.deckPreflightFor as (ctx: any) => any;
        deckOptions.deckPreflightFor = (ctx: any) => {
          const deckClient = innerPreflightFor(ctx);
          const innerVerify = typeof deckClient?.verify === "function" ? deckClient.verify.bind(deckClient) : null;
          if (innerVerify) {
            deckClient.verify = async (verifyOpts: any) => {
              try {
                return await innerVerify(verifyOpts);
              } catch (err: any) {
                const deckId = ctx?.deckId ?? ctx?.job?.deckId ?? "unknown";
                const named = `deck ${deckId}: ${String(err?.deckMessage ?? err?.message ?? err)}`;
                try {
                  err.message = named;
                  err.deckMessage = named;
                } catch {
                  // The worker's failure path re-reads reason text; a
                  // frozen error object keeps its original message.
                }
                throw err;
              }
            };
          }
          return deckClient;
        };
      }
      worker = nodeMod.createLocalWorker({
        pullNode: pull,
        adapter: adaptersMod.createLaunchAdapter(runtime, { parentEnv }),
        dispatcher,
        workspaces: [scratchRoot],
        scratchRoot,
        workspacePreparer,
        ...deckOptions,
        // NOT-1820/NOT-18xx browser attach, standalone parity with
        // Runner's own node wiring (`service.js` `runNodeService`):
        // the node-local worker-MCP skill-server factories (the pilot
        // `browser` server from RUNNER_WORKER_MCP_SERVERS_FILE) attach
        // only to an edit job declaring top-level
        // `requires: ["tool:browser"]` — a job without the requirement
        // gets neither the server nor any browser permission in its
        // launch. `capabilitiesView` above advertises `tool:browser`
        // from the same env snapshot, so the advertisement the
        // dispatcher schedules on and the server the worker attaches
        // cannot drift apart. Without this the standalone worker
        // claimed gated jobs browser-less: eligibility passed on the
        // advertisement, but no browser server reached the launch.
        skillServers: [
          ...((deckOptions.skillServers as unknown[]) ?? []),
          ...(typeof serviceMod?.nodeWorkerMcpSkillServers === "function"
            ? serviceMod.nodeWorkerMcpSkillServers(parentEnv)
            : []),
        ],
        capabilityCheck: (spec: any) => {
          let missing = adaptersMod.missingCapabilities(
            adaptersMod.capabilityStringsForView(capabilitiesView),
            adaptersMod.requiredCapabilitiesForLaunch(spec.runtime, spec.model ?? null)
          );
          const client = (capabilitiesView as any)?.clients?.[spec.runtime];
          if (client?.state === "unknown") {
            missing = missing.filter((c: string) => c !== `runtime:${spec.runtime}` && !c.startsWith("provider:"));
          }
          return { ok: missing.length === 0, missing, capabilities: capabilitiesView };
        },
      });
      workers.set(runtime, worker);
    }
    return worker;
  };
  const runtime: LocalRunnerRuntime = {
    dispatcher, pull, workers, running: new Set(), timer: null, closed: false,
    inputFileChunkBytes:
      typeof protocolMod.INPUT_FILE_CHUNK_BYTES === "number" && protocolMod.INPUT_FILE_CHUNK_BYTES > 0
        ? protocolMod.INPUT_FILE_CHUNK_BYTES
        : 4_194_304,
  };
  const LAUNCH_RUNTIMES: string[] = adaptersMod.LAUNCH_RUNTIMES ?? ["claude", "codex", "cursor", "muse"];
  const pump = async (): Promise<void> => {
    if (runtime.closed) return;
    try {
      const claim = await pull.claimNext();
      if (claim) {
        const requested = claim.job?.clientId;
        const launchRuntime = LAUNCH_RUNTIMES.includes(requested) ? requested : "claude";
        const task = Promise.resolve()
          .then(() => workerFor(launchRuntime).runClaimed(claim))
          .catch(() => undefined)
          .finally(() => {
            runtime.running.delete(task);
          });
        runtime.running.add(task);
      }
    } catch {
      // A failed claim tick (node draining, transient dispatcher state)
      // retries on the next tick; the job stays queued/durable.
    }
    if (!runtime.closed) {
      runtime.timer = setTimeout(() => {
        void pump();
      }, opts.pollMs ?? 100);
      runtime.timer.unref?.();
    }
  };
  runtime.timer = setTimeout(() => {
    void pump();
  }, 0);
  runtime.timer.unref?.();
  return runtime;
}

function localRunnerError(err: unknown, jobId?: string): Error {
  const code = (err as { code?: unknown })?.code;
  if (code === "unschedulable") {
    return new RunnerUnschedulableError(err instanceof Error ? err.message.replace(/^unschedulable:\s*/, "") : "Runner cannot schedule this job on any node");
  }
  if (code === "not_found") {
    return new RunnerJobNotFoundError("runner job failed: job_not_found", jobId ?? null);
  }
  if (err instanceof Error) return err;
  return new Error(`runner local job failed: ${String(code ?? "unknown")}`);
}

/**
 * The standalone transport: submits the identical wire job to the
 * in-process dispatcher and polls its event stream. Error messages carry
 * codes only — never prompt or credential material.
 */
export function createLocalRunnerJobClient(opts: LocalRunnerJobClientOpts = {}): RunnerJobClient {
  let runtimePromise: Promise<LocalRunnerRuntime> | null = null;
  const runtime = (): Promise<LocalRunnerRuntime> => {
    runtimePromise ??= startLocalRunnerRuntime(opts);
    return runtimePromise;
  };
  const viewFromRuntime = async (rt: LocalRunnerRuntime, jobId: string, cursor: number): Promise<RunnerJobView> => {
    let payload: any;
    try {
      payload = await rt.dispatcher.readEvents({ principal: LOCAL_PRINCIPAL, jobId, afterSeq: cursor });
    } catch (err) {
      throw localRunnerError(err, jobId);
    }
    const context = submittedContextFor(jobId);
    return enrichRunnerView(viewFromWire(jobId, payload, cursor, context), context);
  };
  const client: RunnerJobClient & { close(): Promise<void> } = {
    localStandalone: true,
    async submit(job) {
      const wire = toRunnerWireJob(job);
      const deckId = String(wire.deckId);
      // NOT-1471: standalone Dealer binds the local worker with its one
      // configured Deck key. No key configured -> refuse BEFORE the
      // runtime starts or any CLI launches: a keyless launch bound
      // Agent Deck's default deck instead of the agent's deck. The key
      // is stored only in the local dispatcher's key store (read fresh
      // onto each claim); it never rides the wire job, prompt or events.
      const deckKey = resolveStandaloneDeckKey(opts);
      if (!deckKey) throw new StandaloneDeckKeyMissingError(deckId);
      rememberSubmittedJob(job);
      const rt = await runtime();
      try {
        rt.dispatcher.setDeckKey({ deckId, key: deckKey });
      } catch (err) {
        throw localRunnerError(err, job.jobId);
      }
      try {
        // NOT-1458: stage the developer job's frozen ticket files with the
        // in-process dispatcher (chunked at the Runner's per-call limit)
        // before submit; the local worker delivers them into its checkout.
        // A standalone user sets nothing — Dealer hands the bytes to the job.
        if ((job.role === "developer" || job.role === "reviewer") && job.inputFiles) {
          for (const f of job.inputFiles) {
            if (!f.storedPath) {
              throw new Error(`runner input file ${f.path} has no stored bytes to submit`);
            }
            const bytes = fs.readFileSync(f.storedPath);
            for (let offset = 0; offset < bytes.byteLength; offset += rt.inputFileChunkBytes) {
              const piece = bytes.subarray(offset, offset + rt.inputFileChunkBytes);
              await rt.dispatcher.stageInputFile({
                principal: LOCAL_PRINCIPAL,
                sha256: f.sha256,
                sizeBytes: f.sizeBytes,
                offset,
                dataBase64: piece.toString("base64"),
              });
            }
          }
        }
        await rt.dispatcher.submit({ principal: LOCAL_PRINCIPAL, job: wire });
      } catch (err) {
        throw localRunnerError(err, job.jobId);
      }
      return viewFromRuntime(rt, job.jobId, 0);
    },
    async get(jobId, cursor) {
      const rt = await runtime();
      return viewFromRuntime(rt, jobId, cursor);
    },
    async cancel(jobId) {
      try {
        const rt = await runtime();
        for (const worker of rt.workers.values()) {
          try {
            worker.cancel?.(jobId);
          } catch {
            // Best-effort local abort; the dispatcher cancel below is authoritative.
          }
        }
        await rt.dispatcher.cancel({ principal: LOCAL_PRINCIPAL, jobId });
      } catch {
        // Best-effort by contract: cancellation forwarding never fails the attempt.
      }
    },
    async close() {
      const rt = await runtimePromise?.catch(() => null);
      if (!rt) return;
      rt.closed = true;
      if (rt.timer) clearTimeout(rt.timer);
      try {
        rt.pull.stop?.();
      } catch {
        // already stopped
      }
      await Promise.allSettled([...rt.running]);
      try {
        rt.dispatcher.close?.();
      } catch {
        // already closed
      }
      runtimePromise = null;
    },
  };
  return client;
}

let localStandaloneClient: RunnerJobClient | null = null;

/** Process-lifetime standalone client (state under Dealer's data dir). */
export function getLocalStandaloneRunnerJobClient(): RunnerJobClient {
  localStandaloneClient ??= createLocalRunnerJobClient();
  return localStandaloneClient;
}

let runnerClientOverride: RunnerJobClient | null = null;

/** Test seam: replace the production Runner transport (and clear with null). */
export function setRunnerJobClientForTests(client: RunnerJobClient | null): void {
  runnerClientOverride = client;
}

export function getRunnerJobClient(): RunnerJobClient {
  if (runnerClientOverride) return runnerClientOverride;
  // NOT-1452: with a Runner configured, attempts submit to it exactly as
  // before; with no Runner configured (standalone Dealer) the same job
  // runs on this host through the in-process dispatcher + local worker.
  return isRemoteRunnerEnabled() ? runnerCliJobClient : getLocalStandaloneRunnerJobClient();
}

// ---------------------------------------------------------------------------
// Persisted per-session Runner state (metadata_json): job id + stream cursor.
// The cursor only advances after its chunks are appended to the session log,
// so a restart resumes strictly after durable evidence — never replaying a
// chunk and never skipping one.
// ---------------------------------------------------------------------------

export interface RunnerSessionState {
  importedSha?: string;
  jobId: string;
  cursor: number;
  state: RunnerJobStatus | null;
  /** Fenced temp ref + base of the submitted job (restart-safe import inputs). */
  ref: string | null;
  baseSha: string | null;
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
    const ref = typeof meta.runnerRef === "string" && meta.runnerRef ? meta.runnerRef : null;
    const baseSha = typeof meta.runnerBaseSha === "string" && meta.runnerBaseSha ? meta.runnerBaseSha : null;
    const sha = meta.runnerImportedSha;
    return { jobId, cursor, state, ref, baseSha,
      ...(typeof sha === "string" && SHA40_RE.test(sha) ? { importedSha: sha } : {}),
    };
  } catch {
    return null;
  }
}

export function persistRunnerState(
  sessionId: string,
  patch: { jobId?: string; cursor?: number; state?: RunnerJobStatus; ref?: string | null; baseSha?: string | null }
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
  if (patch.ref !== undefined) fields.runnerRef = patch.ref;
  if (patch.baseSha !== undefined) fields.runnerBaseSha = patch.baseSha;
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

export const RUNNER_POLL_INTERVAL_ENV = "AGENT_DEALER_RUNNER_POLL_INTERVAL_MS";

/**
 * NOT-1391: default cadence for the Runner poll loop in
 * `createRemoteSpawn` (NOT-1838: each interval is one in-process
 * `job.resume` RPC per active attempt — no CLI process). The previous
 * hard-coded 250 ms loop spawned several CLI processes per second per
 * attempt; two seconds keeps terminal delivery (a queued job's result
 * is delivered on the poll after it terminates) prompt. Event cursors
 * are unchanged: every poll still requests only events after the
 * persisted cursor.
 */
export const DEFAULT_RUNNER_POLL_INTERVAL_MS = 2000;

/**
 * NOT-1391: resolve the Runner poll cadence. Precedence: an explicit
 * `pollIntervalMs` option (production callers may set it; fixtures use tiny
 * values with a virtual `pollSleep`) wins, then a valid positive
 * `AGENT_DEALER_RUNNER_POLL_INTERVAL_MS`, then the 2s default. Unset,
 * non-numeric, non-finite or non-positive values never busy-loop — they
 * fall back to the default.
 */
export function resolveRunnerPollIntervalMs(
  opts: { pollIntervalMs?: number } = {},
  env: NodeJS.ProcessEnv = process.env
): number {
  if (opts.pollIntervalMs !== undefined && Number.isFinite(opts.pollIntervalMs) && opts.pollIntervalMs > 0) {
    return opts.pollIntervalMs;
  }
  const raw = env[RUNNER_POLL_INTERVAL_ENV]?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_RUNNER_POLL_INTERVAL_MS;
}

export interface RemoteSpawnOpts {
  /** NOT-1391: poll cadence per active attempt; omit for the env-configured
   * value (`AGENT_DEALER_RUNNER_POLL_INTERVAL_MS`) or the 2s default. */
  pollIntervalMs?: number;
  /** NOT-1315 (repair): retry/poll scheduler seam (mirrors the verification
   * runner's `pollSleep`). Production sleeps for real; tests inject a gate
   * they open by hand so outage retries are driven deterministically with
   * virtual time — no wall-clock waits, no scheduling dependence. */
  pollSleep?: (ms: number) => Promise<void>;
  /**
   * Export the job's base SHA to its fenced temp ref before first submit
   * (production wiring in `developerSpawnDispatcher`): the Runner node's
   * authorized-branch checkout clones `workspace.ref` and verifies it
   * against `workspace.sha`, so the temp branch must exist at the base SHA
   * on the remote first — exactly like verification's publishPin.
   */
  publishBasePin?: (job: RunnerJobV1, input: DeveloperSpawnInput) => Promise<void>;
}

/**
 * Publish `<baseSha>:<tempRef>` from a coordinator checkout to origin
 * (argv-array git via `pushCommitToRef` — the same helper verification's
 * pin uses). Only the fenced attempt temp ref is ever written; the real
 * branch and main are never touched. Failures surface as a fixed message
 * naming the ref only — git/credential detail is never echoed.
 */
export async function publishRunnerBasePin(
  job: Pick<RunnerJobV1, "baseSha" | "ref">,
  cwd: string
): Promise<void> {
  const baseSha = (job.baseSha ?? "").trim().toLowerCase();
  if (!SHA40_RE.test(baseSha)) {
    throw new Error("runner base pin publish requires an exact 40-hex base SHA");
  }
  if (!job.ref.startsWith("refs/heads/runner/")) {
    throw new Error(`runner base pin ref is not a fenced temp ref: ${job.ref}`);
  }
  const pushed = await pushCommitToRef({ cwd, sha: baseSha, ref: job.ref });
  if (!pushed.ok) {
    // A pre-push hook refusal is deterministic: surface its redacted line as
    // a typed error the effect parks once, instead of the fixed message
    // that read as infra and burned four retries on the same verdict.
    if (pushed.hookRefused && pushed.hookReason) throw new PushHookRefusedError(pushed.hookReason);
    throw new Error(`runner base pin publish failed for ${job.ref}`);
  }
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
  const expected: "readonly" | "edit" = role === "reviewer" ? "readonly" : "edit";
  if (input.jobProfile && input.jobProfile !== expected) {
    throw new Error(
      `remote runner spawn profile mismatch: role ${role} requires the ${expected} per-job profile, got ${input.jobProfile}`
    );
  }
}

function buildJob(input: DeveloperSpawnInput, role: RunnerJobRole): RunnerJobV1 {
  const issueId = input.issueId!;
  const ref = runnerAttemptRef(issueId, input.sessionId);
  const job: RunnerJobV1 = {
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
    jobProfile: role === "reviewer" ? "readonly" : "edit",
    prompt: input.prompt,
    timeoutMs: input.timeoutMs,
    // NOT-1458: developer jobs list the ticket's frozen files; reviewer
    // jobs list staged visual evidence for a self-contained review.
    ...((role === "developer" || role === "reviewer") && input.inputFiles && input.inputFiles.length > 0
      ? { inputFiles: input.inputFiles }
      : {}),
    // NOT-1822: pass through the spawn input's capability requirement
    // (tool:browser for a gated UI developer job) when one was decided.
    ...(input.requires && input.requires.length > 0 ? { requires: [...input.requires] } : {}),
  };
  // NOT-1452: the self-contained prompt guard runs at build time, before
  // any client contact, for every transport (configured Runner or
  // standalone local) — injected doubles included.
  assertSelfContainedPrompt(job, runnerPromptGuardDirs());
  return job;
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
  const pollIntervalMs = resolveRunnerPollIntervalMs(opts);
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
    // The full deterministic job behind a resumed id, when recoverable:
    // in-memory (same process), the durable pre-dispatch record (restart /
    // cross-session — its attemptId is the submitting session, so it is
    // read from there, not assumed to be this session), or — for a legacy
    // same-session persist that predates the durable full job — a rebuild
    // from this invocation's input when it reproduces the exact job id.
    // This is what lets a pre-acceptance restart resubmit instead of
    // stranding on `job_not_found`.
    let resumableJob: RunnerJobV1 | null = null;
    if (resumeJobId) {
      resumableJob =
        submittedWireJobs.get(resumeJobId) ?? readSubmittedJobRecord(resumeJobId)?.job ?? null;
      if (!resumableJob) {
        try {
          const built = buildJob(input, role);
          if (built.jobId === resumeJobId) resumableJob = built;
        } catch {
          resumableJob = null;
        }
      }
    }
    let resubmitAttempted = false;
    let silence = new RunnerSilence();
    let jobId: string;
    let job: RunnerJobV1 | null = null;

    const appendEvents = (events: { seq: number; chunk: string }[]): void => {
      const fresh = events.filter((e) => e.seq > cursor).sort((a, b) => a.seq - b.seq);
      if (fresh.length === 0) return;
      // Each Runner log event is a complete record, including the last
      // event of a poll. Status events advance the cursor without text.
      const lines = fresh.map(({ chunk }) => chunk && !chunk.endsWith("\n") ? chunk + "\n" : chunk);
      fs.appendFileSync(logPath, lines.join(""), "utf8");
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
    const recordQueued = (atIso: string, queuedReason?: string | null): void => {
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
        // NOT-1389: the Runner's own wait reason reaches Dealer here; the
        // generic capacity code remains the fallback when the Runner sent
        // none (injected doubles included).
        payload: {
          reason: queuedReason ?? "runner_capacity",
          ...(queuedReason ? { queuedReason } : {}),
          queuedAtRunner: atIso,
        },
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
        status: patch.timedOut ? "timed_out" : view.status,
        nodeId: view.nodeId,
        reason: view.error,
        failure: view.failure,
        ref: view.result?.ref || job?.ref || persisted?.ref || null,
        headSha: view.result?.headSha ?? null,
        baseSha: view.result?.baseSha ?? job?.baseSha ?? persisted?.baseSha ?? null,
        ...(patch.lost ? { lost: true } : {}),
        ...(patch.cancelled ? { cancelled: true } : {}),
      },
    });

    // Runner owns capacity: when it holds this queued job only because the
    // job's client is usage-capped on every node, the job would sit queued
    // until the reset. Cancel the never-started job and hand Runner's cap to
    // the effect, which takes Dealer's existing usage-cap path (NOT-1257:
    // fall back to the next eligible profile, or park visibly until the
    // reset). A failed cancel keeps waiting — never orphan a job that could
    // still start once the cap lifts.
    const launchRuntime = runnerLaunchRuntimeFor(input.runtime);
    const capHold = async (view: RunnerJobView): Promise<DeveloperSpawnResult | null> => {
      if (view.status !== "queued") return null;
      const cap = runnerReportedUsageCap(view.queuedReason ?? view.error, launchRuntime);
      if (!cap) return null;
      try {
        await client.cancel(jobId);
      } catch {
        return null;
      }
      persistRunnerState(input.sessionId, { jobId, state: "cancelled" });
      return {
        exitCode: 1,
        transcript: transcript(),
        logPath,
        timedOut: false,
        runner: {
          jobId,
          status: "cancelled",
          ref: job?.ref ?? persisted?.ref ?? null,
          headSha: null,
          baseSha: job?.baseSha ?? persisted?.baseSha ?? null,
          reason: cap.reason,
          usageCapped: cap,
        },
      };
    };

    if (resumeJobId) {
      jobId = resumeJobId;
      job = resumableJob;
    } else {
      const newJob = buildJob(input, role);
      job = newJob;
      jobId = newJob.jobId;
      // Durable-before-dispatch: persist the submission identity BEFORE the
      // Runner is contacted, so a crash (or a lost response) after acceptance
      // still leaves this session queryable/adoptable by job id — recovery
      // can poll or carry the accepted job instead of orphaning it and
      // resubmitting the attempt under a fresh identity.
      persistRunnerState(input.sessionId, { jobId, cursor, ref: newJob.ref, baseSha: newJob.baseSha });
      // Persist the full deterministic job with the same pre-dispatch
      // durability: if the coordinator exits after the identity persist
      // but before the dispatcher accepts, the resume path can resubmit
      // this exact job (same id/ref/prompt) on `job_not_found` — including
      // from a successor session, whose own input must not rewrite it.
      persistSubmittedJobRecord(newJob);
      // Export the base SHA to the fenced temp ref before first submit so
      // the node's authorized workspace branch exists at the pinned SHA.
      // Edit roles only (developer/operator); reviewers publish nothing.
      if (opts.publishBasePin && (role === "developer" || role === "operator")) {
        await opts.publishBasePin(newJob, input);
      }
      let submitted: RunnerJobView | null = null;
      while (submitted === null) {
        if (input.signal?.aborted) {
          await client.cancel(jobId).catch(() => undefined);
          persistRunnerState(input.sessionId, { state: "cancelled" });
          // NOT-1390: a cancelled edit may already have published committed
          // work — resolve its fenced head so the coordinator can salvage
          // it (the cancellation itself still stands).
          const headSha = await resolveUnsuccessfulPublishedHead(submittedContextOf(newJob), "cancelled");
          return {
            exitCode: 1,
            transcript: transcript(),
            logPath,
            timedOut: false,
            runner: { jobId, status: "cancelled", ref: newJob.ref, headSha, baseSha: newJob.baseSha, cancelled: true },
          };
        }
        try {
          submitted = await client.submit(newJob);
        } catch (err) {
          // NOT-1414: an unschedulable rejection is terminal for this job
          // content — no node can run it, so resubmitting (or adopting by
          // poll) would only loop. Surface it to the infrastructure hold.
          if (isRunnerUnschedulableError(err)) throw err;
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
        recordQueued(submitted.queuedAtRunner ?? new Date().toISOString(), submitted.queuedReason ?? submitted.error);
        const held = await capHold(submitted);
        if (held) return held;
      } else if (sawQueued) {
        recordRunning();
      }
      if (submitted.status === "succeeded" || submitted.status === "failed" || submitted.status === "timed_out" || submitted.status === "lost" || submitted.status === "cancelled") {
        return await terminalResult(submitted, job);
      }
    }

    for (;;) {
      if (input.signal?.aborted) {
        await client.cancel(jobId).catch(() => undefined);
        persistRunnerState(input.sessionId, { state: "cancelled" });
        const headSha = await resolveUnsuccessfulPublishedHead(
          job ? submittedContextOf(job) : submittedContextFor(jobId),
          "cancelled"
        );
        return {
          exitCode: 1,
          transcript: transcript(),
          logPath,
          timedOut: false,
          runner: { jobId, status: "cancelled", ref: job?.ref ?? null, headSha, baseSha: job?.baseSha ?? null, cancelled: true },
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
        if (!resubmitAttempted && resumableJob && isRunnerJobNotFoundError(err)) {
          // Pre-acceptance restart: the job id was persisted before
          // dispatch, but the dispatcher never accepted the job (exit or
          // outage in that window), so polling can only ever answer
          // `job_not_found`. Resubmit the SAME deterministic job once —
          // the dispatcher dedupes on its idempotency key, so this cannot
          // double-run an accepted job — then resume polling by cursor.
          // Bounded: a second `job_not_found` after resubmission is a
          // terminal error, not a resubmit loop.
          resubmitAttempted = true;
          if (
            opts.publishBasePin &&
            (resumableJob.role === "developer" || resumableJob.role === "operator")
          ) {
            await opts.publishBasePin(resumableJob, input);
          }
          let resubmitted: RunnerJobView | null = null;
          while (resubmitted === null) {
            if (input.signal?.aborted) {
              await client.cancel(jobId).catch(() => undefined);
              persistRunnerState(input.sessionId, { state: "cancelled" });
              const headSha = await resolveUnsuccessfulPublishedHead(submittedContextOf(resumableJob), "cancelled");
              return {
                exitCode: 1,
                transcript: transcript(),
                logPath,
                timedOut: false,
                runner: { jobId, status: "cancelled", ref: resumableJob.ref, headSha, baseSha: resumableJob.baseSha, cancelled: true },
              };
            }
            try {
              resubmitted = await client.submit(resumableJob);
            } catch (submitErr) {
              if (isRunnerUnschedulableError(submitErr)) throw submitErr;
              const adopted = await queryRunnerJob(client, jobId, cursor);
              if (adopted) {
                resubmitted = adopted;
                break;
              }
              if (submitErr instanceof RunnerTransientError) {
                await pollSleep(pollIntervalMs);
                continue;
              }
              throw submitErr;
            }
          }
          appendEvents(resubmitted.events);
          persistRunnerState(input.sessionId, { jobId, cursor, state: resubmitted.status });
          if (resubmitted.queuedAtRunner != null) sawQueued = true;
          if (resubmitted.status === "queued") {
            recordQueued(resubmitted.queuedAtRunner ?? new Date().toISOString(), resubmitted.queuedReason ?? resubmitted.error);
            const held = await capHold(resubmitted);
            if (held) return held;
          } else if (sawQueued) {
            recordRunning();
          }
          if (
            resubmitted.status === "succeeded" ||
            resubmitted.status === "failed" ||
            resubmitted.status === "timed_out" ||
            resubmitted.status === "lost" ||
            resubmitted.status === "cancelled"
          ) {
            return await terminalResult(resubmitted, job);
          }
          continue;
        }
        throw err;
      }
      appendEvents(view.events);
      if (view.status === "queued") {
        silence = new RunnerSilence();
        // Waiting for Runner capacity: no Dealer-side timeout, ever. Only an
        // abort (lease loss upstream), a Runner lease loss, or Runner
        // reporting the job's client usage-capped ends this wait.
        recordQueued(view.queuedAtRunner ?? new Date().toISOString(), view.queuedReason ?? view.error);
        const held = await capHold(view);
        if (held) return held;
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
        if (silence.expired(view.events, input.timeoutMs)) {
          await client.cancel(jobId);
          persistRunnerState(input.sessionId, { state: "timed_out" });
          const result = finish(view, { exitCode: 124, timedOut: true });
          // Running views need not have a result. Salvage only a pushed,
          // fenced tip. With no tip the normal empty-timeout retry applies.
          // NOT-1390: route through the unsuccessful-head resolver so a stale
          // base pin (the coordinator's own pre-submit export) resolves to no
          // head here too, exactly like every other unsuccessful terminal.
          if (role === "developer" && result.runner && !result.runner.headSha) {
            const context = job ? submittedContextOf(job) : submittedContextFor(jobId);
            result.runner.headSha = await resolveUnsuccessfulPublishedHead(context, "timed_out");
            if (!result.runner.headSha) result.runner.ref = null;
          }
          return { ...result, idleTimedOut: true };
        }
        if (sawQueued) recordRunning();
        await pollSleep(pollIntervalMs);
        continue;
      }
      // A queued job observed only at a terminal state still ran — emit
      // the running transition before the terminal result so replay
      // after the queued cursor stays contiguous.
      if (sawQueued) recordRunning();
      return await terminalResult(view, job);
    }

    async function terminalResult(view: RunnerJobView, submittedJob: RunnerJobV1 | null): Promise<DeveloperSpawnResult> {
      persistRunnerState(input.sessionId, { jobId: view.jobId, cursor, state: view.status });
      // NOT-1390: an unsuccessful edit terminal may still carry work the
      // node fenced-pushed before failing/timing out/being cancelled. The
      // CLI client's enrich already resolves succeeded heads; resolve the
      // unsuccessful ones here too (any client) so the coordinator can
      // salvage them through its existing retry handling — the terminal
      // status itself is unchanged, so #367's success-only import holds.
      // Absent/stale (base-pin) publication resolves to no head.
      if (
        (view.status === "failed" || view.status === "timed_out" || view.status === "cancelled") &&
        !view.result?.headSha
      ) {
        const context = submittedJob
          ? submittedContextOf(submittedJob)
          : job
            ? submittedContextOf(job)
            : submittedContextFor(view.jobId);
        const head = await resolveUnsuccessfulPublishedHead(context, view.status);
        if (head) {
          view = {
            ...view,
            result: view.result
              ? { ...view.result, headSha: head }
              : { ref: context?.ref ?? "", headSha: head, baseSha: context?.baseSha ?? null, exitCode: 1 },
          };
        }
      }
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
 * Production dispatchers used as the effects' default `deps.spawn`
 * (NOT-1452). With a Runner configured the attempt is a leased Runner
 * job submitted through the CLI client, and a Runner outage leaves it
 * queued/recoverable on its persisted job id. With no Runner configured
 * (standalone Dealer) the identical job runs on this host through the
 * in-process local client — nothing to set, no extra service.
 */
export const developerSpawnDispatcher: DeveloperSpawn = async (input) => {
  const client = getRunnerJobClient();
  // The base-pin export applies to both real transports (configured
  // Runner CLI client and standalone local client): the node's
  // authorized workspace branch must exist at the pinned SHA before
  // first submit. Injected test doubles receive jobs directly and must
  // not trigger coordinator git work.
  return createRemoteSpawn(
    client,
    client === runnerCliJobClient || client.localStandalone
      ? { publishBasePin: (job, inp) => publishRunnerBasePin(job, inp.cwd) }
      : {}
  )(input);
};

export const reviewerSpawnDispatcher: ReviewerSpawn = async (input) => {
  return createRemoteSpawn(getRunnerJobClient())({ ...input, role: input.role ?? "reviewer" });
};

export type RunnerRefImportOutcome =
  | {
      ok: true;
      sha: string;
      ref: string;
      cleanupError: string | null;
      /**
       * NOT-1847 (repair): the code commit beneath a stripped visual-QA
       * transport commit, when one was present. The worker's receipt names
       * this SHA (the only HEAD it could know at capture); adoption may
       * push a DIFFERENT stripped merge commit as `sha`, so the developer
       * effect passes this coordinator-verified alias to visual-QA
       * collection, which persists the receipt bound to `sha`.
       */
      visualQaCodeSha?: string | null;
    }
  | { ok: false; reason: string };

// ---------------------------------------------------------------------------
// NOT-1847: visual-QA transport commit on the fenced temp ref. A gated UI
// developer attempt captures PNGs under `.agent-dealer-visual-qa/` at its
// final code commit, then adds ONE transport commit containing only those
// PNGs (see runnerTempRefContract). The temp ref is the return channel
// Dealer already fetches on both transports. At import the coordinator
// strips that commit — the branch head becomes the code commit (or, in
// adoption-merge cases, a rewrite of the adopted commit with the visual
// tree entries removed) — and extracts the PNG blobs into the worktree's
// transient visual dir so collection validates them exactly as local
// files. Screenshots committed into code commits (visual paths in the
// code tree) refuse the import instead of publishing.
// ---------------------------------------------------------------------------

const VISUAL_TRANSPORT_MAX_BLOB_BYTES = 64 * 1024 * 1024;

interface VisualQaTreeEntry {
  mode: string;
  oid: string;
  path: string;
}

interface VisualQaTransportBlob {
  path: string;
  mode: string;
  bytes: Buffer | null;
}

async function visualQaTreeEntries(repoPath: string, commit: string): Promise<VisualQaTreeEntry[]> {
  const { stdout } = await runGit("git", ["ls-tree", "-r", "-z", commit, "--", VISUAL_QA_DIR_NAME], {
    cwd: repoPath,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  const entries: VisualQaTreeEntry[] = [];
  for (const record of String(stdout).split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, , oid] = record.slice(0, tab).split(" ");
    if (mode && oid) entries.push({ mode, oid, path: record.slice(tab + 1) });
  }
  return entries;
}

/** The code-commit parent when `headSha` is a transport-shaped commit:
 * single parent, and its diff adds only files under the visual dir. */
async function visualQaTransportParent(repoPath: string, headSha: string): Promise<string | null> {
  const { stdout } = await runGit("git", ["rev-list", "--parents", "-n", "1", headSha], {
    cwd: repoPath,
    encoding: "utf8",
  });
  const parts = String(stdout).trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 2) return null;
  const parent = parts[1]!;
  const { stdout: diff } = await runGit(
    "git",
    ["diff", "--name-status", "-z", "--no-renames", parent, headSha],
    { cwd: repoPath, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }
  );
  const tokens = String(diff).split("\0").filter(Boolean);
  if (tokens.length < 2 || tokens.length % 2 !== 0) return null;
  for (let i = 0; i < tokens.length; i += 2) {
    if (tokens[i] !== "A" || !tokens[i + 1]!.startsWith(`${VISUAL_QA_DIR_NAME}/`)) return null;
  }
  return parent;
}

async function readVisualQaTransportBlobs(
  repoPath: string,
  entries: VisualQaTreeEntry[]
): Promise<VisualQaTransportBlob[]> {
  const blobs: VisualQaTransportBlob[] = [];
  for (const entry of entries) {
    let bytes: Buffer | null = null;
    try {
      const { stdout: sizeOut } = await runGit("git", ["cat-file", "-s", entry.oid], {
        cwd: repoPath,
        encoding: "utf8",
      });
      const size = Number(String(sizeOut).trim());
      if (Number.isFinite(size) && size <= VISUAL_TRANSPORT_MAX_BLOB_BYTES) {
        bytes = await new Promise<Buffer>((resolve, reject) => {
          execFile(
            "git",
            ["cat-file", "blob", entry.oid],
            { cwd: repoPath, encoding: "buffer", maxBuffer: VISUAL_TRANSPORT_MAX_BLOB_BYTES + 1024 * 1024 },
            (err, stdout) => (err ? reject(err) : resolve(Buffer.from(stdout as unknown as Buffer)))
          );
        });
      }
    } catch {
      bytes = null;
    }
    blobs.push({ path: entry.path, mode: entry.mode, bytes });
  }
  return blobs;
}

/** Rewrite `commitSha` with the visual dir removed from its tree.
 * `parentReplacements` maps a parent to the commit that must stand in for
 * it — the visual transport commit is replaced by its code-commit parent,
 * so the rewritten head does not merely hide the PNGs from its tree but
 * removes the transport commit from its ancestry entirely (a clean
 * `ls-tree` at the head would still publish the PNG commit if it stayed
 * reachable through a preserved merge parent). Duplicate parents created
 * by a replacement collapse to one. */
async function stripVisualDirFromCommit(
  repoPath: string,
  commitSha: string,
  parentReplacements: ReadonlyMap<string, string> = new Map()
): Promise<string | null> {
  const { stdout } = await runGit("git", ["rev-list", "--parents", "-n", "1", commitSha], {
    cwd: repoPath,
    encoding: "utf8",
  });
  const parts = String(stdout).trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return null;
  const parents: string[] = [];
  for (const parent of parts.slice(1)) {
    const mapped = parentReplacements.get(parent.toLowerCase()) ?? parentReplacements.get(parent) ?? parent;
    if (!parents.includes(mapped)) parents.push(mapped);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visual-strip-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(tmpDir, "index") };
    await runGit("git", ["read-tree", commitSha], { cwd: repoPath, encoding: "utf8", env });
    await runGit("git", ["rm", "-r", "--cached", "--ignore-unmatch", "--quiet", "--", VISUAL_QA_DIR_NAME], {
      cwd: repoPath,
      encoding: "utf8",
      env,
    });
    const { stdout: treeOut } = await runGit("git", ["write-tree"], { cwd: repoPath, encoding: "utf8", env });
    const tree = String(treeOut).trim();
    if (!/^[0-9a-f]{40}$/.test(tree)) return null;
    const args = ["-c", "user.name=Agent Dealer", "-c", "user.email=agent-dealer@localhost", "commit-tree", tree];
    for (const parent of parents) args.push("-p", parent);
    args.push("-m", "Agent Dealer: strip visual QA transport");
    const { stdout: shaOut } = await runGit("git", args, { cwd: repoPath, encoding: "utf8", env });
    const sha = String(shaOut).trim().toLowerCase();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** `git merge-base --is-ancestor` as a boolean; any failure other than the
 * exit-1 "not an ancestor" verdict propagates so callers fail closed. */
async function isAncestorSha(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await runGit("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
      cwd: repoPath,
      encoding: "utf8",
    });
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return false;
    throw err;
  }
}

/** Whether any commit in `base..head` touches the visual dir. Throws on
 * any git failure — callers treat an unanswerable inspection as a failed
 * import, never as "clean". */
async function visualDirTouchedSince(repoPath: string, baseSha: string, headSha: string): Promise<boolean> {
  const { stdout } = await runGit("git", ["rev-list", `${baseSha}..${headSha}`, "--", VISUAL_QA_DIR_NAME], {
    cwd: repoPath,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  return String(stdout).trim().length > 0;
}

/** Remove `p` without ever following a symlink: a symlink (to a file or a
 * directory) is unlinked itself, a real directory is emptied entry by entry
 * (each entry judged by its own `lstat`), a file is unlinked. */
function removePathWithoutFollowingSymlinks(p: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    fs.unlinkSync(p);
    return;
  }
  for (const entry of fs.readdirSync(p)) {
    removePathWithoutFollowingSymlinks(path.join(p, entry));
  }
  fs.rmdirSync(p);
}

/** Ensure `dir` is a REAL directory (never a symlink): an existing symlink
 * or non-directory at that path is unlinked/replaced first, so a later
 * mkdir/write can never traverse through it to somewhere else. */
function ensureRealDirectory(dir: string): void {
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(dir);
  } catch {
    st = null;
  }
  if (!st) {
    fs.mkdirSync(dir);
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    removePathWithoutFollowingSymlinks(dir);
    fs.mkdirSync(dir);
  }
}

function writeVisualQaTransportBlobs(worktreePath: string, blobs: VisualQaTransportBlob[]): void {
  const visualDir = path.join(worktreePath, VISUAL_QA_DIR_NAME);
  for (const blob of blobs) {
    if (!blob.bytes) continue;
    if (!blob.path.startsWith(`${VISUAL_QA_DIR_NAME}/`)) continue;
    const segments = blob.path.slice(VISUAL_QA_DIR_NAME.length + 1).split("/");
    // Reject empty/dot/dot-dot segments outright: extraction must never
    // address anything outside (or equal to) the visual directory.
    if (segments.length === 0 || segments.some((s) => !s || s === "." || s === "..")) continue;
    if (blob.mode !== "100644" && blob.mode !== "100755" && blob.mode !== "120000") continue;
    // A symlinked subdirectory already inside the (git-ignored, so
    // `git clean -fd`-surviving) visual dir must never be traversed:
    // build every parent segment-by-segment as a real directory,
    // unlinking any symlink/file in the way, BEFORE any write. The
    // collector's later realpath checks cannot undo a write that
    // already escaped through such a symlink.
    ensureRealDirectory(visualDir);
    let parent = visualDir;
    for (const segment of segments.slice(0, -1)) {
      parent = path.join(parent, segment);
      ensureRealDirectory(parent);
    }
    const dest = path.join(visualDir, ...segments);
    // Lexical containment defense-in-depth (segments are already vetted).
    const visualResolved = path.resolve(visualDir);
    if (path.resolve(dest) !== visualResolved && !path.resolve(dest).startsWith(visualResolved + path.sep)) {
      continue;
    }
    removePathWithoutFollowingSymlinks(dest);
    // A symlinked transport entry is recreated as a symlink so the
    // collector rejects it exactly as a local symlink. Creating the link
    // itself writes nothing through it; any later blob needing it as a
    // parent segment replaces it via `ensureRealDirectory` above.
    if (blob.mode === "120000") fs.symlinkSync(blob.bytes.toString("utf8"), dest);
    // Exclusive create: never write through a path that appeared (or was
    // swapped) between the removal above and this write.
    else fs.writeFileSync(dest, blob.bytes, { flag: "wx" });
  }
}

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
  // NOT-1546: adoption, not a bare fast-forward import — a successor that
  // re-cut the real branch from a newer base before importing would
  // otherwise reject the completed attempt's ref `wrong_base` and lose the
  // work; adoption merges the verified head onto the current tip instead.
  const imported = await adoptRunnerAttemptForCheckout({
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
  // NOT-1847: strip a visual-QA transport commit and extract its PNGs (see
  // the transport helpers above). The branch returns to the code head —
  // screenshots never enter the PR branch's commits — and the extracted
  // files land in the worktree's transient visual dir for collection.
  const repoPath = opts.checkout.repoPath;
  const realRef = `refs/heads/${opts.realBranch}`;
  let effectiveSha = imported.sha;
  let transportBlobs: VisualQaTransportBlob[] = [];
  let visualQaCodeSha: string | null = null;
  const rollbackImport = async (): Promise<void> => {
    const prev = imported.previousRealBranchSha;
    const baseSha: string = runner.baseSha as string;
    try {
      if (prev) {
        // The branch may sit at the unstripped import (the usual case) or,
        // when convergence already moved it, at the stripped effective head;
        // try both expected olds before falling back to an unconditional
        // restore so a rollback never leaves the branch on either one.
        try {
          await runGit("git", ["update-ref", realRef, prev, imported.sha], { cwd: repoPath, encoding: "utf8" });
        } catch {
          if (effectiveSha !== imported.sha) {
            try {
              await runGit("git", ["update-ref", realRef, prev, effectiveSha], { cwd: repoPath, encoding: "utf8" });
            } catch {
              await runGit("git", ["update-ref", realRef, prev], { cwd: repoPath, encoding: "utf8" });
            }
          } else {
            await runGit("git", ["update-ref", realRef, prev], { cwd: repoPath, encoding: "utf8" });
          }
        }
      } else await runGit("git", ["update-ref", "-d", realRef], { cwd: repoPath, encoding: "utf8" });
    } catch {
      // Best-effort: the rejection below still fails the attempt closed.
    }
    if (opts.worktreePath) {
      try {
        await runGit("git", ["reset", "--hard", prev ?? baseSha], { cwd: opts.worktreePath, encoding: "utf8" });
        await runGit("git", ["clean", "-fd"], { cwd: opts.worktreePath, encoding: "utf8" });
      } catch {
        // The worktree is left for the retry/successor to converge.
      }
    }
  };
  try {
    const headSha = runner.headSha.toLowerCase();
    const baseSha = runner.baseSha.toLowerCase();
    // Fail closed: every inspection in this block must complete. A git
    // read failure here (output over the buffer limit, a corrupt or
    // missing object, ...) previously degraded to "no visual paths" via
    // `.catch(() => [])` and could publish the unstripped head; the catch
    // below rolls the import back instead.
    const transportParent = await visualQaTransportParent(repoPath, headSha);
    const codeVisual = await visualQaTreeEntries(repoPath, transportParent ?? headSha);
    if (codeVisual.length > 0) {
      await rollbackImport();
      return {
        ok: false,
        reason: `runner attempt import rejected (visual_qa_in_head): imported head contains ${VISUAL_QA_DIR_NAME}/ paths in code commits; refusing to publish screenshots`,
      };
    }
    if (transportParent) {
      visualQaCodeSha = transportParent;
      const entries = await visualQaTreeEntries(repoPath, headSha);
      transportBlobs = await readVisualQaTransportBlobs(repoPath, entries);
      if (imported.integrated === "fast_forward" && imported.sha === headSha) {
        effectiveSha = transportParent;
      } else {
        // Adoption may have made the transport commit a merge parent (or
        // kept it as an ancestor): replace it with its code-commit parent
        // so no reachable commit carries the screenshots. Preserving both
        // parents (the old strip) left the transport commit publishable.
        const stripped = await stripVisualDirFromCommit(
          repoPath,
          imported.sha,
          new Map([[headSha, transportParent]])
        );
        if (!stripped) {
          await rollbackImport();
          return {
            ok: false,
            reason: `runner attempt import rejected (visual_qa_in_head): could not strip the visual QA transport from the adopted head; refusing to publish screenshots`,
          };
        }
        effectiveSha = stripped;
      }
      // A clean tree at the effective head is not enough: the transport
      // commit (or any commit since base touching the visual dir) must be
      // unreachable from it, or pushing the head would publish the PNGs in
      // PR history. If the transport commit survives deeper in the
      // ancestry than a direct parent this rewrite cannot excise it —
      // fail closed rather than publish it.
      if (await isAncestorSha(repoPath, headSha, effectiveSha)) {
        await rollbackImport();
        return {
          ok: false,
          reason: `runner attempt import rejected (visual_qa_in_head): visual QA transport commit remains in the ancestry of the adopted head; refusing to publish screenshots`,
        };
      }
      const effectiveVisual = await visualQaTreeEntries(repoPath, effectiveSha);
      if (effectiveVisual.length > 0) {
        await rollbackImport();
        return {
          ok: false,
          reason: `runner attempt import rejected (visual_qa_in_head): stripped head still contains ${VISUAL_QA_DIR_NAME}/ paths; refusing to publish screenshots`,
        };
      }
    }
    // Unconditional (transport or not): a clean head TREE is not enough.
    // A no-transport attempt that committed a PNG under the visual dir and
    // deleted it in a later code commit leaves a clean tree yet publishes
    // the PNG commit when the head is pushed — so EVERY import, not only
    // transport-shaped ones, must prove no commit since the attempt base
    // (reachable from the effective head) touches the visual dir.
    if (await visualDirTouchedSince(repoPath, baseSha, effectiveSha)) {
      await rollbackImport();
      return {
        ok: false,
        reason: `runner attempt import rejected (visual_qa_in_head): a commit since the attempt base touches ${VISUAL_QA_DIR_NAME}/; refusing to publish screenshots`,
      };
    }
  } catch (err) {
    await rollbackImport().catch(() => undefined);
    return {
      ok: false,
      reason: `runner attempt import rejected (visual_qa_inspection_failed): could not inspect the imported head for ${VISUAL_QA_DIR_NAME}/ paths; refusing to publish screenshots: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (opts.worktreePath) {
    try {
      await runGit("git", ["reset", "--hard", effectiveSha], { cwd: opts.worktreePath, encoding: "utf8" });
      // The worktree may not hold the real branch (detached holder): move
      // the branch ref itself to the stripped head when it still points
      // at the unstripped import.
      if (effectiveSha !== imported.sha) {
        const branchNow = await runGit("git", ["rev-parse", realRef], { cwd: repoPath, encoding: "utf8" })
          .then((r) => String(r.stdout).trim().toLowerCase())
          .catch(() => null);
        if (branchNow === imported.sha) {
          await runGit("git", ["update-ref", realRef, effectiveSha, imported.sha], {
            cwd: repoPath,
            encoding: "utf8",
          });
        }
      }
      await runGit("git", ["clean", "-fd"], { cwd: opts.worktreePath, encoding: "utf8" });
      if (transportBlobs.length > 0) writeVisualQaTransportBlobs(opts.worktreePath, transportBlobs);
    } catch (err) {
      // Adoption already advanced the real branch to the (possibly
      // transport-carrying) imported head before convergence ran, so a
      // convergence failure must roll that import back exactly like the
      // inspection failures above — otherwise a later attempt inherits a
      // branch whose history contains the screenshot transport commit.
      await rollbackImport().catch(() => undefined);
      return {
        ok: false,
        reason: `imported ${effectiveSha.slice(0, 7)} onto ${opts.realBranch} but the worktree did not converge: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else if (effectiveSha !== imported.sha) {
    try {
      await runGit("git", ["update-ref", realRef, effectiveSha, imported.sha], { cwd: repoPath, encoding: "utf8" });
    } catch {
      // No worktree to converge; the branch move is best-effort here and
      // the returned sha still names the stripped head.
    }
  }
  // Record the verified branch advance before deleting the only remote
  // evidence of this job. A successor can now publish without the temp ref.
  mergeSessionMetadata(opts.sessionId, { runnerJobId: runner.jobId, runnerImportedSha: effectiveSha });
  const cleanup = await cleanupRunnerAttemptForCheckout({
    checkout: opts.checkout,
    remote: opts.remote,
    ref: runner.ref,
  });
  return {
    ok: true,
    sha: effectiveSha,
    ref: runner.ref,
    visualQaCodeSha,
    // Cleanup is idempotent housekeeping after a durable import; a failure
    // leaves the temp ref for inspection/recovery, never un-imports work.
    cleanupError: cleanup.ok ? null : cleanup.reason,
  };
}
