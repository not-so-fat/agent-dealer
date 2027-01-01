// packages/server/src/ticket-sources/types.ts
//
// NOT-1950: the one ticket-source contract workflow code talks to. Callers
// ask the issue's source for a linking decision instead of naming a tracker
// ("linear" / "external"). Only members with a caller in this ticket live
// here; later tickets in the series add theirs (readState/markDone,
// read) when a caller exists — an unused member cannot be checked.
// NOT-1952 adds `blockers`, read by dependency admission.

/** The tracker-linked ticket a {@link TicketSource.link} decision is made for. */
export interface TicketLinkTicket {
  /** The Dealer issue id — the source of the conventional `issue-<id>` branch. */
  issueId: string;
  externalId: string | null;
  /** The tracker-side identifier as the operator sees it (`KEY-12`). */
  label: string | null;
  title?: string | null;
  /**
   * The tracker's own branch name for this ticket, when the caller already
   * knows it — `link()` never fetches it. `null` means "known to have none";
   * omitted (`undefined`) means "not known yet" (e.g. Linear at issue
   * creation, where the one branch-name read still happens after creation
   * and must not be pre-empted by a seeded conventional branch).
   */
  branchName?: string | null;
}

/** How many earlier Dealer passes already exist for this ticket. */
export interface TicketLinkPass {
  prior: number;
}

export interface TicketLink {
  branchName: string | null;
  closingLine: string | null;
}

/**
 * One declared blocker of a ticket, as its source reports it. `source` is
 * the {@link TicketSource.kind} of the source that reported it, so a
 * consumer holding only the blocker can resolve Dealer passes against the
 * blocker's own source. It is optional only because blockers constructed
 * outside a source (test fixtures) may omit it; a source's `blockers`
 * stamps it, and the dependency snapshot stamps any gap from the fetching
 * source. `id` joins to `issues.external_id` within that source (empty
 * when the blocker cannot be read); `stateType` is the tracker workflow
 * state type (`completed`/`canceled` satisfy an unlinked blocker).
 */
export interface Blocker {
  source?: string;
  id: string;
  identifier: string;
  stateName: string;
  stateType: string;
}

export interface TicketSource {
  /** The value stored in `issue.source`. */
  kind: string;
  /** Operator-facing tracker name ("Linear"); later tickets build messages from it. */
  displayName: string;
  /**
   * Pure linking decision — no network, same answer on every machine that
   * reads the same row. The branch a tracker-linked issue is published on
   * and the closing line its PR body must end with (or `null` for none).
   */
  link(ticket: TicketLinkTicket, pass: TicketLinkPass): TicketLink;
  /**
   * NOT-1952: the declared blockers of each requested ticket id, in one
   * batched call. A missing key means "unknown", never "none" — the caller
   * parks fail-closed. Absent on a source means an issue from that source
   * carries no declared dependencies (never dependency-tracked), exactly
   * like a manual issue. Implementations throw {@link TicketSourceError}
   * for tracker failures so the caller can word the park reason from
   * `displayName` plus the error's fields.
   */
  blockers?(ids: string[]): Promise<Map<string, Blocker[]>>;
}

export type TicketSourceErrorCode =
  | "not_configured"
  | "unauthorized"
  | "not_found"
  | "rate_limited"
  | "unavailable";

/**
 * A tracker-call failure, normalized so operator wording can be built from
 * `kind`/`displayName` plus these fields instead of each tracker's error
 * types. The three optional fields carry what today's Linear wording uses
 * (`coordinator/dependencies.ts` — HTTP status, retry delay, remaining
 * request budget), so a code alone is not enough. Linear's `blockers`
 * throws this from NOT-1952 on; other sources' tracker calls follow.
 */
export class TicketSourceError extends Error {
  readonly kind: string;
  readonly code: TicketSourceErrorCode;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly requestsRemaining?: number;

  constructor(init: {
    kind: string;
    code: TicketSourceErrorCode;
    message?: string;
    status?: number;
    retryAfterMs?: number;
    requestsRemaining?: number;
  }) {
    super(init.message ?? `ticket source "${init.kind}" failed: ${init.code}`);
    this.name = "TicketSourceError";
    this.kind = init.kind;
    this.code = init.code;
    this.status = init.status;
    this.retryAfterMs = init.retryAfterMs;
    this.requestsRemaining = init.requestsRemaining;
  }
}
