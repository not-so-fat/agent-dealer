// packages/server/src/coordinator/commands.ts
//
// The coordinator kernel's write path. Every command is one short SQLite transaction that
// records the validated issue transition, the workflow event(s), and exactly one next
// durable effect (a queued work item, a human action, or workflow completion) together —
// so a process crash at any point either applies the whole step or none of it, and a
// duplicate delivery is a no-op. The effect *work* itself runs elsewhere, through a leased
// worker whose structured result comes back into applyCompletion.
import fs from "node:fs";
import type {
  AgentProfile,
  CapacityAccountKey,
  ExecutionContractV1,
  HumanAction,
  HumanActionType,
  Issue,
  IssueStatus,
  Runtime,
  SourceAttachmentRecord,
  UpdateIssueInput,
  WorkflowEvent,
  WorkflowInstance,
  WorkflowEventType,
} from "@agent-dealer/shared";
import {
  canTransitionIssue,
  capacityAccountKey,
  EMBER_DEV_CAPACITY_KEY,
  ExecutionContractError,
  isCursorKeychainStuckOutput,
  resolveProfileModel,
  reviewerIneligibilityReason,
  runtimeAuthClassificationForLog,
  tryCompileContract,
} from "@agent-dealer/shared";
import { getDb } from "../db/index.js";
import {
  getIssue,
  incrementIssueRound,
  incrementIssueInfraAttempts,
  incrementIssueCiAttempts,
  resetIssueInfraAttempts,
  resetIssueCiAttempts,
  grantReviewRetry,
  transitionIssue,
  updateIssue,
  setIssueDeveloperAgentId,
  setIssueReviewerAgentId,
  setIssueOperatorPause,
  clearIssueOperatorPause,
  operatorPauseReasonForIssue,
  isOperatorPaused,
  type TransitionIssuePatch,
} from "../repository/issues.js";
import {
  appendWorkflowEvent,
  completeWorkflowInstance,
  getActiveWorkflowInstance,
  getWorkflowInstance,
  listWorkflowEventsForIssue,
  startWorkflowInstance,
  WorkflowAlreadyActiveError,
} from "../repository/workflow-events.js";
import {
  createHumanAction,
  findOpenHumanAction,
  getHumanAction,
  listHumanActionsForIssue,
  reopenHumanAction,
  resolveHumanAction,
  updateOpenHumanAction,
} from "../repository/human-actions.js";
import { pushLeaseToSha, readRemoteTip } from "../adapters/git-worktree.js";
import { ensureIssueRepoCheckout } from "../adapters/managed-repo.js";
import { reconcileFinding, resolveFindingsAbsentFromRound } from "../repository/findings.js";
import { demoteUnsupportedBlockingFindings, normalizeReviewerResult, type BlockingBasisContext } from "./reviewer-result.js";
import {
  coordinatorLocalPathOffenseInTaskText,
  formatCoordinatorLocalPathError,
} from "./coordinator-local-paths.js";
import { getAgent, listAgents, reviewerAssignmentError } from "../repository/agents.js";
import { activeRuntimeCap } from "../repository/runtime-availability.js";
import { resolveCapacityAvailability } from "../capacity/capacity-account.js";
import { availabilityBlocksRouting, isCapacityRecheckReason } from "../capacity/live-probe.js";
import { githubIssuesSync, invalidateMuseHealthCache, runtimeIssuesUncached } from "../adapters/agent-health.js";
import { checkAgentDeckHealth } from "../adapters/agent-deck.js";
import { checkAgentHealthyForRole } from "./admission.js";
import { recordMuseCapabilityOverride, type MuseCapabilityEvidence } from "../adapters/muse-capability.js";
import { createIssueArtifact, latestIssueArtifact } from "../repository/artifacts.js";
import { listSourceAttachments } from "../repository/source-attachments.js";
import {
  cancelWorkItem,
  enqueueWorkItem,
  finishWorkItem,
  getWorkItem,
  getWorkItemByIdempotencyKey,
  listWorkItemsForIssue,
  refreshHeartbeat,
  type WorkItem,
  type WorkItemKind,
} from "../repository/work-items.js";
import { completeSession, getActiveWorkerSessionForIssue, getWorkerSession, listWorkerSessionsForIssue } from "../repository/worker-sessions.js";
import { killRunProcess } from "../runners/spawn-cli.js";
import { buildProfileSnapshot, serializeProfileSnapshot } from "./profile-snapshot.js";
import { workerSessionPayload } from "./session-progress.js";
import { reasonForWorkerFailedEvent, readSpawnLogFailureText } from "./failure-reason.js";
import { classifyAttemptFailure, recordCausesForWorkerFailedEvent } from "./failure-cause.js";
import {
  REVIEWER_CORRECTED_VERDICT_PAYLOAD_KEY,
  REVIEWER_DECK_BOOTSTRAP_RETRY_PAYLOAD_KEY,
  REVIEWER_FAILOVER_FAILED_IDS_PAYLOAD_KEY,
  infraAttemptsRemain,
  isReviewerNotReviewedRoute,
  reviewerInfraReportReason,
  routeDeveloperOutcome,
  routeReviewerOutcome,
  runnerVersionBelowMinimum,
  runnerVersionBelowMinimumWaitReason,
  type DeveloperOutcome,
  type ReviewerFailoverContext,
  type ReviewerOutcome,
} from "./routing.js";
import type { ReviewerResult } from "./reviewer-result.js";
import { projectDeveloperRoute, projectReviewerRoute, type IssueProjection } from "./projection.js";
import {
  MERGE_CONFLICT_FILES_EVIDENCE_KEY,
  MERGE_FAILURE_EVIDENCE_KEY,
  MERGE_FAILURE_RESPONSE_OPTIONS,
  DEAD_BLOCKER_RESPONSE_OPTIONS,
  STALE_BASE_EVIDENCE_KEY,
  PUSH_DIVERGENCE_EVIDENCE_KEY,
  PUSH_DIVERGENCE_RESPONSE_OPTIONS,
  WORKTREE_BLOCKER_EVIDENCE_KEY,
  normalizeResolutionNote,
  parseHumanResolution,
  resolveHumanActionOutcome,
  type HumanResolution,
  type PushDivergenceEvidence,
} from "./human-resolution.js";
import {
  AUTH_TRANSIENT_RETRY_PAYLOAD_KEY,
  RUNTIME_AUTH_PARK_EVIDENCE_KEY,
  authProbeConfirmsFailure,
  defaultRemediationForRuntime,
  gateRuntimeAuthParkResume,
  parseRuntimeAuthParkEvidence,
  remediationFromProbe,
  type AuthFailureRouting,
} from "./runtime-auth-park.js";
import {
  AUTO_MERGE_INTENT,
  OPERATOR_VERIFICATION_INTENT,
  finalizeAutoMerge,
  hasHumanMergeChoiceOnDealerSyncHead,
  recordMergeApproval,
  resolveAutoMergeCwd,
  runHumanStaleBaseSync,
} from "./auto-merge.js";
import { triggerLinearPostMerge } from "./linear-merge-verify.js";
import {
  dismissHumanActionAsTerminalLeftover,
  dismissOpenHumanActionsForTerminalIssue,
  isTerminalExemptHumanAction,
} from "./terminal-human-actions.js";
import { latestUnboundRedFirstProofSessionId } from "./red-first.js";
import {
  conflictRepairSpent,
  parsePostSyncCiRepairMarker,
  postApprovalSyncBudget,
  prDiffPreservedBeyondBaseMerge,
  queueConflictRepairRound,
  type PostSyncCiRepairMarker,
} from "./merge-conflict-sync.js";
import {
  allowedMergeFailureChoicesForHold,
  isPureStaleBaseMergeFailureHold,
} from "./stale-base-merge-hold.js";
import {
  OPERATOR_VERIFICATION_ARTIFACT_KIND,
  OPERATOR_VERIFICATION_RESPONSE_OPTIONS,
  classifySnapshotCriteria,
  criteriaTextsFromActionEvidence,
  getOperatorCriteriaForIssue,
  snapshotAcceptanceCriteria,
  snapshotExecutionContract,
} from "./operator-criteria.js";
import { acceptanceCriteriaMentionScreenshots, redFirstGateApplies } from "./prompts.js";
import { checkExternalMerge, matchingDiscovery, type ExternalMergeCheck } from "./external-merge.js";
import {
  detectNonConvergence,
  formatNonConvergenceReason,
  reviewHistoryFromEvents,
  type NonConvergence,
} from "./non-convergence.js";
import { frozenStateFromEvents } from "./review-freeze.js";
import {
  capEscalationEvents,
  checksQueuedDeferralStartedAt,
  checksWaitDeferralStartedAt,
  deferLeasedWorkItemForBaseFetch,
  deferLeasedWorkItemForChecksPending,
  deferLeasedWorkItemForRunnerVersionBelowMinimum,
  formatCapEscalationReason,
  formatChecksWaitEscalationReason,
  usageCapDeferralStartedAt,
  type BaseFetchFailedOutcome,
  type ChecksPendingOutcome,
  type DeferralOutcome,
  type DeferWorkItemResult,
  type RunnerVersionBelowMinimumOutcome,
  type UsageCappedOutcome,
} from "./usage-cap-defer.js";
import {
  dequeueIssue,
  getQueuedEntryForIssue,
  markQueueEntryAdmitted,
} from "../repository/queue-entries.js";
import { fetchResumeLiveHeadSha } from "./resume-live-head.js";
import {
  createOperatorRound,
  getOperatorRoundForIssue,
  reserveOperatorReportReask,
  updateOperatorRound,
} from "../repository/operator-rounds.js";
import {
  evaluateOperatorHandoff,
  fileOperatorReplacement,
  finalizeOperatorRound,
  holdOperatorRoundTx,
  isOperatorRoundPayload,
  OPERATOR_FILING_INTENT,
  OPERATOR_ROUND_EVIDENCE_KEY,
  OPERATOR_ROUND_PAYLOAD_KEY,
  parseOperatorHoldEvidence,
  redactOperatorReport,
  redactSensitive,
} from "./operator-round.js";
import { getWorkflow } from "./workflows/registry.js";
import { DEV_REVIEWER_V1_VERSION } from "./workflows/dev-reviewer-v1.js";
import {
  assessEvidenceOnlyReview,
  EVIDENCE_ONLY_REVIEW_SWITCH,
  hasRenderedUiDeveloperSwitch,
  RENDERED_UI_CLAUDE_DEVELOPER_ID,
  RENDERED_UI_DEVELOPER_SWITCH_KEY,
  textIsVisualEvidenceBlockerText,
} from "./rendered-ui-routing.js";
import { evidenceAssessmentRecordsVisualNotRun, readVisualEvidenceHold } from "./reviewer-visual-evidence.js";
import { readLatestVisualQa } from "./visual-qa.js";

/** Default start template — resolved through the workflow registry (NOT-70). */
export const WORKFLOW_VERSION = getWorkflow(DEV_REVIEWER_V1_VERSION).version;

/** NOT-103 queue admission reads the same cap state as the coordinator deferral path. */
export { runtimeAvailability } from "../repository/runtime-availability.js";

/**
 * The frozen issue-level snapshot design §"Prepare task snapshot" requires: written once,
 * at workflow start, so a later edit to the issue (were an edit route to ever exist) can
 * never change what a queued or running session sees. Persisted as an artifact — the
 * developer prompt builder (NOT-61) reads this instead of live issue fields.
 */
export const TASK_SNAPSHOT_ARTIFACT_KIND = "task_snapshot";

export interface TaskSnapshotContent {
  title: string;
  description: string;
  acceptanceCriteria: string;
  repo: string;
  baseBranch: string;
  workflowVersion: string;
  /**
   * NOT-306: the execution contract frozen at workflow start, alongside the
   * source description it was compiled from. Later source edits never alter an
   * active workflow — only an allowed parked re-freeze (NOT-185) writes a new
   * snapshot. Null for legacy/contract-free issues.
   */
  executionContract: ExecutionContractV1 | null;
  /**
   * NOT-364: the Linear source-attachment manifest frozen at workflow start,
   * read from the durable `issue_source_attachments` rows. A later Linear
   * edit (or reload) cannot silently change the inputs a queued or running
   * session sees — only a pre-execution reload replaces the rows, and the
   * next admission freezes the new manifest. Absent on legacy snapshots.
   */
  sourceAttachments?: SourceAttachmentRecord[];
}

/** Reads the frozen snapshot back; falls back to live issue fields for an item queued before NOT-61. */
export function getTaskSnapshot(issue: Issue): TaskSnapshotContent {
  const artifact = latestIssueArtifact(issue.id, TASK_SNAPSHOT_ARTIFACT_KIND);
  if (artifact?.contentJson) {
    try {
      const parsed = JSON.parse(artifact.contentJson) as TaskSnapshotContent;
      // Snapshots frozen before NOT-306 carry no contract — derive it from the
      // frozen source description so old workflows still render what they ran.
      if (parsed.executionContract === undefined) {
        return {
          ...parsed,
          executionContract: tryCompileContract(parsed.description),
          // NOT-364: pre-attachment snapshots carry no manifest — empty, not live
          // rows, so a running workflow never gains inputs mid-flight.
          sourceAttachments: parsed.sourceAttachments ?? [],
        };
      }
      // NOT-364: pre-attachment snapshots carry no manifest — same rule.
      if (parsed.sourceAttachments === undefined) {
        return { ...parsed, sourceAttachments: [] };
      }
      return parsed;
    } catch {
      // fall through to the live-field fallback below
    }
  }
  return {
    title: issue.title,
    description: issue.description ?? "",
    acceptanceCriteria: issue.acceptanceCriteria ?? "",
    repo: issue.repo,
    baseBranch: issue.baseBranch,
    workflowVersion: WORKFLOW_VERSION,
    executionContract: tryCompileContract(issue.description),
    // Live-field fallback is pre-freeze by definition (no workflow owns a
    // snapshot yet) — current rows are exactly what the freeze would capture.
    sourceAttachments: listSourceAttachments(issue.id),
  };
}

/**
 * NOT-185: an issue parked at `attempts_exhausted` may be re-scoped (PATCH) before it is
 * retried. True only while the workflow is active, the issue is `needs_human` with that
 * action open, and no work item is pending or leased — so no session can be reading the
 * snapshot an edit would supersede.
 *
 * NOT-358: the same parked-edit surface covers an open `policy_escalation` (e.g. after a
 * developer budget failure) so the owner can swap the developer and/or reviewer agent
 * profile and resume in the same worktree instead of recreating the issue.
 *
 * NOT-422: an open `product_scope_decision` on an active workflow is contract-editable
 * the same way — title/description/acceptance-criteria only (no agent swap, see
 * `parkedEditableFields`) — so the operator can adopt an amended contract and resume
 * without aborting. A running session is checked separately by `applyParkedEdit` and
 * the PATCH guard, which fail closed with 409.
 */
export function canEditParkedIssue(issue: Issue): boolean {
  if (issue.status !== "needs_human") return false;
  if (!getActiveWorkflowInstance(issue.id)) return false;
  if (
    !findOpenHumanAction(issue.id, "attempts_exhausted") &&
    !findOpenHumanAction(issue.id, "policy_escalation") &&
    !findOpenHumanAction(issue.id, "product_scope_decision")
  ) {
    return false;
  }
  return !listWorkItemsForIssue(issue.id).some((w) => w.status === "pending" || w.status === "leased");
}

/**
 * NOT-358: the usage-cap wait a parked-for-human command can interrupt —
 * a `pending` work item deferred behind an availability window (`deferWorkItem` records
 * the window as its error). Null when the issue has no such wait.
 */
export interface IssueCapWait {
  kind: "usage_capped";
  until: string;
  reason: string;
}

function parkableWaitFor(item: WorkItem): IssueCapWait | null {
  if (item.status !== "pending" || !item.errorJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(item.errorJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { kind, until, reason } = parsed as Record<string, unknown>;
  if (kind !== "usage_capped") return null;
  if (typeof until !== "string" || !until || typeof reason !== "string" || !reason) return null;
  return { kind, until, reason };
}

/** First usage-cap wait on the issue, if any. */
export function capWaitForIssue(issueId: string): IssueCapWait | null {
  for (const item of listWorkItemsForIssue(issueId)) {
    const wait = parkableWaitFor(item);
    if (wait) return wait;
  }
  // NOT-1257: an in-flight cap with no fallback parks immediately — the deferred
  // item is finished, so the wait survives only on the open park action's evidence.
  // The detail API reads the same wait either way, with no idle active status.
  for (const action of listHumanActionsForIssue(issueId)) {
    if (action.status !== "open" || action.actionType !== "policy_escalation" || !action.evidenceJson) continue;
    try {
      const evidence = JSON.parse(action.evidenceJson) as { usageCap?: { until?: unknown; reason?: unknown } };
      const cap = evidence.usageCap;
      if (cap && typeof cap.until === "string" && cap.until && typeof cap.reason === "string" && cap.reason) {
        return { kind: "usage_capped", until: cap.until, reason: cap.reason };
      }
    } catch {
      // unreadable evidence is not a wait
    }
  }
  return null;
}

/**
 * NOT-185: the only fields a parked edit may touch. Re-scoping (title/description/
 * criteria) re-freezes the task snapshot on retry; agent profiles re-freeze on the
 * resumed round's profile snapshot (NOT-358). Repo, base branch, review budget and
 * autoMerge stay as the running workflow saw them.
 */
export const PARKED_EDITABLE_FIELDS: ReadonlySet<string> = new Set([
  "title",
  "description",
  "acceptanceCriteria",
  "developerAgentId",
  "reviewerAgentId",
]);

/**
 * NOT-422: the task-text subset of `PARKED_EDITABLE_FIELDS`. A product-scope pause
 * adopts an amended contract only — repository, agents, policy, rounds, PR, branch
 * and worktree all stay exactly as the running workflow saw them, so an agent swap
 * at that park is a 409, not a silent accept.
 */
export const PARKED_TASK_EDITABLE_FIELDS: ReadonlySet<string> = new Set([
  "title",
  "description",
  "acceptanceCriteria",
]);

/**
 * NOT-422: which parked-edit fields the issue's open actions allow. An open
 * `attempts_exhausted` or `policy_escalation` keeps the full re-scope-plus-swap
 * surface; a pure `product_scope_decision` park (neither of those open) allows
 * the task-text subset only.
 */
export function parkedEditableFields(issueId: string): ReadonlySet<string> {
  if (
    findOpenHumanAction(issueId, "attempts_exhausted") ||
    findOpenHumanAction(issueId, "policy_escalation")
  ) {
    return PARKED_EDITABLE_FIELDS;
  }
  return PARKED_TASK_EDITABLE_FIELDS;
}

/** Human-readable field list for the parked-edit 409, matching the allowed set. */
export function parkedEditableFieldsLabel(issueId: string): string {
  return parkedEditableFields(issueId) === PARKED_EDITABLE_FIELDS
    ? "title, description, acceptanceCriteria, developerAgentId and reviewerAgentId"
    : "title, description and acceptanceCriteria";
}

export type ParkedEditResult = { ok: true; issue: Issue } | { ok: false; code: number; error: string };

/**
 * NOT-358: applies a parked-issue edit (re-scope and/or agent swap) as one short
 * transaction: guard re-check + agent-profile existence + row write + `issue.reassigned`
 * audit. The guard re-reads the row so an edit that races a resume fails closed with
 * 409 instead of landing on a live snapshot. A swap keeps the worktree, branch,
 * `currentRound` and `maxReviewRounds` — `updateIssue` never touches those — and the
 * next resume freezes the new profile into its work item payload.
 */
export function applyParkedEdit(issueId: string, patch: UpdateIssueInput): ParkedEditResult {
  try {
    return getDb().transaction((): ParkedEditResult => {
      const fresh = getIssue(issueId);
      if (!fresh) return { ok: false, code: 404, error: "Issue not found" };
      if (getActiveWorkerSessionForIssue(issueId)) {
        return { ok: false, code: 409, error: "Cannot edit an issue with an actively running session" };
      }
      if (!getActiveWorkflowInstance(issueId) || !canEditParkedIssue(fresh)) {
        return { ok: false, code: 409, error: "Cannot edit an issue with an active workflow" };
      }
      const allowed = parkedEditableFields(issueId);
      const blocked = Object.keys(patch).filter((k) => !allowed.has(k));
      if (blocked.length > 0) {
        return {
          ok: false,
          code: 409,
          error: `Only ${parkedEditableFieldsLabel(issueId)} can be edited while parked (got: ${blocked.join(", ")})`,
        };
      }
      const developerId = patch.developerAgentId;
      if (developerId !== undefined && !getAgent(developerId)) {
        return { ok: false, code: 400, error: `Unknown agent profile: ${developerId}` };
      }
      // A parked agent swap obeys the same reviewer rule as create/pre-start
      // edits — a reviewer that cannot review is a 400 naming the agent and why.
      const nextReviewerId = patch.reviewerAgentId;
      if (nextReviewerId !== undefined) {
        const assignmentError = reviewerAssignmentError(nextReviewerId);
        if (assignmentError) {
          return { ok: false, code: 400, error: assignmentError };
        }
      }
      const next = updateIssue(issueId, patch);
      // NOT-217/NOT-240: durable configuration audit — only when an execution input
      // actually changed, comparing against the freshly read row so a concurrent edit
      // is attributed exactly.
      if (
        fresh.repo !== next.repo ||
        fresh.developerAgentId !== next.developerAgentId ||
        fresh.reviewerAgentId !== next.reviewerAgentId
      ) {
        appendWorkflowEvent({
          issueId,
          type: "issue.reassigned",
          actorType: "human",
          stage: next.status,
          payload: {
            fromRepo: fresh.repo,
            toRepo: next.repo,
            fromDeveloperAgentId: fresh.developerAgentId,
            toDeveloperAgentId: next.developerAgentId,
            fromReviewerAgentId: fresh.reviewerAgentId,
            toReviewerAgentId: next.reviewerAgentId,
          },
        });
      }
      return { ok: true, issue: next };
    })();
  } catch (err) {
    // NOT-306: a contract edit that turns ambiguous/malformed is a 400.
    if (err instanceof ExecutionContractError) {
      return { ok: false, code: 400, error: err.message };
    }
    throw err;
  }
}

/**
 * NOT-490: whether the auto-merge policy may still change. It is read exactly once per
 * approval — inside the reviewer-completion transaction (`applyReviewer`) — so it stays
 * editable until that routing commits: queued/pre-start `ready`, the live
 * `developing`/`reviewing`/`repairing` rounds, and a resumable `needs_human` park.
 * Approval lands the issue in `final_review` (a `final_review` action, or the
 * system-owned auto-merge park); the finalizer may then park at an operator-verification
 * gate or a merge-failure escalation — all mean the merge decision is already committed.
 */
export interface AutoMergePolicyEditability {
  editable: boolean;
  /** Why the policy is read-only; null while editable. */
  reason: string | null;
}

export function autoMergePolicyEditability(issue: Issue): AutoMergePolicyEditability {
  switch (issue.status) {
    case "ready":
      return { editable: true, reason: null };
    case "developing":
    case "reviewing":
    case "repairing":
      return getActiveWorkflowInstance(issue.id)
        ? { editable: true, reason: null }
        : { editable: false, reason: "No active workflow is running for this issue." };
    case "needs_human": {
      const open = listHumanActionsForIssue(issue.id).filter((a) => a.status === "open");
      // The operator-verification gate runs after approval routing: resolving it continues
      // the already-committed merge path, so the policy is locked while it is open.
      if (
        issue.currentIntent === OPERATOR_VERIFICATION_INTENT ||
        open.some((a) => a.actionType === "operator_verification")
      ) {
        return {
          editable: false,
          reason:
            "The reviewer approved and the merge decision is committed — it waits only on operator verification.",
        };
      }
      // Merge-failure parks, including the no-head operator-verification escalation.
      if (open.some((a) => a.actionType === "policy_escalation" && isMergeFailureAction(a))) {
        return {
          editable: false,
          reason: "The reviewer approved and the merge was already attempted — use the merge-failure action instead.",
        };
      }
      return { editable: true, reason: null };
    }
    case "final_review":
      return {
        editable: false,
        reason:
          issue.currentOwner === "system" && issue.currentIntent === AUTO_MERGE_INTENT
            ? "The reviewer approved and auto-merge is already in flight."
            : "The reviewer approved and the merge decision is committed — use Merge on the final review action.",
      };
    case "done":
    case "closed":
      return { editable: false, reason: `The issue is ${issue.status}.` };
  }
}

export type AutoMergePolicyResult =
  | { ok: true; issue: Issue; changed: boolean }
  | { ok: false; code: number; error: string };

/**
 * NOT-490: an `autoMerge`-only update — the one input that may change during a live
 * round, because nothing reads it until approved-review routing. Guard re-check, row
 * write and audit run in one SQLite transaction, which serializes against the
 * reviewer-completion transaction: an update committed first is the value
 * `applyReviewer` routes on; a reviewer decision committed first moves the issue to
 * `final_review` and this answers 409, so one approval can never yield both an
 * auto-merge and a `final_review` action. Queue entry, frozen snapshot, agents,
 * budgets, branch and PR are untouched (`updateIssue` writes only the policy column
 * here). A real change appends one `issue.reassigned` event with before/after values
 * and the actor; a no-op appends nothing.
 */
export function applyAutoMergePolicyUpdate(
  issueId: string,
  autoMerge: boolean,
  actor: string
): AutoMergePolicyResult {
  return getDb().transaction((): AutoMergePolicyResult => {
    const fresh = getIssue(issueId);
    if (!fresh) return { ok: false, code: 404, error: "Not found" };
    const editability = autoMergePolicyEditability(fresh);
    if (!editability.editable) {
      return { ok: false, code: 409, error: `Auto-merge can no longer be changed: ${editability.reason}` };
    }
    if (fresh.autoMerge === autoMerge) return { ok: true, issue: fresh, changed: false };
    const next = updateIssue(issueId, { autoMerge });
    appendWorkflowEvent({
      issueId,
      workflowInstanceId: getActiveWorkflowInstance(issueId)?.id ?? null,
      type: "issue.reassigned",
      actorType: "human",
      stage: next.status,
      round: next.currentRound,
      payload: { fromAutoMerge: fresh.autoMerge, toAutoMerge: next.autoMerge, actor },
    });
    return { ok: true, issue: next, changed: true };
  })();
}

/**
 * Stable identity-plus-bytes key for one attachment manifest entry. blobPath is
 * excluded: it is content-addressed from the compared fields under an
 * environment-local root, so it must never count as a task change.
 */
function attachmentDiffKey(r: SourceAttachmentRecord): string {
  return JSON.stringify({
    linearAttachmentId: r.linearAttachmentId,
    kind: r.kind,
    title: r.title,
    safeFileName: r.safeFileName ?? null,
    contentType: r.contentType ?? null,
    sizeBytes: r.sizeBytes ?? null,
    sha256: r.sha256 ?? null,
    url: r.url,
    subtitle: r.subtitle ?? null,
    source: r.source ?? null,
  });
}

/**
 * Live-vs-frozen task diff behind both the resume re-freeze and the Issue Detail
 * pending-snapshot notice: the fields a resume would re-freeze (empty = in sync).
 * Read-only — freezing stays with `refreshTaskSnapshotIfEdited` below.
 */
export function diffTaskSnapshotFromLive(issue: Issue): string[] {
  const frozen = getTaskSnapshot(issue);
  const liveContract = tryCompileContract(issue.description);
  const changed: string[] = [];
  if (frozen.title !== issue.title) changed.push("title");
  if (frozen.description !== (issue.description ?? "")) changed.push("description");
  if (frozen.acceptanceCriteria !== (issue.acceptanceCriteria ?? "")) changed.push("acceptanceCriteria");
  if (JSON.stringify(frozen.executionContract ?? null) !== JSON.stringify(liveContract ?? null)) {
    changed.push("executionContract");
  }
  // NOT-422: a parked Linear reload can swap the attachment rows without
  // touching the text. Without this, an attachment-only change never
  // re-freezes on resume — the next round keeps the stale manifest (and its
  // pruned blobs) and the amended inputs are never shown as pending.
  const frozenManifest = (frozen.sourceAttachments ?? []).map(attachmentDiffKey).sort();
  const liveManifest = listSourceAttachments(issue.id).map(attachmentDiffKey).sort();
  if (JSON.stringify(frozenManifest) !== JSON.stringify(liveManifest)) {
    changed.push("sourceAttachments");
  }
  return changed;
}

/**
 * Re-freezes the snapshot when the operator edited title/description/criteria,
 * the attachment manifest (or the contract compiled from the description);
 * returns the changed fields (empty = no-op). Source and compiled contract
 * always re-freeze atomically — one artifact write carries both, so they can
 * never diverge.
 */
function refreshTaskSnapshotIfEdited(issue: Issue): string[] {
  const changed = diffTaskSnapshotFromLive(issue);
  if (changed.length > 0) freezeTaskSnapshot(issue);
  return changed;
}

function freezeTaskSnapshot(issue: Issue): void {
  createIssueArtifact({
    issueId: issue.id,
    kind: TASK_SNAPSHOT_ARTIFACT_KIND,
    author: "system",
    content: {
      title: issue.title,
      description: issue.description ?? "",
      acceptanceCriteria: issue.acceptanceCriteria ?? "",
      repo: issue.repo,
      baseBranch: issue.baseBranch,
      workflowVersion: WORKFLOW_VERSION,
      executionContract: tryCompileContract(issue.description),
      // NOT-364: freeze the attachment manifest with the text — later Linear
      // edits cannot silently change the inputs repair rounds see.
      sourceAttachments: listSourceAttachments(issue.id),
    } satisfies TaskSnapshotContent,
  });
}

/**
 * Freeze the role's execution profile at the moment the work item is enqueued (NOT-60):
 * an edit to the agent profile after this — even before a dispatcher claims the item —
 * never changes the eventual session. The worker loop consumes this off the payload and
 * only falls back to a live resolve for a legacy item queued before snapshots were carried.
 */
/**
 * NOT-333: shared with recovery's stranded-reviewer re-enqueue so a recovered round
 * carries the same frozen profile as a normally routed one.
 */
export function queuedProfileSnapshot(issue: Issue, kind: WorkItemKind): string | null {
  const agentId = kind === "developer" ? issue.developerAgentId : issue.reviewerAgentId;
  const agent = agentId ? getAgent(agentId) : null;
  return agent ? serializeProfileSnapshot(buildProfileSnapshot(agent, kind)) : null;
}

export type StartResult =
  | { ok: true; instance: WorkflowInstance; workItem: WorkItem }
  | { ok: false; code: number; error: string };

const REQUIRED_FIELDS: Array<[keyof Issue, string]> = [
  ["title", "title"],
  ["repo", "repo"],
  ["developerAgentId", "developer profile"],
  ["reviewerAgentId", "reviewer profile"],
];

export class StartPreconditionError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
  }
}

