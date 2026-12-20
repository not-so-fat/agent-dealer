// packages/server/src/coordinator/red-first.ts
//
// NOT-1250: record-only handling of the developer's ````red-first proof
// block. Extraction follows the pr-description pattern (last four-backtick
// block wins); the parsed outcome is stored as a `red_first_proof` issue
// artifact bound to the head the round published. A missing or malformed
// block never fails, retries or escalates the round — it is only recorded
// here for the reviewer follow-up ticket to enforce.
import { z } from "zod";
import {
  RedFirstProofArtifact,
  RedFirstProofSchema,
  type RedFirstProof,
} from "@agent-dealer/shared";
import {
  createIssueArtifact,
  latestIssueArtifact,
  latestIssueArtifactForSession,
} from "../repository/artifacts.js";

export const RED_FIRST_PROOF_KIND = "red_first_proof";

/** Raw contents of the last four-backtick `red-first` block, or null when absent. */
export function extractRedFirstBlock(transcript: string): string | null {
  const blocks = transcript.matchAll(/^````red-first[ \t]*\r?\n([\s\S]*?)^````[ \t]*(?:\r?\n|$)/gm);
  let last: string | null = null;
  for (const block of blocks) last = (block[1] ?? "").replace(/\r?\n$/, "");
  return last;
}

/** Payload-free one-line rendering of a schema issue: field path + types only. */
function formatRedFirstIssue(issue: z.ZodIssue): string {
  let where = "";
  for (const seg of issue.path) {
    where += typeof seg === "number" ? `[${seg}]` : where ? `.${seg}` : `${seg}`;
  }
  let detail: string;
  switch (issue.code) {
    case "invalid_type":
      detail = `expected ${issue.expected}, received ${issue.received}`;
      break;
    case "invalid_enum_value":
      detail = `expected one of ${issue.options.join(", ")}`;
      break;
    case "invalid_literal":
      detail = `expected ${String(issue.expected)}`;
      break;
    case "too_small":
      detail = issue.type === "string" ? `shorter than ${issue.minimum} character(s)` : "too small";
      break;
    case "too_big":
      detail = issue.type === "string" ? `longer than ${issue.maximum} character(s)` : "too big";
      break;
    default:
      detail = "invalid value";
  }
  return `${where || "(root)"}: ${detail}`;
}

type ParsedRedFirstBlock =
  | { state: "missing" }
  | { state: "present"; proof: RedFirstProof }
  | { state: "malformed"; error: string };

function parseRedFirstBlock(block: string | null): ParsedRedFirstBlock {
  if (block === null) return { state: "missing" };
  let json: unknown;
  try {
    json = JSON.parse(block);
  } catch {
    return { state: "malformed", error: "the red-first block is not valid JSON" };
  }
  const parsed = RedFirstProofSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail = issue ? formatRedFirstIssue(issue) : "invalid";
    return { state: "malformed", error: `the red-first proof does not match the contract (${detail})` };
  }
  return { state: "present", proof: parsed.data };
}

function storeRedFirstProof(opts: {
  issueId: string;
  workerSessionId: string;
  content: RedFirstProofArtifact;
}): RedFirstProofArtifact | null {
  try {
    createIssueArtifact({
      issueId: opts.issueId,
      workerSessionId: opts.workerSessionId,
      kind: RED_FIRST_PROOF_KIND,
      author: "system",
      content: opts.content,
    });
  } catch (err) {
    console.warn(`[dealer] red-first proof persist failed for ${opts.issueId}: ${String(err)}`);
    return null;
  }
  return opts.content;
}

/**
 * Extract the round's red-first block and persist it as a `red_first_proof`
 * artifact. Best-effort by contract: returns the stored content, or null when
 * the write itself failed (logged) — never throws, so recording proof can
 * never change the developer outcome.
 *
 * `headSha` must be null until the round's publication is verified: the
 * conclusion-time record is written before the push/PR-identity steps, and
 * claiming the local worktree SHA there would report a head the round may
 * never publish. `rebindRedFirstProofToPublishedHead` replaces it afterwards.
 */
export function persistRedFirstProof(opts: {
  issueId: string;
  workerSessionId: string;
  transcript: string;
  headSha: string | null;
}): RedFirstProofArtifact | null {
  const parsed = parseRedFirstBlock(extractRedFirstBlock(opts.transcript));
  const content: RedFirstProofArtifact =
    parsed.state === "present"
      ? { state: "present", headSha: opts.headSha, proof: parsed.proof }
      : parsed.state === "malformed"
        ? { state: "malformed", headSha: opts.headSha, error: parsed.error }
        : { state: "missing", headSha: opts.headSha };
  return storeRedFirstProof({ issueId: opts.issueId, workerSessionId: opts.workerSessionId, content });
}

