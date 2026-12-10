// packages/server/src/capacity/muse-probe.ts
//
// Reliable Muse 5H/1W fallback. Muse's stable protocol only exposes
// subscription capacity after the same `muse serve` process has observed
// real provider traffic. A read-only poll, session resume, or exec log cannot
// populate it (NOT-269). When the free sources have no complete current pair
// for one hour, this module runs one tiny bounded turn on a dedicated owned
// host, then performs `usage/read` on that exact host.
//
// The fallback is default-on and can be disabled with
// `AGENT_DEALER_MUSE_CAPACITY_REFRESH=off`. It is single-flight, attempted at
// most once per hour, and backs off 1h -> 2h -> 4h -> 8h after failures. The
// host disables shell and workspace writes and keeps restricted network;
// Muse 1.4's serve protocol has no per-turn max-step or disable-web-tools
// switch, so the fixed one-word prompt plus wall-clock cancellation is the
// tightest supported bound. No transcript, prompt, credential, or account
// payload is logged.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MUSE_CODE_CONTRIBUTOR_MODEL } from "@agent-dealer/shared";
import { getDataDir } from "../db/index.js";
import { listCapacitySnapshots } from "../repository/runtime-capacity.js";
import { runMuseServeTurn } from "../runners/muse-serve-session.js";
import { configuredCapacityRuntimes } from "./service.js";
import {
  maybeRefreshMuseCapacityFromHost,
  MuseCapacityHost,
  type MuseHostOptions,
} from "./muse-host.js";
import { MUSE_RUNTIME } from "./muse.js";

export const MUSE_CAPACITY_REFRESH_ENV = "AGENT_DEALER_MUSE_CAPACITY_REFRESH";
export const MUSE_CAPACITY_REFRESH_PAID_VALUE = "paid-after-1h";
export const MUSE_CAPACITY_REFRESH_OFF_VALUE = "off";
export const MUSE_CAPACITY_PROBE_TIMEOUT_ENV = "AGENT_DEALER_MUSE_CAPACITY_PROBE_TIMEOUT_MS";
export const MUSE_CAPACITY_PROBE_TIMEOUT_MS_DEFAULT = 60_000;
export const MUSE_CAPACITY_PROBE_STALE_AFTER_MS = 60 * 60 * 1000;
export const MUSE_CAPACITY_PROBE_ATTEMPT_COOLDOWN_MS = 60 * 60 * 1000;
export const MUSE_CAPACITY_PROBE_BACKOFF_CAP_MS = 8 * 60 * 60 * 1000;
export const MUSE_CAPACITY_PROBE_PROMPT = "Reply with exactly: OK";
export const MUSE_CAPACITY_PROBE_SERVE_ARGV = [
  "serve",
  "--sandbox-network",
  "restricted",
  "--disable-write",
  "--disable-shell",
] as const;

export type MuseProbeFailureKind =
  | "unadmitted"
  | "turn_failed"
  | "no_windows"
  | "timeout"
  | "exception";

export interface MuseProbeFailureDetail {
  kind: string;
  message: string;
}

export interface MuseProbeResult {
  ok: boolean;
  admitted: boolean;
  terminal: "completed" | "failed" | "cancelled" | null;
  failureKind: MuseProbeFailureKind | null;
  /** Underlying turn failure or thrown error, sanitized for the diagnostic
   * log. Carries only kind + message — never prompt, transcript, credential,
   * or account payload. */
  failureDetail: MuseProbeFailureDetail | null;
  windowsUpdated: string[];
  durationMs: number;
}

export type MuseProbeSkipReason = "disabled" | "unconfigured" | "fresh" | "backoff" | "error" | "skipped";

export interface MuseProbeGateOutcome {
  probed: boolean;
  reason: MuseProbeSkipReason | "shared" | "completed";
  ok?: boolean;
  failureKind?: MuseProbeFailureKind | null;
  windowsUpdated?: string[];
}

export interface MuseProbeOptions {
  /** Inject a fake/already-created host in tests. Production creates a
   * dedicated restricted host and always shuts it down. */
  host?: MuseCapacityHost;
  hostOptions?: MuseHostOptions;
  timeoutMs?: number;
}

export function isMusePaidFallbackEnabled(): boolean {
  const setting = process.env[MUSE_CAPACITY_REFRESH_ENV];
  if (setting === MUSE_CAPACITY_REFRESH_PAID_VALUE) return true;
  if (setting !== undefined && setting !== "") return false;
  // Backward compatibility: this older switch used to disable every Muse
  // capacity refresh. Do not turn an existing no-refresh deployment into a
  // spender on upgrade. An explicit paid-after-1h above may override it.
  if (process.env.AGENT_DEALER_MUSE_CAPACITY_REFRESH_MS === "off") return false;
  return true;
}

