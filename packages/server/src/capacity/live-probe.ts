// packages/server/src/capacity/live-probe.ts
//
// NOT-733: re-check live capacity before honoring a cached usage cap.
//
// A stored `runtime_availability` row says an account was capped when the row
// was written. It says nothing about *now*: the reset may have passed, or the
// operator may have switched accounts (the Codex Dev incident — Dealer kept
// reporting the previous account's cap and a resumed run returned straight
// to capWait). Every gate that would skip, defer, or re-defer on a stored
// cap resolves through this module instead of reading the row directly:
//
// - Account switch wins immediately: a stored cap tagged with a different
//   sanitized identity than the current login is invalidated without probing.
// - Otherwise a cheap, bounded, per-runtime probe re-checks the account that
//   is logged in *now*. Probes are tri-state — available / capped / unknown —
//   so a timeout or transport error alone never implies capacity:
//   unknown honors a still-valid stored cap, and re-probes (short re-defer)
//   once the stored reset has passed.
// - Overlapping probes coalesce (single-flight per runtime) and non-forced
//   probes run at most once per interval; an operator/forced re-check always
//   probes fresh.
// - An in-flight probe is fenced against newer cap observations and account
//   changes: if either lands mid-probe, the stale verdict is discarded.
// - Sustained unknown past expiry eventually admits (grace-bounded): without
//   it a runtime whose probe can never answer (e.g. Cursor without the
//   dashboard opt-in) would wedge past every reset instead of resuming.
//
// A cached capacity reading or a successful CLI auth check alone never
// establishes capacity — each prober below performs a fresh authoritative
// read (or reports unknown when none exists).

import type { Runtime } from "@agent-dealer/shared";
import {
  remainingPercentFromFraction,
  remainingPercentFromUsedPercent,
} from "@agent-dealer/shared";
import {
  clearRuntimeAvailability,
  readRuntimeCapRow,
  recordRuntimeAvailability,
  runtimeCapVersion,
} from "../repository/runtime-availability.js";
import { listCapacitySnapshots } from "../repository/runtime-capacity.js";
import { currentAccountIdentity } from "./account-identity.js";
import {
  readCodexAppServerCapacity,
  type CodexAppServerReadResult,
} from "./codex-app-server.js";
import {
  runClaudeCapacityProbe,
  type ProbeFailureKind as ClaudeProbeFailureKind,
  type ProbeRunner as ClaudeProbeRunner,
} from "./claude-local-cache.js";
import {
  isCursorIndividualExperimentalEnabled,
  readCursorIndividualBilling,
  type CursorIndividualReadOptions,
} from "./cursor-individual.js";
import { getMuseCapacityHost } from "./muse-host.js";

export type LiveProbeStatus = "available" | "capped" | "unknown";

export interface LiveProbeResult {
  status: LiveProbeStatus;
  /** Sanitized identity the probe ran under (null = unknown). */
  accountId: string | null;
  /** Fresh provider reset when the probe established one. */
  resetAt: string | null;
  /** Operator-safe provider message (static text, never raw errors). */
  providerMessage: string | null;
  observedAt: string;
}

export interface ResolvedAvailability {
  available: boolean;
  /** Set when !available. */
  until?: string;
  /** Set when !available. */
  reason?: string;
  /** Cap account when !available, else the current identity (either may be null). */
  accountId: string | null;
  observedAt: string;
  providerMessage: string | null;
  /** Whether a fresh probe ran inside this call. */
  probed: boolean;
  /** The fresh (or cached) probe behind the verdict, when one exists. */
  probe: LiveProbeResult | null;
}

const num = (name: string, dflt: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};

/** Bound for one gating probe (ms). Every underlying read is itself bounded. */
export function liveProbeTimeoutMs(): number {
  return num("AGENT_DEALER_LIVE_PROBE_TIMEOUT_MS", 30_000);
}

