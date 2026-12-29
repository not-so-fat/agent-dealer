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

// ---------------------------------------------------------------------------
// NOT-1407: red/green pairing after leading setup steps. A before-fix
// reproduction commonly begins with a step that reverts the fix —
// `git checkout <sha> -- <files> && <cmd>` — while the passing final-head
// run is the bare test command `<cmd>`. The two pair when one command's
// segment chain is a suffix of the other's: any leading `&&`/`;`-separated
// setup steps are ignored, but the remaining test command must still match
// segment for segment, so a different test command never pairs.

/** Splits a shell command chain on top-level `&&`, `;` and newlines (quoted text is kept intact). */
function splitCommandChain(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      segments.push(current);
      current = "";
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      segments.push(current);
      current = "";
      i++;
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

function isSegmentSuffix(shorter: string[], longer: string[]): boolean {
  if (shorter.length === 0 || shorter.length > longer.length) return false;
  const offset = longer.length - shorter.length;
  return shorter.every((segment, i) => segment === longer[offset + i]);
}

/**
 * NOT-1407: true when an `expected_fail` (red) command and a `pass` (green)
 * command run the same test command once any leading setup steps are
 * stripped — e.g. `git checkout <sha> -- <files> && <cmd>` pairs with
 * `<cmd>`. Exact matches pair as before; different test commands never do.
 *
 * NOT-1700: entries may also be passed as whole validation-command objects;
 * only their executable `command` is compared. The optional `setup` metadata
 * (base SHA / reverted paths describing how the red run was produced) is
 * ignored for pairing, so command and test target are matched independently
 * of setup. Trailing prose appended to `command` itself still never pairs —
 * no arbitrary shell text is stripped to make it match.
 */
export function validationCommandsPair(
  expectedFailCommand: string | { command: string; setup?: unknown },
  passCommand: string | { command: string; setup?: unknown }
): boolean {
  const red = splitCommandChain(typeof expectedFailCommand === "string" ? expectedFailCommand : expectedFailCommand.command);
  const green = splitCommandChain(typeof passCommand === "string" ? passCommand : passCommand.command);
  return isSegmentSuffix(red, green) || isSegmentSuffix(green, red);
}
