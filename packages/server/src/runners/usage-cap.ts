// packages/server/src/runners/usage-cap.ts
//
// NOT-111: detect hard usage-cap signals from CLI NDJSON logs and persist runtime_availability.
// NOT-117: Cursor/Codex text fallback must not scan assistant/tool file contents (false
// positives like "infra-attempt limit reached" in source); successful sessions never open a
// deferral from body text alone.

import fs from "node:fs";
import type { CapacityAccountKey, Runtime } from "@agent-dealer/shared";
import { currentAccountKey } from "../capacity/account-identity.js";
import { usageCapFallbackCooldownMs } from "../coordinator/usage-cap-config.js";
import { RUNNER_CAP_OBSERVATION_SOURCE, recordRuntimeAvailability } from "../repository/runtime-availability.js";
import { parseCodexJsonl } from "./codex-jsonl.js";
import { sessionRecords, tryParseJson } from "./session-report.js";
import { parseNdjson } from "./stream-json.js";

type StreamEvent = Record<string, unknown>;

export interface UsageCapDetection {
  unavailableUntil: string;
  reason: string;
  evidence: Record<string, unknown>;
  /** Provider-reported reset (NOT-440); null when `unavailableUntil` is the fallback cooldown. */
  providerResetAt: string | null;
  /** Structured provider limit type (NOT-440), e.g. Claude `rateLimitType`; null when unreported. */
  limitType: string | null;
  /** NOT-733 round 4: allowlisted cap category (+ reset); never raw provider text. */
  providerMessage: string | null;
}

/**
 * NOT-733 round 4: strict allowlist for the cap display surface.
 *
 * `providerMessage` and the Codex/Muse reason detail are derived ONLY from a
 * recognized cap category plus a separately parsed provider reset. Raw
 * provider response / stderr surrounding text is never surfaced: stderr
 * carrying an Authorization header before `quota exceeded` must not persist
 * any credential in `provider_message` or `reason`.
 */
const CAP_DISPLAY_CATEGORIES: Array<{ re: RegExp; label: string }> = [
  { re: /billing_error|billing error/i, label: "billing error" },
  { re: /subscription\s*limit/i, label: "subscription limit reached" },
  { re: /quota\s*exceeded/i, label: "quota exceeded" },
  { re: /rate[\s_-]*limit(?:ed)?/i, label: "rate limit exceeded" },
  { re: /usage[\s_-]*limit/i, label: "usage limit reached" },
  // Muse classifiers match bare `quota` / `429` (muse-code-jsonl.ts,
  // muse-serve-session.ts) — map them to the same canonical labels.
  { re: /\bquota\b/i, label: "quota exceeded" },
  { re: /\b429\b/, label: "rate limit exceeded" },
];

/** Canonical cap category for already-classified cap text; never raw input. */
export function capCategoryLabel(text: string): string {
  for (const { re, label } of CAP_DISPLAY_CATEGORIES) {
    if (re.test(text)) return label;
  }
  return "usage limit reached";
}

/** Allowlisted display message: category plus a separately parsed reset. */
export function capDisplayMessage(text: string, resetAt: string | null): string {
  const label = capCategoryLabel(text);
  return resetAt ? `${label} — resets ${resetAt}` : label;
}

/**
 * Structured limit types (Claude `rateLimitType`) are single fields, not
 * prose, but can still contain an opaque credential. Only known quota
 * identifiers pass through. Other values fall back to the plan label.
 */
const CAP_LIMIT_TYPES = new Set([
  "five_hour",
  "seven_day",
  "weekly",
  "seven_day_sonnet",
  "seven_day_opus",
  "overage",
]);

export function safeLimitType(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return CAP_LIMIT_TYPES.has(raw) ? raw : null;
}

/** Structured / result-error prose — no bare "limit reached" (NOT-117). */
const CAP_ERROR_RE =
  /\b(rate\s*limit(?:ed)?|usage\s*limit|quota\s*exceeded|billing_error|subscription\s*limit)\b/i;

