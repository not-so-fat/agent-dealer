import { z } from "zod";

/**
 * NOT-1250/NOT-1251: the developer-recorded red-first proof artifact.
 *
 * A check counts only after it has failed on known-bad (pre-fix) code once.
 * The developer records, per acceptance criterion, the test that failed
 * before the fix and passes at head, plus any criterion it claims an
 * exemption for. The coordinator stores it as a `red_first_proof` issue
 * artifact; the reviewer consumes it (see the server's `readRedFirstProof`)
 * and refuses approval for feature / bug-fix work without convincing proof.
 */
export const RED_FIRST_PROOF_ARTIFACT_KIND = "red_first_proof" as const;

export const RedFirstProofEntry = z.object({
  /** The acceptance criterion this test proves (verbatim criterion text). */
  criterion: z.string(),
  /** The test name that failed pre-fix and passes at head. */
  test: z.string(),
  /** The exact command that was run both times. */
  command: z.string(),
  /** Excerpt of the pre-fix (failing) output. */
  preFixExcerpt: z.string(),
  /** The result of the same command at head (e.g. "1 passed"). */
  headResult: z.string(),
});
export type RedFirstProofEntry = z.infer<typeof RedFirstProofEntry>;

export const RedFirstProofExemption = z.object({
  /** The acceptance criterion claimed exempt from red-first proof. */
  criterion: z.string(),
  /** Why no failing-first test exists for this criterion. */
  reason: z.string(),
});
export type RedFirstProofExemption = z.infer<typeof RedFirstProofExemption>;

export const RedFirstProof = z.object({
  /** The head SHA the proof was recorded at. */
  headSha: z.string(),
  entries: z.array(RedFirstProofEntry).default([]),
  exemptions: z.array(RedFirstProofExemption).default([]),
});
export type RedFirstProof = z.infer<typeof RedFirstProof>;

/** Alias matching the NOT-1250 naming (`RedFirstProofSchema`). */
export const RedFirstProofSchema = RedFirstProof;