export interface IssueReadiness {
  ok: boolean;
  missing: string[];
}

/**
 * Pure readiness check reused by startWorkflowCore's hard precondition (throws below)
 * and by GET /api/issues/:id's read-only `readiness` field, so "what makes an issue
 * startable" has exactly one definition instead of drifting between the write and
 * read paths.
 */
export function checkIssueReadiness(issue: Issue): IssueReadiness {
  const missing: string[] = [];
  for (const [field, label] of REQUIRED_FIELDS) {
    const value = issue[field];
    if (value === null || value === undefined || String(value).trim() === "") {
      missing.push(label);
    }
  }
  if (!issue.acceptanceCriteria || !issue.acceptanceCriteria.trim()) {
    missing.push("acceptance criteria");
  }
  // NOT-1741: task text quoting this coordinator's home or Dealer data
  // directory can never become a self-contained prompt (the spawn-time
  // `assertSelfContainedPrompt` guard, NOT-1452). Fail readiness here — at
  // start/admission, before any developer attempt is dispatched or infra
  // budget spent — with the offending substring and a portable replacement.
  // The stored ticket text is preserved verbatim; nothing is redacted.
  const localPathOffense = coordinatorLocalPathOffenseInTaskText(issue);
  if (localPathOffense) {
    missing.push(formatCoordinatorLocalPathError(localPathOffense));
  }
  return { ok: missing.length === 0, missing };
}

/**
 * Close a stale pre-start `product_scope_decision` that was opened when acceptance criteria
 * were missing, then later filled in (PATCH / resolve-by-start). Shared by Manual Start,
 * admission, and any other startWorkflowCore caller so a gate never stays open beside a
 * running workflow (resolving it later would enqueue a second developer work item).
 */
function clearStaleProductScopeDecision(issue: Issue): void {
  const openScopeDecision = findOpenHumanAction(issue.id, "product_scope_decision");
  if (!openScopeDecision) return;
  resolveHumanAction(openScopeDecision.id, "system", { choice: "resume" });
  appendWorkflowEvent({
    issueId: issue.id,
    type: "human_action.resolved",
    actorType: "system",
    stage: issue.status,
    payload: { actionType: "product_scope_decision", choice: "resume" },
  });
}

/**
 * A bare 409 for "already running" is a dead end for a caller (the UI hides Start in this
 * state, but the CLI/API do not) — if a human action is already open, name it so the
 * operator resolves that instead of retrying Start against the same active instance.
 * Shared by startWorkflowCore and the admission-gated Start entry point.
 */
export function activeWorkflowConflictMessage(issueId: string): string {
  const openAction = listHumanActionsForIssue(issueId).find((a) => a.status === "open");
  return openAction
    ? `Issue already has an active workflow — resolve the open ${openAction.actionType} first (POST /api/human-actions/${openAction.id}/resolve): ${openAction.question}`
    : "Issue already has an active workflow";
}

/**
 * The instance + `workflow.started` event + issue transition + round-1 developer work item,
 * all as unconditional writes. Throws on any precondition failure so a caller that runs this
 * inside its own transaction (see resolveHumanActionAndAdvance / admitNext) rolls the whole
 * step back. Must be called within a transaction.
 *
 * Exported for NOT-103 admission — callers must already have verified readiness so they
 * never open a `product_scope_decision` (that path lives only on startWorkflow). Opening
 * the gate stays on startWorkflow; clearing a stale gate after AC lands lives here so
 * admitNext cannot leave it dangling.
 */
export function startWorkflowCore(
  issueId: string,
  opts?: { scopeDecisionNote?: string }
): { instance: WorkflowInstance; workItem: WorkItem } {
  const issue = getIssue(issueId);
  if (!issue) throw new StartPreconditionError(404, "Issue not found");
  if (issue.status !== "ready" && issue.status !== "needs_human") {
    throw new StartPreconditionError(409, `Issue is ${issue.status} — not startable`);
  }
  if (getActiveWorkflowInstance(issueId)) {
    throw new StartPreconditionError(409, activeWorkflowConflictMessage(issueId));
  }
  // NOT-1780: an operator hold is checked here, inside the start transaction,
  // so admission and a park can never both succeed — whichever commits first
  // wins, and the loser refuses without a partial write.
  const pauseReason = operatorPauseReasonForIssue(issue);
  if (pauseReason !== null) {
    throw new StartPreconditionError(409, `Issue is paused by the operator: ${pauseReason}`);
  }
  const readiness = checkIssueReadiness(issue);
  if (!readiness.ok) {
    throw new StartPreconditionError(400, `Missing required field(s): ${readiness.missing.join(", ")}`);
  }

  // Criteria were added since a pre-start gate opened — close it in the same txn as start.
  clearStaleProductScopeDecision(issue);

  const template = getWorkflow(WORKFLOW_VERSION);
  const instance = startWorkflowInstance(issueId, template.version);
  freezeTaskSnapshot(issue);
  appendWorkflowEvent({
    issueId,
    workflowInstanceId: instance.id,
    type: "workflow.started",
    actorType: "system",
    stage: issue.status,
    round: 1,
  });
  transitionIssue(issueId, "developing", {
    currentOwner: "developer",
    currentIntent: "Developer implementing round 1",
  });
  const workItem = enqueueWorkItem({
    issueId,
    workflowInstanceId: instance.id,
    kind: "developer",
    round: 1,
    payload: {
      profileSnapshot: queuedProfileSnapshot(issue, "developer"),
      // NOT-272: carry the scope decision only on this first round's payload — later
      // rounds never see it (the prompt reads it from here, not from the DB).
      ...(opts?.scopeDecisionNote ? { scopeDecisionNote: opts.scopeDecisionNote } : {}),
    },
    idempotencyKey: `${instance.id}:developer:1`,
  });
  // NOT-103: every successful start is a force-admit — keep queue state in sync whether
  // the caller was startWorkflow, admitNext, or product_scope_decision resolve.
  markQueueEntryAdmitted(issueId);
  return { instance, workItem };
}

/**
 * Starts the issue's one `dev_reviewer_v1` workflow in a single transaction, with **no
 * admission gate**. NOT-118 removed the route that called this: every operator/agent entry
 * point now goes through `startIssueViaQueue` (admission), so this is the internal
 * force-start used by human-action resume-shaped paths and by tests.
 *
 * A second call while an instance is active is **rejected with 409** (not a resume-by-id —
 * callers must not assume the PRD §8 "returns its active instance" behaviour until the API
 * layer adds it). Missing acceptance criteria is a plain precondition failure: the pre-start
 * `product_scope_decision` gate is gone (NOT-118 — an under-specified issue waits in the
 * queue with a wait reason instead of opening a human action nobody asked for).
 */
export function startWorkflow(issueId: string): StartResult {
  const issue = getIssue(issueId);
  if (!issue) return { ok: false, code: 404, error: "Issue not found" };

  // Refuse before enqueueing a developer round when `gh` cannot open the draft PR —
  // that path otherwise burns a full agent session and lands as adapter_failure.
  const preStart = (issue.status === "ready" || issue.status === "needs_human") && !getActiveWorkflowInstance(issueId);
  if (preStart) {
    const ghIssues = githubIssuesSync();
    if (ghIssues.length > 0) {
      return { ok: false, code: 409, error: ghIssues[0]!.message };
    }
  }

  try {
    // Stale product_scope_decision cleanup lives in startWorkflowCore so admitNext shares it.
    const result = getDb().transaction(() => startWorkflowCore(issueId))();
    return { ok: true, ...result };
  } catch (err) {
    if (err instanceof StartPreconditionError) return { ok: false, code: err.code, error: err.message };
    if (err instanceof WorkflowAlreadyActiveError) return { ok: false, code: 409, error: err.message };
    throw err;
  }
}

export type ApplyResult =
  | {
      applied: true;
      issueStatus: Issue["status"];
      nextWorkItemId: string | null;
      humanActionId: string | null;
      instanceCompleted: boolean;
      /** Set when auto-merge completed successfully — caller may fire reflect. */
      triggerReflect?: boolean;
      /** Internal: routing parked for auto-merge; applyCompletion finalizes outside the txn. */
      pendingAutoMerge?: boolean;
      /** NOT-961: the operator round's report was accepted; applyCompletion files its
       * follow-ups and hands the validated head to the merge policy outside the txn. */
      pendingOperatorFinalize?: boolean;
    }
  | { applied: false; reason: "already_terminal" | "lease_lost" | "no_active_instance" | "not_found" };

/**
 * Applies a leased effect's structured completion in one transaction: the item is
 * CAS-marked `done` (fenced on `leaseToken` — the ONLY path to a terminal state), then the
 * routing decision is projected onto the issue, the workflow events appended, and exactly
 * one next effect created. If the CAS matches nothing — a duplicate delivery, or a slow
 * worker whose lease was reclaimed and re-run — nothing is applied.
 *
 * When the issue opted into auto-merge and the reviewer approved, a second step runs
 * *after* the transaction (so `gh` never holds the write lock): merge the PR, then mark
 * done or escalate on failure (NOT-102).
 */
export async function applyCompletion(
  workItemId: string,
  leaseToken: string,
  outcome: DeveloperOutcome | ReviewerOutcome
): Promise<ApplyResult> {
  if (outcome.kind === "usage_capped") {
    return applyUsageCapCompletion(workItemId, leaseToken, outcome);
  }
  // NOT-197: the start never happened (no branch, no
  // spawn), so the work item waits for the network instead of spending an attempt.
  if (outcome.kind === "base_fetch_failed") {
    return applyBaseFetchDeferralCompletion(workItemId, leaseToken, outcome);
  }
  // NOT-311: CI still queued/running (or not yet registered) at the poll timeout —
  // the session ended cleanly, so the item waits on backoff and re-polls instead of
  // spending an infra attempt. Past the wait ceiling this escalates to a human.
  if (outcome.kind === "checks_pending") {
    return applyChecksPendingCompletion(workItemId, leaseToken, outcome);
  }
  // Runner rollout transient: the submit was rejected as unschedulable only
  // because every live node is below the minimum Runner version. Keep the
  // issue queued and retry the same submit on backoff — no needs_human, no
  // infra attempt — instead of the NOT-1414 unschedulable hold, which still
  // applies to every other unschedulable reason. Checked before auth /
  // reviewer-failover probing: no session ran, and no other profile changes
  // which nodes exist.
  if (outcome.kind === "session_failed" && outcome.reason) {
    const belowMinimum = runnerVersionBelowMinimum(outcome.reason);
    const waitReason = belowMinimum ? runnerVersionBelowMinimumWaitReason(outcome.reason) : null;
    if (belowMinimum && waitReason) {
      return applyRunnerVersionBelowMinimumCompletion(workItemId, leaseToken, {
        kind: "runner_version_below_minimum",
        reason: waitReason,
        minimumVersion: belowMinimum.minimumVersion,
        evidence: outcome.reason,
      });
    }
  }
  // NOT-354: the PR conflicts with its base, so CI will never start. The effect
  // already ran the base sync; this re-polls the synced head, queues the one
  // conflict-repair round, or escalates once — never a "Waiting for CI" deferral.
  // NOT-961: the operator round never queues a second (conflict) repair round — a
  // base conflict on its head holds for a human instead.
  if (
    (outcome.kind === "checks_conflicting" || outcome.kind === "base_conflict") &&
    isOperatorRoundPayload(getWorkItem(workItemId)?.payloadJson)
  ) {
    return applyOperatorConflictHold(workItemId, leaseToken, outcome);
  }
  if (outcome.kind === "checks_conflicting") {
    return applyChecksConflictCompletion(workItemId, leaseToken, outcome);
  }
  // NOT-355: the pre-publish probe found a base conflict before anything was pushed.
  // Queue the one conflict-repair round (needs the lease), or escalate once.
  if (outcome.kind === "base_conflict") {
    return applyBaseConflictCompletion(workItemId, leaseToken, outcome);
  }

  // NOT-368: classify + live-probe outside the write txn (network/CLI must never hold
  // the SQLite lock). Developer and reviewer session deaths both participate — medium /
  // unattributed keep today's infra-retry path inside the role's route function.
  let authFailure: AuthFailureRouting | undefined;
  const authKind = getWorkItem(workItemId)?.kind;
  if (
    (outcome.kind === "session_failed" || outcome.kind === "timed_out") &&
    (authKind === "developer" || authKind === "reviewer")
  ) {
    try {
      authFailure = await prepareAuthFailureRouting(workItemId, {
        kind: outcome.kind,
        reason: "reason" in outcome ? outcome.reason : undefined,
        logPath: "logPath" in outcome ? outcome.logPath : undefined,
      });
    } catch (err) {
      console.error("[coordinator] prepareAuthFailureRouting", workItemId, err);
      authFailure = undefined;
    }
  }

  // NOT-1714: a reviewer infrastructure failure (auth death, crashed/timed-out
  // session, Deck preflight/bootstrap failure, unreadable verdict) refreshes
  // reviewer health outside the write txn and offers routing the next healthy
  // independent reviewer, so the retry dispatches to them at the same head
  // and round instead of re-asking the failed profile. A publish failure is
  // GitHub-side (not profile-side) and a valid verdict is a completed review;
  // neither prepares a failover.
  let reviewerFailover: ReviewerFailoverContext | undefined;
  if (
    authKind === "reviewer" &&
    (outcome.kind === "session_failed" ||
      outcome.kind === "deck_failure" ||
      (outcome.kind === "verdict" && reviewerInfraReportReason(outcome.result) !== null))
  ) {
    try {
      reviewerFailover = await prepareReviewerFailover(workItemId, leaseToken);
    } catch (err) {
      console.error("[coordinator] prepareReviewerFailover", workItemId, err);
      reviewerFailover = undefined;
    }
  }

  // NOT-1534: a post-sync CI-repair round that handed off cleanly — compare
  // the repaired work with the approved change accounting for the base merge,
  // outside the write txn (real git reads). Preserved means the approval
  // carries onto the repaired head with no re-review; anything else (beyond-
  // merge changes, unreadable objects) takes the normal re-review route. The
  // handoff itself already required green checks on this exact head.
  let postSyncPreserved: PostSyncCiRepairMarker | null = null;
  if (outcome.kind === "clean_handoff" && authKind === "developer") {
    const itemNow = getWorkItem(workItemId);
    const marker = itemNow ? parsePostSyncCiRepairMarker(itemNow.payloadJson) : null;
    if (marker && itemNow) {
      const issueNow = getIssue(itemNow.issueId);
      const cwd = issueNow ? resolveAutoMergeCwd(issueNow.repo) : null;
      if (cwd?.ok) {
        const preserved = await prDiffPreservedBeyondBaseMerge({
          cwd: cwd.cwd,
          approvedHeadSha: marker.approvedHeadSha,
          syncedHeadSha: marker.syncedHeadSha,
          repairedHeadSha: outcome.headSha,
        }).catch(() => false);
        if (preserved) postSyncPreserved = marker;
      }
    }
  }

  const routed = getDb().transaction((): ApplyResult => {
    const before = getWorkItem(workItemId);
    if (!before) return { applied: false, reason: "not_found" };
    if (before.status === "done" || before.status === "dead" || before.status === "cancelled") {
      return { applied: false, reason: "already_terminal" };
    }

    const issue = getIssue(before.issueId);
    if (!issue) return { applied: false, reason: "not_found" };
    const instance = getActiveWorkflowInstance(before.issueId);
    if (!instance || instance.id !== before.workflowInstanceId) {
      return { applied: false, reason: "no_active_instance" };
    }

    const item = finishWorkItem(workItemId, leaseToken, { status: "done", result: outcome });
    if (!item) return { applied: false, reason: "lease_lost" };

    return routeAppliedOutcome(issue, instance, item, outcome, authFailure, postSyncPreserved, reviewerFailover);
  })();

  if (routed.applied && routed.pendingAutoMerge) {
    // Await async `gh` merge outside the routing txn — never block the event loop with spawnSync.
    return finalizeAutoMerge(getWorkItem(workItemId)!.issueId);
  }
  if (routed.applied && routed.pendingOperatorFinalize) {
    // NOT-961: follow-up intake (possibly Linear) and the guarded merge run outside the txn.
    return finalizeOperatorRound(getWorkItem(workItemId)!.issueId);
  }
  return routed;
}

/** NOT-961: a conflicting base after the operator round holds once (no conflict-repair round). */
function applyOperatorConflictHold(
  workItemId: string,
  leaseToken: string,
  outcome: Extract<DeveloperOutcome, { kind: "checks_conflicting" | "base_conflict" }>
): ApplyResult {
  return getDb().transaction((): ApplyResult => {
    const before = getWorkItem(workItemId);
    if (!before) return { applied: false, reason: "not_found" };
    if (before.status === "done" || before.status === "dead" || before.status === "cancelled") {
      return { applied: false, reason: "already_terminal" };
    }
    const issue = getIssue(before.issueId);
    if (!issue) return { applied: false, reason: "not_found" };
    const instance = getActiveWorkflowInstance(before.issueId);
    if (!instance || instance.id !== before.workflowInstanceId) return { applied: false, reason: "no_active_instance" };
    const item = finishWorkItem(workItemId, leaseToken, { status: "done", result: outcome });
    if (!item) return { applied: false, reason: "lease_lost" };
    const reason = `Operator round held: branch ${outcome.branch} conflicts with ${outcome.baseBranch}; no further repair round runs automatically.`;
    const held = holdOperatorRoundTx({
      issue,
      workflowInstanceId: instance.id,
      reason,
      question: `${reason} Resume development, or close the issue?`,
      stage: "ci",
    });
    const now = getIssue(issue.id)!;
    return {
      applied: true,
      issueStatus: now.status,
      nextWorkItemId: null,
      humanActionId: held.humanActionId,
      instanceCompleted: false,
    };
  })();
}

/**
 * NOT-368: when a developer or reviewer session_failed / timed_out with a high-confidence
 * attributed auth cause, run the runtime's live auth probe and gather consecutive-park /
 * transient-retry state for the role's route function.
 */
async function prepareAuthFailureRouting(
  workItemId: string,
  outcome: { kind: "session_failed" | "timed_out"; reason?: string; logPath?: string }
): Promise<AuthFailureRouting | undefined> {
  const item = getWorkItem(workItemId);
  if (!item || (item.kind !== "developer" && item.kind !== "reviewer")) return undefined;
  const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
  const logPath = session?.logPath ?? outcome.logPath ?? null;
  const runtimeHint = (session?.runtime ?? null) as Runtime | null;
  const causes = classifyAttemptFailure({
    outcomeKind: outcome.kind,
    outcomeReason: outcome.reason ?? null,
    logPath,
    runtime: runtimeHint,
  });
  const primary = causes.find((c) => c.primary) ?? causes[0];
  if (!primary || primary.code !== "authentication_configuration") return undefined;
  // Medium / unattributed ("Not logged in" with no vendor) keep the generic infra retry.
  if (primary.confidence !== "high") return undefined;

  const haystack = `${readSpawnLogFailureText(logPath)}\n${outcome.reason ?? ""}`;
  const classified = isCursorKeychainStuckOutput(haystack)
    ? { runtime: "cursor_local" as const, issue: { code: "cursor_keychain" as const, message: defaultRemediationForRuntime("cursor_local", true) } }
    : runtimeAuthClassificationForLog(haystack, runtimeHint);
  const runtime = classified?.runtime ?? runtimeHint;
  if (!runtime) return undefined;

  const remediation =
    classified?.issue.message?.trim() ||
    defaultRemediationForRuntime(runtime, classified?.issue.code === "cursor_keychain");
  const probeIssues = await runtimeIssuesUncached(runtime);
  const probeStillFailing = authProbeConfirmsFailure(probeIssues);
  const probeRemediation = remediationFromProbe(probeIssues, remediation);

  return {
    confidence: "high",
    runtime,
    remediation: probeStillFailing ? probeRemediation : remediation,
    rawCause: primary.rawReason,
    probeStillFailing,
    consecutiveAuthParks: countConsecutiveAuthParks(item.issueId),
    authTransientRetrySpent: issueSpentAuthTransientRetry(item.issueId),
  };
}

/** Count trailing auth-park human actions on the issue (newest streak). */
function countConsecutiveAuthParks(issueId: string): number {
  const actions = listHumanActionsForIssue(issueId);
  let n = 0;
  for (let i = actions.length - 1; i >= 0; i--) {
    if (parseRuntimeAuthParkEvidence(actions[i]!.evidenceJson) == null) break;
    n++;
  }
  return n;
}

/** True when any prior developer/reviewer work item on this issue spent the transient auth retry. */
function issueSpentAuthTransientRetry(issueId: string): boolean {
  for (const w of listWorkItemsForIssue(issueId)) {
    if (w.kind !== "developer" && w.kind !== "reviewer") continue;
    const payload = parseWorkItemPayload(w.payloadJson);
    if (payload[AUTH_TRANSIENT_RETRY_PAYLOAD_KEY] === true) return true;
  }
  return false;
}

