// packages/server/src/coordinator/linear-merge-verify.ts
//
// NOT-362: when Dealer merges an approved PR for a `source = linear` issue, the
// Linear issue it came from must either advance, or a human must be told it did
// not. Linear's GitHub integration normally drives that (attaching the PR and
// moving the issue out of Backlog), but on repositories the integration does
// not cover nothing fires and Dealer recorded nothing — the issue sat stale
// with zero evidence anywhere.
//
// The check runs after the coordinator's terminal merged transition
// (finalizeAutoMerge's `done`, plus the external-merge close-as-`done` paths):
// re-read the Linear issue over a bounded retry window and treat it as advanced
// when its state type left `backlog`/`unstarted` or its attachments contain the
// merged PR URL. Every outcome is recorded as an issue artifact (both
// directions — a stale source issue appears in history instead of being
// inferred from absence). A stale issue with `linear.syncEnabled` gets exactly
// one fallback write to the team's completed state plus the Dealer comment,
// reusing linear-sync's writer; when the fallback is unavailable or fails, one
// open `policy_escalation` names the Linear identifier, the merged PR URL and
// the observed state (idempotent re-raise by stable request id).
//
// Safety: this module never touches the Dealer issue's status, never blocks
// the merge, and never throws — every `done` landing triggers it fire-and-forget
// (`triggerLinearPostMerge`), so the bounded retry window never holds the merge
// caller. The raised action is a notice, not a gate: it resolves through a
// dedicated acknowledge/re-check resolution (no active workflow to advance on a
// `done` issue), and advancing the Linear issue by hand then re-checking clears
// it when the re-read verifies.

import { createIssueArtifact } from "../repository/artifacts.js";
import { listArtifactsForIssueByKind } from "../repository/artifacts-for-issue.js";
import {
  createHumanAction,
  findOpenHumanActionByRequestId,
  getHumanAction,
  resolveHumanAction,
} from "../repository/human-actions.js";
import { getIssue } from "../repository/issues.js";
import { buildDoneComment, dealerIssueUrl } from "../adapters/linear-sync.js";
import { ticketSourceFor } from "../ticket-sources/registry.js";

/** Issue-artifact kind for every post-merge verification outcome. */
export const LINEAR_MERGE_VERIFY_ARTIFACT_KIND = "linear_merge_verify";

/** Stable request id for the stale-source human action — re-runs dedupe onto it. */
export function linearMergeStaleRequestId(issueId: string): string {
  return `linear-merge-stale:${issueId}`;
}

/** Bounded retry window so the GitHub integration has time to act. */
export const LINEAR_POST_MERGE_READ_DELAYS_MS = [0, 10_000, 30_000];

export interface LinearPostMergeObservation {
  identifier: string | null;
  linearUrl: string | null;
  stateName: string | null;
  stateType: string | null;
  teamId: string | null;
  attachmentUrls: string[];
  prAttached: boolean;
  advancedViaState: boolean;
}

export type LinearPostMergeReader = (externalId: string) => Promise<LinearPostMergeObservation>;

/**
 * The check's internal view of one source read. The production read is the
 * issue's source `readState` (NOT-1951); the test seam below can still
 * inject a reader returning the richer observation, whose team id is
 * carried to `markDone` in the same opaque context shape.
 */
interface PostMergeCheckObservation {
  label: string | null;
  url: string | null;
  stateName: string | null;
  stateType: string | null;
  linkedUrls: string[];
  context?: unknown;
}

let postMergeReader: LinearPostMergeReader | null = null;

/** Test hook — inject a fake Linear reader so tests never hit the network. */
export function setPostMergeReaderForTests(fn: LinearPostMergeReader | null): void {
  postMergeReader = fn;
}

let readDelaysMs: number[] = LINEAR_POST_MERGE_READ_DELAYS_MS;

/** Test hook — shrink the retry window (e.g. `[0, 0]`) so tests stay fast. */
export function setPostMergeDelaysForTests(delays: number[] | null): void {
  readDelaysMs = delays ?? LINEAR_POST_MERGE_READ_DELAYS_MS;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // Unref'd: this check is fire-and-forget off every `done` landing and must
    // never hold the merge caller — or a test runner's process — open on its own.
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}

