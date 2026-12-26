// packages/server/src/coordinator/merge-batch.ts
//
// NOT-1543: speculative integration for independently approved PRs on one
// repository. The post-approval merge path used to serialize every sibling
// through its own base sync + full-CI cycle after its predecessor landed
// (~13 minutes per PR when six green PRs queued up). This scheduler keeps
// the merge order and every existing approval/required-check gate, but
// evaluates the batch's integration states concurrently *before* landing:
//
//   build       — locally merge the approved heads cumulatively, in merge
//                 order (no CI yet). A textual conflict at member k makes
//                 k and everything after it ineligible for the batch.
//   evaluate    — member 1's ready gate and each successor's speculative
//                 sync + checks poll run concurrently (Promise.all), so
//                 their CI waits overlap in one wall-clock cycle. A member
//                 after the first reviewer-sourced member is not
//                 speculatively pushed at all. File disjointness is never
//                 consulted here: compatibility is proven only by green
//                 checks on the member's own integration state.
//   land        — strictly in merge order. Member 1 lands through the
//                 normal finalize. An operator-sourced successor lands on
//                 its speculative carry-over (the same clean-sync approval
//                 carry-over as NOT-1323, guarded so unlanded predecessors
//                 cannot ride along). The first reviewer-sourced successor
//                 is routed to re-review of its synced head and stops the
//                 batch landing — its approval must come from a reviewer,
//                 never from the batch.
//   serial      — the first red/conflicting/unavailable evaluation and
//                 every member after the landing prefix fall back to the
//                 existing one-at-a-time finalize, which re-syncs,
//                 re-reviews, and re-runs required checks against the real
//                 base. Nothing merges on a stale speculative result:
//                 landing re-enters the normal gates, which re-verify the
//                 head and the latest base immediately before merging.
//
// The scheduler is seam-driven so tests can simulate equal CI durations
// deterministically; production seams in auto-merge.ts wrap the ready CI
// gate, the post-approval base sync, and the pinned merge.
export type MergeBatchApprovalSource = "reviewer" | "final_review" | "operator";

export interface MergeBatchMember {
  issueId: string;
  approvalSource: MergeBatchApprovalSource;
}

/** One member's speculative evaluation: green checks on its integration state, or why not. */
export interface MergeBatchEvaluation {
  ready: boolean;
  /** The pushed head whose checks passed (null/absent = head unchanged). */
  syncedHeadSha?: string | null;
  reason?: string;
}

export interface MergeBatchSeams<
  M extends MergeBatchMember,
  R,
  E extends MergeBatchEvaluation = MergeBatchEvaluation,
> {
  /**
   * Build the cumulative integration locally, in merge order, without CI.
   * Returns how many leading members are eligible (`0..members.length`);
   * the first textual conflict ends eligibility — that member and all its
   * dependents are excluded because their tested inputs included it.
   */
  buildIntegration(members: readonly M[]): Promise<{ eligibleCount: number }>;
  /** Member 1's evaluation: its normal ready gate against the current base. */
  evaluateFirst(member: M): Promise<E>;
  /** A successor's evaluation: speculative sync onto its prefix integration + checks poll. */
  evaluateSpeculative(member: M, index: number): Promise<E>;
  /** Land member 1 through the normal finalize path. */
  landFirst(member: M): Promise<R>;
  /** Land an operator-sourced successor on its speculative carry-over. */
  landCarriedOver(member: M, evaluation: E): Promise<R>;
  /** Route a reviewer-sourced successor's synced head to re-review; stops batch landing. */
  routeToReview(member: M, evaluation: E): Promise<R>;
  /** The existing serial finalize for one member (re-sync, re-review, re-check). */
  serial(member: M): Promise<R>;
  /** Whether a seam result means the PR actually landed. */
  isLanded(result: R): boolean;
}

export type MergeBatchOutcome<R> =
  | { status: "result"; result: R }
  | { status: "error"; error: unknown };

