// packages/server/src/capacity/capacity-account.ts
//
// NOT-1256: availability per capacity *account*, not per runtime. Every runtime is its own
// account except Claude Code on Meta's API (Ember Dev, model `muse-ember-1.1`), whose caps live
// under `EMBER_DEV_CAPACITY_KEY` ("claude_code_meta") in `runtime_availability`. Claude Dev
// (`claude_code` on the Anthropic subscription) and Ember Dev therefore never block each
// other's admission, lease, recovery or health.
//
// Callers that know a profile/session model use `resolveCapacityAvailability(runtime, model)`
// instead of `resolveRuntimeAvailability(runtime)`; non-Meta sessions delegate unchanged.
import type { Runtime } from "@agent-dealer/shared";
import { EMBER_DEV_CAPACITY_KEY, isMetaClaudeCodeSession } from "@agent-dealer/shared";
import { activeRuntimeCap } from "../repository/runtime-availability.js";
import { compareStoredAccount, currentAccountIdentity } from "./account-identity.js";
import {
  availabilityBlocksRouting,
  isCapacityRecheckReason,
  resolveRuntimeAvailability,
  type ResolvedAvailability,
  type ResolveOptions,
} from "./live-probe.js";

/**
 * Ember Dev availability: the stored Meta cap row (recorded from the session's own rate-limit
 * events) is honored until it expires. There is no live Meta capacity probe and no login
 * identity, so nothing here spawns a process or touches the Anthropic account state.
 */
export function resolveEmberAvailability(nowMs = Date.now()): ResolvedAvailability {
  const observedAt = new Date(nowMs).toISOString();
  const cap = activeRuntimeCap(EMBER_DEV_CAPACITY_KEY, nowMs);
  if (!cap) {
    return {
      available: true,
      accountId: null,
      observedAt,
      providerMessage: null,
      probed: false,
      probe: null,
    };
  }
  return {
    available: false,
    until: cap.unavailableUntil,
    reason: cap.reason,
    accountId: null,
    observedAt: cap.observedAt,
    providerMessage: cap.providerMessage,
    probed: false,
    probe: null,
    holdKind: "verified_cap",
    providerResetAt: cap.providerResetAt,
  };
}

/**
 * Effective availability for a profile/session: its runtime, or the Ember (Meta) account.
 *
 * Deliberately NOT `async`: non-Meta callers get the very promise `resolveRuntimeAvailability`
 * returns, with no extra microtask hops. The worker loop binds the session right after this
 * await and callers of `runCoordinatorTick` rely on that bind landing within the same
 * microtask budget as before (abort.integration.test.ts).
 */
export function resolveCapacityAvailability(
  runtime: Runtime,
  model: string | null | undefined,
  opts?: ResolveOptions
): Promise<ResolvedAvailability> {
  if (isMetaClaudeCodeSession(runtime, model)) return Promise.resolve(resolveEmberAvailability(opts?.nowMs));
  return resolveRuntimeAvailability(runtime, opts);
}

/**
 * NOT-1305: stored-only availability for admission — never starts a local probe.
 *
 * Admission consumes the centralized per-account observations (NOT-1304) as
 * stored: an unexpired verified cap row blocks, an account switch away from
 * the row's account frees it, and anything else (no row, expired row, an
 * unknown re-check hold) does not block routing. Lease-time gates in the
 * worker loop / NOT-1257 reroute keep their live re-check; admission simply
 * never spawns a CLI to find out.
 */
export function storedCapacityAvailability(
  runtime: Runtime,
  model: string | null | undefined,
  nowMs = Date.now()
): ResolvedAvailability {
  if (isMetaClaudeCodeSession(runtime, model)) return resolveEmberAvailability(nowMs);
  const observedAt = new Date(nowMs).toISOString();
  const cap = activeRuntimeCap(runtime, nowMs);
  if (!cap) {
    return {
      available: true,
      accountId: currentAccountIdentity(runtime),
      observedAt,
      providerMessage: null,
      probed: false,
      probe: null,
    };
  }
  if (compareStoredAccount(cap.accountId, runtime) === "different") {
    return {
      available: true,
      accountId: currentAccountIdentity(runtime),
      observedAt,
      providerMessage: null,
      probed: false,
      probe: null,
    };
  }
  return {
    available: false,
    until: cap.unavailableUntil,
    reason: cap.reason,
    accountId: cap.accountId,
    observedAt: cap.observedAt,
    providerMessage: cap.providerMessage,
    probed: false,
    probe: null,
    holdKind: isCapacityRecheckReason(cap.reason) ? "capacity_recheck" : "verified_cap",
    providerResetAt: cap.providerResetAt,
  };
}

/** True when the stored account cap blocks routing (verified cap only, never a probe). */
export function storedCapacityBlocksRouting(
  runtime: Runtime,
  model: string | null | undefined,
  nowMs = Date.now()
): boolean {
  return availabilityBlocksRouting(storedCapacityAvailability(runtime, model, nowMs));
}
