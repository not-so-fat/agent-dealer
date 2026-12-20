import { z } from "zod";

/**
 * NOT-1250: the developer's red-first proof block (````red-first), recorded on
 * every ordinary developer round. A check is trusted only after it has failed
 * on a known-bad case once: for every test added or changed to prove an
 * acceptance criterion, the same command must fail with the non-test changes
 * reverted to the issue base and pass at the final head. Criteria no new or
 * changed test proves (docs, `[ci]`, `[operator]`, pure refactor) carry an
 * exemption instead. The coordinator only records the block — a follow-up
 * ticket makes the reviewer enforce it.
 */

/** One proven criterion: same command red before the fix, green at head. */
export const RedFirstEntry = z.object({
  /** First 80 chars of the acceptance-criterion bullet. */
  criterion: z.string().min(1),
  /** `<test file>::<test name>` proving the criterion. */
  test: z.string().min(1),
  /** The exact command run twice. */
  command: z.string().min(1),
  preFix: z.object({
    result: z.literal("fail"),
    /** Failing assertion from the before-fix run, at most 600 chars. */
    excerpt: z.string().min(1).max(600),
  }),
  head: z.object({
    result: z.literal("pass"),
  }),
});
export type RedFirstEntry = z.infer<typeof RedFirstEntry>;

/** A criterion no new or changed test proves. */
export const RedFirstExemption = z.object({
  criterion: z.string().min(1),
  reason: z.string().min(1),
});
export type RedFirstExemption = z.infer<typeof RedFirstExemption>;

/** The structured block the developer session ends with (````red-first). */
export const RedFirstProofSchema = z.object({
  entries: z.array(RedFirstEntry).max(30).default([]),
  exempt: z.array(RedFirstExemption).max(30).default([]),
});
export type RedFirstProof = z.infer<typeof RedFirstProofSchema>;

/**
 * Stored `red_first_proof` artifact content: the recorded state of the
 * round's proof bound to the head the round published. `present` carries the
 * parsed proof; `malformed` carries a payload-free error; `missing` (no
 * block) carries neither. `headSha` is null when the round published no head.
 */
export const RedFirstProofArtifact = z.object({
  state: z.enum(["present", "missing", "malformed"]),
  headSha: z.string().nullable(),
  proof: RedFirstProofSchema.optional(),
  error: z.string().optional(),
});
export type RedFirstProofArtifact = z.infer<typeof RedFirstProofArtifact>;
