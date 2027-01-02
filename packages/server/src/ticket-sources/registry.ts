// packages/server/src/ticket-sources/registry.ts
//
// NOT-1950: the registry from a stored `issue.source` value to its
// {@link TicketSource} implementation, plus the two implementations this
// ticket registers. Workflow code resolves the source here and asks it for
// linking decisions; it never names a tracker itself.
import { externalIssueBranchName } from "@agent-dealer/shared";
import { fetchLinearBlockers, type LinearBlockerNode } from "../adapters/linear-inbox.js";
import {
  LinearApiKeyMissingError,
  LinearHttpError,
  linearGraphqlRequest,
} from "../adapters/linear-graphql.js";
import {
  postLinearIssueComment,
  resolveCompletedStateId,
  setLinearIssueState,
} from "../adapters/linear-sync.js";
import { getLinearIntakeConfig } from "../repository/intake-settings.js";
import { itsaplanTicketSource, resolveItsaplanConfig } from "./itsaplan.js";
import {
  TicketSourceError,
  type Blocker,
  type TicketLink,
  type TicketLinkPass,
  type TicketLinkTicket,
  type TicketSource,
} from "./types.js";

export { logTicketSourceSettingProblems } from "./itsaplan.js";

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
const LINEAR_SOURCE_KIND = "linear";

/**
 * Deadline for one batched Linear blocker read. The coordinator wraps the
 * call in its own (test-configurable) budget timer as well; this bounds the
 * underlying requests so a timed-out tick does not leave paging running in
 * the background.
 */
const LINEAR_BLOCKER_FETCH_TIMEOUT_MS = 1_500;

const LINEAR_ISSUE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a Linear issue UUID — the only form Linear's `issues(filter: { id: { in } })` accepts. */
export function isLinearIssueUuid(id: string): boolean {
  return LINEAR_ISSUE_UUID.test(id);
}

/**
 * Test seam (driven from `coordinator/dependencies.ts`): replaces only the
 * Linear call inside {@link linearTicketSource}`.blockers`, keeping every
 * other policy (cache, backoff, timeouts, error wording) on the real path.
 * Errors from the override propagate unchanged — it *is* the call.
 */
let linearBlockerFetchOverride: ((ids: string[]) => Promise<Map<string, LinearBlockerNode[]>>) | null =
  null;

export function setLinearBlockerFetchOverrideForTests(
  fetcher: ((ids: string[]) => Promise<Map<string, LinearBlockerNode[]>>) | null
): void {
  linearBlockerFetchOverride = fetcher;
}

function stampLinearBlockers(
  fetched: Map<string, LinearBlockerNode[]>
): Map<string, Blocker[]> {
  return new Map(
    [...fetched].map(([id, blockers]) => [
      id,
      blockers.map((blocker) => ({ ...blocker, sourceKind: LINEAR_SOURCE_KIND })),
    ])
  );
}

/** True for an abort/timeout rejection (`AbortSignal.timeout()` → a `TimeoutError` DOMException). */
function isTimeoutFailure(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    ((err as { name: unknown }).name === "TimeoutError" ||
      (err as { name: unknown }).name === "AbortError")
  );
}

/** Normalize a Linear failure to the contract error, preserving what operator wording needs. */
function toLinearTicketSourceError(err: unknown): TicketSourceError {
  if (err instanceof TicketSourceError) return err;
  if (err instanceof LinearApiKeyMissingError) {
    return new TicketSourceError({ kind: LINEAR_SOURCE_KIND, code: "not_configured", message: err.message });
  }
  if (err instanceof LinearHttpError) {
    const remaining = err.rateLimit.requestsRemaining;
    const requestsRemaining =
      remaining != null && Number.isFinite(Number(remaining)) ? Number(remaining) : undefined;
    return new TicketSourceError({
      kind: LINEAR_SOURCE_KIND,
      code:
        err.retryAfterMs != null || err.status === 429
          ? "rate_limited"
          : err.status === 401 || err.status === 403
            ? "unauthorized"
            : "unavailable",
      message: err.message,
      status: err.status,
      retryAfterMs: err.retryAfterMs ?? undefined,
      requestsRemaining,
    });
  }
  if (isTimeoutFailure(err)) {
    // Keep the timeout distinguishable through the contract: wrapping it as
    // a generic "unavailable" would lose the name the coordinator's wording
    // keys off and degrade "Linear timed out" to "Linear fetch failed".
    return new TicketSourceError({
      kind: LINEAR_SOURCE_KIND,
      code: "timeout",
      message: err instanceof Error ? err.message : String(err),
    });
  }
  return new TicketSourceError({
    kind: LINEAR_SOURCE_KIND,
    code: "unavailable",
    message: err instanceof Error ? err.message : String(err),
  });
}

