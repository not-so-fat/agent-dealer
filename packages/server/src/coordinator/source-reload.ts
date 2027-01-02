// packages/server/src/coordinator/source-reload.ts
// NOT-363: reload a Linear-sourced issue's task text from its linked ticket.
//
// Before the workflow snapshot freezes, an operator can pull the latest title
// and description from Linear. The shared execution-contract compiler rebuilds
// the contract from the refreshed description, and the derived acceptance
// criteria replace whatever the issue carried — old local criteria never
// survive a source reload. Repository, base branch, agent assignments, policy
// limits, auto-merge, queue position, and every coordinator-owned field are
// untouched; nothing is written back to Linear.
import { createHash } from "node:crypto";
import {
  compileExecutionContract,
  ExecutionContractError,
  type Issue,
  type LinearCandidate,
} from "@agent-dealer/shared";
import { getDb } from "../db/index.js";
import { getIssue } from "../repository/issues.js";
import { findOpenHumanAction, listHumanActionsForIssue } from "../repository/human-actions.js";
import { listWorkItemsForIssue } from "../repository/work-items.js";
import { appendWorkflowEvent, getActiveWorkflowInstance } from "../repository/workflow-events.js";
import { getActiveWorkerSessionForIssue } from "../repository/worker-sessions.js";
import { getLinearIssue } from "../adapters/linear-inbox.js";
import { getTaskSnapshot } from "./commands.js";
import {
  coordinatorLocalPathOffenseInTaskText,
  formatCoordinatorLocalPathError,
  SELF_CONTAINED_PROMPT_LOCAL_PATH_CODE,
} from "./coordinator-local-paths.js";
import {
  discardStaged,
  pruneDisusedBlobs,
  pruneUncommittedBlobs,
  SourceAttachmentError,
  stageSourceAttachments,
  storeStagedAttachments,
} from "./source-attachments.js";
import {
  listSourceAttachments,
  replaceSourceAttachments,
} from "../repository/source-attachments.js";

export type ReloadSourceResult =
  | { ok: true; issue: Issue }
  | { ok: false; code: number; error: string };

/** Short digest of task text for the timeline payload — never the full text. */
export function digestTaskText(text: string | null): string {
  return createHash("sha256").update(text ?? "").digest("hex").slice(0, 16);
}

/**
 * NOT-363: the issue must still be pre-execution — `ready` with no active
 * workflow and no running worker. Anything else answers 409 and changes
 * nothing, so a reload that races admission fails closed instead of landing
 * on a live snapshot.
 *
 * NOT-422: the one active-workflow exception — a `needs_human` product-scope
 * pause (open `product_scope_decision`, no running session, nothing
 * pending/leased), mirroring `canEditParkedIssue`. The write still touches
 * only title/description/acceptance-criteria plus the attachment rows: the
 * workflow instance, PR/head/branch, worktree, rounds, counters, and the open
 * action itself are preserved, and a product-scope resume re-freezes the
 * amended text into a new task snapshot.
 *
 * NOT-1741: one further narrow exception — an idle `needs_human` issue parked
 * after its infra budget was exhausted by this guard (open
 * `policy_escalation`/`attempts_exhausted` whose reason/evidence carries the
 * guard's `self_contained_prompt_local_path` cause, `infraAttempts` at the
 * limit, and the live task text still quoting a coordinator-local path).
 * Reloading a corrected Linear description is the recovery path for a ticket
 * imported before intake rejected such paths; the same running/pending guards
 * apply, the park stays parked (no resume, no snapshot re-freeze, no counter
 * reset), and a clean exhausted park, an unrelated-cause park (even one whose
 * parked-editable text later acquired a local path), or any other park still
 * answers 409.
 */
/**
 * NOT-1741 (repair): true only when an open exhaustion action records WHY it
 * was opened — its reason (the routing-preserved failure text) or evidence
 * carries the self-contained prompt guard's coded cause. The live task text
 * alone cannot tie the park to the guard: parked text is editable, so an
 * unrelated exhausted park can acquire a coordinator-local path after the
 * fact and must keep answering 409. Checking the action's recorded cause is
 * what keeps the reload exception narrow to guard-caused parks.
 */
function openActionCausedByLocalPathGuard(issueId: string): boolean {
  return listHumanActionsForIssue(issueId).some(
    (a) =>
      a.status === "open" &&
      (a.actionType === "policy_escalation" || a.actionType === "attempts_exhausted") &&
      ((a.reason ?? "").includes(SELF_CONTAINED_PROMPT_LOCAL_PATH_CODE) ||
        (a.evidenceJson ?? "").includes(SELF_CONTAINED_PROMPT_LOCAL_PATH_CODE))
  );
}

