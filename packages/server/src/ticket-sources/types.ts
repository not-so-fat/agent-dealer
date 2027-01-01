// packages/server/src/ticket-sources/types.ts
//
// NOT-1950: the one ticket-source contract workflow code talks to. Callers
// ask the issue's source for a linking decision instead of naming a tracker
// ("linear" / "external"). Only members with a caller in this ticket live
// here; later tickets in the series add theirs (blockers, read) when a
// caller exists — an unused member cannot be checked. NOT-1951 adds the
// after-merge check's read/write pair (`readState`/`markDone`).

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
   * A separate, light state read used only by the after-merge check — not
   * the ticket-text read. `null` when the source has no such ticket.
   * `handle` is opaque to callers: whatever private context the read
   * gathered (e.g. the team a fallback write must target) is handed back
   * to {@link TicketSource.markDone} unchanged, so the write never has to
   * re-read the ticket to learn it.
   */
  readState?(id: string): Promise<{
    label: string;
    url: string | null;
    state: {
      name: string;
      category: "backlog" | "unstarted" | "started" | "completed" | "canceled";
    };
    linkedUrls: string[];
    handle?: unknown;
  } | null>;
  /**
   * The one fallback write after merge: move the ticket to its completed
   * state and post `comment`. `handle` is the opaque value this source's
   * `readState` returned for the same ticket. On failure `reason` is the
   * caller-recorded outcome string (the Linear implementation keeps its
   * historical `unavailable:…` / `failed:…` values).
   */
  markDone?(
    id: string,
    input: { label: string; comment: string; handle?: unknown }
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