function parseWorkItemPayload(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * NOT-111: defer without finishing the work item or spending infra/attempt
 * budgets. Only waits with a ceiling need an escalation handler.
 */
function applyDeferralCompletion(
  workItemId: string,
  leaseToken: string,
  result: DeferralOutcome,
  defer: (item: WorkItem, issue: Issue, instance: WorkflowInstance) => DeferWorkItemResult,
  escalate?: (issue: Issue, instance: WorkflowInstance, item: WorkItem) => ApplyResult
): ApplyResult {
  return getDb().transaction((): ApplyResult => {
    const before = getWorkItem(workItemId);
    if (!before) return { applied: false, reason: "not_found" };
    if (before.status === "done" || before.status === "dead" || before.status === "cancelled") {
      return { applied: false, reason: "already_terminal" };
    }

    const issue = getIssue(before.issueId);
    if (!issue) return { applied: false, reason: "not_found" };
    const instance = getActiveWorkflowInstance(before.issueId);
    if (!instance || instance.id !== before.workflowInstanceId) {
      return { applied: false, reason: "no_active_instance" };
    }

    const deferResult = defer(before, issue, instance);
    if (deferResult.deferred) {
      const issueNow = getIssue(issue.id)!;
      return {
        applied: true,
        issueStatus: issueNow.status,
        nextWorkItemId: before.id,
        humanActionId: null,
        instanceCompleted: false,
      };
    }
    if (deferResult.escalated && escalate) {
      const item = finishWorkItem(workItemId, leaseToken, { status: "done", result });
      if (!item) return { applied: false, reason: "lease_lost" };
      return escalate(issue, instance, item);
    }
    return { applied: false, reason: "lease_lost" };
  })();
}

/** NOT-1257: the provider that just capped — session runtime, else the queued snapshot's, else the assigned profile's. */
function usageCapProvider(before: WorkItem, issue: Issue): string {
  const session = before.workerSessionId ? getWorkerSession(before.workerSessionId) : null;
  if (session?.runtime) return session.runtime;
  const snap = parseWorkItemPayload(before.payloadJson).profileSnapshot;
  if (typeof snap === "string" && snap) {
    try {
      const runtime = (JSON.parse(snap) as { runtime?: unknown }).runtime;
      if (typeof runtime === "string" && runtime) return runtime;
    } catch {
      // fall through to the assigned profile's runtime
    }
  }
  const role = before.kind === "developer" ? "developer" : "reviewer";
  const assignedId = role === "developer" ? issue.developerAgentId : issue.reviewerAgentId;
  return (assignedId ? getAgent(assignedId)?.runtime : null) ?? "unknown";
}

/**
 * NOT-1257 round 4: the capacity account the capped session draws from —
 * `capacityAccountKey(runtime, model)` over the frozen session model, else
 * the queued snapshot's, else the assigned profile's resolved model.
 * Claude Dev (`claude_code`, Anthropic) and Ember Dev (`claude_code`, Meta)
 * share a runtime but not an account, so fallback filtering compares
 * accounts, never bare runtimes.
 */
function usageCapAccountKey(before: WorkItem, issue: Issue): CapacityAccountKey | null {
  const session = before.workerSessionId ? getWorkerSession(before.workerSessionId) : null;
  if (session?.runtime) return capacityAccountKey(session.runtime, session.model);
  const snap = parseWorkItemPayload(before.payloadJson).profileSnapshot;
  if (typeof snap === "string" && snap) {
    try {
      const parsed = JSON.parse(snap) as { runtime?: unknown; model?: unknown };
      if (typeof parsed.runtime === "string" && parsed.runtime) {
        return capacityAccountKey(
          parsed.runtime as Runtime,
          typeof parsed.model === "string" ? parsed.model : null,
        );
      }
    } catch {
      // fall through to the assigned profile
    }
  }
  const role = before.kind === "developer" ? "developer" : "reviewer";
  const assignedId = role === "developer" ? issue.developerAgentId : issue.reviewerAgentId;
  const assigned = assignedId ? getAgent(assignedId) : null;
  return assigned ? capacityAccountKey(assigned.runtime, resolveProfileModel(assigned)) : null;
}

/**
 * NOT-1257 round 4: every structurally eligible fallback candidate for
 * `role` in Dealer fallback order (`listAgents` order). Both current
 * assignments are excluded: the profile holding the capped role (it is
 * capped), and — NOT-1454 — the profile holding the opposite role, which
 * must never take the capped role (a profile must not review its own
 * work, and symmetrically a reviewer must not pick up the round it is
 * about to judge). This applies to the in-flight path and the pre-spawn
 * path alike, since both select through here. A profile needs a Deck
 * (workers are fail-closed without one),
 * must be able to serve the role, and its capacity account
 * (`capacityAccountKey(agent.runtime, resolveProfileModel(agent))`, as in
 * admission) must not be the just-capped account — an Anthropic
 * `claude_code` cap never matches Ember's `claude_code_meta`, and a
 * `claude_code_meta` cap always matches Ember.
 *
 * Capacity blocking is deliberately NOT decided here: whether a stored
 * cap blocks routing is the live resolver's call (`capacity_recheck` rows
 * are nonblocking, and the resolver may clear a stored cap after an
 * account switch or a positive live probe). Selection applies
 * `resolveCapacityAvailability` + `availabilityBlocksRouting` outside the
 * transaction, and the transaction revalidation fences only a newly
 * recorded verified (blocking) cap.
 */
function listUsageCapFallbackCandidates(
  issue: Issue,
  role: "developer" | "reviewer",
  cappedAccount: CapacityAccountKey | null,
  // NOT-1714: profiles already failed in this round's failover chain are
  // never re-selected (the chain must not cycle back to a failed reviewer).
  excludeAgentIds?: ReadonlySet<string>
): AgentProfile[] {
  const currentId = role === "developer" ? issue.developerAgentId : issue.reviewerAgentId;
  const oppositeId = role === "developer" ? issue.reviewerAgentId : issue.developerAgentId;
  return listAgents().filter((agent) => {
    if (agent.id === currentId) return false;
    if (agent.id === oppositeId) return false;
    if (excludeAgentIds?.has(agent.id)) return false;
    if (!agent.deckId) return false;
    if (role === "reviewer" && reviewerIneligibilityReason(agent)) return false;
    // NOT-1466: Muse Dev is never an automatic developer fallback (owner rule — no Muse for queued/new tasks or as a fallback without his say; automatic fallback only, an operator-assigned Muse developer is unchanged).
    if (role === "developer" && agent.runtime === "muse_code") return false;
    const candidateAccount = capacityAccountKey(agent.runtime, resolveProfileModel(agent));
    if (cappedAccount && candidateAccount === cappedAccount) return false;
    return true;
  });
}

/**
 * NOT-1257 round 5: the admission/worker-loop availability policy for one
 * fallback candidate — resolve live capacity per capacity account (model-
 * aware, as in `runtimeAvailableRule` and the worker-loop lease gate) and
 * skip only when that availability blocks routing. A `capacity_recheck`
 * row (or a stored cap the resolver just cleared after an account switch
 * or a positive live probe) never blocks; a verified provider cap does.
 */
async function usageCapCandidateBlocksRouting(candidate: AgentProfile): Promise<boolean> {
  const avail = await resolveCapacityAvailability(candidate.runtime, resolveProfileModel(candidate));
  return availabilityBlocksRouting(avail);
}

/**
 * NOT-1257 round 5: synchronous transaction fence over the stored row.
 * Probes must never run inside the routing transaction, so this mirrors
 * the resolver's classification of an honored row: every active row is a
 * verified (blocking) hold except `capacity_recheck` rows, which never
 * block routing. Ember's Meta account has no live probe — any active Meta
 * row blocks, exactly as `resolveEmberAvailability` reports it. A row the
 * pre-transaction resolution already cleared (or a nonblocking recheck
 * row) reads as no fence here.
 */
function hasBlockingStoredCap(account: CapacityAccountKey): boolean {
  const cap = activeRuntimeCap(account);
  if (!cap) return false;
  if (account === EMBER_DEV_CAPACITY_KEY) return true;
  return !isCapacityRecheckReason(cap.reason);
}

/**
 * NOT-1257: the first candidate that is neither routing-blocked by live
 * capacity resolution nor unhealthy under the existing role health check
 * (`checkAgentHealthyForRole` — the path the worker loop gates spawn on),
 * or null. Rerouting onto a capped profile would just re-defer the new
 * item behind an idle active status, and rerouting onto a profile with
 * invalid auth, an unavailable Deck, or an unusable workspace would defer
 * it agent_unhealthy the same way — exactly what this route exists to
 * remove — so blocked and unhealthy candidates are skipped in fallback
 * order, and none passing means the caller parks visibly instead.
 */
async function selectHealthyUsageCapFallback(
  issue: Issue,
  role: "developer" | "reviewer",
  cappedAccount: CapacityAccountKey | null,
  excludeAgentIds?: ReadonlySet<string>
): Promise<AgentProfile | null> {
  const candidates = listUsageCapFallbackCandidates(issue, role, cappedAccount, excludeAgentIds);
  if (candidates.length === 0) return null;
  const deckOnline = await checkAgentDeckHealth();
  for (const candidate of candidates) {
    if (await usageCapCandidateBlocksRouting(candidate)) continue;
    const health = await checkAgentHealthyForRole(candidate, role, { deckOnline });
    if (health.ok) return candidate;
  }
  return null;
}

/**
 * NOT-1257 (repair): select the healthy usage-cap fallback for a leased item
 * while renewing its lease, so health probing (Deck + sequential per-profile
 * checks, seconds each, Cursor may retry) cannot outlive the lease and let
 * recovery reclaim and defer the item mid-probe — the CAS in the routing
 * transaction is fenced on this token, and a renewed expiry also fails
 * recovery's `onlyIfExpiredBefore` guard. The worker loop's heartbeat covers
 * the in-flight production path; renewing here keeps direct applyCompletion
 * callers (and the NOT-1450/NOT-1454 pre-spawn path, which runs before any session
 * heartbeat exists) fenced too. A lost lease stops the renewal and the CAS
 * then fails as before. Env mirrors coordinatorConfig (worker-loop imports
 * this module, so it cannot be imported back).
 */
async function selectUsageCapFallbackIdForLeasedItem(
  workItemId: string,
  leaseToken: string,
  issue: Issue,
  role: "developer" | "reviewer",
  item: WorkItem,
  // NOT-1548: the no-verdict reroute selects by healthy-profile exclusion
  // (the assigned profile is already out of the candidate list), not by
  // capacity account — pass an explicit `null` to disable the account
  // filter instead of deriving the assigned item's account.
  cappedAccountOverride?: CapacityAccountKey | null,
  // NOT-1714: failover chain exclusion (see listUsageCapFallbackCandidates).
  excludeAgentIds?: ReadonlySet<string>
): Promise<string | null> {
  const leaseMsRaw = Number(process.env.COORDINATOR_LEASE_MS ?? 60_000);
  const leaseMs = Number.isFinite(leaseMsRaw) && leaseMsRaw > 0 ? leaseMsRaw : 60_000;
  const heartbeatMsRaw = Number(process.env.COORDINATOR_HEARTBEAT_MS ?? 15_000);
  const heartbeatMs = Number.isFinite(heartbeatMsRaw) && heartbeatMsRaw > 0 ? heartbeatMsRaw : 15_000;
  const renewMs = Math.max(5, Math.min(heartbeatMs, Math.floor(leaseMs / 4) || heartbeatMs));
  let renewTimer: ReturnType<typeof setInterval> | null = null;
  const renew = (): void => {
    if (!refreshHeartbeat(workItemId, leaseToken, { leaseMs }) && renewTimer) {
      clearInterval(renewTimer);
      renewTimer = null;
    }
  };
  renew();
  renewTimer = setInterval(renew, renewMs);
  try {
    const selected = await selectHealthyUsageCapFallback(
      issue,
      role,
      cappedAccountOverride === undefined ? usageCapAccountKey(item, issue) : cappedAccountOverride,
      excludeAgentIds
    );
    return selected?.id ?? null;
  } finally {
    if (renewTimer) clearInterval(renewTimer);
  }
}

/**
 * NOT-1714: refresh reviewer health for a failed reviewer attempt (outside
 * the routing transaction, lease renewed while probing) and name the next
 * healthy independent reviewer routing may dispatch to. The failed chain is
 * read from the causative work item's payload (persisted by the prior
 * failover enqueue), so it survives reloads and never cycles back to a
 * profile that already failed this round/head. Selection reuses the
 * usage-cap fallback path (developer profile and Muse excluded, Deck
 * required, capacity-blocked and unhealthy candidates skipped); routing
 * re-applies the same filters purely over the returned candidate.
 */
/**
 * NOT-1714 (repair): the persisted failover chain on a work-item payload —
 * every reviewer profile that already failed this round/head chain. Shared
 * by every reviewer reroute path (routing failover, in-flight cap, pre-spawn
 * cap/no-verdict) so none of them can cycle back to a failed profile.
 */
function reviewerFailoverFailedIdsFromPayload(payload: Record<string, unknown>): string[] {
  const raw = payload[REVIEWER_FAILOVER_FAILED_IDS_PAYLOAD_KEY];
  return Array.isArray(raw)
    ? raw.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
}

/** NOT-1714 (repair): the reviewer profile that ran (or was queued for) this item. */
function reviewerFailoverCurrentAgentId(
  payload: Record<string, unknown>,
  issue: Issue
): string | undefined {
  const snapshot = payload.profileSnapshot;
  if (typeof snapshot === "string" && snapshot) {
    try {
      const agentId = (JSON.parse(snapshot) as { agentId?: unknown }).agentId;
      if (typeof agentId === "string" && agentId) return agentId;
    } catch {
      // fall through to the assigned reviewer
    }
  }
  return issue.reviewerAgentId ?? undefined;
}

/**
 * NOT-1714 (repair): the exclusion set / next persisted chain for a reviewer
 * item that just failed — previously failed profiles plus the current one,
 * current profile last, deduplicated. Empty chain stays a plain set.
 */
function reviewerFailoverChainForPayload(payload: Record<string, unknown>, issue: Issue): string[] {
  const chain = reviewerFailoverFailedIdsFromPayload(payload);
  const current = reviewerFailoverCurrentAgentId(payload, issue);
  if (current && !chain.includes(current)) chain.push(current);
  return chain;
}

async function prepareReviewerFailover(
  workItemId: string,
  leaseToken: string
): Promise<ReviewerFailoverContext | undefined> {
  const item = getWorkItem(workItemId);
  if (!item || item.kind !== "reviewer") return undefined;
  const issue = getIssue(item.issueId);
  if (!issue) return undefined;
  const payload = parseWorkItemPayload(item.payloadJson);
  const previouslyFailed = reviewerFailoverFailedIdsFromPayload(payload);
  const failedReviewerAgentId = reviewerFailoverCurrentAgentId(payload, issue);
  const exclude = new Set<string>(previouslyFailed);
  if (failedReviewerAgentId) exclude.add(failedReviewerAgentId);
  const selectedId = await selectUsageCapFallbackIdForLeasedItem(
    workItemId,
    leaseToken,
    issue,
    "reviewer",
    item,
    null,
    exclude
  );
  const selected = selectedId ? getAgent(selectedId) : null;
  return {
    ...(failedReviewerAgentId ? { failedReviewerAgentId } : {}),
    previouslyFailedReviewerIds: previouslyFailed,
    ...(issue.developerAgentId ? { developerAgentId: issue.developerAgentId } : {}),
    candidates: selected
      ? [{ agentId: selected.id, name: selected.name, runtime: selected.runtime, healthy: true }]
      : [],
  };
}

/**
 * NOT-1257: an in-flight usage-capped exit never leaves a silently deferred
 * item behind an active-looking status. The capped item finishes (a
 * developer reroute spends no infra attempt; a reviewer failover move —
 * NOT-1714 — spends exactly one, fenced by `maxInfraAttempts`), the cap evidence lands on the timeline, and the same role either
 * continues once on the next eligible profile — opposite assignment, branch,
 * pinned head and round preserved — or the issue parks immediately in
 * `needs_human` with a resumable action naming the absolute reset time.
 * NOT-1450 extends the reroute (not the park) to pre-spawn reviewer claims,
 * and NOT-1454 extends it to pre-spawn developer claims: the worker loop
 * tries `tryRerouteCappedPreSpawn` first and only defers when no fallback
 * qualifies. Every other deferral keeps deferring.
 */
async function applyUsageCapCompletion(
  workItemId: string,
  leaseToken: string,
  cap: UsageCappedOutcome
): Promise<ApplyResult> {
  // Health probes (CLI/deck) must never hold the SQLite write lock, so the
  // fallback is selected — through the same role health check the worker loop
  // gates spawn on — before the routing transaction. The transaction then
  // re-validates the pick against the live candidate list and parks instead
  // if it stopped being eligible in between.
  let fallbackId: string | null = null;
  const beforeForSelection = getWorkItem(workItemId);
  const issueForSelection = beforeForSelection ? getIssue(beforeForSelection.issueId) : null;
  if (
    beforeForSelection &&
    issueForSelection &&
    beforeForSelection.status !== "done" &&
    beforeForSelection.status !== "dead" &&
    beforeForSelection.status !== "cancelled"
  ) {
    const selectionRole = beforeForSelection.kind === "developer" ? "developer" : "reviewer";
    // NOT-1714 (repair): a capped reviewer continues the persisted failover
    // chain — previously failed profiles are excluded from the fallback
    // pick, so a cap on B after A→B can never cycle back to A.
    const failoverExclude =
      selectionRole === "reviewer"
        ? new Set(
            reviewerFailoverChainForPayload(
              parseWorkItemPayload(beforeForSelection.payloadJson),
              issueForSelection
            )
          )
        : undefined;
    fallbackId = await selectUsageCapFallbackIdForLeasedItem(
      workItemId,
      leaseToken,
      issueForSelection,
      selectionRole,
      beforeForSelection,
      undefined,
      failoverExclude
    );
  }
  return getDb().transaction((): ApplyResult => {
    const before = getWorkItem(workItemId);
    if (!before) return { applied: false, reason: "not_found" };
    if (before.status === "done" || before.status === "dead" || before.status === "cancelled") {
      return { applied: false, reason: "already_terminal" };
    }
    const issue = getIssue(before.issueId);
    if (!issue) return { applied: false, reason: "not_found" };
    const instance = getActiveWorkflowInstance(before.issueId);
    if (!instance || instance.id !== before.workflowInstanceId) {
      return { applied: false, reason: "no_active_instance" };
    }
    const role = before.kind === "developer" ? "developer" : "reviewer";
    const roleLabel = role === "developer" ? "Developer" : "Reviewer";
    const session = before.workerSessionId ? getWorkerSession(before.workerSessionId) : null;
    const payload = parseWorkItemPayload(before.payloadJson);
    const assignedId = role === "developer" ? issue.developerAgentId : issue.reviewerAgentId;
    const provider: string = usageCapProvider(before, issue);
    // Revalidate inside the transaction: still structurally eligible, and
    // no blocking (verified) cap recorded against its account since the
    // pre-transaction live resolution selected it. A nonblocking
    // capacity_recheck row never fences the reroute.
    // NOT-1714 (repair): revalidate against the persisted failover chain
    // re-read inside the transaction, so a pick that is a previously failed
    // reviewer (or the capped one) is fenced here too.
    const failoverChain = role === "reviewer" ? reviewerFailoverChainForPayload(payload, issue) : [];
    const fallbackCandidate = fallbackId
      ? (listUsageCapFallbackCandidates(
          issue,
          role,
          usageCapAccountKey(before, issue),
          role === "reviewer" ? new Set(failoverChain) : undefined
        ).find((a) => a.id === fallbackId) ?? null)
      : null;
    const fallback =
      fallbackCandidate &&
      // NOT-1714 (repair): the reviewer failover move spends one infra
      // attempt, exactly like the direct routing failover — a cap that
      // arrives after `maxInfraAttempts` is spent must not dispatch another
      // reviewer, so the pick is fenced here and falls through to the
      // actionable park below. The developer cap reroute keeps its
      // NOT-1257 no-charge contract.
      (role !== "reviewer" || infraAttemptsRemain(issue)) &&
      !hasBlockingStoredCap(capacityAccountKey(fallbackCandidate.runtime, resolveProfileModel(fallbackCandidate)))
        ? fallbackCandidate
        : null;

    const item = finishWorkItem(workItemId, leaseToken, { status: "done", result: cap });
    if (!item) return { applied: false, reason: "lease_lost" };

    const ev = eventEmitter(issue, instance, before.workerSessionId, issue.status, before.round);
    ev.emit("worker.deferred", {
      actorType: role,
      payload: {
        ...workerSessionPayload({
          runtime: session?.runtime ?? provider,
          model: session?.model ?? null,
          sessionId: before.workerSessionId ?? "",
          worktreePath: session?.worktreePath,
        }),
        role,
        provider,
        reason: cap.reason,
        until: cap.until,
        resetAt: cap.until,
        outcome: "usage_capped",
      },
    });

    if (fallback) {
      const fromAgentId = assignedId;
      if (role === "developer") setIssueDeveloperAgentId(issue.id, fallback.id);
      else setIssueReviewerAgentId(issue.id, fallback.id);
      // NOT-1714 (repair): advance the overall attempt bound by the one
      // infra attempt this reviewer failover move spends (the fence above
      // guarantees one remained).
      if (role === "reviewer") incrementIssueInfraAttempts(issue.id);
      ev.emit("issue.reassigned", {
        actorType: "system",
        payload: {
          reason: "usage_capped",
          provider,
          until: cap.until,
          ...(role === "developer"
            ? { fromDeveloperAgentId: fromAgentId, toDeveloperAgentId: fallback.id }
            : {
                fromReviewerAgentId: fromAgentId,
                toReviewerAgentId: fallback.id,
                // NOT-1714 (repair): the chain this cap continued — a later
                // failure skips every profile listed here plus the capped one.
                failedReviewerAgentIds: failoverChain,
              }),
        },
      });
      transitionIssue(issue.id, issue.status, {
        currentOwner: role,
        currentIntent: `${roleLabel} rerouted — ${provider} usage-capped until ${cap.until} (${cap.reason}); continuing on ${fallback.name}`,
      });
      const fresh = getIssue(issue.id)!;
      const { usageCapDeferredAt: _dropped, profileSnapshot: _oldSnapshot, ...rest } = payload;
      void _dropped;
      void _oldSnapshot;
      const next = enqueueWorkItem({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        kind: before.kind,
        round: before.round,
        payload: {
          ...rest,
          // NOT-1714 (repair): persist the extended chain (capped profile
          // included) instead of copying the stale one forward unchanged.
          ...(role === "reviewer" && failoverChain.length
            ? { [REVIEWER_FAILOVER_FAILED_IDS_PAYLOAD_KEY]: failoverChain }
            : {}),
          ...(cap.resume?.retryReason ? { retryReason: cap.resume.retryReason } : {}),
          profileSnapshot: queuedProfileSnapshot(fresh, before.kind),
        },
        idempotencyKey: `${instance.id}:${before.kind}:${before.round}:cap-reroute:${before.id}`,
      });
      return {
        applied: true,
        issueStatus: fresh.status,
        nextWorkItemId: next.id,
        humanActionId: null,
        instanceCompleted: false,
      };
    }

    const reason = `${role} usage-capped until ${cap.until} — ${cap.reason}`;
    transitionIssue(issue.id, "needs_human", { currentOwner: "human", currentIntent: reason });
    const pinnedHead =
      role === "reviewer"
        ? typeof payload.inputSha === "string" && payload.inputSha
          ? payload.inputSha
          : issue.headSha
        : null;
    const resumeAsReviewer = role === "reviewer" && pinnedHead != null;
    // NOT-1257: a parked developer resume must restore the capped item's
    // payload (minus the stale snapshot) — above all the NOT-117
    // `resume.retryReason`, which tells the next worker to continue the
    // preserved branch's local commits instead of reimplementing the round.
    // The generic policy_escalation resume otherwise queues only a fresh
    // profile snapshot and silently drops that context.
    const { usageCapDeferredAt: _parkDeferredAt, profileSnapshot: _parkSnapshot, ...parkedPayload } = payload;
    void _parkDeferredAt;
    void _parkSnapshot;
    const developerPayload =
      role === "developer"
        ? {
            ...parkedPayload,
            ...(cap.resume?.retryReason ? { retryReason: cap.resume.retryReason } : {}),
          }
        : undefined;
    const action = createHumanAction({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      actionType: "policy_escalation",
      reason,
      question: questionFor("policy_escalation", reason, resumeAsReviewer),
      evidence: { usageCap: { ...cap, role, provider, resetAt: cap.until } },
      continuationPreview: resumeAsReviewer
        ? { resumeRole: "reviewer", resumeHeadSha: pinnedHead }
        : developerPayload
          ? { resumeRole: "developer", developerPayload }
          : undefined,
      responseOptions: responseOptionsFor("policy_escalation", resumeAsReviewer),
    });
    ev.emit("human_action.requested", { payload: { actionType: "policy_escalation", actionId: action.id } });
    return {
      applied: true,
      issueStatus: "needs_human",
      nextWorkItemId: null,
      humanActionId: action.id,
      instanceCompleted: false,
    };
  })();
}

/**
 * NOT-1450: pre-spawn counterpart of NOT-1257's reroute, for a reviewer item
 * the worker loop claimed while its assigned reviewer's usage cap was
 * already recorded. NOT-1454 generalises it to developer items claimed
 * while the developer's cap is already recorded (e.g. a round-2 repair):
 * both kinds first try the same healthy fallback selection; on a
 * qualifying candidate it runs the same reassign-and-re-enqueue transaction
 * as the in-flight path (finished capped item, `worker.deferred` evidence,
 * one `issue.reassigned` event with reason `usage_capped`, same round,
 * branch and pinned head, idempotency key `…:cap-reroute:<item>`) and
 * returns true. When no candidate qualifies — or the pick stops being
 * eligible in the revalidation — it writes nothing and returns false, so
 * the caller falls through to today's cap deferral untouched (NOT-1448
 * slot release for reviewers; a deferred developer keeps its slot). The
 * in-flight park arm is not reused, and admission-time switching is out
 * of scope (a queued round-1 issue on a capped developer still waits).
 */
export async function tryRerouteCappedPreSpawn(
  workItemId: string,
  leaseToken: string,
  cap: UsageCappedOutcome
): Promise<boolean> {
  // Selection (health probes) runs before the transaction with the lease
  // renewed, exactly as in applyUsageCapCompletion; the transaction then
  // re-validates the pick against the live candidate list.
  let fallbackId: string | null = null;
  const beforeForSelection = getWorkItem(workItemId);
  const issueForSelection = beforeForSelection ? getIssue(beforeForSelection.issueId) : null;
  if (
    beforeForSelection &&
    issueForSelection &&
    beforeForSelection.status !== "done" &&
    beforeForSelection.status !== "dead" &&
    beforeForSelection.status !== "cancelled"
  ) {
    // NOT-1714 (repair): same chain exclusion as the in-flight cap path.
    const failoverExclude =
      beforeForSelection.kind === "reviewer"
        ? new Set(
            reviewerFailoverChainForPayload(
              parseWorkItemPayload(beforeForSelection.payloadJson),
              issueForSelection
            )
          )
        : undefined;
    fallbackId = await selectUsageCapFallbackIdForLeasedItem(
      workItemId,
      leaseToken,
      issueForSelection,
      beforeForSelection.kind,
      beforeForSelection,
      undefined,
      failoverExclude
    );
  }
  if (!fallbackId) return false;
  return getDb().transaction((): boolean => {
    const before = getWorkItem(workItemId);
    if (!before) return false;
    if (before.status === "done" || before.status === "dead" || before.status === "cancelled") return false;
    const role = before.kind;
    const roleLabel = role === "developer" ? "Developer" : "Reviewer";
    const issue = getIssue(before.issueId);
    if (!issue) return false;
    const instance = getActiveWorkflowInstance(before.issueId);
    if (!instance || instance.id !== before.workflowInstanceId) return false;
    const payload = parseWorkItemPayload(before.payloadJson);
    const assignedId = role === "developer" ? issue.developerAgentId : issue.reviewerAgentId;
    const provider: string = usageCapProvider(before, issue);
    const failoverChain = role === "reviewer" ? reviewerFailoverChainForPayload(payload, issue) : [];
    const fallbackCandidate =
      listUsageCapFallbackCandidates(
        issue,
        role,
        usageCapAccountKey(before, issue),
        role === "reviewer" ? new Set(failoverChain) : undefined
      ).find((a) => a.id === fallbackId) ?? null;
    const fallback =
      fallbackCandidate &&
      !hasBlockingStoredCap(capacityAccountKey(fallbackCandidate.runtime, resolveProfileModel(fallbackCandidate)))
        ? fallbackCandidate
        : null;
    if (!fallback) return false;

    const item = finishWorkItem(workItemId, leaseToken, { status: "done", result: cap });
    if (!item) return false;

    const ev = eventEmitter(issue, instance, before.workerSessionId, issue.status, before.round);
    const session = before.workerSessionId ? getWorkerSession(before.workerSessionId) : null;
    ev.emit("worker.deferred", {
      actorType: role,
      payload: {
        ...workerSessionPayload({
          runtime: session?.runtime ?? provider,
          model: session?.model ?? null,
          sessionId: before.workerSessionId ?? "",
          worktreePath: session?.worktreePath,
        }),
        role,
        provider,
        reason: cap.reason,
        until: cap.until,
        resetAt: cap.until,
        outcome: "usage_capped",
      },
    });
    if (role === "developer") setIssueDeveloperAgentId(issue.id, fallback.id);
    else setIssueReviewerAgentId(issue.id, fallback.id);
    ev.emit("issue.reassigned", {
      actorType: "system",
      payload: {
        reason: "usage_capped",
        provider,
        until: cap.until,
        ...(role === "developer"
          ? { fromDeveloperAgentId: assignedId, toDeveloperAgentId: fallback.id }
          : {
              fromReviewerAgentId: assignedId,
              toReviewerAgentId: fallback.id,
              failedReviewerAgentIds: failoverChain,
            }),
      },
    });
    transitionIssue(issue.id, issue.status, {
      currentOwner: role,
      currentIntent: `${roleLabel} rerouted — ${provider} usage-capped until ${cap.until} (${cap.reason}); continuing on ${fallback.name}`,
    });
    const fresh = getIssue(issue.id)!;
    const { usageCapDeferredAt: _dropped, profileSnapshot: _oldSnapshot, ...rest } = payload;
    void _dropped;
    void _oldSnapshot;
    enqueueWorkItem({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      kind: before.kind,
      round: before.round,
      payload: {
        ...rest,
        ...(role === "reviewer" && failoverChain.length
          ? { [REVIEWER_FAILOVER_FAILED_IDS_PAYLOAD_KEY]: failoverChain }
          : {}),
        ...(cap.resume?.retryReason ? { retryReason: cap.resume.retryReason } : {}),
        profileSnapshot: queuedProfileSnapshot(fresh, before.kind),
      },
      idempotencyKey: `${instance.id}:${before.kind}:${before.round}:cap-reroute:${before.id}`,
    });
    return true;
  })();
}

/**
 * NOT-1548: pre-spawn counterpart for a reviewer item the worker loop
 * claimed while its assigned reviewer profile is unhealthy under the
 * `reviewer_no_verdict` health issue (NOT-1545 streak). Same mechanism as
 * NOT-1450's cap reroute — healthy fallback selection (assigned profile
 * already excluded from the candidate list; no capacity-account filter),
 * then one reassign-and-re-enqueue transaction: the claimed item finishes
 * (no infra attempt, no round spent), one `issue.reassigned` event with
 * reason `reviewer_no_verdict`, same round/branch/pinned head, its own
 * `…:no-verdict-reroute:<item>` idempotency key. Returns false (writing
 * nothing) when no candidate qualifies or the pick stops being eligible,
 * so the caller falls through to today's agent_unhealthy deferral.
 */
export async function tryRerouteReviewerNoVerdictPreSpawn(
  workItemId: string,
  leaseToken: string,
  reason: string
): Promise<boolean> {
  let fallbackId: string | null = null;
  const beforeForSelection = getWorkItem(workItemId);
  const issueForSelection = beforeForSelection ? getIssue(beforeForSelection.issueId) : null;
  if (
    beforeForSelection &&
    issueForSelection &&
    beforeForSelection.kind === "reviewer" &&
    beforeForSelection.status !== "done" &&
    beforeForSelection.status !== "dead" &&
    beforeForSelection.status !== "cancelled"
  ) {
    fallbackId = await selectUsageCapFallbackIdForLeasedItem(
      workItemId,
      leaseToken,
      issueForSelection,
      "reviewer",
      beforeForSelection,
      null,
      // NOT-1714 (repair): never cycle back to a reviewer already failed in this chain.
      new Set(reviewerFailoverChainForPayload(parseWorkItemPayload(beforeForSelection.payloadJson), issueForSelection))
    );
  }
  if (!fallbackId) return false;
  return getDb().transaction((): boolean => {
    const before = getWorkItem(workItemId);
    if (!before || before.kind !== "reviewer") return false;
    if (before.status === "done" || before.status === "dead" || before.status === "cancelled") return false;
    const issue = getIssue(before.issueId);
    if (!issue) return false;
    const instance = getActiveWorkflowInstance(before.issueId);
    if (!instance || instance.id !== before.workflowInstanceId) return false;
    const payload = parseWorkItemPayload(before.payloadJson);
    const assignedId = issue.reviewerAgentId;
    const failoverChain = reviewerFailoverChainForPayload(payload, issue);
    const fallbackCandidate =
      listUsageCapFallbackCandidates(issue, "reviewer", null, new Set(failoverChain)).find(
        (a) => a.id === fallbackId
      ) ?? null;
    const fallback =
      fallbackCandidate &&
      !hasBlockingStoredCap(capacityAccountKey(fallbackCandidate.runtime, resolveProfileModel(fallbackCandidate)))
        ? fallbackCandidate
        : null;
    if (!fallback) return false;

    const item = finishWorkItem(workItemId, leaseToken, {
      status: "done",
      result: { kind: "agent_unhealthy", reason },
    });
    if (!item) return false;

    const ev = eventEmitter(issue, instance, before.workerSessionId, issue.status, before.round);
    const session = before.workerSessionId ? getWorkerSession(before.workerSessionId) : null;
    ev.emit("worker.deferred", {
      actorType: "reviewer",
      payload: {
        ...workerSessionPayload({
          runtime: session?.runtime ?? fallback.runtime,
          model: session?.model ?? null,
          sessionId: before.workerSessionId ?? "",
          worktreePath: session?.worktreePath,
        }),
        role: "reviewer",
        reason,
        outcome: "reviewer_no_verdict",
      },
    });
    setIssueReviewerAgentId(issue.id, fallback.id);
    ev.emit("issue.reassigned", {
      actorType: "system",
      payload: {
        reason: "reviewer_no_verdict",
        fromReviewerAgentId: assignedId,
        toReviewerAgentId: fallback.id,
        failedReviewerAgentIds: failoverChain,
      },
    });
    transitionIssue(issue.id, issue.status, {
      currentOwner: "reviewer",
      currentIntent: `Reviewer rerouted — ${reason}; continuing on ${fallback.name}`,
    });
    const fresh = getIssue(issue.id)!;
    const { usageCapDeferredAt: _dropped, profileSnapshot: _oldSnapshot, ...rest } = payload;
    void _dropped;
    void _oldSnapshot;
    enqueueWorkItem({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      kind: before.kind,
      round: before.round,
      payload: {
        ...rest,
        ...(failoverChain.length
          ? { [REVIEWER_FAILOVER_FAILED_IDS_PAYLOAD_KEY]: failoverChain }
          : {}),
        profileSnapshot: queuedProfileSnapshot(fresh, before.kind),
      },
      idempotencyKey: `${instance.id}:${before.kind}:${before.round}:no-verdict-reroute:${before.id}`,
    });
    return true;
  })();
}

/** NOT-1450 name kept as an alias for existing callers/tests. */
export const tryRerouteCappedReviewerPreSpawn = tryRerouteCappedPreSpawn;

/** NOT-197: no escalation arm — the item waits for the network for as long as it takes. */
function applyBaseFetchDeferralCompletion(
  workItemId: string,
  leaseToken: string,
  failure: BaseFetchFailedOutcome
): ApplyResult {
  return applyDeferralCompletion(workItemId, leaseToken, failure, (item, issue, instance) =>
    deferLeasedWorkItemForBaseFetch(item, leaseToken, failure, issue, instance)
  );
}

/** No escalation arm — the item waits for a compatible Runner node for as long as the rollout takes. */
function applyRunnerVersionBelowMinimumCompletion(
  workItemId: string,
  leaseToken: string,
  wait: RunnerVersionBelowMinimumOutcome
): ApplyResult {
  return applyDeferralCompletion(workItemId, leaseToken, wait, (item, issue, instance) =>
    deferLeasedWorkItemForRunnerVersionBelowMinimum(item, leaseToken, wait, issue, instance)
  );
}

/**
 * NOT-311: CI still pending at the poll timeout — defer with backoff, no attempt
 * spent. The wait has a ceiling, so the escalation arm raises a
 * human action naming the stuck PR/SHA once CI has waited too long.
 */
function applyChecksPendingCompletion(
  workItemId: string,
  leaseToken: string,
  pending: ChecksPendingOutcome
): ApplyResult {
  return applyDeferralCompletion(
    workItemId,
    leaseToken,
    pending,
    (item, issue, instance) => deferLeasedWorkItemForChecksPending(item, leaseToken, pending, issue, instance),
    (issue, instance, item) => routeChecksWaitEscalation(issue, instance, item, pending)
  );
}

type ChecksConflictingOutcome = Extract<DeveloperOutcome, { kind: "checks_conflicting" }>;

/**
 * NOT-354: act on the base sync a conflicting PR's CI wait ran. A clean sync is a
 * normal CI wait on the pushed head, anchored at the original wait start (the
 * deferral keeps any persisted `checksWaitStartedAt`), so the ceiling is never
 * reset. A textual conflict queues the one NOT-310 conflict-repair round while
 * finishing this item; anything else escalates once.
 */
function applyChecksConflictCompletion(
  workItemId: string,
  leaseToken: string,
  outcome: ChecksConflictingOutcome
): ApplyResult {
  const { sync } = outcome;
  if (sync.result === "synced") {
    const headSha = sync.headSha ?? outcome.headSha;
    return applyChecksPendingCompletion(workItemId, leaseToken, {
      kind: "checks_pending",
      reason: `Synced ${outcome.baseBranch} into PR #${outcome.prNumber}; waiting for CI on ${headSha.slice(0, 12)} - no attempt spent`,
      branch: outcome.branch,
      prNumber: outcome.prNumber,
      headSha,
      waitStartedAt: outcome.waitStartedAt,
    });
  }
  return getDb().transaction((): ApplyResult => {
    const before = getWorkItem(workItemId);
    if (!before) return { applied: false, reason: "not_found" };
    if (before.status === "done" || before.status === "dead" || before.status === "cancelled") {
      return { applied: false, reason: "already_terminal" };
    }
    const issue = getIssue(before.issueId);
    if (!issue) return { applied: false, reason: "not_found" };
    const instance = getActiveWorkflowInstance(before.issueId);
    if (!instance || instance.id !== before.workflowInstanceId) {
      return { applied: false, reason: "no_active_instance" };
    }

    if (sync.result === "repair") {
      const queued = queueConflictRepairRound({
        issueId: issue.id,
        instanceId: instance.id,
        baseBranch: outcome.baseBranch,
        branch: outcome.branch,
        files: sync.files,
        entry: "checks_wait",
        finish: { workItemId, leaseToken, result: outcome },
      });
      if (queued) {
        const session = before.workerSessionId ? getWorkerSession(before.workerSessionId) : null;
        appendWorkflowEvent({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          workerSessionId: before.workerSessionId,
          type: "worker.completed",
          actorType: "developer",
          stage: getIssue(issue.id)!.status,
          round: issue.currentRound,
          payload: {
            ...workerSessionPayload({
              runtime: session?.runtime,
              model: session?.model,
              sessionId: before.workerSessionId ?? "",
              worktreePath: session?.worktreePath,
            }),
            outcome: outcome.kind,
            ...(isPublishOnlyItem(before) ? { publishOnly: true } : {}),
          },
        });
        return {
          applied: true,
          issueStatus: getIssue(issue.id)!.status,
          nextWorkItemId: queued.id,
          humanActionId: null,
          instanceCompleted: false,
        };
      }
      // Lease lost, or the issue left its developer stage — a lost lease applies
      // nothing; otherwise fall through to the single escalation.
      if (!getWorkItem(workItemId) || getWorkItem(workItemId)!.leaseToken !== leaseToken) {
        return { applied: false, reason: "lease_lost" };
      }
    }

    const item = finishWorkItem(workItemId, leaseToken, { status: "done", result: outcome });
    if (!item) return { applied: false, reason: "lease_lost" };
    const reason =
      sync.result === "escalate"
        ? sync.reason
        : `PR #${outcome.prNumber} conflicts with ${outcome.baseBranch}; the conflict-repair round could not be queued.`;
    const evidence = sync.result === "escalate" ? sync.evidence : { checksConflict: true };
    return routeChecksConflictEscalation(issue, instance, item, outcome, reason, evidence, "checksConflict");
  })();
}

type BaseConflictOutcome = Extract<DeveloperOutcome, { kind: "base_conflict" }>;

/**
 * NOT-355: the pre-publish probe found the unpushed branch conflicts with its base.
 * Queue one conflict-repair round naming the files while finishing this item — the
 * developer merges the base and the next round's normal push proceeds. When this
 * episode already spent its conflict-repair round (the probe still conflicts after
 * it), escalate once with the file list instead; never a second round.
 */
function applyBaseConflictCompletion(
  workItemId: string,
  leaseToken: string,
  outcome: BaseConflictOutcome
): ApplyResult {
  return getDb().transaction((): ApplyResult => {
    const before = getWorkItem(workItemId);
    if (!before) return { applied: false, reason: "not_found" };
    if (before.status === "done" || before.status === "dead" || before.status === "cancelled") {
      return { applied: false, reason: "already_terminal" };
    }
    const issue = getIssue(before.issueId);
    if (!issue) return { applied: false, reason: "not_found" };
    const instance = getActiveWorkflowInstance(before.issueId);
    if (!instance || instance.id !== before.workflowInstanceId) {
      return { applied: false, reason: "no_active_instance" };
    }

    const facts = { kind: outcome.kind, branch: outcome.branch, baseBranch: outcome.baseBranch, prNumber: null, headSha: outcome.headSha };
    const filesText = outcome.files.length > 0 ? ` Conflicting files: ${outcome.files.join(", ")}.` : "";
    const spent = conflictRepairSpent(issue.id, instance.id).spent;
    if (!spent) {
      const queued = queueConflictRepairRound({
        issueId: issue.id,
        instanceId: instance.id,
        baseBranch: outcome.baseBranch,
        branch: outcome.branch,
        files: outcome.files,
        entry: "pre_publish",
        finish: { workItemId, leaseToken, result: outcome },
      });
      if (queued) {
        const session = before.workerSessionId ? getWorkerSession(before.workerSessionId) : null;
        appendWorkflowEvent({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          workerSessionId: before.workerSessionId,
          type: "worker.completed",
          actorType: "developer",
          stage: getIssue(issue.id)!.status,
          round: issue.currentRound,
          payload: {
            ...workerSessionPayload({
              runtime: session?.runtime,
              model: session?.model,
              sessionId: before.workerSessionId ?? "",
              worktreePath: session?.worktreePath,
            }),
            outcome: outcome.kind,
          },
        });
        return {
          applied: true,
          issueStatus: getIssue(issue.id)!.status,
          nextWorkItemId: queued.id,
          humanActionId: null,
          instanceCompleted: false,
        };
      }
      if (!getWorkItem(workItemId) || getWorkItem(workItemId)!.leaseToken !== leaseToken) {
        return { applied: false, reason: "lease_lost" };
      }
    }

    const item = finishWorkItem(workItemId, leaseToken, { status: "done", result: outcome });
    if (!item) return { applied: false, reason: "lease_lost" };
    const reason = spent
      ? `Branch ${outcome.branch} conflicts with ${outcome.baseBranch} and was not published. ` +
        `Dealer already ran one conflict-repair round; the branch still conflicts.${filesText}`
      : `Branch ${outcome.branch} conflicts with ${outcome.baseBranch} and was not published; ` +
        `the conflict-repair round could not be queued.${filesText}`;
    return routeChecksConflictEscalation(
      issue,
      instance,
      item,
      facts,
      reason,
      { [MERGE_CONFLICT_FILES_EVIDENCE_KEY]: outcome.files },
      "baseProbeConflict"
    );
  })();
}

/** NOT-354: the one escalation for a conflicting PR — same shape as the CI-wait
 * ceiling escalation, naming the PR, base, and (when known) the conflicting files.
 * NOT-355 reuses it for an unpublished branch (`prNumber` null) under its own key. */
function routeChecksConflictEscalation(
  issue: Issue,
  instance: WorkflowInstance,
  item: WorkItem,
  outcome: { kind: string; branch: string; baseBranch: string; prNumber: number | null; headSha: string },
  reason: string,
  evidence: Record<string, unknown>,
  factsKey: "checksConflict" | "baseProbeConflict"
): ApplyResult {
  const ev = eventEmitter(issue, instance, item.workerSessionId, "needs_human", issue.currentRound);
  const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
  for (const type of capEscalationEvents()) {
    ev.emit(type, {
      actorType: "developer",
      payload: {
        ...workerSessionPayload({
          runtime: session?.runtime ?? null,
          model: session?.model ?? null,
          sessionId: item.workerSessionId ?? "",
          worktreePath: session?.worktreePath,
        }),
        outcome: outcome.kind,
        reason,
        branch: outcome.branch,
        baseBranch: outcome.baseBranch,
        prNumber: outcome.prNumber,
        headSha: outcome.headSha,
      },
    });
  }
  applyProjectionTransition(
    issue,
    { issueStatus: "needs_human", currentOwner: "human", currentIntent: reason, events: capEscalationEvents() },
    {}
  );
  const action = createHumanAction({
    issueId: issue.id,
    workflowInstanceId: instance.id,
    actionType: "policy_escalation",
    reason,
    question: questionFor("policy_escalation", reason),
    evidence: {
      ...evidence,
      [factsKey]: {
        branch: outcome.branch,
        baseBranch: outcome.baseBranch,
        prNumber: outcome.prNumber,
        headSha: outcome.headSha,
      },
    },
    responseOptions: responseOptionsFor("policy_escalation"),
  });
  ev.emit("human_action.requested", { payload: { actionType: "policy_escalation", actionId: action.id } });
  return {
    applied: true,
    issueStatus: "needs_human",
    nextWorkItemId: null,
    humanActionId: action.id,
    instanceCompleted: false,
  };
}

/**
 * NOT-311: the CI wait passed its ceiling — hand to a human with the PR and head SHA
 * CI never proved, without spending infra attempts. Mirrors the usage-cap ceiling
 * escalation (worker.failed + needs_human + policy_escalation).
 */
export function routeChecksWaitEscalation(
  issue: Issue,
  instance: WorkflowInstance,
  item: WorkItem,
  pending: ChecksPendingOutcome
): ApplyResult {
  const payload = parseWorkItemPayload(item.payloadJson);
  const firstDeferredAt = checksWaitDeferralStartedAt(payload) ?? pending.waitStartedAt;
  const reason = formatChecksWaitEscalationReason(
    pending,
    firstDeferredAt,
    checksQueuedDeferralStartedAt(payload)
  );
  const role = item.kind === "developer" ? "developer" : "reviewer";

  const ev = eventEmitter(issue, instance, item.workerSessionId, "needs_human", issue.currentRound);
  for (const type of capEscalationEvents()) {
    const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
    ev.emit(type, {
      actorType: role,
      payload: {
        ...workerSessionPayload({
          runtime: session?.runtime ?? null,
          model: session?.model ?? null,
          sessionId: item.workerSessionId ?? "",
          worktreePath: session?.worktreePath,
        }),
        outcome: "checks_pending",
        reason: pending.reason,
        branch: pending.branch,
        prNumber: pending.prNumber,
        headSha: pending.headSha,
      },
    });
  }

  if (isOperatorRoundPayload(item.payloadJson)) {
    const held = holdOperatorRoundTx({
      issue,
      workflowInstanceId: instance.id,
      reason,
      question: `${reason} Resume development, or close the issue?`,
      stage: "ci",
    });
    return {
      applied: true,
      issueStatus: "needs_human",
      nextWorkItemId: null,
      humanActionId: held.humanActionId,
      instanceCompleted: false,
    };
  }

  applyProjectionTransition(
    issue,
    {
      issueStatus: "needs_human",
      currentOwner: "human",
      currentIntent: reason,
      events: capEscalationEvents(),
    },
    {}
  );

  const action = createHumanAction({
    issueId: issue.id,
    workflowInstanceId: instance.id,
    actionType: "policy_escalation",
    reason,
    question: questionFor("policy_escalation", reason),
    evidence: { checksPending: { ...pending, firstDeferredAt } },
    responseOptions: responseOptionsFor("policy_escalation"),
  });
  ev.emit("human_action.requested", { payload: { actionType: "policy_escalation", actionId: action.id } });

  return {
    applied: true,
    issueStatus: "needs_human",
    nextWorkItemId: null,
    humanActionId: action.id,
    instanceCompleted: false,
  };
}

/**
 * Deferral ceiling exceeded — escalate with cap evidence without spending infra attempts.
 * Used when applyCompletion or the worker loop cannot defer any longer.
 */
export function routeCapEscalation(
  issue: Issue,
  instance: WorkflowInstance,
  item: WorkItem,
  cap: UsageCappedOutcome
): ApplyResult {
  const payload = parseWorkItemPayload(item.payloadJson);
  const firstDeferredAt = usageCapDeferralStartedAt(payload) ?? new Date().toISOString();
  const reason = formatCapEscalationReason(cap, firstDeferredAt);
  const role = item.kind === "developer" ? "developer" : "reviewer";

  const ev = eventEmitter(issue, instance, item.workerSessionId, "needs_human", issue.currentRound);
  for (const type of capEscalationEvents()) {
    const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
    ev.emit(type, {
      actorType: role,
      payload: {
        ...workerSessionPayload({
          runtime: session?.runtime,
          model: session?.model,
          sessionId: item.workerSessionId ?? "",
          worktreePath: session?.worktreePath,
        }),
        outcome: "usage_capped",
        until: cap.until,
        reason: cap.reason,
        evidence: cap.evidence,
      },
    });
  }

  applyProjectionTransition(
    issue,
    {
      issueStatus: "needs_human",
      currentOwner: "human",
      currentIntent: reason,
      events: capEscalationEvents(),
    },
    {}
  );

  const action = createHumanAction({
    issueId: issue.id,
    workflowInstanceId: instance.id,
    actionType: "policy_escalation",
    reason,
    question: questionFor("policy_escalation", reason),
    evidence: { usageCap: cap, firstDeferredAt },
    responseOptions: responseOptionsFor("policy_escalation"),
  });
  ev.emit("human_action.requested", { payload: { actionType: "policy_escalation", actionId: action.id } });

  return {
    applied: true,
    issueStatus: "needs_human",
    nextWorkItemId: null,
    humanActionId: action.id,
    instanceCompleted: false,
  };
}

export function routeAppliedOutcome(
  issue: Issue,
  instance: WorkflowInstance,
  item: WorkItem,
  outcome: DeveloperOutcome | ReviewerOutcome,
  authFailure?: AuthFailureRouting,
  postSyncPreserved?: PostSyncCiRepairMarker | null,
  reviewerFailover?: ReviewerFailoverContext
): ApplyResult {
  return item.kind === "developer"
    ? applyDeveloper(issue, instance, item, outcome as DeveloperOutcome, authFailure, postSyncPreserved ?? null)
    : applyReviewer(issue, instance, item, outcome as ReviewerOutcome, authFailure, reviewerFailover);
}

interface EventEmitter {
  emit: (type: WorkflowEventType, opts?: EmitOpts) => WorkflowEvent;
}
interface EmitOpts {
  actorType?: "system" | "developer" | "reviewer" | "human";
  payload?: unknown;
  artifactRef?: string | null;
}

function eventEmitter(
  issue: Issue,
  instance: WorkflowInstance,
  workerSessionId: string | null,
  stage: string,
  round: number
): EventEmitter {
  let causation: string | null = null;
  return {
    emit(type, opts) {
      const evt = appendWorkflowEvent({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        workerSessionId,
        type,
        actorType: opts?.actorType ?? (type.startsWith("worker.") ? "developer" : "system"),
        stage,
        round,
        payload: opts?.payload,
        artifactRef: opts?.artifactRef ?? null,
        causationEventId: causation,
      });
      causation = evt.id;
      return evt;
    },
  };
}

/**
 * NOT-169: a publishOnly work item runs the no-agent publish path (no CLI spawn, no
 * agent.started/agent.completed). Its worker terminal event carries `publishOnly: true`
 * so a publish-only recovery is distinguishable from an agent retry in the timeline
 * and in interval derivation.
 */
function isPublishOnlyItem(item: WorkItem): boolean {
  try {
    if (!item.payloadJson) return false;
    return (JSON.parse(item.payloadJson) as { publishOnly?: unknown }).publishOnly === true;
  } catch {
    return false;
  }
}

function applyProjectionTransition(issue: Issue, projection: IssueProjection, patch: TransitionIssuePatch): void {
  transitionIssue(issue.id, projection.issueStatus, {
    currentOwner: projection.currentOwner,
    currentIntent: projection.currentIntent,
    ...patch,
  });
}

function applyDeveloper(
  issue: Issue,
  instance: WorkflowInstance,
  item: WorkItem,
  outcome: DeveloperOutcome,
  authFailure?: AuthFailureRouting,
  postSyncPreserved?: PostSyncCiRepairMarker | null
): ApplyResult {
  // NOT-961: the operator round's handoff never goes back to a reviewer, and its red CI
  // never spends a CI-repair round — both resolve here. Every other outcome (crash,
  // timeout, adapter error) takes the normal developer route; its retries keep the
  // operator marker (applyEffect) and its escalations mark the round held.
  const operatorItem = isOperatorRoundPayload(item.payloadJson);
  if (operatorItem && (outcome.kind === "clean_handoff" || outcome.kind === "checks_failed")) {
    return applyOperatorHandoff(issue, instance, item, outcome);
  }
  // NOT-1534: the post-sync CI repair changed nothing beyond the base merge
  // (proven pre-txn in applyCompletion; the handoff already required green
  // checks on this exact head) — preserve the approval onto the repaired
  // head and park for the pinned finalize instead of spending a re-review.
  // The finalize's ready gate re-verifies green checks on the exact head
  // before any merge in production.
  if (postSyncPreserved && outcome.kind === "clean_handoff") {
    const evPreserve = eventEmitter(issue, instance, item.workerSessionId, "repairing", issue.currentRound);
    evPreserve.emit("worker.completed", {
      actorType: "developer",
      payload: { outcome: outcome.kind, postSyncCiRepairPreserved: true },
    });
    evPreserve.emit("pull_request.opened", {
      actorType: "system",
      payload: {
        prNumber: outcome.prNumber,
        prUrl: outcome.prUrl,
        headSha: outcome.headSha,
        baseSha: outcome.baseSha,
        branch: outcome.branch,
      },
      artifactRef: outcome.prUrl,
    });
    transitionIssue(issue.id, "final_review", {
      currentOwner: "system",
      currentIntent: AUTO_MERGE_INTENT,
      branch: outcome.branch,
      headSha: outcome.headSha,
      baseSha: outcome.baseSha,
      prNumber: outcome.prNumber,
      prUrl: outcome.prUrl,
    });
    recordMergeApproval({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      headSha: outcome.headSha,
      source: postSyncPreserved.approvedSource,
      stage: "final_review",
      round: issue.currentRound,
      actorType: "system",
    });
    appendWorkflowEvent({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      workerSessionId: null,
      type: "auto_merge.post_sync_ci_approval_preserved",
      actorType: "system",
      stage: "final_review",
      round: issue.currentRound,
      payload: {
        approvedHeadSha: postSyncPreserved.approvedHeadSha,
        syncedHeadSha: postSyncPreserved.syncedHeadSha,
        repairedHeadSha: outcome.headSha,
      },
    });
    return {
      applied: true,
      issueStatus: "final_review",
      nextWorkItemId: null,
      humanActionId: null,
      instanceCompleted: false,
      pendingAutoMerge: true,
    };
  }
  const route = routeDeveloperOutcome(outcome, {
    currentRound: issue.currentRound,
    maxReviewRounds: issue.maxReviewRounds,
    infraAttempts: issue.infraAttempts,
    maxInfraAttempts: issue.maxInfraAttempts,
    ciAttempts: issue.ciAttempts,
    maxCiAttempts: issue.maxCiAttempts,
    ...(authFailure ? { authFailure } : {}),
  });
  const { projection, effect, advance } = projectDeveloperRoute(route, issue.status, issue.currentRound);

  const ev = eventEmitter(issue, instance, item.workerSessionId, projection.issueStatus, issue.currentRound);

  const patch: TransitionIssuePatch = {};
  for (const type of projection.events) {
    if (type === "pull_request.opened" && outcome.kind === "clean_handoff") {
      ev.emit("pull_request.opened", {
        actorType: "system",
        payload: {
          prNumber: outcome.prNumber,
          prUrl: outcome.prUrl,
          headSha: outcome.headSha,
          baseSha: outcome.baseSha,
          branch: outcome.branch,
        },
        artifactRef: outcome.prUrl,
      });
      patch.branch = outcome.branch;
      patch.headSha = outcome.headSha;
      patch.baseSha = outcome.baseSha;
      patch.prNumber = outcome.prNumber;
      patch.prUrl = outcome.prUrl;
    } else if (type === "worker.completed" || type === "worker.failed") {
      // NOT-109: finish events use the developer role badge (same as worker.started).
      // NOT-113: worker.failed carries a human-readable reason (same pattern as worker.deferred).
      const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
      const payload: Record<string, unknown> = {
        ...workerSessionPayload({
          runtime: session?.runtime,
          model: session?.model,
          sessionId: item.workerSessionId ?? session?.id ?? "",
          worktreePath: session?.worktreePath,
        }),
        outcome: outcome.kind,
        // NOT-169: distinguish a no-agent publish-only recovery from an agent retry.
        ...(isPublishOnlyItem(item) ? { publishOnly: true } : {}),
      };
      if (type === "worker.failed") {
        // Do not read session.errorJson here — worker-loop writes it only *after*
        // applyCompletion. Reason comes from outcome / logPath / route (same sources
        // the eventual errorJson is built from).
        payload.reason = reasonForWorkerFailedEvent({
          outcome,
          routeReason: "reason" in route ? route.reason : null,
          logPath: session?.logPath,
          runtime: session?.runtime ?? undefined,
        });
      }
      const emitted = ev.emit(type, {
        actorType: "developer",
        payload,
      });
      if (type === "worker.failed") {
        // NOT-171: normalized cause evidence, same classifier as recovery. Append-only;
        // the event payload reason and session errorJson stay untouched.
        recordCausesForWorkerFailedEvent({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          event: emitted,
          outcomeKind: outcome.kind,
          outcomeReason: "reason" in outcome ? (outcome.reason ?? null) : null,
          routeReason: "reason" in route ? route.reason : null,
          // NOT-171: observed failures are never presumed-dead reclaims — not even
          // for publish-only items. The recovery flag (and its coordinator_crash /
          // host_sleep signal) comes only from the recovery path
          // (recovery.ts emitPresumedDeadFailed), which always carries the
          // presumed-dead marker. Passing "republish" here demoted real
          // publish/auth/provider causes to consequences.
          recovery: null,
        });
      }
    } else {
      ev.emit(type);
    }
  }

  applyProjectionTransition(issue, projection, patch);
  if (advance === "review") incrementIssueRound(issue.id);
  else if (advance === "infra") incrementIssueInfraAttempts(issue.id);
  // NOT-313: a CI-repair retry spends ci_attempts, never infra_attempts.
  else if (advance === "ci") incrementIssueCiAttempts(issue.id);
  const issueNow = getIssue(issue.id)!;

  if (operatorItem && effect.kind === "human_action") {
    // The session itself failed past its infra budget — the round stops here, once.
    updateOperatorRound(issue.id, { outcome: "needs_human", holdReason: effect.reason });
    ev.emit("operator_round.held", { payload: { reason: effect.reason, stage: "session" } });
  }
  return applyEffect(issue, instance, effect, route, issueNow, ev, item.id, undefined, null, outcome);
}

/**
 * NOT-961: evaluates the operator session's report against the carried findings and
 * the coordinator-verified head. Success parks the issue for follow-up filing (then the
 * guarded merge); anything else — red CI, missing/failed validation, an unresolved
 * blocker, a stale SHA, or a spec/secret exception — opens exactly one needs_human hold.
 * NOT-1008: the three repairable report-shape failures (missing/invalid disposition,
 * duplicate or unknown fingerprints) re-ask once instead of holding; see below.
 */
function applyOperatorHandoff(
  issue: Issue,
  instance: WorkflowInstance,
  item: WorkItem,
  outcome: Extract<DeveloperOutcome, { kind: "clean_handoff" | "checks_failed" }>
): ApplyResult {
  const round = getOperatorRoundForIssue(issue.id);
  const ev = eventEmitter(issue, instance, item.workerSessionId, issue.status, issue.currentRound);
  const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
  ev.emit("worker.completed", {
    actorType: "developer",
    payload: {
      ...workerSessionPayload({
        runtime: session?.runtime,
        model: session?.model,
        sessionId: item.workerSessionId ?? session?.id ?? "",
        worktreePath: session?.worktreePath,
      }),
      outcome: outcome.kind,
      operatorRound: true,
    },
  });
  // A publish-only retry carries no transcript — it reuses the report the session persisted.
  // NOT-1008: a schema-failed report persists as null, so its extraction error rides
  // along (`reportError`, persisted at extraction) or the replay would lose the
  // repairable classification and hold without the one re-ask.
  const rawEnvelope =
    outcome.operatorReport ??
    (round?.report
      ? { report: round.report }
      : { report: null, error: round?.reportError ?? "the operator session ended without an operator-round report" });
  // Redacted before anything is emitted or persisted — the timeline event, the stored
  // round and the issue API only ever see the redacted report.
  const envelope = {
    ...rawEnvelope,
    report: rawEnvelope.report ? redactOperatorReport(rawEnvelope.report) : null,
  };
  const verifiedHeadSha = outcome.kind === "clean_handoff" ? outcome.headSha : null;
  if (envelope.report) {
    ev.emit("operator_round.reported", {
      actorType: "developer",
      payload: {
        findings: envelope.report.findings,
        validation: envelope.report.validation ?? null,
        finalSha: envelope.report.finalSha ?? null,
        verifiedHeadSha,
        exceptionKind: envelope.report.exception?.kind ?? null,
      },
    });
  }
  // NOT-1008: capture the pinned head BEFORE persisting this handoff. The first
  // clean handoff pins its verified head; a later (re-ask) handoff must never
  // overwrite it — the re-ask resubmits on that head with no new edits, so a
  // changed verified head is rejected by evaluateOperatorHandoff below instead
  // of silently re-pinning (and merging) whatever head the re-ask produced.
  const pinnedHeadSha = round?.validatedHeadSha ?? null;
  if (round) {
    updateOperatorRound(issue.id, {
      report: envelope.report,
      // NOT-1008: keep the latest extraction error beside the (possibly null)
      // report so a later publish-only replay classifies the same failure.
      reportError: envelope.error ?? null,
      ...(verifiedHeadSha && !pinnedHeadSha ? { validatedHeadSha: verifiedHeadSha } : {}),
      workItemId: item.id,
    });
  }

  const base = {
    applied: true as const,
    nextWorkItemId: null,
    instanceCompleted: false,
  };

  if (outcome.kind === "checks_failed") {
    const details = outcome.details?.trim() ? outcome.details.trim() : "CI checks failed.";
    const reason = `Operator round held: CI failed on the operator round's head — no further repair runs automatically. ${details}`;
    const held = holdOperatorRoundTx({
      issue,
      workflowInstanceId: instance.id,
      reason,
      question: `${reason} Resume development, or close the issue?`,
      stage: "ci",
    });
    return { ...base, issueStatus: getIssue(issue.id)!.status, humanActionId: held.humanActionId };
  }

  // Record the coordinator-verified PR identity before deciding.
  transitionIssue(issue.id, issue.status, {
    currentOwner: "system",
    currentIntent: "Operator round: evaluating report",
    branch: outcome.branch,
    headSha: outcome.headSha,
    baseSha: outcome.baseSha,
    prNumber: outcome.prNumber,
    prUrl: outcome.prUrl,
  });
  const decision = evaluateOperatorHandoff({
    report: envelope.report,
    reportError: envelope.error,
    findings: round?.findings ?? [],
    verifiedHeadSha: outcome.headSha,
    startHeadSha: round?.startHeadSha ?? null,
    reportReaskAttempts: round?.reportReaskAttempts ?? 0,
    pinnedHeadSha,
    // `[ci]`-owned unavailable commands defer to the PR-checks gate from the
    // frozen snapshot criteria, never from live issue edits.
    acceptanceCriteria: snapshotAcceptanceCriteria(issue),
    executionContract: snapshotExecutionContract(issue),
  });
  // `[ci]`-owned unavailable commands are recorded on the round itself (not
  // only on the decision/timeline) so the round record shows what was left
  // to CI at the verified head.
  if (
    round &&
    (decision.kind === "proceed" || decision.kind === "hold") &&
    decision.deferredToCi &&
    decision.deferredToCi.length > 0
  ) {
    updateOperatorRound(issue.id, { deferredToCi: decision.deferredToCi });
  }
  // NOT-1008: a repairable report error (missing/invalid disposition, duplicate or
  // unknown fingerprints) re-asks the operator once on the same branch/head instead
  // of holding a finished PR for a human. No runtime here resumes a finished
  // developer session, so the re-ask is a fresh operator item; its prompt (built
  // from the round record in developer-effect) carries the payload-free error and
  // the carried fingerprints and asks only for a corrected report block. The
  // spend is reserved atomically in this transaction, so a restart or replay can
  // never re-ask twice — the loser falls through to the hold below.
  if (decision.kind === "reask" && round) {
    const errorText = redactSensitive(decision.error);
    if (reserveOperatorReportReask(issue.id, errorText)) {
      const next = enqueueWorkItem({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        kind: "developer",
        round: item.round,
        payload: {
          [OPERATOR_ROUND_PAYLOAD_KEY]: true,
          profileSnapshot: queuedProfileSnapshot(issue, "developer"),
        },
        idempotencyKey: `${instance.id}:developer:${item.round}:operator:reask:${item.id}`,
      });
      updateOperatorRound(issue.id, { workItemId: next.id, outcome: "running" });
      transitionIssue(issue.id, getIssue(issue.id)!.status, {
        currentOwner: "developer",
        currentIntent: "Operator round: re-asking for a corrected report",
      });
      ev.emit("operator_round.started", {
        payload: {
          trigger: round.trigger,
          headSha: outcome.headSha,
          branch: outcome.branch,
          workItemId: next.id,
          findings: round.findings,
          reask: true,
          reportReaskAttempts: 1,
          validationError: errorText,
        },
      });
      return { ...base, nextWorkItemId: next.id, humanActionId: null, issueStatus: getIssue(issue.id)!.status };
    }
    const reason = `${decision.reason} A re-ask for a corrected operator-round report was already tried once.`;
    const held = holdOperatorRoundTx({
      issue: getIssue(issue.id)!,
      workflowInstanceId: instance.id,
      reason,
      question: `${reason} Resume development, or close the issue?`,
      stage: "handoff",
    });
    return { ...base, issueStatus: getIssue(issue.id)!.status, humanActionId: held.humanActionId };
  }
  // NOT-1081: an unavailable-commands hold is otherwise-proceeding — route it
  // through filing (follow-ups file exactly once there) and let
  // finalizeOperatorRound open the operator_verification hold afterwards.
  if (decision.kind === "hold" && decision.unavailable && round) {
    updateOperatorRound(issue.id, { outcome: "filing" });
    transitionIssue(issue.id, issue.status, { currentOwner: "system", currentIntent: OPERATOR_FILING_INTENT });
    return {
      ...base,
      issueStatus: getIssue(issue.id)!.status,
      humanActionId: null,
      pendingOperatorFinalize: true,
    };
  }
  if (decision.kind === "hold" || !round) {
    const reason = decision.kind === "hold" ? decision.reason : "Operator round held: the round record is missing.";
    const held = holdOperatorRoundTx({
      issue: getIssue(issue.id)!,
      workflowInstanceId: instance.id,
      reason,
      question: decision.kind === "hold" ? decision.question : `${reason} Resume development, or close the issue?`,
      ...(decision.kind === "hold" && decision.exception ? { exception: decision.exception } : {}),
      ...(decision.kind === "hold" && decision.unavailable ? { unavailable: decision.unavailable } : {}),
      stage: "handoff",
    });
    return { ...base, issueStatus: getIssue(issue.id)!.status, humanActionId: held.humanActionId };
  }
  updateOperatorRound(issue.id, { outcome: "filing" });
  transitionIssue(issue.id, issue.status, { currentOwner: "system", currentIntent: OPERATOR_FILING_INTENT });
  return {
    ...base,
    issueStatus: getIssue(issue.id)!.status,
    humanActionId: null,
    pendingOperatorFinalize: true,
  };
}

/**
 * Rendered-UI evidence-only switch support: the coordinator's own
 * missing/invalid rendered-evidence state for `headSha`, reusing the
 * reviewer-visual-evidence hold (`readVisualEvidenceHold`) and the
 * visual-QA receipt classification (`readLatestVisualQa`) — a merged/failed
 * CI capture set, a rejected or unavailable developer receipt, or a
 * verified receipt bound to a stale head all read as missing/invalid for
 * this head. A `not_required` receipt claims no UI surface and is not a
 * missing-evidence classification.
 */
function coordinatorVisualEvidenceMissingOrInvalid(
  issueId: string,
  headSha: string
): { missing: boolean; reason: string | null } {
  const hold = readVisualEvidenceHold(issueId, headSha);
  if (hold) return { missing: true, reason: hold.reason };
  const qa = readLatestVisualQa(issueId);
  if (!qa) return { missing: false, reason: null };
  if (qa.kind === "rejected") {
    const bound = qa.content.expectedHeadSha.trim().toLowerCase() === headSha.trim().toLowerCase();
    return bound ? { missing: true, reason: qa.content.reason } : { missing: false, reason: null };
  }
  const content = qa.content;
  if (content.status === "unavailable") {
    return { missing: true, reason: content.capability ?? "developer visual QA unavailable" };
  }
  if (content.status === "verified") {
    const bound = content.headSha?.trim().toLowerCase() ?? null;
    const pinned = headSha.trim().toLowerCase();
    return bound !== null && bound === pinned
      ? { missing: false, reason: null }
      : {
          missing: true,
          reason: "developer visual QA receipt is bound to a different head than the reviewed head",
        };
  }
  return { missing: false, reason: null };
}

/**
 * Rendered-UI evidence-only review switch: when a Muse-developed issue's
 * review routes to another developer attempt (repair round, or the one
 * operator round at exhaustion) with zero code blockers and only
 * missing/invalid rendered visual evidence blocking it, the next attempt
 * runs on Claude Dev instead of retrying Muse — `developer_agent_id`
 * updated once, same branch/PR, one `issue.reassigned` event naming the
 * review round and reason. Any code blocker, a non-Muse developer, or a
 * prior switch (either routing rule, durable in the event log) disables
 * it. The reviewer is never changed — never to Codex Dev either; when the
 * switch makes developer == reviewer the event notes it and the reviewer
 * stays. Returns the issue the enqueue must snapshot profiles from.
 */
function switchDeveloperForEvidenceOnlyReview(opts: {
  issue: Issue;
  instance: WorkflowInstance;
  item: WorkItem;
  route: ReturnType<typeof routeReviewerOutcome>;
  verdictResult: ReviewerResult;
  stage: string;
}): Issue {
  const { issue, route, verdictResult } = opts;
  if (route.next !== "retry_developer_with_findings" && route.next !== "operator_round") {
    return issue;
  }
  if (!issue.developerAgentId || !issue.headSha) return issue;
  const developer = getAgent(issue.developerAgentId);
  if (!developer || developer.runtime !== "muse_code") return issue;
  if (hasRenderedUiDeveloperSwitch(listWorkflowEventsForIssue(issue.id))) return issue;

  const coordinator = coordinatorVisualEvidenceMissingOrInvalid(issue.id, issue.headSha);
  const assessment = assessEvidenceOnlyReview({
    result: verdictResult,
    coordinatorMissingOrInvalid: coordinator.missing,
    assessmentRecordsNotRun: evidenceAssessmentRecordsVisualNotRun(verdictResult.evidenceAssessment),
    assessmentIsVisualEvidence: textIsVisualEvidenceBlockerText(
      `${verdictResult.evidenceAssessment} ${verdictResult.acceptanceCriteriaAssessment}`
    ),
  });
  if (!assessment.evidenceOnly) return issue;

  const fromDeveloperAgentId = issue.developerAgentId;
  const developerEqualsReviewer = issue.reviewerAgentId === RENDERED_UI_CLAUDE_DEVELOPER_ID;
  setIssueDeveloperAgentId(issue.id, RENDERED_UI_CLAUDE_DEVELOPER_ID);
  const detail =
    coordinator.reason ??
    (assessment.visualEvidenceFingerprints.length > 0
      ? `visual-evidence blockers: ${assessment.visualEvidenceFingerprints.join(", ")}`
      : "reviewer recorded visual QA not run");
  appendWorkflowEvent({
    issueId: issue.id,
    workflowInstanceId: opts.instance.id,
    workerSessionId: opts.item.workerSessionId,
    type: "issue.reassigned",
    actorType: "system",
    stage: opts.stage,
    round: issue.currentRound,
    payload: {
      [RENDERED_UI_DEVELOPER_SWITCH_KEY]: EVIDENCE_ONLY_REVIEW_SWITCH,
      fromDeveloperAgentId,
      toDeveloperAgentId: RENDERED_UI_CLAUDE_DEVELOPER_ID,
      reviewerAgentId: issue.reviewerAgentId,
      reviewRound: issue.currentRound,
      headSha: issue.headSha,
      visualEvidenceFingerprints: assessment.visualEvidenceFingerprints,
      codeBlockingFingerprints: assessment.codeBlockingFingerprints,
      coordinatorMissingOrInvalid: assessment.coordinatorMissingOrInvalid,
      assessmentRecordsNotRun: assessment.assessmentRecordsNotRun,
      assessmentIsVisualEvidence: assessment.assessmentIsVisualEvidence,
      reason:
        `Evidence-only review switch (round ${issue.currentRound}): the review requested changes ` +
        `with zero code blockers — only missing/invalid rendered visual evidence blocked it (${detail}); ` +
        `the next developer attempt is routed from Muse Dev to Claude Dev on the same branch/PR. ` +
        `Reviewer unchanged.` +
        (developerEqualsReviewer
          ? ` Developer and reviewer are now both Claude Dev; the reviewer was kept unchanged and Codex Dev was not substituted.`
          : ""),
      ...(developerEqualsReviewer ? { developerEqualsReviewer: true } : {}),
    },
  });
  return { ...issue, developerAgentId: RENDERED_UI_CLAUDE_DEVELOPER_ID };
}

function applyReviewer(
  issue: Issue,
  instance: WorkflowInstance,
  item: WorkItem,
  outcome: ReviewerOutcome,
  authFailure?: AuthFailureRouting,
  reviewerFailover?: ReviewerFailoverContext
): ApplyResult {
  // NOT-1714: revalidate the pre-transaction health-refresh pick against the
  // live candidate list inside the routing transaction (the cap path's
  // fence): a candidate that stopped being structurally eligible, or gained
  // a blocking stored cap, is dropped so routing falls back to its legacy
  // route / exhaustion hold instead of dispatching to an ineligible profile.
  let failoverCtx = reviewerFailover;
  if (failoverCtx?.candidates?.length) {
    const failedIds = new Set<string>(failoverCtx.previouslyFailedReviewerIds ?? []);
    if (failoverCtx.failedReviewerAgentId) failedIds.add(failoverCtx.failedReviewerAgentId);
    const eligibleIds = new Set(
      listUsageCapFallbackCandidates(issue, "reviewer", null, failedIds).map((a) => a.id)
    );
    const candidates = failoverCtx.candidates.filter((c) => {
      if (!eligibleIds.has(c.agentId)) return false;
      const agent = getAgent(c.agentId);
      if (!agent) return false;
      return !hasBlockingStoredCap(capacityAccountKey(agent.runtime, resolveProfileModel(agent)));
    });
    failoverCtx = { ...failoverCtx, candidates };
  }
  // NOT-1939: the blocking-basis context from the frozen snapshot demotes
  // untraced evidence requests before routing AND before the findings are
  // recorded / the review is persisted (so the freeze derivation later reads
  // the same non_blocking advice). The effective visual requirement is
  // computed authoritatively in reviewer-effect; here a screenshot mention
  // in the frozen criteria reads as required and anything else stays
  // unknown (undefined) rather than guessed not-required.
  const snapshotForReview = getTaskSnapshot(issue);
  const classifiedForReview = classifySnapshotCriteria(snapshotForReview);
  const blockingBasis: BlockingBasisContext = {
    ...classifiedForReview,
    visualReviewRequired: acceptanceCriteriaMentionScreenshots(snapshotForReview.acceptanceCriteria)
      ? true
      : undefined,
    redFirstGate: redFirstGateApplies(snapshotForReview.executionContract),
    ciGateRequired: classifiedForReview.ciCriteria.length > 0,
  };
  const frozenForReview = frozenStateFromEvents(listWorkflowEventsForIssue(issue.id), instance.id, blockingBasis);
  const effectiveOutcome: ReviewerOutcome =
    outcome.kind === "verdict"
      ? {
          ...outcome,
          result: demoteUnsupportedBlockingFindings(
            outcome.result,
            blockingBasis,
            new Set(frozenForReview.blockers.map((b) => b.fingerprint))
          ),
        }
      : outcome;
  let route: ReturnType<typeof routeReviewerOutcome> = routeReviewerOutcome(
    effectiveOutcome,
    {
      currentRound: issue.currentRound,
      maxReviewRounds: issue.maxReviewRounds,
      infraAttempts: issue.infraAttempts,
      maxInfraAttempts: issue.maxInfraAttempts,
      autoMerge: issue.autoMerge,
      // Operator already chose merge on this instance and the reviewed head
      // is Dealer's own base-sync of the approved head: an approval parks
      // for the pinned finalize instead of opening a fresh final_review
      // action after every base move. Only an approving verdict consumes
      // this — changes_requested keeps the normal repair route.
      humanMergeChoiceOnDealerSyncHead:
        outcome.kind === "verdict" &&
        hasHumanMergeChoiceOnDealerSyncHead(
          issue.id,
          instance.id,
          reviewerPinnedHeadSha(item.id) ?? issue.headSha ?? ""
        ),
      // NOT-961: the owner's rule applies once per issue.
      operatorRoundAvailable: getOperatorRoundForIssue(issue.id) == null,
      // NOT-1145: this attempt was itself the one deck-bootstrap retry when its
      // work-item payload carries the marker — a repeat failure then escalates
      // as infrastructure instead of retrying a second time in this round.
      reviewerDeckBootstrapRetrySpent:
        parseWorkItemPayload(item.payloadJson)[REVIEWER_DECK_BOOTSTRAP_RETRY_PAYLOAD_KEY] === true,
      // NOT-1901: recover the frozen first-blocking set from this instance's
      // persisted reviews (survives restart/reviewer change; an invalid
      // response never persisted as review.submitted cannot reset it), and
      // whether this attempt already spent the one corrected-verdict request.
      frozenBlockers: frozenForReview.blockers,
      lastReviewedSha: frozenForReview.lastReviewedSha,
      correctedVerdictSpent:
        parseWorkItemPayload(item.payloadJson)[REVIEWER_CORRECTED_VERDICT_PAYLOAD_KEY] === true,
      // NOT-1939: untraced evidence requests demote to advice before routing.
      blockingBasis,
      ...(authFailure ? { authFailure } : {}),
      // NOT-1714: health-refreshed next-reviewer context (prepared pre-txn).
      ...(failoverCtx ? { reviewerFailover: failoverCtx } : {}),
    },
    issue.headSha!
  );
  // NOT-184: a repair loop that keeps finding new blocking issues on the same file is not
  // converging — hand it to a human instead of queuing another developer round.
  let nonConvergence: NonConvergence | null = null;
  if (effectiveOutcome.kind === "verdict" && route.next === "retry_developer_with_findings") {
    nonConvergence = findNonConvergence(issue, instance, effectiveOutcome.result);
    if (nonConvergence) {
      route = {
        next: "human_action",
        actionType: "policy_escalation",
        reason: formatNonConvergenceReason(nonConvergence),
      };
    }
  }
  // Infrastructure reports in verdict envelopes must never resolve open findings.
  const hasVerdict = effectiveOutcome.kind === "verdict" && !isReviewerNotReviewedRoute(route);
  const verdictResult = hasVerdict && effectiveOutcome.kind === "verdict" ? normalizeReviewerResult(effectiveOutcome.result) : null;
  const { projection, effect, advance } = projectReviewerRoute(route, issue.currentRound, hasVerdict);

  const ev = eventEmitter(issue, instance, item.workerSessionId, projection.issueStatus, issue.currentRound);

  const patch: TransitionIssuePatch = {};
  for (const type of projection.events) {
    if (type === "review.submitted" && verdictResult) {
      ev.emit("review.submitted", { actorType: "reviewer", payload: verdictResult });
    } else if (type === "worker.completed" || type === "worker.failed") {
      const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
      const payload: Record<string, unknown> = {
        ...workerSessionPayload({
          runtime: session?.runtime,
          model: session?.model,
          sessionId: item.workerSessionId ?? session?.id ?? "",
          worktreePath: session?.worktreePath,
        }),
        outcome: outcome.kind,
        // NOT-169: publishOnly items never reach the reviewer path today, but keep the
        // marker symmetric so a future no-agent reviewer retry is distinguishable too.
        ...(isPublishOnlyItem(item) ? { publishOnly: true } : {}),
      };
      if (type === "worker.failed") {
        // See applyDeveloper: session.errorJson is not written until after applyCompletion.
        payload.reason = reasonForWorkerFailedEvent({
          outcome,
          routeReason: "reason" in route ? route.reason : null,
          logPath: session?.logPath,
          runtime: session?.runtime ?? undefined,
        });
      }
      const emitted = ev.emit(type, {
        actorType: "reviewer",
        payload,
      });
      if (type === "worker.failed") {
        // NOT-171: see applyDeveloper — observed failures never carry the recovery flag.
        recordCausesForWorkerFailedEvent({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          event: emitted,
          outcomeKind: outcome.kind,
          outcomeReason: "reason" in outcome ? (outcome.reason ?? null) : null,
          routeReason: "reason" in route ? route.reason : null,
          recovery: null,
        });
      }
    } else {
      ev.emit(type);
    }
  }
  // Record the newly observed head whenever the outcome IS a stale report — whether it's
  // being retried (retry_reviewer_at_new_head) or the infra budget is exhausted on this
  // very stale event (human_action). Gating on route.next alone missed the exhausted
  // case, leaving issue.headSha pointing at the stale pinned SHA a human "resume" would
  // then re-queue, going stale again immediately and escalating forever.
  if (outcome.kind === "stale") {
    patch.headSha = outcome.currentHeadSha;
  }

  // Thread reviewer findings across rounds (PRD §6.4) — every blocking/non-blocking finding.
  if (verdictResult) {
    for (const f of verdictResult.findings) {
      reconcileFinding({
        issueId: issue.id,
        fingerprint: f.fingerprint,
        severity: f.severity,
        title: f.title,
        rationale: f.rationale,
        file: f.file ?? null,
        line: f.line ?? null,
        round: issue.currentRound,
      });
    }
    // A completed review that no longer reports a finding closes it. Compared against the
    // normalized findings just reconciled above; failed, stale and verdict-less outcomes
    // never reach here, so they resolve nothing.
    resolveFindingsAbsentFromRound(
      issue.id,
      verdictResult.findings.map((f) => f.fingerprint)
    );
  }

  applyProjectionTransition(issue, projection, patch);
  if (advance === "review") incrementIssueRound(issue.id);
  else if (advance === "infra") incrementIssueInfraAttempts(issue.id);
  const issueNow = getIssue(issue.id)!;
  // Rendered-UI evidence-only switch: resolved before the effect enqueues
  // the next developer attempt so its profile snapshot carries Claude Dev.
  const effectiveIssue = verdictResult
    ? switchDeveloperForEvidenceOnlyReview({
        issue,
        instance,
        item,
        route,
        // Assess the reviewer's own result, not the normalized one: a bare
        // escalate acquires a synthetic coordinator finding during
        // normalization that is not a reviewer code blocker.
        verdictResult: effectiveOutcome.kind === "verdict" ? effectiveOutcome.result : verdictResult,
        stage: projection.issueStatus,
      })
    : issue;

  // NOT-1714: persist the next healthy reviewer BEFORE the retry enqueues,
  // with the audit event, so the queued snapshot (built from the issue's
  // reviewer assignment) and any post-reload re-dispatch both land on the
  // new profile at the identical head and round. Findings and the round
  // are untouched — only the reviewer assignment moves.
  let issueForEffect = effectiveIssue;
  if (route.next === "retry_reviewer" && route.nextReviewerAgentId) {
    const fromReviewerAgentId =
      route.failedReviewerAgentIds?.[route.failedReviewerAgentIds.length - 1] ?? issue.reviewerAgentId;
    setIssueReviewerAgentId(issue.id, route.nextReviewerAgentId);
    ev.emit("issue.reassigned", {
      actorType: "system",
      payload: {
        reason: route.reviewerFailoverReason ?? "reviewer_unavailable",
        fromReviewerAgentId,
        toReviewerAgentId: route.nextReviewerAgentId,
        headSha: route.headSha,
        round: issue.currentRound,
        failedReviewerAgentIds: route.failedReviewerAgentIds ?? [],
      },
    });
    issueForEffect = { ...effectiveIssue, reviewerAgentId: route.nextReviewerAgentId };
  }

  return applyEffect(issueForEffect, instance, effect, route, issueNow, ev, item.id, effectiveOutcome, nonConvergence);
}

/** Rounds at or before the latest non-convergence escalation are spent — a human already saw them. */
function findNonConvergence(issue: Issue, instance: WorkflowInstance, result: ReviewerResult): NonConvergence | null {
  let floorRound = 0;
  for (const action of listHumanActionsForIssue(issue.id)) {
    if (action.workflowInstanceId !== instance.id || !action.evidenceJson) continue;
    try {
      const evidence = JSON.parse(action.evidenceJson) as { nonConvergence?: { throughRound?: number } };
      floorRound = Math.max(floorRound, evidence.nonConvergence?.throughRound ?? 0);
    } catch {
      // unreadable evidence cannot name a floor
    }
  }
  const history = reviewHistoryFromEvents(listWorkflowEventsForIssue(issue.id), instance.id, {
    round: issue.currentRound,
    result,
  });
  return detectNonConvergence(history, issue.currentRound, floorRound);
}

type AnyRoute =
  | ReturnType<typeof routeDeveloperOutcome>
  | ReturnType<typeof routeReviewerOutcome>;

/** Every route that spends an infra or CI attempt (projection.ts's advance === "infra"
 * or "ci") repeats the same round/head, so its enqueue needs a suffix the plain
 * round/head key doesn't provide to avoid colliding with the previous (terminal)
 * attempt's key.
 * retry_reviewer_at_new_head belongs here too — a head that cycles A→B→A would otherwise
 * re-derive attempt A's ORIGINAL key (same round, same head) and collide with that
 * now-terminal work item, leaving the issue "reviewing" with no pending item. */
function isInfraRetry(route: AnyRoute): boolean {
  return (
    route.next === "retry_developer" ||
    route.next === "retry_publish" ||
    route.next === "retry_reviewer" ||
    route.next === "retry_reviewer_at_new_head"
  );
}

function applyEffect(
  issue: Issue,
  instance: WorkflowInstance,
  effect: ReturnType<typeof projectDeveloperRoute>["effect"],
  route: AnyRoute,
  issueNow: Issue,
  ev: EventEmitter,
  causativeItemId: string,
  reviewerOutcome?: ReviewerOutcome,
  nonConvergence?: NonConvergence | null,
  // NOT-1361: developer counterpart of reviewerOutcome, read only for the
  // setup-failure backoff flag below.
  developerOutcome?: DeveloperOutcome
): ApplyResult {
  const base = {
    applied: true as const,
    issueStatus: issueNow.status,
    nextWorkItemId: null as string | null,
    humanActionId: null as string | null,
    instanceCompleted: false,
  };

  if (effect.kind === "enqueue") {
    const kind = effect.workItem;
    // NOT-961: the operator round (and every infra retry of its developer item) carries
    // the operator marker so its handoff never goes back to a reviewer.
    const causative = getWorkItem(causativeItemId);
    const operatorItem =
      route.next === "operator_round" ||
      (kind === "developer" && causative?.kind === "developer" && isOperatorRoundPayload(causative.payloadJson));
    if (route.next === "operator_round") {
      const raw = reviewerOutcome?.kind === "verdict" ? reviewerOutcome.result.findings : [];
      const created = createOperatorRound({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        trigger: route.trigger,
        findings: raw.map((f) => ({
          fingerprint: f.fingerprint,
          severity: f.severity,
          title: f.title,
          rationale: f.rationale,
          file: f.file ?? null,
          line: f.line ?? null,
        })),
        startHeadSha: issueNow.headSha,
      });
      // Routing only offers the round when none exists, inside this same transaction.
      if (!created) throw new Error(`operator round already exists for issue ${issue.id}`);
    }
    const headSuffix = effect.atHeadSha ? `:${effect.atHeadSha}` : "";
    // Keyed on the causative (just-completed) work item's own id, not the infraAttempts
    // counter — that counter RESETS on a human policy_escalation:resume, so a post-resume
    // retry can re-derive the exact (round, infraAttempts) pair an earlier, now-terminal,
    // pre-escalation retry already used. A work-item id is a UUID, so keying on it can
    // never collide, regardless of any counter reset (reported and reproduced by the
    // reviewer: fail→retry→exhaust→resume→fail previously returned the stale pre-escalation
    // row instead of enqueueing a new one, stranding the issue with zero pending work).
    const attemptSuffix = isInfraRetry(route) ? `:retry-of:${causativeItemId}` : "";
    if (route.next === "retry_developer_with_findings") ev.emit("repair.started");
    let idempotencyKey = `${instance.id}:${kind}:${issueNow.currentRound}${headSuffix}${attemptSuffix}${
      route.next === "operator_round" ? ":operator" : ""
    }`;
    // NOT-333: a developer round that pushes nothing (e.g. a resume round that only
    // updates the PR description) re-derives the exact key of the already-terminal
    // reviewer item it follows — same instance, same round, same head — so the enqueue
    // dedupes against that done row and strands the issue in `reviewing` with no pending
    // work. A terminal duplicate gets the same `:retry-of:<causative work item id>`
    // shape the infra-retry path uses, so a new row is created; a still-active
    // (pending/leased) duplicate keeps deduping.
    if (kind === "reviewer" && attemptSuffix === "") {
      const existing = getWorkItemByIdempotencyKey(idempotencyKey);
      if (
        existing &&
        (existing.status === "done" || existing.status === "dead" || existing.status === "cancelled")
      ) {
        idempotencyKey += `:retry-of:${causativeItemId}`;
      }
    }
    // Setup failures spend the existing bounded infra budget. Persist
    // the wait on the successor so a coordinator restart cannot skip it.
    // NOT-1361: a coded Runner setup failure's reason leads with
    // `<failure.code>: …`, so the outcome's runnerSetupFailed flag carries
    // the setup signal the `run setup failed:` prefix used to.
    const setupOutcome = reviewerOutcome ?? developerOutcome;
    const setupRetry = (route.next === "retry_developer" || route.next === "retry_reviewer")
      && (route.reason.startsWith("run setup failed:")
        || (setupOutcome !== undefined && "runnerSetupFailed" in setupOutcome && setupOutcome.runnerSetupFailed === true));
    const next = enqueueWorkItem({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      kind,
      round: issueNow.currentRound,
      delayMs: setupRetry ? Math.min(600_000, 15_000 * 2 ** issue.infraAttempts) : 0,
      payload: {
        ...(effect.atHeadSha ? { inputSha: effect.atHeadSha } : {}),
        ...(effect.retryReason ? { retryReason: effect.retryReason } : {}),
        ...(effect.publishOnly ? { publishOnly: true } : {}),
        ...(effect.branch ? { branch: effect.branch } : {}),
        // NOT-1250: name the originating attempt whose unbound red-first
        // proof this publish-only retry may bind to the published head.
        // The latest unbound row's session is the origin even mid-chain
        // (an intermediate publish-only attempt stores nothing); the
        // causative item's session is the fallback when none is pending.
        ...(effect.publishOnly
          ? {
              redFirstProofSessionId:
                latestUnboundRedFirstProofSessionId(issue.id) ?? causative?.workerSessionId ?? null,
            }
          : {}),
        // NOT-368: persist that this infra retry spent the one transient auth retry.
        ...(effect.authTransientRetry ? { [AUTH_TRANSIENT_RETRY_PAYLOAD_KEY]: true } : {}),
        // NOT-1145: persist that this reviewer retry spent the one deck-bootstrap retry.
        ...(effect.reviewerDeckBootstrapRetry
          ? { [REVIEWER_DECK_BOOTSTRAP_RETRY_PAYLOAD_KEY]: true }
          : {}),
        // NOT-1901: persist that this reviewer retry spent the one corrected-verdict request.
        ...(effect.correctedVerdict ? { [REVIEWER_CORRECTED_VERDICT_PAYLOAD_KEY]: true } : {}),
        // NOT-1714: persist the failover chain so the next failure (including
        // after a reload) skips every profile already failed this round.
        ...(effect.failedReviewerAgentIds?.length
          ? { [REVIEWER_FAILOVER_FAILED_IDS_PAYLOAD_KEY]: effect.failedReviewerAgentIds }
          : {}),
        ...(operatorItem ? { [OPERATOR_ROUND_PAYLOAD_KEY]: true } : {}),
        profileSnapshot: queuedProfileSnapshot(issue, kind),
      },
      idempotencyKey,
    });
    if (operatorItem) {
      updateOperatorRound(issue.id, { workItemId: next.id });
      if (route.next === "operator_round") {
        const round = getOperatorRoundForIssue(issue.id)!;
        ev.emit("operator_round.started", {
          payload: {
            trigger: route.trigger,
            headSha: issueNow.headSha,
            branch: issueNow.branch,
            workItemId: next.id,
            findings: round.findings,
          },
        });
      }
    }
    return { ...base, nextWorkItemId: next.id };
  }

  if (effect.kind === "human_action") {
    const actionType = effect.actionType as HumanActionType;
    // A reviewer-side infra exhaustion (session_failed/publish_failed — not a verdict) is
    // the flavor where nothing is wrong with the code/PR itself; the reviewer's own attempt
    // just couldn't proceed. Tag the continuation so resolving "resume" can re-queue a
    // fresh REVIEWER at the still-valid pinned head instead of defaulting to a developer
    // round (which would be a wasted, unrelated re-implementation).
    // A review that never completed resumes on the reviewer, not the developer.
    const reviewFailed =
      ("reviewerDeckBootstrapFailure" in route && route.reviewerDeckBootstrapFailure === true) ||
      ("reviewIncomplete" in route && route.reviewIncomplete === true);
    const resumeAsReviewer =
      actionType === "policy_escalation" &&
      reviewerOutcome !== undefined &&
      (reviewerOutcome.kind !== "verdict" || reviewFailed);
    // NOT-221: a rejected push carries its divergence facts on the effect — stored as
    // action evidence so push_with_lease can later push the exact recorded SHAs.
    const pushDivergence =
      actionType === "policy_escalation" && !resumeAsReviewer
        ? (effect.pushDivergence ?? null)
        : null;
    // NOT-368: confirmed runtime login park — resolve re-probes before re-queueing.
    // Reviewer-origin parks keep resumeAsReviewer (re-queue reviewer) AND auth-park
    // evidence (so resolve still re-probes); the two are not mutually exclusive.
    const runtimeAuthPark =
      actionType === "policy_escalation" ? (effect.runtimeAuthPark ?? null) : null;
    // NOT-280: an unchanged worktree blocker (same fingerprint) lands on the action it
    // already raised — still open, or reopened when a Resume changed nothing — instead of
    // opening an identical one on every Resume.
    const blockerFingerprint = effect.kind === "human_action" ? (effect.blockerFingerprint ?? null) : null;
    if (blockerFingerprint) {
      const same = sameBlockerAction(issue.id, blockerFingerprint);
      if (same) {
        ev.emit("human_action.requested", {
          payload: { actionType: same.actionType, actionId: same.id, reopened: true, blockerFingerprint },
        });
        return { ...base, humanActionId: same.id };
      }
    }
    const action = createHumanAction({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      actionType,
      reason: effect.reason,
      question: questionFor(actionType, effect.reason, resumeAsReviewer, false, pushDivergence),
      // NOT-1145 repair: a bootstrap failure is not a submitted review, so
      // its verdict envelope is not stored as review evidence either; the
      // action reason carries the infrastructure failure (as for a
      // verdict-less session failure).
      evidence:
        reviewerOutcome?.kind === "verdict" && !reviewFailed
          ? { review: reviewerOutcome.result, ...(nonConvergence ? { nonConvergence } : {}) }
          : pushDivergence
            ? { [PUSH_DIVERGENCE_EVIDENCE_KEY]: pushDivergence }
            : runtimeAuthPark
              ? { [RUNTIME_AUTH_PARK_EVIDENCE_KEY]: runtimeAuthPark }
              : blockerFingerprint
                ? { [WORKTREE_BLOCKER_EVIDENCE_KEY]: { fingerprint: blockerFingerprint } }
                : undefined,
      // issueNow.headSha, not issue.headSha: a stale outcome that itself exhausted the
      // infra budget already patched the newly observed head onto the issue above — the
      // pre-transition issue param would still carry the stale SHA a "resume" must not reuse.
      continuationPreview: resumeAsReviewer
        ? { resumeRole: "reviewer", resumeHeadSha: issueNow.headSha }
        : nonConvergence
          ? { resumeRole: "developer", advanceRound: true }
          : undefined,
      responseOptions: responseOptionsFor(actionType, resumeAsReviewer, {
        pushDivergence: pushDivergence ?? undefined,
      }),
    });
    if (actionType === "final_review") ev.emit("final_review.requested");
    ev.emit("human_action.requested", { payload: { actionType, actionId: action.id } });
    return { ...base, humanActionId: action.id };
  }

  if (effect.kind === "auto_merge") {
    // NOT-747: the approval covers exactly the head this reviewer was pinned to —
    // the SHA reviewer-effect verified as both the reviewed revision and the live
    // PR head before publishing (the issue.headSha fallback mirrors its legacy
    // fallback). Recorded in this routing txn, with the park; with no SHA nothing
    // is recorded and finalize fails closed.
    // A carried human merge choice keeps its `final_review` source on the
    // synced head, so the choice survives the next Dealer base sync too.
    const approvedHeadSha = reviewerPinnedHeadSha(causativeItemId) ?? issueNow.headSha;
    if (approvedHeadSha) {
      recordMergeApproval({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        headSha: approvedHeadSha,
        source:
          route.next === "auto_merge" && route.humanMergeChoiceCarried ? "final_review" : "reviewer",
        stage: issueNow.status,
        round: issueNow.currentRound,
        actorType: "reviewer",
      });
    }
    return { ...base, pendingAutoMerge: true };
  }

  return base;
}

/** NOT-747: the `inputSha` a reviewer work item was pinned to (null when absent). */
function reviewerPinnedHeadSha(workItemId: string): string | null {
  const item = getWorkItem(workItemId);
  if (!item || item.kind !== "reviewer") return null;
  const sha = parseWorkItemPayload(item.payloadJson).inputSha;
  return typeof sha === "string" && sha ? sha : null;
}

/**
 * NOT-280: an action reopened for an unchanged blocker (`sameBlockerAction`) can be
 * resumed again — each Resume of it needs its own work item, so later resolutions of the
 * same action get an ordinal suffix. The first Resume keeps the plain action-keyed name.
 */
function resumeWorkItemKey(issueId: string, baseKey: string): string {
  const taken = new Set(listWorkItemsForIssue(issueId).map((w) => w.idempotencyKey));
  if (!taken.has(baseKey)) return baseKey;
  let n = 2;
  while (taken.has(`${baseKey}:${n}`)) n++;
  return `${baseKey}:${n}`;
}

/**
 * NOT-280: the issue's most recent action, when it was raised for exactly this worktree
 * blocker fingerprint and is either still open or was resolved by a Resume — reopened in
 * that case. Anything else in between (another action, a different choice, a changed
 * blocker) means state moved, so the caller raises a fresh action.
 */
function sameBlockerAction(issueId: string, fingerprint: string): HumanAction | null {
  const actions = listHumanActionsForIssue(issueId);
  const latest = actions[actions.length - 1];
  if (!latest?.evidenceJson) return null;
  try {
    const evidence = JSON.parse(latest.evidenceJson) as Record<string, { fingerprint?: unknown } | undefined>;
    if (evidence[WORKTREE_BLOCKER_EVIDENCE_KEY]?.fingerprint !== fingerprint) return null;
  } catch {
    return null;
  }
  if (latest.status === "open") return latest;
  try {
    const resolution = latest.resolutionJson ? (JSON.parse(latest.resolutionJson) as { choice?: unknown }) : null;
    if (resolution?.choice !== "resume") return null;
  } catch {
    return null;
  }
  return reopenHumanAction(latest.id);
}

/**
 * NOT-194: true when the action is a merge-failure escalation (evidence carries
 * `mergeFailure: true`). Pre-NOT-194 open merge-failure actions have no such evidence and
 * read as ordinary policy_escalations — that is what keeps their `resume` path working.
 */
export function isMergeFailureAction(action: { evidenceJson: string | null }): boolean {
  if (!action.evidenceJson) return false;
  try {
    return (JSON.parse(action.evidenceJson) as Record<string, unknown>)[MERGE_FAILURE_EVIDENCE_KEY] === true;
  } catch {
    return false;
  }
}

/**
 * NOT-221: parses the diverged-push facts off a policy_escalation's evidence. Null for
 * every other action — including behind-only push evidence and legacy pre-NOT-221
 * `unpushed_commit` escalations, which carry no structured facts at all.
 */
export function parsePushDivergenceEvidence(action: {
  evidenceJson: string | null;
}): PushDivergenceEvidence | null {
  if (!action.evidenceJson) return null;
  try {
    const evidence = JSON.parse(action.evidenceJson) as Record<string, unknown>;
    const facts = evidence[PUSH_DIVERGENCE_EVIDENCE_KEY] as PushDivergenceEvidence | undefined;
    if (!facts || typeof facts !== "object") return null;
    if (typeof facts.branch !== "string" || typeof facts.localSha !== "string") return null;
    if (typeof facts.remoteSha !== "string") return null;
    if (facts.relationship !== "diverged" && facts.relationship !== "behind") return null;
    return facts;
  } catch {
    return null;
  }
}

/**
 * NOT-221: true when the action is a diverged-push escalation (evidence carries
 * `pushDivergence` with relationship "diverged"). Pre-NOT-221 open unpushed_commit
 * actions have no such evidence and read as ordinary policy_escalations — that is what
 * keeps their `resume` path working.
 */
export function isPushDivergenceAction(action: { evidenceJson: string | null }): boolean {
  return parsePushDivergenceEvidence(action)?.relationship === "diverged";
}

function shortPushSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

/** NOT-221: true only for a diverged push — behind-only rejections keep resume/close. */
function isDivergedPush(pushDivergence: PushDivergenceEvidence | null | undefined): boolean {
  return pushDivergence?.relationship === "diverged";
}

function questionFor(
  actionType: HumanActionType,
  reason: string,
  resumeAsReviewer = false,
  mergeFailure = false,
  pushDivergence: PushDivergenceEvidence | null = null
): string {
  switch (actionType) {
    case "final_review":
      return "Merge this work, send it back for another repair round, or close it?";
    case "attempts_exhausted":
      return "The review-round limit is reached. Retry with a fresh review budget, or close the issue?";
    case "policy_escalation":
      if (mergeFailure) return `${reason} Retry the merge, queue another repair round, or close the issue?`;
      // NOT-221: the confirmation names the exact SHAs the lease-pinned push will use so
      // the operator reviews the pin before one-clicking it.
      if (isDivergedPush(pushDivergence)) {
        const facts = pushDivergence!;
        return (
          `${reason} Push local ${shortPushSha(facts.localSha)} to origin/${facts.branch} ` +
          `with a lease pinned at remote ${shortPushSha(facts.remoteSha)} ` +
          `(local ${facts.ahead} commit(s) ahead, remote ${facts.behind} commit(s) ahead), ` +
          `resume development, or close the issue?`
        );
      }
      return resumeAsReviewer
        ? `${reason} Retry the review, or close the issue?`
        : `${reason} Resume development, or close the issue?`;
    case "product_scope_decision":
      return `${reason} Provide the missing decision to resume.`;
    case "deck_interaction_required":
      // Never raised through applyEffect after NOT-106 Step 2 (launch-fixed decks). Kept
      // for HumanActionType totality; ops still resolve legacy open actions via
      // resolveHumanActionAndAdvance / human-resolution.
      throw new Error("deck_interaction_required is not raised through applyEffect");
    case "reflection_interaction_required":
      // Never actually raised through applyEffect — reflect-trigger.ts creates this action
      // type directly with its own question text (NOT-94). Case exists only so this
      // function stays total over HumanActionType.
      throw new Error("reflection_interaction_required is not raised through applyEffect");
    case "outbound_delivery_interaction_required":
      // Never actually raised through applyEffect — approve-deliver.ts creates this
      // Run-scoped action type directly with its own question text (NOT-95). Case exists
      // only so this function stays total over HumanActionType.
      throw new Error("outbound_delivery_interaction_required is not raised through applyEffect");
    case "muse_capability":
      // Never raised through applyEffect — muse-capability.ts creates this action
      // directly with its own question text (NOT-308). Case exists only so this
      // function stays total over HumanActionType.
      throw new Error("muse_capability is not raised through applyEffect");
    case "operator_verification":
      // Never raised through applyEffect — auto-merge.ts's operator gate creates
      // this action directly with a question listing each criterion and its
      // command (NOT-314). Case exists only so this function stays total over
      // HumanActionType.
      throw new Error("operator_verification is not raised through applyEffect");
    case "blocked_by_closed_blocker":
      // Never raised through applyEffect — admission.ts creates this action
      // directly with its own question text (NOT-1465). Case exists only so this
      // function stays total over HumanActionType.
      throw new Error("blocked_by_closed_blocker is not raised through applyEffect");
  }
}

/** Exported for db/migrate-to-issues.ts, which must populate the same response options on
 * a migrated final_review/attempts_exhausted action — otherwise the UI parses a null
 * response_options_json as no options and renders nothing to resolve it with. */
export function responseOptionsFor(
  actionType: HumanActionType,
  resumeAsReviewer = false,
  opts: { mergeFailure?: boolean; pushDivergence?: PushDivergenceEvidence | null } = {}
): Array<{ choice: string; label: string }> {
  switch (actionType) {
    case "final_review":
      return [
        { choice: "merge", label: "Merge" },
        { choice: "repair", label: "Another repair round" },
        { choice: "close", label: "Close" },
      ];
    case "attempts_exhausted":
      return [
        { choice: "retry", label: "Retry — fresh review budget" },
        { choice: "close", label: "Close" },
      ];
    case "policy_escalation":
      // NOT-194: a merge failure after approval offers retry/repair/close — never resume.
      if (opts.mergeFailure) return [...MERGE_FAILURE_RESPONSE_OPTIONS];
      // NOT-221: a diverged push offers the lease-pinned push alongside resume/close;
      // behind-only (and every other) escalation keeps resume/close only.
      if (isDivergedPush(opts.pushDivergence)) return [...PUSH_DIVERGENCE_RESPONSE_OPTIONS];
      return [
        { choice: "resume", label: resumeAsReviewer ? "Retry review" : "Resume development" },
        { choice: "close", label: "Close" },
      ];
    case "product_scope_decision":
      return [{ choice: "resume", label: "Resume development" }];
    case "deck_interaction_required":
      // Never raised through applyEffect after NOT-106 Step 2 — see questionFor.
      throw new Error("deck_interaction_required is not raised through applyEffect");
    case "reflection_interaction_required":
      // Never actually raised through applyEffect — see questionFor's identical case.
      throw new Error("reflection_interaction_required is not raised through applyEffect");
    case "outbound_delivery_interaction_required":
      // Never actually raised through applyEffect — see questionFor's identical case.
      throw new Error("outbound_delivery_interaction_required is not raised through applyEffect");
    case "muse_capability":
      // NOT-308: created with its own stored options (muse-capability.ts) — acknowledge
      // admits on that Muse version (missing) or dismisses (unverified). Never raised
      // through applyEffect; case exists only so this function stays total.
      return [{ choice: "acknowledge", label: "Acknowledge" }];
    case "operator_verification":
      // Raised by auto-merge.ts's operator gate with these exact options (the
      // shared constant keeps the two from drifting); listed here so the table
      // stays total over HumanActionType.
      return [...OPERATOR_VERIFICATION_RESPONSE_OPTIONS];
    case "blocked_by_closed_blocker":
      // NOT-1465: raised by admission.ts with its own stored options (the shared
      // constant keeps the two from drifting) — both choices only record the
      // operator's out-of-Dealer recovery. Never raised through applyEffect;
      // case exists only so the table stays total.
      return [...DEAD_BLOCKER_RESPONSE_OPTIONS];
  }
}

/** The shape `applyEffect` writes into a policy_escalation's `continuationPreview` for a
 * reviewer-origin infra exhaustion — read back by resolveHumanActionAndAdvance's "resume". */
interface ResumeContinuation {
  resumeRole?: "developer" | "reviewer";
  resumeHeadSha?: string | null;
  /** NOT-184: the escalation left the round un-advanced; resuming spends it like a repair round. */
  advanceRound?: boolean;
  /** NOT-1257: the capped developer item's payload (minus its stale snapshot)
   * parked on the action — resume restores it so committed-work retry framing
   * (`retryReason`, NOT-117) survives the park. */
  developerPayload?: Record<string, unknown>;
}

function parseContinuationPreview(json: string | null): ResumeContinuation | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as ResumeContinuation;
  } catch {
    return null;
  }
}