/**
 * Text-only fallback (stderr / error result). Requires rate|usage|quota|subscription
 * near "limit", or an explicit billing/quota phrase — never bare "limit reached".
 */
const CAP_FALLBACK_RE =
  /\b((?:rate|usage|quota|subscription)\s+limits?(?:\s+\w+){0,4}\s+reached|(?:rate|usage)\s*limit(?:ed)?|quota\s+exceeded|billing_error|subscription\s+limit)\b/i;

function parseResetsAt(raw: unknown): Date | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const ms = raw > 1e12 ? raw : raw * 1000;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d : null;
}

/**
 * Provider reset timestamps embedded in already-classified cap-error text
 * (NOT-439). ISO-8601 only (`2026-10-12T18:59:01Z`, optional fractional
 * seconds or numeric offset), and only when introduced by reset phrasing
 * ("resets at", "reset_at:", "until", "retry after") so unrelated stamps in
 * the same stderr/log text are ignored. Never consulted to decide whether a
 * cap exists, only to place the boundary of one the cap classifier accepted.
 */
const RESET_TIMESTAMP_RE =
  /\b(?:resets?(?:_at)?|until|retry\s+after)\b[^\d\n]{0,20}(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/gi;

/**
 * Shared reset extractor for every hard-cap path (NOT-439): structured
 * numeric seconds/milliseconds first, then provider reset timestamps in
 * already-classified cap-error text. Returns the normalized ISO-8601 instant
 * of the first finite future reset, or null when no trustworthy future reset
 * is present (absent, past, or malformed). Never creates a cap by itself —
 * callers invoke it only after their existing cap classifier has matched.
 */
export function extractUsageCapReset(
  input: { resets?: unknown[]; text?: string },
  nowMs = Date.now()
): string | null {
  for (const raw of input.resets ?? []) {
    const d = parseResetsAt(raw);
    if (d && d.getTime() > nowMs) return d.toISOString();
  }
  if (typeof input.text === "string" && input.text) {
    for (const [, candidate] of input.text.matchAll(RESET_TIMESTAMP_RE)) {
      const ms = Date.parse(candidate!);
      if (Number.isFinite(ms) && ms > nowMs) return new Date(ms).toISOString();
    }
  }
  return null;
}

function fallbackUntil(nowMs = Date.now()): string {
  return new Date(nowMs + usageCapFallbackCooldownMs()).toISOString();
}

/** Provider reset when trustworthy, otherwise the configured fallback cooldown. */
function resolveUnavailableUntil(
  input: { resets?: unknown[]; text?: string },
  nowMs: number
): Pick<UsageCapDetection, "unavailableUntil" | "providerResetAt"> {
  const providerResetAt = extractUsageCapReset(input, nowMs);
  return { unavailableUntil: providerResetAt ?? fallbackUntil(nowMs), providerResetAt };
}

function capReason(runtime: Runtime, detail: string): string {
  return `${runtime} usage capped — ${detail}`;
}

// `status` is the verdict on the plan window. `overageStatus` only says whether pay-as-you-go
// overage is available: orgs with overage disabled report "rejected" on every event of a healthy
// session (status "allowed", isUsingOverage false), so it must not open a deferral by itself.
function isHardCapRateLimitInfo(info: Record<string, unknown>): boolean {
  return info.status === "rejected";
}

function signalFromRateLimitInfo(
  runtime: Runtime,
  info: Record<string, unknown>,
  evidence: Record<string, unknown>,
  nowMs: number
): UsageCapDetection | null {
  if (!isHardCapRateLimitInfo(info)) return null;
  const until = resolveUnavailableUntil(
    {
      resets: [info.resetsAt, info.overageResetsAt, info.overage_resets_at, info.resets_at],
    },
    nowMs
  );
  const limitType = safeLimitType(info.rateLimitType ?? info.rate_limit_type);
  const detail = `${limitType ?? "plan"} limit rejected`;
  const display = until.providerResetAt ? `${detail} — resets ${until.providerResetAt}` : detail;
  return {
    ...until,
    reason: capReason(runtime, display),
    evidence: { ...evidence, rate_limit_info: info },
    limitType,
    providerMessage: display,
  };
}

function signalFromApiRetry(e: StreamEvent, runtime: Runtime, nowMs: number): UsageCapDetection | null {
  if (e.type !== "system") return null;
  const subtype = String(e.subtype ?? "");
  if (subtype !== "api_retry" && subtype !== "error") return null;
  const err = String((e as { error?: unknown }).error ?? "");
  // Hard cap only — transient api_retry rate_limit is not an account cap (NOT-111).
  if (err !== "billing_error") return null;
  return {
    unavailableUntil: fallbackUntil(nowMs),
    reason: capReason(runtime, "billing error"),
    evidence: { event: e },
    providerResetAt: null,
    limitType: null,
    providerMessage: "billing error",
  };
}

function signalFromResultError(e: StreamEvent, runtime: Runtime, nowMs: number): UsageCapDetection | null {
  if (e.type !== "result" || !e.is_error) return null;
  const text = typeof e.result === "string" ? e.result : "";
  if (!CAP_ERROR_RE.test(text)) return null;
  const until = resolveUnavailableUntil({ text }, nowMs);
  return {
    ...until,
    limitType: null,
    reason: capReason(runtime, "session ended with cap error"),
    evidence: { result: text.slice(0, 500) },
    providerMessage: capDisplayMessage(text, until.providerResetAt),
  };
}

/** Parse Claude/Cursor-shaped NDJSON events for a hard cap (rate_limit_event preferred over result error). */
export function extractUsageCapFromEvents(
  events: StreamEvent[],
  runtime: Runtime,
  nowMs = Date.now()
): UsageCapDetection | null {
  let fromRateLimit: UsageCapDetection | null = null;
  let fromResult: UsageCapDetection | null = null;
  for (const e of events) {
    if (e.type === "rate_limit_event") {
      const info = e.rate_limit_info;
      if (info && typeof info === "object") {
        const sig = signalFromRateLimitInfo(runtime, info as Record<string, unknown>, { event: e }, nowMs);
        if (sig) fromRateLimit = sig;
      }
    }
    const api = signalFromApiRetry(e, runtime, nowMs);
    if (api) fromRateLimit = api;
    const res = signalFromResultError(e, runtime, nowMs);
    if (res) fromResult = res;
  }
  return fromRateLimit ?? fromResult;
}

function codexCapFromEvents(events: StreamEvent[], runtime: Runtime, nowMs: number): UsageCapDetection | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "turn.failed") {
      const err = e.error;
      let msg = "";
      if (typeof err === "string") msg = err;
      else if (err && typeof err === "object") {
        msg = String((err as { message?: unknown }).message ?? "");
      }
      if (CAP_ERROR_RE.test(msg)) {
        const until = resolveUnavailableUntil({ text: msg }, nowMs);
        const display = capDisplayMessage(msg, until.providerResetAt);
        return {
          ...until,
          limitType: null,
          reason: capReason(runtime, display),
          evidence: { turn_failed: err },
          providerMessage: display,
        };
      }
    }
    if (e.type === "error" && typeof e.message === "string" && CAP_ERROR_RE.test(e.message)) {
      const until = resolveUnavailableUntil({ text: e.message }, nowMs);
      const display = capDisplayMessage(e.message, until.providerResetAt);
      return {
        ...until,
        limitType: null,
        reason: capReason(runtime, display),
        evidence: { error: e.message },
        providerMessage: display,
      };
    }
  }
  return null;
}

