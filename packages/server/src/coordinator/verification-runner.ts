// packages/server/src/coordinator/verification-runner.ts
//
// NOT-1303: offload coordinator verification commands to weighted Runner
// jobs pinned to the expected SHA.
//
// The coordinator decides *what* must be green (the command list) and *at
// which SHA* it must be green, then submits one isolated verification job
// per receipt: the Runner executes the commands in a disposable checkout
// of the pinned SHA and returns each command's status, the final event
// cursor, and its artifacts. Those land on the verification receipt
// (`runner` evidence in verification-receipt.ts) so advancement can be
// audited and resumed. Policy and git checks (clean tree, branch/PR
// identity, push authority) stay on the coordinator — the job can only
// report command outcomes for the SHA it was pinned to.
//
// Placement is explicit: `"runner"` talks only to the injected
// VerificationRunnerClient and never touches the local build seam;
// `"local"` runs the legacy coordinator-local build instead. Remote
// placement is opt-in behind `AGENT_DEALER_VERIFICATION_RUNNER_ENABLED`
// (off by default — no remote access by default), mirroring NOT-1302's
// posture for attempt jobs. Consumption of NOT-1302's transport: the same
// `/api/runner/jobs` endpoints, the same transient-error discipline, and
// the same cursor-resume rule (poll from the last delivered cursor, never
// refetch delivered events, never resubmit a job recovery already knows).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getAgentDeckApiUrl } from "../adapters/agent-deck.js";
import { fetchDeckAllowed } from "../test-support/deck-isolation.js";
import { RunnerTransientError, type RunnerJobStatus } from "./runner-spawn.js";
import type {
  VerificationCommandResult,
  VerificationReceipt,
} from "./verification-receipt.js";

const runShell = promisify(execFile);

export const VERIFICATION_RUNNER_ENABLED_ENV = "AGENT_DEALER_VERIFICATION_RUNNER_ENABLED";

