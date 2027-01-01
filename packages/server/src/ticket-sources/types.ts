// packages/server/src/ticket-sources/types.ts
//
// NOT-1950: the one ticket-source contract workflow code talks to. Callers
// ask the issue's source for a linking decision instead of naming a tracker
// ("linear" / "external"). Only members with a caller in this ticket live
// here; later tickets in the series add theirs (readState/markDone,
// blockers, read) when a caller exists — an unused member cannot be checked.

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
 * One declared blocker of a ticket, as served by the ticket's own source.
 * `sourceKind` is the serving source's `kind` (the stored `issue.source`
 * value), so Dealer-pass lookups resolve the blocker against its own source
 * instead of naming a tracker at the call site.
 */
export interface Blocker {
  /** Tracker-side ticket id — joins to `issues.external_id` within `sourceKind`. Empty when unreadable. */
  id: string;
  /** Human label the operator sees in a wait reason, e.g. `NOT-123`. */
  identifier: string;
  /** Workflow state name, e.g. `In Progress`. */
  stateName: string;
  /** Workflow state type: triage | backlog | unstarted | started | completed | canceled. */
  stateType: string;
  /** The `kind` of the source that served this blocker. */
  sourceKind: string;
}

export interface TicketSource {
  /** The value stored in `issue.source`. */
  kind: string;
  /** Operator-facing tracker name ("Linear"); later tickets build messages from it. */
  displayName: string;
  /**
   * Declared blockers per ticket id, in one batched call. Ids the source
   * does not return are "unknown", never "none" — callers fail closed on a
   * missing key. Absent entirely when the source carries no declared
   * dependencies (its issues are then never dependency-tracked). Failures
   * are thrown as {@link TicketSourceError}.
   */
  blockers?(ids: string[]): Promise<Map<string, Blocker[]>>;
  /**
   * Pure linking decision — no network, same answer on every machine that
   * reads the same row. The branch a tracker-linked issue is published on
   * and the closing line its PR body must end with (or `null` for none).
   */
  link(ticket: TicketLinkTicket, pass: TicketLinkPass): TicketLink;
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
 * request budget), so a code alone is not enough. Tracker calls (the
 * Linear `blockers` read, NOT-1952) throw this instead of their tracker's
 * own error types.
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