export type ResolveResult =
  | {
      ok: true;
      issueStatus: Issue["status"];
      nextWorkItemId: string | null;
      instanceCompleted: boolean;
      restarted: boolean;
      /** True after a successful merge-to-done (auto-merge or final_review:complete).
       * Reflect is a best-effort network call and cannot run inside this transaction, so the
       * caller (routes/human-actions.ts) triggers it after this result is returned. */
      triggerReflect: boolean;
      /** Internal: final_review:complete parked for undraft+merge; use
       * `resolveHumanActionAndAdvanceAsync` (or await finalizeAutoMerge) to finish. */
      pendingMerge?: boolean;
    }
  | { ok: false; code: number; error: string };

/**
 * Resolves an open human action and applies its workflow outcome in one transaction:
 * PRD §6.3's continue / repair / complete / close. A pre-start `product_scope_decision`
 * (no active instance) is resolved and the workflow started fresh.
 *
 * `final_review:complete` parks for undraft+merge (same finalize as auto-merge) and
 * returns `pendingMerge: true` — callers that need the merge to finish must use
 * `resolveHumanActionAndAdvanceAsync` (HTTP/CLI) rather than this sync entry point alone.
 *
 * NOT-196: a `close` choice finishes as `done` instead of `closed` when
 * `opts.externalMergeState` is "merged" — the PR landed outside Dealer, so the work is
 * landed and dependents must be released. Any other state (or no pre-read at all)
 * keeps today's `closed`. The `gh` read itself lives in the async wrapper
 * (`resolveHumanActionAndAdvanceAsync`), never inside this transaction.
 * NOT-734 round 2: the upgrade additionally requires `opts.externalMergePrNumber`
 * to equal the issue's current PR number — the confirmation is bound to the number
 * checked, and a mismatch fails closed to `closed`.
 */