/** Minimum gap between non-forced probes of one runtime (ms). */
export function liveProbeMinIntervalMs(): number {
  return num("AGENT_DEALER_LIVE_PROBE_INTERVAL_MS", 60_000);
}

/** Short re-defer once a stored reset has passed but the probe is unknown. */
export function unknownRecheckMs(): number {
  return num("AGENT_DEALER_LIVE_PROBE_UNKNOWN_RECHECK_MS", 60_000);
}

/**
 * Consecutive unknown-after-expiry probes before the wait admits anyway.
 * A single transport flake never clears a wait; a probe that can never
 * answer (Cursor without the dashboard opt-in) must not wedge past every
 * reset either.
 */
export function unknownAfterExpiryGrace(): number {
  return Math.max(1, Math.floor(num("AGENT_DEALER_LIVE_PROBE_UNKNOWN_GRACE", 15)));
}

/** Fallback horizon when a probe reports capped with no provider reset. */
export function probeCappedFallbackMs(): number {
  return num("AGENT_DEALER_LIVE_PROBE_CAPPED_FALLBACK_MS", 30 * 60_000);
}

/** Unit tests must never spawn real CLIs — `test:unit` sets this; stubs still run. */
function liveProbeSkippedForTests(): boolean {
  return process.env.AGENT_DEALER_SKIP_LIVE_PROBE === "1";
}

// ---------------------------------------------------------------------------
// Per-runtime probers (fresh authoritative reads, or unknown)
// ---------------------------------------------------------------------------

function unknownResult(accountId: string | null, providerMessage: string, nowMs: number): LiveProbeResult {
  return {
    status: "unknown",
    accountId,
    resetAt: null,
    providerMessage,
    observedAt: new Date(nowMs).toISOString(),
  };
}

function remainingOf(window: { usedPercent?: number | null; usedFraction?: number | null }): number | null {
  if (typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)) {
    return remainingPercentFromUsedPercent(window.usedPercent);
  }
  if (typeof window.usedFraction === "number" && Number.isFinite(window.usedFraction)) {
    return remainingPercentFromFraction(window.usedFraction);
  }
  return null;
}

/**
 * Codex verdict from one fresh `account/rateLimits/read`. Critical 5H/1W
 * windows decide when present (they gate turns); otherwise every reported
 * window counts. Any exhausted window (remaining 0) means capped; no
 * windows at all means unknown, never available.
 */
export function mapCodexReadToProbe(
  read: Pick<CodexAppServerReadResult, "windows" | "unavailable">,
  accountId: string | null,
  nowMs: number
): LiveProbeResult {
  const observedAt = new Date(nowMs).toISOString();
  const critical = read.windows.filter((w) => w.criticalRole === "five_hour" || w.criticalRole === "weekly");
  const considered = critical.length > 0 ? critical : read.windows;
  let exhausted: { bucket: string; resetAt: string | null } | null = null;
  let usable = 0;
  for (const w of considered) {
    const remaining = remainingOf(w);
    if (remaining === null) continue;
    usable += 1;
    if (remaining <= 0 && !exhausted) {
      exhausted = { bucket: w.providerBucket, resetAt: w.resetAt ?? null };
    }
  }
  if (exhausted) {
    const e = exhausted as { bucket: string; resetAt: string | null };
    return {
      status: "capped",
      accountId,
      resetAt: e.resetAt,
      providerMessage: `codex ${e.bucket} window exhausted${e.resetAt ? ` — resets ${e.resetAt}` : ""}`,
      observedAt,
    };
  }
  if (usable > 0) {
    return { status: "available", accountId, resetAt: null, providerMessage: null, observedAt };
  }
  const reason = read.unavailable[0]?.reason ?? "missing";
  const message =
    reason === "unsupported"
      ? "codex server without rate-limits method"
      : reason === "unparsable"
        ? "codex capacity payload unparsable"
        : "no codex capacity reading (signed out or unreachable)";
  return unknownResult(accountId, message, nowMs);
}