function parseEventsForRuntime(raw: string, runtime: Runtime): StreamEvent[] {
  // Runner keeps native rate-limit records in log.text and normalizes
  // provider failures as errors. Never scan tool or assistant prose for caps.
  if (raw.includes('"kind"')) {
    const events: StreamEvent[] = [];
    for (const record of sessionRecords(raw)) {
      // NOT-1416: real Runner transcripts interleave records that carry no
      // runtime (the node's `{"kind":"workspace",…}` preparation record
      // leads every code-job transcript). Skipping them — not breaking —
      // keeps the later log/error/result records readable; a transcript
      // with no collectable events still falls through to NDJSON parsing.
      if (typeof record.kind !== "string" || typeof record.runtime !== "string") continue;
      if (typeof record.text !== "string") continue;
      if (record.kind === "log") {
        const parsed = tryParseJson(record.text);
        if (parsed.ok && (parsed.value as StreamEvent | null)?.type === "rate_limit_event") {
          events.push(parsed.value as StreamEvent);
        }
      } else if (record.kind === "error") {
        if (runtime === "codex_local") events.push({ type: "error", message: record.text });
        else if (/^billing error\b/i.test(record.text)) events.push({ type: "system", subtype: "error", error: "billing_error" });
        else events.push({ type: "result", is_error: true, result: record.text });
      } else if (record.kind === "result" && record.is_error === true) {
        // NOT-1416: the node normalizes a CLI error result into a
        // `kind:"result"` session record; surface it like an error record
        // so a cap carried only there still classifies.
        events.push({ type: "result", is_error: true, result: record.text });
      }
    }
    if (events.length) return events;
  }
  if (runtime === "codex_local") return parseCodexJsonl(raw);
  return parseNdjson(raw);
}