export function resolveHumanActionAndAdvance(
  actionId: string,
  resolvedBy: string,
  choice: string,
  opts?: ExternalMergeCheck & {
    resumeLiveHeadSha?: string | null;
    note?: unknown;
  }
): ResolveResult {
  const action = getHumanAction(actionId);
  if (!action) return { ok: false, code: 404, error: "Human action not found" };
  if (action.status !== "open") return { ok: false, code: 409, error: "Human action already resolved" };

  // NOT-272: same shape validation as the HTTP route (which already applied it) —
  // defense in depth for direct/CLI callers of this sync entry point.
  const normalizedNote = normalizeResolutionNote(opts?.note);
  if (!normalizedNote.ok) return { ok: false, code: 400, error: normalizedNote.error };
  // NOT-314: every operator_verification choice requires a non-empty note — the
  // recorded result (verified), the waiver reason (waive), or what to fix
  // (repair). parseHumanResolution below also rejects a missing note; this
  // names the requirement instead of misreporting a valid choice as invalid.
  if (action.actionType === "operator_verification" && !normalizedNote.note) {
    return {
      ok: false,
      code: 400,
      error: 'A non-empty note is required to resolve operator_verification (verified: the result, e.g. pasted output; waive: why it is waived; repair: what the next round must fix)',
    };
  }

  // NOT-1780 (repair round 2): the special-action branches below
  // (blocked_by_closed_blocker, muse_capability) and the terminal-leftover
  // dismissal resolve an open action without ever reaching the operator-hold
  // gate further down — an operator could park an issue and still dismiss
  // one of its pending decisions without Resume. While held, refuse every
  // non-release choice up front with the action left open; `resume`/`close`
  // fall through (they are the explicit releases the gate below honors, and
  // neither special branch accepts them, so their validation still applies).
  if (action.issueId && choice !== "resume" && choice !== "close") {
    const preBranchIssue = getIssue(action.issueId);
    const preBranchHeldReason = preBranchIssue ? operatorPauseReasonForIssue(preBranchIssue) : null;
    if (preBranchHeldReason !== null) {
      return {
        ok: false,
        code: 409,
        error: `Issue is paused by the operator: ${preBranchHeldReason} — resume it before resolving this action`,
      };
    }
  }

  // NOT-1465: a dead-blocker action on a queued dependent resolves without touching
  // any workflow — it has no round to spend and no merge to park, and
  // parseHumanResolution (below) deliberately rejects it since there is no workflow
  // outcome to map. The choice only records which recovery the operator took outside
  // Dealer (re-ran the blocker, or dropped the `blocks` relation in Linear); the next
  // admission pass re-reads the world and admits the dependent once the blocker is
  // satisfied or gone — and raises this action again if the blocker is still dead.
  if (action.actionType === "blocked_by_closed_blocker") {
    if (!DEAD_BLOCKER_RESPONSE_OPTIONS.some((option) => option.choice === choice)) {
      return { ok: false, code: 400, error: `Invalid choice "${choice}" for blocked_by_closed_blocker` };
    }
    if (!action.issueId) return { ok: false, code: 500, error: "Human action has no issue" };
    const deadBlockerIssue = getIssue(action.issueId);
    if (!deadBlockerIssue) return { ok: false, code: 404, error: "Issue not found" };
    const deadBlockerInstance = getActiveWorkflowInstance(action.issueId);
    return getDb().transaction((): ResolveResult => {
      resolveHumanAction(actionId, resolvedBy, { choice });
      appendWorkflowEvent({
        issueId: deadBlockerIssue.id,
        ...(deadBlockerInstance ? { workflowInstanceId: deadBlockerInstance.id } : {}),
        type: "human_action.resolved",
        actorType: "human",
        actorRef: resolvedBy,
        stage: deadBlockerIssue.status,
        round: deadBlockerIssue.currentRound,
        payload: { actionType: action.actionType, choice },
      });
      return {
        ok: true,
        issueStatus: deadBlockerIssue.status,
        nextWorkItemId: null,
        instanceCompleted: false,
        restarted: false,
        triggerReflect: false,
      };
    })();
  }

  // NOT-308: a Muse capability escalation resolves without touching the workflow — it
  // has no round to spend and no merge to park, and parseHumanResolution (below)
  // deliberately rejects it since there is no workflow outcome to map. Acknowledging a
  // `missing` verdict records a per-version override so the admission gate stops
  // blocking that version; acknowledging `unverified` just dismisses. Works with or
  // without an active instance (a blocked admission never has one).
  if (action.actionType === "muse_capability") {
    if (choice !== "acknowledge") {
      return { ok: false, code: 400, error: `Invalid choice "${choice}" for muse_capability` };
    }
    if (!action.issueId) return { ok: false, code: 500, error: "Human action has no issue" };
    const museIssue = getIssue(action.issueId);
    if (!museIssue) return { ok: false, code: 404, error: "Issue not found" };
    const museInstance = getActiveWorkflowInstance(action.issueId);
    let evidence: Partial<MuseCapabilityEvidence> | null = null;
    try {
      evidence = action.evidenceJson
        ? (JSON.parse(action.evidenceJson) as Partial<MuseCapabilityEvidence>)
        : null;
    } catch {
      evidence = null;
    }
    // File first, then the row: if the resolve below fails the action stays open and
    // the operator retries idempotently; the reverse order could leave a resolved
    // action whose version still blocks with no way to re-acknowledge.
    // NOT-641: a host-sandbox acknowledge also lifts the block (the operator fixed the host).
    if ((evidence?.kind === "missing" || evidence?.kind === "host-sandbox") && typeof evidence.version === "string" && evidence.version) {
      recordMuseCapabilityOverride(evidence.version);
    }
    // The lifted block must be visible on the next health read, not after the cache TTL.
    invalidateMuseHealthCache();
    return getDb().transaction((): ResolveResult => {
      resolveHumanAction(actionId, resolvedBy, { choice });
      appendWorkflowEvent({
        issueId: museIssue.id,
        ...(museInstance ? { workflowInstanceId: museInstance.id } : {}),
        type: "human_action.resolved",
        actorType: "human",
        actorRef: resolvedBy,
        stage: museIssue.status,
        round: museIssue.currentRound,
        payload: { actionType: action.actionType, choice },
      });
      return {
        ok: true,
        issueStatus: museIssue.status,
        nextWorkItemId: null,
        instanceCompleted: false,
        restarted: false,
        triggerReflect: false,
      };
    })();
  }

  const resolution = parseHumanResolution(action.actionType, choice, normalizedNote.note);
  if (!resolution) {
    return { ok: false, code: 400, error: `Invalid choice "${choice}" for ${action.actionType}` };
  }
  // A done/closed issue never keeps an open human action: a leftover
  // non-exempt action on a terminal issue has no workflow left to advance,
  // so any resolve dismisses it (and any siblings) by system and leaves the
  // issue's status and outcome exactly as they are — a `close` choice never
  // rewrites a done issue as closed.
  if (action.issueId && !isTerminalExemptHumanAction(action)) {
    const terminalIssue = getIssue(action.issueId);
    if (terminalIssue && (terminalIssue.status === "done" || terminalIssue.status === "closed")) {
      const note = `dismissed by system: issue is already ${terminalIssue.status} (resolve "${choice}" on a terminal leftover)`;
      return getDb().transaction((): ResolveResult => {
        dismissHumanActionAsTerminalLeftover(actionId, note);
        dismissOpenHumanActionsForTerminalIssue(terminalIssue.id, { note, excludeActionId: actionId });
        return {
          ok: true,
          issueStatus: terminalIssue.status,
          nextWorkItemId: null,
          instanceCompleted: false,
          restarted: false,
          triggerReflect: false,
        };
      })();
    }
  }
  // NOT-272: the typed resolution carries the note only for product_scope_decision
  // (parseHumanResolution drops it for every other action type — except
  // operator_verification, whose note is required and always carried).
  const scopeDecisionNote =
    resolution.actionType === "product_scope_decision" && "note" in resolution
      ? resolution.note
      : undefined;
  // NOT-314: the repair instruction rides the next developer round's payload;
  // the verified/waived note is stored on the artifact / waiver event below.
  const operatorNote =
    resolution.actionType === "operator_verification" && "note" in resolution
      ? resolution.note
      : undefined;
  const storedResolution: Record<string, unknown> =
    scopeDecisionNote ?? operatorNote ? { choice, note: scopeDecisionNote ?? operatorNote } : { choice };
  // NOT-194: narrow policy_escalation choices per action. A merge-failure action offers
  // retry_merge/repair/close only (resume would re-run development on approved work);
  // every other policy_escalation keeps resume/close only. Pre-NOT-194 open merge-failure
  // actions carry no mergeFailure evidence, so they still accept resume here.
  // NOT-221: same per-action narrowing for a diverged push — push_with_lease/resume/close
  // only; behind-only and legacy unpushed_commit actions keep resume/close only.
  if (resolution.actionType === "policy_escalation") {
    const mergeFailure = isMergeFailureAction(action);
    const divergedPush = !mergeFailure && isPushDivergenceAction(action);
    const mergeFailureInstance =
      mergeFailure && action.issueId ? getActiveWorkflowInstance(action.issueId) : null;
    // NOT-961: an operator spec/secret exception resolves only by closing the frozen
    // issue (the corrected replacement is proposed on close) — never by resuming it.
    const operatorException = parseOperatorHoldEvidence(action.evidenceJson)?.exception != null;
    const allowed = operatorException
      ? ["close"]
      : mergeFailure && action.issueId && mergeFailureInstance
        ? allowedMergeFailureChoicesForHold(action, action.issueId, mergeFailureInstance.id)
        : mergeFailure
          ? ["retry_merge", "repair", "close"]
          : divergedPush
            ? ["push_with_lease", "resume", "close"]
            : ["resume", "close"];
    if (!allowed.includes(resolution.choice)) {
      return {
        ok: false,
        code: 400,
        error: `Invalid choice "${choice}" for ${mergeFailure ? "a merge-failure" : divergedPush ? "a diverged-push" : "this"} policy_escalation`,
      };
    }
    // push_with_lease runs git before anything resolves (a failed lease must leave the
    // action open), so it can only complete through resolveHumanActionAndAdvanceAsync —
    // the sync entry point rejects it the way human-resolution's outcome map would.
    if (resolution.choice === "push_with_lease") {
      return {
        ok: false,
        code: 409,
        error: "push_with_lease requires the async resolver: the lease push runs before the action resolves",
      };
    }
    if (resolution.choice === "sync_base") {
      return {
        ok: false,
        code: 409,
        error: "sync_base requires the async resolver: the post-approval base sync runs before the action resolves",
      };
    }
  }
  // parseHumanResolution already rejects every Run-scoped action type (NOT-95) above, so
  // every action reaching here is Issue-scoped — this narrows action.issueId for TS.
  if (!action.issueId) return { ok: false, code: 500, error: "Human action has no issue" };

  const issue = getIssue(action.issueId);
  if (!issue) return { ok: false, code: 404, error: "Issue not found" };

  // NOT-1780: while an operator hold is on the issue, no resolution may
  // schedule work behind it. The existing action Resume (and Close) are the
  // explicit releases: they clear the hold once — audited — and then proceed
  // exactly as an unpaused resolution. Every other choice refuses with the
  // action left open; Resume the issue first (its own paused-area Resume
  // clears the hold without resolving this action).
  const heldReason = operatorPauseReasonForIssue(issue);
  if (heldReason !== null) {
    if (resolution.choice === "resume" || resolution.choice === "close") {
      resumeParkedIssue(issue.id, resolvedBy);
    } else {
      return {
        ok: false,
        code: 409,
        error: `Issue is paused by the operator: ${heldReason} — resume it before resolving this action`,
      };
    }
  }

  const instance = getActiveWorkflowInstance(action.issueId);

  // NOT-1081: an operator-round unavailable-command hold is an otherwise-proceeding
  // report. Verified/waive releases it to exactly where an otherwise successful
  // operator round lands (operator-round.ts finalize): the auto-merge park when
  // autoMerge is on, human final review when it is off. The NOT-314 gate actions
  // from auto-merge.ts carry no operator-round unavailable evidence, so they keep
  // parking for merge below regardless.
  const operatorRoundUnavailable =
    resolution.actionType === "operator_verification"
      ? parseOperatorHoldEvidence(action.evidenceJson)?.unavailable
      : undefined;
  const unavailableToHumanFinalReview =
    !!operatorRoundUnavailable &&
    !issue.autoMerge &&
    (resolution.choice === "verified" || resolution.choice === "waive");

  // NOT-314: durably record what a verified/waive resolution is authorized by —
  // `verified` stores the result as an issue artifact (kind
  // operator_verification, author human) pinned to this head; `waive` appends an
  // operator_verification.waived workflow event. A later finalize re-checks the
  // record against the then-current head, so new commits re-block the gate.
  const recordOperatorVerificationResult = (activeInstance: WorkflowInstance) => {
    if (resolution.actionType === "operator_verification" && operatorNote) {
        // NOT-575: the result covers exactly the criteria the gated action
        // listed (read off the action's own stored evidence — never
        // re-derived, so the coverage is provably the gated set). A result
        // for one criterion never releases another; the fallback recomputes
        // from the frozen snapshot for actions raised before that evidence
        // shape existed.
        const coveredCriteria =
          criteriaTextsFromActionEvidence(action) ??
          getOperatorCriteriaForIssue(issue).map((c) => c.text);
        if (resolution.choice === "verified") {
          createIssueArtifact({
            issueId: issue.id,
            kind: OPERATOR_VERIFICATION_ARTIFACT_KIND,
            author: "human",
            content: {
              headSha: issue.headSha,
              note: operatorNote,
              verifiedBy: resolvedBy,
              verifiedAt: new Date().toISOString(),
              criteria: coveredCriteria,
            },
          });
        } else {
          appendWorkflowEvent({
            issueId: issue.id,
            workflowInstanceId: activeInstance.id,
            type: "operator_verification.waived",
            actorType: "human",
            actorRef: resolvedBy,
            stage: issue.status,
            round: issue.currentRound,
            payload: {
              actionType: "operator_verification",
              choice: "waive",
              headSha: issue.headSha,
              waivedBy: resolvedBy,
              note: operatorNote,
              criteria: coveredCriteria,
            },
          });
        }
    }
  };

  // NOT-1081: verified/waive on an operator-round unavailable-command hold with
  // auto-merge off continues to human final review — the same landing an
  // otherwise successful operator round gets. The recorded result above still
  // satisfies the gate; only the merge park is skipped, so the async wrapper
  // never calls finalizeAutoMerge for this resolution.
  if (instance && unavailableToHumanFinalReview) {
    return getDb().transaction((): ResolveResult => {
      resolveHumanAction(actionId, resolvedBy, storedResolution);
      recordOperatorVerificationResult(instance);
      appendWorkflowEvent({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        type: "human_action.resolved",
        actorType: "human",
        actorRef: resolvedBy,
        stage: issue.status,
        round: issue.currentRound,
        payload: {
          actionType: action.actionType,
          choice: resolution.choice,
          pendingMerge: false,
          ...(operatorNote ? { note: operatorNote } : {}),
        },
      });
      transitionIssue(issue.id, "final_review", {
        currentOwner: "human",
        currentIntent: "Awaiting final human review of the operator-validated head",
      });
      if (getOperatorRoundForIssue(issue.id)) {
        updateOperatorRound(issue.id, { outcome: "final_review" });
      }
      const finalReviewAction = createHumanAction({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        actionType: "final_review",
        reason: "Operator verified the sandbox-unavailable commands; auto-merge is off.",
        question: "Merge this work, send it back for another repair round, or close it?",
        evidence: {
          [OPERATOR_ROUND_EVIDENCE_KEY]: { validatedHeadSha: operatorRoundUnavailable!.headSha },
        },
        responseOptions: [
          { choice: "merge", label: "Merge" },
          { choice: "repair", label: "Request repair" },
          { choice: "close", label: "Close" },
        ],
      });
      appendWorkflowEvent({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        type: "final_review.requested",
        actorType: "system",
        stage: "final_review",
        round: issue.currentRound,
      });
      appendWorkflowEvent({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        type: "human_action.requested",
        actorType: "system",
        stage: "final_review",
        round: issue.currentRound,
        payload: { actionType: "final_review", actionId: finalReviewAction.id },
      });
      return {
        ok: true,
        issueStatus: "final_review",
        nextWorkItemId: null,
        instanceCompleted: false,
        restarted: false,
        triggerReflect: false,
      };
    })();
  }

  // NOT-102 / NOT-150: human Merge (or legacy "complete") must undraft+merge.
  // Park like auto-merge, then the async wrapper runs finalizeAutoMerge outside this txn.
  // NOT-194: a merge-failure retry_merge parks the same way — the old action is resolved
  // first, so a second failure escalates exactly one fresh action with the new reason.
  // NOT-314: an operator_verification verified/waive parks the same way — the recorded
  // result satisfies the gate, so finalizeAutoMerge merges on the very next pass.
  // (repair takes the generic repair-round path below, never this park.)
  const parksForMerge =
    (resolution.actionType === "final_review" &&
      (resolution.choice === "merge" || resolution.choice === "complete")) ||
    (resolution.actionType === "policy_escalation" && resolution.choice === "retry_merge") ||
    (resolution.actionType === "operator_verification" &&
      (resolution.choice === "verified" || resolution.choice === "waive")) &&
    !unavailableToHumanFinalReview;
  if (instance && parksForMerge) {
    return getDb().transaction((): ResolveResult => {
      resolveHumanAction(actionId, resolvedBy, storedResolution);
      recordOperatorVerificationResult(instance);
      appendWorkflowEvent({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        type: "human_action.resolved",
        actorType: "human",
        actorRef: resolvedBy,
        stage: resolution.actionType === "final_review" ? "final_review" : issue.status,
        round: issue.currentRound,
        payload: {
          actionType: action.actionType,
          choice: resolution.choice,
          pendingMerge: true,
          ...(operatorNote ? { note: operatorNote } : {}),
        },
      });
      // NOT-747: a human final-review Merge approves the head Dealer showed for
      // review (issue.headSha). retry_merge and operator verified/waive approve
      // nothing new — finalize keeps merging only the already-recorded SHA, so a
      // retry can never carry an approval onto a head that moved since.
      if (resolution.actionType === "final_review" && issue.headSha) {
        recordMergeApproval({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          headSha: issue.headSha,
          source: "final_review",
          stage: "final_review",
          round: issue.currentRound,
          actorType: "human",
          actorRef: resolvedBy,
        });
      }
      transitionIssue(issue.id, "final_review", {
        currentOwner: "system",
        currentIntent: AUTO_MERGE_INTENT,
      });
      return {
        ok: true,
        issueStatus: "final_review",
        nextWorkItemId: null,
        instanceCompleted: false,
        restarted: false,
        triggerReflect: false,
        pendingMerge: true,
      };
    })();
  }

  // Pre-start product_scope_decision: resolve the action AND start the workflow in one
  // transaction. If the start still can't proceed (criteria not actually added), the whole
  // step rolls back and the action stays open — never a resolved action with no workflow.
  if (!instance) {
    // A migration-imported final_review/attempts_exhausted action: its workflow_instance_id
    // points at the completed legacy_v0 instance the cutover created (design
    // §"Migration and cutover"), never an active one — resolveHumanActionOutcome's normal
    // path (below) assumes an active instance to advance and cannot apply here.
    if (action.actionType === "final_review" || action.actionType === "attempts_exhausted") {
      return resolveLegacyTerminalAction(action, issue, resolvedBy, resolution);
    }
    if (action.actionType !== "product_scope_decision") {
      return { ok: false, code: 409, error: "No active workflow for this action" };
    }
    try {
      return getDb().transaction((): ResolveResult => {
        resolveHumanAction(actionId, resolvedBy, storedResolution);
        appendWorkflowEvent({
          issueId: issue.id,
          type: "human_action.resolved",
          actorType: "human",
          actorRef: resolvedBy,
          stage: issue.status,
          payload: { actionType: action.actionType, choice },
        });
        // NOT-272: this branch is always product_scope_decision (legacy terminal
        // actions returned above) — the note rides the round-1 payload so the very
        // next developer round reads it in its prompt.
        const { workItem } = startWorkflowCore(issue.id, { scopeDecisionNote: scopeDecisionNote });
        return {
          ok: true,
          issueStatus: getIssue(issue.id)!.status,
          nextWorkItemId: workItem.id,
          instanceCompleted: false,
          restarted: true,
          triggerReflect: false,
        };
      })();
    } catch (err) {
      if (err instanceof StartPreconditionError) {
        return {
          ok: false,
          code: err.code === 400 ? 409 : err.code,
          error: `Cannot start the workflow yet: ${err.message}. Add acceptance criteria, then resolve.`,
        };
      }
      throw err;
    }
  }

  const outcome = resolveHumanActionOutcome(resolution);

  // A reviewer-origin infra escalation (session_failed/publish_failed exhausted) tagged
  // its continuation with where to resume: nothing was wrong with the code/PR, only the
  // reviewer session/publish attempt kept failing, so "resume" must re-queue a reviewer
  // at the pinned head — not default to an unrelated developer round.
  const continuation = parseContinuationPreview(action.continuationPreviewJson);
  const resumeAsReviewer =
    (action.actionType === "policy_escalation" || action.actionType === "deck_interaction_required") &&
    resolution.choice === "resume" &&
    continuation?.resumeRole === "reviewer" &&
    !!continuation.resumeHeadSha;

  // NOT-226: the pinned head may be stale — an operator can push a fix to the PR branch
  // while the issue is parked. Re-check the PR's live head (same `gh pr view` head the
  // reviewer uses for stale detection) and re-pin to it when it moved. Only when the
  // issue has a PR; an unknown live head (lookup failure/timeout) keeps today's behavior.
  const pinnedResumeHeadSha = resumeAsReviewer ? continuation!.resumeHeadSha! : null;
  const liveResumeHeadSha =
    resumeAsReviewer && issue.prNumber != null && opts?.resumeLiveHeadSha ? opts.resumeLiveHeadSha : null;
  const rePinnedResumeHeadSha =
    liveResumeHeadSha && liveResumeHeadSha !== pinnedResumeHeadSha ? liveResumeHeadSha : null;
  const effectiveResumeHeadSha = rePinnedResumeHeadSha ?? pinnedResumeHeadSha;

  // "review"/"review_grant" advance current_round before the next session is queued;
  // "infra"/"none" queue at the round current_round is already at. Computed up front so
  // currentIntent's round number matches the round the queued work item actually carries
  // (previously this always said currentRound + 1, which was wrong for infra/none).
  // NOT-184: a non-convergence escalation stopped before the repair round it would have
  // queued, so resuming spends that round too (the floor in findNonConvergence then needs
  // three fresh rounds before it can fire again).
  const advancesRound = resolution.choice === "resume" && continuation?.advanceRound === true;
  const nextRound =
    outcome.roundKind === "review" || outcome.roundKind === "review_grant" || advancesRound
      ? issue.currentRound + 1
      : issue.currentRound;
  const resumeStatus = resumeAsReviewer ? "reviewing" : outcome.issueStatus;

  // NOT-196: a close on an issue whose PR is MERGED on GitHub lands as done — the
  // code is on the base branch, so dependents must be released. Only a confirmed merge
  // upgrades; open / closed-unmerged / unreadable ("unknown") / no pre-read all stay
  // closed. The PR number gates the upgrade so a merged state can never apply to an
  // issue that never had a PR. NOT-734: every active status carries a →done edge, so
  // the status-machine gate below always passes here — it stays as defense-in-depth
  // so a future table edit degrades to closed-with-an-explanation instead of throwing
  // inside the transaction.
  // NOT-734 round 2: the confirmation is bound to the exact PR number the async
  // wrapper checked before awaiting GitHub (same race as the abort path — the PR
  // number can be replaced while the read is pending). A mismatch fails closed.
  const discovery = matchingDiscovery(issue, opts);
  const prNumber = issue.prNumber ?? discovery?.prNumber;
  const prMerged =
    outcome.workflowOutcome === "closed" &&
    opts?.externalMergeState === "merged" &&
    prNumber != null &&
    opts?.externalMergePrNumber != null &&
    opts.externalMergePrNumber === prNumber;
  const prNumberChanged =
    outcome.workflowOutcome === "closed" &&
    opts?.externalMergeState === "merged" &&
    opts?.externalMergePrNumber != null &&
    prNumber != null &&
    opts.externalMergePrNumber !== prNumber;
  const externallyMerged = prMerged && canTransitionIssue(issue.status, "done");
  const closeHasPr = outcome.workflowOutcome === "closed" && prNumber != null;
  // Extra audit keys on the close resolution only — every other outcome keeps today's
  // exact payload.
  const closeResolutionExtra: Record<string, unknown> = !closeHasPr
    ? {}
    : externallyMerged
      ? { prNumber, prState: "MERGED", externalMerge: true }
      : opts?.externalMergeState === "unknown"
        ? { prNumber, prMergeStateUnknown: true }
        : prMerged
          ? {
              prNumber,
              prState: "MERGED",
              doneTransitionBlocked: `no ${issue.status} → done edge`,
            }
          : prNumberChanged
            ? {
                prNumber,
                checkedPrNumber: opts?.externalMergePrNumber,
                prState: "MERGED",
                prNumberChanged: true,
              }
            : {};

  return getDb().transaction((): ResolveResult => {
    resolveHumanAction(actionId, resolvedBy, {
      ...storedResolution,
      // NOT-226: record the re-pin so the resolved action itself shows which head the
      // reviewer was re-queued at when the branch had moved while parked.
      ...(rePinnedResumeHeadSha
        ? { resumedFromHeadSha: pinnedResumeHeadSha, resumeLiveHeadSha: rePinnedResumeHeadSha }
        : {}),
    });
    // stage must be the status this resolution actually lands on (finalStatus), not the
    // generic developer-resume outcome.issueStatus — otherwise a reviewer resume's own
    // human_action.resolved/repair.started events would be recorded under "developing"
    // even though the issue transitions to "reviewing".
    const finalStatus = externallyMerged ? "done" : resumeStatus;
    const ev = eventEmitter(issue, instance, null, finalStatus, issue.currentRound);
    ev.emit("human_action.resolved", {
      actorType: "human",
      payload: { actionType: action.actionType, choice, ...closeResolutionExtra },
    });

    transitionIssue(issue.id, finalStatus, {
      ...(externallyMerged ? discovery : undefined),
      currentOwner:
        finalStatus === "done" || finalStatus === "closed" ? "system" : resumeAsReviewer ? "reviewer" : "developer",
      currentIntent:
        finalStatus === "done"
          ? externallyMerged
            ? "Merged outside Dealer"
            : "Complete"
          : finalStatus === "closed"
            ? "Closed"
            : resumeAsReviewer
              ? rePinnedResumeHeadSha
                ? `Reviewer re-evaluating at ${rePinnedResumeHeadSha.slice(0, 8)} (was ${pinnedResumeHeadSha!.slice(0, 8)})`
                : `Reviewer re-evaluating at ${pinnedResumeHeadSha!.slice(0, 8)}`
              : `Developer implementing round ${nextRound}`,
      // NOT-226: the reviewer now evaluates the live head — the issue must point there
      // too, or the next stale check / resume would keep using the old commit.
      ...(rePinnedResumeHeadSha ? { headSha: rePinnedResumeHeadSha } : {}),
    });

    if (outcome.workflowOutcome) {
      const finalOutcome = externallyMerged ? "done" : outcome.workflowOutcome;
      completeWorkflowInstance(instance.id, finalOutcome);
      // A done/closed issue never keeps an open human action: dismiss every
      // other stacked hold in this same transaction, naming the transition.
      dismissOpenHumanActionsForTerminalIssue(issue.id, {
        note: `dismissed by system: issue moved to ${finalOutcome} via human action resolution (${choice})`,
        excludeActionId: actionId,
      });
      if (externallyMerged) {
        ev.emit("issue.completed", {
          payload: { externalMerge: true, prNumber, prState: "MERGED" },
        });
      } else if (finalOutcome === "done") {
        ev.emit("issue.completed");
      } else if (opts?.externalMergeState === "unknown" && issue.prNumber != null) {
        ev.emit("issue.closed", {
          payload: { prNumber: issue.prNumber, prMergeStateUnknown: true },
        });
      } else if (prMerged) {
        ev.emit("issue.closed", {
          payload: {
            prNumber: issue.prNumber,
            prState: "MERGED",
            doneTransitionBlocked: `no ${issue.status} → done edge`,
          },
        });
      } else if (prNumberChanged) {
        ev.emit("issue.closed", {
          payload: {
            prNumber: issue.prNumber,
            checkedPrNumber: opts?.externalMergePrNumber,
            prState: "MERGED",
            prNumberChanged: true,
          },
        });
      } else {
        ev.emit("issue.closed");
      }
      return {
        ok: true,
        issueStatus: getIssue(issue.id)!.status,
        nextWorkItemId: null,
        instanceCompleted: true,
        restarted: false,
        triggerReflect: outcome.triggerReflect === true || externallyMerged,
      };
    }

    // Another round: spend the budget this resolution's roundKind names, then queue the
    // resumed effect — a reviewer at the pinned head (or the live head it was re-pinned
    // to, NOT-226) for a reviewer-origin infra escalation, a fresh developer round otherwise.
    switch (outcome.roundKind) {
      case "review_grant":
        grantReviewRetry(issue.id);
        break;
      case "review":
        incrementIssueRound(issue.id);
        break;
      case "infra":
        // NOT-313: a resume past an infra OR CI-checks escalation grants a fresh
        // budget of both kinds — the CI budget is not a review-round spend either.
        resetIssueInfraAttempts(issue.id);
        resetIssueCiAttempts(issue.id);
        if (advancesRound) incrementIssueRound(issue.id);
        break;
      case "none":
      case undefined:
        break;
    }
    const issueNow = getIssue(issue.id)!;
    // NOT-185: freeze before queuing so the next developer prompt and the reviewer both
    // read the re-scoped task. An unedited issue writes nothing.
    // NOT-358: a policy_escalation park is editable the same way (title/description/
    // criteria as well as agent profiles), so its resume re-freezes too.
    // NOT-422: a product_scope_decision resume re-freezes the amended contract the
    // same way — the pre-start branch returned above, so this is the active-workflow
    // pause only. The one-shot scope note still rides the next developer payload.
    if (
      (action.actionType === "attempts_exhausted" && resolution.choice === "retry") ||
      (action.actionType === "policy_escalation" && resolution.choice === "resume") ||
      (action.actionType === "product_scope_decision" && resolution.choice === "resume")
    ) {
      const changedFields = refreshTaskSnapshotIfEdited(issueNow);
      if (changedFields.length > 0) {
        ev.emit("task_snapshot.refreshed", { actorType: "human", payload: { actionId: action.id, changedFields } });
      }
    }
    // A reviewer resume is a retry of the review, not a repair round — mirrors
    // projection.ts's own retry_reviewer, which likewise emits no "started" marker.
    if (!resumeAsReviewer) ev.emit("repair.started");
    // Keyed on the resolved human action, not the round/attempt counters: a
    // "infra" resume resets infra_attempts to 0 every time, so a counter-based key would
    // collide across repeated escalate→resume cycles within the same round.
    const resumeKey = resumeWorkItemKey(issue.id, `${instance.id}:${resumeAsReviewer ? "reviewer" : "developer"}:resume:${action.id}`);
    const next = resumeAsReviewer
      ? enqueueWorkItem({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          kind: "reviewer",
          round: issueNow.currentRound,
          payload: { inputSha: effectiveResumeHeadSha!, profileSnapshot: queuedProfileSnapshot(issue, "reviewer") },
          idempotencyKey: resumeKey,
        })
      : enqueueWorkItem({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          kind: "developer",
          round: issueNow.currentRound,
          payload: {
            // NOT-1257: restore the payload a usage-cap park preserved on the
            // action (NOT-117 retryReason & friends) under the fresh snapshot,
            // so a resumed-after-swap worker continues the preserved branch.
            ...(continuation?.developerPayload &&
            typeof continuation.developerPayload === "object" &&
            !Array.isArray(continuation.developerPayload)
              ? continuation.developerPayload
              : {}),
            profileSnapshot: queuedProfileSnapshot(issue, "developer"),
            // NOT-272: a product_scope_decision note rides only this next round's
            // payload — later rounds never see it.
            ...(scopeDecisionNote ? { scopeDecisionNote } : {}),
            // NOT-314: same one-shot ride for an operator_verification repair
            // note — only the repair choice reaches this path (verified/waive
            // park for merge above), and only this round reads it.
            ...(operatorNote ? { operatorRepairNote: operatorNote } : {}),
          },
          idempotencyKey: resumeKey,
        });
    return {
      ok: true,
      issueStatus: getIssue(issue.id)!.status,
      nextWorkItemId: next.id,
      instanceCompleted: false,
      restarted: false,
      triggerReflect: false,
    };
  })();
}