export function museCapacityProbeTimeoutMs(): number {
  const raw = process.env[MUSE_CAPACITY_PROBE_TIMEOUT_ENV];
  if (raw !== undefined && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return MUSE_CAPACITY_PROBE_TIMEOUT_MS_DEFAULT;
}

function validRoleObservedAtMs(
  role: "five_hour" | "weekly",
  nowMs: number
): number | null {
  const row = listCapacitySnapshots(MUSE_RUNTIME).find((w) => w.criticalRole === role);
  if (!row || row.remainingPercent === null || row.unavailableReason !== null || row.source === "unavailable") {
    return null;
  }
  const observedMs = Date.parse(row.observedAt);
  if (!Number.isFinite(observedMs) || observedMs > nowMs) return null;
  if (row.resetAt !== null) {
    const resetMs = Date.parse(row.resetAt);
    if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;
  }
  return observedMs;
}

/** Both halves must be valid and under one hour old. A fresh 5H window may
 * never hide a missing/stale 1W sibling (or vice versa). */
export function hasFreshMuseCapacityPair(nowMs = Date.now()): boolean {
  const fiveHour = validRoleObservedAtMs("five_hour", nowMs);
  const weekly = validRoleObservedAtMs("weekly", nowMs);
  return (
    fiveHour !== null &&
    weekly !== null &&
    nowMs - fiveHour < MUSE_CAPACITY_PROBE_STALE_AFTER_MS &&
    nowMs - weekly < MUSE_CAPACITY_PROBE_STALE_AFTER_MS
  );
}

function museProbeDiagnosticLogPath(): string {
  return path.join(getDataDir(), "capacity", "muse-probe.log");
}

const MUSE_PROBE_FAILURE_MESSAGE_MAX = 300;
const MUSE_PROBE_FAILURE_KIND_MAX = 100;

/** Keep the diagnostic log one JSON object per line and free of anything
 * beyond kind + message: strip control characters, then truncate. */
function sanitizeFailureText(value: string, max: number): string {
  return value.replace(/[\x00-\x1f\x7f]/g, "").slice(0, max);
}

function failureDetailFromTurn(
  failure: { kind: string; message: string } | null
): MuseProbeFailureDetail | null {
  if (!failure) return null;
  return {
    kind: sanitizeFailureText(failure.kind, MUSE_PROBE_FAILURE_KIND_MAX),
    message: sanitizeFailureText(failure.message, MUSE_PROBE_FAILURE_MESSAGE_MAX),
  };
}

function failureDetailFromError(err: unknown): MuseProbeFailureDetail {
  let message: string;
  if (err instanceof Error) {
    message = err.message;
  } else if (typeof err === "string") {
    message = err;
  } else {
    try {
      message = JSON.stringify(err) ?? "unknown error";
    } catch {
      message = "unknown error";
    }
  }
  if (!message) message = "unknown error";
  return {
    kind: "exception",
    message: sanitizeFailureText(message, MUSE_PROBE_FAILURE_MESSAGE_MAX),
  };
}

function appendMuseProbeDiagnostic(nowMs: number, result: MuseProbeResult): void {
  try {
    const file = museProbeDiagnosticLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(
      file,
      `${JSON.stringify({
        ts: new Date(nowMs).toISOString(),
        event: "muse_capacity_probe",
        trigger: "stale_60m",
        model: MUSE_CODE_CONTRIBUTOR_MODEL,
        ...result,
      })}\n`
    );
  } catch {
    // Diagnostics are advisory; capacity refresh must never fail on logging.
  }
}

/**
 * Explicit live endpoint for Muse probes under test isolation (NOT-802 R2).
 * The value is the isolated stand-in `muse` binary — an absolute path to an
 * executable file under the suite scratch root. `runMuseCapacityProbe`
 * spawns exactly this binary (as the host `command`), so setting the endpoint
 * routes the probe to the stand-in instead of authorizing the ambient binary.
 */
export const MUSE_PROBE_ENDPOINT_ENV = "AGENT_DEALER_MUSE_PROBE_ENDPOINT";

/** Trimmed endpoint value, or null when unset/blank. */
export function getMuseProbeEndpoint(): string | null {
  const raw = process.env[MUSE_PROBE_ENDPOINT_ENV]?.trim();
  return raw ? raw : null;
}

function isMuseProbeIsolated(): boolean {
  return process.env.AGENT_DEALER_TEST_ISOLATION === "1" || process.env.NODE_ENV === "test";
}

/**
 * NOT-802 R2: live Muse probes never spawn implicitly under test isolation.
 * `test:unit` sets `AGENT_DEALER_SKIP_LIVE_PROBE=1` (skip without spawning);
 * otherwise an explicit `AGENT_DEALER_MUSE_PROBE_ENDPOINT` is required, and a
 * missing or non-isolated endpoint throws before any child exists. Returns
 * the validated stand-in binary path under isolation, null in production
 * (where the endpoint is ignored). Production is unaffected.
 */
export function assertMuseProbeAllowed(): string | null {
  if (process.env.AGENT_DEALER_SKIP_LIVE_PROBE === "1") {
    throw new MuseProbeSkippedError("live Muse probe skipped in tests");
  }
  if (!isMuseProbeIsolated()) {
    return null;
  }
  const endpoint = getMuseProbeEndpoint();
  if (!endpoint) {
    throw new Error(
      `Refusing live Muse probe under test isolation: set ${MUSE_PROBE_ENDPOINT_ENV} to an explicit ` +
        "isolated stand-in `muse` binary path, or AGENT_DEALER_SKIP_LIVE_PROBE=1 to skip. " +
        "Unconfigured probes exit before spawning Muse.",
    );
  }
  // The value routes the spawn — a URL or bare word must never authorize the
  // ambient binary. Require an absolute path to an existing file, and when the
  // suite scratch root is known, require the stand-in to live under it.
  if (!path.isAbsolute(endpoint)) {
    throw new Error(
      `Refusing live Muse probe: ${MUSE_PROBE_ENDPOINT_ENV}=${endpoint} is not an absolute ` +
        "stand-in binary path. Point it at an isolated executable file.",
    );
  }
  try {
    if (!fs.statSync(endpoint).isFile()) {
      throw new Error("not a file");
    }
  } catch {
    throw new Error(
      `Refusing live Muse probe: ${MUSE_PROBE_ENDPOINT_ENV}=${endpoint} does not point at an ` +
        "existing stand-in binary. Point it at an isolated executable file.",
    );
  }
  const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim();
  if (scratch) {
    const rel = path.relative(scratch, endpoint);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(
        `Refusing live Muse probe: ${MUSE_PROBE_ENDPOINT_ENV}=${endpoint} escapes the suite ` +
          `scratch root ${scratch}. The stand-in must live under the suite root.`,
      );
    }
  }
  return endpoint;
}