/**
 * True when the stream ended successfully — used to skip Codex/Cursor text fallback
 * (NOT-117). Cursor/Claude use a non-error `result`; Codex native JSONL uses
 * `turn.completed` (never emits `type: "result"` until normalizeCodexEvents).
 */
function sessionEndedSuccessfully(events: StreamEvent[], runtime: Runtime): boolean {
  if (runtime === "codex_local") {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!;
      if (e.type === "turn.failed") return false;
      if (e.type === "error") return false;
      if (e.type === "turn.completed") return true;
    }
    return false;
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "result") return !e.is_error;
  }
  return false;
}

/**
 * Text fallback haystack: stderr trailer + error-result strings only — never assistant /
 * tool / file-read bodies (NOT-117 false-positive source).
 */
function textFallbackHaystack(raw: string, events: StreamEvent[]): string {
  const stderr = raw.includes("\n--- stderr ---\n") ? raw.split("\n--- stderr ---\n")[1] ?? "" : "";
  const resultBits: string[] = [];
  for (const e of events) {
    if (e.type === "result" && e.is_error && typeof e.result === "string") {
      resultBits.push(e.result);
    }
  }
  return `${resultBits.join("\n")}\n${stderr}`;
}

/** Detect from an in-memory NDJSON string (unit tests). */
export function detectUsageCapFromNdjson(raw: string, runtime: Runtime, nowMs = Date.now()): UsageCapDetection | null {
  const events = parseEventsForRuntime(raw, runtime);
  if (runtime === "codex_local") return codexCapFromEvents(events, runtime, nowMs);
  return extractUsageCapFromEvents(events, runtime, nowMs);
}

/**
 * Full-log detection including Cursor/Codex text fallback (unit tests that need the
 * NOT-117 path without writing a temp file).
 */
export function detectUsageCapFromRawLog(raw: string, runtime: Runtime, nowMs = Date.now()): UsageCapDetection | null {
  const events = parseEventsForRuntime(raw, runtime);
  const fromEvents =
    runtime === "codex_local"
      ? codexCapFromEvents(events, runtime, nowMs)
      : extractUsageCapFromEvents(events, runtime, nowMs);
  if (fromEvents) return fromEvents;

  if (runtime === "codex_local" || runtime === "cursor_local") {
    // Successful sessions must not open a usage-cap deferral from log body text (NOT-117).
    if (sessionEndedSuccessfully(events, runtime)) return null;
    const haystack = textFallbackHaystack(raw, events);
    if (CAP_FALLBACK_RE.test(haystack)) {
      const until = resolveUnavailableUntil({ text: haystack }, nowMs);
      return {
        ...until,
        limitType: null,
        reason: capReason(runtime, "stderr/log matched usage-cap pattern"),
        evidence: { matched: haystack.slice(0, 300) },
        providerMessage: capDisplayMessage(haystack, until.providerResetAt),
      };
    }
  }
  return null;
}