/**
 * NOT-1167: stale-base merge-failure holds must sync current base (when budget remains)
 * instead of queueing a code-only developer round.
 */
async function resolveStaleBaseMergeFailureAsync(
  actionId: string,
  resolvedBy: string,
  choice: "sync_base" | "repair"
): Promise<ResolveResult> {
  const action = getHumanAction(actionId);
  if (!action) return { ok: false, code: 404, error: "Human action not found" };
  if (action.status !== "open") return { ok: false, code: 409, error: "Human action already resolved" };
  if (action.actionType !== "policy_escalation") {
    return { ok: false, code: 400, error: `Invalid choice "${choice}" for ${action.actionType}` };
  }
  if (!isPureStaleBaseMergeFailureHold(action)) {
    return {
      ok: false,
      code: 400,
      error: `Invalid choice "${choice}" for a merge-failure that is not a pure stale-base hold`,
    };
  }
  if (!action.issueId) return { ok: false, code: 500, error: "Human action has no issue" };
  const issue = getIssue(action.issueId);
  if (!issue) return { ok: false, code: 404, error: "Issue not found" };
  const instance = getActiveWorkflowInstance(action.issueId);
  if (!instance) return { ok: false, code: 409, error: "No active workflow for this action" };
  const budget = postApprovalSyncBudget(action.issueId, instance.id);
  if (budget.used >= budget.limit) {
    return {
      ok: false,
      code: 400,
      error: `Post-approval base sync budget is spent (${budget.used} of ${budget.limit}); merge the latest base manually, then retry the merge`,
    };
  }
  const allowed = allowedMergeFailureChoicesForHold(action, action.issueId, instance.id);
  // Legacy holds may still list `repair` for a pure stale-base escalation; run the sync path.
  const choiceAllowed =
    choice === "repair" || allowed.includes(choice);
  if (!choiceAllowed) {
    return { ok: false, code: 400, error: `Invalid choice "${choice}" for this stale-base merge-failure hold` };
  }

  // NOT-1167 (ordering): the base sync runs BEFORE the action resolves — the
  // same ordering as push_with_lease. Resolving first would strand a
  // needs-human issue with no open action if the process exits (or the sync
  // throws) before the sync records an outcome; keeping the action open
  // makes the operator request durable and retryable (the sync is idempotent
  // per charged tip). Only a sync outcome that superseded this hold — a
  // queued re-review/repair round, a completed merge, or a replacement
  // stale-base escalation — resolves the original action afterwards.
  const recordSyncFailure = (detail: string) => {
    const current = getHumanAction(actionId);
    if (!current || current.status !== "open") return;
    let evidence: Record<string, unknown> = {};
    if (current.evidenceJson) {
      try {
        evidence = JSON.parse(current.evidenceJson) as Record<string, unknown>;
      } catch {
        evidence = {};
      }
    }
    const cleanDetail = detail.replace(/\s+/g, " ").trim().slice(0, 300);
    const suffix =
      ` Base sync did not complete (${cleanDetail}); this action stays open — ` +
      `retry sync base, retry merge, or close.`;
    updateOpenHumanAction(actionId, {
      reason: `${current.reason}${suffix}`,
      question: `${current.question}${suffix}`,
      // Rebuild evidence keeps the stale-base classification flags even when
      // the stored evidence JSON was unreadable.
      evidence: {
        ...evidence,
        [MERGE_FAILURE_EVIDENCE_KEY]: true,
        [STALE_BASE_EVIDENCE_KEY]: true,
        staleBaseSyncError: cleanDetail,
      },
    });
  };

  // runHumanStaleBaseSync parks the issue in final_review before syncing. An
  // attempt that records no outcome must put it back to needs_human so the
  // still-open action and the issue state agree; a later retry re-parks it.
  // Any other status (a round already queued before the failure) is left alone.
  const restoreNeedsHumanPark = () => {
    const currentIssue = getIssue(action.issueId!);
    if (currentIssue?.status !== "final_review") return;
    getDb().transaction(() => {
      transitionIssue(action.issueId!, "needs_human", {
        currentOwner: "human",
        currentIntent: getHumanAction(actionId)?.reason ?? action.reason,
      });
    })();
  };

  let merged: Awaited<ReturnType<typeof runHumanStaleBaseSync>>;
  try {
    merged = await runHumanStaleBaseSync(action.issueId);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    recordSyncFailure(detail);
    restoreNeedsHumanPark();
    return { ok: false, code: 500, error: `Base sync failed: ${detail}; the action stays open` };
  }

  const superseded =
    (merged.humanActionId != null && merged.humanActionId !== actionId) || merged.issueStatus !== "needs_human";
  if (!superseded) {
    // The sync could not run at all (e.g. no PR branch or approval on file)
    // and raised no replacement hold: keep this action open with the failure
    // recorded on it instead of resolving the operator request into the void.
    recordSyncFailure("the base sync could not run");
    restoreNeedsHumanPark();
    return {
      ok: false,
      code: 409,
      error: "Base sync could not run; the action stays open",
    };
  }

  const stillOpen = getHumanAction(actionId);
  const freshIssue = getIssue(action.issueId);
  if (stillOpen?.status === "open" && freshIssue) {
    getDb().transaction(() => {
      resolveHumanAction(actionId, resolvedBy, { choice });
      appendWorkflowEvent({
        issueId: freshIssue.id,
        workflowInstanceId: instance.id,
        type: "human_action.resolved",
        actorType: "human",
        actorRef: resolvedBy,
        stage: freshIssue.status,
        round: freshIssue.currentRound,
        payload: { actionType: action.actionType, choice, staleBaseSync: true },
      });
    })();
  }

  return {
    ok: true,
    issueStatus: merged.issueStatus,
    nextWorkItemId: merged.nextWorkItemId,
    instanceCompleted: merged.instanceCompleted,
    restarted: merged.issueStatus === "reviewing" || merged.issueStatus === "repairing",
    triggerReflect: merged.triggerReflect,
  };
}