/**
 * Re-record the originating attempt's stored proof bound to the head the
 * round actually published (verified: local head === PR head). Same
 * state/proof/error as the conclusion-time row — only `headSha` changes —
 * so the publish-only retry, which has no transcript to re-extract from,
 * can bind the proof the original attempt recorded.
 *
 * Provenance is the whole point: a proof only counts for a head when the
 * attempt that recorded it produced that head. `sourceWorkerSessionId`
 * scopes the source row to the originating attempt:
 * - a session id: only that session's latest row may be rebound;
 * - `null`: provenance is known absent (e.g. a presumed-dead reclaim whose
 *   dead attempt never recorded a proof) — refuse, store nothing;
 * - omitted: legacy paths with no provenance plumbing (push-with-lease,
 *   usage-cap defer, restart recovery) fall back to the latest issue-wide
 *   row, still subject to the bound-head refusal below.
 * A source row already bound to a different head is stale by definition —
 * it exercised an earlier publication — and is refused in every mode; a
 * row already bound to this same head needs no second copy. No usable
 * source row is a no-op: rebinding never invents a proof. Best-effort
 * like `persistRedFirstProof`; never throws.
 */
export function rebindRedFirstProofToPublishedHead(opts: {
  issueId: string;
  workerSessionId: string;
  headSha: string;
  sourceWorkerSessionId?: string | null;
}): RedFirstProofArtifact | null {
  if (opts.sourceWorkerSessionId === null) return null;
  const art =
    typeof opts.sourceWorkerSessionId === "string"
      ? latestIssueArtifactForSession(opts.issueId, RED_FIRST_PROOF_KIND, opts.sourceWorkerSessionId)
      : latestIssueArtifact(opts.issueId, RED_FIRST_PROOF_KIND);
  if (!art?.contentJson) return null;
  let content: RedFirstProofArtifact;
  let json: unknown;
  try {
    json = JSON.parse(art.contentJson);
  } catch {
    content = { state: "malformed", headSha: opts.headSha, error: "stored red_first_proof artifact is not valid JSON" };
    return storeRedFirstProof({ issueId: opts.issueId, workerSessionId: opts.workerSessionId, content });
  }
  const parsed = RedFirstProofArtifact.safeParse(json);
  if (parsed.success) {
    // Already bound: never move a proof to a head it did not exercise. The
    // same-head case is already the latest record, so it needs no copy.
    if (parsed.data.headSha !== null) return null;
    content = { ...parsed.data, headSha: opts.headSha };
  } else {
    const issue = parsed.error.issues[0];
    const detail = issue ? formatRedFirstIssue(issue) : "invalid";
    const boundSha =
      json !== null && typeof json === "object" && typeof (json as { headSha?: unknown }).headSha === "string"
        ? ((json as { headSha: string }).headSha)
        : null;
    if (boundSha !== null && boundSha !== opts.headSha) return null;
    content = {
      state: "malformed",
      headSha: opts.headSha,
      error: `stored red_first_proof artifact does not match the contract (${detail})`,
    };
  }
  return storeRedFirstProof({ issueId: opts.issueId, workerSessionId: opts.workerSessionId, content });
}

/**
 * The worker session whose unbound (headSha-null) proof awaits binding to a
 * published head, or null when the latest row is already bound (or absent).
 * A publish-only retry enqueues with this session as its proof source, so a
 * retry chain keeps pointing at the originating attempt even when an
 * intermediate publish-only attempt stored nothing.
 */
export function latestUnboundRedFirstProofSessionId(issueId: string): string | null {
  const art = latestIssueArtifact(issueId, RED_FIRST_PROOF_KIND);
  if (!art?.contentJson || !art.workerSessionId) return null;
  let json: unknown;
  try {
    json = JSON.parse(art.contentJson);
  } catch {
    return null;
  }
  if (json !== null && typeof json === "object" && (json as { headSha?: unknown }).headSha === null) {
    return art.workerSessionId;
  }
  return null;
}

/**
 * The latest recorded red-first proof for the issue, or null when no
 * developer round has recorded one. A stored row that no longer parses
 * reads back as malformed rather than vanishing, so the reviewer can tell
 * a corrupt record from a round that never reported proof.
 */
export function readRedFirstProof(issueId: string): RedFirstProofArtifact | null {
  const art = latestIssueArtifact(issueId, RED_FIRST_PROOF_KIND);
  if (!art?.contentJson) return null;
  let json: unknown;
  try {
    json = JSON.parse(art.contentJson);
  } catch {
    return { state: "malformed", headSha: null, error: "stored red_first_proof artifact is not valid JSON" };
  }
  const parsed = RedFirstProofArtifact.safeParse(json);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const detail = issue ? formatRedFirstIssue(issue) : "invalid";
  const headSha =
    json !== null && typeof json === "object" && typeof (json as { headSha?: unknown }).headSha === "string"
      ? ((json as { headSha: string }).headSha)
      : null;
  return {
    state: "malformed",
    headSha,
    error: `stored red_first_proof artifact does not match the contract (${detail})`,
  };
}
