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
//   stable account key than the current login is invalidated without probing.
// - Otherwise a cheap, bounded, per-runtime probe re-checks the account that
//   is logged in *now*. Probes are tri-state — available / capped / unknown —
//   so a timeout or transport error alone never implies capacity:
//   unknown honors a still-valid stored cap, and re-probes (short re-defer)
//   once the stored reset has passed.
// - Overlapping probes for one runtime and account coalesce, and non-forced
//   probes run at most once per interval; an operator/forced re-check always
//   probes fresh.
// - An in-flight probe is fenced against newer cap observations and account
//   changes: if either lands mid-probe, the stale verdict is discarded.
// - Unknown past expiry re-defers on a bounded backoff, forever: elapsed
//   time plus repeated timeouts or transport failures alone never imply
//   capacity, so only a verified available (or a real account switch)
//   clears a stored wait.
// - A forced re-check always probes the current account fresh — even when
//   the stored cap just invalidated on an account switch, and even when no
//   cap row exists (a live capped verdict then records a fresh row).
//
// A cached capacity reading or a successful CLI auth check alone never
// establishes capacity — each prober below performs a fresh authoritative
// read (or reports unknown when none exists).

import type { Runtime } from "@agent-dealer/shared";
import {
  isWindowKnown,
  remainingPercentFromFraction,
  remainingPercentFromUsedPercent,
} from "@agent-dealer/shared";
import {
  RUNNER_CAP_OBSERVATION_SOURCE,
  clearRuntimeAvailability,
  readRuntimeCapRow,
  recordRuntimeAvailability,
  runtimeCapVersion,
  type ActiveRuntimeCap,
} from "../repository/runtime-availability.js";
import { listCapacitySnapshots } from "../repository/runtime-capacity.js";
import {
  compareStoredAccount,
  currentAccountIdentity,
  currentAccountKey,
  displayAccountIdentity,
} from "./account-identity.js";
import { DEFAULT_STALE_AFTER_MS } from "./adapter.js";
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
  fromStoredSnapshots?: boolean;
  status: LiveProbeStatus;
  /** Masked display label the probe ran under (null = unknown). */
  accountId: string | null;
  /** Fresh provider reset when the probe established one. */
  resetAt: string | null;
  /** Operator-safe provider message (static text, never raw errors). */
  providerMessage: string | null;
  observedAt: string;
  /** Stored acquisition reference when the verdict came from normalized snapshots. */
  observationSource?: string | null;
}

export type CapHoldKind = "verified_cap" | "capacity_recheck";

