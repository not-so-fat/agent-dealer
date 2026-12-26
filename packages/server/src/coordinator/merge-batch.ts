// packages/server/src/coordinator/merge-batch.ts
//
// NOT-1543: speculative integration for independently approved PRs on one
// repository. The post-approval merge path used to serialize every sibling
// through its own base sync + full-CI cycle after its predecessor landed
// (~13 minutes per PR when six green PRs queued up). Owner decision
// (2026-12-25 19:45 PT): build ONE stacked integration head on a SCRATCH
// ref (never on a member PR branch), run ONE CI cycle on it, and on
// failure split/bisect the stack to isolate the failing PR — send only
// that PR to repair and merge the rest. File disjointness alone never
// counts as compatibility proof; the stack CI verdict on the built
// integration tree is the proof.
//
//   evaluate — seams.evaluateStack(members) builds the cumulative
//     integration locally (merge order from the current base tip) and
//     runs one CI cycle on the resulting scratch head. Verdicts:
//       pass        — the whole slice's integration tree is green.
//       fail        — the integration does not build (textual conflict)
//                     or its checks failed: some member in the slice is
//                     at fault; bisect prefixes to isolate the first bad
//                     member (prefixes are evaluated the same way).
//       unavailable — CI could not be run/determined (push/PR/poll
//                     failure, timeout, timeouts): prove nothing, fall
//                     back to the serial finalize for every member.
//   isolate  — on fail, bisect to the first bad member, exclude it
//     (it goes serial, where the normal post-sync path queues ITS OWN
//     repair round against its own branch — never a sibling's), then
//     rebuild the stack without it and evaluate once more. Repeat per
//     culprit. Bisect assumes a bad member poisons every prefix that
//     includes it; if that monotonicity is violated a wrong member may
//     be excluded to the serial path (safe, just loses the batch
//     benefit) and the rebuilt stack re-evaluation catches what remains.
//   land     — proven members land strictly in merge order through the
//     normal finalize (approval, ready gate, pinned merge all re-run;
//     the batch only supplies the stack proof and, in production, the
//     expected prefix tree each landing must reproduce). The first
//     member that does not land stops batch landing: everyone behind
//     it — and every excluded/never-proven member — goes through the
//     serial finalize, which re-validates against the real base. No PR
//     branch is ever pushed by the batch itself.
//
// The scheduler is seam-driven so tests can simulate equal CI durations
// deterministically; production seams in auto-merge.ts wrap the local
// integration build, the ephemeral scratch-PR CI run, and the normal
// finalize.
export interface MergeBatchMember {
  issueId: string;
}

export type StackVerdict = "pass" | "fail" | "unavailable";

export interface StackEvaluation {
  verdict: StackVerdict;
  reason?: string;
  /** The scratch integration head CI ran on (the slice's stacked tip). */
  scratchHeadSha?: string | null;
}

export interface MergeBatchSeams<M extends MergeBatchMember, R> {
  /**
   * Build the slice's cumulative integration (in merge order, from the
   * current base) on a scratch ref and run ONE CI cycle on its head.
   * `fail` covers both an unbuildable integration (conflict) and red
   * checks; `unavailable` means CI could not decide — never treat it
   * as a failure isolating a member, and never as a pass.
   */
  evaluateStack(members: readonly M[]): Promise<StackEvaluation>;
  /**
   * The normal finalize for one member. `batch` = land on the stack
   * proof just produced; `serial` = the pre-existing one-at-a-time
   * path (re-sync, re-review, re-check against the real base). In
   * production both run the same finalize body; the mode only tells
   * the seam whether the stack proof may be consulted.
   */
  finalize(member: M, mode: "batch" | "serial"): Promise<R>;
  /** Whether a seam result means the PR actually landed. */
  isLanded(result: R): boolean;
}

export type MergeBatchOutcome<R> =
  | { status: "result"; result: R }
  | { status: "error"; error: unknown };

async function evaluateOrUnavailable<M extends MergeBatchMember, R>(
  seams: MergeBatchSeams<M, R>,
  slice: readonly M[]
): Promise<StackEvaluation> {
  try {
    return await seams.evaluateStack(slice);
  } catch (err) {
    return { verdict: "unavailable", reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Run one speculative batch. Every member gets exactly one outcome,
 * aligned with the input order; a seam throw for one member is captured
 * as its outcome and never blocks the serial fallback behind it.
 *
 * Cost on the success path: exactly one evaluateStack call (one CI
 * cycle) for the whole batch, however many members it has.
 */
export async function runMergeBatch<M extends MergeBatchMember, R>(
  members: readonly M[],
  seams: MergeBatchSeams<M, R>
): Promise<Array<MergeBatchOutcome<R>>> {
  const outcomes: Array<MergeBatchOutcome<R> | undefined> = members.map(() => undefined);
  if (members.length === 0) return [];

  const recordFinalize = async (index: number, mode: "batch" | "serial"): Promise<void> => {
    try {
      outcomes[index] = { status: "result", result: await seams.finalize(members[index]!, mode) };
    } catch (error) {
      outcomes[index] = { status: "error", error };
    }
  };

  // Isolation loop: evaluate the candidate stack; while it fails,
  // bisect its prefixes to the first bad member, exclude that member
  // to the serial path, and re-evaluate the rebuilt stack. Each
  // iteration removes exactly one culprit, so this terminates.
  const proven = new Set<number>();
  let candidates = members.map((_, i) => i);
  while (candidates.length > 0) {
    const evaluation = await evaluateOrUnavailable(seams, candidates.map((i) => members[i]!));
    if (evaluation.verdict === "pass") {
      for (const i of candidates) proven.add(i);
      break;
    }
    if (evaluation.verdict === "unavailable") break;

    // Fail: prefix 0 (empty) is trivially green and the full candidate
    // prefix just failed — bisect for the smallest failing prefix.
    let lo = 0;
    let hi = candidates.length;
    let aborted = false;
    while (hi - lo > 1) {
      const mid = lo + Math.floor((hi - lo) / 2);
      const midEvaluation = await evaluateOrUnavailable(
        seams,
        candidates.slice(0, mid).map((i) => members[i]!)
      );
      if (midEvaluation.verdict === "pass") lo = mid;
      else if (midEvaluation.verdict === "fail") hi = mid;
      else {
        aborted = true;
        break;
      }
    }
    if (aborted) break;
    const culprit = candidates[hi - 1]!;
    candidates = candidates.filter((i) => i !== culprit);
  }

  // Land the proven prefix strictly in merge order. The first member
  // that does not land (or throws) ends batch landing — its stack
  // proof depended on landing in order, so everyone behind it falls
  // back to serial re-validation against the real base.
  let landing = true;
  for (let i = 0; i < members.length && landing; i++) {
    if (!proven.has(i)) continue;
    await recordFinalize(i, "batch");
    const outcome = outcomes[i]!;
    if (outcome.status !== "result" || !seams.isLanded(outcome.result)) landing = false;
  }

  // Everything not landed above — excluded culprits, members behind a
  // failed landing, and all members when no stack proof was produced —
  // runs the serial finalize in merge order. For an excluded culprit
  // this is exactly the path that queues its own developer repair
  // round when its fresh checks fail.
  for (let i = 0; i < members.length; i++) {
    if (outcomes[i]) continue;
    await recordFinalize(i, "serial");
  }

  return outcomes as Array<MergeBatchOutcome<R>>;
}
