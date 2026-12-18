import {
  MERGE_CONFLICT_FILES_EVIDENCE_KEY,
  MERGE_FAILURE_EVIDENCE_KEY,
  MERGE_FAILURE_RESPONSE_OPTIONS,
  STALE_BASE_EVIDENCE_KEY,
} from "./human-resolution.js";
import { postApprovalSyncBudget } from "./merge-conflict-sync.js";

/** Substring every stale-base auto-merge hold reason carries (NOT-1050). */
export const STALE_BASE_REASON_MARKER = "(stale base)";

/**
 * Legacy budget-spent hold shape stored before the `staleBase` evidence key
 * existed: the canonical "already used N of M post-approval base sync(s)"
 * reason with only `mergeFailure: true` evidence and no `(stale base)`
 * marker (e.g. the push-only budget gate's reason). Recognizing the wording
 * keeps an already-stored hold classified as stale-base so its stored
 * "Another repair round" choice is rejected instead of queueing the
 * code-only developer round that cannot fix ancestry (NOT-1167).
 */
export const LEGACY_STALE_BASE_BUDGET_SPENT_REASON =
  /already used \d+ of \d+ post-approval base[- ]sync|post-approval base[- ]sync budget already used \d+ of \d+/;

export function isLegacyStaleBaseBudgetSpentReason(reason: string): boolean {
  return LEGACY_STALE_BASE_BUDGET_SPENT_REASON.test(reason);
}

export const SYNC_BASE_RESPONSE_OPTION = { choice: "sync_base" as const, label: "Sync base" };

/** Merge-failure options when the only fix is merging current base and budget is spent. */
export const STALE_BASE_BUDGET_SPENT_MERGE_FAILURE_OPTIONS: Array<{ choice: string; label: string }> = [
  { choice: "retry_merge", label: "Retry merge" },
  { choice: "close", label: "Close" },
];

function parseEvidence(evidenceJson: string | null): Record<string, unknown> | null {
  if (!evidenceJson) return null;
  try {
    return JSON.parse(evidenceJson) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function isMergeFailureEvidence(evidence: Record<string, unknown> | null): boolean {
  return evidence?.[MERGE_FAILURE_EVIDENCE_KEY] === true;
}

function hasConflictingFiles(evidence: Record<string, unknown> | null | undefined): boolean {
  const files = evidence?.[MERGE_CONFLICT_FILES_EVIDENCE_KEY];
  return Array.isArray(files) && files.length > 0;
}

/**
 * Stale-base classification is evidence-backed (`staleBase: true`) with the
 * reason marker as the legacy fallback for holds raised before the evidence
 * key existed. The legacy budget-spent wording (see
 * {@link LEGACY_STALE_BASE_BUDGET_SPENT_REASON}) is a third signal for holds
 * stored with neither marker nor evidence flag. Any signal suffices;
 * conflicting files always win (a real conflict needs a repair round, not
 * just ancestry).
 */
export function isStaleBaseClassified(
  reason: string,
  evidence: Record<string, unknown> | null | undefined
): boolean {
  if (hasConflictingFiles(evidence)) return false;
  return (
    reason.includes(STALE_BASE_REASON_MARKER) ||
    evidence?.[STALE_BASE_EVIDENCE_KEY] === true ||
    isLegacyStaleBaseBudgetSpentReason(reason)
  );
}

/**
 * NOT-1167 (repair round 2): stamp stale-base classification onto a replacement
 * escalation raised from a stale-base hold — e.g. when an operator-requested
 * base sync could not run (occupied/dirty sync checkout, no approval on file).
 * Without this the new reason ("base sync could not run: …") loses the marker
 * and `mergeFailureResponseOptionsFor` would resurrect the misleading
 * code-only `repair` option. The marker is appended only for pure stale-base
 * reasons (no conflicting files); the evidence flag is always set so routing
 * never depends on the wording surviving a later rewrite.
 */
export function staleBaseMergeFailureEscalation(
  reason: string,
  evidence: Record<string, unknown> = {}
): { reason: string; evidence: Record<string, unknown> } {
  const merged: Record<string, unknown> = {
    ...evidence,
    [MERGE_FAILURE_EVIDENCE_KEY]: true,
    [STALE_BASE_EVIDENCE_KEY]: true,
  };
  const stampedReason =
    !hasConflictingFiles(merged) && !reason.includes(STALE_BASE_REASON_MARKER)
      ? `${reason} ${STALE_BASE_REASON_MARKER}`
      : reason;
  return { reason: stampedReason, evidence: merged };
}

/** True when the hold is merge-failure whose reason names stale base (not a file conflict repair). */
export function isPureStaleBaseMergeFailureHold(action: {
  evidenceJson: string | null;
  reason: string;
}): boolean {
  const evidence = parseEvidence(action.evidenceJson);
  if (!isMergeFailureEvidence(evidence)) return false;
  return isStaleBaseClassified(action.reason, evidence);
}

export function mergeFailureQuestionFor(reason: string, options: Array<{ choice: string }>): string {
  const choices = options.map((o) => o.choice);
  if (choices.includes("sync_base") && !choices.includes("repair")) {
    return `${reason} Sync the current base into this branch, retry the merge, or close the issue?`;
  }
  if (!choices.includes("repair")) {
    return `${reason} Merge the latest base into the PR branch manually, then retry the merge, or close the issue?`;
  }
  return `${reason} Retry the merge, queue another repair round, or close the issue?`;
}

/** Stored response options for a merge-failure escalation (NOT-194), narrowed for stale-base holds. */
export function mergeFailureResponseOptionsFor(
  issueId: string,
  workflowInstanceId: string,
  reason: string,
  evidence: Record<string, unknown> = { [MERGE_FAILURE_EVIDENCE_KEY]: true }
): Array<{ choice: string; label: string }> {
  if (!isStaleBaseClassified(reason, evidence)) return [...MERGE_FAILURE_RESPONSE_OPTIONS];

  const budget = postApprovalSyncBudget(issueId, workflowInstanceId);
  if (budget.used >= budget.limit) return [...STALE_BASE_BUDGET_SPENT_MERGE_FAILURE_OPTIONS];

  return [
    { ...SYNC_BASE_RESPONSE_OPTION },
    { choice: "retry_merge", label: "Retry merge" },
    { choice: "close", label: "Close" },
  ];
}

export function allowedMergeFailureChoicesForHold(
  action: { evidenceJson: string | null; reason: string },
  issueId: string,
  workflowInstanceId: string
): string[] {
  const evidence = parseEvidence(action.evidenceJson) ?? { [MERGE_FAILURE_EVIDENCE_KEY]: true };
  if (!isMergeFailureEvidence(evidence)) {
    return ["retry_merge", "repair", "close"];
  }
  return mergeFailureResponseOptionsFor(issueId, workflowInstanceId, action.reason, evidence).map((o) => o.choice);
}
