import {
  MERGE_CONFLICT_FILES_EVIDENCE_KEY,
  MERGE_FAILURE_EVIDENCE_KEY,
  MERGE_FAILURE_RESPONSE_OPTIONS,
} from "./human-resolution.js";
import { postApprovalSyncBudget } from "./merge-conflict-sync.js";

/** Substring every stale-base auto-merge hold reason carries (NOT-1050). */
export const STALE_BASE_REASON_MARKER = "(stale base)";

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

/** True when the hold is merge-failure whose reason names stale base (not a file conflict repair). */
export function isPureStaleBaseMergeFailureHold(action: {
  evidenceJson: string | null;
  reason: string;
}): boolean {
  const evidence = parseEvidence(action.evidenceJson);
  if (!isMergeFailureEvidence(evidence)) return false;
  if (!action.reason.includes(STALE_BASE_REASON_MARKER)) return false;
  const files = evidence?.[MERGE_CONFLICT_FILES_EVIDENCE_KEY];
  if (Array.isArray(files) && files.length > 0) return false;
  return true;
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
  if (!reason.includes(STALE_BASE_REASON_MARKER)) return [...MERGE_FAILURE_RESPONSE_OPTIONS];
  const files = evidence[MERGE_CONFLICT_FILES_EVIDENCE_KEY];
  if (Array.isArray(files) && files.length > 0) return [...MERGE_FAILURE_RESPONSE_OPTIONS];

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