// packages/server/src/coordinator/deck-outage-config.ts
//
// Shared backoff for base fetch, agent health and CI waits. Keep the original env names.

const num = (name: string, dflt: number): number => {
  const parsed = Number(process.env[name] ?? dflt);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : dflt;
};

/**
 * Backoff for the Nth deferral, where `priorDeferrals` is how many this item has already
 * taken (0 for the first). Doubles from the base and flattens at the cap so a multi-hour
 * outage still re-probes on a predictable cadence.
 */
export function deckOutageBackoffMs(priorDeferrals: number): number {
  const base = num("DECK_OUTAGE_BACKOFF_BASE_MS", 15_000);
  const max = num("DECK_OUTAGE_BACKOFF_MAX_MS", 10 * 60_000);
  const exponent = Math.min(Math.max(0, priorDeferrals), 20);
  return Math.min(max, base * 2 ** exponent);
}

/** When to include elapsed time in the base-fetch wait message. */
export function deckOutageProlongedAfterMs(): number {
  return num("DECK_OUTAGE_PROLONGED_AFTER_MS", 15 * 60_000);
}