export interface CodexLiveProbeOptions {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  nowMs?: number;
}

/** Fresh Codex verdict over one bounded `account/rateLimits/read`. */
export async function probeCodexLiveCapacity(opts: CodexLiveProbeOptions = {}): Promise<LiveProbeResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const accountId = currentAccountIdentity("codex_local");
  try {
    const read = await readCodexAppServerCapacity({
      command: opts.command,
      args: opts.args,
      env: opts.env,
      timeoutMs: opts.timeoutMs ?? liveProbeTimeoutMs(),
      nowMs,
    });
    return mapCodexReadToProbe(read, accountId, nowMs);
  } catch {
    return unknownResult(accountId, "codex capacity probe failed", nowMs);
  }
}

const CLAUDE_PROBE_FAILURE_MESSAGES: Record<ClaudeProbeFailureKind, string> = {
  spawn: "claude CLI could not be started for the /usage probe",
  timeout: "claude /usage probe timed out",
  nonzero_exit: "claude /usage probe exited with an error",
  no_windows: "claude /usage reported no 5H/1W plan limits",
  not_local_command: "claude /usage did not resolve as a local command",
  unexpected_cost: "claude /usage probe cost could not be verified as $0",
};

/** Fresh Claude snapshots for `windowKeys` (written by this probe, not older cache). */
function freshCriticalSnapshots(
  runtime: Runtime,
  windowKeys: string[],
  probeStartMs: number
): Array<{ remainingPercent: number | null; resetAt: string | null; criticalRole: string | null }> {
  const rows = listCapacitySnapshots(runtime);
  const out: Array<{ remainingPercent: number | null; resetAt: string | null; criticalRole: string | null }> = [];
  for (const key of windowKeys) {
    const row = rows.find((r) => r.windowKey === key);
    if (!row) continue;
    const observedMs = Date.parse(row.observedAt);
    // Defensive freshness: only this probe's own write counts (5min tolerance
    // for provider event timestamps that predate the spawn).
    if (!Number.isFinite(observedMs) || observedMs < probeStartMs - 300_000) continue;
    if (row.unavailableReason !== null || row.source === "unavailable") continue;
    out.push({ remainingPercent: row.remainingPercent, resetAt: row.resetAt, criticalRole: row.criticalRole });
  }
  return out;
}

/**
 * Shared 5H/1W verdict over fresh snapshots: any exhausted critical window
 * caps; a complete fresh pair with headroom is available; anything else
 * (partial, stale, unscaled) is unknown.
 */
export function mapFreshPairToProbe(
  runtime: "claude_code" | "muse_code",
  fresh: Array<{ remainingPercent: number | null; resetAt: string | null; criticalRole: string | null }>,
  accountId: string | null,
  nowMs: number,
  unknownMessage: string
): LiveProbeResult {
  const observedAt = new Date(nowMs).toISOString();
  const critical = fresh.filter((w) => w.criticalRole === "five_hour" || w.criticalRole === "weekly");
  const exhausted = critical.find((w) => w.remainingPercent !== null && w.remainingPercent <= 0);
  if (exhausted) {
    return {
      status: "capped",
      accountId,
      resetAt: exhausted.resetAt,
      providerMessage:
        `${runtime === "claude_code" ? "claude" : "muse"} ${exhausted.criticalRole === "weekly" ? "weekly" : "5-hour"} window exhausted` +
        (exhausted.resetAt ? ` — resets ${exhausted.resetAt}` : ""),
      observedAt,
    };
  }
  const roles = new Set(
    critical.filter((w) => w.remainingPercent !== null && w.remainingPercent > 0).map((w) => w.criticalRole)
  );
  if (roles.has("five_hour") && roles.has("weekly")) {
    return { status: "available", accountId, resetAt: null, providerMessage: null, observedAt };
  }
  return unknownResult(accountId, unknownMessage, nowMs);
}