export class MuseProbeSkippedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MuseProbeSkippedError";
  }
}

/** One bounded real turn followed by a read on the same restricted host. */
export async function runMuseCapacityProbe(
  nowMs = Date.now(),
  opts: MuseProbeOptions = {}
): Promise<MuseProbeResult> {
  // Injected-host runs are fixtures (no child is spawned); only a real-host
  // run is a live probe and needs the explicit-endpoint gate. Under isolation
  // the endpoint value routes the spawn: the host runs exactly the stand-in
  // binary, never the ambient `muse`.
  let probeEndpoint: string | null = null;
  if (opts.host === undefined) {
    probeEndpoint = assertMuseProbeAllowed();
  }
  const startedRealMs = Date.now();
  const timeoutMs = opts.timeoutMs ?? museCapacityProbeTimeoutMs();
  const ownsHost = opts.host === undefined;
  const host =
    opts.host ??
    new MuseCapacityHost({
      ...opts.hostOptions,
      // Isolated: the validated stand-in wins over any caller command, so a
      // stale MUSE_CLI or hostOptions.command can never defeat the endpoint.
      // Production (null): fall back to the caller's command or the ambient binary.
      command: probeEndpoint ?? opts.hostOptions?.command,
      args: opts.hostOptions?.args ?? [...MUSE_CAPACITY_PROBE_SERVE_ARGV],
      timeoutMs: Math.min(opts.hostOptions?.timeoutMs ?? timeoutMs, timeoutMs),
    });
  let result: MuseProbeResult;
  try {
    const turn = await runMuseServeTurn({
      host,
      prompt: MUSE_CAPACITY_PROBE_PROMPT,
      model: MUSE_CODE_CONTRIBUTOR_MODEL,
      cwd: os.tmpdir(),
      timeoutMs,
      rpcTimeoutMs: Math.min(15_000, timeoutMs),
    });
    if (!turn.admitted) {
      result = {
        ok: false,
        admitted: false,
        terminal: null,
        failureKind: "unadmitted",
        failureDetail: null,
        windowsUpdated: [],
        durationMs: Date.now() - startedRealMs,
      };
    } else {
      await host.readUsage();
      const checkNowMs = Math.max(nowMs, Date.now());
      const ok = hasFreshMuseCapacityPair(checkNowMs);
      const failureKind: MuseProbeFailureKind | null = ok
        ? null
        : turn.timedOut
          ? "timeout"
          : turn.failure !== null
            ? "turn_failed"
            : "no_windows";
      result = {
        ok,
        admitted: true,
        terminal: turn.terminal,
        failureKind,
        failureDetail:
          failureKind === "turn_failed" || failureKind === "timeout"
            ? failureDetailFromTurn(turn.failure)
            : null,
        windowsUpdated: ok ? ["rolling_all_models", "weekly_all_models"] : [],
        durationMs: Date.now() - startedRealMs,
      };
    }
  } catch (err) {
    result = {
      ok: false,
      admitted: false,
      terminal: null,
      failureKind: "exception",
      failureDetail: failureDetailFromError(err),
      windowsUpdated: [],
      durationMs: Date.now() - startedRealMs,
    };
  } finally {
    if (ownsHost) await host.shutdown().catch(() => undefined);
  }
  appendMuseProbeDiagnostic(nowMs, result);
  const detail =
    result.failureDetail !== null
      ? ` (${result.failureDetail.kind}: ${result.failureDetail.message})`
      : "";
  const outcome = result.ok ? "ok" : `failed: ${result.failureKind ?? "unknown"}${detail}`;
  console.error(`[muse-capacity] fallback ${outcome}`);
  return result;
}