/** State types that still mean "the integration has not acted". */
function isStaleStateType(stateType: string | null): boolean {
  const t = (stateType ?? "").toLowerCase();
  return t === "" || t === "backlog" || t === "unstarted";
}

export type LinearPostMergeResult =
  | { checked: true; advanced: boolean; advancedVia?: "state" | "attachment"; fallback?: string; actionId?: string | null }
  | { checked: false; reason: string };

function fallbackAlreadyWritten(issueId: string): boolean {
  for (const artifact of listArtifactsForIssueByKind(issueId, LINEAR_MERGE_VERIFY_ARTIFACT_KIND)) {
    try {
      if ((JSON.parse(artifact.contentJson ?? "null") as { fallback?: unknown })?.fallback === "written") {
        return true;
      }
    } catch {
      // A row this module did not write — ignore, never treat as a guard.
    }
  }
  return false;
}

function dismissOpenStaleAction(issueId: string, note: string): void {
  const open = findOpenHumanActionByRequestId(issueId, "policy_escalation", linearMergeStaleRequestId(issueId));
  if (open) {
    try {
      resolveHumanAction(open.id, "system", { choice: "dismissed", note });
    } catch {
      // Resolving the notice must never fail the verification.
    }
  }
}

function staleReasonText(opts: {
  identifier: string;
  prUrl: string | null;
  stateName: string | null;
  stateType: string | null;
  /** NOT-1953: the source's display name — "Linear" keeps the original wording. */
  displayName?: string;
  unreadable?: string | null;
}): string {
  const displayName = opts.displayName ?? "Linear";
  const observed = opts.unreadable
    ? `could not be re-read (${opts.unreadable})`
    : `still ${opts.stateName ?? "unknown state"}${opts.stateType ? ` (${opts.stateType})` : ""}`;
  return (
    `${displayName} ${opts.identifier} ${observed} after the merged PR ${opts.prUrl ?? "(no PR URL recorded)"}. ` +
    `${displayName}'s GitHub integration did not advance it, so advance it by hand. ` +
    `The Dealer issue itself is done and stays done — this action is a notice, not a gate.`
  );
}

/**
 * Re-read the Linear source issue after a merged terminal transition and either
 * confirm it advanced, advance it once via the conditional fallback, or raise
 * the one human action. Records an artifact in every direction. Never throws
 * and never touches the Dealer issue's status.
 */
// NOT-362 round 3: per-issue in-flight guard. The stale fallback records
// `fallback: "written"` only via the artifact written *after* the Linear state
// + comment mutations, so two overlapping checks for one issue (finalize's
// done-already branch re-entered by recovery, or abort/resolve racing
// finalize) could both observe stale and each write. Concurrent checks for one
// issue join the in-flight run instead of running twice; sequential re-runs
// still execute and stay single-write via the artifact guard.
const verifyInflightByIssue = new Map<string, Promise<LinearPostMergeResult>>();

export async function verifyLinearPostMerge(issueId: string): Promise<LinearPostMergeResult> {
  const inflight = verifyInflightByIssue.get(issueId);
  if (inflight) return inflight;
  const pending = verifyLinearPostMergeInner(issueId).then(
    (result) => result,
    (err) => ({ checked: false, reason: err instanceof Error ? err.message : String(err) } as LinearPostMergeResult)
  );
  verifyInflightByIssue.set(issueId, pending);
  try {
    return await pending;
  } finally {
    if (verifyInflightByIssue.get(issueId) === pending) verifyInflightByIssue.delete(issueId);
  }
}

