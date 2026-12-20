// packages/server/src/coordinator/red-first-proof.ts
//
// NOT-1251: read the developer's latest `red_first_proof` artifact for the
// reviewer prompt. The artifact schema itself lives in
// `@agent-dealer/shared` (`RedFirstProofSchema`, NOT-1250); this reader is
// total — it never throws into the reviewer effect. No artifact reads as
// `missing`, unparseable/invalid content as `malformed`, and both carry the
// error text the reviewer prompt renders so the reviewer can name the state.
import {
  RED_FIRST_PROOF_ARTIFACT_KIND,
  RedFirstProofSchema,
  type RedFirstProof,
} from "@agent-dealer/shared";
import { latestIssueArtifact } from "../repository/artifacts.js";

export { RED_FIRST_PROOF_ARTIFACT_KIND, RedFirstProofSchema };
export type { RedFirstProof, RedFirstProofEntry, RedFirstProofExemption } from "@agent-dealer/shared";

/** The proof's read state for one issue: recorded, absent, or unusable. */
export type RedFirstProofRead =
  | { state: "ok"; proof: RedFirstProof }
  | { state: "missing"; error: string }
  | { state: "malformed"; error: string };

/** Alias: the read-state type under its prompt-input name. */
export type RedFirstProofState = RedFirstProofRead;

const MISSING_ERROR = "no red_first_proof artifact recorded for this issue";

/** Parse one artifact's raw `content_json` into a read state. Pure. */
export function parseRedFirstProof(raw: string | null): RedFirstProofRead {
  if (!raw) return { state: "missing", error: MISSING_ERROR };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      state: "malformed",
      error: `red_first_proof artifact is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const result = RedFirstProofSchema.safeParse(parsed);
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { state: "malformed", error: `red_first_proof artifact failed validation: ${detail}` };
  }
  return { state: "ok", proof: result.data };
}

/** The latest `red_first_proof` artifact for the issue, as a read state. */
export function readRedFirstProof(issueId: string): RedFirstProofRead {
  let artifact;
  try {
    artifact = latestIssueArtifact(issueId, RED_FIRST_PROOF_ARTIFACT_KIND);
  } catch (err) {
    return {
      state: "malformed",
      error: `could not read the red_first_proof artifact: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return parseRedFirstProof(artifact?.contentJson ?? null);
}
