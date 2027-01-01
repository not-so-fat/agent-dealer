// packages/server/src/coordinator/review-freeze.ts
//
// NOT-1901: recover the frozen first-blocking set from persisted reviews.
// The set is derived purely from `review.submitted` workflow events of one
// instance (the durable record commands.ts writes for every completed
// review), so it survives coordinator restarts and reviewer changes — the
// derivation never reads the current reviewer's identity or memory, and an
// invalid/contradictory response (never persisted as review.submitted, or
// persisted incomplete) cannot reset it.
import type { WorkflowEvent } from "@agent-dealer/shared";
import {
  deriveFrozenBlockersFromReviews,
  type FrozenReviewState,
  type ReviewerResult,
  type ReviewerTraceContext,
} from "./reviewer-result.js";

/** Persisted reviews of one workflow instance, oldest first, parsed leniently. */
export function persistedReviewsFromEvents(
  events: readonly WorkflowEvent[],
  workflowInstanceId: string
): Array<{ round: number | null; result: ReviewerResult }> {
  const reviews: Array<{ round: number | null; result: ReviewerResult }> = [];
  for (const e of events) {
    if (e.type !== "review.submitted" || e.workflowInstanceId !== workflowInstanceId) continue;
    if (!e.payloadJson) continue;
    try {
      const result = JSON.parse(e.payloadJson) as ReviewerResult;
      if (!result || typeof result !== "object" || !Array.isArray(result.findings)) continue;
      reviews.push({ round: e.round ?? null, result });
    } catch {
      // An unreadable historical payload breaks nothing: the freeze derives
      // from the remaining persisted reviews, exactly as events before it.
    }
  }
  return reviews;
}

/** The frozen set + last reviewed SHA recovered from an instance's persisted reviews. */
export function frozenStateFromEvents(
  events: readonly WorkflowEvent[],
  workflowInstanceId: string,
  /** NOT-1939: trace context so untraced evidence requests never freeze. */
  ctx?: ReviewerTraceContext
): FrozenReviewState {
  return deriveFrozenBlockersFromReviews(persistedReviewsFromEvents(events, workflowInstanceId), ctx);
}
