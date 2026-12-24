// packages/server/src/repository/runtime-availability.ts
//
// NOT-111: durable per-runtime (account-level) usage-cap state. Runners write when they
// observe a hard cap; coordinator and queue admission read via runtimeAvailability().
// NOT-440: the capacity read model reads the same row via activeRuntimeCap().
// NOT-733: observations carry a sanitized account identity + provider message so a
// live re-check can tell an account switch from a still-capped account.

import type { CapacityAccountKey, RuntimeAvailability } from "@agent-dealer/shared";

// NOT-1256: rows are keyed by capacity account, not strictly by Runtime. Every Runtime is its
// own key, plus `claude_code_meta` (EMBER_DEV_CAPACITY_KEY) for Claude Code on Meta's API
// (Ember Dev) — a different provider account from the Anthropic subscription behind
// `claude_code` (Claude Dev), so a cap on one never blocks the other. The column stays named
// `runtime` for compatibility.
import { getDb } from "../db/index.js";

interface RuntimeAvailabilityRow {
  runtime: string;
  unavailable_until: string;
  reason: string;
  evidence_json: string | null;
  observed_at: string;
  provider_reset_at: string | null;
  limit_type: string | null;
  account_id: string | null;
  provider_message: string | null;
}

export interface RecordRuntimeAvailabilityInput {
  runtime: CapacityAccountKey;
  unavailableUntil: string;
  reason: string;
  evidence?: unknown;
  /** Provider-reported reset; null/absent when `unavailableUntil` is the fallback cooldown. */
  providerResetAt?: string | null;
  /** Structured provider limit type (e.g. Claude `rateLimitType`); never parsed from prose. */
  limitType?: string | null;
  /** NOT-733: stable account key the observation belongs to (never credentials; masked at display). */
  accountId?: string | null;
  /** NOT-733 round 4: allowlisted cap category (+ reset); never raw provider text. */
  providerMessage?: string | null;
  /** When set, keeps the original observation time instead of bumping to now (recheck renewals). */
  observedAt?: string;
  /** NOT-789: provenance for provider-backed capacity (stored in evidence_json). */
  capObservationSource?: string | null;
}

export interface ActiveRuntimeCap {
  unavailableUntil: string;
  reason: string;
  providerResetAt: string | null;
  limitType: string | null;
  /** NOT-733: stable cap-account key (null = unknown; masked at display). */
  accountId: string | null;
  /** NOT-733 round 4: allowlisted cap category (+ reset); never raw provider text. */
  providerMessage: string | null;
  /** NOT-733: when the observation was recorded (fences in-flight probes). */
  observedAt: string;
  /** NOT-789: normalized capacity source when the hold came from stored snapshots. */
  capObservationSource?: string | null;
}

/**
 * Provenance for a cap Runner reported (a queued job's client is usage-capped
 * on every node). Runner owns execution capacity, so a local live probe never
 * clears such a row before Runner's reset.
 */
export const RUNNER_CAP_OBSERVATION_SOURCE = "runner";

function capObservationSourceFromEvidence(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { capObservationSource?: unknown };
    return typeof parsed.capObservationSource === "string" ? parsed.capObservationSource : null;
  } catch {
    return null;
  }
}

function mergeCapEvidence(
  existing: string | null,
  capObservationSource: string | null | undefined
): string | null {
  if (capObservationSource === undefined) return existing;
  const prior =
    existing && (() => {
      try {
        return JSON.parse(existing) as Record<string, unknown>;
      } catch {
        return {};
      }
    })();
  const next = { ...prior, capObservationSource: capObservationSource ?? null };
  return JSON.stringify(next);
}

function rowToCap(row: RuntimeAvailabilityRow): ActiveRuntimeCap {
  return {
    unavailableUntil: row.unavailable_until,
    reason: row.reason,
    providerResetAt: row.provider_reset_at,
    limitType: row.limit_type,
    accountId: row.account_id,
    providerMessage: row.provider_message,
    observedAt: row.observed_at,
    capObservationSource: capObservationSourceFromEvidence(row.evidence_json),
  };
}

/**
 * NOT-733: in-memory observation version per runtime. Bumped on every record
 * and clear so an in-flight live probe can fence against a newer observation
 * that landed mid-probe (same-millisecond `observed_at` ties can't fence).
 */
const runtimeCapVersions = new Map<CapacityAccountKey, number>();

/** NOT-733: current observation version for fencing (tests may reset via clear). */
export function runtimeCapVersion(runtime: CapacityAccountKey): number {
  return runtimeCapVersions.get(runtime) ?? 0;
}