/**
 * Run one speculative batch in merge order. Every member gets exactly one
 * outcome, aligned with the input order; a seam throw for one member is
 * captured as its outcome and never blocks the serial fallback for the
 * members behind it.
 */
export async function runMergeBatch<M extends MergeBatchMember, R, E extends MergeBatchEvaluation>(
  members: readonly M[],
  seams: MergeBatchSeams<M, R, E>
): Promise<Array<MergeBatchOutcome<R>>> {
  const outcomes: Array<MergeBatchOutcome<R> | undefined> = members.map(() => undefined);

  const record = (index: number, outcome: MergeBatchOutcome<R>): void => {
    outcomes[index] = outcome;
  };
  const serialFrom = async (from: number): Promise<void> => {
    for (let i = from; i < members.length; i++) {
      if (outcomes[i]) continue;
      try {
        record(i, { status: "result", result: await seams.serial(members[i]!) });
      } catch (error) {
        record(i, { status: "error", error });
      }
    }
  };

  if (members.length === 0) return [];

  let eligibleCount: number;
  try {
    const built = await seams.buildIntegration(members);
    eligibleCount = Math.max(0, Math.min(members.length, Math.floor(built.eligibleCount)));
  } catch {
    eligibleCount = 0;
  }
  if (eligibleCount === 0) {
    await serialFrom(0);
    return outcomes as Array<MergeBatchOutcome<R>>;
  }

  // Speculative pushes stop after the first reviewer-sourced successor:
  // members behind it are never pushed onto an unreviewed integration tip,
  // and land later through the serial path against the real base.
  let pushCount = eligibleCount;
  for (let i = 1; i < eligibleCount; i++) {
    if (members[i]!.approvalSource !== "operator") {
      pushCount = i + 1;
      break;
    }
  }

  // Concurrent evaluation: member 1's gate overlaps every speculative
  // sync + checks poll, so the batch spends one CI cycle of wall time
  // here instead of one cycle per member.
  const evaluations: Array<E | undefined> = members.map(() => undefined);
  const evalPromises: Array<Promise<void>> = [];
  evalPromises.push(
    (async () => {
      evaluations[0] = await seams.evaluateFirst(members[0]!);
    })()
  );
  for (let i = 1; i < pushCount; i++) {
    evalPromises.push(
      (async (index: number) => {
        evaluations[index] = await seams.evaluateSpeculative(members[index]!, index);
      })(i)
    );
  }
  const settled = await Promise.allSettled(evalPromises);
  let firstBad = -1;
  for (let i = 0; i < pushCount; i++) {
    const evalOutcome = settled[i]!;
    const evaluation = evaluations[i];
    if (evalOutcome.status === "rejected" || !evaluation?.ready) {
      firstBad = i;
      break;
    }
  }

  // Landing prefix: every evaluated member before the first bad evaluation.
  const landableCount = firstBad === -1 ? pushCount : firstBad;
  let landedPrevious = true;
  for (let i = 0; i < landableCount; i++) {
    const member = members[i]!;
    const evaluation = evaluations[i]!;
    try {
      let result: R;
      if (i === 0) {
        result = await seams.landFirst(member);
      } else if (member.approvalSource === "operator") {
        if (!landedPrevious) break;
        result = await seams.landCarriedOver(member, evaluation);
      } else {
        // First reviewer-sourced successor: a reviewer must approve the
        // synced head. Route it and stop — nobody behind it lands in this
        // batch, whatever their own approval source.
        record(i, { status: "result", result: await seams.routeToReview(member, evaluation) });
        landedPrevious = false;
        break;
      }
      record(i, { status: "result", result });
      landedPrevious = seams.isLanded(result);
      if (!landedPrevious) break;
    } catch (error) {
      record(i, { status: "error", error });
      landedPrevious = false;
      break;
    }
  }

  // Everything not landed or routed above re-runs the serial finalize,
  // which re-validates against the real base before any merge.
  await serialFrom(0);
  return outcomes as Array<MergeBatchOutcome<R>>;
}