function reloadConflict(issue: Issue): string | null {
  if (issue.status === "ready") {
    if (getActiveWorkerSessionForIssue(issue.id)) {
      return "Cannot reload the source of an issue with an actively running session";
    }
    if (getActiveWorkflowInstance(issue.id)) {
      return "Cannot reload the source of an issue with an active workflow";
    }
    return null;
  }
  if (
    issue.status === "needs_human" &&
    getActiveWorkflowInstance(issue.id) &&
    findOpenHumanAction(issue.id, "product_scope_decision")
  ) {
    if (getActiveWorkerSessionForIssue(issue.id)) {
      return "Cannot reload the source of an issue with an actively running session";
    }
    if (listWorkItemsForIssue(issue.id).some((w) => w.status === "pending" || w.status === "leased")) {
      return "Cannot reload the source of an issue with pending or leased work";
    }
    return null;
  }
  // NOT-1741: idle infra-exhausted park caused by the local-path guard — the
  // open action's recorded reason/evidence carries the guard code, and the
  // live task text still quotes a coordinator-local path. Only this park may
  // reload: active work still 409s below, a clean exhausted park (no local
  // path) is unrelated eligibility, and an unrelated-cause park whose text
  // later acquired a local path via a parked edit likewise stays 409. The
  // reload itself never resumes or starts the issue.
  if (
    issue.status === "needs_human" &&
    getActiveWorkflowInstance(issue.id) &&
    openActionCausedByLocalPathGuard(issue.id) &&
    issue.infraAttempts > 0 &&
    issue.infraAttempts >= issue.maxInfraAttempts &&
    coordinatorLocalPathOffenseInTaskText(issue)
  ) {
    if (getActiveWorkerSessionForIssue(issue.id)) {
      return "Cannot reload the source of an issue with an actively running session";
    }
    if (listWorkItemsForIssue(issue.id).some((w) => w.status === "pending" || w.status === "leased")) {
      return "Cannot reload the source of an issue with pending or leased work";
    }
    return null;
  }
  if (getActiveWorkflowInstance(issue.id)) {
    return "Cannot reload the source of an issue with an active workflow";
  }
  return `Cannot reload the source of an issue that is ${issue.status}`;
}

/**
 * One explicit server operation: fetch the linked Linear ticket through the
 * direct GraphQL adapter, replace title + description atomically, recompile
 * the execution contract, and replace the acceptance criteria with the
 * criteria derived from the refreshed description.
 *
 * `fetchLinearIssue` is injectable for tests; production passes the shared
 * `getLinearIssue` adapter. The Linear fetch happens outside the write
 * transaction, and the eligibility guard runs twice — once for the fast
 * path, once inside the transaction — so a race with admission, a resume, a
 * running session, or pending/leased work answers 409 with no partial write
 * and no timeline event.
 */