function bumpRuntimeCapVersion(runtime: CapacityAccountKey): void {
  runtimeCapVersions.set(runtime, runtimeCapVersion(runtime) + 1);
}

/** Upsert the latest cap observation for a runtime (one row per runtime). */
export function recordRuntimeAvailability(input: RecordRuntimeAvailabilityInput): void {
  const observedAt = input.observedAt ?? new Date().toISOString();
  const prior = getDb()
    .prepare("SELECT evidence_json FROM runtime_availability WHERE runtime = ?")
    .get(input.runtime) as { evidence_json: string | null } | undefined;
  const evidenceJson =
    input.evidence !== undefined
      ? JSON.stringify(input.evidence)
      : input.capObservationSource !== undefined
        ? mergeCapEvidence(prior?.evidence_json ?? null, input.capObservationSource)
        : prior?.evidence_json ?? null;
  bumpRuntimeCapVersion(input.runtime);
  getDb()
    .prepare(
      `
      INSERT INTO runtime_availability
        (runtime, unavailable_until, reason, evidence_json, observed_at, provider_reset_at, limit_type, account_id, provider_message)
      VALUES (@runtime, @unavailable_until, @reason, @evidence_json, @observed_at, @provider_reset_at, @limit_type, @account_id, @provider_message)
      ON CONFLICT(runtime) DO UPDATE SET
        unavailable_until = excluded.unavailable_until,
        reason = excluded.reason,
        evidence_json = excluded.evidence_json,
        observed_at = excluded.observed_at,
        provider_reset_at = excluded.provider_reset_at,
        limit_type = excluded.limit_type,
        account_id = excluded.account_id,
        provider_message = excluded.provider_message
    `
    )
    .run({
      runtime: input.runtime,
      unavailable_until: input.unavailableUntil,
      reason: input.reason,
      evidence_json: evidenceJson,
      observed_at: observedAt,
      provider_reset_at: input.providerResetAt ?? null,
      limit_type: input.limitType ?? null,
      account_id: input.accountId ?? null,
      provider_message: input.providerMessage ?? null,
    });
}

/**
 * NOT-733 round 3: the active cap row for a runtime, or null once it has
 * expired. Expired rows are HIDDEN here, never deleted: a plain capacity
 * read (the UI polls GET /api/runtime-capacity every 5s) must not remove
 * the observation out from under the live resolver, or elapsed time alone
 * would imply capacity on the next admission/resume. Only a verified live
 * verdict (or an account switch) clears via clearRuntimeAvailability().
 */
export function activeRuntimeCap(runtime: CapacityAccountKey, nowMs = Date.now()): ActiveRuntimeCap | null {
  const row = getDb()
    .prepare("SELECT * FROM runtime_availability WHERE runtime = ?")
    .get(runtime) as RuntimeAvailabilityRow | undefined;
  if (!row) return null;
  const untilMs = Date.parse(row.unavailable_until);
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
    return null;
  }
  return rowToCap(row);
}

/**
 * NOT-733: raw cap row including expired rows. The live re-check needs to
 * distinguish "no row" from "expired row" (expired re-probes; absent admits),
 * which the expiry-hiding read above cannot express.
 */
export function readRuntimeCapRow(runtime: CapacityAccountKey): ActiveRuntimeCap | null {
  const row = getDb()
    .prepare("SELECT * FROM runtime_availability WHERE runtime = ?")
    .get(runtime) as RuntimeAvailabilityRow | undefined;
  if (!row) return null;
  return rowToCap(row);
}

/** NOT-733: drop one runtime's cap row (live probe proved capacity / account changed). */
export function clearRuntimeAvailability(runtime: CapacityAccountKey): void {
  getDb().prepare("DELETE FROM runtime_availability WHERE runtime = ?").run(runtime);
  bumpRuntimeCapVersion(runtime);
}

/**
 * Single read function for coordinator deferral and NOT-103 queue admission.
 * Returns `{ available: true }` when no active cap is recorded.
 */
export function runtimeAvailability(runtime: CapacityAccountKey, nowMs = Date.now()): RuntimeAvailability {
  const cap = activeRuntimeCap(runtime, nowMs);
  if (!cap) return { available: true };
  return { available: false, until: cap.unavailableUntil, reason: cap.reason };
}

/** Test helper — wipe all cap rows. */
export function clearAllRuntimeAvailability(): void {
  getDb().exec("DELETE FROM runtime_availability");
  runtimeCapVersions.clear();
}