/**
 * HTTP/CLI entry: same as `resolveHumanActionAndAdvance`, but when `final_review:complete`
 * parks for merge, awaits undraft+merge (`finalizeAutoMerge`) before returning.
 */
export async function resolveHumanActionAndAdvanceAsync(
  actionId: string,
  resolvedBy: string,
  choice: string,
  opts?: { resumeLiveHeadSha?: string | null; note?: unknown }
): Promise<ResolveResult> {
  // Terminal leftover: no workflow to advance and no git/gh work to run —
  // dismiss by system up front so push_with_lease / sync_base / close on a
  // done or closed issue never 409s or rewrites the terminal status. Muse
  // capability keeps its dedicated branch in the sync core.
  {
    const pending = getHumanAction(actionId);
    if (
      pending?.status === "open" &&
      pending.issueId &&
      pending.actionType !== "muse_capability" &&
      !isTerminalExemptHumanAction(pending) &&
      parseHumanResolution(pending.actionType, choice)
    ) {
      const terminalIssue = getIssue(pending.issueId);
      // NOT-1780 (repair round 2): never dismiss by system while the operator
      // hold is on — a non-release choice falls through to the sync core,
      // whose early hold gate refuses it with the action left open.
      const terminalHeldReason = terminalIssue ? operatorPauseReasonForIssue(terminalIssue) : null;
      if (
        terminalIssue &&
        (terminalIssue.status === "done" || terminalIssue.status === "closed") &&
        !(terminalHeldReason !== null && choice !== "resume" && choice !== "close")
      ) {
        const note = `dismissed by system: issue is already ${terminalIssue.status} (resolve "${choice}" on a terminal leftover)`;
        return getDb().transaction((): ResolveResult => {
          dismissHumanActionAsTerminalLeftover(actionId, note);
          dismissOpenHumanActionsForTerminalIssue(terminalIssue.id, { note, excludeActionId: actionId });
          return {
            ok: true,
            issueStatus: terminalIssue.status,
            nextWorkItemId: null,
            instanceCompleted: false,
            restarted: false,
            triggerReflect: false,
          };
        })();
      }
    }
  }
  // NOT-1780: the pre-resolution git branches below (lease push, base sync)
  // schedule work before the sync core's operator-hold gate can run — refuse
  // them up front while the issue is paused. `resume`/`close` fall through:
  // the sync core clears the hold for those choices.
  {
    const pendingHeld = getHumanAction(actionId);
    if (pendingHeld?.status === "open" && pendingHeld.issueId && choice !== "resume" && choice !== "close") {
      const heldIssue = getIssue(pendingHeld.issueId);
      const heldReason = heldIssue ? operatorPauseReasonForIssue(heldIssue) : null;
      if (
        heldReason !== null &&
        (choice === "push_with_lease" || choice === "sync_base" || choice === "repair")
      ) {
        return {
          ok: false,
          code: 409,
          error: `Issue is paused by the operator: ${heldReason} — resume it before resolving this action`,
        };
      }
    }
  }
  // NOT-221: the lease push runs before anything resolves — a failed lease must leave
  // the action open with the fresh tip, which the sync core below cannot do.
  if (choice === "push_with_lease") {
    return resolvePushWithLeaseAsync(actionId, resolvedBy);
  }
  if (choice === "sync_base") {
    return resolveStaleBaseMergeFailureAsync(actionId, resolvedBy, "sync_base");
  }
  if (choice === "repair") {
    const pendingRepair = getHumanAction(actionId);
    if (
      pendingRepair?.status === "open" &&
      isPureStaleBaseMergeFailureHold(pendingRepair) &&
      pendingRepair.issueId
    ) {
      // Every pure stale-base repair routes through the stale-base resolver:
      // with budget remaining it runs the base sync; with the budget spent it
      // answers 400 pointing at the manual sync — never a code-only round.
      return resolveStaleBaseMergeFailureAsync(actionId, resolvedBy, "repair");
    }
  }
  // NOT-226: for a reviewer-role resume on an issue with a PR, read the PR's live head
  // BEFORE the resolving transaction (network must never hold the SQLite write lock).
  // An explicit opt wins (tests); otherwise look it up, bounded — any failure yields
  // null and the sync core below keeps today's pinned-head behavior.
  let resumeLiveHeadSha: string | null | undefined = opts?.resumeLiveHeadSha;
  if (resumeLiveHeadSha === undefined) {
    try {
      const pendingAction = getHumanAction(actionId);
      const pendingIssue = pendingAction?.issueId ? getIssue(pendingAction.issueId) : null;
      const pendingResolution = pendingAction ? parseHumanResolution(pendingAction.actionType, choice) : null;
      const pendingContinuation = pendingAction
        ? parseContinuationPreview(pendingAction.continuationPreviewJson)
        : null;
      const isReviewerResumeCandidate =
        !!pendingAction &&
        pendingAction.status === "open" &&
        !!pendingIssue &&
        !!pendingResolution &&
        (pendingAction.actionType === "policy_escalation" ||
          pendingAction.actionType === "deck_interaction_required") &&
        pendingResolution.choice === "resume" &&
        pendingContinuation?.resumeRole === "reviewer" &&
        !!pendingContinuation.resumeHeadSha &&
        pendingIssue.prNumber != null;
      resumeLiveHeadSha = isReviewerResumeCandidate
        ? await fetchResumeLiveHeadSha({ prNumber: pendingIssue!.prNumber!, repo: pendingIssue!.repo })
        : null;
    } catch {
      resumeLiveHeadSha = null;
    }
  }
  // NOT-368: re-probe before resolving a runtime-auth park. A still-failing probe keeps
  // the action open (no spawn); only a passing probe proceeds to resume on the salvaged
  // branch without charging a round or infra attempt.
  if (choice === "resume") {
    const authParkAction = getHumanAction(actionId);
    const authParkEvidence = authParkAction
      ? parseRuntimeAuthParkEvidence(authParkAction.evidenceJson)
      : null;
    if (authParkAction?.status === "open" && authParkEvidence) {
      let probeIssues: Awaited<ReturnType<typeof runtimeIssuesUncached>> = [];
      try {
        probeIssues = await runtimeIssuesUncached(authParkEvidence.runtime);
      } catch (err) {
        console.error("[coordinator] auth-park resolve probe", actionId, err);
        probeIssues = [
          {
            code: "runtime_auth",
            message: authParkEvidence.remediation,
          },
        ];
      }
      const gate = gateRuntimeAuthParkResume({
        evidence: authParkEvidence,
        probeStillFailing: authProbeConfirmsFailure(probeIssues),
        probeRemediation: remediationFromProbe(probeIssues, authParkEvidence.remediation),
      });
      if (!gate.proceed) {
        // Refresh the open action's reason so the operator sees the remediation again.
        try {
          updateOpenHumanAction(actionId, {
            reason: gate.message,
            question: questionFor("policy_escalation", gate.message, false),
          });
        } catch {
          // Best-effort — the 409 below is what keeps the action open.
        }
        return { ok: false, code: 409, error: gate.message };
      }
    }
  }

  // NOT-196: the `gh` PR-state read runs here, outside any DB transaction — the sync
  // core below only consumes the pre-read state. Only close choices on issues with a
  // PR number pay for the call; anything unreadable resolves to "unknown" (or
  // undefined when there is nothing to check), both of which keep today's `closed`.
  // NOT-961: closing an operator spec/secret exception closes the frozen issue unchanged
  // AND proposes the corrected replacement as a linked issue. The replacement is filed
  // first (idempotent per parent): if intake fails, the action stays open and the close
  // reports the failure, so the proposal is never silently lost; a retried close reuses it.
  if (choice === "close") {
    const pendingClose = getHumanAction(actionId);
    if (pendingClose?.status === "open" && parseOperatorHoldEvidence(pendingClose.evidenceJson)?.exception) {
      try {
        await fileOperatorReplacement(actionId);
      } catch (err) {
        console.error("[coordinator] operator replacement proposal", actionId, err);
        return {
          ok: false,
          code: 502,
          error: `Could not propose the corrected replacement issue, so the issue was not closed: ${redactSensitive(
            String(err)
          ).slice(0, 300)}. Retry the close.`,
        };
      }
    }
  }
  const externalMergePreRead = await preReadExternalMergeState(actionId, choice);
  const result = resolveHumanActionAndAdvance(actionId, resolvedBy, choice, {
    resumeLiveHeadSha,
    ...externalMergePreRead,
    note: opts?.note,
  });
  if (!result.ok || !result.pendingMerge) {
    // NOT-362: the sync core may have landed a terminal merge without going
    // through finalize (external-merge close-as-done) — confirm the Linear
    // source post-check. Fire-and-forget: never blocks the response, and the
    // check itself never touches the issue's status. Non-Linear issues return
    // unchecked with no network call.
    if (result.ok && result.issueStatus === "done") {
      const doneAction = getHumanAction(actionId);
      if (doneAction?.issueId) triggerLinearPostMerge(doneAction.issueId);
    }
    return result;
  }

  const action = getHumanAction(actionId);
  if (!action?.issueId) {
    return { ok: false, code: 500, error: "Human action missing issue after merge park" };
  }

  const merged = await finalizeAutoMerge(action.issueId);
  return {
    ok: true,
    issueStatus: merged.issueStatus,
    // NOT-310: a retry_merge that hit a textual conflict queues a repair round —
    // report it like any other queued round instead of dropping it.
    nextWorkItemId: merged.nextWorkItemId,
    instanceCompleted: merged.instanceCompleted,
    restarted: false,
    triggerReflect: merged.triggerReflect,
  };
}

/**
 * NOT-221: resolves a diverged-push `push_with_lease` choice. The lease-pinned push
 * runs FIRST, from the preserved worktree (or the issue checkout when that is gone):
 * the pin is the exact remote tip the operator reviewed, so a moved origin fails the
 * push and nothing is published. Only a successful push resolves the action — then the
 * workflow continues at PR/checks verification via a publish-only developer work item
 * at the current round (no review round spent, no new agent round), exactly the path a
 * post-push `adapter_failure` retry would have taken.
 */
