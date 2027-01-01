// packages/server/src/ticket-sources/registry.ts
//
// NOT-1950: the registry from a stored `issue.source` value to its
// {@link TicketSource} implementation, plus the two implementations this
// ticket registers. Workflow code resolves the source here and asks it for
// linking decisions; it never names a tracker itself.
import { externalIssueBranchName } from "@agent-dealer/shared";
import { linearGraphqlRequest } from "../adapters/linear-graphql.js";
import {
  postLinearIssueComment,
  resolveCompletedStateId,
  setLinearIssueState,
} from "../adapters/linear-sync.js";
import { getLinearIntakeConfig } from "../repository/intake-settings.js";
import { itsaplanTicketSource, resolveItsaplanConfig } from "./itsaplan.js";
import type { TicketLink, TicketLinkPass, TicketLinkTicket, TicketSource } from "./types.js";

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

const REGISTRY: ReadonlyMap<string, TicketSource> = new Map([
  [linearTicketSource.kind, linearTicketSource],
  [externalTicketSource.kind, externalTicketSource],
  // NOT-1953: always registered so `link()` keeps working for an itsaplan
  // issue even while the tracker setting is broken; its tracker methods
  // resolve the setting per call and refuse `not_configured` until then.
  [itsaplanTicketSource.kind, itsaplanTicketSource],
]);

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
      capabilities: ["link", "readState", "markDone"],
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