async function verifyLinearPostMergeInner(issueId: string): Promise<LinearPostMergeResult> {
  const issue = getIssue(issueId);
  // NOT-1951: the issue's source decides whether this check applies at all.
  // A source with no readState answers exactly as a non-Linear issue did
  // before the contract — including the stored reason string.
  const source = issue ? ticketSourceFor(issue.source) : undefined;
  if (!issue || !issue.externalId || !source?.readState) {
    return { checked: false, reason: "not a Linear-sourced issue" };
  }
  const linearId = issue.externalId;
  const prUrl = issue.prUrl;

  let observation: (PostMergeCheckObservation & { prAttached: boolean; advancedViaState: boolean }) | null =
    null;
  let readError: string | null = null;
  for (let attempt = 0; attempt < readDelaysMs.length; attempt += 1) {
    if (readDelaysMs[attempt]! > 0) await sleep(readDelaysMs[attempt]!);
    try {
      let read: PostMergeCheckObservation;
      if (postMergeReader) {
        const seam = await postMergeReader(linearId);
        read = {
          label: seam.identifier,
          url: seam.linearUrl,
          stateName: seam.stateName,
          stateType: seam.stateType,
          linkedUrls: seam.attachmentUrls,
          context: { teamId: seam.teamId },
        };
      } else {
        const state = await source.readState(linearId);
        if (!state) throw new Error(`ticket not found: ${linearId}`);
        read = {
          label: state.label,
          url: state.url,
          // Verbatim: the raw observed name/type are stored in the artifact
          // reads, the stale-action evidence and the notice text exactly as
          // the source returned them (null stays null, "" stays "").
          stateName: state.state.name,
          stateType: state.state.category,
          linkedUrls: state.linkedUrls,
          context: state.context,
        };
      }
      const advancedViaState = !isStaleStateType(read.stateType);
      const prAttached = prUrl != null && read.linkedUrls.includes(prUrl);
      observation = { ...read, prAttached, advancedViaState };
      if (advancedViaState || prAttached) break;
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err);
    }
  }

  const identifier = observation?.label ?? issue.externalLabel ?? linearId;
  const reads = observation
    ? {
        stateName: observation.stateName,
        stateType: observation.stateType,
        prAttached: observation.prAttached,
      }
    : { error: readError };

  if (observation && (observation.advancedViaState || observation.prAttached)) {
    const advancedVia = observation.advancedViaState ? "state" : "attachment";
    createIssueArtifact({
      issueId,
      kind: LINEAR_MERGE_VERIFY_ARTIFACT_KIND,
      author: "system",
      content: {
        check: "post_merge",
        linearId,
        identifier,
        prUrl,
        reads,
        outcome: "advanced",
        advancedVia,
      },
    });
    dismissOpenStaleAction(issueId, `${source.displayName} ${identifier} advanced (${advancedVia}); notice cleared.`);
    return { checked: true, advanced: true, advancedVia };
  }

  // Stale (or unreadable): the fallback fires only after the integration has
  // demonstrably not acted — an unreadable issue never reaches the writer
  // (its context carries no team, so the source refuses as no-team).
  // NOT-1951: the write itself is the source's markDone; the already-written
  // guard stays here so a re-run makes no tracker request at all. The
  // source's refusal reason is recorded verbatim as the fallback outcome.
  let fallback = "skipped" as string;
  if (fallbackAlreadyWritten(issueId)) {
    fallback = "already_recorded";
  } else if (source.markDone) {
    try {
      const label = issue.externalLabel ?? identifier;
      const result = await source.markDone(linearId, {
        label,
        comment: buildDoneComment(label, dealerIssueUrl(issueId), "View issue"),
        context: observation?.context,
      });
      if (result.written) {
        fallback = "written";
        dismissOpenStaleAction(issueId, `Dealer fallback advanced ${source.displayName} ${identifier}; notice cleared.`);
      } else {
        fallback = result.reason;
      }
    } catch (err) {
      fallback = `failed:${err instanceof Error ? err.message : String(err)}`;
    }
  }

  let actionId: string | null = null;
  if (fallback !== "written" && fallback !== "already_recorded") {
    const reason = staleReasonText({
      identifier,
      prUrl,
      stateName: observation?.stateName ?? null,
      stateType: observation?.stateType ?? null,
      displayName: source.displayName,
      unreadable: observation ? null : readError,
    });
    const requestId = linearMergeStaleRequestId(issueId);
    const open = findOpenHumanActionByRequestId(issueId, "policy_escalation", requestId);
    if (open) {
      actionId = open.id;
    } else {
      const action = createHumanAction({
        issueId,
        workflowInstanceId: null,
        actionType: "policy_escalation",
        reason,
        question: reason,
        evidence: {
          linearMergeStale: true,
          linearId,
          identifier,
          linearUrl: observation?.url ?? null,
          prUrl,
          observedStateName: observation?.stateName ?? null,
          observedStateType: observation?.stateType ?? null,
          fallback,
        },
        // Acknowledge/re-check only: the Dealer issue is already `done`, so
        // there is no workflow to resume — resolve through
        // resolveLinearMergeStaleAction, never the workflow state machine.
        responseOptions: [
          { choice: "acknowledge", label: "Acknowledge" },
          { choice: "recheck", label: `Re-check ${source.displayName}` },
        ],
        requestId,
      });
      actionId = action.id;
    }
  }

  createIssueArtifact({
    issueId,
    kind: LINEAR_MERGE_VERIFY_ARTIFACT_KIND,
    author: "system",
    content: {
      check: "post_merge",
      linearId,
      identifier,
      prUrl,
      reads,
      outcome: "stale",
      fallback,
      actionId,
    },
  });
  return { checked: true, advanced: false, fallback, actionId };
}

