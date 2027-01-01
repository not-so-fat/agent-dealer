// packages/server/src/ticket-sources/types.ts
//
// NOT-1950: the one ticket-source contract workflow code talks to. Callers
// ask the issue's source for a linking decision instead of naming a tracker
// ("linear" / "external"). Only members with a caller in this ticket live
// here; later tickets in the series add theirs (blockers, read) when a
// caller exists — an unused member cannot be checked. NOT-1951 added
// readState/markDone for the after-merge check.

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

/** One ticket read by its operator-facing key (`KEY-12`) — the create-time
 * fill for sources Dealer reads (NOT-1953). `id` is the tracker's stable id
 * (stored in `issue.externalId`), `label` its key (`issue.externalLabel`). */
export interface TicketReadResult {
  id: string;
  label: string;
  title: string;
  description: string | null;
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
   * Read one ticket by its operator-facing key — used at create time to
   * fill the stable id and any omitted title/description. Refusals throw
   * {@link TicketSourceError}; a source that is not configured throws
   * `not_configured` (never a network call).
   */
  read?(ref: string): Promise<TicketReadResult>;
  /**
   * Light state read used only by the after-merge check — a separate read
   * from any ticket-text read, because the check needs the state category
   * and the tracker's linked URLs. `null` when the ticket is not there.
   * `context` is an opaque carry-over the source may hand back to
   * `markDone` (e.g. the team a completed-state lookup needs), so the
   * fallback write never re-reads the ticket to learn it.
   *
   * `label`, `state.name` and `state.category` are the tracker's raw
   * observed values, verbatim — `null` when the tracker returned none,
   * never coerced to a default or a neighbouring category. The check
   * stores them in artifacts/evidence and quotes them in its notice, and
   * decides staleness by comparing case-insensitively at decision time.
   * Normalizing here would silently rewrite those stored values.
   */
  readState?(id: string): Promise<{
    label: string | null;
    url: string | null;
    state: {
      name: string | null;
      category: string | null;
    };
    linkedUrls: string[];
    context?: unknown;
  } | null>;
  /**
   * The one fallback write after merge: move the ticket to the source's
   * completed state and post `comment`. A refusal is data, not an
   * exception — `reason` is the exact outcome string the caller records.
   */
  markDone?(
    id: string,
    input: { label: string; comment: string; context?: unknown }
  ): Promise<{ written: true } | { written: false; reason: string }>;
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
 * request budget), so a code alone is not enough. Nothing throws this yet
 * in NOT-1950; later tickets' tracker calls will.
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