export function detectUsageCapFromLog(
  logPath: string,
  runtime: Runtime,
  nowMs = Date.now()
): UsageCapDetection | null {
  if (!fs.existsSync(logPath)) return null;
  return detectUsageCapFromRawLog(fs.readFileSync(logPath, "utf8"), runtime, nowMs);
}

export interface RecordUsageCapOptions {
  /**
   * NOT-733 round 7: the stable account key captured when the worker session
   * started (`currentAccountKey` adjacent to `deps.spawn`). The cap belongs
   * to that login: when both it and the current login are known and differ,
   * the operator switched accounts mid-session, so the old-account
   * observation is dropped (null, nothing persisted) instead of being
   * re-keyed onto the new login — and the new login is never deferred until
   * the old account's reset. Unknown on either side keeps the previous
   * behavior (the live probe is the backstop for identity-less runtimes).
   */
  observedAccountKey?: string | null;
  /**
   * NOT-1256: the capacity account the session draws from (`capacityAccountKey(runtime, model)`).
   * Defaults to `runtime`. For Ember Dev (`claude_code_meta`) the cap row is stored under that
   * key — never `claude_code` — and carries no Anthropic login identity, so a Meta limit never
   * parks Claude Dev and an Anthropic limit never parks Ember Dev.
   */
  capacityKey?: CapacityAccountKey;
}

/**
 * NOT-733 round 7: true when the login changed between session start and
 * result handling with both sides known. Mirrors the live probe's own
 * keyBefore/keyAfter fence (capacity/live-probe.ts).
 */
function observationAccountStale(runtime: Runtime, observedAccountKey?: string | null): boolean {
  if (observedAccountKey == null) return false;
  const current = currentAccountKey(runtime);
  if (current == null) return false;
  return current !== observedAccountKey;
}

/**
 * Runner queued a job because its client is usage-capped on every node
 * (`runner.usageCapped` on the spawn result). Record it under the session's
 * capacity account so admission, recheck-capacity and the NOT-1257 reroute
 * all see the same cap until Runner's reset — Runner stays the one source;
 * this row only mirrors what it reported.
 */
export function recordRunnerReportedUsageCap(
  cap: { until: string; reason: string },
  capacityKey: CapacityAccountKey,
  context: { jobId: string }
): UsageCapDetection {
  const reason = `Runner reports ${cap.reason}`;
  const providerMessage = `usage limited (capped) until ${cap.until}`;
  const evidence = {
    capObservationSource: RUNNER_CAP_OBSERVATION_SOURCE,
    runnerJobId: context.jobId,
    runnerReason: cap.reason,
  };
  recordRuntimeAvailability({
    runtime: capacityKey,
    unavailableUntil: cap.until,
    reason,
    evidence,
    providerResetAt: cap.until,
    limitType: null,
    accountId: null,
    providerMessage,
  });
  return {
    unavailableUntil: cap.until,
    reason,
    evidence,
    providerResetAt: cap.until,
    limitType: null,
    providerMessage,
  };
}