export interface ClaudeProbeSummary {
  ok: boolean;
  failureKind: ClaudeProbeFailureKind | null;
  windowsUpdated: string[];
}

/** Claude verdict over a finished `/usage` probe plus its fresh snapshots. */
export function mapClaudeProbeToProbe(
  probe: ClaudeProbeSummary,
  accountId: string | null,
  nowMs: number
): LiveProbeResult {
  if (!probe.ok) {
    return unknownResult(
      accountId,
      (probe.failureKind && CLAUDE_PROBE_FAILURE_MESSAGES[probe.failureKind]) || "claude capacity probe failed",
      nowMs
    );
  }
  return mapFreshPairToProbe(
    "claude_code",
    freshCriticalSnapshots("claude_code", probe.windowsUpdated, nowMs),
    accountId,
    nowMs,
    "claude /usage probe produced no fresh 5H/1W pair"
  );
}

export interface ClaudeLiveProbeOptions {
  runner?: ClaudeProbeRunner;
  bin?: string;
  timeoutMs?: number;
  nowMs?: number;
}

/** Fresh Claude verdict: one free `/usage` probe, then its fresh snapshots. */
export async function probeClaudeLiveCapacity(opts: ClaudeLiveProbeOptions = {}): Promise<LiveProbeResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const accountId = currentAccountIdentity("claude_code");
  let probe;
  try {
    probe = await runClaudeCapacityProbe(nowMs, {
      runner: opts.runner,
      bin: opts.bin,
      timeoutMs: opts.timeoutMs ?? liveProbeTimeoutMs(),
    });
  } catch {
    return unknownResult(accountId, "claude capacity probe failed", nowMs);
  }
  return mapClaudeProbeToProbe(probe, accountId, nowMs);
}

export interface CursorBillingSummary {
  failure: unknown;
  remainingPercent: number | null;
  cycleEnd: string | null;
  unavailableReason: unknown;
}

/** Cursor verdict over one dashboard billing observation. */
export function mapCursorBillingToProbe(
  obs: CursorBillingSummary,
  accountId: string | null,
  nowMs: number
): LiveProbeResult {
  if (obs.failure || obs.unavailableReason !== null) {
    return unknownResult(accountId, "cursor dashboard read failed", nowMs);
  }
  if (obs.remainingPercent === null) {
    return unknownResult(accountId, "cursor dashboard reported no usable scale", nowMs);
  }
  if (obs.remainingPercent <= 0) {
    return {
      status: "capped",
      accountId,
      resetAt: obs.cycleEnd,
      providerMessage: `cursor billing cycle exhausted${obs.cycleEnd ? ` — resets ${obs.cycleEnd}` : ""}`,
      observedAt: new Date(nowMs).toISOString(),
    };
  }
  return {
    status: "available",
    accountId,
    resetAt: null,
    providerMessage: null,
    observedAt: new Date(nowMs).toISOString(),
  };
}

export interface CursorLiveProbeOptions {
  fetchImpl?: CursorIndividualReadOptions["fetchImpl"];
  loadCredential?: CursorIndividualReadOptions["loadCredential"];
  timeoutMs?: number;
  nowMs?: number;
}

/**
 * Fresh Cursor verdict over the opt-in dashboard read. Without the
 * experimental opt-in there is no authoritative surface — unknown, never a
 * guess from the auth check.
 */
export async function probeCursorLiveCapacity(opts: CursorLiveProbeOptions = {}): Promise<LiveProbeResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const accountId = currentAccountIdentity("cursor_local");
  if (!isCursorIndividualExperimentalEnabled()) {
    return unknownResult(accountId, "cursor dashboard probe not enabled", nowMs);
  }
  try {
    const obs = await readCursorIndividualBilling({
      fetchImpl: opts.fetchImpl,
      loadCredential: opts.loadCredential,
      timeoutMs: opts.timeoutMs ?? liveProbeTimeoutMs(),
      nowMs,
    });
    return mapCursorBillingToProbe(
      {
        failure: obs.failure,
        remainingPercent: obs.billing.remainingPercent,
        cycleEnd: obs.billing.cycleEnd,
        unavailableReason: obs.billing.unavailableReason,
      },
      accountId,
      nowMs
    );
  } catch {
    return unknownResult(accountId, "cursor dashboard read failed", nowMs);
  }
}

