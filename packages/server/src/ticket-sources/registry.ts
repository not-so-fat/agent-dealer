// packages/server/src/ticket-sources/registry.ts
//
// NOT-1950: the registry from a stored `issue.source` value to its
// {@link TicketSource} implementation, plus the two implementations this
// ticket registers. Workflow code resolves the source here and asks it for
// linking decisions; it never names a tracker itself.
import { externalIssueBranchName } from "@agent-dealer/shared";
import { fetchLinearBlockers } from "../adapters/linear-inbox.js";
import {
  LinearApiKeyMissingError,
  LinearHttpError,
} from "../adapters/linear-graphql.js";
import {
  TicketSourceError,
  type Blocker,
  type TicketLink,
  type TicketLinkPass,
  type TicketLinkTicket,
  type TicketSource,
} from "./types.js";

/**
 * The default linking convention for a tracker Dealer does not call (and
 * the convention later sources default to): the branch is the slugified
 * tracker key first, then a slug of the title (`KEY-12` → `key-12-<title>`),
 * so the tracker's GitHub integration can link the branch, and the PR body
 * ends with `Fixes KEY-12` so a default-branch merge closes the ticket.
 * This is exactly the behaviour `externalIssueBranchName` /
 * `withExternalClosingLine` encoded for `external` issues (NOT-1934): a
 * later pass (`prior > 0`, only when an external id identifies the ticket)
 * suffixes the short Dealer issue id so it never reuses an earlier pass's
 * branch. Pure derivation from the ticket's own fields — no tracker call.
 */
export function keyPrefixedLink(ticket: TicketLinkTicket, pass: TicketLinkPass): TicketLink {
  let branchName = externalIssueBranchName({
    externalLabel: ticket.label,
    externalId: ticket.externalId,
    title: ticket.title,
  });
  if (branchName && pass.prior > 0 && ticket.externalId) {
    branchName = `${branchName}-${ticket.issueId.slice(0, 8)}`;
  }
  const key = ticket.label?.trim() || ticket.externalId?.trim();
  return { branchName, closingLine: key ? `Fixes ${key}` : null };
}

const LINEAR_ISSUE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a Linear issue UUID — the only form Linear's `issues(filter: { id: { in } })` accepts. */
export function isLinearIssueUuid(id: string): boolean {
  return LINEAR_ISSUE_UUID.test(id);
}

/**
 * NOT-1952 test seam, kept with the Linear implementation it replaces (the
 * coordinator seam in `coordinator/dependencies.ts` delegates here): when
 * set, Linear's `blockers` calls it with the ids exactly as given — no UUID
 * filter, errors propagate untouched — which is the pre-contract seam
 * posture the existing dependency tests were written against. Production
 * never sets it.
 */
export type LinearBlockerFetcherForTests = (
  ids: string[]
) => Promise<Map<string, Blocker[]>>;

let linearBlockerFetcherForTests: LinearBlockerFetcherForTests | null = null;

export function setLinearBlockerFetcherForTests(
  fetcher: LinearBlockerFetcherForTests | null
): void {
  linearBlockerFetcherForTests = fetcher;
}

/** Stamp each blocker's source kind (a fetched blocker missing one adopts the fetching source's). */
function stampBlockerSource(
  fetched: Map<string, Blocker[]>,
  kind: string
): Map<string, Blocker[]> {
  const out = new Map<string, Blocker[]>();
  for (const [id, blockers] of fetched) {
    out.set(id, blockers.map((b) => (b.source ? b : { ...b, source: kind })));
  }
  return out;
}

/**
 * NOT-1952: normalize a Linear call failure to {@link TicketSourceError} so
 * dependency admission words the park reason from the source's display
 * name plus `status`/`retryAfterMs`/`requestsRemaining`, without naming
 * Linear error types. A timeout/abort passes through untouched: it carries
 * no fields, and its name is what the caller words as "timed out".
 */
function toLinearTicketSourceError(err: unknown, kind: string): TicketSourceError {
  if (err instanceof TicketSourceError) return err;
  if (err instanceof LinearApiKeyMissingError) {
    return new TicketSourceError({ kind, code: "not_configured", message: err.message });
  }
  if (err instanceof LinearHttpError) {
    const remaining = err.rateLimit.requestsRemaining;
    const parsed = remaining != null ? Number(remaining) : NaN;
    const requestsRemaining = Number.isFinite(parsed) ? parsed : undefined;
    if (err.retryAfterMs != null) {
      return new TicketSourceError({
        kind,
        code: "rate_limited",
        message: err.message,
        status: err.status,
        retryAfterMs: err.retryAfterMs,
        requestsRemaining,
      });
    }
    return new TicketSourceError({
      kind,
      code: "unavailable",
      message: err.message,
      status: err.status,
      requestsRemaining,
    });
  }
  return new TicketSourceError({
    kind,
    code: "unavailable",
    message: err instanceof Error ? err.message : String(err),
  });
}

function isTimeoutOrAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/**
 * Linear linking, unchanged from before this contract existed: a first pass
 * publishes on Linear's own `branchName` (handed in by the caller, never
 * fetched here), so Linear's GitHub integration links the branch; a later
 * pass for the same ticket, or a ticket known to have no branch name, falls
 * back to the conventional `issue-<id>` — reusing the first pass's Linear
 * branch would check out its pre-squash commits (NOT-362). When the branch
 * name is not known yet (`undefined` — Linear at issue creation, before its
 * one post-create read), the decision is deferred (`null`) rather than
 * pre-empting that read with a conventional seed. Linear needs no closing
 * line: it links/closes via its own branch-name integration.
 */
const linearTicketSource: TicketSource = {
  kind: "linear",
  displayName: "Linear",
  link(ticket, pass) {
    if (pass.prior > 0) return { branchName: `issue-${ticket.issueId}`, closingLine: null };
    const branchName = ticket.branchName?.trim();
    if (branchName) return { branchName, closingLine: null };
    if (ticket.branchName === null) {
      return { branchName: `issue-${ticket.issueId}`, closingLine: null };
    }
    return { branchName: null, closingLine: null };
  },
  async blockers(ids) {
    // The test seam replaces the whole Linear blockers call (see its note
    // above), so it sees the ids unfiltered and its errors propagate raw.
    if (linearBlockerFetcherForTests) {
      return stampBlockerSource(await linearBlockerFetcherForTests(ids), linearTicketSource.kind);
    }
    // Linear validates every value in the batch's `id: { in: $ids }` filter
    // and rejects the *whole* request ("Argument Validation Error" at
    // `issues`) when one is not a UUID. Malformed ids are never sent: like
    // any id Linear does not return they stay out of the result, so only
    // their own entry is unknown (fail closed) and the rest of the batch
    // still resolves. With nothing valid left, no request is made at all.
    // (This filter is Linear-only and lives here, not in the shared path,
    // where it would drop every id of another tracker.)
    const valid = ids.filter(isLinearIssueUuid);
    if (valid.length === 0) return new Map();
    try {
      const fetched = await fetchLinearBlockers(valid);
      return stampBlockerSource(fetched, linearTicketSource.kind);
    } catch (err) {
      if (isTimeoutOrAbortError(err)) throw err;
      throw toLinearTicketSourceError(err, linearTicketSource.kind);
    }
  },
};

/** An `external` issue's tracker is never called by Dealer; it links purely by convention. */
const externalTicketSource: TicketSource = {
  kind: "external",
  displayName: "External",
  link(ticket, pass) {
    return keyPrefixedLink(ticket, pass);
  },
};

const REGISTRY: ReadonlyMap<string, TicketSource> = new Map([
  [linearTicketSource.kind, linearTicketSource],
  [externalTicketSource.kind, externalTicketSource],
]);

/**
 * Test-only sources, checked before the production registry so a test can
 * register a fake tracker (NOT-1952's second-source isolation scenario).
 * Production never registers here; {@link resetTicketSourcesForTests}
 * restores the production registry and clears the Linear fetcher seam.
 */
const testSources = new Map<string, TicketSource>();

export function registerTicketSourceForTests(source: TicketSource): void {
  testSources.set(source.kind, source);
}

export function resetTicketSourcesForTests(): void {
  testSources.clear();
  linearBlockerFetcherForTests = null;
}

/**
 * The implementation for a stored `issue.source`, or `undefined` when Dealer
 * has no tracker for it — `manual`, `agent`, and any unknown stored value.
 * Never throws: the caller treats "no implementation" as a manual issue.
 * A `Map` (not a plain object) so inherited property names such as
 * `toString` or `constructor` also resolve to no implementation.
 */
export function ticketSourceFor(source: string): TicketSource | undefined {
  return testSources.get(source) ?? REGISTRY.get(source);
}

/**
 * End a PR body with a source's closing line — on creation and on every
 * rewrite. Idempotent across rounds: any existing line equal to the closing
 * phrase (wherever a round left it) is removed first, so the emitted body
 * always carries exactly one, as its final line. No closing line (or an
 * unknown source) passes the body through unchanged (`null`/`undefined`
 * bodies become "" — the previous `withExternalClosingLine` semantics).
 */
export function withClosingLine(body: string | null | undefined, closingLine: string | null): string {
  if (!closingLine) return body ?? "";
  const kept = (body ?? "")
    .split("\n")
    .filter((l) => l.trim().toLowerCase() !== closingLine.toLowerCase())
    .join("\n")
    .replace(/\s+$/, "");
  return kept ? `${kept}\n\n${closingLine}` : closingLine;
}