/**
 * Fire-and-forget entry for every `done` landing (merge finalize, external-merge
 * close, abort resolutions) — never throws, never holds the caller. The check's
 * bounded retry window (tens of seconds plus read timeouts) must not hold the
 * merge caller: finalizeAutoMerge is awaited while holding the reviewer session
 * and slot, and the final_review:merge HTTP path must not wait on it either.
 */
const postMergeInflight = new Set<Promise<LinearPostMergeResult>>();

export function triggerLinearPostMerge(issueId: string): void {
  const pending = verifyLinearPostMerge(issueId).catch((err) => {
    console.error(`[linear-merge-verify] post-merge check for ${issueId} failed:`, err);
    return { checked: false, reason: "trigger caught" } as LinearPostMergeResult;
  });
  postMergeInflight.add(pending);
  void pending.finally(() => {
    postMergeInflight.delete(pending);
  });
}

/**
 * Test hook — await every post-merge check a test triggered through the
 * fire-and-forget entry, so assertions on artifacts/actions do not race it.
 * Loops until none remain (a re-check resolution can trigger another).
 */
export async function drainLinearPostMergeForTests(): Promise<void> {
  for (let guard = 0; guard < 25 && postMergeInflight.size > 0; guard += 1) {
    await Promise.all([...postMergeInflight]);
  }
}

/** True when the action is this module's stale-source notice (any status). */
export function isLinearMergeStaleAction(action: {
  actionType: string;
  evidenceJson: string | null;
}): boolean {
  if (action.actionType !== "policy_escalation" || !action.evidenceJson) return false;
  try {
    return (JSON.parse(action.evidenceJson) as Record<string, unknown>).linearMergeStale === true;
  } catch {
    return false;
  }
}

export type ResolveLinearMergeStaleResult =
  | { ok: true; issueStatus: string; rechecked: boolean }
  | { ok: false; code: number; error: string };

/**
 * Dedicated resolution for the stale-source notice. The Dealer issue is already
 * `done` — there is no active workflow for the generic resolver to advance, so
 * this resolves the notice directly (the reflection_interaction_required
 * precedent in routes/human-actions.ts):
 * - `acknowledge` (plus legacy `close`/`dismiss` labels): close the notice.
 * - `recheck`: close the notice and re-run the post-merge verification
 *   fire-and-forget — a human who advanced the Linear issue by hand gets a
 *   fresh verdict (and a verification artifact) instead of a stuck notice. A
 *   still-stale issue raises one new action only when the fallback did not
 *   already write; an already-recorded fallback stays quiet.
 */
export function resolveLinearMergeStaleAction(
  actionId: string,
  resolvedBy: string,
  choice: string
): ResolveLinearMergeStaleResult {
  const action = getHumanAction(actionId);
  if (!action) return { ok: false, code: 404, error: "Human action not found" };
  if (!isLinearMergeStaleAction(action)) {
    return { ok: false, code: 400, error: `Action ${actionId} is not a Linear post-merge notice` };
  }
  if (!action.issueId) return { ok: false, code: 500, error: "Human action has no issue" };
  if (action.status !== "open") return { ok: false, code: 409, error: "Human action already resolved" };
  if (choice !== "acknowledge" && choice !== "dismiss" && choice !== "close" && choice !== "recheck") {
    return {
      ok: false,
      code: 400,
      error: `Invalid choice "${choice}" for Linear post-merge notice (acknowledge or recheck)`,
    };
  }
  resolveHumanAction(actionId, resolvedBy, { choice });
  const rechecked = choice === "recheck";
  if (rechecked) triggerLinearPostMerge(action.issueId);
  const issue = getIssue(action.issueId);
  return { ok: true, issueStatus: issue?.status ?? "done", rechecked };
}