export async function reloadIssueSourceFromLinear(
  issueId: string,
  opts?: { fetchLinearIssue?: (externalId: string) => Promise<LinearCandidate | null> }
): Promise<ReloadSourceResult> {
  const issue = getIssue(issueId);
  if (!issue) return { ok: false, code: 404, error: "Not found" };
  // NOT-1934/NOT-1953: an external issue's tracker is never called by Dealer,
  // and an itsaplan issue's ticket text is never reloaded — a clean skip:
  // the issue returns unchanged, no fetch, no write, no reload event.
  // (Manual/agent issues keep the 400 below: they carry no linked ticket.)
  if (issue.source === "external" || issue.source === "itsaplan") {
    return { ok: true, issue };
  }
  if (issue.source !== "linear") {
    return { ok: false, code: 400, error: "Only Linear-sourced issues can be reloaded from Linear" };
  }
  if (!issue.externalId) {
    return { ok: false, code: 400, error: "Issue has no linked Linear ticket to reload from" };
  }
  const fastPath = reloadConflict(issue);
  if (fastPath) return { ok: false, code: 409, error: fastPath };

  const fetchLinearIssue = opts?.fetchLinearIssue ?? getLinearIssue;
  let candidate: LinearCandidate | null;
  try {
    candidate = await fetchLinearIssue(issue.externalId);
  } catch (err) {
    return { ok: false, code: 502, error: `Linear reload failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!candidate) {
    return { ok: false, code: 404, error: "Linear issue not found — it may have been deleted" };
  }

  // NOT-363: the same title convention as import (`<identifier>: <title>`);
  // the description mirrors import (trimmed, empty falls back to null) so a
  // reload and a fresh import of the same ticket agree field-for-field.
  const nextTitle = `${candidate.identifier}: ${candidate.title}`;
  const nextDescription = candidate.description?.trim() ? candidate.description : null;

  // A source refresh recompiles through the shared compiler — an
  // ambiguous/malformed refreshed description is a 400 with an actionable
  // message, never a silent half-parse and never a partial write.
  let nextAcceptanceCriteria: string | null;
  try {
    nextAcceptanceCriteria = compileExecutionContract(nextDescription).acceptanceCriteria;
  } catch (err) {
    if (err instanceof ExecutionContractError) {
      return { ok: false, code: 400, error: err.message };
    }
    throw err;
  }

  // NOT-1741: refreshed Linear text quoting a coordinator-local path fails
  // reload readiness with the same diagnostic as intake — a 400 naming the
  // offending substring and a portable replacement, writing nothing. The
  // Linear ticket text is never redacted or rewritten.
  const localPathOffense = coordinatorLocalPathOffenseInTaskText({
    title: nextTitle,
    description: nextDescription,
    acceptanceCriteria: nextAcceptanceCriteria,
  });
  if (localPathOffense) {
    return { ok: false, code: 400, error: formatCoordinatorLocalPathError(localPathOffense) };
  }

  const prevTitleDigest = digestTaskText(issue.title);
  const prevDescriptionDigest = digestTaskText(issue.description);

  // NOT-364: staged all-or-nothing attachment reconciliation, reusing the same
  // operation as import. Every hosted file downloads (and the refreshed
  // contract compiles) BEFORE the write transaction; staged bytes land on
  // content-addressed paths the live rows never reference, and the rows then
  // swap inside that transaction, so a failed reload preserves the old task
  // text AND the old attachment snapshot (old blob bytes stay verifiable).
  // Removed Linear files disappear from the pre-execution snapshot; their
  // blobs are pruned after a successful commit.
  const prevAttachments = listSourceAttachments(issueId);
  let staged: Awaited<ReturnType<typeof stageSourceAttachments>> | null = null;
  try {
    staged = await stageSourceAttachments(candidate.attachments);
  } catch (err) {
    if (err instanceof SourceAttachmentError) {
      return { ok: false, code: err.httpStatus, error: err.message };
    }
    throw err;
  }
  let nextAttachmentRecords;
  try {
    nextAttachmentRecords = storeStagedAttachments(issueId, staged);
  } finally {
    discardStaged(staged);
  }

  try {
    const updated = getDb().transaction((): Issue => {
      const fresh = getIssue(issueId);
      if (!fresh) throw Object.assign(new Error("Not found"), { code: 404 });
      const conflict = reloadConflict(fresh);
      if (conflict) throw Object.assign(new Error(conflict), { code: 409 });
      const now = new Date().toISOString();
      getDb()
        .prepare(
          `UPDATE issues SET title = @title, description = @description,
           acceptance_criteria = @acceptance_criteria, updated_at = @updated_at WHERE id = @id`
        )
        .run({
          id: issueId,
          title: nextTitle,
          description: nextDescription,
          acceptance_criteria: nextAcceptanceCriteria,
          updated_at: now,
        });
      replaceSourceAttachments(issueId, nextAttachmentRecords);
      appendWorkflowEvent({
        issueId,
        type: "issue.source_reloaded",
        actorType: "human",
        stage: fresh.status,
        payload: {
          source: "linear",
          externalId: fresh.externalId,
          externalLabel: fresh.externalLabel,
          prevTitleDigest,
          newTitleDigest: digestTaskText(nextTitle),
          prevDescriptionDigest,
          newDescriptionDigest: digestTaskText(nextDescription),
        },
      });
      const next = getIssue(issueId);
      if (!next) throw Object.assign(new Error("Not found"), { code: 404 });
      return next;
    })();
    // NOT-422: a parked reload swaps the live rows while the frozen snapshot
    // still references the old manifest — until a resume re-freezes, pruning
    // those blobs would strand the next materialization on missing bytes.
    // Retain anything the frozen snapshot still lists (a leftover is
    // retained-history, never a correctness issue); the pre-execution path has
    // no frozen snapshot, so it keeps pruning replaced/removed blobs.
    const liveRecords = getActiveWorkflowInstance(issueId)
      ? [...nextAttachmentRecords, ...(getTaskSnapshot(updated).sourceAttachments ?? [])]
      : nextAttachmentRecords;
    pruneDisusedBlobs(prevAttachments, liveRecords);
    return { ok: true, issue: updated };
  } catch (err) {
    // The staged bytes landed on content-addressed paths the old rows never
    // reference, so the prior snapshot is intact — drop the orphaned new
    // blobs before answering.
    pruneUncommittedBlobs(prevAttachments, nextAttachmentRecords);
    const code = (err as { code?: number }).code;
    const message = err instanceof Error ? err.message : String(err);
    if (code === 404 || code === 409) return { ok: false, code, error: message };
    throw err;
  }
}