/** Persist a cap row when detected; returns the detection or null. */
export function recordUsageCapFromLog(
  logPath: string,
  runtime: Runtime,
  nowMs = Date.now(),
  opts?: RecordUsageCapOptions
): UsageCapDetection | null {
  const cap = detectUsageCapFromLog(logPath, runtime, nowMs);
  if (!cap) return null;
  const capacityKey = opts?.capacityKey ?? runtime;
  if (capacityKey !== runtime) {
    // NOT-1256: a separate provider account (Ember Dev on Meta) — no Anthropic login identity
    // applies, so neither the account-switch fence nor currentAccountKey(runtime) is used.
    recordRuntimeAvailability({
      runtime: capacityKey,
      unavailableUntil: cap.unavailableUntil,
      reason: cap.reason,
      evidence: cap.evidence,
      providerResetAt: cap.providerResetAt,
      limitType: cap.limitType,
      accountId: null,
      providerMessage: cap.providerMessage,
    });
    return cap;
  }
  if (observationAccountStale(runtime, opts?.observedAccountKey)) {
    console.warn(
      `[usage-cap] ${runtime} account changed mid-session — old-account cap observation discarded`
    );
    return null;
  }
  recordRuntimeAvailability({
    runtime,
    unavailableUntil: cap.unavailableUntil,
    reason: cap.reason,
    evidence: cap.evidence,
    providerResetAt: cap.providerResetAt,
    limitType: cap.limitType,
    // NOT-733: bind the observation to whoever is logged in now, so an
    // account switch invalidates it instead of inheriting the wait.
    // Round 7: prefer the explicit session-start snapshot when the caller
    // carried one (it equals the current login unless a switch happened,
    // which returns above).
    accountId: opts?.observedAccountKey ?? currentAccountKey(runtime),
    providerMessage: cap.providerMessage,
  });
  return cap;
}

/** Convenience for callers that already parsed events (e.g. stream-json tests). */
export function recordUsageCapFromEvents(
  events: StreamEvent[],
  runtime: Runtime,
  nowMs = Date.now(),
  opts?: RecordUsageCapOptions
): UsageCapDetection | null {
  const cap =
    runtime === "codex_local"
      ? codexCapFromEvents(events, runtime, nowMs)
      : extractUsageCapFromEvents(events, runtime, nowMs);
  if (!cap) return null;
  if (observationAccountStale(runtime, opts?.observedAccountKey)) {
    console.warn(
      `[usage-cap] ${runtime} account changed mid-session — old-account cap observation discarded`
    );
    return null;
  }
  recordRuntimeAvailability({
    runtime,
    unavailableUntil: cap.unavailableUntil,
    reason: cap.reason,
    evidence: cap.evidence,
    providerResetAt: cap.providerResetAt,
    limitType: cap.limitType,
    accountId: opts?.observedAccountKey ?? currentAccountKey(runtime),
    providerMessage: cap.providerMessage,
  });
  return cap;
}

/**
 * NOT-181: Muse's usage-cap signal is the parsed failure kind (runners/muse-code-jsonl.ts), not a
 * Claude-shaped log event. NOT-439: the 2026-10-12 incident proved Muse does report a reset
 * timestamp in the failure message (`... resets at 2026-10-12T18:59:01Z`), so the deferral
 * preserves it and uses the fallback cooldown only when no trustworthy future reset is present.
 */
export function recordMuseUsageCap(
  failure: { kind: string; message: string } | null,
  nowMs = Date.now(),
  opts?: RecordUsageCapOptions
): UsageCapDetection | null {
  if (failure?.kind !== "usage_cap") return null;
  if (observationAccountStale("muse_code", opts?.observedAccountKey)) {
    console.warn(
      "[usage-cap] muse_code account changed mid-session — old-account cap observation discarded"
    );
    return null;
  }
  const until = resolveUnavailableUntil({ text: failure.message }, nowMs);
  const display = capDisplayMessage(failure.message, until.providerResetAt);
  const cap: UsageCapDetection = {
    ...until,
    limitType: null,
    reason: capReason("muse_code", display),
    evidence: { muse_failure: failure },
    providerMessage: display,
  };
  recordRuntimeAvailability({
    runtime: "muse_code",
    unavailableUntil: cap.unavailableUntil,
    reason: cap.reason,
    evidence: cap.evidence,
    providerResetAt: cap.providerResetAt,
    limitType: cap.limitType,
    accountId: opts?.observedAccountKey ?? currentAccountKey("muse_code"),
    providerMessage: cap.providerMessage,
  });
  return cap;
}