/** Offloaded verification is opt-in; anything but an explicit truthy value is off. */
export function isVerificationRunnerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[VERIFICATION_RUNNER_ENABLED_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/** Artifact kind for a rejected offload's preserved diagnostics. */
export const VERIFICATION_DIAGNOSTICS_KIND = "verification_diagnostics";

/** Runner-side bound for one verification job when the caller sets none. */
export const DEFAULT_VERIFICATION_TIMEOUT_MS = 600_000;
/** A receipt older than this (when a bound is supplied) is stale, never advancement. */
export const DEFAULT_VERIFICATION_MAX_AGE_MS = 30 * 60_000;

/** The v1 verification job submitted to the Runner. Pinned, weighted, command-only. */
export interface VerificationJobV1 {
  version: 1;
  /** Deterministic per attempt (`dealer-verify:<sessionId>`) so a resubmit dedupes. */
  jobId: string;
  issueId: string;
  /** Fence segment tying the job to the coordinator attempt that ordered it. */
  sessionId: string;
  role: "verification";
  /** Attempt repo identity; the job's credentials are restricted to it. */
  repo: string;
  /** The exact SHA the commands must run — and report — against. */
  expectedSha: string;
  commands: string[];
  /** Scheduling weight: one unit per command (see verificationJobWeight). */
  weight: number;
  timeoutMs: number;
}

export interface VerificationJobResult {
  /** HEAD the Runner actually verified — must equal the pinned expectedSha. */
  headSha: string;
  commands: Array<VerificationCommandResult & { artifacts?: string[] }>;
  artifacts: string[];
  exitCode: number;
}

export interface VerificationJobView {
  jobId: string;
  status: RunnerJobStatus;
  /** Last delivered event seq (the resume cursor). */
  cursor: number;
  events: { seq: number; chunk: string }[];
  result: VerificationJobResult | null;
  error: string | null;
}

/** The verification Runner transport. Tests inject a double; production uses HTTP below. */
export interface VerificationRunnerClient {
  submit(job: VerificationJobV1): Promise<VerificationJobView>;
  get(jobId: string, cursor: number): Promise<VerificationJobView>;
  cancel(jobId: string): Promise<void>;
}

/**
 * Production transport over the same Agent Deck Runner endpoints NOT-1302
 * uses for attempt jobs. Error messages carry statuses only — never command
 * output or credential material.
 */
export const httpVerificationRunnerClient: VerificationRunnerClient = {
  async submit(job) {
    const res = await fetchDeckAllowed(`${getAgentDeckApiUrl()}/api/runner/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-agent-deck-client": "dealer" },
      body: JSON.stringify(job),
      signal: AbortSignal.timeout(10_000),
    }).catch((err) => {
      throw new RunnerTransientError(
        `verification runner submit unreachable: ${err instanceof Error ? err.message : String(err)}`
      );
    });
    if (!res.ok) throw new Error(`verification runner submit failed: HTTP ${res.status}`);
    return (await res.json()) as VerificationJobView;
  },
  async get(jobId, cursor) {
    const res = await fetchDeckAllowed(
      `${getAgentDeckApiUrl()}/api/runner/jobs/${encodeURIComponent(jobId)}?cursor=${cursor}`,
      { headers: { "x-agent-deck-client": "dealer" }, signal: AbortSignal.timeout(10_000) }
    ).catch((err) => {
      throw new RunnerTransientError(
        `verification runner poll unreachable: ${err instanceof Error ? err.message : String(err)}`
      );
    });
    if (!res.ok) throw new Error(`verification runner poll failed: HTTP ${res.status}`);
    return (await res.json()) as VerificationJobView;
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

let verificationClientOverride: VerificationRunnerClient | null = null;

/** Test seam: replace the production verification Runner transport (clear with null). */
export function setVerificationRunnerClientForTests(client: VerificationRunnerClient | null): void {
  verificationClientOverride = client;
}

export function getVerificationRunnerClient(): VerificationRunnerClient {
  return verificationClientOverride ?? httpVerificationRunnerClient;
}

// ---------------------------------------------------------------------------
// Local placement seam. `runVerificationCommands` with placement "runner"
// never calls this; it exists so the legacy coordinator-local build/test
// invocation has one named home (and one recording point in tests) instead
// of ad-hoc exec calls scattered through the coordinator.
// ---------------------------------------------------------------------------

export interface LocalVerificationResult {
  commands: VerificationCommandResult[];
  artifacts: string[];
}

export type LocalBuildRunner = (
  commands: string[],
  opts: { cwd: string; expectedSha: string }
) => Promise<LocalVerificationResult>;

/** Production local placement: run each command sequentially in `cwd`. */
export const execLocalVerificationCommands: LocalBuildRunner = async (commands, opts) => {
  const results: VerificationCommandResult[] = [];
  for (const command of commands) {
    let outcome: VerificationCommandResult["outcome"] = "passed";
    try {
      await runShell("sh", ["-c", command], { cwd: opts.cwd, encoding: "utf8", timeout: DEFAULT_VERIFICATION_TIMEOUT_MS });
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      outcome = typeof code === "number" && code === 0 ? "passed" : "failed";
    }
    results.push({ command, outcome });
  }
  return { commands: results, artifacts: [] };
};

/** One scheduling-weight unit per command, at least one for an empty list. */
export function verificationJobWeight(commands: string[]): number {
  return Math.max(1, commands.length);
}

export function buildVerificationJob(opts: {
  issueId: string;
  sessionId: string;
  repo: string;
  expectedSha: string;
  commands: string[];
  timeoutMs?: number;
}): VerificationJobV1 {
  const commands = opts.commands.map((c) => c.trim()).filter(Boolean);
  return {
    version: 1,
    jobId: `dealer-verify:${opts.sessionId}`,
    issueId: opts.issueId,
    sessionId: opts.sessionId,
    role: "verification",
    repo: opts.repo,
    expectedSha: opts.expectedSha.trim().toLowerCase(),
    commands,
    weight: verificationJobWeight(commands),
    timeoutMs: opts.timeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS,
  };
}

// ---------------------------------------------------------------------------
// Receipt evaluation: the single gate between a returned receipt and
// verification advancement. Wrong SHA, a failed/unknown command, a missing
// receipt, or a stale receipt never advances — and every rejection carries
// diagnostics (job, cursor, reported head, artifacts, error) so the
// operator keeps the evidence even though nothing was published.
// ---------------------------------------------------------------------------

export type VerificationBlockCode =
  | "ok"
  | "missing"
  | "wrong_sha"
  | "failed_command"
  | "unknown_outcome"
  | "stale"
  | "job_failed"
  | "already_advanced";

export interface VerificationDiagnostics {
  jobId: string | null;
  cursor: number;
  status: string | null;
  error: string | null;
  resultHeadSha: string | null;
  expectedSha: string;
  artifacts: string[];
}

export interface VerificationEvaluation {
  ok: boolean;
  code: VerificationBlockCode;
  reason: string;
  diagnostics: VerificationDiagnostics;
}

function diagnosticsFromReceipt(
  receipt: VerificationReceipt | null | undefined,
  expectedSha: string,
  extra: Partial<VerificationDiagnostics> = {}
): VerificationDiagnostics {
  return {
    jobId: extra.jobId ?? receipt?.runner?.jobId ?? null,
    cursor: extra.cursor ?? receipt?.runner?.cursor ?? 0,
    status: extra.status ?? null,
    error: extra.error ?? null,
    resultHeadSha: extra.resultHeadSha ?? receipt?.headSha ?? null,
    expectedSha,
    artifacts: extra.artifacts ?? receipt?.runner?.artifacts ?? [],
  };
}

function toNowMs(now: string | number | (() => string) | undefined): number {
  const raw = typeof now === "function" ? now() : now;
  if (raw === undefined) return Date.now();
  if (typeof raw === "number") return raw;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/**
 * Validate a receipt against the SHA verification must advance at.
 * `maxAgeMs` bounds freshness: a receipt recorded earlier than the bound
 * (by the injected clock) is stale and cannot advance a later gate.
 */
export function evaluateVerificationReceipt(
  receipt: VerificationReceipt | null | undefined,
  expectedSha: string,
  opts: { now?: string | number | (() => string); maxAgeMs?: number } = {}
): VerificationEvaluation {
  const expected = expectedSha.trim().toLowerCase();
  if (!receipt) {
    return {
      ok: false,
      code: "missing",
      reason: "no verification receipt was produced for the expected SHA",
      diagnostics: diagnosticsFromReceipt(null, expected),
    };
  }
  const diagnostics = diagnosticsFromReceipt(receipt, expected);
  if (!expected || receipt.headSha.toLowerCase() !== expected) {
    return {
      ok: false,
      code: "wrong_sha",
      reason: `verification receipt is pinned to ${receipt.headSha}, not the expected SHA ${expected || "(none)"}`,
      diagnostics,
    };
  }
  if (receipt.commands.some((c) => c.outcome === "failed")) {
    const failed = receipt.commands.filter((c) => c.outcome === "failed").map((c) => c.command);
    return {
      ok: false,
      code: "failed_command",
      reason: `verification command(s) failed at the expected SHA: ${failed.join("; ")}`,
      diagnostics,
    };
  }
  if (!receipt.commands.length || receipt.commands.some((c) => c.outcome === "unknown")) {
    return {
      ok: false,
      code: "unknown_outcome",
      reason: "verification receipt has no proven-passed outcome for every command",
      diagnostics,
    };
  }
  if (opts.maxAgeMs !== undefined) {
    const recordedMs = Date.parse(receipt.recordedAt);
    if (!Number.isFinite(recordedMs) || toNowMs(opts.now) - recordedMs > opts.maxAgeMs) {
      return {
        ok: false,
        code: "stale",
        reason: `verification receipt recorded at ${receipt.recordedAt} is stale (older than ${opts.maxAgeMs}ms)`,
        diagnostics,
      };
    }
  }
  return { ok: true, code: "ok", reason: "receipt matches the expected SHA with every command passed", diagnostics };
}

/** Stable identity of one advancement: same job + cursor + SHA never advances twice. */
export function verificationAdvanceKey(receipt: VerificationReceipt | null | undefined): string | null {
  if (!receipt) return null;
  if (receipt.runner) return `${receipt.runner.jobId}:${receipt.runner.cursor}:${receipt.headSha.toLowerCase()}`;
  return `mined:${receipt.headSha.toLowerCase()}:${receipt.recordedAt}`;
}

export interface VerificationAdvance {
  advance: boolean;
  code: VerificationBlockCode;
  reason: string;
  key: string | null;
  diagnostics: VerificationDiagnostics;
}

/**
 * The once-only advancement decision: evaluate first, then dedupe on the
 * advance key. `previousKey` is the key of the receipt already persisted
 * for this advancement (the latest verification_receipt artifact).
 */
export function advanceVerificationOnce(opts: {
  previousKey: string | null;
  receipt: VerificationReceipt | null | undefined;
  expectedSha: string;
  now?: string | number | (() => string);
  maxAgeMs?: number;
}): VerificationAdvance {
  const key = verificationAdvanceKey(opts.receipt);
  const evaluation = evaluateVerificationReceipt(opts.receipt, opts.expectedSha, {
    now: opts.now,
    maxAgeMs: opts.maxAgeMs,
  });
  if (!evaluation.ok) {
    return { advance: false, code: evaluation.code, reason: evaluation.reason, key, diagnostics: evaluation.diagnostics };
  }
  if (opts.previousKey && key && opts.previousKey === key) {
    return {
      advance: false,
      code: "already_advanced",
      reason: "this verification receipt already advanced verification once",
      key,
      diagnostics: evaluation.diagnostics,
    };
  }
  return { advance: true, code: "ok", reason: evaluation.reason, key, diagnostics: evaluation.diagnostics };
}

// ---------------------------------------------------------------------------
// Execution: submit/poll one weighted job pinned to the expected SHA and
// fold its result into a receipt carrying command statuses, the final
// event cursor, and artifacts. `placement: "local"` is the legacy path —
// it calls only the local build seam and never the Runner client.
// ---------------------------------------------------------------------------

export type VerificationPlacement = "runner" | "local";

export type VerificationRunOutcome =
  | { ok: true; receipt: VerificationReceipt; cursor: number; jobId: string | null }
  | {
      ok: false;
      code: Exclude<VerificationBlockCode, "ok" | "already_advanced">;
      reason: string;
      diagnostics: VerificationDiagnostics;
      receipt: VerificationReceipt | null;
      cursor: number;
      jobId: string | null;
    };

export interface RunVerificationCommandsOpts {
  client: VerificationRunnerClient;
  localBuild: LocalBuildRunner;
  placement?: VerificationPlacement;
  issueId: string;
  sessionId: string;
  repo: string;
  expectedSha: string;
  commands: string[];
  cwd: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  /** Resume an already-submitted job from its cursor instead of resubmitting. */
  resume?: { jobId: string; cursor?: number } | null;
  /** Freshness bound applied when evaluating the produced receipt. */
  maxAgeMs?: number;
  now?: () => string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function receiptFromResult(
  view: VerificationJobView,
  job: VerificationJobV1,
  now: () => string
): VerificationReceipt | null {
  const result = view.result;
  if (!result) return null;
  const artifacts: string[] = [];
  for (const a of result.artifacts ?? []) if (!artifacts.includes(a)) artifacts.push(a);
  const commands: VerificationCommandResult[] = (result.commands ?? []).map((c) => {
    for (const a of c.artifacts ?? []) if (!artifacts.includes(a)) artifacts.push(a);
    return {
      command: c.command,
      outcome: c.outcome,
      ...(c.detail ? { detail: c.detail } : {}),
    };
  });
  return {
    headSha: result.headSha.trim().toLowerCase(),
    commands,
    recordedAt: now(),
    runner: { jobId: view.jobId, cursor: view.cursor, weight: job.weight, artifacts },
  };
}

function blockedOutcome(
  code: Exclude<VerificationBlockCode, "ok" | "already_advanced">,
  reason: string,
  diagnostics: VerificationDiagnostics,
  receipt: VerificationReceipt | null,
  jobId: string | null
): VerificationRunOutcome {
  return { ok: false, code, reason, diagnostics, receipt, cursor: diagnostics.cursor, jobId };
}

/**
 * Run the verification commands under the chosen placement. Runner
 * placement polls from the event cursor (queued waits are bounded only by
 * the Runner lease, never a local timeout), resumes a known job instead
 * of resubmitting, and forwards abort as a Runner cancel. Every rejection
 * returns diagnostics; transport failures surface as `job_failed` outcomes
 * rather than throws so the caller's gate can preserve them.
 */
export async function runVerificationCommands(
  opts: RunVerificationCommandsOpts
): Promise<VerificationRunOutcome> {
  const now = opts.now ?? (() => new Date().toISOString());
  const expectedSha = opts.expectedSha.trim().toLowerCase();
  const commands = opts.commands.map((c) => c.trim()).filter(Boolean);

  if ((opts.placement ?? "runner") === "local") {
    const local = await opts.localBuild(commands, { cwd: opts.cwd, expectedSha });
    const receipt: VerificationReceipt = {
      headSha: expectedSha,
      commands: local.commands,
      recordedAt: now(),
    };
    const evaluation = evaluateVerificationReceipt(receipt, expectedSha, { now: now(), maxAgeMs: opts.maxAgeMs });
    if (evaluation.ok) return { ok: true, receipt, cursor: 0, jobId: null };
    return blockedOutcome(
      evaluation.code as Exclude<VerificationBlockCode, "ok" | "already_advanced">,
      evaluation.reason,
      { ...evaluation.diagnostics, artifacts: local.artifacts },
      receipt,
      null
    );
  }

  const client = opts.client;
  const pollIntervalMs = opts.pollIntervalMs ?? 250;
  const job = buildVerificationJob({
    issueId: opts.issueId,
    sessionId: opts.sessionId,
    repo: opts.repo,
    expectedSha,
    commands,
    timeoutMs: opts.timeoutMs,
  });
  const jobId = opts.resume?.jobId ?? job.jobId;
  let cursor = opts.resume?.cursor ?? 0;
  const diagnosticsFor = (
    view: VerificationJobView | null,
    extra: Partial<VerificationDiagnostics> = {}
  ): VerificationDiagnostics => ({
    jobId,
    cursor: view?.cursor ?? cursor,
    status: view?.status ?? null,
    error: extra.error ?? view?.error ?? null,
    resultHeadSha: extra.resultHeadSha ?? view?.result?.headSha?.trim().toLowerCase() ?? null,
    expectedSha,
    artifacts: extra.artifacts ?? view?.result?.artifacts ?? [],
  });

  const finishTerminal = (view: VerificationJobView): VerificationRunOutcome => {
    cursor = view.cursor;
    if (view.status !== "succeeded") {
      return blockedOutcome(
        "job_failed",
        `verification runner job ended ${view.status}${view.error ? `: ${view.error}` : ""}`,
        diagnosticsFor(view),
        null,
        jobId
      );
    }
    const receipt = receiptFromResult(view, job, now);
    if (!receipt) {
      return blockedOutcome(
        "job_failed",
        "verification runner job succeeded without a result",
        diagnosticsFor(view),
        null,
        jobId
      );
    }
    const evaluation = evaluateVerificationReceipt(receipt, expectedSha, {
      now: now(),
      maxAgeMs: opts.maxAgeMs,
    });
    if (!evaluation.ok) {
      return blockedOutcome(
        evaluation.code as Exclude<VerificationBlockCode, "ok" | "already_advanced">,
        evaluation.reason,
        diagnosticsFor(view),
        receipt,
        jobId
      );
    }
    return { ok: true, receipt, cursor: view.cursor, jobId };
  };

  let consecutiveTransients = 0;
  try {
    if (!opts.resume) {
      if (opts.signal?.aborted) {
        await client.cancel(jobId).catch(() => undefined);
        return blockedOutcome(
          "job_failed",
          "verification cancelled before submit",
          diagnosticsFor(null, { error: "cancelled", status: "cancelled" }),
          null,
          jobId
        );
      }
      let submitted: VerificationJobView | null = null;
      while (submitted === null) {
        try {
          submitted = await client.submit(job);
        } catch (err) {
          if (err instanceof RunnerTransientError) {
            // Brief Runner unreachability retries; a Runner that never
            // answers must not hang the attempt forever.
            if (++consecutiveTransients > 40) throw err;
            await sleep(pollIntervalMs);
            continue;
          }
          throw err;
        }
      }
      cursor = submitted.cursor;
      if (submitted.status === "succeeded" || submitted.status === "failed" || submitted.status === "timed_out" || submitted.status === "lost" || submitted.status === "cancelled") {
        return finishTerminal(submitted);
      }
    }
    for (;;) {
      if (opts.signal?.aborted) {
        await client.cancel(jobId).catch(() => undefined);
        return blockedOutcome(
          "job_failed",
          "verification cancelled while waiting",
          diagnosticsFor(null, { error: "cancelled", status: "cancelled" }),
          null,
          jobId
        );
      }
      let view: VerificationJobView;
      try {
        view = await client.get(jobId, cursor);
        consecutiveTransients = 0;
      } catch (err) {
        if (err instanceof RunnerTransientError) {
          if (++consecutiveTransients > 40) throw err;
          await sleep(pollIntervalMs);
          continue;
        }
        throw err;
      }
      cursor = view.cursor;
      if (view.status === "queued" || view.status === "running") {
        await sleep(pollIntervalMs);
        continue;
      }
      return finishTerminal(view);
    }
  } catch (err) {
    return blockedOutcome(
      "job_failed",
      `verification runner transport failed: ${err instanceof Error ? err.message : String(err)}`,
      diagnosticsFor(null, { error: err instanceof Error ? err.message : String(err) }),
      null,
      jobId
    );
  }
}