/** Muse verdict over one owned-host `usage/read` plus its fresh snapshots. */
export function mapMuseReadToProbe(
  outcome: { status: string; written?: string[]; reason?: string },
  accountId: string | null,
  nowMs: number
): LiveProbeResult {
  if (outcome.status !== "observed") {
    const message =
      outcome.status === "failure" && outcome.reason === "unsupported"
        ? "muse server without usage surface"
        : "no muse capacity observation on this host";
    return unknownResult(accountId, message, nowMs);
  }
  return mapFreshPairToProbe(
    "muse_code",
    freshCriticalSnapshots("muse_code", outcome.written ?? [], nowMs),
    accountId,
    nowMs,
    "muse usage read produced no fresh 5H/1W pair"
  );
}

/**
 * Fresh Muse verdict: one free `usage/read` on the server-owned host.
 * Never the paid fallback turn — gating must not spend model work.
 */
export async function probeMuseLiveCapacity(opts: { nowMs?: number } = {}): Promise<LiveProbeResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const accountId = currentAccountIdentity("muse_code");
  let outcome;
  try {
    outcome = await getMuseCapacityHost().readUsage();
  } catch {
    return unknownResult(accountId, "muse capacity read failed", nowMs);
  }
  return mapMuseReadToProbe(outcome, accountId, nowMs);
}

// ---------------------------------------------------------------------------
// Probe entry point (single-flight, throttled, stubbed in tests)
// ---------------------------------------------------------------------------

export type LiveProbeFn = (runtime: Runtime, opts?: { timeoutMs?: number }) => LiveProbeResult | Promise<LiveProbeResult>;

let liveProbeStubForTests: LiveProbeFn | null = null;

/** Replace the subprocess/network probe in unit tests (honored even when skipped). */
export function setLiveProbeForTests(fn: LiveProbeFn | null): void {
  liveProbeStubForTests = fn;
}

interface RuntimeProbeState {
  inFlight: Promise<LiveProbeResult> | null;
  last: { at: number; result: LiveProbeResult } | null;
  /** Consecutive unknown verdicts applied past the stored reset (grace-bounded). */
  unknownAfterExpiry: number;
}

const probeState = new Map<Runtime, RuntimeProbeState>();

function stateFor(runtime: Runtime): RuntimeProbeState {
  let s = probeState.get(runtime);
  if (!s) {
    s = { inFlight: null, last: null, unknownAfterExpiry: 0 };
    probeState.set(runtime, s);
  }
  return s;
}

/** Test helper — drop single-flight, throttle, and grace state. */
export function resetLiveProbeStateForTests(): void {
  probeState.clear();
}

async function runRealProbe(runtime: Runtime, nowMs: number, timeoutMs: number): Promise<LiveProbeResult> {
  switch (runtime) {
    case "codex_local":
      return probeCodexLiveCapacity({ nowMs, timeoutMs });
    case "claude_code":
      return probeClaudeLiveCapacity({ nowMs, timeoutMs });
    case "cursor_local":
      return probeCursorLiveCapacity({ nowMs, timeoutMs });
    case "muse_code":
      return probeMuseLiveCapacity({ nowMs });
  }
}

/**
 * One fresh capacity probe for a runtime. Overlapping callers share the
 * in-flight probe; the verdict is cached for the throttle window.
 */