async function resolvePushWithLeaseAsync(actionId: string, resolvedBy: string): Promise<ResolveResult> {
  const action = getHumanAction(actionId);
  if (!action) return { ok: false, code: 404, error: "Human action not found" };
  if (action.status !== "open") return { ok: false, code: 409, error: "Human action already resolved" };
  if (action.actionType !== "policy_escalation") {
    return { ok: false, code: 400, error: `Invalid choice "push_with_lease" for ${action.actionType}` };
  }
  const facts = parsePushDivergenceEvidence(action);
  if (!facts || facts.relationship !== "diverged") {
    return {
      ok: false,
      code: 400,
      error: 'Invalid choice "push_with_lease" for a non-diverged policy_escalation',
    };
  }
  if (!action.issueId) return { ok: false, code: 500, error: "Human action has no issue" };
  const issue = getIssue(action.issueId);
  if (!issue) return { ok: false, code: 404, error: "Issue not found" };
  const instance = getActiveWorkflowInstance(action.issueId);
  if (!instance) return { ok: false, code: 409, error: "No active workflow for this action" };

  // Prefer the preserved worktree the push originally ran from — its object store
  // provably holds the recorded local SHA. Fall back to the issue checkout (which shares
  // refs with coordinator worktrees) when the worktree is gone.
  let cwd: string | null = facts.worktreePath && fs.existsSync(facts.worktreePath) ? facts.worktreePath : null;
  if (!cwd) {
    try {
      cwd = (await ensureIssueRepoCheckout(issue.repo)).repoPath;
    } catch (err) {
      return {
        ok: false,
        code: 409,
        error: `Push with lease could not run: the preserved worktree is gone and the issue checkout failed: ${(err as Error).message}`,
      };
    }
  }

  const pushed = await pushLeaseToSha({
    cwd,
    branch: facts.branch,
    localSha: facts.localSha,
    remoteSha: facts.remoteSha,
  });
  if (!pushed.ok) {
    // The pin no longer matches: origin moved (or is unreachable) and git published
    // nothing. Keep the original pin — refreshing it would publish over remote commits
    // the operator never reviewed — and surface the freshly observed tip on the
    // still-open action instead.
    const tip = await readRemoteTip({ cwd, branch: facts.branch });
    const leaseError = pushed.reason.replace(/\s+/g, " ").trim().slice(0, 300);
    const tipText =
      tip && tip !== facts.remoteSha
        ? `origin/${facts.branch} is now at ${tip}`
        : tip
          ? `origin/${facts.branch} is still at the recorded pin ${shortPushSha(facts.remoteSha)} (the remote may be unreachable)`
          : `origin/${facts.branch} could not be resolved`;
    const suffix =
      ` Push with lease failed (${leaseError}). ${tipText}, so nothing was published — ` +
      `re-check the remote tip, then retry, resume, or close.`;
    updateOpenHumanAction(actionId, {
      reason: `${action.reason}${suffix}`,
      question: `${action.question}${suffix}`,
      evidence: {
        [PUSH_DIVERGENCE_EVIDENCE_KEY]: {
          ...facts,
          ...(tip && tip !== facts.remoteSha ? { observedRemoteSha: tip } : {}),
          lastLeaseError: leaseError,
        },
      },
    });
    return {
      ok: false,
      code: 409,
      error: `Push with lease failed: ${leaseError}. ${tipText}; the action stays open.`,
    };
  }

  return getDb().transaction((): ResolveResult => {
    resolveHumanAction(actionId, resolvedBy, { choice: "push_with_lease" });
    const ev = eventEmitter(issue, instance, null, "developing", issue.currentRound);
    ev.emit("human_action.resolved", {
      actorType: "human",
      payload: { actionType: action.actionType, choice: "push_with_lease" },
    });
    ev.emit("branch.pushed", {
      actorType: "developer",
      payload: {
        branch: facts.branch,
        localSha: facts.localSha,
        leasePin: facts.remoteSha,
        withLease: true,
      },
    });
    transitionIssue(issue.id, "developing", {
      currentOwner: "developer",
      currentIntent: `Publishing ${facts.branch} with lease (no agent) — verifying PR/checks`,
    });
    // Publish-only continuation at the current round: the commits are already on the
    // remote, so the work item redoes gh/PR/checks only — no repair round is consumed
    // and no agent is spawned.
    const next = enqueueWorkItem({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      kind: "developer",
      round: issue.currentRound,
      payload: {
        publishOnly: true,
        branch: facts.branch,
        profileSnapshot: queuedProfileSnapshot(issue, "developer"),
      },
      idempotencyKey: `${instance.id}:developer:push-with-lease:${action.id}`,
    });
    return {
      ok: true,
      issueStatus: getIssue(issue.id)!.status,
      nextWorkItemId: next.id,
      instanceCompleted: false,
      restarted: false,
      triggerReflect: false,
    };
  })();
}

/**
 * Resolves a migration-imported final_review/attempts_exhausted action whose
 * `workflowInstanceId` points at the completed `legacy_v0` instance the NOT-66 cutover
 * created — never an active one, so resolveHumanActionOutcome's normal path (which assumes
 * an active instance to advance a round within, or complete) does not apply. Design
 * §"Migration and cutover": these actions are "resolved as legacy terminal decisions or
 * followed by an explicit new workflow start—they never reactivate legacy_v0." This never
 * queues a work item and never touches legacy_v0's completed_at/outcome (already set at
 * migration time); "repair"/"retry" only moves the issue to (or leaves it at) `needs_human`,
 * from which `POST /api/issues/:id/start` can begin a genuinely new `dev_reviewer_v1`
 * instance — that request is a deliberate separate step, not something this resolution
 * triggers itself.
 */
function resolveLegacyTerminalAction(
  action: HumanAction,
  issue: Issue,
  resolvedBy: string,
  resolution: HumanResolution
): ResolveResult {
  let nextStatus: Issue["status"];
  if (resolution.choice === "close") {
    nextStatus = "closed";
  } else if (
    resolution.actionType === "final_review" &&
    (resolution.choice === "merge" || resolution.choice === "complete")
  ) {
    nextStatus = "done";
  } else if (resolution.actionType === "final_review" && resolution.choice === "repair") {
    nextStatus = "needs_human";
  } else if (resolution.actionType === "attempts_exhausted" && resolution.choice === "retry") {
    nextStatus = "needs_human"; // already the issue's current status for a migrated attempts_exhausted action
  } else {
    // Unreachable given parseHumanResolution already validated `resolution` against this
    // exact action type's choices — defense in depth, matching resolveHumanActionOutcome's
    // own "every branch explicit" convention.
    return { ok: false, code: 400, error: `Invalid choice "${resolution.choice}" for ${resolution.actionType}` };
  }

  // Referenced for audit continuity in the emitted event only — never completed again or
  // otherwise mutated; it was already terminal when the migration created it.
  const historicalInstance = action.workflowInstanceId ? getWorkflowInstance(action.workflowInstanceId) : null;

  return getDb().transaction((): ResolveResult => {
    resolveHumanAction(action.id, resolvedBy, { choice: resolution.choice });
    if (nextStatus === "done" || nextStatus === "closed") {
      dismissOpenHumanActionsForTerminalIssue(issue.id, {
        note: `dismissed by system: issue moved to ${nextStatus} via legacy terminal resolution (${resolution.choice})`,
        excludeActionId: action.id,
      });
    }
    appendWorkflowEvent({
      issueId: issue.id,
      workflowInstanceId: historicalInstance?.id ?? null,
      type: "human_action.resolved",
      actorType: "human",
      actorRef: resolvedBy,
      stage: nextStatus,
      payload: { actionType: action.actionType, choice: resolution.choice, legacyTerminalResolution: true },
    });
    if (nextStatus !== issue.status) {
      transitionIssue(issue.id, nextStatus, {
        // needs_human still means a human owns getting this issue moving again (an
        // explicit new workflow start) — matching the migration's own owner:"human" for
        // that status, not "system", which would wrongly claim nothing is waiting on a
        // person.
        currentOwner: nextStatus === "needs_human" ? "human" : "system",
        currentIntent:
          nextStatus === "done"
            ? "Complete"
            : nextStatus === "closed"
              ? "Closed"
              : "Awaiting an explicit new workflow start",
      });
    }
    return {
      ok: true,
      issueStatus: getIssue(issue.id)!.status,
      nextWorkItemId: null,
      instanceCompleted: false,
      restarted: false,
      triggerReflect: false,
    };
  })();
}

export type AbortResult =
  | { ok: true; issueStatus: Issue["status"]; alreadyClosed: boolean }
  | { ok: false; code: number; error: string };

export interface AbortIssueDeps {
  killProcess: (sessionId: string) => boolean;
}

const defaultAbortDeps: AbortIssueDeps = { killProcess: killRunProcess };

interface AbortTxResult {
  alreadyClosed: boolean;
  issueStatus: Issue["status"];
  runningSessionIds: string[];
}

/**
 * NOT-83: the operator escape hatch for one issue. Idempotent — a repeated call once the
 * issue is already `done`/`closed` returns that state with no new event
 * (ISSUE_STATUS_TRANSITIONS has no outgoing edges from either, so transitionIssue would
 * otherwise throw). That terminal re-check is done INSIDE the transaction (re-reading the
 * issue there, not trusting the pre-transaction read above it) — otherwise two concurrent
 * aborts on the same issue could both pass the outer check and the loser would crash on
 * `transitionIssue`'s "closed → closed" instead of returning `alreadyClosed: true`.
 * Otherwise, one transaction terminalizes every durable piece of the workflow (work item,
 * open human actions, worker sessions, the issue itself, and — if one is active — the
 * workflow instance), and only after that commits does it reach outside the DB to SIGTERM a
 * still-running session's child process. Fencing a late completion needs no extra code
 * here: cancelWorkItem flips the item off `leased`/`pending`, so the in-flight attempt's
 * own lease-token-fenced finishWorkItem CAS simply stops matching when it eventually calls
 * applyCompletion.
 */
export function abortIssue(
  issueId: string,
  resolvedBy: string,
  deps: AbortIssueDeps = defaultAbortDeps,
  opts?: ExternalMergeCheck & {
    /** NOT-779: startup recovery completes an externally merged PR through this same
     * path; it records a system actor and its own reason instead of "aborted_by_user". */
    systemReason?: string;
  }
): AbortResult {
  const closeReason = opts?.systemReason ?? "aborted_by_user";
  if (!getIssue(issueId)) return { ok: false, code: 404, error: "Issue not found" };

  const tx = getDb().transaction((): AbortTxResult => {
    const issue = getIssue(issueId)!;
    if (issue.status === "done" || issue.status === "closed") {
      // A done/closed issue never keeps an open human action: even though
      // this abort is otherwise a no-op, clear any non-exempt leftovers.
      dismissOpenHumanActionsForTerminalIssue(issueId, {
        note: `dismissed by system: issue is already ${issue.status} (abort on a terminal issue)`,
        extraResolution: { reason: closeReason },
      });
      return { alreadyClosed: true, issueStatus: issue.status, runningSessionIds: [] };
    }

    const instance = getActiveWorkflowInstance(issueId);

    for (const item of listWorkItemsForIssue(issueId)) {
      if (item.status === "pending" || item.status === "leased") {
        cancelWorkItem(item.id);
      }
    }

    const running: string[] = [];
    for (const session of listWorkerSessionsForIssue(issueId)) {
      if (session.status === "queued" || session.status === "running") {
        if (session.status === "running") running.push(session.id);
        completeSession(session.id, {
          status: "cancelled",
          errorJson: JSON.stringify({ reason: closeReason }),
        });
      }
    }

    // NOT-196: aborting an issue whose PR already merged outside Dealer lands it as
    // done so dependents are released. Only a confirmed merge upgrades — an unreadable
    // state ("unknown") or no PR keeps today's `closed`, with the unknown case noted
    // in the event. The PR number gates the upgrade, as in the resolve path.
    // NOT-734: abort can fire from any status (e.g. developing/reviewing mid-flight),
    // so every active status carries a →done edge and the upgrade below always passes
    // here — a PR merged by hand during review lands as done with outstanding work
    // resolved exactly like any other abort (cancelled items fence the late worker
    // result via the lease-token CAS / completed instance). The status-machine gate
    // stays as defense-in-depth: without it a future table edit would throw inside
    // this transaction instead of degrading to closed-with-an-explanation.
    // NOT-734 round 2: the merge confirmation is bound to the exact PR number the
    // async wrapper checked before awaiting GitHub. A leased developer completion
    // can apply a clean handoff and replace the PR number while that read is
    // pending — without the binding below, the transaction would mark the issue
    // done and emit the *replacement* number as MERGED even though GitHub
    // confirmed only the old PR. A mismatch (or a missing binding) fails closed
    // to `closed`, with the mismatch noted in the event.
    const discovery = matchingDiscovery(issue, opts);
    const prNumber = issue.prNumber ?? discovery?.prNumber;
    const prMerged =
      opts?.externalMergeState === "merged" &&
      prNumber != null &&
      opts?.externalMergePrNumber != null &&
      opts.externalMergePrNumber === prNumber;
    const prNumberChanged =
      opts?.externalMergeState === "merged" &&
      opts?.externalMergePrNumber != null &&
      prNumber != null &&
      opts.externalMergePrNumber !== prNumber;
    const externallyMerged = prMerged && canTransitionIssue(issue.status, "done");
    const finalStatus = externallyMerged ? "done" : "closed";
    // Dismiss after finalStatus is known so the note names the transition.
    dismissOpenHumanActionsForTerminalIssue(issueId, {
      note: `dismissed by system: issue moved to ${finalStatus} via abort (${closeReason})`,
      extraResolution: { reason: closeReason },
    });
    transitionIssue(issueId, finalStatus, {
      ...(externallyMerged ? discovery : undefined),
      currentOwner: "system",
      currentIntent: externallyMerged
        ? "Merged outside Dealer"
        : opts?.systemReason
          ? `Closed by recovery: ${opts.systemReason}`
          : "Aborted by operator",
    });
    if (instance) completeWorkflowInstance(instance.id, externallyMerged ? "done" : "closed");
    appendWorkflowEvent({
      issueId,
      workflowInstanceId: instance?.id ?? null,
      type: externallyMerged ? "issue.completed" : "issue.closed",
      actorType: opts?.systemReason ? "system" : "human",
      actorRef: resolvedBy,
      stage: finalStatus,
      payload: externallyMerged
        ? { reason: closeReason, externalMerge: true, prNumber, prState: "MERGED" }
        : prMerged
          ? {
              reason: closeReason,
              prNumber,
              prState: "MERGED",
              doneTransitionBlocked: `no ${issue.status} → done edge`,
            }
          : prNumberChanged
            ? {
                reason: closeReason,
                prNumber,
                checkedPrNumber: opts?.externalMergePrNumber,
                prState: "MERGED",
                prNumberChanged: true,
              }
            : opts?.externalMergeState === "unknown" && prNumber != null
              ? { reason: closeReason, prNumber, prMergeStateUnknown: true }
              : { reason: closeReason },
    });

    return { alreadyClosed: false, issueStatus: finalStatus, runningSessionIds: running };
  })();

  // Outside the transaction, per the ticket contract: terminating a child process is not
  // a DB write, and must happen only once the abort itself is durably committed.
  for (const sessionId of tx.runningSessionIds) deps.killProcess(sessionId);

  return { ok: true, issueStatus: tx.issueStatus, alreadyClosed: tx.alreadyClosed };
}

export type CloseReadyIssueResult =
  | { ok: true; issueStatus: IssueStatus; alreadyClosed: boolean }
  | { ok: false; code: number; error: string };

/**
 * NOT-239: intentionally retire a `ready` issue that should never run — the
 * pre-execution counterpart to abort, never an alias for it. One transaction
 * re-reads the issue (never trusting a pre-transaction read), then atomically:
 * transitions `ready` → `closed`, removes any queue entry, and appends one
 * human-authored `issue.closed` event naming who closed it and whether it was
 * queued. No workflow instance, work item, or worker session is created — there
 * is nothing to create: any live work (an active instance, or pending/leased
 * items on a `ready` row) refuses with 409 and keeps Abort workflow as the only
 * way to stop running work. Non-`ready` statuses refuse the same way, so Close
 * can never silently end in-flight work.
 *
 * Idempotent like abort: a repeated call once the issue is `done`/`closed`
 * returns that state with no new event. A `closed` issue can never be admitted
 * afterwards — enqueue rejects it, start/execute reject the status, and the
 * coordinator tick's housekeeping drops any stale queued row.
 */
export function closeReadyIssue(issueId: string, closedBy: string): CloseReadyIssueResult {
  if (!getIssue(issueId)) return { ok: false, code: 404, error: "Issue not found" };

  const coded = (code: number, error: string): never => {
    throw Object.assign(new Error(error), { code });
  };

  let out: { issueStatus: IssueStatus; alreadyClosed: boolean };
  try {
    out = getDb().transaction((): { issueStatus: IssueStatus; alreadyClosed: boolean } => {
      const issue = getIssue(issueId);
      if (!issue) coded(404, "Issue not found");
      const fresh = issue as Issue;
      if (fresh.status === "done" || fresh.status === "closed") {
        dismissOpenHumanActionsForTerminalIssue(issueId, {
          note: `dismissed by system: issue is already ${fresh.status} (close-ready on a terminal issue)`,
          extraResolution: { reason: "closed_by_operator" },
        });
        return { alreadyClosed: true, issueStatus: fresh.status };
      }
      if (fresh.status !== "ready") {
        coded(
          409,
          `Only a ready issue can be closed — issue is ${fresh.status}; use Abort workflow for in-flight work`
        );
      }
      if (getActiveWorkflowInstance(issueId)) {
        coded(409, "Issue has an active workflow — use Abort workflow instead of Close issue");
      }
      for (const item of listWorkItemsForIssue(issueId)) {
        if (item.status === "pending" || item.status === "leased") {
          coded(409, "Issue has pending work — use Abort workflow instead of Close issue");
        }
      }
      const wasQueued = getQueuedEntryForIssue(issueId) != null;
      // Nesting-safe (better-sqlite3 savepoints, same as the admit path): the
      // removal joins this transaction, so dequeue + transition + event commit
      // together — a coordinator tick racing this close either started first
      // (the guards above refuse) or loses (its start preconditions fail).
      if (wasQueued) dequeueIssue(issueId);
      // A dormant open action (e.g. on an unready `ready` row) must not outlive
      // the issue as still-actionable work — resolve it as closed, not resumed.
      let resolvedActions = 0;
      resolvedActions = dismissOpenHumanActionsForTerminalIssue(issueId, {
        note: "dismissed by system: issue moved to closed via close-ready (closed_by_operator)",
        extraResolution: { reason: "closed_by_operator" },
      }).length;
      transitionIssue(issueId, "closed", {
        currentOwner: "system",
        currentIntent: "Closed by operator — will not execute",
      });
      appendWorkflowEvent({
        issueId,
        type: "issue.closed",
        actorType: "human",
        actorRef: closedBy,
        stage: "closed",
        payload: {
          reason: "closed_by_operator",
          closedBy,
          closedAt: new Date().toISOString(),
          wasQueued,
          resolvedActions,
        },
      });
      return { alreadyClosed: false, issueStatus: "closed" as IssueStatus };
    })();
  } catch (err) {
    const code = (err as { code?: number }).code;
    const message = err instanceof Error ? err.message : String(err);
    if (code === 404 || code === 409) return { ok: false, code, error: message };
    throw err;
  }
  return { ok: true, ...out };
}

/**
 * NOT-779: restart recovery found an in-flight issue it cannot safely progress on its
 * own (ambiguous PR identity, a PR closed without merging, nothing durable to resume).
 * Hand it to a human with the concrete reason instead of guessing: cancel queued work,
 * move to `needs_human`, and open one `policy_escalation` (resume / close) whose
 * evidence names what recovery saw.
 *
 * Idempotent: the action is keyed by `requestId`, so repeating recovery re-finds the
 * open action instead of stacking a second one. Never touches an issue with a leased
 * item (a worker may still own it) or one that is already terminal.
 */
export function escalateForRecovery(
  issueId: string,
  input: { reason: string; requestId: string; evidence: Record<string, unknown> }
): { humanActionId: string; created: boolean } | null {
  return getDb().transaction(() => {
    const fresh = getIssue(issueId);
    if (!fresh || fresh.status === "done" || fresh.status === "closed") return null;
    // NOT-1780: an operator-paused issue is intentionally idle — recovery
    // never escalates over the hold or moves its saved step.
    if (isOperatorPaused(fresh)) return null;
    const instance = getActiveWorkflowInstance(issueId);
    if (!instance) return null;
    const items = listWorkItemsForIssue(issueId);
    if (items.some((w) => w.status === "leased")) return null;
    const existing = listHumanActionsForIssue(issueId).find(
      (a) => a.status === "open" && a.actionType === "policy_escalation" && a.requestId === input.requestId
    );
    if (existing) return { humanActionId: existing.id, created: false };

    for (const item of items) {
      if (item.status === "pending") cancelWorkItem(item.id);
    }
    if (fresh.status === "needs_human") {
      getDb()
        .prepare("UPDATE issues SET current_owner = 'human', current_intent = ?, updated_at = ? WHERE id = ?")
        .run(input.reason, new Date().toISOString(), issueId);
    } else {
      transitionIssue(issueId, "needs_human", { currentOwner: "human", currentIntent: input.reason });
    }
    const action = createHumanAction({
      issueId,
      workflowInstanceId: instance.id,
      actionType: "policy_escalation",
      reason: input.reason,
      question: questionFor("policy_escalation", input.reason),
      evidence: { startupRecovery: input.evidence },
      responseOptions: responseOptionsFor("policy_escalation"),
      requestId: input.requestId,
    });
    const ev = eventEmitter(fresh, instance, null, "needs_human", fresh.currentRound);
    ev.emit("human_action.requested", {
      payload: { actionType: "policy_escalation", actionId: action.id, reason: input.reason, startupRecovery: true },
    });
    return { humanActionId: action.id, created: true };
  })();
}

/**
 * NOT-1780: park any idle issue for a human with an operator reason. The hold
 * is a column on the issue row — status, queue place, pending work items,
 * open human actions, branch and worktree are all untouched, so the saved
 * step continues exactly where it parked once resumed. Admission, the worker
 * loop, direct dispatch and the base-advance sync all honor the hold before
 * superseding or scheduling anything (see the guards in admission.ts,
 * worker-loop.ts, merge-conflict-sync.ts and this module).
 *
 * Rejected with 409 when a session is actively running or a work item is
 * leased (the issue is not idle — interrupting in-flight work is out of
 * scope), and for terminal issues. The check and the write run in one
 * transaction, so a racing start cannot both succeed: either admission
 * committed a leased item/session first (this answers 409) or the hold is
 * set first and every start path refuses.
 */
export type ParkIssueWithReasonResult =
  | { ok: true; issue: Issue }
  | { ok: false; code: number; error: string };

export function parkIssueWithReason(
  issueId: string,
  reason: string,
  parkedBy: string
): ParkIssueWithReasonResult {
  const trimmed = reason.trim();
  if (!trimmed) {
    return { ok: false, code: 400, error: "A nonblank reason is required to park an issue for a human" };
  }
  const issue = getIssue(issueId);
  if (!issue) return { ok: false, code: 404, error: "Issue not found" };
  if (issue.status === "done" || issue.status === "closed") {
    return { ok: false, code: 409, error: `Cannot park an issue that is ${issue.status}` };
  }
  if (getActiveWorkerSessionForIssue(issueId)) {
    return { ok: false, code: 409, error: "Cannot park an issue with an actively running session" };
  }
  if (listWorkItemsForIssue(issueId).some((w) => w.status === "leased")) {
    return { ok: false, code: 409, error: "Cannot park an issue with leased work — wait for the attempt to finish" };
  }
  return getDb().transaction((): ParkIssueWithReasonResult => {
    const fresh = getIssue(issueId);
    if (!fresh) return { ok: false, code: 404, error: "Issue not found" };
    if (fresh.status === "done" || fresh.status === "closed") {
      return { ok: false, code: 409, error: `Cannot park an issue that is ${fresh.status}` };
    }
    if (getActiveWorkerSessionForIssue(issueId)) {
      return { ok: false, code: 409, error: "Cannot park an issue with an actively running session" };
    }
    if (listWorkItemsForIssue(issueId).some((w) => w.status === "leased")) {
      return { ok: false, code: 409, error: "Cannot park an issue with leased work — wait for the attempt to finish" };
    }
    const alreadyPaused = operatorPauseReasonForIssue(fresh);
    const paused = setIssueOperatorPause(issueId, trimmed);
    if (alreadyPaused === null) {
      const instance = getActiveWorkflowInstance(issueId);
      appendWorkflowEvent({
        issueId,
        ...(instance ? { workflowInstanceId: instance.id } : {}),
        type: "issue.operator_parked",
        actorType: "human",
        actorRef: parkedBy,
        stage: fresh.status,
        round: fresh.currentRound,
        payload: { reason: trimmed, parkedBy },
      });
    }
    return { ok: true, issue: paused };
  })();
}

/**
 * NOT-1780: clear the operator hold on an issue — nothing else. The saved
 * step (queue place, pending work, open human actions, branch, worktree)
 * resumes ordinary eligibility on the next tick; unresolved actions stay
 * unresolved for their own Resume. Idempotent: resuming an unpaused issue
 * writes and audits nothing.
 */
export type ResumeParkedIssueResult =
  | { ok: true; issue: Issue; clearedReason: string | null }
  | { ok: false; code: number; error: string };

export function resumeParkedIssue(
  issueId: string,
  resumedBy: string
): ResumeParkedIssueResult {
  const issue = getIssue(issueId);
  if (!issue) return { ok: false, code: 404, error: "Issue not found" };
  return getDb().transaction((): ResumeParkedIssueResult => {
    const fresh = getIssue(issueId);
    if (!fresh) return { ok: false, code: 404, error: "Issue not found" };
    const clearedReason = clearIssueOperatorPause(issueId);
    if (clearedReason !== null) {
      const instance = getActiveWorkflowInstance(issueId);
      appendWorkflowEvent({
        issueId,
        ...(instance ? { workflowInstanceId: instance.id } : {}),
        type: "issue.operator_resumed",
        actorType: "human",
        actorRef: resumedBy,
        stage: fresh.status,
        round: fresh.currentRound,
        payload: { reason: clearedReason, resumedBy },
      });
    }
    return { ok: true, issue: getIssue(issueId)!, clearedReason };
  })();
}

/**
 * NOT-358: park an issue that is waiting on a usage-cap window for a
 * human. Cancels the deferred wait, leaves the worktree and branch untouched, and moves
 * the issue to `needs_human` with one open `policy_escalation` whose reason names the
 * cap and its `until`. Resolving that action with `resume` continues with whichever
 * agents are then set — a swap made while parked flows into the resumed round's frozen
 * profile snapshot (`queuedProfileSnapshot` reads the live issue row at enqueue time).
 *
 * Rejected with 409 when a session is actively running (or a work item is leased),
 * when there is no active workflow, or when no work item is waiting on such a window.
 * A reviewer-role wait tags the continuation so `resume` re-queues a reviewer at the
 * pinned head instead of defaulting to an unrelated developer round.
 */
export type ParkCapWaitResult =
  | { ok: true; issueStatus: Issue["status"]; humanActionId: string }
  | { ok: false; code: number; error: string };

export function parkCapWait(issueId: string, parkedBy: string): ParkCapWaitResult {
  const issue = getIssue(issueId);
  if (!issue) return { ok: false, code: 404, error: "Issue not found" };
  if (issue.status === "done" || issue.status === "closed") {
    return { ok: false, code: 409, error: `Cannot park an issue that is ${issue.status}` };
  }
  if (getActiveWorkerSessionForIssue(issueId)) {
    return { ok: false, code: 409, error: "Cannot park an issue with an actively running session" };
  }
  if (!getActiveWorkflowInstance(issueId)) {
    return { ok: false, code: 409, error: "Cannot park an issue with no active workflow" };
  }
  const items = listWorkItemsForIssue(issueId);
  if (items.some((w) => w.status === "leased")) {
    return { ok: false, code: 409, error: "Cannot park an issue with leased work — wait for the attempt to finish" };
  }
  if (!capWaitForIssue(issueId)) {
    return { ok: false, code: 409, error: "Issue is not waiting on a usage-cap window" };
  }

  return getDb().transaction((): ParkCapWaitResult => {
    const fresh = getIssue(issueId);
    if (!fresh) return { ok: false, code: 404, error: "Issue not found" };
    if (getActiveWorkerSessionForIssue(issueId)) {
      return { ok: false, code: 409, error: "Cannot park an issue with an actively running session" };
    }
    const instance = getActiveWorkflowInstance(issueId);
    if (!instance) return { ok: false, code: 409, error: "Cannot park an issue with no active workflow" };
    const liveItems = listWorkItemsForIssue(issueId);
    if (liveItems.some((w) => w.status === "leased")) {
      return { ok: false, code: 409, error: "Cannot park an issue with leased work — wait for the attempt to finish" };
    }
    const waitItem = liveItems.find((w) => w.status === "pending" && parkableWaitFor(w) != null);
    if (!waitItem) {
      return { ok: false, code: 409, error: "Issue is not waiting on a usage-cap window" };
    }
    const wait = parkableWaitFor(waitItem)!;
    const reason =
      `Parked by ${parkedBy} while waiting on usage cap: ${wait.reason} (wait until ${wait.until})`;
    // A reviewer-role wait resumes as a reviewer at the pinned head (the same
    // continuation reviewer-origin infra escalations tag); anything else takes the
    // generic developer resume.
    const resumeAsReviewer = waitItem.kind === "reviewer" && fresh.headSha != null;

    for (const item of liveItems) {
      if (item.status === "pending") cancelWorkItem(item.id);
    }

    const ev = eventEmitter(fresh, instance, waitItem.workerSessionId, "needs_human", fresh.currentRound);
    if (fresh.status === "needs_human") {
      getDb()
        .prepare("UPDATE issues SET current_owner = 'human', current_intent = ?, updated_at = ? WHERE id = ?")
        .run(reason, new Date().toISOString(), issueId);
    } else {
      transitionIssue(issueId, "needs_human", { currentOwner: "human", currentIntent: reason });
    }
    const action = createHumanAction({
      issueId,
      workflowInstanceId: instance.id,
      actionType: "policy_escalation",
      reason,
      question: questionFor("policy_escalation", reason, resumeAsReviewer),
      evidence: {
        parkedCapWait: {
          kind: wait.kind,
          until: wait.until,
          reason: wait.reason,
          parkedBy,
          parkedAt: new Date().toISOString(),
        },
      },
      continuationPreview: resumeAsReviewer
        ? { resumeRole: "reviewer", resumeHeadSha: fresh.headSha }
        : undefined,
      responseOptions: responseOptionsFor("policy_escalation", resumeAsReviewer),
    });
    ev.emit("human_action.requested", { payload: { actionType: "policy_escalation", actionId: action.id } });
    return { ok: true, issueStatus: getIssue(issueId)!.status, humanActionId: action.id };
  })();
}

export async function abortIssueAsync(
  issueId: string,
  resolvedBy: string,
  deps: AbortIssueDeps = defaultAbortDeps
): Promise<AbortResult> {
  const issue = getIssue(issueId);
  const check = issue && issue.status !== "done" && issue.status !== "closed"
    ? await checkExternalMerge(issue).catch(() => undefined)
    : undefined;
  const aborted = abortIssue(issueId, resolvedBy, deps, check);
  // NOT-362: an abort that landed as `done` means the PR was merged outside
  // Dealer — same post-check as every other terminal merged transition.
  if (aborted.ok && aborted.issueStatus === "done") triggerLinearPostMerge(issueId);
  return aborted;
}

/** Only close resolutions need a GitHub read. Bind the result to the checked
 * PR number or, for an unpublished issue, its repository and branch pair. */
async function preReadExternalMergeState(
  actionId: string,
  choice: string
): Promise<ExternalMergeCheck | undefined> {
  try {
    const action = getHumanAction(actionId);
    if (!action || action.status !== "open" || !action.issueId) return undefined;
    const resolution = parseHumanResolution(action.actionType, choice);
    if (!resolution || resolution.choice !== "close") return undefined;
    const issue = getIssue(action.issueId);
    return issue ? await checkExternalMerge(issue) : undefined;
  } catch {
    return undefined;
  }
}