/**
 * Linear's declared-blocker read. Linear validates every value in the
 * batch's `id: { in: $ids }` filter and rejects the *whole* request when one
 * is not a UUID, so malformed ids are never sent: like any id Linear does
 * not return they stay out of the result (unknown → fail closed for that
 * entry only), and with nothing valid left no request is made at all. This
 * filter is Linear's own — the shared path must never apply it to another
 * tracker's ids. Ids Linear does not return stay absent from the map.
 */
async function linearBlockers(ids: string[]): Promise<Map<string, Blocker[]>> {
  if (linearBlockerFetchOverride) {
    return stampLinearBlockers(await linearBlockerFetchOverride(ids));
  }
  const valid = ids.filter(isLinearIssueUuid);
  if (valid.length === 0) return new Map();
  try {
    const fetched = await fetchLinearBlockers(valid, {
      timeoutMs: LINEAR_BLOCKER_FETCH_TIMEOUT_MS,
    });
    return stampLinearBlockers(fetched);
  } catch (err) {
    throw toLinearTicketSourceError(err);
  }
}

const linearTicketSource: TicketSource = {
  kind: LINEAR_SOURCE_KIND,
  displayName: "Linear",
  blockers: linearBlockers,
  link(ticket, pass) {
    if (pass.prior > 0) return { branchName: `issue-${ticket.issueId}`, closingLine: null };
    const branchName = ticket.branchName?.trim();
    if (branchName) return { branchName, closingLine: null };
    if (ticket.branchName === null) {
      return { branchName: `issue-${ticket.issueId}`, closingLine: null };
    }
    return { branchName: null, closingLine: null };
  },
  // NOT-1951: the after-merge check's own read — the same PostMergeState
  // query the check made inline before this contract existed (state type,
  // team id and attachment URLs, not the ticket-text read's state name
  // only). The team id rides back in `context` so markDone below never
  // re-reads the ticket to learn it.
  async readState(id) {
    const data = (await linearGraphqlRequest({
      operation: "readLinearPostMergeState",
      query: `query PostMergeState($id: String!) {
        issue(id: $id) {
          identifier
          url
          state { name type }
          team { id }
          attachments(first: 50) { nodes { url } }
        }
      }`,
      variables: { id },
      timeoutMs: 15_000,
    })) as {
      issue: {
        identifier?: string | null;
        url?: string | null;
        state?: { name?: string | null; type?: string | null } | null;
        team?: { id?: string | null } | null;
        attachments?: { nodes?: Array<{ url?: string | null } | null> | null } | null;
      } | null;
    };
    if (!data.issue) throw new Error(`Linear issue not found: ${id}`);
    // Raw observed values, exactly as the pre-contract reader returned them:
    // a missing state type stays `null` and an unfamiliar or differently
    // cased type stays verbatim. The verifier stores these in artifacts and
    // stale-action evidence and quotes the type in its notice, so coercing
    // missing → "unstarted" or unknown → "started" (or lowercasing) would
    // rewrite stored values in a pure refactor. Staleness is decided by the
    // verifier's case-insensitive comparison, not by normalizing here.
    return {
      label: data.issue.identifier ?? null,
      url: data.issue.url ?? null,
      state: {
        name: data.issue.state?.name ?? null,
        category: data.issue.state?.type ?? null,
      },
      linkedUrls: (data.issue.attachments?.nodes ?? [])
        .map((n) => n?.url)
        .filter((u): u is string => typeof u === "string" && u.length > 0),
      context: { teamId: data.issue.team?.id ?? null },
    };
  },
  // NOT-1951: wraps the fallback writer the check ran inline — same sync
  // switch, same completed-state lookup, same state-then-comment order,
  // same outcome strings. The team comes from readState's `context`.
  async markDone(id, input) {
    const syncEnabled = getLinearIntakeConfig().syncEnabled && Boolean(process.env.LINEAR_API_KEY);
    if (!syncEnabled) return { written: false, reason: "unavailable:sync-disabled" };
    const context = input.context as { teamId?: unknown } | undefined;
    const teamId = typeof context?.teamId === "string" && context.teamId.length > 0 ? context.teamId : null;
    if (!teamId) return { written: false, reason: "unavailable:no-team" };
    try {
      const stateId = await resolveCompletedStateId(teamId);
      if (!stateId) return { written: false, reason: "unavailable:no-completed-state" };
      // State first, comment second: a rejected state write then posts no
      // comment, so re-runs do not stack "marked done" comments that were
      // never true. (A comment failure after a successful state write
      // still records `failed:…` and the re-run rewrites the same state —
      // idempotent — before retrying the comment.)
      await setLinearIssueState(id, stateId);
      await postLinearIssueComment(id, input.comment);
      return { written: true };
    } catch (err) {
      return { written: false, reason: `failed:${err instanceof Error ? err.message : String(err)}` };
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

const REGISTRY: Map<string, TicketSource> = new Map([
  [linearTicketSource.kind, linearTicketSource],
  [externalTicketSource.kind, externalTicketSource],
  // NOT-1953: always registered so `link()` keeps working for an itsaplan
  // issue even while the tracker setting is broken; its tracker methods
  // resolve the setting per call and refuse `not_configured` until then.
  [itsaplanTicketSource.kind, itsaplanTicketSource],
]);

/**
 * Register (or replace) the implementation for a stored `issue.source`.
 * Production sources are the two built in above; this exists so a later
 * tracker — and tests proving source isolation with a fake one — can plug
 * in without touching the registry's own entries.
 */
export function registerTicketSource(source: TicketSource): void {
  REGISTRY.set(source.kind, source);
}

/** Remove a registered implementation (test cleanup for {@link registerTicketSource}). */
export function unregisterTicketSource(kind: string): void {
  REGISTRY.delete(kind);
}

/** Every registered source kind, in registration order. */
export function ticketSourceKinds(): string[] {
  return [...REGISTRY.keys()];
}

/**
 * The implementation for a stored `issue.source`, or `undefined` when Dealer
 * has no tracker for it — `manual`, `agent`, and any unknown stored value.
 * Never throws: the caller treats "no implementation" as a manual issue.
 * A `Map` (not a plain object) so inherited property names such as
 * `toString` or `constructor` also resolve to no implementation.
 */
export function ticketSourceFor(source: string): TicketSource | undefined {
  return REGISTRY.get(source);
}

export interface TicketSourceStatus {
  kind: string;
  displayName: string;
  configured: boolean;
  capabilities: string[];
  reason?: "not_configured" | "invalid_setting" | "missing_secret";
}

/**
 * NOT-1953: the status route's read model — configuration only, no network
 * call, no secret material. Linear is configured exactly when
 * `LINEAR_API_KEY` is set (a `linear` entry in `AGENT_DEALER_TICKET_SOURCES`
 * is ignored); `external` is always configured; `itsaplan` follows the
 * setting resolver, whose disabled reason is reported verbatim.
 */
export function describeTicketSources(
  env: Record<string, string | undefined> = process.env
): TicketSourceStatus[] {
  const linearConfigured = Boolean(env.LINEAR_API_KEY?.trim());
  const itsaplan = resolveItsaplanConfig(env);
  return [
    {
      kind: "linear",
      displayName: linearTicketSource.displayName,
      configured: linearConfigured,
      capabilities: ["link", "blockers", "readState", "markDone"],
      ...(linearConfigured ? {} : { reason: "not_configured" as const }),
    },
    {
      kind: "external",
      displayName: externalTicketSource.displayName,
      configured: true,
      capabilities: ["link"],
    },
    {
      kind: "itsaplan",
      displayName: itsaplanTicketSource.displayName,
      configured: itsaplan.state === "configured",
      capabilities: ["link", "read", "readState", "markDone"],
      ...(itsaplan.state === "configured" ? {} : { reason: itsaplan.state }),
    },
  ];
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