export async function probeRuntimeCapacity(
  runtime: Runtime,
  opts?: { timeoutMs?: number }
): Promise<LiveProbeResult> {
  const s = stateFor(runtime);
  if (s.inFlight) return s.inFlight;
  const nowMs = Date.now();
  const timeoutMs = opts?.timeoutMs ?? liveProbeTimeoutMs();
  const run = (async (): Promise<LiveProbeResult> => {
    if (liveProbeStubForTests) return liveProbeStubForTests(runtime, { timeoutMs });
    if (liveProbeSkippedForTests()) {
      return unknownResult(currentAccountIdentity(runtime), "live probe skipped in tests", nowMs);
    }
    return runRealProbe(runtime, nowMs, timeoutMs);
  })();
  s.inFlight = run;
  try {
    const result = await run;
    s.last = { at: Date.now(), result };
    return result;
  } finally {
    if (s.inFlight === run) s.inFlight = null;
  }
}

// ---------------------------------------------------------------------------
// Gate: resolve a stored cap against live state
// ---------------------------------------------------------------------------

export interface ResolveOptions {
  /** Bypass the throttle and always probe fresh (operator re-check). */
  force?: boolean;
  nowMs?: number;
}

function honoredFromRow(
  row: { unavailableUntil: string; reason: string; accountId: string | null; observedAt: string; providerMessage: string | null },
  extra: Pick<ResolvedAvailability, "probed" | "probe">
): ResolvedAvailability {
  return {
    available: false,
    until: row.unavailableUntil,
    reason: row.reason,
    accountId: row.accountId,
    observedAt: row.observedAt,
    providerMessage: row.providerMessage,
    ...extra,
  };
}

/**
 * Resolve the effective availability of a runtime: account switch
 * invalidates immediately; otherwise a stored cap is re-checked live
 * before it is honored. See the module header for the full policy.
 */
