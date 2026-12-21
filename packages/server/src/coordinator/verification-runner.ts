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
// posture for attempt jobs. The submission is the shared NOT-1302
// `RunnerJobV1` contract with role `verification` (extended in
// runner-spawn.ts: expectedSha/commands/weight on the job, per-command
// outcomes + artifacts on the result), with NOT-1302's transient-error
// discipline and cursor-resume rule (poll from the last delivered
// cursor, never refetch delivered events, never resubmit a job recovery
// already knows).
//
// Runner side: extending the client-side declaration alone cannot make
// an external `/api/runner/jobs` service execute a new role, so the
// Runner-side pieces ship in this repo (below): a runtime wire parser
// (`parseVerificationJobWire`), weighted admission
// (`WeightedVerificationScheduler`), a disposable-checkout command
// executor (`executeVerificationJob`), and the result producer behind
// `createIsolatedVerificationRunnerClient`, exercised over the exact
// `RunnerJobV1` JSON wire shape. Production verification transport is
// the shared Deck HTTP client (`getVerificationRunnerClient`) — never
// the in-process executor, which spawns commands on the coordinator
// host and belongs on the Runner side only.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runnerAttemptRef } from "../adapters/git-worktree.js";
import type { PermissionPolicy } from "@agent-dealer/shared";
import {
  RunnerTransientError,
  getRunnerJobClient,
  httpRunnerJobClient,
  type RunnerJobClient,
  type RunnerJobResult,
  type RunnerJobV1,
  type RunnerJobView,
} from "./runner-spawn.js";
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

/**
 * The verification job is the shared NOT-1302 `RunnerJobV1` contract with
 * role `verification` — pinned (expectedSha/baseSha), weighted, and
 * command-only (runtime null, all-false permission policy, readonly grant).
 * Aliases keep the verification vocabulary at call sites without inventing
 * a second wire shape the production Runner cannot execute.
 */
export type VerificationJobV1 = RunnerJobV1;
/** Shared result: headSha/exitCode plus verification commands/artifacts. */
export type VerificationJobResult = RunnerJobResult;
export type VerificationJobView = RunnerJobView;

/** The verification Runner transport — NOT-1302's client, unchanged. */
export type VerificationRunnerClient = RunnerJobClient;

/**
 * Deck HTTP transport (NOT-1302's client) — the production verification
 * transport. Jobs execute on the leased Runner service, never as a
 * build spawn inside the coordinator process.
 */
export const httpVerificationRunnerClient: VerificationRunnerClient = httpRunnerJobClient;

let verificationClientOverride: VerificationRunnerClient | null = null;

/** Test seam: replace the production verification Runner transport (clear with null). */
export function setVerificationRunnerClientForTests(client: VerificationRunnerClient | null): void {
  verificationClientOverride = client;
}

/**
 * Production verification transport: the one shared NOT-1302 Runner
 * client (HTTP Deck transport, honoring the NOT-1302 test override) for
 * every worktree, so concurrent attempts contend against the Runner's
 * single weighted capacity. Never an in-process executor client —
 * `executeVerificationJob` spawns commands locally and belongs on the
 * Runner side only (`createIsolatedVerificationRunnerClient` remains for
 * Runner-side use and tests). `repoPath` is accepted for call-site
 * compatibility and ignored.
 */
export function getVerificationRunnerClient(_repoPath?: string | null): VerificationRunnerClient {
  if (verificationClientOverride) return verificationClientOverride;
  return getRunnerJobClient();
}

/** The one weighted scheduler isolated clients share by default. */
let sharedVerificationScheduler: WeightedVerificationScheduler | null = null;