export interface ResolvedAvailability {
  available: boolean;
  /** Set when !available. */
  until?: string;
  /** Set when !available. */
  reason?: string;
  /** Masked cap-account label when !available, else the current label (either may be null). */
  accountId: string | null;
  observedAt: string;
  providerMessage: string | null;
  /** Whether a fresh probe ran inside this call. */
  probed: boolean;
  /** The fresh (or cached) probe behind the verdict, when one exists. */
  probe: LiveProbeResult | null;
  /** How the hold should be surfaced when !available. */
  holdKind?: CapHoldKind;
  /** Provider reset from the stored row, when one exists. */
  providerResetAt?: string | null;
  /** Source of the capacity observation that cleared or updated the hold. */
  capObservationSource?: string | null;
  /** Latest unknown-probe diagnostic (never substituted for provider messages). */
  probeDiagnostic?: string | null;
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

/** Base re-defer once a stored reset has passed but the probe is unknown. */
export function unknownRecheckMs(): number {
  return num("AGENT_DEALER_LIVE_PROBE_UNKNOWN_RECHECK_MS", 60_000);
}

/** Upper bound for the unknown-past-expiry re-deferral backoff. */
export function unknownRecheckMaxMs(): number {
  return Math.max(
    unknownRecheckMs(),
    num("AGENT_DEALER_LIVE_PROBE_UNKNOWN_RECHECK_MAX_MS", 30 * 60_000)
  );
}

/**
 * Bounded exponential backoff over consecutive unknown-past-expiry probes:
 * base, 2x, 4x … capped at the max. Unknown never admits — the wait only
 * shortens or clears on a verified probe verdict.
 */
export function unknownRecheckDelayMs(streak: number): number {
  const base = unknownRecheckMs();
  if (!(base > 0)) return unknownRecheckMaxMs();
  const shift = Math.min(Math.max(Math.floor(streak) - 1, 0), 5);
  return Math.min(base * 2 ** shift, unknownRecheckMaxMs());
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

const PAIR_SNAPSHOT_RUNTIMES = new Set<Runtime>(["claude_code", "codex_local", "muse_code"]);

/** NOT-789: Dealer re-check rows use this reason — not verified provider quota exhaustion. */
export function isCapacityRecheckReason(reason: string): boolean {
  return reason.includes("capacity unknown — re-checking shortly");
}

/** Provider quota evidence preserved on the row (independent of transient re-check reason). */
export function rowHasPreservedProviderEvidence(
  row: Pick<ActiveRuntimeCap, "reason" | "providerResetAt" | "providerMessage">
): boolean {
  if (row.providerResetAt !== null || row.providerMessage !== null) return true;
  return row.reason.includes("usage capped") && !isCapacityRecheckReason(row.reason);
}

/** True when the row reflects a verified provider cap, not an unknown re-check wait. */
export function rowHasVerifiedProviderCap(row: Pick<ActiveRuntimeCap, "reason" | "providerResetAt" | "providerMessage">): boolean {
  if (isCapacityRecheckReason(row.reason)) return false;
  return (
    row.providerResetAt !== null ||
    row.providerMessage !== null ||
    row.reason.includes("usage capped")
  );
}

function snapshotBelongsToCurrentAccount(
  snapshotAccountId: string | null | undefined,
  runtime: Runtime
): boolean {
  if (!snapshotAccountId) return false;
  return compareStoredAccount(snapshotAccountId, runtime) === "same";
}

function holdKindForRow(row: Pick<ActiveRuntimeCap, "reason">): CapHoldKind {
  return isCapacityRecheckReason(row.reason) ? "capacity_recheck" : "verified_cap";
}

/**
 * Allowlisted public observation labels (`provider:channel`); rejects server-side
 * pointers (log paths, opaque probe ids) before they reach the Agents API.
 */
const PUBLIC_OBSERVATION_SOURCE_RE = /^[a-z][a-z0-9-]*:[a-z0-9][a-z0-9_/]*$/;

const PUBLIC_CAPACITY_SOURCE_LABELS = new Set([
  "supported_protocol",
  "observed_event",
  "experimental_api",
]);

/** Map one stored acquisition reference to a public observation source label. */
export function publicCapObservationSource(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || raw === "") return null;
  return PUBLIC_OBSERVATION_SOURCE_RE.test(raw) ? raw : null;
}

/** Sanitize a stored observation source before it leaves resolve/Agents (NOT-789 egress). */
export function egressCapObservationSource(raw: string | null | undefined): string | null {
  const fromRef = publicCapObservationSource(raw);
  if (fromRef) return fromRef;
  if (typeof raw === "string" && PUBLIC_CAPACITY_SOURCE_LABELS.has(raw)) return raw;
  return null;
}

function rowHasVerifiedProviderQuotaEvidence(
  row: Pick<ActiveRuntimeCap, "providerResetAt" | "providerMessage">
): boolean {
  return row.providerResetAt !== null || row.providerMessage !== null;
}

/** Fallback snapshot pairs must not overturn a newer verified provider cap (NOT-789). */
function fallbackSnapshotsApplyToRow(
  row: ActiveRuntimeCap,
  snapshot: LiveProbeResult
): boolean {
  if (isCapacityRecheckReason(row.reason) && !rowHasPreservedProviderEvidence(row)) {
    return true;
  }
  if (!rowHasVerifiedProviderQuotaEvidence(row)) {
    return true;
  }
  const snapMs = Date.parse(snapshot.observedAt);
  const capMs = Date.parse(row.observedAt);
  if (!Number.isFinite(snapMs) || !Number.isFinite(capMs)) return false;
  return snapMs > capMs;
}

function publicCapObservationSourceFromSnapshots(
  evidenceRefs: string[],
  sources: string[]
): string | null {
  const labels = [
    ...new Set(evidenceRefs.map((ref) => publicCapObservationSource(ref)).filter(Boolean)),
  ] as string[];
  if (labels.length === 1) return labels[0]!;
  if (labels.length > 1) return labels.join(", ");
  const sourceLabels = [
    ...new Set(sources.filter((s) => PUBLIC_CAPACITY_SOURCE_LABELS.has(s)).map((s) => s)),
  ];
  if (sourceLabels.length === 1) return sourceLabels[0]!;
  if (sourceLabels.length > 1) return sourceLabels.join(", ");
  return null;
}

/** Verified provider caps block routing; unknown re-check waits do not. */
export function availabilityBlocksRouting(avail: ResolvedAvailability): boolean {
  if (avail.available) return false;
  const holdKind =
    avail.holdKind ??
    (avail.reason && isCapacityRecheckReason(avail.reason) ? "capacity_recheck" : "verified_cap");
  return holdKind === "verified_cap";
}

/**
 * NOT-789: fresh provider-backed 5H/1W pair from normalized snapshots (e.g. Muse
 * fallback host) when the free gate probe could not observe usage on this host.
 */
export function probeFromKnownCapacitySnapshots(
  runtime: Runtime,
  nowMs: number
): { result: LiveProbeResult; observationSource: string | null } | null {
  if (!PAIR_SNAPSHOT_RUNTIMES.has(runtime)) return null;
  const accountId = currentAccountIdentity(runtime);
  const rows = listCapacitySnapshots(runtime);
  const knownCritical = rows.filter(
    (w) =>
      (w.criticalRole === "five_hour" || w.criticalRole === "weekly") &&
      isWindowKnown(w, nowMs) &&
      snapshotBelongsToCurrentAccount(w.accountId, runtime)
  );
  if (knownCritical.length === 0) return null;
  const evidenceRefs = [...new Set(knownCritical.map((w) => w.evidenceRef).filter(Boolean))] as string[];
  const sources = [...new Set(knownCritical.map((w) => w.source).filter(Boolean))] as string[];
  const observationSource = publicCapObservationSourceFromSnapshots(evidenceRefs, sources);
  const fresh = knownCritical.map((w) => ({
    remainingPercent: w.remainingPercent,
    resetAt: w.resetAt,
    criticalRole: w.criticalRole,
    observedAt: w.observedAt,
  }));
  const pairRuntime: "claude_code" | "muse_code" | "codex_local" =
    runtime === "muse_code" ? "muse_code" : runtime === "codex_local" ? "codex_local" : "claude_code";
  const result = mapFreshPairToProbe(pairRuntime, fresh, accountId, nowMs, "stored capacity pair incomplete or stale");
  if (result.status === "unknown") return null;
  return { result, observationSource };
}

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
 * Fresh = observed inside the window's stale horizon. A missing or
 * unparseable stamp counts as fresh — production reads always stamp the
 * read time, so this only matters for direct mapper callers.
 */
function isFreshCodexWindow(
  window: { observedAt?: string; staleAfterMs?: number | null },
  nowMs: number
): boolean {
  if (!window.observedAt) return true;
  const observedMs = Date.parse(window.observedAt);
  if (!Number.isFinite(observedMs)) return true;
  const staleAfterMs = window.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  return nowMs - observedMs <= staleAfterMs;
}

/**
 * Codex verdict from one fresh `account/rateLimits/read` (NOT-1185).
 * Usable evidence is a critical 5H/1W window with a valid scale observed
 * inside its stale horizon: any usable exhausted window caps (with its
 * reset); otherwise at least one usable window with headroom is
 * available. Codex may legitimately report only one of the pair — e.g.
 * only the weekly window at full remaining after a reset — and requiring
 * both windows kept answering unknown, which honored a stale stored cap
 * indefinitely. Anything else — empty, stale-only, invalid-only, failed,
 * or non-critical-only readings — is unknown, never available.
 * Non-critical buckets never decide on their own.
 */
export function mapCodexReadToProbe(
  read: Pick<CodexAppServerReadResult, "windows" | "unavailable">,
  accountId: string | null,
  nowMs: number
): LiveProbeResult {
  const observedAt = new Date(nowMs).toISOString();
  const critical = read.windows.filter((w) => w.criticalRole === "five_hour" || w.criticalRole === "weekly");
  const usable = critical
    .map((w) => ({ window: w, remaining: remainingOf(w) }))
    .filter(
      (c): c is { window: (typeof critical)[number]; remaining: number } =>
        c.remaining !== null && isFreshCodexWindow(c.window, nowMs)
    );
  const exhausted = usable.find((c) => c.remaining <= 0);
  if (exhausted) {
    const windowLabel = exhausted.window.criticalRole === "weekly" ? "weekly" : "5-hour";
    const resetAt = exhausted.window.resetAt ?? null;
    return {
      status: "capped",
      accountId,
      resetAt,
      providerMessage: `codex ${windowLabel} window exhausted${resetAt ? ` — resets ${resetAt}` : ""}`,
      observedAt,
    };
  }
  if (usable.some((c) => c.remaining > 0)) {
    return { status: "available", accountId, resetAt: null, providerMessage: null, observedAt };
  }
  if (critical.length > 0) {
    return unknownResult(accountId, "codex capacity reading has no fresh usable window", nowMs);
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
const PAIR_RUNTIME_LABEL: Record<"claude_code" | "muse_code" | "codex_local", string> = {
  claude_code: "claude",
  muse_code: "muse",
  codex_local: "codex",
};

export function mapFreshPairToProbe(
  runtime: "claude_code" | "muse_code" | "codex_local",
  fresh: Array<{
    remainingPercent: number | null;
    resetAt: string | null;
    criticalRole: string | null;
    observedAt?: string | null;
  }>,
  accountId: string | null,
  nowMs: number,
  unknownMessage: string
): LiveProbeResult {
  const critical = fresh.filter((w) => w.criticalRole === "five_hour" || w.criticalRole === "weekly");
  const observedMs = critical
    .map((w) => (w.observedAt ? Date.parse(w.observedAt) : Number.NaN))
    .filter((ms) => Number.isFinite(ms));
  const observedAt =
    observedMs.length > 0
      ? new Date(Math.min(...observedMs)).toISOString()
      : new Date(nowMs).toISOString();
  const exhausted = critical.find((w) => w.remainingPercent !== null && w.remainingPercent <= 0);
  if (exhausted) {
    return {
      status: "capped",
      accountId,
      resetAt: exhausted.resetAt,
      providerMessage:
        `${PAIR_RUNTIME_LABEL[runtime]} ${exhausted.criticalRole === "weekly" ? "weekly" : "5-hour"} window exhausted` +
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
  const fromRead = mapMuseReadToProbe(outcome, accountId, nowMs);
  if (fromRead.status !== "unknown") {
    return {
      ...fromRead,
      observationSource: outcome.status === "observed" ? "muse-serve:usage/read" : fromRead.observationSource,
    };
  }
  const fromSnapshots = probeFromKnownCapacitySnapshots("muse_code", nowMs);
  if (!fromSnapshots) return fromRead;
  return { ...fromSnapshots.result, observationSource: fromSnapshots.observationSource, fromStoredSnapshots: true };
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
  accountKey: string | null;
  inFlight: Promise<LiveProbeResult> | null;
  last: { at: number; result: LiveProbeResult } | null;
  /** Consecutive unknown verdicts applied past the stored reset (backoff streak; never admits). */
  unknownAfterExpiry: number;
}

const probeState = new Map<Runtime, RuntimeProbeState>();

function stateFor(runtime: Runtime): RuntimeProbeState {
  const accountKey = currentAccountKey(runtime);
  let s = probeState.get(runtime);
  if (!s || s.accountKey !== accountKey) {
    s = { accountKey, inFlight: null, last: null, unknownAfterExpiry: 0 };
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
 * One fresh capacity probe for the current account. Only callers for the
 * same runtime and account share an in-flight probe or its cached verdict.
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
    const result = liveProbeStubForTests
      ? await liveProbeStubForTests(runtime, { timeoutMs })
      : liveProbeSkippedForTests()
        ? unknownResult(currentAccountIdentity(runtime), "live probe skipped in tests", nowMs)
        : await runRealProbe(runtime, nowMs, timeoutMs);
    if (stateFor(runtime) !== s) {
      return unknownResult(currentAccountIdentity(runtime), "account changed during capacity probe", Date.now());
    }
    return result;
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
  row: {
    unavailableUntil: string;
    reason: string;
    accountId: string | null;
    observedAt: string;
    providerMessage: string | null;
    providerResetAt?: string | null;
    capObservationSource?: string | null;
  },
  extra: Pick<ResolvedAvailability, "probed" | "probe" | "probeDiagnostic" | "capObservationSource">
): ResolvedAvailability {
  const capObservationSource = egressCapObservationSource(
    extra.capObservationSource ?? row.capObservationSource ?? null
  );
  return {
    available: false,
    until: row.unavailableUntil,
    reason: row.reason,
    // Rows persist stable keys — the surface only ever sees the masked label.
    accountId: displayAccountIdentity(row.accountId),
    observedAt: row.observedAt,
    providerMessage: row.providerMessage,
    holdKind: holdKindForRow(row),
    providerResetAt: row.providerResetAt ?? null,
    ...extra,
    capObservationSource,
  };
}

/**
 * Forced re-check with no stored cap to honor (absent, or just invalidated
 * on an account switch): probe the current account fresh. A live capped
 * verdict records a fresh row for the current account; available — or
 * unknown with nothing to honor — reports without writing. Unknown alone
 * never opens a wait: a probe that can never answer (Cursor without the
 * dashboard opt-in) must not wedge a healthy agent on one click.
 */
async function resolveForcedFreshProbe(runtime: Runtime, nowMs: number): Promise<ResolvedAvailability> {
  const keyBefore = currentAccountKey(runtime);
  const versionBefore = runtimeCapVersion(runtime);
  let result = await probeRuntimeCapacity(runtime);

  // Fence: an observation that landed mid-probe wins over the fresh verdict.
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
  if (freshRow) {
    return honoredFromRow(freshRow, { probed: true, probe: result });
  }
  const keyAfter = currentAccountKey(runtime);
  const identity = currentAccountIdentity(runtime);
  if (keyBefore && keyAfter && keyAfter !== keyBefore) {
    // The login changed mid-probe: the verdict belongs to the old account,
    // so it is reported, not recorded.
    return {
      available: true,
      accountId: identity,
      observedAt: new Date(nowMs).toISOString(),
      providerMessage: "account changed during probe — verdict discarded",
      probed: true,
      probe: result,
    };
  }

  if (result.status === "capped") {
    const resetMs = result.resetAt ? Date.parse(result.resetAt) : Number.NaN;
    const hasFreshReset = Number.isFinite(resetMs) && resetMs > nowMs;
    const until = hasFreshReset
      ? result.resetAt!
      : new Date(nowMs + probeCappedFallbackMs()).toISOString();
    const reason = `${runtime} usage capped — ${result.providerMessage ?? "live probe reports no remaining capacity"}`;
    recordRuntimeAvailability({
      runtime,
      unavailableUntil: until,
      reason,
      providerResetAt: hasFreshReset ? result.resetAt : null,
      limitType: null,
      accountId: currentAccountKey(runtime),
      providerMessage: result.providerMessage,
      observedAt: result.observedAt,
      capObservationSource: result.observationSource ?? null,
    });
    const updated = readRuntimeCapRow(runtime) ?? {
      unavailableUntil: until,
      reason,
      accountId: currentAccountKey(runtime),
      observedAt: result.observedAt,
      providerMessage: result.providerMessage,
      capObservationSource: result.observationSource ?? null,
    };
    return honoredFromRow(updated, {
      probed: true,
      probe: result,
      capObservationSource: result.observationSource ?? null,
    });
  }

  return {
    available: true,
    accountId: result.accountId ?? identity,
    observedAt: result.observedAt,
    providerMessage: result.status === "unknown" ? result.providerMessage : null,
    probed: true,
    probe: result,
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
  const force = opts?.force === true;
  const s = stateFor(runtime);
  let row = readRuntimeCapRow(runtime);

  // Account switch wins: the stored cap belongs to whoever was logged in
  // when it was observed. Comparison is on stable keys (legacy-aware);
  // unknown on either side never invalidates — the probe decides below.
  if (row && compareStoredAccount(row.accountId, runtime) === "different") {
    const before = displayAccountIdentity(row.accountId);
    clearRuntimeAvailability(runtime);
    s.last = null;
    s.unknownAfterExpiry = 0;
    const identity = currentAccountIdentity(runtime);
    console.warn(
      `[live-probe] ${runtime} account changed (${before} -> ${identity}) — stored cap invalidated`
    );
    if (!force) {
      return {
        available: true,
        accountId: identity,
        observedAt: new Date(nowMs).toISOString(),
        providerMessage: `account changed from ${before} — previous cap invalidated`,
        probed: false,
        probe: null,
      };
    }
    // Forced: fall through and probe the current account fresh.
    row = null;
  }

  if (!row) {
    if (!force) {
      return {
        available: true,
        accountId: currentAccountIdentity(runtime),
        observedAt: new Date(nowMs).toISOString(),
        providerMessage: null,
        probed: false,
        probe: null,
      };
    }
    return resolveForcedFreshProbe(runtime, nowMs);
  }

  const untilMs = Date.parse(row.unavailableUntil);
  const expired = !Number.isFinite(untilMs) || untilMs <= nowMs;
  // Runner owns execution capacity: a cap it reported holds until its reset.
  // A local probe (possibly a different login than the Runner node's) must
  // not overrule it and send the next job back into Runner's queue.
  if (!expired && row.capObservationSource === RUNNER_CAP_OBSERVATION_SOURCE) {
    return honoredFromRow(row, { probed: false, probe: null });
  }
  const lastProbe = s.last;
  const throttleMs = liveProbeMinIntervalMs();
  const shouldProbe =
    opts?.force === true || expired || !lastProbe || nowMs - lastProbe.at >= throttleMs;
  if (!shouldProbe && lastProbe) {
    return honoredFromRow(row, { probed: false, probe: lastProbe.result });
  }

  const keyBefore = currentAccountKey(runtime);
  const versionBefore = runtimeCapVersion(runtime);
  let result = await probeRuntimeCapacity(runtime);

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
  const keyAfter = currentAccountKey(runtime);
  if (keyBefore && keyAfter && keyAfter !== keyBefore) {
    clearRuntimeAvailability(runtime);
    s.last = null;
    s.unknownAfterExpiry = 0;
    return {
      available: true,
      accountId: currentAccountIdentity(runtime),
      observedAt: new Date(nowMs).toISOString(),
      providerMessage: `account changed from ${displayAccountIdentity(keyBefore)} — previous cap invalidated`,
      probed: true,
      probe: result,
    };
  }

  if (result.fromStoredSnapshots && !fallbackSnapshotsApplyToRow(freshRow, result)) {
    result = unknownResult(result.accountId, "stored capacity predates the verified provider cap", nowMs);
  }

  if (result.status === "available") {
    clearRuntimeAvailability(runtime);
    s.unknownAfterExpiry = 0;
    return {
      available: true,
      accountId: result.accountId ?? currentAccountIdentity(runtime),
      observedAt: result.observedAt,
      providerMessage: null,
      probed: true,
      probe: result,
      capObservationSource: result.observationSource ?? null,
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
      accountId: currentAccountKey(runtime),
      providerMessage: result.providerMessage,
      observedAt: result.observedAt,
      capObservationSource: result.observationSource ?? null,
    });
    const updated = readRuntimeCapRow(runtime) ?? {
      unavailableUntil: until,
      reason,
      accountId: currentAccountKey(runtime),
      observedAt: new Date(nowMs).toISOString(),
      providerMessage: result.providerMessage,
    };
    return honoredFromRow(updated, {
      probed: true,
      probe: result,
      capObservationSource: result.observationSource ?? null,
    });
  }

  // Unknown live probe — fresh stored snapshots can still clear or refresh the hold.
  const probeDiagnostic = result.providerMessage;
  const fromSnapshots = probeFromKnownCapacitySnapshots(runtime, nowMs);
  if (fromSnapshots?.result.status === "available" && fallbackSnapshotsApplyToRow(row, fromSnapshots.result)) {
    clearRuntimeAvailability(runtime);
    s.unknownAfterExpiry = 0;
    return {
      available: true,
      accountId: fromSnapshots.result.accountId ?? currentAccountIdentity(runtime),
      observedAt: fromSnapshots.result.observedAt,
      providerMessage: null,
      probed: true,
      probe: result,
      capObservationSource: fromSnapshots.observationSource,
      probeDiagnostic,
    };
  }
  if (fromSnapshots?.result.status === "capped" && fallbackSnapshotsApplyToRow(row, fromSnapshots.result)) {
    s.unknownAfterExpiry = 0;
    const snap = fromSnapshots.result;
    const resetMs = snap.resetAt ? Date.parse(snap.resetAt) : Number.NaN;
    const until =
      Number.isFinite(resetMs) && resetMs > nowMs
        ? snap.resetAt!
        : new Date(nowMs + probeCappedFallbackMs()).toISOString();
    const reason = `${runtime} usage capped — ${snap.providerMessage ?? "stored capacity reports no remaining headroom"}`;
    recordRuntimeAvailability({
      runtime,
      unavailableUntil: until,
      reason,
      providerResetAt: Number.isFinite(resetMs) && resetMs > nowMs ? snap.resetAt : row.providerResetAt,
      limitType: row.limitType,
      accountId: currentAccountKey(runtime),
      providerMessage: snap.providerMessage,
      observedAt: snap.observedAt,
      capObservationSource: fromSnapshots.observationSource,
    });
    const updated = readRuntimeCapRow(runtime)!;
    return honoredFromRow(updated, {
      probed: true,
      probe: result,
      probeDiagnostic,
      capObservationSource: fromSnapshots.observationSource,
    });
  }

  // Still-valid verified cap: honor until provider reset or a verified clear.
  if (!expired && rowHasVerifiedProviderCap(row)) {
    return honoredFromRow(row, { probed: true, probe: result, probeDiagnostic });
  }

  // Provider reset elapsed — unknown must not re-label quota exhaustion (NOT-789).
  if (rowHasPreservedProviderEvidence(row) && row.providerResetAt) {
    const resetMs = Date.parse(row.providerResetAt);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) {
      clearRuntimeAvailability(runtime);
      s.unknownAfterExpiry = 0;
      return {
        available: true,
        accountId: currentAccountIdentity(runtime),
        observedAt: row.observedAt,
        providerMessage: probeDiagnostic,
        probed: true,
        probe: result,
        probeDiagnostic,
      };
    }
  }

  if (!expired) {
    return honoredFromRow(row, { probed: true, probe: result, probeDiagnostic });
  }

  // Expired wait + sustained unknown: bounded re-check without wiping verified evidence.
  s.unknownAfterExpiry += 1;
  const until = new Date(nowMs + unknownRecheckDelayMs(s.unknownAfterExpiry)).toISOString();
  const reason = `${runtime} capacity unknown — re-checking shortly`;
  const preserveProvenance = rowHasPreservedProviderEvidence(row);
  recordRuntimeAvailability({
    runtime,
    unavailableUntil: until,
    reason,
    providerResetAt: preserveProvenance ? row.providerResetAt : null,
    limitType: preserveProvenance ? row.limitType : null,
    accountId: row.accountId ?? currentAccountKey(runtime),
    providerMessage: preserveProvenance ? row.providerMessage : null,
    observedAt: preserveProvenance ? row.observedAt : undefined,
  });
  const updated = readRuntimeCapRow(runtime)!;
  return honoredFromRow(updated, { probed: true, probe: result, probeDiagnostic });
}