export async function resolveRuntimeAvailability(
  runtime: Runtime,
  opts?: ResolveOptions
): Promise<ResolvedAvailability> {
  const nowMs = opts?.nowMs ?? Date.now();
  const s = stateFor(runtime);
  const row = readRuntimeCapRow(runtime);
  const identity = currentAccountIdentity(runtime);

  // Account switch wins without probing: the stored cap belongs to whoever
  // was logged in when it was observed.
  if (row && row.accountId && identity && row.accountId !== identity) {
    clearRuntimeAvailability(runtime);
    s.last = null;
    s.unknownAfterExpiry = 0;
    console.warn(
      `[live-probe] ${runtime} account changed (${row.accountId} -> ${identity}) — stored cap invalidated`
    );
    return {
      available: true,
      accountId: identity,
      observedAt: new Date(nowMs).toISOString(),
      providerMessage: `account changed from ${row.accountId} — previous cap invalidated`,
      probed: false,
      probe: null,
    };
  }

  if (!row) {
    return {
      available: true,
      accountId: identity,
      observedAt: new Date(nowMs).toISOString(),
      providerMessage: null,
      probed: false,
      probe: null,
    };
  }

  const untilMs = Date.parse(row.unavailableUntil);
  const expired = !Number.isFinite(untilMs) || untilMs <= nowMs;
  const lastProbe = s.last;
  const throttleMs = liveProbeMinIntervalMs();
  const shouldProbe =
    opts?.force === true || expired || !lastProbe || nowMs - lastProbe.at >= throttleMs;
  if (!shouldProbe && lastProbe) {
    return honoredFromRow(row, { probed: false, probe: lastProbe.result });
  }

  const versionBefore = runtimeCapVersion(runtime);
  const result = await probeRuntimeCapacity(runtime);

  // Fence: a newer cap observation (or a clear) that landed mid-probe
  // discards the stale verdict instead of applying it.
  if (runtimeCapVersion(runtime) !== versionBefore) {
    const freshRow = readRuntimeCapRow(runtime);
    if (!freshRow) {
      return {
        available: true,
        accountId: currentAccountIdentity(runtime),
        observedAt: new Date(nowMs).toISOString(),
        providerMessage: null,
        probed: true,
        probe: result,
      };
    }
    return honoredFromRow(freshRow, { probed: true, probe: result });
  }
  const freshRow = readRuntimeCapRow(runtime);
  if (!freshRow) {
    return {
      available: true,
      accountId: currentAccountIdentity(runtime),
      observedAt: new Date(nowMs).toISOString(),
      providerMessage: null,
      probed: true,
      probe: result,
    };
  }
  const freshIdentity = currentAccountIdentity(runtime);
  if (freshIdentity && identity && freshIdentity !== identity) {
    clearRuntimeAvailability(runtime);
    s.last = null;
    s.unknownAfterExpiry = 0;
    return {
      available: true,
      accountId: freshIdentity,
      observedAt: new Date(nowMs).toISOString(),
      providerMessage: `account changed from ${identity} — previous cap invalidated`,
      probed: true,
      probe: result,
    };
  }

  if (result.status === "available") {
    clearRuntimeAvailability(runtime);
    s.unknownAfterExpiry = 0;
    return {
      available: true,
      accountId: result.accountId ?? identity,
      observedAt: result.observedAt,
      providerMessage: null,
      probed: true,
      probe: result,
    };
  }

  if (result.status === "capped") {
    s.unknownAfterExpiry = 0;
    const resetMs = result.resetAt ? Date.parse(result.resetAt) : Number.NaN;
    const until =
      Number.isFinite(resetMs) && resetMs > nowMs
        ? result.resetAt!
        : untilMs > nowMs
          ? row.unavailableUntil
          : new Date(nowMs + probeCappedFallbackMs()).toISOString();
    const reason = `${runtime} usage capped — ${result.providerMessage ?? "live probe reports no remaining capacity"}`;
    recordRuntimeAvailability({
      runtime,
      unavailableUntil: until,
      reason,
      providerResetAt: Number.isFinite(resetMs) && resetMs > nowMs ? result.resetAt : row.providerResetAt,
      limitType: row.limitType,
      accountId: result.accountId ?? identity,
      providerMessage: result.providerMessage,
    });
    const updated = readRuntimeCapRow(runtime) ?? {
      unavailableUntil: until,
      reason,
      accountId: result.accountId ?? identity,
      observedAt: new Date(nowMs).toISOString(),
      providerMessage: result.providerMessage,
    };
    return honoredFromRow(updated, { probed: true, probe: result });
  }

  // Unknown: a still-valid stored cap stays honored; past the reset the wait
  // re-probes on a short horizon instead of treating the timeout as capacity.
  // Sustained unknown past expiry eventually admits (grace-bounded).
  if (!expired) {
    return honoredFromRow(row, { probed: true, probe: result });
  }
  s.unknownAfterExpiry += 1;
  if (s.unknownAfterExpiry > unknownAfterExpiryGrace()) {
    const streak = s.unknownAfterExpiry;
    clearRuntimeAvailability(runtime);
    s.unknownAfterExpiry = 0;
    console.warn(
      `[live-probe] ${runtime} probe unknown past expiry ${streak} times — admitting after grace`
    );
    return {
      available: true,
      accountId: result.accountId ?? identity,
      observedAt: result.observedAt,
      providerMessage: "capacity unknown past reset — admitted after sustained re-checks",
      probed: true,
      probe: result,
    };
  }
  const until = new Date(nowMs + unknownRecheckMs()).toISOString();
  const reason = `${runtime} capacity unknown — re-checking shortly`;
  recordRuntimeAvailability({
    runtime,
    unavailableUntil: until,
    reason,
    providerResetAt: null,
    limitType: null,
    accountId: result.accountId ?? identity,
    providerMessage: result.providerMessage,
  });
  const updated = readRuntimeCapRow(runtime) ?? {
    unavailableUntil: until,
    reason,
    accountId: result.accountId ?? identity,
    observedAt: new Date(nowMs).toISOString(),
    providerMessage: result.providerMessage,
  };
  return honoredFromRow(updated, { probed: true, probe: result });
}