function defaultVerificationScheduler(): WeightedVerificationScheduler {
  sharedVerificationScheduler ??= new WeightedVerificationScheduler(4);
  return sharedVerificationScheduler;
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

/** Verification may not write the worktree or publish anything. */
const VERIFICATION_PERMISSION_POLICY: PermissionPolicy = {
  worktreeWrite: false,
  publishReview: false,
  outboundMutation: false,
  resolveHumanAction: false,
};

/**
 * Build the shared-contract verification job: a `RunnerJobV1` with role
 * `verification`, the attempt fence (attemptId + temp ref) and pinned base
 * NOT-1302 requires, runtime null (commands run directly, no agent CLI),
 * and the verification-only expectedSha/commands/weight fields. The jobId
 * is deterministic per (session, expected SHA) — `dealer-verify:<session>:<sha12>`
 * — so a resubmit for the same pin dedupes, while a post-salvage rerun
 * pinned to the salvaged SHA is a distinct job, never a collision.
 */
export function buildVerificationJob(opts: {
  issueId: string;
  sessionId: string;
  repo: string;
  expectedSha: string;
  commands: string[];
  timeoutMs?: number;
}): VerificationJobV1 {
  const commands = opts.commands.map((c) => c.trim()).filter(Boolean);
  const expectedSha = opts.expectedSha.trim().toLowerCase();
  return {
    version: 1,
    jobId: `dealer-verify:${opts.sessionId}:${expectedSha.slice(0, 12)}`,
    issueId: opts.issueId,
    attemptId: opts.sessionId,
    role: "verification",
    repo: opts.repo,
    baseSha: expectedSha,
    ref: runnerAttemptRef(opts.issueId, opts.sessionId),
    realBranch: null,
    runtime: null,
    model: null,
    effort: null,
    permissionPolicy: VERIFICATION_PERMISSION_POLICY,
    deckId: null,
    deckCorrelationId: null,
    deckGrantProfile: "readonly",
    prompt:
      `Run this verification job: execute each command in a disposable checkout of ${expectedSha} ` +
      `and report one outcome per command.\n${commands.join("\n")}`,
    timeoutMs: opts.timeoutMs ?? DEFAULT_VERIFICATION_TIMEOUT_MS,
    expectedSha,
    commands,
    weight: verificationJobWeight(commands),
  };
}

// ---------------------------------------------------------------------------
// Runner side (NOT-1303): the pieces that execute a verification job —
// wire parser, weighted scheduler, disposable-checkout executor, result
// producer. These are what the deployed Runner needs to run role
// `verification`; shipping only the client-side type extension proved
// nothing about production compatibility, so they live here and the
// isolated client below drives them over the exact JSON wire shape the
// HTTP transport sends.
// ---------------------------------------------------------------------------

const VERIFICATION_JOB_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * Runtime parser for a verification job arriving on the wire. Accepts
 * only the exact shared-contract shape `buildVerificationJob` produces
 * (role `verification`, runtime null, command-only readonly policy,
 * expectedSha === baseSha, non-empty commands, positive weight/timeout);
 * anything else — an attempt job, a spoofed runtime, a missing pin — is
 * rejected rather than executed.
 */
export function parseVerificationJobWire(raw: unknown): VerificationJobV1 | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const j = raw as Record<string, unknown>;
  if (j.version !== 1) return null;
  if (typeof j.jobId !== "string" || !j.jobId.trim()) return null;
  if (typeof j.issueId !== "string" || !j.issueId.trim()) return null;
  if (typeof j.attemptId !== "string" || !j.attemptId.trim()) return null;
  if (j.role !== "verification") return null;
  if (typeof j.repo !== "string" || !j.repo.trim()) return null;
  if (typeof j.expectedSha !== "string" || !VERIFICATION_JOB_SHA_RE.test(j.expectedSha)) return null;
  const expectedSha = j.expectedSha.trim().toLowerCase();
  if (typeof j.baseSha !== "string" || j.baseSha.trim().toLowerCase() !== expectedSha) return null;
  if (typeof j.ref !== "string" || !/^refs\/heads\/runner\//.test(j.ref)) return null;
  if (j.realBranch !== null || j.runtime !== null || j.model !== null || j.effort !== null) return null;
  if (j.deckId !== null || j.deckCorrelationId !== null) return null;
  if (j.deckGrantProfile !== "readonly") return null;
  const policy = j.permissionPolicy;
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  const p = policy as Record<string, unknown>;
  if (p.worktreeWrite !== false || p.publishReview !== false || p.outboundMutation !== false || p.resolveHumanAction !== false) {
    return null;
  }
  if (typeof j.prompt !== "string") return null;
  if (typeof j.timeoutMs !== "number" || !Number.isFinite(j.timeoutMs) || j.timeoutMs <= 0) return null;
  if (!Array.isArray(j.commands) || j.commands.length === 0) return null;
  const commands: string[] = [];
  for (const c of j.commands) {
    if (typeof c !== "string" || !c.trim()) return null;
    commands.push(c.trim());
  }
  if (typeof j.weight !== "number" || !Number.isFinite(j.weight) || j.weight <= 0) return null;
  return {
    version: 1,
    jobId: j.jobId.trim(),
    issueId: j.issueId.trim(),
    attemptId: j.attemptId.trim(),
    role: "verification",
    repo: j.repo.trim(),
    baseSha: expectedSha,
    ref: j.ref,
    realBranch: null,
    runtime: null,
    model: null,
    effort: null,
    permissionPolicy: VERIFICATION_PERMISSION_POLICY,
    deckId: null,
    deckCorrelationId: null,
    deckGrantProfile: "readonly",
    prompt: j.prompt,
    timeoutMs: j.timeoutMs,
    expectedSha,
    commands,
    weight: j.weight,
  };
}

/**
 * Weighted admission for verification jobs: a FIFO queue against a
 * fixed capacity measured in job-weight units (one unit per submitted
 * command, see `verificationJobWeight`). A job whose weight exceeds
 * total capacity still runs — alone — so admission can never deadlock.
 */
export class WeightedVerificationScheduler {
  readonly capacity: number;
  private activeWeight = 0;
  private waiters: Array<{ weight: number; grant: () => void }> = [];

  constructor(capacity = 4) {
    this.capacity = Math.max(1, Math.floor(capacity) || 1);
  }

  acquire(weight: number): Promise<() => void> {
    const w = Math.max(1, Math.floor(weight) || 1);
    return new Promise((resolve) => {
      let released = false;
      const grant = () => {
        this.activeWeight += w;
        resolve(() => {
          if (released) return;
          released = true;
          this.releaseWeight(w);
        });
      };
      if (this.waiters.length === 0 && this.canAdmit(w)) grant();
      else this.waiters.push({ weight: w, grant });
    });
  }

  private canAdmit(weight: number): boolean {
    return this.activeWeight === 0 || this.activeWeight + weight <= this.capacity;
  }

  private releaseWeight(weight: number): void {
    this.activeWeight = Math.max(0, this.activeWeight - weight);
    while (this.waiters.length > 0 && this.canAdmit(this.waiters[0]!.weight)) {
      this.waiters.shift()!.grant();
    }
  }

  snapshot(): { capacity: number; activeWeight: number; queued: number } {
    return { capacity: this.capacity, activeWeight: this.activeWeight, queued: this.waiters.length };
  }
}

const runGitFile = promisify(execFile);

export interface ExecuteVerificationJobDeps {
  /** Any checkout of the target repository (objects are read from it). */
  repoPath: string;
  signal?: AbortSignal;
  onEvent?: (chunk: string) => void;
  /** Directory for the combined command log artifact. */
  logDir?: string;
}

/**
 * Disposable-checkout executor: materializes a detached worktree at the
 * job's pinned SHA, runs each command there in order, cleans the
 * worktree up, and produces the result (per-command outcomes, finite
 * exit code — 0 only when every command passed — head pinned to the
 * expected SHA, log artifact). Checkout failure throws; command
 * failures are reported as outcomes, never thrown.
 */
export async function executeVerificationJob(
  job: VerificationJobV1,
  deps: ExecuteVerificationJobDeps
): Promise<VerificationJobResult> {
  const expectedSha = (job.expectedSha ?? job.baseSha ?? "").trim().toLowerCase();
  const commands = (job.commands ?? []).map((c) => c.trim()).filter(Boolean);
  const logDir = deps.logDir ?? path.join(os.tmpdir(), "dealer-verification-logs");
  await fs.promises.mkdir(logDir, { recursive: true });
  const logPath = path.join(logDir, `${job.jobId.replace(/[^a-zA-Z0-9._-]/g, "_")}.log`);
  const emit = (chunk: string) => {
    try {
      fs.appendFileSync(logPath, chunk, "utf8");
    } catch {
      // The log artifact is evidence, not control flow.
    }
    deps.onEvent?.(chunk);
  };

  const checkoutDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-verify-"));
  try {
    await runGitFile("git", ["-C", deps.repoPath, "worktree", "add", "--detach", checkoutDir, expectedSha], { encoding: "utf8" });
    const head = (await runGitFile("git", ["-C", checkoutDir, "rev-parse", "HEAD"], { encoding: "utf8" })).stdout.trim().toLowerCase();
    if (head !== expectedSha) {
      throw new Error(`verification checkout resolved to ${head}, not the pinned ${expectedSha}`);
    }
    emit(`verification job ${job.jobId} checked out ${expectedSha}\n`);
    const results: NonNullable<VerificationJobResult["commands"]> = [];
    let aborted = false;
    for (const command of commands) {
      if (deps.signal?.aborted) {
        aborted = true;
        results.push({ command, outcome: "unknown", detail: "cancelled" });
        continue;
      }
      emit(`$ ${command}\n`);
      let outcome: "passed" | "failed" = "passed";
      let detail: string | undefined;
      try {
        const out = await runShell("sh", ["-c", command], {
          cwd: checkoutDir,
          encoding: "utf8",
          timeout: job.timeoutMs,
          signal: deps.signal,
        });
        if (out.stdout) emit(out.stdout.endsWith("\n") ? out.stdout : `${out.stdout}\n`);
        if (out.stderr) emit(out.stderr.endsWith("\n") ? out.stderr : `${out.stderr}\n`);
      } catch (err) {
        const e = err as { stdout?: unknown; stderr?: unknown; code?: unknown; killed?: boolean; signal?: unknown };
        if (typeof e.stdout === "string" && e.stdout) emit(e.stdout.endsWith("\n") ? e.stdout : `${e.stdout}\n`);
        if (typeof e.stderr === "string" && e.stderr) emit(e.stderr.endsWith("\n") ? e.stderr : `${e.stderr}\n`);
        if (deps.signal?.aborted || e.killed === true) {
          outcome = "failed";
          detail = deps.signal?.aborted ? "cancelled" : `killed (${String(e.signal ?? "timeout")})`;
          if (deps.signal?.aborted) aborted = true;
        } else {
          outcome = "failed";
          detail = typeof e.code === "number" ? `exit ${e.code}` : "failed to run";
        }
      }
      emit(`${outcome === "passed" ? "passed" : "failed"}: ${command}${detail ? ` (${detail})` : ""}\n`);
      results.push({ command, outcome, ...(detail ? { detail } : {}) });
      if (aborted) {
        for (const rest of commands.slice(results.length)) {
          results.push({ command: rest, outcome: "unknown", detail: "cancelled" });
        }
        break;
      }
    }
    const exitCode = !aborted && results.length === commands.length && results.every((c) => c.outcome === "passed") ? 0 : 1;
    return {
      ref: job.ref,
      headSha: expectedSha,
      baseSha: job.baseSha ?? expectedSha,
      exitCode,
      commands: results,
      artifacts: [logPath],
    };
  } finally {
    await runGitFile("git", ["-C", deps.repoPath, "worktree", "remove", "--force", checkoutDir], { encoding: "utf8" }).catch(() => undefined);
    fs.rmSync(checkoutDir, { recursive: true, force: true });
  }
}

export interface IsolatedVerificationRunnerDeps {
  /** Checkout whose object store the disposable worktrees are cut from. */
  repoPath: string;
  /** Weighted-scheduler capacity in job-weight units (default 4). */
  capacity?: number;
  logDir?: string;
  scheduler?: WeightedVerificationScheduler;
}

interface IsolatedVerificationRecord {
  job: VerificationJobV1;
  status: RunnerJobView["status"];
  events: { seq: number; chunk: string }[];
  result: RunnerJobResult | null;
  error: string | null;
  queuedAtRunner: string;
  controller: AbortController;
}

/**
 * Runner-side transport for verification jobs: parses the
 * exact `RunnerJobV1` JSON wire shape handed to `submit`, admits jobs
 * through the weighted scheduler, executes them in disposable
 * checkouts, and serves views with a monotonically advancing event
 * cursor (polled from the caller's cursor, never refetching delivered
 * events). Cancellation aborts the running commands. This is the
 * Runner-side result producer (retained for Runner-side use and tests);
 * the coordinator's production transport is the shared HTTP client from
 * `getVerificationRunnerClient`, never this in-process executor.
 * Clients without an explicit scheduler/capacity share the one
 * module-level weighted scheduler, so their jobs contend against a
 * single capacity instead of each getting a private one.
 */
export function createIsolatedVerificationRunnerClient(
  deps: IsolatedVerificationRunnerDeps
): VerificationRunnerClient {
  const scheduler =
    deps.scheduler ??
    (deps.capacity !== undefined ? new WeightedVerificationScheduler(deps.capacity) : defaultVerificationScheduler());
  const records = new Map<string, IsolatedVerificationRecord>();

  const emit = (rec: IsolatedVerificationRecord, chunk: string): void => {
    rec.events.push({ seq: rec.events.length + 1, chunk });
  };
  const view = (rec: IsolatedVerificationRecord, cursor: number): VerificationJobView => ({
    jobId: rec.job.jobId,
    status: rec.status,
    cursor: rec.events.length > 0 ? rec.events[rec.events.length - 1]!.seq : cursor,
    events: rec.events.filter((e) => e.seq > cursor),
    queuedAtRunner: rec.queuedAtRunner,
    result: rec.result,
    error: rec.error,
  });
  const evictTerminalOverflow = (): void => {
    // Terminal records are kept for cursor polling/resume; bound growth
    // by evicting the oldest finished jobs first.
    while (records.size > 128) {
      const oldest = Array.from(records.entries()).find(([, r]) =>
        ["succeeded", "failed", "timed_out", "lost", "cancelled"].includes(r.status)
      );
      if (!oldest) break;
      records.delete(oldest[0]);
    }
  };

  const run = async (rec: IsolatedVerificationRecord): Promise<void> => {
    const release = await scheduler.acquire(rec.job.weight ?? verificationJobWeight(rec.job.commands ?? []));
    try {
      if (rec.controller.signal.aborted) {
        rec.status = "cancelled";
        rec.error = "cancelled";
        emit(rec, "cancelled before start\n");
        return;
      }
      rec.status = "running";
      emit(rec, `running verification job ${rec.job.jobId} (weight ${rec.job.weight ?? "?"})\n`);
      try {
        rec.result = await executeVerificationJob(rec.job, {
          repoPath: deps.repoPath,
          signal: rec.controller.signal,
          logDir: deps.logDir,
          onEvent: (chunk) => emit(rec, chunk),
        });
        if (rec.controller.signal.aborted) {
          rec.status = "cancelled";
          rec.error = "cancelled";
        } else {
          rec.status = "succeeded";
        }
        emit(rec, `${rec.status} exit=${rec.result.exitCode}\n`);
      } catch (err) {
        if (rec.controller.signal.aborted) {
          rec.status = "cancelled";
          rec.error = "cancelled";
        } else {
          rec.status = "failed";
          rec.error = err instanceof Error ? err.message : String(err);
        }
        emit(rec, `${rec.status}: ${rec.error}\n`);
      }
    } finally {
      release();
      evictTerminalOverflow();
    }
  };

  return {
    async submit(job) {
      // Cross the JSON wire boundary exactly as the HTTP transport
      // would: only a job the runtime parser accepts is executed.
      const wire: unknown = JSON.parse(JSON.stringify(job));
      const parsed = parseVerificationJobWire(wire);
      if (!parsed) throw new Error("malformed verification job wire rejected by runner parser");
      const existing = records.get(parsed.jobId);
      if (existing) return view(existing, 0);
      const rec: IsolatedVerificationRecord = {
        job: parsed,
        status: "queued",
        events: [],
        result: null,
        error: null,
        queuedAtRunner: new Date().toISOString(),
        controller: new AbortController(),
      };
      emit(rec, `queued verification job ${parsed.jobId} weight=${parsed.weight ?? "?"} pinned=${parsed.expectedSha}\n`);
      records.set(parsed.jobId, rec);
      void run(rec);
      return view(rec, 0);
    },
    async get(jobId, cursor) {
      const rec = records.get(jobId);
      if (!rec) throw new Error(`unknown verification job: ${jobId}`);
      return view(rec, cursor);
    },
    async cancel(jobId) {
      records.get(jobId)?.controller.abort();
    },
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
  | "incomplete_result"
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
 * `expectedCommands`, when supplied, requires exact correspondence with
 * the receipt's commands — a partial receipt never advances on its own.
 */
export function evaluateVerificationReceipt(
  receipt: VerificationReceipt | null | undefined,
  expectedSha: string,
  opts: {
    now?: string | number | (() => string);
    maxAgeMs?: number;
    expectedCommands?: string[];
  } = {}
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
  if (opts.expectedCommands) {
    const expectedCommands = opts.expectedCommands.map((c) => c.trim()).filter(Boolean);
    const mismatch = correspondenceError(expectedCommands, receipt.commands);
    if (mismatch) {
      return {
        ok: false,
        code: "incomplete_result",
        reason: `verification receipt does not account for every expected command: ${mismatch}`,
        diagnostics,
      };
    }
  }
  // Strict gate: only an explicit "passed" outcome proves a command ran
  // green. "failed" is named as such; every other non-passed outcome —
  // "unknown" from a mined receipt, or an unrecognized wire value such as
  // "skipped"/"cancelled" (receipts are plain JSON, outcomes are not
  // trusted to the declared union) — has not proven anything.
  const failedCommands = receipt.commands.filter((c) => c.outcome === "failed");
  if (failedCommands.length > 0) {
    return {
      ok: false,
      code: "failed_command",
      reason: `verification command(s) failed at the expected SHA: ${failedCommands.map((c) => c.command).join("; ")}`,
      diagnostics,
    };
  }
  // An offloaded receipt must carry the job's finite zero exit code — a
  // missing/non-finite exit code proves nothing about the run, however
  // green the per-command outcomes claim to be.
  if (
    receipt.runner &&
    !(typeof receipt.runner.exitCode === "number" &&
      Number.isFinite(receipt.runner.exitCode) &&
      receipt.runner.exitCode === 0)
  ) {
    return {
      ok: false,
      code: "failed_command",
      reason: `verification runner job reported exit code ${String(receipt.runner.exitCode)} at the expected SHA`,
      diagnostics,
    };
  }
  if (!receipt.commands.length || receipt.commands.some((c) => c.outcome !== "passed")) {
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
  expectedCommands?: string[];
}): VerificationAdvance {
  const key = verificationAdvanceKey(opts.receipt);
  const evaluation = evaluateVerificationReceipt(opts.receipt, opts.expectedSha, {
    now: opts.now,
    maxAgeMs: opts.maxAgeMs,
    expectedCommands: opts.expectedCommands,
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
  /**
   * Poll-wait scheduler. Production defaults to a real `setTimeout` sleep;
   * tests inject a virtual scheduler that resolves immediately (and can
   * record/advance virtual time) so no fixture waits on wall-clock timers.
   */
  pollSleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /**
   * Export the pinned SHA to the job's temporary ref before submission.
   * Verification runs before the coordinator pushes the real branch, so a
   * freshly committed/salvaged local tip — or a cleaned-up attempt ref —
   * would otherwise be unfetchable from a disposable checkout of the
   * repository. Production pushes `expectedSha:<job ref>` to origin; a
   * failure blocks submission with diagnostics instead of handing the
   * Runner a SHA it cannot fetch.
   */
  publishPin?: (job: VerificationJobV1) => Promise<void>;
  /**
   * Delete the pin ref `publishPin` exported, exactly once, after this
   * invocation's job reaches any terminal outcome (success, failure,
   * cancellation, transport failure, or a failed publish itself). The
   * ref holds an unpublished commit, so leaving it behind leaks one
   * remote ref per verification run; cleanup is best-effort — a cleanup
   * failure never masks the job outcome (the next attempt import cleans
   * the same ref). Only invoked when this invocation attempted the
   * publish (never on the resume path, which published nothing).
   */
  cleanupPin?: (job: VerificationJobV1) => Promise<void>;
  /** Resume an already-submitted job from its cursor instead of resubmitting. */
  resume?: { jobId: string; cursor?: number } | null;
  /** Freshness bound applied when evaluating the produced receipt. */
  maxAgeMs?: number;
  now?: () => string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Exact-correspondence check between the submitted command list and a
 * returned result: same length, same commands, same order (after trim).
 * Returns a reason when they diverge — a Runner that omits, substitutes,
 * or adds a command has not proven the requested verification ran.
 */
function correspondenceError(
  submitted: string[],
  reported: Array<{ command: string }>
): string | null {
  if (reported.length !== submitted.length) {
    return `runner reported ${reported.length} command result(s) for ${submitted.length} submitted command(s)`;
  }
  for (let i = 0; i < submitted.length; i++) {
    if (reported[i]!.command.trim() !== submitted[i]) {
      return `runner result #${i + 1} is for "${reported[i]!.command}", not the submitted "${submitted[i]}"`;
    }
  }
  return null;
}

const RUNNER_JOB_STATUSES = new Set(["queued", "running", "succeeded", "failed", "timed_out", "lost", "cancelled"]);
const FULL_SHA_WIRE_RE = /^[0-9a-f]{40}$/i;

/**
 * Runtime validation of a Runner job view arriving over HTTP. Responses
 * are untrusted JSON: a value cast to `RunnerJobView` without checking
 * would let an unrecognized status, a missing/non-finite exit code, or a
 * missing/garbled per-command outcome sail through the receipt gate
 * below. Anything malformed is rejected here, before any receipt is
 * constructed from it.
 */
function validateVerificationView(
  raw: unknown,
  expectedJobId: string
): { view: VerificationJobView } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "job view is not an object" };
  const v = raw as Record<string, unknown>;
  if (typeof v.jobId !== "string" || !v.jobId) return { error: "job view jobId is missing" };
  if (v.jobId !== expectedJobId) return { error: `job view is for job ${v.jobId}, not ${expectedJobId}` };
  if (typeof v.status !== "string" || !RUNNER_JOB_STATUSES.has(v.status)) {
    return { error: `job view status is unrecognized: ${String(v.status)}` };
  }
  if (typeof v.cursor !== "number" || !Number.isFinite(v.cursor) || v.cursor < 0) {
    return { error: "job view cursor is not a finite non-negative number" };
  }
  if (v.events !== undefined && !Array.isArray(v.events)) return { error: "job view events is not an array" };
  for (const e of (v.events as unknown[] | undefined) ?? []) {
    if (!e || typeof e !== "object") return { error: "job view event is not an object" };
    const ev = e as Record<string, unknown>;
    if (typeof ev.seq !== "number" || !Number.isFinite(ev.seq) || typeof ev.chunk !== "string") {
      return { error: "job view event lacks a finite seq or string chunk" };
    }
  }
  if (v.error !== undefined && v.error !== null && typeof v.error !== "string") {
    return { error: "job view error is not a string" };
  }
  if (v.queuedAtRunner !== undefined && v.queuedAtRunner !== null && typeof v.queuedAtRunner !== "string") {
    return { error: "job view queuedAtRunner is not a string" };
  }
  let result: RunnerJobResult | null = null;
  if (v.result !== undefined && v.result !== null) {
    if (typeof v.result !== "object" || Array.isArray(v.result)) return { error: "job result is not an object" };
    const r = v.result as Record<string, unknown>;
    if (r.ref !== undefined && typeof r.ref !== "string") return { error: "job result ref is not a string" };
    if (typeof r.headSha !== "string" || !FULL_SHA_WIRE_RE.test(r.headSha)) {
      return { error: "job result headSha is not a full SHA" };
    }
    if (r.baseSha !== undefined && r.baseSha !== null && typeof r.baseSha !== "string") {
      return { error: "job result baseSha is not a string" };
    }
    if (typeof r.exitCode !== "number" || !Number.isFinite(r.exitCode)) {
      return { error: "job result exitCode is not a finite number" };
    }
    if (r.commands !== undefined && !Array.isArray(r.commands)) return { error: "job result commands is not an array" };
    const commands: NonNullable<RunnerJobResult["commands"]> = [];
    for (const c of (r.commands as unknown[] | undefined) ?? []) {
      if (!c || typeof c !== "object") return { error: "job result command entry is not an object" };
      const row = c as Record<string, unknown>;
      if (typeof row.command !== "string" || !row.command.trim()) return { error: "job result command lacks its command string" };
      if (typeof row.outcome !== "string" || !row.outcome) return { error: "job result command lacks its outcome string" };
      if (row.detail !== undefined && typeof row.detail !== "string") return { error: "job result command detail is not a string" };
      if (row.artifacts !== undefined && (!Array.isArray(row.artifacts) || row.artifacts.some((a) => typeof a !== "string"))) {
        return { error: "job result command artifacts is not a string array" };
      }
      commands.push({
        command: row.command,
        outcome: row.outcome as NonNullable<RunnerJobResult["commands"]>[number]["outcome"],
        ...(typeof row.detail === "string" ? { detail: row.detail } : {}),
        ...(Array.isArray(row.artifacts) ? { artifacts: row.artifacts as string[] } : {}),
      });
    }
    if (r.artifacts !== undefined && (!Array.isArray(r.artifacts) || r.artifacts.some((a) => typeof a !== "string"))) {
      return { error: "job result artifacts is not a string array" };
    }
    result = {
      ref: typeof r.ref === "string" ? r.ref : "",
      headSha: r.headSha,
      baseSha: typeof r.baseSha === "string" ? r.baseSha : null,
      exitCode: r.exitCode,
      commands,
      artifacts: Array.isArray(r.artifacts) ? (r.artifacts as string[]) : [],
    };
  }
  return {
    view: {
      jobId: v.jobId,
      status: v.status as RunnerJobView["status"],
      cursor: v.cursor,
      events: (v.events as VerificationJobView["events"] | undefined) ?? [],
      queuedAtRunner: typeof v.queuedAtRunner === "string" ? v.queuedAtRunner : null,
      result,
      error: typeof v.error === "string" ? v.error : null,
    },
  };
}

/** Best-effort evidence from a malformed view, for preserved diagnostics. */
function looseViewDiagnostics(raw: unknown): Partial<VerificationDiagnostics> {
  if (!raw || typeof raw !== "object") return {};
  const v = raw as Record<string, unknown>;
  const result = v.result && typeof v.result === "object" ? (v.result as Record<string, unknown>) : null;
  return {
    ...(typeof v.cursor === "number" && Number.isFinite(v.cursor) ? { cursor: v.cursor } : {}),
    ...(typeof v.status === "string" ? { status: v.status } : {}),
    ...(typeof v.error === "string" ? { error: v.error } : {}),
    ...(typeof result?.headSha === "string" ? { resultHeadSha: result.headSha.trim().toLowerCase() } : {}),
    ...(Array.isArray(result?.artifacts)
      ? { artifacts: result.artifacts.filter((a): a is string => typeof a === "string") }
      : {}),
  };
}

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
    runner: { jobId: view.jobId, cursor: view.cursor, weight: job.weight ?? verificationJobWeight(job.commands ?? []), artifacts, exitCode: result.exitCode },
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
    const mismatch = correspondenceError(commands, local.commands);
    if (mismatch) {
      return blockedOutcome(
        "incomplete_result",
        `local verification result does not correspond to the requested commands: ${mismatch}`,
        { ...diagnosticsFromReceipt(receipt, expectedSha), artifacts: local.artifacts },
        receipt,
        null
      );
    }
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
  const pollSleep = opts.pollSleep ?? sleep;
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
    // Exact correspondence: the result must account for every submitted
    // command — a partial result proves nothing about the missing ones.
    const mismatch = correspondenceError(job.commands ?? [], view.result?.commands ?? []);
    if (mismatch) {
      return blockedOutcome(
        "incomplete_result",
        `verification runner result does not correspond to the submitted commands: ${mismatch}`,
        diagnosticsFor(view),
        receipt,
        jobId
      );
    }
    const evaluation = evaluateVerificationReceipt(receipt, expectedSha, {
      now: now(),
      maxAgeMs: opts.maxAgeMs,
      expectedCommands: commands,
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
    // (A nonzero Runner exit code is stamped onto the receipt's runner
    // evidence by receiptFromResult and rejected by evaluation above as
    // failed_command — including when the receipt is fed to the advance
    // gate directly.)
    return { ok: true, receipt, cursor: view.cursor, jobId };
  };

  let consecutiveTransients = 0;
  let pinAttempted = false;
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
      // Export the pinned SHA to the job's temp ref first: without it a
      // disposable checkout cannot fetch a not-yet-pushed local tip.
      if (opts.publishPin) {
        pinAttempted = true;
        try {
          await opts.publishPin(job);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return blockedOutcome(
            "job_failed",
            `verification SHA ${expectedSha} could not be published to ${job.ref} before submit: ${message}`,
            diagnosticsFor(null, { error: message }),
            null,
            jobId
          );
        }
      }
      let submitted: VerificationJobView | null = null;
      while (submitted === null) {
        let rawSubmitted: unknown;
        try {
          rawSubmitted = await client.submit(job);
        } catch (err) {
          if (err instanceof RunnerTransientError) {
            // Brief Runner unreachability retries; a Runner that never
            // answers must not hang the attempt forever.
            if (++consecutiveTransients > 40) throw err;
            await pollSleep(pollIntervalMs);
            continue;
          }
          throw err;
        }
        const checked = validateVerificationView(rawSubmitted, jobId);
        if ("error" in checked) {
          return blockedOutcome(
            "incomplete_result",
            `verification runner returned a malformed job view on submit: ${checked.error}`,
            { jobId, cursor: 0, status: null, error: checked.error, resultHeadSha: null, expectedSha, artifacts: [], ...looseViewDiagnostics(rawSubmitted) },
            null,
            jobId
          );
        }
        submitted = checked.view;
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
        const rawView: unknown = await client.get(jobId, cursor);
        const checked = validateVerificationView(rawView, jobId);
        if ("error" in checked) {
          return blockedOutcome(
            "incomplete_result",
            `verification runner returned a malformed job view: ${checked.error}`,
            { jobId, cursor, status: null, error: checked.error, resultHeadSha: null, expectedSha, artifacts: [], ...looseViewDiagnostics(rawView) },
            null,
            jobId
          );
        }
        view = checked.view;
        consecutiveTransients = 0;
      } catch (err) {
        if (err instanceof RunnerTransientError) {
          if (++consecutiveTransients > 40) throw err;
          await pollSleep(pollIntervalMs);
          continue;
        }
        throw err;
      }
      cursor = view.cursor;
      if (view.status === "queued" || view.status === "running") {
        await pollSleep(pollIntervalMs);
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
  } finally {
    // Every exit above — terminal result, cancellation, transport
    // failure, failed publish — leaves through here, so the temporary
    // pin ref never outlives the run that exported it. Best-effort: a
    // cleanup failure must not mask the job outcome.
    if (pinAttempted && opts.cleanupPin) {
      await opts.cleanupPin(job).catch(() => undefined);
    }
  }
}
