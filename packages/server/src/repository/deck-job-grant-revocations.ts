// packages/server/src/repository/deck-job-grant-revocations.ts
//
// NOT-1337: durable terminal state for Deck-issued Runner job grants. One
// row per grant, keyed ONLY by Deck's nonsecret grant id — there is no
// bearer-token or bearer-hash column, by design: revocation retries are
// driven by the id (see `revokeDeckJobGrant`), so a hash alone could never
// retry one, and a retained bearer learns nothing from this store. A row
// exists in `pending` (cleanup started, Deck has not yet acknowledged) or
// `revoked` (acknowledged); either way the grant is terminal locally and
// must never be reused or re-adopted.
//
// Writes are deliberately narrow: insert-if-absent for the pending mark
// (repeated cleanup never duplicates or resurrects a revoked row), a
// pending-only transition to `revoked`, and a pending-only failure record
// that bumps `attempts` and reschedules `next_retry_at`. Callers pass
// ISO timestamps explicitly so virtual clocks stay deterministic in tests.
import { getDb } from "../db/index.js";

export type DeckJobGrantRevocationStatus = "pending" | "revoked";
export type DeckJobGrantRevocationFailureKind = "authority";

export interface DeckJobGrantRevocationRecord {
  grantId: string;
  status: DeckJobGrantRevocationStatus;
  attempts: number;
  lastFailureKind: DeckJobGrantRevocationFailureKind | null;
  nextRetryAt: string | null;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

interface DeckJobGrantRevocationDbRow {
  grant_id: string;
  status: string;
  attempts: number;
  last_failure_kind: string | null;
  next_retry_at: string | null;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

function rowFrom(raw: DeckJobGrantRevocationDbRow): DeckJobGrantRevocationRecord {
  return {
    grantId: raw.grant_id,
    status: raw.status as DeckJobGrantRevocationStatus,
    attempts: raw.attempts,
    lastFailureKind: (raw.last_failure_kind as DeckJobGrantRevocationFailureKind | null) ?? null,
    nextRetryAt: raw.next_retry_at ?? null,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    revokedAt: raw.revoked_at ?? null,
  };
}

export function getDeckJobGrantRevocation(grantId: string): DeckJobGrantRevocationRecord | null {
  const row = getDb()
    .prepare("SELECT * FROM deck_job_grant_revocations WHERE grant_id = ?")
    .get(grantId) as DeckJobGrantRevocationDbRow | undefined;
  return row ? rowFrom(row) : null;
}

/**
 * Records that revocation of `grantId` is pending — due immediately.
 * Idempotent: an existing row (pending or revoked) is returned unchanged,
 * so repeated cleanup never duplicates work, resets its backoff, or
 * resurrects an acknowledged revocation. Callers must persist this BEFORE
 * any cleanup call to the authority.
 */
export function recordPendingDeckJobGrantRevocation(grantId: string, nowIso: string): DeckJobGrantRevocationRecord {
  getDb()
    .prepare(
      `INSERT INTO deck_job_grant_revocations
         (grant_id, status, attempts, last_failure_kind, next_retry_at, created_at, updated_at, revoked_at)
       VALUES (?, 'pending', 0, NULL, ?, ?, ?, NULL)
       ON CONFLICT (grant_id) DO NOTHING`,
    )
    .run(grantId, nowIso, nowIso, nowIso);
  const record = getDeckJobGrantRevocation(grantId);
  // The INSERT-then-SELECT is one connection's work; a missing row here
  // would mean the store itself is broken, which callers wrap as a
  // storage failure rather than proceeding to cleanup untracked.
  if (!record) throw new Error("deck job grant revocation record was not persisted");
  return record;
}

/** True when the grant is terminal locally (pending or revoked). */
export function isDeckJobGrantLocallyTerminal(grantId: string): boolean {
  return getDeckJobGrantRevocation(grantId) !== null;
}

export function listPendingDeckJobGrantRevocations(): DeckJobGrantRevocationRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM deck_job_grant_revocations
       WHERE status = 'pending'
       ORDER BY next_retry_at ASC, created_at ASC, grant_id ASC`,
    )
    .all() as DeckJobGrantRevocationDbRow[];
  return rows.map(rowFrom);
}

/**
 * Marks a pending revocation acknowledged by the authority. Pending-only:
 * a row already `revoked` is untouched (acknowledgement is terminal), and
 * an absent row is never created here — acknowledging work that was never
 * persisted as pending would hide a lost cleanup.
 */
export function markDeckJobGrantRevocationRevoked(grantId: string, nowIso: string): DeckJobGrantRevocationRecord | null {
  getDb()
    .prepare(
      `UPDATE deck_job_grant_revocations
       SET status = 'revoked', next_retry_at = NULL, revoked_at = ?, updated_at = ?
       WHERE grant_id = ? AND status = 'pending'`,
    )
    .run(nowIso, nowIso, grantId);
  return getDeckJobGrantRevocation(grantId);
}

/**
 * Records one failed authority call against a pending revocation: bumps
 * `attempts` and reschedules the next retry. Stores only the failure
 * class, never error text (which could echo authority payloads).
 */
export function recordDeckJobGrantRevocationAuthorityFailure(
  grantId: string,
  input: { nowIso: string; nextRetryAtIso: string },
): DeckJobGrantRevocationRecord | null {
  getDb()
    .prepare(
      `UPDATE deck_job_grant_revocations
       SET attempts = attempts + 1, last_failure_kind = 'authority',
           next_retry_at = ?, updated_at = ?
       WHERE grant_id = ? AND status = 'pending'`,
    )
    .run(input.nextRetryAtIso, input.nowIso, grantId);
  return getDeckJobGrantRevocation(grantId);
}