let museProbeInFlight: Promise<MuseProbeResult> | null = null;
let lastMuseProbeAttemptMs = 0;
let consecutiveMuseProbeFailures = 0;

function museProbeCooldownMs(): number {
  const shift = Math.min(consecutiveMuseProbeFailures, 3);
  return Math.min(
    MUSE_CAPACITY_PROBE_ATTEMPT_COOLDOWN_MS * 2 ** shift,
    MUSE_CAPACITY_PROBE_BACKOFF_CAP_MS
  );
}

export function resetMuseCapacityProbeStateForTests(): void {
  museProbeInFlight = null;
  lastMuseProbeAttemptMs = 0;
  consecutiveMuseProbeFailures = 0;
}

export async function maybeProbeMuseCapacity(
  nowMs = Date.now(),
  opts: MuseProbeOptions = {}
): Promise<MuseProbeGateOutcome> {
  try {
    // NOT-802 R2: `test:unit` skips live probes without spawning. Injected-host
    // runs are fixtures and still run; only real-host runs skip here.
    if (opts.host === undefined && process.env.AGENT_DEALER_SKIP_LIVE_PROBE === "1") {
      return { probed: false, reason: "skipped" };
    }
    if (!isMusePaidFallbackEnabled()) return { probed: false, reason: "disabled" };
    if (!configuredCapacityRuntimes().includes(MUSE_RUNTIME)) {
      return { probed: false, reason: "unconfigured" };
    }
    if (hasFreshMuseCapacityPair(nowMs)) return { probed: false, reason: "fresh" };
    if (museProbeInFlight) {
      const shared = await museProbeInFlight;
      return {
        probed: true,
        reason: "shared",
        ok: shared.ok,
        failureKind: shared.failureKind,
        windowsUpdated: shared.windowsUpdated,
      };
    }
    if (nowMs - lastMuseProbeAttemptMs < museProbeCooldownMs()) {
      return { probed: false, reason: "backoff" };
    }
    lastMuseProbeAttemptMs = nowMs;
    const run = runMuseCapacityProbe(nowMs, opts);
    museProbeInFlight = run;
    try {
      const result = await run;
      consecutiveMuseProbeFailures = result.ok ? 0 : consecutiveMuseProbeFailures + 1;
      return {
        probed: true,
        reason: "completed",
        ok: result.ok,
        failureKind: result.failureKind,
        windowsUpdated: result.windowsUpdated,
      };
    } finally {
      if (museProbeInFlight === run) museProbeInFlight = null;
    }
  } catch {
    return { probed: false, reason: "error" };
  }
}

/** Free read first; only a still-missing/stale complete pair reaches the
 * bounded paid fallback. Route callers run this in the background. */
export async function refreshMuseCapacityIfStale(
  nowMs = Date.now(),
  opts: MuseProbeOptions = {}
): Promise<MuseProbeGateOutcome> {
  if (!configuredCapacityRuntimes().includes(MUSE_RUNTIME)) {
    return { probed: false, reason: "unconfigured" };
  }
  try {
    await maybeRefreshMuseCapacityFromHost({}, nowMs);
  } catch {
    // The paid gate below still decides from durable last-good rows.
  }
  return maybeProbeMuseCapacity(nowMs, opts);
}
