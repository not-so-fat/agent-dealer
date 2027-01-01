// packages/server/src/coordinator/auto-merge.ts
//
// NOT-102: after reviewer approve with per-issue autoMerge, merge the PR then mark the
// issue done (skipping final_review). Runs *after* the routing transaction so `gh` never
// holds the SQLite write lock. Merge failures escalate to policy_escalation.
//
// Crash safety: routing parks the issue at final_review / system / AUTO_MERGE_INTENT with
// no human action. recoverStrandedAutoMerges() (startup + coordinator tick) retries
// finalize so a process death cannot leave the issue silently half-done. If `gh` already
// merged before the DB write, a re-run treats "already merged" as success.
//
// Network calls are async (promisify(execFile) + timeout) — never spawnSync on the
// coordinator event loop. A hung `gh` (auth prompt, outage, rate limit) must fail bounded
// and escalate, not freeze every other issue's work.
//
// Concurrency: finalizeAutoMerge is single-flight per issueId (in-process), and
// NOT-1422 admits distinct issues FIFO per canonical repository so sibling
// finalizers cannot validate against the same main tip. Success and
// escalate txns are also defensive if a racer already wrote done / needs_human.
//
// NOT-151: issue.repo is a portable GitHub identity after NOT-149 — never pass it to
// execFile as cwd (Node reports that as misleading `spawn gh ENOENT`). Resolve via
// classifyIssueRepo → managed/legacy local path first.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Issue } from "@agent-dealer/shared";
import {
  GithubCredentialError,
  githubCredentialChildEnv,
  isGithubCredentialRefusal,
  mergeGithubCredentialChildEnv,
  redactGithubSecrets,
} from "@agent-dealer/shared";
import { classifyIssueRepo } from "../adapters/managed-repo.js";
import { pollPrChecksDetailed, realGithubAdapter } from "../adapters/github.js";
import { fetchRemoteBase, listChangedFiles } from "../adapters/git-worktree.js";
import {
  boundGithubCredentialForRepo,
  runWithGithubCredential,
} from "../adapters/credential-context.js";
import { getDb } from "../db/index.js";
import { latestIssueArtifact } from "../repository/artifacts.js";
import { getIssue, isOperatorPaused, listIssues, transitionIssue } from "../repository/issues.js";
import {
  appendWorkflowEvent,
  completeWorkflowInstance,
  eventCursor,
  getActiveWorkflowInstance,
  listWorkflowEventsForIssue,
} from "../repository/workflow-events.js";
import { enqueueWorkItem, listWorkItemsForIssue } from "../repository/work-items.js";
import { getAgent } from "../repository/agents.js";
import { buildProfileSnapshot, serializeProfileSnapshot } from "./profile-snapshot.js";
import {
  createHumanAction,
  findOpenHumanAction,
  findOpenHumanActionByRequestId,
  resolveHumanAction,
} from "../repository/human-actions.js";
import {
  MERGE_FAILURE_EVIDENCE_KEY,
  MERGE_FAILURE_RESPONSE_OPTIONS,
  STALE_BASE_EVIDENCE_KEY,
} from "./human-resolution.js";
import {
  runMergeBatch,
  type MergeBatchMember,
  type MergeBatchSeams,
  type StackEvaluation,
} from "./merge-batch.js";
import {
  awaitDealerSyncedHeadChecks,
  isMergeConflictFailure,
  mergeSyncChecksTimeoutMs,
  mergeSyncConfig,
  runMergeConflictSync,
} from "./merge-conflict-sync.js";
import {
  isStaleBaseClassified,
  mergeFailureQuestionFor,
  mergeFailureResponseOptionsFor,
  staleBaseMergeFailureEscalation,
} from "./stale-base-merge-hold.js";
import { triggerLinearPostMerge } from "./linear-merge-verify.js";
import { dismissOpenHumanActionsForTerminalIssue } from "./terminal-human-actions.js";
import { startBaseAdvancedScan } from "./base-advanced-scan.js";
import { runHeldWork } from "../power/host-awake-lifecycle.js";
import {
  OPERATOR_VERIFICATION_RESPONSE_OPTIONS,
  formatOperatorCriteria,
  getOperatorCriteriaForIssue,
  hasOperatorVerificationForHead,
  missingOperatorCriteriaForHead,
  operatorVerificationRequestId,
  snapshotAcceptanceCriteria,
} from "./operator-criteria.js";
import {
  VISUAL_EVIDENCE_ARTIFACT_KIND,
  readVisualEvidenceHold,
  resolveReviewerVisualEvidence,
  type ResolvedReviewerVisualEvidence,
  type VisualEvidenceFetcher,
  type VisualEvidenceHold,
} from "./reviewer-visual-evidence.js";
import {
  mergeTreeEqualsTree,
  mergeTreeMatchesHeadTree,
  promoteAndAwaitReadyCi,
  realReadyCiGh,
  READY_CI_DEFAULT_STALL_TIMEOUT_MS,
  type ReadyCiGateOpts,
  type ReadyCiOutcome,
} from "./ready-ci-gate.js";

export { READY_CI_DEFAULT_STALL_TIMEOUT_MS };
import { getOperatorRoundForIssue, updateOperatorRound, type OperatorRound } from "../repository/operator-rounds.js";

const run = promisify(execFile);

/** Bound each `gh` shell-out so a hang cannot freeze the coordinator process. */
export const GH_MERGE_TIMEOUT_MS = 20_000;

/** `alreadyMerged`: GitHub reported the PR merged before this call — not a merge
 * Dealer just made (crash recovery, or a human merged it by hand).
 * NOT-747 `headMoved`: the PR head was confirmed (by a successful read) to be a
 * different SHA than `expectedHeadSha`; the PR was left unmerged. */
export type MergePrResult =
  | { ok: true; alreadyMerged?: boolean }
  | { ok: false; reason: string; headMoved?: { currentHeadSha: string } };

/**
 * NOT-747: `expectedHeadSha` is the reviewed/approved head (required — the
 * 2026-12-03-gha-budget optional `matchHeadSha` pin is now mandatory). The
 * production adapter passes it to GitHub as the merge's atomic precondition
 * (`--match-head-commit`), so only that exact head can merge.
 */
export type MergePr = (opts: {
  cwd: string;
  number: number;
  expectedHeadSha: string;
  /** NOT-1933: issue repository identity selecting its GitHub credential. */
  repo?: string;
}) => Promise<MergePrResult>;

/** Must match projection.ts's auto_merge currentIntent — recovery keys off this string. */
export const AUTO_MERGE_INTENT = "Auto-merging approved PR";

/**
 * NOT-314: the issue intent while an `[operator]` gate holds the merge. Named
 * verbatim by the ticket: the PR stays unmerged in `needs_human` under this intent
 * until the human records a result or waives the criterion.
 */
export const OPERATOR_VERIFICATION_INTENT = "Operator verification required before merge";

/**
 * NOT-314 fail-closed: the stable request id for the no-head escalation, so
 * repeat finalizes dedupe onto the one open `policy_escalation` instead of
 * stacking a new one per tick.
 */
export const OPERATOR_VERIFICATION_NO_HEAD_REQUEST_ID = "operator-verification-blocked:no-head";

const ALREADY_MERGED = /already (been )?merged|pull request is not mergeable:.*merged/i;

/**
 * Map issue.repo (portable identity or legacy local path) to a real filesystem cwd for
 * `gh pr merge`. Missing managed clones fail closed with a clear reason — never hand the
 * identity string to execFile.
 */
export function resolveAutoMergeCwd(
  repoField: string
): { ok: true; cwd: string } | { ok: false; reason: string } {
  try {
    const classified = classifyIssueRepo(repoField);
    const cwd = classified.repoPath;
    if (classified.kind === "managed") {
      const hasGit =
        fs.existsSync(path.join(cwd, ".git")) || fs.existsSync(path.join(cwd, "HEAD"));
      if (!hasGit) {
        return {
          ok: false,
          reason: `Managed clone missing for ${classified.identity} (${cwd}). Re-run the developer step so Dealer can clone it, or restore the checkout under execution/repos.`,
        };
      }
    }
    return { ok: true, cwd };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/** True when Node killed the child for exceeding `timeout` (promisify(execFile)). */
export function isGhTimeoutError(err: unknown): boolean {
  const e = err as { killed?: boolean; signal?: string | null };
  return Boolean(e.killed || e.signal === "SIGTERM");
}

/** True when Node failed to spawn (missing binary *or* missing cwd — both surface ENOENT). */
export function isGhSpawnEnoent(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  if (e.code === "ENOENT") return true;
  const msg = (e.message ?? "").toLowerCase();
  return msg.includes("spawn") && msg.includes("enoent");
}

/**
 * Distinguish "cwd is not a real directory" from "gh missing on PATH" — both look like
 * `spawn gh ENOENT` from Node. Prefer checking the cwd on disk over trusting the message.
 */
export function ghSpawnEnoentReason(err: unknown, cwd: string): string | null {
  if (!isGhSpawnEnoent(err)) return null;
  if (!fs.existsSync(cwd)) {
    return `invalid merge cwd (${cwd}) — path does not exist (portable issue.repo must not be used as cwd)`;
  }
  return "gh not on PATH — install GitHub CLI (`gh`) and ensure the daemon can see it";
}

/** Map an execFile failure to a stable reason string (timeout vs stderr/stdout). */
export function ghErrorReason(err: unknown, fallback: string, cwd?: string): string {
  const e = err as {
    stderr?: string;
    stdout?: string;
    message?: string;
  };
  if (isGhTimeoutError(err)) {
    return `gh timed out after ${GH_MERGE_TIMEOUT_MS}ms`;
  }
  if (cwd) {
    const spawnReason = ghSpawnEnoentReason(err, cwd);
    if (spawnReason) return spawnReason;
  }
  return redactGithubSecrets((e.stderr || e.stdout || e.message || fallback).trim() || fallback, []);
}

/**
 * NOT-1933 repair: `fetchRemoteBase` spawns through the worktree adapter,
 * which only sees a credential bound to the async flow — bind this repo's
 * credential around the fetch so the child carries only its owner's token.
 * Any failure (including an unusable configured credential) reads as null,
 * matching the callers' existing `.catch(() => null)` contract; the gate /
 * merge attempt that precedes these reads parks naming the owner.
 */
async function fetchRemoteBaseForRepo(
  repo: string,
  cwd: string,
  baseBranch: string,
  timeoutMs: number
): Promise<Awaited<ReturnType<typeof fetchRemoteBase>> | null> {
  try {
    return await runWithGithubCredential(boundGithubCredentialForRepo(repo), () =>
      fetchRemoteBase(cwd, baseBranch, timeoutMs)
    );
  } catch {
    return null;
  }
}

/** NOT-1933 repair: env carrying only `repo`'s selected credential (undefined = ambient), scrubbed of every PAT var. */
function repoGitEnv(repo: string): Record<string, string> | undefined {
  const { env } = githubCredentialChildEnv(repo);
  return env ? mergeGithubCredentialChildEnv(process.env, env) : undefined;
}

/**
 * NOT-747: one bounded `gh pr view` read of the PR's head and state.
 * NOT-1060: also reads `baseRefName` (null when absent — missing identity);
 * the merge-site re-read compares it with the approved branch.
 */
async function readPrHead(
  cwd: string,
  number: number,
  repo?: string
): Promise<
  { ok: true; headRefOid: string; state: string; baseRefName: string | null } | { ok: false; reason: string }
> {
  try {
    const { env } = githubCredentialChildEnv(repo ?? null);
    const { stdout } = await run("gh", ["pr", "view", String(number), "--json", "headRefOid,state,baseRefName"], {
      cwd,
      encoding: "utf8",
      timeout: GH_MERGE_TIMEOUT_MS,
      ...(env ? { env: mergeGithubCredentialChildEnv(process.env, env) } : {}),
    });
    const parsed = JSON.parse(stdout) as { headRefOid?: unknown; state?: unknown; baseRefName?: unknown };
    if (typeof parsed.headRefOid !== "string" || !parsed.headRefOid || typeof parsed.state !== "string") {
      return { ok: false, reason: "gh pr view returned no head SHA" };
    }
    const baseRefName = typeof parsed.baseRefName === "string" && parsed.baseRefName ? parsed.baseRefName : null;
    return { ok: true, headRefOid: parsed.headRefOid, state: parsed.state, baseRefName };
  } catch (err) {
    return { ok: false, reason: ghErrorReason(err, "gh pr view failed", cwd) };
  }
}

/**
 * Production: squash-merge only — async + timed. Draft promotion is a separate
 * step (`promoteAndAwaitReadyCi`, 2026-12-03-gha-budget) that waits for the
 * ready-head CI run; merging straight after `gh pr ready` would merge on the
 * skipped draft snapshot.
 *
 * NOT-747: the merge always carries the approved SHA as GitHub's atomic
 * expected-head guard (`--match-head-commit`); a prior head read alone would
 * leave a race. A missing SHA fails closed without calling `gh`. A refused merge
 * re-reads the head so a confirmed move is reported as `headMoved` (routed to
 * re-review) instead of a generic failure; an unreadable head stays a plain
 * failure — never a merge.
 */
export const realMergePr: MergePr = async ({ cwd, number, expectedHeadSha, repo }) => {
  if (!expectedHeadSha) {
    return { ok: false, reason: "no approved head SHA to pin the merge to" };
  }
  // NOT-1933: the merge child carries only this repository's credential.
  // A configured-but-unusable credential fails the merge closed with the
  // owner named (the caller parks once) — never an ambient fallback merge.
  let credentialEnv: Record<string, string> | undefined;
  let credentialToken: string | undefined;
  let credentialOwner: string | undefined;
  let credentialPattern: string | undefined;
  let credentialSlug: string | undefined;
  try {
    const resolved = githubCredentialChildEnv(repo ?? null);
    credentialEnv = resolved.env;
    credentialToken = resolved.tokenResolution?.token;
    credentialOwner = resolved.tokenResolution?.owner;
    credentialPattern = resolved.tokenResolution?.pattern;
    credentialSlug = resolved.tokenResolution
      ? `${resolved.tokenResolution.owner}/${resolved.tokenResolution.repo}`
      : undefined;
  } catch (err) {
    if (err instanceof GithubCredentialError) return { ok: false, reason: err.message };
    throw err;
  }
  const childEnv = credentialEnv ? { env: mergeGithubCredentialChildEnv(process.env, credentialEnv) } : {};
  try {
    await run("gh", ["pr", "merge", String(number), "--squash", "--match-head-commit", expectedHeadSha], {
      cwd,
      encoding: "utf8",
      timeout: GH_MERGE_TIMEOUT_MS,
      ...childEnv,
    });
    return { ok: true };
  } catch (err) {
    if (err instanceof GithubCredentialError) return { ok: false, reason: err.message };
    const rawReason = ghErrorReason(err, "gh pr merge failed", cwd);
    const reason = credentialToken ? redactGithubSecrets(rawReason, [credentialToken]) : rawReason;
    if (credentialToken && credentialOwner && isGithubCredentialRefusal(rawReason)) {
      return {
        ok: false,
        reason:
          `GitHub credential for owner ${credentialOwner} (${credentialSlug}, pattern ${credentialPattern}) was refused by GitHub: ${reason}. ` +
          `Replace the fine-grained PAT for ${credentialOwner} and resume. No other login was tried.`,
      };
    }
    // Crash between a successful merge and the done-transition: retry must not escalate.
    if (ALREADY_MERGED.test(reason)) return { ok: true, alreadyMerged: true };
    // The guard refused (or anything else failed): confirm whether the head moved.
    // A timeout is not re-read — the merge may still land, and recovery's
    // already-merged path reconciles it.
    if (!isGhTimeoutError(err)) {
      const after = await readPrHead(cwd, number, repo);
      if (after.ok && after.state !== "MERGED" && after.headRefOid !== expectedHeadSha) {
        return { ok: false, reason, headMoved: { currentHeadSha: after.headRefOid } };
      }
    }
    return { ok: false, reason };
  }
};

/** NOT-747: who approved the head a merge park may merge. */
/** NOT-961: `operator` — the head the issue's one operator round validated locally and CI confirmed. */
/** NOT-1739: `land` — the head an operator landing request vouched for via POST /api/landings. */
export type MergeApprovalSource = "reviewer" | "final_review" | "operator" | "land";

/**
 * NOT-961: the issue's operator round when it is waiting on this instance's merge
 * (auto-merge park or final review). While it is, a moved head holds for a human
 * instead of opening another review. NOT-1323: a stale base no longer holds at
 * finalize — see {@link handleStaleBase} for the automatic sync it now runs.
 */
export function mergeableOperatorRound(issueId: string, workflowInstanceId: string): OperatorRound | null {
  const round = getOperatorRoundForIssue(issueId);
  if (!round || round.workflowInstanceId !== workflowInstanceId) return null;
  return round.outcome === "awaiting_merge" || round.outcome === "final_review" ? round : null;
}

function operatorHeadMovedHold(
  issue: Issue,
  workflowInstanceId: string,
  approvedHeadSha: string,
  currentHeadSha: string
): AutoMergeFinalizeResult {
  return escalateMergeFailure(
    issue,
    workflowInstanceId,
    `Operator round held: the PR head moved from the validated ${approvedHeadSha.slice(0, 8)} to ` +
      `${currentHeadSha.slice(0, 8)}. A stale green cannot merge and no further review or repair runs automatically.`
  );
}

/**
 * NOT-747: durably record the exact head a merge park is authorized to merge.
 * Callers append it inside the same transaction as the park, so a crash can never
 * leave a park without its approval (or an approval for a different park).
 */
export function recordMergeApproval(input: {
  issueId: string;
  workflowInstanceId: string;
  headSha: string;
  source: MergeApprovalSource;
  stage: string;
  round: number | null;
  actorType?: "reviewer" | "human" | "system";
  actorRef?: string | null;
}): void {
  appendWorkflowEvent({
    issueId: input.issueId,
    workflowInstanceId: input.workflowInstanceId,
    workerSessionId: null,
    type: "auto_merge.approved",
    actorType: input.actorType ?? "system",
    actorRef: input.actorRef ?? null,
    stage: input.stage,
    round: input.round,
    payload: { headSha: input.headSha, source: input.source },
  });
}

/**
 * NOT-747: the latest recorded approval in this workflow instance — the only head
 * finalize may merge. Null when none is recorded (or it is unreadable): the merge
 * then fails closed. A later head never inherits it: retry_merge, operator
 * verification, and conflict sync re-use this exact SHA, and a moved head is
 * routed to a fresh review whose approval records a new one.
 */
export function readMergeApproval(issueId: string, workflowInstanceId: string): { headSha: string } | null {
  const events = listWorkflowEventsForIssue(issueId);
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.workflowInstanceId !== workflowInstanceId || e.type !== "auto_merge.approved") continue;
    try {
      const payload = JSON.parse(e.payloadJson ?? "{}") as { headSha?: unknown };
      return typeof payload.headSha === "string" && payload.headSha ? { headSha: payload.headSha } : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** NOT-1739: the latest recorded approval's source for this instance (defaults to reviewer). */
export function readMergeApprovalSource(issueId: string, workflowInstanceId: string): MergeApprovalSource {
  const events = listWorkflowEventsForIssue(issueId);
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.workflowInstanceId !== workflowInstanceId || e.type !== "auto_merge.approved") continue;
    try {
      const payload = JSON.parse(e.payloadJson ?? "{}") as { source?: unknown };
      if (payload.source === "final_review" || payload.source === "operator" || payload.source === "land") {
        return payload.source;
      }
      return "reviewer";
    } catch {
      return "reviewer";
    }
  }
  return "reviewer";
}

/**
 * NOT-1739: the in-turn re-sync bound for one landing-lane turn. Counts the
 * automatic base syncs a single lane turn may push (the initial clean sync
 * plus every re-sync after the base advances again during a check wait):
 * `AUTO_MERGE_LANE_RESYNC_LIMIT`, a positive integer, default 3; unset or
 * invalid values fall back to 3.
 */
export function laneResyncLimit(): number {
  return positiveIntEnv("AUTO_MERGE_LANE_RESYNC_LIMIT", 3);
}

/** NOT-1739: true when this instance's latest approval is a landing request's vouched head. */
export function isLandingApproval(issueId: string, workflowInstanceId: string): boolean {
  return readMergeApprovalSource(issueId, workflowInstanceId) === "land";
}

/**
 * NOT-1739 (repair round 2): the resolved fork head repository URL recorded
 * on the latest `landing.requested` event for this instance, or null for a
 * same-repository PR. A fork PR's head branch lives in that repository;
 * passing this URL to the sync makes it fetch/push the head branch there
 * instead of `origin`, where a same-named branch may be unrelated.
 */
export function landingHeadRemoteUrl(issueId: string, workflowInstanceId: string): string | null {
  const events = listWorkflowEventsForIssue(issueId);
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.workflowInstanceId !== workflowInstanceId || e.type !== "landing.requested") continue;
    try {
      const payload = JSON.parse(e.payloadJson ?? "{}") as { headRemoteUrl?: unknown };
      return typeof payload.headRemoteUrl === "string" && payload.headRemoteUrl ? payload.headRemoteUrl : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * NOT-1739: heads whose approval carries over Dealer's own clean base sync
 * without a re-review — an operator round's validated head, or a landing
 * request's vouched head. Reviewer approvals keep routing a synced head to
 * re-review exactly as before.
 */
export function mergeLaneCarryOver(issue: Issue, workflowInstanceId: string): boolean {
  if (mergeableOperatorRound(issue.id, workflowInstanceId)) return true;
  const source = readMergeApprovalSource(issue.id, workflowInstanceId);
  return source === "operator" || source === "land";
}

/**
 * Operator chose merge on this workflow instance and Dealer's own clean
 * base sync carried that choice onto `headSha` — true only inside the
 * *current* head-moved episode: the latest `auto_merge.head_moved` event
 * (in durable rowid order) moved a `final_review`-sourced approved head to
 * `headSha` through an exact Dealer sync audit (`base_update_pushed` /
 * `rereview_queued` merge-entry pairs, or a push-only `synced` audit
 * stamped `postApproval`), and nothing since has moved the head by other
 * means. The `final_review` approval is the durable record of the human's
 * merge choice; preserving its source on each carried approval
 * (commands.ts) lets the *next* sync start a fresh episode from the
 * synced head.
 *
 * The episode ends — and a historical sync edge stops authorizing — at any
 * intervening developer/external move: a developer `branch.pushed` (or an
 * equivalent push checkpoint), a repair round queued by a sync, or a
 * non-approving `review.submitted` verdict on the episode. In particular a
 * previously synced SHA an external push later restores is not the current
 * episode's head once the repair head intervened, so its approving
 * re-review opens a human `final_review` instead of merging on the stale
 * choice. A head Dealer did not sync — a developer repair push, an external
 * push, another instance's events — never starts an episode.
 */
export function hasHumanMergeChoiceOnDealerSyncHead(
  issueId: string,
  workflowInstanceId: string,
  headSha: string
): boolean {
  if (!headSha) return false;
  // Walk in durable insertion (rowid) order, not the `ts` order the issue
  // listing returns: same-millisecond events have no defined `ts` order,
  // and episode boundaries are order-sensitive.
  const events = listWorkflowEventsForIssue(issueId)
    .filter((e) => e.workflowInstanceId === workflowInstanceId)
    .map((e, i) => ({ e, order: eventCursor(e.id) ?? i }))
    .sort((a, b) => a.order - b.order)
    .map(({ e }) => e);
  const humanApprovedHeads = new Set<string>();
  const syncEdges = new Map<string, Set<string>>();
  // The head the current head-moved episode authorizes, or null outside one.
  let episodeHead: string | null = null;
  for (const e of events) {
    try {
      const payload = JSON.parse(e.payloadJson ?? "{}") as {
        headSha?: unknown;
        source?: unknown;
        outcome?: unknown;
        approvedHeadSha?: unknown;
        currentHeadSha?: unknown;
        mergeChangedHead?: unknown;
        postApproval?: unknown;
        verdict?: unknown;
        kind?: unknown;
      };
      switch (e.type) {
        case "auto_merge.approved": {
          // Any new approval supersedes the previous episode: a carried
          // `final_review` approval re-arms the choice for the *next* sync,
          // a plain reviewer approval parks for a fresh human choice.
          episodeHead = null;
          if (payload.source === "final_review" && typeof payload.headSha === "string" && payload.headSha) {
            humanApprovedHeads.add(payload.headSha);
          }
          break;
        }
        case "auto_merge.conflict_sync": {
          const dealerSync =
            payload.outcome === "rereview_queued" ||
            (payload.outcome === "base_update_pushed" && payload.mergeChangedHead !== false) ||
            (payload.outcome === "synced" && payload.postApproval === true && payload.mergeChangedHead !== false);
          if (
            dealerSync &&
            typeof payload.approvedHeadSha === "string" &&
            payload.approvedHeadSha &&
            typeof payload.headSha === "string" &&
            payload.headSha &&
            payload.approvedHeadSha !== payload.headSha
          ) {
            const targets = syncEdges.get(payload.approvedHeadSha) ?? new Set<string>();
            targets.add(payload.headSha);
            syncEdges.set(payload.approvedHeadSha, targets);
          } else if (payload.outcome === "repair_queued") {
            // A conflict repair queues a developer round — the head is about
            // to move by the developer, not by Dealer's sync.
            episodeHead = null;
          } else if (
            payload.outcome === "head_moved" &&
            typeof payload.headSha === "string" &&
            payload.headSha &&
            episodeHead !== null &&
            payload.headSha !== episodeHead
          ) {
            episodeHead = null;
          }
          break;
        }
        case "auto_merge.head_moved": {
          // The episode boundary: only a move off a human-approved head via
          // an exact Dealer sync edge recorded before this event carries.
          const { approvedHeadSha, currentHeadSha } = payload;
          episodeHead =
            typeof approvedHeadSha === "string" &&
            typeof currentHeadSha === "string" &&
            humanApprovedHeads.has(approvedHeadSha) &&
            (syncEdges.get(approvedHeadSha)?.has(currentHeadSha) ?? false)
              ? currentHeadSha
              : null;
          break;
        }
        case "auto_merge.conflict_repair_queued":
        case "auto_merge.post_sync_ci_repair_queued":
          // A developer repair round is queued — its push ends the episode.
          episodeHead = null;
          break;
        case "branch.pushed":
          // A publish of developer commits (the only producer of this event
          // on an issue branch) is a developer move, never Dealer's sync.
          episodeHead = null;
          break;
        case "checkpoint.observed":
          if (payload.kind === "branch_pushed") episodeHead = null;
          break;
        case "review.submitted":
          // A completed non-approving verdict on the episode sends the head
          // to a developer repair round; a later approval of a restored
          // episode SHA must not inherit the choice. The verdict being
          // routed now is submitted only after this check runs, so an
          // approving re-review never invalidates its own episode.
          if (typeof payload.verdict === "string" && payload.verdict !== "approved") {
            episodeHead = null;
          }
          break;
        case "worker.completed":
        case "worker.failed":
          // A reviewer reporting `stale` proves the head moved off the
          // episode head by means Dealer did not sync — even when an
          // external push later restores the episode SHA, the retry at
          // that SHA is a new, unapproved move.
          if (payload.outcome === "stale") episodeHead = null;
          break;
        default:
          break;
      }
    } catch {
      // an unreadable audit payload proves nothing — keep scanning
    }
  }
  return episodeHead !== null && episodeHead === headSha;
}

/** NOT-1739: a landing whose head moved (not by Dealer's own sync) holds for a human — no review runs for a landing. */
function landingHeadMovedHold(
  issue: Issue,
  workflowInstanceId: string,
  approvedHeadSha: string,
  currentHeadSha: string
): AutoMergeFinalizeResult {
  return escalateMergeFailure(
    issue,
    workflowInstanceId,
    `Landing held: the PR head moved from the vouched ${approvedHeadSha.slice(0, 8)} to ` +
      `${currentHeadSha.slice(0, 8)}. A stale green cannot merge and no review runs automatically for a landing.`
  );
}

/** The head-moved hold for a lane carry-over park (operator round or landing). */
function laneHeadMovedHold(
  issue: Issue,
  workflowInstanceId: string,
  approvedHeadSha: string,
  currentHeadSha: string
): AutoMergeFinalizeResult {
  return mergeableOperatorRound(issue.id, workflowInstanceId)
    ? operatorHeadMovedHold(issue, workflowInstanceId, approvedHeadSha, currentHeadSha)
    : landingHeadMovedHold(issue, workflowInstanceId, approvedHeadSha, currentHeadSha);
}

/** True/false for ancestor/not-ancestor; null when git cannot answer. */
async function isAncestorSha(cwd: string, ancestor: string, descendant: string): Promise<boolean | null> {
  try {
    await run("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
      cwd,
      encoding: "utf8",
      timeout: GH_MERGE_TIMEOUT_MS,
    });
    return true;
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return code === 1 ? false : null;
  }
}

/**
 * NOT-1739 (repair round 2): every base commit that landed between the
 * previously observed base tip and `freshSha` — the range may hold several
 * commits when the base moved more than once during one check wait
 * (A → B → C), and the bound hold must list each by SHA, not only the
 * fetched tip. Bounded by the merge-base so a rewritten base lists what
 * landed on top of the shared ancestor. Any unreadable range falls back to
 * the fetched tip alone (never an empty list).
 */
async function listBaseCommitsBetween(
  cwd: string,
  previousSha: string | null,
  freshSha: string
): Promise<string[]> {
  if (!previousSha || previousSha === freshSha) return [freshSha];
  const git = async (...args: string[]): Promise<string> => {
    const { stdout } = await run("git", args, { cwd, encoding: "utf8", timeout: GH_MERGE_TIMEOUT_MS });
    return stdout;
  };
  try {
    const anchor = (await git("merge-base", previousSha, freshSha)).trim() || previousSha;
    const { stdout } = await run("git", ["rev-list", "--reverse", `${anchor}..${freshSha}`], {
      cwd,
      encoding: "utf8",
      timeout: GH_MERGE_TIMEOUT_MS,
    });
    const listed = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^[0-9a-f]{4,64}$/i.test(line));
    if (listed.includes(freshSha) && listed.length > 0) return listed;
  } catch {
    // Fall through to the tip alone — the hold still names the latest tip.
  }
  return [freshSha];
}

let mergePrImpl: MergePr = realMergePr;

/** Test hook — inject a fake so unit tests never shell out to `gh`. */
export function setMergePrForTests(fn: MergePr | null): void {
  mergePrImpl = fn ?? realMergePr;
}

/** NOT-1739: a PR as the landing lane reads it (`gh pr view`). The seam lives
 * here (a pre-existing module) so route/integration tests can inject a fake
 * PR read through the same test-hook surface as the merge fake above. */
export interface LandingPrView {
  state: string;
  headSha: string;
  headRefName: string;
  baseRefName: string;
  url: string;
  /** The PR's head repository, resolved before acceptance. A fork PR's head
   * branch lives in the fork — the landing records this URL durably and the
   * sync fetches/pushes the head branch through it, never through the base
   * repository's origin (where a same-named branch may be unrelated).
   * Absent on test fakes = same-repo. */
  isCrossRepository?: boolean;
  headRepositoryUrl?: string;
  headRepositoryNameWithOwner?: string;
  maintainerCanModify?: boolean;
}

export type LandingPrLookup = (opts: { cwd: string; prNumber: number }) => Promise<LandingPrView | null>;

let landingPrLookupOverride: LandingPrLookup | null = null;

/** Test hook — inject a fake PR read so route/integration tests never shell out to `gh`. */
export function setLandingPrLookupForTests(fn: LandingPrLookup | null): void {
  landingPrLookupOverride = fn;
}

/** The injected landing PR lookup, or null when production `gh` reads apply. */
export function getLandingPrLookupForTests(): LandingPrLookup | null {
  return landingPrLookupOverride;
}

type ReadyCiGateFn = (opts: ReadyCiGateOpts) => Promise<ReadyCiOutcome>;
let readyCiGateOverride: ReadyCiGateFn | null = null;

/**
 * Test hook for the promotion + ready-head CI wait. Unset, production runs the
 * real gate; a test that fakes only the merge (`setMergePrForTests`) skips the
 * gate so it never shells out to `gh`.
 */
export function setReadyCiGateForTests(fn: ReadyCiGateFn | null): void {
  readyCiGateOverride = fn;
}

let visualFetcherOverride: VisualEvidenceFetcher | null = null;

/**
 * NOT-967 test hook for the merge-time visual-evidence refresh. Unset,
 * production resolves through the `GithubAdapter`-backed fetcher; tests inject
 * a fake that writes fixture files instead of shelling out to `gh`.
 */
export function setVisualEvidenceFetcherForTests(fn: VisualEvidenceFetcher | null): void {
  visualFetcherOverride = fn;
}

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw == null || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** NOT-1044: positive-integer env knob; unset or invalid falls back to `fallback`. */
function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw == null || raw === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * NOT-1025: ready-head CI default ceiling. Healthy ready-head runs on this
 * repo routinely take 11–13 minutes (NOT-1015 passed at 12m 27s after a
 * 10-minute hold), so the old shared 10-minute fallback held healthy PRs
 * for a human. The ready-head wait now defaults to 45 minutes; the
 * developer checks poll keeps its own 10-minute default, and the
 * merge-sync post-sync checks wait uses a per-repo bound defaulting to
 * the same 45 minutes (NOT-1467, in merge-conflict-sync.ts).
 */
export const READY_CI_DEFAULT_TIMEOUT_MS = 45 * 60_000;

/**
 * Ready-head CI wait bounds. `READY_CI_TIMEOUT_MS` is the dedicated knob;
 * an explicit legacy `CHECKS_POLL_TIMEOUT_MS` still wins over the default
 * so existing operator overrides keep working.
 *
 * NOT-1044: `READY_CI_STALL_TIMEOUT_MS` bounds past-window inactivity for a
 * tracked pending required run (positive integer ms, default 5_400_000;
 * unset or invalid falls back to the default). It never extends missing-run
 * or unavailable-evidence holds — those keep `timeoutMs` above.
 */
export const readyCiConfig = {
  get timeoutMs(): number {
    return numEnv("READY_CI_TIMEOUT_MS", numEnv("CHECKS_POLL_TIMEOUT_MS", READY_CI_DEFAULT_TIMEOUT_MS));
  },
  get stallTimeoutMs(): number {
    return positiveIntEnv("READY_CI_STALL_TIMEOUT_MS", READY_CI_DEFAULT_STALL_TIMEOUT_MS);
  },
  get intervalMs(): number {
    return numEnv("CHECKS_POLL_INTERVAL_MS", 15_000);
  },
};

/** Evidence key on a merge-failure escalation raised by the ready-head CI gate. */
export const READY_CI_EVIDENCE_KEY = "readyCi";

/**
 * NOT-967: workflow event marking that an approved UI head's refreshed visual
 * evidence was sent for one same-head re-review. The finalize queues at most
 * one such review per head per instance — a second missing after it blocks for
 * the operator instead of queuing another.
 */
export const VISUAL_REFRESH_REVIEW_EVENT = "auto_merge.visual_refresh_review" as const;

/** True when this instance already queued the one same-head review for `headSha`. */
function hasVisualRefreshReview(issueId: string, workflowInstanceId: string, headSha: string): boolean {
  for (const e of listWorkflowEventsForIssue(issueId)) {
    if (e.workflowInstanceId !== workflowInstanceId || e.type !== VISUAL_REFRESH_REVIEW_EVENT) continue;
    try {
      const payload = JSON.parse(e.payloadJson ?? "{}") as { headSha?: unknown };
      if (payload.headSha === headSha) return true;
    } catch {
      // an unreadable payload proves nothing — keep scanning
    }
  }
  return false;
}

/**
 * NOT-967: a same-head visual-refresh review still waiting for its reviewer
 * (a pending or leased work item queued by `routeVisualRefreshToReview`).
 * While one exists the finalize must neither merge nor queue another — it
 * parks as a no-op until the reviewer approves and re-parks at final_review.
 */
function hasPendingVisualRefreshReview(issueId: string, workflowInstanceId: string): boolean {
  const prefix = `${workflowInstanceId}:reviewer:visual-refresh:`;
  return listWorkItemsForIssue(issueId).some(
    (w) =>
      (w.status === "pending" || w.status === "leased") &&
      (w.idempotencyKey ?? "").startsWith(prefix)
  );
}

/**
 * NOT-967: the head whose visual evidence the finalize must refresh before
 * deciding on the hold, or null when the normal gate-first path applies.
 *
 * Refresh applies exactly when the parked head is UI-affecting with an
 * uncovered visual hold (missing/failed, no recorded operator result), no
 * genuine `[operator]` criterion blocks it (those stay independent and gate
 * first, as today), and this head has not already had its one refresh review.
 * Anything else (non-UI, absent workflow, reviewer-judged available, no
 * record, moved head) keeps today's behavior.
 */
function visualRefreshHead(issue: Issue, workflowInstanceId: string): string | null {
  const head = issue.headSha;
  if (!head) return null;
  if (hasVisualRefreshReview(issue.id, workflowInstanceId, head)) return null;
  const criteria = getOperatorCriteriaForIssue(issue);
  if (missingOperatorCriteriaForHead(issue.id, head, criteria).length > 0) return null;
  if (hasOperatorVerificationForHead(issue.id, head)) return null;
  if (!readVisualEvidenceHold(issue.id, head)) return null;
  return head;
}

/**
 * NOT-967: re-resolve CI visual evidence for the approved head after the ready
 * gate went green, persisting one fresh `visual_evidence` record. Runs with a
 * null worker session so the record reads as system-refreshed — a later
 * reviewer-recorded `available` for the same head proves a reviewer judged it.
 *
 * Changed files come from the merge base when readable; when the base is
 * unknown or the diff fails, the prior hold already proved this head is
 * UI-affecting, so a minimal UI path list carries that classification through
 * instead of failing the refresh on git history.
 */
async function refreshVisualEvidenceForMerge(opts: {
  issueId: string;
  cwd: string;
  headSha: string;
  baseSha: string | null;
}): Promise<ResolvedReviewerVisualEvidence> {
  let changedFiles: readonly string[] | null = null;
  if (opts.baseSha) {
    try {
      changedFiles = await listChangedFiles({
        worktreePath: opts.cwd,
        baseSha: opts.baseSha,
        headSha: opts.headSha,
      });
    } catch {
      changedFiles = null;
    }
  }
  if (changedFiles === null) {
    changedFiles = ["apps/web/__visual_refresh__"];
  }
  // NOT-1087 repair round 3: refresh with the same requirement the reviewer
  // used (changed paths + screenshots mention in the frozen criteria), so a
  // 1440px+390px refresh cannot overwrite a pair hold with legacy
  // `available` and bypass the operator gate.
  const refreshIssue = getIssue(opts.issueId);
  return resolveReviewerVisualEvidence({
    issueId: opts.issueId,
    workerSessionId: null,
    worktreePath: opts.cwd,
    baseSha: opts.baseSha ?? opts.headSha,
    headSha: opts.headSha,
    changedFiles,
    github: realGithubAdapter,
    fetcher: visualFetcherOverride ?? undefined,
    acceptanceCriteria: refreshIssue ? snapshotAcceptanceCriteria(refreshIssue) : "",
  });
}

/**
 * NOT-967: true when the `available` evidence for `headSha` has not been
 * judged by any reviewer yet — the latest record is the system-refreshed one
 * (null worker session), not a reviewer-recorded one. The caller already
 * passed the gate (no hold), so true here means exactly one same-head review
 * must judge the screenshots before the merge.
 */
function needsSameHeadVisualReview(issueId: string, headSha: string): boolean {
  const latest = latestIssueArtifact(issueId, VISUAL_EVIDENCE_ARTIFACT_KIND);
  if (!latest?.contentJson) return false;
  let stored: { headSha?: unknown; state?: unknown; uiAffecting?: unknown };
  try {
    stored = JSON.parse(latest.contentJson) as typeof stored;
  } catch {
    return false;
  }
  if (stored.headSha !== headSha || stored.uiAffecting !== true || stored.state !== "available") {
    return false;
  }
  return latest.workerSessionId === null;
}

/**
 * NOT-967 crash recovery: the head whose refreshed visual evidence was
 * persisted but never sent for its required same-head review — the process
 * died after `resolveReviewerVisualEvidence` recorded the system `available`
 * and before `routeVisualRefreshToReview` queued the reviewer. The refresh
 * branch (`visualRefreshHead`) cannot see it — `available` reads as no hold
 * — so without this the gate and the merge would proceed on screenshots no
 * reviewer judged. Null when the normal path applies (already routed,
 * operator-judged, genuine criteria gate first, reviewer-judged available,
 * or no system record).
 */
function unreviewedVisualRefreshHead(issue: Issue, workflowInstanceId: string): string | null {
  const head = issue.headSha;
  if (!head) return null;
  if (hasVisualRefreshReview(issue.id, workflowInstanceId, head)) return null;
  const criteria = getOperatorCriteriaForIssue(issue);
  if (missingOperatorCriteriaForHead(issue.id, head, criteria).length > 0) return null;
  if (hasOperatorVerificationForHead(issue.id, head)) return null;
  if (!needsSameHeadVisualReview(issue.id, head)) return null;
  return head;
}

/**
 * NOT-1050: how a ready-gate outcome was handled — a terminal finalize
 * result, or proceed toward the pinned merge (`mergedBySync` when the
 * stale-base sync's own retry already merged the unchanged approved head,
 * so the caller must not call the merge adapter a second time).
 */
type ReadyGateHandling =
  | { action: "result"; result: AutoMergeFinalizeResult }
  | { action: "proceed"; mergedBySync?: boolean };

/**
 * NOT-1800: durable proof this head is Dealer's own clean base sync of the
 * approved head — the single predicate every lane carry-over site consults.
 * A merge-entry sync writes `base_update_pushed` (exact approved → synced
 * pair, `mergeChangedHead` not `false`) the moment its push succeeds, then
 * `rereview_queued` for the same pair once the pinned post-push checks poll
 * passed and the tip was re-confirmed. `checksGreen` is true only for the
 * latter; a `base_update_pushed`-only proof (a restart inside the up-to-45-
 * minute checks wait) still names Dealer's push, so the carry-over resumes
 * the checks wait before anything merges ({@link resumeOperatorCleanSync}).
 * A head with no audit for this exact pair — origin already elsewhere, a
 * move during the sync, or any push Dealer did not make — returns null and
 * keeps the NOT-961 head-moved hold.
 */
type DealerCleanSyncProof = { checksGreen: true } | { checksGreen: false; baseSha: string | null };

function dealerOwnCleanSync(
  issueId: string,
  workflowInstanceId: string,
  approvedHeadSha: string,
  headSha: string
): DealerCleanSyncProof | null {
  let pushed: DealerCleanSyncProof | null = null;
  for (const e of listWorkflowEventsForIssue(issueId)) {
    if (e.workflowInstanceId !== workflowInstanceId || e.type !== "auto_merge.conflict_sync") continue;
    try {
      const payload = JSON.parse(e.payloadJson ?? "{}") as {
        outcome?: unknown;
        approvedHeadSha?: unknown;
        headSha?: unknown;
        baseSha?: unknown;
        mergeChangedHead?: unknown;
      };
      if (payload.approvedHeadSha !== approvedHeadSha || payload.headSha !== headSha) continue;
      if (payload.outcome === "rereview_queued") return { checksGreen: true };
      if (payload.outcome === "base_update_pushed" && payload.mergeChangedHead !== false) {
        // The proof is the exact A→B pair; a missing base SHA is resolved
        // from the synced merge commit when the resumed wait needs it.
        pushed = {
          checksGreen: false,
          baseSha: typeof payload.baseSha === "string" && payload.baseSha ? payload.baseSha : null,
        };
      }
    } catch {
      // an unreadable audit payload proves nothing — keep scanning
    }
  }
  return pushed;
}

/**
 * NOT-1323 (repair round 2): carry the operator approval onto a head the
 * post-approval sync itself pushed cleanly, then run the pinned merge.
 * Shared by {@link handleStaleBase} (the sync just returned) and crash
 * recovery: `runMergeConflictSync` durably pushes the synced head and
 * writes the exact `rereview_queued` audit before returning, but the
 * approval for the synced head is recorded only after that return — a
 * process stop in that gap leaves recovery reading the pre-sync approval,
 * whose ready gate then reports `head_moved` to the synced head. The
 * exact audit pair ({@link dealerOwnCleanSync}) proves the moved head is
 * Dealer's own clean base merge (its post-push checks already green), so
 * recovery records the operator approval for the synced head — before the
 * merge attempt, mirroring every other park, so a second crash there
 * re-reads the synced approval and merges exactly that head — and merges
 * it pinned via the checked retry instead of holding for a human. Any
 * head without that exact proof keeps the NOT-961 operator hold at the
 * call sites.
 */
async function resumeOperatorCleanSync(
  issue: Issue,
  workflowInstanceId: string,
  approvedHeadSha: string,
  syncedHeadSha: string,
  proof: DealerCleanSyncProof,
  staleText?: string,
  laneTurn?: { syncsDone: number; landedBaseShas: string[] }
): Promise<ReadyGateHandling> {
  const short = (sha: string) => sha.slice(0, 12);
  const isLandEarly = isLandingApproval(issue.id, workflowInstanceId);
  const heldPrefix = isLandEarly
    ? "Landing held: "
    : staleText
      ? `Operator round held: the ${staleText}; `
      : "Operator round held: ";
  // Recovery calls carry no stale-text clause, so stamp the stale-base
  // evidence explicitly: the synced head exists because the base moved, and
  // the hold must narrow to retry_merge/close (budget already spent by the
  // sync) instead of resurrecting a code-only repair round.
  const staleEvidence = { [MERGE_FAILURE_EVIDENCE_KEY]: true, [STALE_BASE_EVIDENCE_KEY]: true };
  const cwd = resolveAutoMergeCwd(issue.repo);
  if (!cwd.ok) {
    return {
      action: "result",
      result: escalateMergeFailure(
        issue,
        workflowInstanceId,
        `${heldPrefix}Dealer synced ${issue.baseBranch} to ${short(syncedHeadSha)} but cannot merge the synced head: ${cwd.reason}. The PR stays unmerged.`,
        staleEvidence
      ),
    };
  }
  const isLand = isLandingApproval(issue.id, workflowInstanceId);
  // NOT-1800: the proof is only the push (`base_update_pushed`) — the sync's
  // post-push checks wait never finished (a restart inside it). Nothing
  // merges and no approval moves until required checks pass on the synced
  // head, pinned to that SHA with the same poll and bound as the in-sync
  // wait. Failed checks take the sync's post-sync CI handling (repair round
  // for an operator round, hold for a landing); an unproven wait (timeout,
  // unreadable) keeps today's head-moved hold. The resumed wait is not a new
  // sync and spends no base-sync budget.
  if (!proof.checksGreen) {
    if (!issue.branch || issue.prNumber == null) {
      return {
        action: "result",
        result: laneHeadMovedHold(issue, workflowInstanceId, approvedHeadSha, syncedHeadSha),
      };
    }
    // An audit without a base SHA still proves the push; the base Dealer
    // merged is the synced merge commit's second parent. Unreadable: hold.
    const baseSha =
      proof.baseSha ??
      (await run("git", ["rev-parse", "--verify", "--quiet", `${syncedHeadSha}^2`], {
        cwd: cwd.cwd,
        encoding: "utf8",
        timeout: GH_MERGE_TIMEOUT_MS,
      }).then(
        (r) => r.stdout.trim() || null,
        () => null
      ));
    if (!baseSha) {
      return {
        action: "result",
        result: laneHeadMovedHold(issue, workflowInstanceId, approvedHeadSha, syncedHeadSha),
      };
    }
    const verdict = await awaitDealerSyncedHeadChecks({
      cwd: cwd.cwd,
      issueId: issue.id,
      instanceId: workflowInstanceId,
      repo: issue.repo,
      branch: issue.branch,
      baseBranch: issue.baseBranch,
      prNumber: issue.prNumber,
      approvedHeadSha,
      syncedHeadSha,
      baseSha,
      holdOnConflict: isLand,
      headRemoteUrl: landingHeadRemoteUrl(issue.id, workflowInstanceId) ?? undefined,
      mergeReason:
        `Dealer's ${issue.baseBranch} sync pushed ${short(syncedHeadSha)} onto approved head ` +
        `${short(approvedHeadSha)} and its post-push checks wait was interrupted`,
    });
    if (verdict.kind === "unproven") {
      return {
        action: "result",
        result: laneHeadMovedHold(issue, workflowInstanceId, approvedHeadSha, syncedHeadSha),
      };
    }
    if (verdict.kind === "checks_failed") {
      const failed = verdict.outcome;
      if (failed.outcome === "repair_queued") {
        return {
          action: "result",
          result: {
            applied: true,
            issueStatus: "repairing",
            nextWorkItemId: failed.workItemId,
            humanActionId: null,
            instanceCompleted: false,
            triggerReflect: false,
          },
        };
      }
      if (failed.outcome === "escalate") {
        return {
          action: "result",
          result: escalateMergeFailure(issue, workflowInstanceId, failed.reason, failed.evidence),
        };
      }
      return {
        action: "result",
        result: laneHeadMovedHold(issue, workflowInstanceId, approvedHeadSha, syncedHeadSha),
      };
    }
  }
  const approvalSource: MergeApprovalSource = isLand ? "land" : "operator";
  const recordSyncedApproval = (headSha: string) => {
    getDb().transaction(() => {
      const current = getIssue(issue.id);
      if (current?.status === "final_review" && current.headSha !== headSha) {
        transitionIssue(issue.id, "final_review", { headSha });
      }
      recordMergeApproval({
        issueId: issue.id,
        workflowInstanceId,
        headSha,
        source: approvalSource,
        stage: "final_review",
        round: issue.currentRound,
      });
    })();
  };
  // NOT-1323 repair: re-pin the issue record to the synced head in the same
  // transaction as its approval, so the durable head, the approval, and the
  // pinned merge agree — a crash in the gap recovers through the audit proof
  // above instead of leaving `issues.head_sha` at the pre-sync head.
  recordSyncedApproval(syncedHeadSha);

  // NOT-1739 (keep the turn): when the base advances again after this clean
  // sync — during the post-sync check wait — sync again and wait for checks
  // in the same turn instead of parking a human after one clean sync. The
  // loop is bounded by AUTO_MERGE_LANE_RESYNC_LIMIT automatic base syncs in
  // the turn (the sync that produced `syncedHeadSha` counts as the first);
  // past the bound the issue holds on needs_human listing every base commit
  // that landed during the turn by SHA, and pushes nothing more. A
  // conflict-free re-sync carries the operator/landing approval onto the
  // newly synced head exactly like the first carry-over; no review is queued.
  const limit = laneResyncLimit();
  let syncsDone = laneTurn?.syncsDone ?? 1;
  const landedBaseShas: string[] = [...(laneTurn?.landedBaseShas ?? [])];
  // NOT-1739 (repair round 2): the last observed base tip, so a wait in
  // which the base moved A → B → C enumerates B and C — every commit that
  // landed during the turn — instead of recording only the fetched tip C.
  // Recovery calls pass no lane turn: the synced merge commit's second
  // parent is the base tip that sync consumed.
  let previousBaseSha: string | null =
    landedBaseShas[landedBaseShas.length - 1] ?? laneTurn?.landedBaseShas?.[0] ?? null;
  if (previousBaseSha === null) {
    try {
      const { stdout } = await run("git", ["rev-list", "--parents", "-n", "1", syncedHeadSha], {
        cwd: cwd.cwd,
        encoding: "utf8",
        timeout: GH_MERGE_TIMEOUT_MS,
      });
      const parents = stdout.trim().split(/\s+/).filter(Boolean);
      if (parents.length === 3) previousBaseSha = parents[2]!;
    } catch {
      previousBaseSha = syncedHeadSha;
    }
  }
  let currentHeadSha = syncedHeadSha;
  for (;;) {
    const merged = await checkedSyncRetry(issue, workflowInstanceId)({
      cwd: cwd.cwd,
      number: issue.prNumber!,
      expectedHeadSha: currentHeadSha,
      repo: issue.repo,
    });
    if (merged.ok) {
      return { action: "proceed", mergedBySync: true };
    }
    if (merged.headMoved) {
      return {
        action: "result",
        result: laneHeadMovedHold(issue, workflowInstanceId, approvedHeadSha, merged.headMoved.currentHeadSha),
      };
    }
    // Did the base advance past the synced head during the wait? Re-read the
    // latest tip and test ancestry locally — this is the same proof the
    // ready gate applies, and it holds whether the retry reached the gate
    // (production) or a faked merge adapter reported the failure (tests).
    const fresh = await fetchRemoteBaseForRepo(issue.repo, cwd.cwd, issue.baseBranch, GH_MERGE_TIMEOUT_MS);
    const ancestor = fresh?.ok ? await isAncestorSha(cwd.cwd, fresh.sha, currentHeadSha) : null;
    if (!fresh?.ok || ancestor !== false) {
      return {
        action: "result",
        result: escalateMergeFailure(
          issue,
          workflowInstanceId,
          isLand
            ? `Landing held: Dealer synced ${issue.baseBranch} to ${short(currentHeadSha)} but the pinned merge of the synced head failed: ${merged.reason}. The PR stays unmerged.`
            : `${heldPrefix}Dealer synced ${issue.baseBranch} to ${short(currentHeadSha)} but the pinned merge of the synced head failed: ${merged.reason}. The PR stays unmerged.`,
          staleEvidence
        ),
      };
    }
    // Record every base commit that landed since the last observed tip —
    // the base may have moved more than once during this one wait.
    for (const landedSha of await listBaseCommitsBetween(cwd.cwd, previousBaseSha, fresh.sha)) {
      if (!landedBaseShas.includes(landedSha)) landedBaseShas.push(landedSha);
    }
    previousBaseSha = fresh.sha;
    if (syncsDone >= limit) {
      return {
        action: "result",
        result: escalateMergeFailure(
          issue,
          workflowInstanceId,
          `${heldPrefix}Dealer stopped after ${syncsDone} automatic base sync(s) in this landing turn ` +
            `(AUTO_MERGE_LANE_RESYNC_LIMIT=${limit}): the ${issue.baseBranch} kept advancing during every check wait. ` +
            `Base commits that landed during the turn: ${landedBaseShas.join(", ")}. ` +
            `No further push was made and the PR stays unmerged (stale base).`,
          staleEvidence
        ),
      };
    }
    if (!issue.branch) {
      return {
        action: "result",
        result: escalateMergeFailure(
          issue,
          workflowInstanceId,
          `${heldPrefix}Dealer synced ${issue.baseBranch} to ${short(currentHeadSha)} and the base advanced again to ${fresh.sha}, but the issue has no branch to re-sync. The PR stays unmerged.`,
          staleEvidence
        ),
      };
    }
    const sync = await runMergeConflictSync({
      issueId: issue.id,
      instanceId: workflowInstanceId,
      repo: issue.repo,
      branch: issue.branch,
      headRemoteUrl: landingHeadRemoteUrl(issue.id, workflowInstanceId) ?? undefined,
      baseBranch: issue.baseBranch,
      prNumber: issue.prNumber!,
      mergeReason: `the latest ${issue.baseBranch} tip ${short(fresh.sha)} is not an ancestor of synced head ${short(currentHeadSha)} (stale base), so the synced head was checked against an older base`,
      mergePr: checkedSyncRetry(issue, workflowInstanceId),
      approvedHeadSha: currentHeadSha,
      holdOnConflict: isLand,
    });
    if (sync.outcome === "merged") {
      return { action: "proceed", mergedBySync: true };
    }
    if (sync.outcome === "head_moved" && sync.headSha && dealerOwnCleanSync(issue.id, workflowInstanceId, currentHeadSha, sync.headSha)?.checksGreen) {
      syncsDone += 1;
      recordSyncedApproval(sync.headSha);
      currentHeadSha = sync.headSha;
      continue;
    }
    if (sync.outcome === "repair_queued" && !isLand) {
      return {
        action: "result",
        result: {
          applied: true,
          issueStatus: "repairing",
          nextWorkItemId: sync.workItemId,
          humanActionId: null,
          instanceCompleted: false,
          triggerReflect: false,
        },
      };
    }
    if (sync.outcome === "escalate") {
      return { action: "result", result: escalateMergeFailure(issue, workflowInstanceId, sync.reason, sync.evidence) };
    }
    if (sync.outcome === "head_moved") {
      return {
        action: "result",
        result: laneHeadMovedHold(issue, workflowInstanceId, approvedHeadSha, sync.headSha ?? currentHeadSha),
      };
    }
    const syncDetail =
      sync.outcome === "skipped" ? sync.reason : `unexpected sync outcome ${sync.outcome} for the landing re-sync`;
    return {
      action: "result",
      result: escalateMergeFailure(
        issue,
        workflowInstanceId,
        `${heldPrefix}Dealer synced ${issue.baseBranch} to ${short(currentHeadSha)} and the base advanced again to ${fresh.sha}, but Dealer could not re-sync: ${syncDetail}. The PR stays unmerged.`,
        staleEvidence
      ),
    };
  }
}

/**
 * NOT-1050: the approved head does not contain the latest base tip. Sync it
 * once inside the shared post-approval budget (the same budget NOT-747's
 * mergeSyncRereviewSpent reads): the push invalidates this approval and CI,
 * and the synced head goes to exactly one pinned re-review. Past the one
 * update the sync runs clean-only (NOT-1534): a clean merge onto a new base
 * tip proceeds at any count, a conflicting one enters needs_human BEFORE any
 * push. Replaying this finalize re-reads the same durable count and lands on
 * the same single hold, never a second sync or review.
 * NOT-1323: an operator round no longer holds here either. The same automatic
 * sync runs under the same budget — the operator validation covered the PR's
 * own code, and a clean base merge changes no code beyond what already merged
 * to the base, so a conflict-free synced head (its post-push checks poll
 * already green inside the sync) carries the operator approval without a
 * re-review, while a conflicting sync queues the conflict-repair round. The
 * operator stale-base hold is now reached only when the sync cannot proceed
 * (budget spent, no branch, sync refused) or the repair round already ran.
 * A head_moved the sync did not itself push (someone else moved the branch)
 * keeps the NOT-961 operator hold.
 */
async function handleStaleBase(
  issue: Issue,
  workflowInstanceId: string,
  approvalHeadSha: string,
  baseSha: string
): Promise<ReadyGateHandling> {
  const short = (sha: string) => sha.slice(0, 12);
  const staleText =
    `latest ${issue.baseBranch} tip ${short(baseSha)} is not an ancestor of approved head ${short(approvalHeadSha)} ` +
    `(stale base)`;
  // NOT-1323: the operator round takes the same automatic sync below; its
  // stale-base hold text is reserved for the paths where that sync cannot run.
  const operatorRound = mergeableOperatorRound(issue.id, workflowInstanceId);
  // NOT-1739: a landing request's vouched head carries over a clean sync
  // exactly like an operator round's validated head (no reviewer round runs
  // for a landing), and a conflicting sync holds instead of queueing repair.
  const isLand = isLandingApproval(issue.id, workflowInstanceId);
  const laneCarryOver = mergeLaneCarryOver(issue, workflowInstanceId);
  // Clean stale-base re-sync (NOT-1534): a spent one-update budget still
  // syncs — runMergeConflictSync then runs clean-only (a conflicting base
  // holds there with no push). No total count cap parks a green PR: this
  // path only runs when the base actually advanced past the approved head,
  // and this finalize runs inside the NOT-1422 per-repository serialization,
  // so the new head is revalidated against current main before merging.
  if (!issue.branch) {
    return {
      action: "result",
      result: escalateMergeFailure(
        issue,
        workflowInstanceId,
        operatorRound
          ? `Operator round held: the ${staleText} and the issue has no branch to sync. A stale green cannot merge and the PR stays unmerged.`
          : `Auto-merge held: the ${staleText} and the issue has no branch to sync. The PR stays unmerged.`
      ),
    };
  }
  const sync = await runMergeConflictSync({
    issueId: issue.id,
    instanceId: workflowInstanceId,
    repo: issue.repo,
    branch: issue.branch,
    headRemoteUrl: landingHeadRemoteUrl(issue.id, workflowInstanceId) ?? undefined,
    baseBranch: issue.baseBranch,
    prNumber: issue.prNumber!,
    mergeReason: `the ${staleText}, so the approved head was reviewed against an older base`,
    mergePr: checkedSyncRetry(issue, workflowInstanceId),
    approvedHeadSha: approvalHeadSha,
    holdOnConflict: isLand,
  });
  if (sync.outcome === "merged") {
    // The sync found the branch already containing the fetched base and its
    // pinned retry merged the unchanged approved head.
    return { action: "proceed", mergedBySync: true };
  }
  if (sync.outcome === "head_moved") {
    if (!sync.headSha) {
      return {
        action: "result",
        result: escalateMergeFailure(
          issue,
          workflowInstanceId,
          `Auto-merge held: the ${staleText} (Dealer synced ${issue.baseBranch} but could not read the new head to re-review). The PR stays unmerged.`
        ),
      };
    }
    if (!laneCarryOver) {
      return {
        action: "result",
        result: routeHeadMovedToReview(issue.id, workflowInstanceId, approvalHeadSha, sync.headSha),
      };
    }
    // NOT-1323: Dealer's own clean base merge, checks already green — the
    // synced head changes no PR code beyond merging the base, so the operator
    // approval carries onto it and the pinned merge runs now (the checked
    // retry re-runs the ready gate on the synced head in production) instead
    // of a re-review round. The approval is recorded before the merge
    // attempt, mirroring every other park, so crash recovery merges exactly
    // this head. Any other head_moved is a push from elsewhere and keeps the
    // NOT-961 operator hold.
    const proof = dealerOwnCleanSync(issue.id, workflowInstanceId, approvalHeadSha, sync.headSha);
    if (!proof) {
      return {
        action: "result",
        result: laneHeadMovedHold(issue, workflowInstanceId, approvalHeadSha, sync.headSha),
      };
    }
    return resumeOperatorCleanSync(issue, workflowInstanceId, approvalHeadSha, sync.headSha, proof, staleText, {
      syncsDone: 1,
      landedBaseShas: [baseSha],
    });
  }
  if (sync.outcome === "repair_queued") {
    return {
      action: "result",
      result: {
        applied: true,
        issueStatus: "repairing",
        nextWorkItemId: sync.workItemId,
        humanActionId: null,
        instanceCompleted: false,
        triggerReflect: false,
      },
    };
  }
  if (sync.outcome === "escalate") {
    return { action: "result", result: escalateMergeFailure(issue, workflowInstanceId, sync.reason, sync.evidence) };
  }
  const syncDetail =
    sync.outcome === "skipped" ? sync.reason : `unexpected sync outcome ${sync.outcome} for the merge entry`;
  return {
    action: "result",
    result: escalateMergeFailure(
      issue,
      workflowInstanceId,
      operatorRound
        ? `Operator round held: the ${staleText} and Dealer could not sync ${issue.baseBranch}: ${syncDetail}. A stale green cannot merge and the PR stays unmerged.`
        : `Auto-merge held: the ${staleText} and Dealer could not sync ${issue.baseBranch}: ${syncDetail}. The PR stays unmerged.`
    ),
  };
}

/**
 * NOT-967: shared ready-gate outcome handling for the normal path and the
 * visual-refresh path. Returns the terminal result (head-moved re-review or
 * bounded operator handoff), or null when the caller may proceed toward the
 * merge. NOT-1050: `base_stale` is handled by {@link handleStaleBase} on
 * both paths, so neither finalize path can promote, wait, or merge a head
 * that misses the latest base.
 */
async function handleReadyOutcome(
  issue: Issue,
  workflowInstanceId: string,
  approvalHeadSha: string,
  ready: ReadyCiOutcome
): Promise<ReadyGateHandling> {
  if (ready.kind === "base_stale") {
    return handleStaleBase(issue, workflowInstanceId, approvalHeadSha, ready.baseSha);
  }
  if (ready.kind === "head_moved" && ready.headSha && ready.headSha !== approvalHeadSha) {
    if (mergeLaneCarryOver(issue, workflowInstanceId)) {
      // NOT-1323 repair round 2: a crash between the sync's durable push +
      // audit and the synced-head approval record re-enters here with the
      // pre-sync approval — the exact audit proves this head is Dealer's
      // own clean sync, so resume the carry-over instead of holding.
      const proof = dealerOwnCleanSync(issue.id, workflowInstanceId, approvalHeadSha, ready.headSha);
      if (proof) {
        return resumeOperatorCleanSync(issue, workflowInstanceId, approvalHeadSha, ready.headSha, proof);
      }
      return { action: "result", result: laneHeadMovedHold(issue, workflowInstanceId, approvalHeadSha, ready.headSha) };
    }
    return { action: "result", result: routeHeadMovedToReview(issue.id, workflowInstanceId, approvalHeadSha, ready.headSha) };
  }
  if (ready.kind !== "proceed") {
    return {
      action: "result",
      result: escalateMergeFailure(issue, workflowInstanceId, `Auto-merge held: ${ready.reason}`, {
        [MERGE_FAILURE_EVIDENCE_KEY]: true,
        [READY_CI_EVIDENCE_KEY]: { kind: ready.kind, headSha: ready.headSha, prNumber: issue.prNumber },
      }),
    };
  }
  // A proceed on any head but the approved one (null = already merged) is a
  // move the approval never covered.
  if (ready.headSha && ready.headSha !== approvalHeadSha) {
    if (mergeLaneCarryOver(issue, workflowInstanceId)) {
      // NOT-1323 repair round 2: same crash-recovery carry-over as the
      // `head_moved` branch above, for a gate that proceeds on the synced
      // head instead of reporting the move.
      const proof = dealerOwnCleanSync(issue.id, workflowInstanceId, approvalHeadSha, ready.headSha);
      if (proof) {
        return resumeOperatorCleanSync(issue, workflowInstanceId, approvalHeadSha, ready.headSha, proof);
      }
      return { action: "result", result: laneHeadMovedHold(issue, workflowInstanceId, approvalHeadSha, ready.headSha) };
    }
    return { action: "result", result: routeHeadMovedToReview(issue.id, workflowInstanceId, approvalHeadSha, ready.headSha) };
  }
  return { action: "proceed" };
}

function readyOptions(issue: Issue, workflowInstanceId: string, cwd: string, expectedHeadSha: string): ReadyCiGateOpts {
  return {
    issueId: issue.id,
    workflowInstanceId,
    round: issue.currentRound,
    cwd,
    number: issue.prNumber!,
    expectedHeadSha,
    baseRef: issue.baseBranch,
    repo: issue.repo,
    ...readyCiConfig,
  };
}

// A no-op sync may retry on a different base, even when the original gate
// stopped at stale ancestry before discovering any workflows.
// NOT-1060: the retry re-runs the whole gate, whose entry read verifies the
// live base target still matches the approved branch — a retarget landing
// during the sync therefore fails the retry (the sync escalates) instead of
// merging the approved head onto the new target.
// NOT-1060 repair round 2: the gate verdict is not the last look. A retarget
// landing after the retry gate's final view and before the pinned merge
// would otherwise merge the approved head into the new, unapproved target
// (`--match-head-commit` pins only the head SHA), so the retry re-reads the
// live target immediately before calling `realMergePr` — the same last-look
// check the normal finalize path runs in `mergeSiteStaleBase`. Missing or
// changed identity, or an unreadable re-read, fails the retry without
// merging (the sync escalates to needs_human); a confirmed head move is
// reported as `headMoved` so the sync routes it to re-review.
function checkedSyncRetry(issue: Issue, workflowInstanceId: string): MergePr {
  if (mergePrImpl !== realMergePr) return mergePrImpl;
  return async (opts) => {
    const gate = readyCiGateOverride ?? promoteAndAwaitReadyCi;
    const ready = await gate(readyOptions(issue, workflowInstanceId, opts.cwd, opts.expectedHeadSha));
    if (ready.kind === "head_moved" && ready.headSha) {
      return { ok: false, reason: ready.reason, headMoved: { currentHeadSha: ready.headSha } };
    }
    if (ready.kind !== "proceed") return { ok: false, reason: ready.reason };
    const live = await readPrHead(opts.cwd, opts.number, opts.repo ?? issue.repo);
    if (!live.ok) {
      return {
        ok: false,
        reason:
          `cannot re-read the PR base target immediately before the sync-retry merge: ${live.reason}. ` +
          `The PR stays unmerged.`,
      };
    }
    if (live.state.toUpperCase() !== "MERGED") {
      if (live.baseRefName !== issue.baseBranch) {
        return {
          ok: false,
          reason:
            `PR base target ${live.baseRefName ?? "(baseRefName missing)"} does not match the ` +
            `approved ${issue.baseBranch} immediately before merge, so this head was not approved against its ` +
            `live target. The PR stays unmerged.`,
        };
      }
      if (live.headRefOid !== opts.expectedHeadSha) {
        return {
          ok: false,
          reason: `PR head moved from the approved ${opts.expectedHeadSha} to ${live.headRefOid} before the sync-retry merge.`,
          headMoved: { currentHeadSha: live.headRefOid },
        };
      }
    }
    return realMergePr(opts);
  };
}

/**
 * NOT-1050: re-read the PR head and the latest base ancestry immediately
 * before the pinned merge — the last look, after every wait and refresh
 * (the visual-evidence path refreshes evidence between its gate run and
 * this merge, and a base landing in that window must not slip through).
 * Production-adapter only: test fakes of the merge bypass the ready gate by
 * design, so there is no gate verdict for this re-check to compound. An
 * already-merged PR skips the check (the adapter reconciles it). Unknown
 * ancestry fails closed: an approved head whose commit object cannot be
 * resolved in this clone cannot be proven to contain the freshly fetched
 * base, so the merge is held instead of authorized. (The gate's own
 * ancestry read already required the object locally, so reaching the merge
 * with it unreadable means the clone changed under the finalize.)
 * NOT-1060: the same re-read also verifies the live base target
 * (`baseRefName`) is still the approved branch — a retarget landing between
 * the gate verdict and this call (during a wait, a visual refresh, or a
 * sync) holds here instead of merging onto an unapproved target. Missing
 * identity holds too; neither case syncs or re-reviews.
 * Returns null when the merge may proceed.
 */
async function mergeSiteStaleBase(
  issue: Issue,
  workflowInstanceId: string,
  approvalHeadSha: string,
  cwd: string,
  validatedBaseSha: string | null
): Promise<ReadyGateHandling | null> {
  const short = (sha: string) => sha.slice(0, 12);
  // NOT-1933: the repository rides along so this last-look read selects the
  // issue's own credential instead of spawning under the ambient login
  // immediately before the pinned merge.
  const head = await readPrHead(cwd, issue.prNumber!, issue.repo);
  if (!head.ok) {
    return {
      action: "result",
      result: escalateMergeFailure(
        issue,
        workflowInstanceId,
        `Auto-merge held: cannot re-read the PR head immediately before merge: ${head.reason}. The PR stays unmerged.`
      ),
    };
  }
  if (head.state.toUpperCase() === "MERGED") return null;
  // NOT-1060: live target identity, immediately before merge. Checked before
  // the head move so a retarget holds for a human instead of routing the
  // (possibly unchanged) head to a re-review approved against the old base.
  if (head.baseRefName !== issue.baseBranch) {
    return {
      action: "result",
      result: escalateMergeFailure(
        issue,
        workflowInstanceId,
        `Auto-merge held: PR base target ${head.baseRefName ?? "(baseRefName missing)"} does not match the ` +
          `approved ${issue.baseBranch} immediately before merge, so this head was not approved against its ` +
          `live target. The PR stays unmerged.`
      ),
    };
  }
  if (head.headRefOid !== approvalHeadSha) {
    if (mergeLaneCarryOver(issue, workflowInstanceId)) {
      // NOT-1323 repair round 2: the last-look re-read can be the first
      // place recovery sees the sync's pushed head — resume the carry-over
      // on the exact audit proof instead of holding (see
      // {@link resumeOperatorCleanSync}).
      const proof = dealerOwnCleanSync(issue.id, workflowInstanceId, approvalHeadSha, head.headRefOid);
      if (proof) {
        return resumeOperatorCleanSync(issue, workflowInstanceId, approvalHeadSha, head.headRefOid, proof);
      }
      return {
        action: "result",
        result: laneHeadMovedHold(issue, workflowInstanceId, approvalHeadSha, head.headRefOid),
      };
    }
    return {
      action: "result",
      result: routeHeadMovedToReview(issue.id, workflowInstanceId, approvalHeadSha, head.headRefOid),
    };
  }
  const fresh = await fetchRemoteBaseForRepo(issue.repo, cwd, issue.baseBranch, GH_MERGE_TIMEOUT_MS);
  if (!fresh?.ok) {
    return {
      action: "result",
      result: escalateMergeFailure(
        issue,
        workflowInstanceId,
        `Auto-merge held: cannot verify the latest ${issue.baseBranch} tip immediately before merge ` +
          `(${(fresh && !fresh.ok ? fresh.reason : "base fetch failed")}). The PR stays unmerged.`
      ),
    };
  }
  try {
    await run("git", ["cat-file", "-e", `${approvalHeadSha}^{commit}`], {
      cwd,
      encoding: "utf8",
      timeout: GH_MERGE_TIMEOUT_MS,
      env: repoGitEnv(issue.repo),
    });
  } catch {
    return {
      action: "result",
      result: escalateMergeFailure(
        issue,
        workflowInstanceId,
        `Auto-merge held: cannot verify that the latest ${issue.baseBranch} tip ${short(fresh.sha)} ` +
          `is an ancestor of approved head ${short(approvalHeadSha)} immediately before merge ` +
          `because the approved head commit is unreadable in this clone. The PR stays unmerged.`
      ),
    };
  }
  let ancestorExit: number | null;
  try {
    await run("git", ["merge-base", "--is-ancestor", fresh.sha, approvalHeadSha], {
      cwd,
      encoding: "utf8",
      timeout: GH_MERGE_TIMEOUT_MS,
      env: repoGitEnv(issue.repo),
    });
    ancestorExit = 0;
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    ancestorExit = typeof code === "number" ? code : null;
  }
  if (ancestorExit === 0) {
    if (fresh.sha === validatedBaseSha) return null;
    // A contained tip can still have different required workflows.
    const gate = readyCiGateOverride ?? promoteAndAwaitReadyCi;
    const ready = await gate(readyOptions(issue, workflowInstanceId, cwd, approvalHeadSha));
    return handleReadyOutcome(issue, workflowInstanceId, approvalHeadSha, ready);
  }
  if (ancestorExit === 1) {
    // NOT-1543: the latest base tip is not an ancestor of the approved
    // head. Two tree proofs may still authorize the merge, because both
    // mean landing produces a tree that was already tested:
    //   1. merging the tip into the head produces exactly the head's
    //      tree (the head already carries the tip's changes tree-wise);
    //   2. the speculative batch is landing this member on a stack
    //      proof, and merging the tip into the head produces exactly
    //      the tested integration prefix tree for this member.
    // Either way the ready gate re-runs first (its own ancestry check
    // applies proof 1; the batch gate wrapper in finalizeAutoMergeOnce
    // applies proof 2), and this last look re-verifies immediately
    // before the pinned merge. Anything else — different tree,
    // conflict, undeterminable — keeps the NOT-1050 stale-base sync.
    const matches = await mergeTreeMatchesHeadTree({
      cwd,
      repo: issue.repo,
      baseSha: fresh.sha,
      headSha: approvalHeadSha,
      timeoutMs: GH_MERGE_TIMEOUT_MS,
    }).catch(() => null);
    if (matches === true) {
      const gate = readyCiGateOverride ?? promoteAndAwaitReadyCi;
      const ready = await gate(readyOptions(issue, workflowInstanceId, cwd, approvalHeadSha));
      return handleReadyOutcome(issue, workflowInstanceId, approvalHeadSha, ready);
    }
    const expectedTree = speculativeLandingTrees.get(issue.id);
    if (expectedTree) {
      const equals = await mergeTreeEqualsTree({
        cwd,
        repo: issue.repo,
        baseSha: fresh.sha,
        headSha: approvalHeadSha,
        expectedTreeSha: expectedTree,
        timeoutMs: GH_MERGE_TIMEOUT_MS,
      }).catch(() => null);
      if (equals === true) return null;
    }
    return handleStaleBase(issue, workflowInstanceId, approvalHeadSha, fresh.sha);
  }
  return {
    action: "result",
    result: escalateMergeFailure(
      issue,
      workflowInstanceId,
      `Auto-merge held: cannot verify that the latest ${issue.baseBranch} tip ${short(fresh.sha)} ` +
        `is an ancestor of approved head ${short(approvalHeadSha)} immediately before merge. The PR stays unmerged.`
    ),
  };
}

export type AutoMergeFinalizeResult = {
  applied: true;
  issueStatus: Issue["status"];
  /** NOT-310: the queued conflict-repair round, when the finalize queued one. */
  nextWorkItemId: string | null;
  humanActionId: string | null;
  instanceCompleted: boolean;
  triggerReflect: boolean;
};

/**
 * In-process single-flight for finalizeAutoMerge. Routing parks at final_review/system
 * *before* the async gh call; the next coordinator tick's recoverStrandedAutoMerges would
 * otherwise start a second finalize while the first is still merging. Concurrent callers
 * for the same issue share one Promise (set synchronously before any await).
 */
const finalizeInflight = new Map<string, Promise<AutoMergeFinalizeResult>>();

/**
 * NOT-1543: while the speculative batch lands a proven member, the tree
 * its landing must reproduce — the integration prefix tree (through
 * that member) whose stacked tip passed the one stack CI run. Keyed by
 * issueId; set only for the duration of that member's finalize. The
 * ready-gate wrapper in {@link finalizeAutoMergeOnce} and the merge-site
 * last look consult it when the latest base is not an ancestor of the
 * approved head: the landing may proceed only if merging the live base
 * tip into the head still produces exactly this tree. Any other base
 * movement (a landing outside the batch) changes the result tree and
 * the normal stale-base sync + CI cycle owns the PR instead — nothing
 * merges on a stale stack proof.
 */
const speculativeLandingTrees = new Map<string, string>();

/**
 * NOT-1422 + NOT-1543: per-canonical-repository finalize queues. Distinct
 * issues on one repository never land out of submission order: the queue
 * processor takes every registered sibling as one batch, evaluates their
 * integration states concurrently (NOT-1543 speculative batch — see
 * merge-batch.ts), and lands strictly in order; anything the batch cannot
 * prove falls back to the serial finalize inside the same batch turn, so
 * a sibling still cannot validate against (or land on) a main tip its
 * predecessor has not produced yet. Unrelated repositories drain on
 * different queues in parallel. Same-issue callers never reach the queue
 * — they coalesce on `finalizeInflight` above, so one issue holds exactly
 * one queue slot. Waiting spends no post-approval sync budget: the budget
 * is charged only by an actual pushed sync, which runs strictly after a
 * member's batch turn begins.
 */
interface FinalizeRegistration {
  issueId: string;
  resolve: (result: AutoMergeFinalizeResult) => void;
  reject: (error: unknown) => void;
}

const finalizeRepoQueues = new Map<string, { waiting: FinalizeRegistration[]; processing: boolean }>();

/** Canonical repository key for the NOT-1422 queue: the portable managed
 * identity (case-insensitive) for managed issues, the realpath of the
 * local checkout for legacy-path issues. Unclassifiable/missing issues
 * fall back to their raw repo string (or issue id) — their finalize fails
 * closed in `finalizeAutoMergeOnce` without touching a shared base, and
 * queueing them by that fallback still keeps submission order. */
function canonicalAutoMergeRepoKey(issueId: string): string {
  let issue: Issue | null;
  try {
    issue = getIssue(issueId);
  } catch {
    // A lookup failure here must not turn finalizeAutoMerge into a
    // synchronous throw (its contract is a settling promise); the queued
    // once-body re-reads the issue and surfaces any real DB error itself.
    return `issue:${issueId}`;
  }
  if (!issue) return `issue:${issueId}`;
  try {
    const classified = classifyIssueRepo(issue.repo);
    if (classified.kind === "managed") {
      return `managed:${classified.identity.toLowerCase()}`;
    }
    let repoPath = path.resolve(classified.repoPath);
    try {
      repoPath = fs.realpathSync(repoPath);
    } catch {
      // keep the resolved absolute path — still canonical for this issue's siblings
    }
    return `legacy:${repoPath}`;
  } catch {
    return `repo:${issue.repo.trim().toLowerCase()}`;
  }
}

/**
 * NOT-1422: register a finalize for FIFO admission on its repository
 * queue. Registration is synchronous, so back-to-back `finalizeAutoMerge`
 * calls queue in submission order. The processor settles every
 * registration on every exit — success, escalation result, or throw — so
 * a rejected predecessor cannot poison the queue behind it.
 */
function enqueueFinalizeForRepo(repoKey: string, registration: FinalizeRegistration): void {
  let queue = finalizeRepoQueues.get(repoKey);
  if (!queue) {
    queue = { waiting: [], processing: false };
    finalizeRepoQueues.set(repoKey, queue);
  }
  queue.waiting.push(registration);
  if (!queue.processing) {
    queue.processing = true;
    void processFinalizeQueue(repoKey, queue);
  }
}

async function processFinalizeQueue(
  repoKey: string,
  queue: { waiting: FinalizeRegistration[]; processing: boolean }
): Promise<void> {
  try {
    // NOT-1543: yield one macrotask so siblings submitted back-to-back in
    // the same burst (several approvals landing together) register before
    // the batch snapshot. A lone finalize pays one event-loop turn, never
    // a CI cycle; siblings arriving later simply form the next batch.
    await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    for (;;) {
      const batch = queue.waiting.splice(0, queue.waiting.length);
      // No await between this empty check and `processing = false` in the
      // finally below, so no registration can interleave and wedge the
      // queue: arrivals during `processFinalizeBatch` land in `waiting`
      // and are taken by the next iteration.
      if (batch.length === 0) break;
      await processFinalizeBatch(batch);
    }
  } catch (err) {
    // processFinalizeBatch settles every registration itself; this guard
    // only keeps the processor from wedging if settling ever threw.
    console.error("[auto-merge] finalize queue processor failed", repoKey, err);
    for (const stale of queue.waiting.splice(0, queue.waiting.length)) {
      stale.reject(err);
    }
  } finally {
    queue.processing = false;
    if (queue.waiting.length > 0) {
      queue.processing = true;
      void processFinalizeQueue(repoKey, queue);
    } else if (finalizeRepoQueues.get(repoKey) === queue) {
      finalizeRepoQueues.delete(repoKey);
    }
  }
}

/** Run one batch serially through the finalize body, settling each member
 * independently (a throw rejects only its own promise, as the old FIFO
 * tail did). */
async function processFinalizeBatchSerially(
  batch: FinalizeRegistration[],
  once: (issueId: string) => Promise<AutoMergeFinalizeResult>
): Promise<void> {
  for (const registration of batch) {
    try {
      registration.resolve(await once(registration.issueId));
    } catch (err) {
      registration.reject(err);
    }
  }
}

async function processFinalizeBatch(batch: FinalizeRegistration[]): Promise<void> {
  const once = finalizeOnceForTests ?? finalizeAutoMergeOnce;
  // A lone finalize, and any run under the lifecycle test seam, keeps the
  // exact pre-batch path.
  if (batch.length === 1 || finalizeOnceForTests) {
    await processFinalizeBatchSerially(batch, once);
    return;
  }
  let outcomes: Array<{ status: "result"; result: AutoMergeFinalizeResult } | { status: "error"; error: unknown }> | null = null;
  try {
    outcomes = await runEligibleSpeculativeBatch(
      batch.map((r) => r.issueId),
      once
    );
  } catch {
    outcomes = null;
  }
  if (!outcomes) {
    await processFinalizeBatchSerially(batch, once);
    return;
  }
  batch.forEach((registration, i) => {
    const outcome = outcomes![i]!;
    if (outcome.status === "result") registration.resolve(outcome.result);
    else registration.reject(outcome.error);
  });
}

/** One batch member with everything the production seams need. */
interface SpeculativeBatchMember extends MergeBatchMember {
  issue: Issue;
  instanceId: string;
  headSha: string;
  branch: string;
  prNumber: number;
  baseBranch: string;
  repo: string;
}

/**
 * NOT-1543: the remote half of one stack evaluation — run CI once on the
 * scratch integration head and report its verdict. Production pushes
 * the scratch head to a unique scratch branch, opens an ephemeral PR
 * from it to the base branch (so `pull_request` required checks run
 * exactly as they do for member PRs), polls that PR's checks pinned to
 * the scratch SHA, then closes the PR and deletes the scratch branch.
 * No member PR branch is ever pushed. Any failure to push, create,
 * verify, or poll is `unavailable` (prove nothing — serial fallback),
 * never a pass and never a member-isolating failure.
 */
export interface SpeculativeStackCiOpts {
  cwd: string;
  baseBranch: string;
  repo: string;
  baseTip: string;
  scratchSha: string;
  scratchTree: string;
  memberIssueIds: string[];
}

export type SpeculativeStackCiResult =
  | { verdict: "pass" | "fail"; reason?: string }
  | { verdict: "unavailable"; reason?: string };

export type SpeculativeStackCiFn = (opts: SpeculativeStackCiOpts) => Promise<SpeculativeStackCiResult>;

let stackCiOverride: SpeculativeStackCiFn | null = null;

/**
 * Test hook — replace only the remote scratch-PR CI run. The local
 * integration build (real `git merge-tree`/`commit-tree`), the
 * scheduler (bisect/isolation), the landing-tree gate checks, and the
 * finalize path all stay real under this seam.
 */
export function setSpeculativeStackCiForTests(fn: SpeculativeStackCiFn | null): void {
  stackCiOverride = fn;
}

const SPECULATIVE_GIT_TIMEOUT_MS = 120_000;

async function runSpeculativeStackCiProduction(
  opts: SpeculativeStackCiOpts
): Promise<SpeculativeStackCiResult> {
  const branch = `dealer/speculative/${randomUUID()}`;
  let prNumber: number | null = null;
  // NOT-1933: every scratch-stack child carries this repo's credential only.
  let credentialEnv: Record<string, string> | undefined;
  let credentialToken: string | undefined;
  try {
    const resolved = githubCredentialChildEnv(opts.repo);
    credentialEnv = resolved.env;
    credentialToken = resolved.tokenResolution?.token;
  } catch (err) {
    if (err instanceof GithubCredentialError) {
      return { verdict: "unavailable", reason: err.message };
    }
    throw err;
  }
  const childEnv = credentialEnv ? { env: mergeGithubCredentialChildEnv(process.env, credentialEnv) } : {};
  try {
    await run("git", ["push", "-q", "origin", `${opts.scratchSha}:refs/heads/${branch}`], {
      cwd: opts.cwd,
      encoding: "utf8",
      timeout: SPECULATIVE_GIT_TIMEOUT_MS,
      ...childEnv,
    });
    const created = await run(
      "gh",
      [
        "pr",
        "create",
        "--base",
        opts.baseBranch,
        "--head",
        branch,
        "--title",
        "Dealer speculative merge-batch integration — do not merge",
        "--body",
        "Ephemeral NOT-1543 scratch PR: one CI run on the stacked integration head of approved batch members. Dealer closes this PR and deletes the scratch branch automatically; no member PR branch was touched.",
      ],
      { cwd: opts.cwd, encoding: "utf8", timeout: GH_MERGE_TIMEOUT_MS, ...childEnv }
    );
    const match = created.stdout.match(/\/pull\/(\d+)/);
    if (!match) {
      return { verdict: "unavailable", reason: `ephemeral PR create returned no PR number: ${created.stdout.trim()}` };
    }
    prNumber = Number(match[1]);
    const view = await realReadyCiGh.viewPr({ cwd: opts.cwd, repo: opts.repo, number: prNumber }).catch(() => null);
    if (!view || view.headSha !== opts.scratchSha) {
      return {
        verdict: "unavailable",
        reason: `ephemeral PR #${prNumber} head is ${view?.headSha ?? "unreadable"}, expected scratch ${opts.scratchSha}`,
      };
    }
    const poll = await pollPrChecksDetailed(realGithubAdapter, {
      cwd: opts.cwd,
      repo: opts.repo,
      number: prNumber,
      expectedHeadSha: opts.scratchSha,
      timeoutMs: mergeSyncChecksTimeoutMs(opts.repo),
      intervalMs: mergeSyncConfig.checksPollIntervalMs,
      // A skipped rollup is not a green required-checks verdict.
      acceptSkipped: false,
    });
    if (poll.result === "success") return { verdict: "pass" };
    if (poll.result === "failure") {
      return { verdict: "fail", reason: `stack checks failed on scratch ${opts.scratchSha}` };
    }
    return { verdict: "unavailable", reason: `stack checks poll ended ${poll.result} for scratch ${opts.scratchSha}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      verdict: "unavailable",
      reason: `scratch stack CI failed: ${credentialToken ? redactGithubSecrets(message, [credentialToken]) : message}`,
    };
  } finally {
    // Best-effort cleanup on every exit (pass, fail, unavailable): the
    // ephemeral PR is closed and the scratch branch deleted so no
    // stray PRs or refs accumulate. Member branches are never named
    // here. A cleanup failure leaves a visibly-labeled scratch PR/branch
    // for a human; it never converts the verdict.
    if (prNumber !== null) {
      await run("gh", ["pr", "close", String(prNumber), "--delete-branch"], {
        cwd: opts.cwd,
        encoding: "utf8",
        timeout: GH_MERGE_TIMEOUT_MS,
        ...childEnv,
      }).catch(() => undefined);
    }
    await run("git", ["push", "-q", "origin", "--delete", branch], {
      cwd: opts.cwd,
      encoding: "utf8",
      timeout: SPECULATIVE_GIT_TIMEOUT_MS,
      ...childEnv,
    }).catch(() => undefined);
  }
}


/**
 * NOT-1543: build the cumulative speculative integration in `cwd` —
 * merge-tree each approved head into the running integration commit (in
 * merge order), then commit-tree the result. Purely local: no push, no
 * CI, and no member PR branch is touched — the integration lives only
 * as local objects until the caller pushes the final stacked head to a
 * scratch ref for its one CI run. Returns the integration prefix sha
 * and tree for every member index (`prefixBases[i]` / `prefixTrees[i]`
 * describe the integration through member i-1, with index 0 = the
 * current base tip) and how many leading members merged cleanly; the
 * first conflict ends eligibility there.
 */
async function buildSpeculativeIntegration(
  cwd: string,
  baseTip: string,
  heads: readonly string[]
): Promise<{ eligibleCount: number; prefixBases: string[]; prefixTrees: string[] }> {
  const prefixBases = [baseTip];
  const prefixTrees: string[] = [];
  try {
    const { stdout } = await run("git", ["rev-parse", `${baseTip}^{tree}`], {
      cwd,
      encoding: "utf8",
      timeout: GH_MERGE_TIMEOUT_MS,
    });
    prefixTrees.push(stdout.trim());
  } catch {
    prefixTrees.push("");
  }
  let integration = baseTip;
  for (let k = 0; k < heads.length; k++) {
    let tree: string | null = null;
    try {
      const { stdout } = await run("git", ["merge-tree", "--write-tree", integration, heads[k]!], {
        cwd,
        encoding: "utf8",
        timeout: GH_MERGE_TIMEOUT_MS,
      });
      tree = stdout.split("\n")[0]?.trim() || null;
    } catch {
      // Exit 1 (conflicts) or any other failure: this member and its
      // dependents are not eligible — the serial path owns them.
      return { eligibleCount: k, prefixBases, prefixTrees };
    }
    if (!tree) return { eligibleCount: k, prefixBases, prefixTrees };
    try {
      const { stdout } = await run(
        "git",
        [
          "-c",
          "user.name=Agent Dealer",
          "-c",
          "user.email=agent-dealer@localhost",
          "commit-tree",
          tree,
          "-p",
          integration,
          "-p",
          heads[k]!,
          "-m",
          `dealer speculative integration through batch member ${k + 1}`,
        ],
        { cwd, encoding: "utf8", timeout: GH_MERGE_TIMEOUT_MS }
      );
      integration = stdout.trim();
      if (!integration) return { eligibleCount: k, prefixBases, prefixTrees };
    } catch {
      return { eligibleCount: k, prefixBases, prefixTrees };
    }
    prefixBases.push(integration);
    prefixTrees.push(tree);
  }
  return { eligibleCount: heads.length, prefixBases, prefixTrees };
}

/**
 * NOT-1543: run one registered same-repository batch through the
 * speculative scheduler, or return null when the batch is not eligible
 * (any member unparked, unapproved, branchless, on a different base
 * branch, or with a moved head; a non-production merge/gate seam
 * without the stack-CI test seam; git reads unavailable) — the caller
 * then runs the serial finalize, which owns every one of those cases
 * exactly as before.
 *
 * Production evaluation builds the cumulative integration LOCALLY from
 * the fetched base tip through the slice's approved heads, pushes only
 * the resulting stacked head to a scratch branch, and runs ONE CI
 * cycle on it via an ephemeral PR (see
 * {@link runSpeculativeStackCiProduction}). Member PR branches are
 * never pushed by the batch: a red stack therefore cannot blame a
 * later PR for an earlier PR's failure or leave foreign commits on its
 * branch. On failure the scheduler bisects stack prefixes to isolate
 * the first bad member; that member alone goes through the serial
 * finalize (which queues its own repair round if its fresh checks
 * fail), and the rebuilt stack without it is evaluated once more.
 * Proven members land in order through the normal finalize with their
 * integration prefix tree registered as the landing-tree proof (see
 * {@link speculativeLandingTrees}).
 */
async function runEligibleSpeculativeBatch(
  issueIds: readonly string[],
  once: (issueId: string) => Promise<AutoMergeFinalizeResult>
): Promise<Array<
  { status: "result"; result: AutoMergeFinalizeResult } | { status: "error"; error: unknown }
> | null> {
  // The batch replaces per-member syncs + CI with one stack CI proof,
  // so it runs only when that proof is real: production seams, or the
  // explicit stack-CI test seam (which fakes only the remote CI run).
  // Lifecycle tests faking merge/gate without the stack seam keep the
  // exact serial path they were written against.
  if (!stackCiOverride && (mergePrImpl !== realMergePr || readyCiGateOverride)) return null;

  const members: SpeculativeBatchMember[] = [];
  let cwd: string | null = null;
  let baseBranch: string | null = null;
  for (const issueId of issueIds) {
    const issue = getIssue(issueId);
    if (!issue || issue.status !== "final_review" || !issue.branch || issue.prNumber == null) return null;
    const instance = getActiveWorkflowInstance(issueId);
    if (!instance) return null;
    const approval = readMergeApproval(issueId, instance.id);
    if (!approval) return null;
    if (baseBranch === null) baseBranch = issue.baseBranch;
    else if (issue.baseBranch !== baseBranch) return null;
    const resolved = resolveAutoMergeCwd(issue.repo);
    if (!resolved.ok) return null;
    if (cwd === null) cwd = resolved.cwd;
    else if (resolved.cwd !== cwd) return null;
    if (members.some((m) => m.branch === issue.branch)) return null;
    members.push({
      issueId,
      issue,
      instanceId: instance.id,
      headSha: approval.headSha,
      branch: issue.branch,
      prNumber: issue.prNumber,
      baseBranch: issue.baseBranch,
      repo: issue.repo,
    });
  }
  if (!cwd || !baseBranch || members.length === 0) return null;

  // Fresh tips: the batch evaluates against the exact heads that were
  // approved. Any moved branch disqualifies the batch (the serial path
  // routes the move to re-review as today).
  const baseTipResult = await fetchRemoteBaseForRepo(members[0]!.repo, cwd, baseBranch, GH_MERGE_TIMEOUT_MS);
  if (!baseTipResult?.ok) return null;
  const baseTip = baseTipResult.sha;
  for (const m of members) {
    const tip = await fetchRemoteBaseForRepo(members[0]!.repo, cwd, m.branch, GH_MERGE_TIMEOUT_MS);
    if (!tip?.ok || tip.sha !== m.headSha) return null;
  }

  // Prefix trees of the slice whose stack evaluation last passed, by
  // issueId. The scheduler lands exactly that slice's members next
  // (no evaluation intervenes), so the batch finalize below can
  // register each member's tested prefix tree as its landing proof.
  let provenTrees: Map<string, string> | null = null;

  const seams: MergeBatchSeams<SpeculativeBatchMember, AutoMergeFinalizeResult> = {
    evaluateStack: async (slice): Promise<StackEvaluation> => {
      const built = await buildSpeculativeIntegration(
        cwd!,
        baseTip,
        slice.map((m) => m.headSha)
      );
      if (built.eligibleCount < slice.length) {
        const culprit = slice[built.eligibleCount];
        return {
          verdict: "fail",
          reason:
            `speculative integration does not build at member ${culprit?.issueId ?? "?"} ` +
            `(textual conflict or unreadable head); no scratch CI was run`,
        };
      }
      const scratchSha = built.prefixBases[built.prefixBases.length - 1]!;
      const scratchTree = built.prefixTrees[built.prefixTrees.length - 1]!;
      const ciOpts: SpeculativeStackCiOpts = {
        cwd: cwd!,
        baseBranch: baseBranch!,
        repo: slice[0]!.repo,
        baseTip,
        scratchSha,
        scratchTree,
        memberIssueIds: slice.map((m) => m.issueId),
      };
      const ci = stackCiOverride
        ? await stackCiOverride(ciOpts).catch((err) => ({
            verdict: "unavailable" as const,
            reason: `stack CI seam threw: ${err instanceof Error ? err.message : String(err)}`,
          }))
        : await runSpeculativeStackCiProduction(ciOpts);
      if (ci.verdict === "pass") {
        provenTrees = new Map(slice.map((m, i) => [m.issueId, built.prefixTrees[i + 1]!]));
      }
      return { verdict: ci.verdict, reason: ci.reason, scratchHeadSha: scratchSha };
    },
    finalize: async (m, mode) => {
      if (mode !== "batch") return once(m.issueId);
      const tree = provenTrees?.get(m.issueId);
      if (!tree) return once(m.issueId);
      speculativeLandingTrees.set(m.issueId, tree);
      try {
        return await once(m.issueId);
      } finally {
        speculativeLandingTrees.delete(m.issueId);
      }
    },
    isLanded: (r) => r.issueStatus === "done",
  };

  return runMergeBatch(members, seams);
}

/** NOT-356: whether this process is merging the issue's PR right now. */
export function isAutoMergeInFlight(issueId: string): boolean {
  return finalizeInflight.has(issueId);
}

/** Test hook — clear single-flight state between cases. */
export function clearFinalizeInflightForTests(): void {
  finalizeInflight.clear();
  finalizeRepoQueues.clear();
  speculativeLandingTrees.clear();
}

/** Test hook — issue ids whose finalize is registered and waiting behind
 * another finalize on its repository queue (NOT-1739 one-lane proof: a
 * landing is observably queued, not merely not-yet-run after a sleep). */
export function waitingFinalizeIssueIdsForTests(): string[] {
  return [...finalizeRepoQueues.values()].flatMap((q) => q.waiting.map((r) => r.issueId));
}

/** Test seam: replace finalizeAutoMergeOnce inside the host-awake hold (lifecycle tests). */
let finalizeOnceForTests: ((issueId: string) => Promise<AutoMergeFinalizeResult>) | null = null;

export function setFinalizeAutoMergeOnceForTests(
  fn: ((issueId: string) => Promise<AutoMergeFinalizeResult>) | null
): void {
  finalizeOnceForTests = fn;
}

/**
 * Completes an auto-merge parked in `final_review` / system ownership after reviewer
 * approve. Success → done + reflect; failure → needs_human + policy_escalation.
 * The `gh` merge runs outside any DB transaction (async); only the follow-up write is txn'd.
 * Concurrent calls for the same issue coalesce onto one in-flight Promise.
 */
export function finalizeAutoMerge(issueId: string): Promise<AutoMergeFinalizeResult> {
  const existing = finalizeInflight.get(issueId);
  if (existing) return existing;

  // NOT-1422 + NOT-1543: distinct issues in one canonical repository are
  // admitted in submission order before any base work (ready gate, base
  // sync, pinned merge), so each sibling starts against the latest main
  // its predecessor landed; siblings registered together form one
  // speculative batch (see processFinalizeQueue). The queue slot is
  // registered synchronously here — before the host-awake hold's first
  // await — preserving submission order for back-to-back calls.
  // Same-issue reuse above means one issue, one slot.
  let settleRegistration!: {
    resolve: (result: AutoMergeFinalizeResult) => void;
    reject: (error: unknown) => void;
  };
  const queued = new Promise<AutoMergeFinalizeResult>((resolve, reject) => {
    settleRegistration = { resolve, reject };
  });
  enqueueFinalizeForRepo(canonicalAutoMergeRepoKey(issueId), {
    issueId,
    resolve: settleRegistration.resolve,
    reject: settleRegistration.reject,
  });

  // NOT-369: hold idle-sleep for the merge/publish step; release when it settles.
  const promise = runHeldWork(async () => queued).finally(() => {
    if (finalizeInflight.get(issueId) === promise) {
      finalizeInflight.delete(issueId);
    }
  });
  finalizeInflight.set(issueId, promise);
  return promise;
}

async function finalizeAutoMergeOnce(issueId: string): Promise<AutoMergeFinalizeResult> {
  const issue = getIssue(issueId);
  if (!issue) {
    throw new Error(`finalizeAutoMerge: issue vanished ${issueId}`);
  }
  const instance = getActiveWorkflowInstance(issueId);
  if (!instance) {
    throw new Error(`finalizeAutoMerge: no active workflow for ${issueId}`);
  }
  // NOT-1780: an operator-paused issue never lands work — the finalize park
  // (approval, head, instance) is preserved untouched until resumed.
  if (isOperatorPaused(issue)) {
    return {
      applied: true,
      issueStatus: issue.status,
      nextWorkItemId: null,
      humanActionId: null,
      instanceCompleted: false,
      triggerReflect: false,
    };
  }
  if (issue.prNumber == null) {
    return escalateMergeFailure(issue, instance.id, "Reviewer approved but the issue has no PR number to merge.");
  }

  // NOT-967: a same-head visual-refresh review still waiting for its reviewer
  // parks the finalize as a no-op — never merge behind it, never queue another.
  if (hasPendingVisualRefreshReview(issue.id, instance.id)) {
    return {
      applied: true,
      issueStatus: issue.status,
      nextWorkItemId: null,
      humanActionId: null,
      instanceCompleted: false,
      triggerReflect: false,
    };
  }

  const baseReadyGate =
    readyCiGateOverride ?? (mergePrImpl === realMergePr ? promoteAndAwaitReadyCi : null);
  // NOT-1543: while the speculative batch lands this member, a
  // `base_stale` verdict is re-examined against the tested integration
  // prefix tree: if merging the observed base tip into the approved
  // head still produces exactly that tree, the stack CI proof covers
  // this landing and the per-member sync + CI cycle is skipped. Any
  // other result (different tree, conflict, undeterminable) keeps the
  // stale verdict and the serial sync path. The merge-site last look
  // re-verifies the same equality immediately before the pinned merge.
  const readyGate: ReadyCiGateFn | null =
    baseReadyGate && speculativeLandingTrees.has(issue.id)
      ? async (opts) => {
          const ready = await baseReadyGate(opts);
          if (ready.kind !== "base_stale") return ready;
          const expectedTree = speculativeLandingTrees.get(issue.id);
          if (!expectedTree) return ready;
          const equals = await mergeTreeEqualsTree({
            cwd: opts.cwd,
            repo: opts.repo ?? issue.repo,
            baseSha: ready.baseSha,
            headSha: opts.expectedHeadSha ?? ready.headSha,
            expectedTreeSha: expectedTree,
            timeoutMs: GH_MERGE_TIMEOUT_MS,
          }).catch(() => null);
          return equals === true
            ? { kind: "proceed", headSha: opts.expectedHeadSha ?? ready.headSha, waited: false, baseSha: ready.baseSha }
            : ready;
        }
      : baseReadyGate;

  // NOT-967: an approved UI head with an uncovered visual hold promotes first
  // through the normal ready gate (Visual skips drafts, so the draft-time
  // `missing` can only be re-resolved after promotion), then refreshes its
  // evidence before the hold is decided. Genuine `[operator]` criteria,
  // non-UI heads, and absent workflows keep the gate-first path below; when
  // the gate is skipped in tests (faked merge, no gate override) the refresh
  // is skipped too and the hold blocks as today. A crash between the refresh
  // persist and the review routing re-enters here too: the system `available`
  // reads as no hold, so `visualRefreshHead` misses it and the recovery head
  // carries it through the same gate (already promoted — never a second
  // promotion) to the one same-head review the first attempt never queued.
  let fastCwd: string | null = null;
  let fastHeadSha: string | null = null;
  // NOT-1050: the stale-base sync's pinned retry already merged the approved
  // head — the merge site below must not call the adapter a second time.
  let mergedBySync = false;
  const refreshHead = visualRefreshHead(issue, instance.id);
  const recoveryHead = refreshHead ? null : unreviewedVisualRefreshHead(issue, instance.id);
  const visualHead = refreshHead ?? recoveryHead;
  let validatedBaseSha: string | null = null;
  if (visualHead && readyGate) {
    const earlyCwd = resolveAutoMergeCwd(issue.repo);
    if (!earlyCwd.ok) {
      return escalateMergeFailure(issue, instance.id, `Auto-merge failed: ${earlyCwd.reason}`);
    }
    const earlyApproval = readMergeApproval(issue.id, instance.id);
    if (earlyApproval && earlyApproval.headSha === visualHead) {
      const ready = await readyGate(readyOptions(issue, instance.id, earlyCwd.cwd, earlyApproval.headSha));
      if (ready.kind === "proceed") validatedBaseSha = ready.baseSha ?? null;
      const handled = await handleReadyOutcome(issue, instance.id, earlyApproval.headSha, ready);
      if (handled.action === "result") return handled.result;
      if (handled.mergedBySync) mergedBySync = true;
      // Already merged (crash after GitHub merged but before the done-write,
      // or a human merge before recovery): the gate reports proceed with a
      // null head so recovery can reconcile via the merge adapter below. Skip
      // the visual refresh, hold, and same-head review — refreshing here would
      // reopen review on a merged PR or open an operator hold instead of
      // completing the workflow. The NOT-1050 sync-merged case is the same:
      // the PR is merged, so no refresh or review may follow.
      if (mergedBySync || (ready.kind === "proceed" && ready.headSha === null)) {
        fastCwd = earlyCwd.cwd;
        fastHeadSha = earlyApproval.headSha;
      } else {
        // Recovery reuses the persisted refresh as-is — re-resolving could
        // only replace judged-ready evidence with a transient lookup failure.
        if (refreshHead) {
          await refreshVisualEvidenceForMerge({
            issueId: issue.id,
            cwd: earlyCwd.cwd,
            headSha: earlyApproval.headSha,
            baseSha: issue.baseSha,
          });
        }
        const stillBlocked = gateOperatorVerification(issue.id);
        if (stillBlocked) return stillBlocked;
        // The gate passed on refreshed evidence no reviewer has judged yet — one
        // same-head review judges it before the merge. A result the operator
        // recorded during the wait already judges it, so it merges instead.
        if (
          !hasOperatorVerificationForHead(issue.id, earlyApproval.headSha) &&
          needsSameHeadVisualReview(issue.id, earlyApproval.headSha)
        ) {
          return routeVisualRefreshToReview(issue.id, instance.id, earlyApproval.headSha);
        }
        fastCwd = earlyCwd.cwd;
        fastHeadSha = earlyApproval.headSha;
      }
    }
    // Else the approval covers a different head than the parked one (or none
    // is recorded) — fall through so the normal path fails closed on the
    // approval or routes the move.
  }

  // NOT-314 seam: this finalize is the single path from reviewer-approve to the
  // `gh` merge — auto-merge-on routes here from applyCompletion, auto-merge-off
  // arrives via final_review:merge / policy_escalation:retry_merge, and crash
  // recovery re-enters through recoverStrandedAutoMerges. An `[operator]`
  // criterion in the frozen snapshot blocks here (PR unmerged, needs_human)
  // until a human records the result for the current head. Skipped when the
  // NOT-967 refresh path above already passed the gate for this head.
  if (fastHeadSha === null) {
    const operatorBlock = gateOperatorVerification(issue.id);
    if (operatorBlock) return operatorBlock;
  }

  const resolvedCwd =
    fastCwd !== null ? { ok: true as const, cwd: fastCwd } : resolveAutoMergeCwd(issue.repo);
  if (!resolvedCwd.ok) {
    return escalateMergeFailure(issue, instance.id, `Auto-merge failed: ${resolvedCwd.reason}`);
  }

  // NOT-747: only the exact head a review approved may merge. No recorded approval
  // means no proof of what was approved — fail closed rather than merge whatever
  // the PR head happens to be.
  const approval =
    fastHeadSha !== null ? { headSha: fastHeadSha } : readMergeApproval(issue.id, instance.id);
  if (!approval) {
    return escalateMergeFailure(
      issue,
      instance.id,
      "Auto-merge refused: no approved head SHA is recorded for this PR, so Dealer cannot prove " +
        "which head the approval covers. The PR stays unmerged."
    );
  }

  // 2026-12-03-gha-budget: promotion is split from merge. Mark the draft ready,
  // then wait for existing CI on the exact unchanged head — a skipped draft run
  // never authorizes the merge. Any non-proceed outcome is a bounded operator
  // handoff (no rerun, dispatch, or push) — except a confirmed head move, which
  // NOT-747 routes to one re-review pinned to the new head. Skipped when the
  // NOT-967 refresh path above already ran the gate for this head.
  if (fastHeadSha === null && readyGate) {
    const ready = await readyGate(readyOptions(issue, instance.id, resolvedCwd.cwd, approval.headSha));
    if (ready.kind === "proceed") validatedBaseSha = ready.baseSha ?? null;
    const handled = await handleReadyOutcome(issue, instance.id, approval.headSha, ready);
    if (handled.action === "result") return handled.result;
    if (handled.mergedBySync) mergedBySync = true;
  }

  // NOT-1050: last look immediately before the merge — re-read head and
  // latest-base ancestry (covers any base landing between the gate verdict
  // and this call, e.g. during the visual-evidence refresh).
  if (!mergedBySync && mergePrImpl === realMergePr) {
    const site = await mergeSiteStaleBase(issue, instance.id, approval.headSha, resolvedCwd.cwd, validatedBaseSha);
    if (site?.action === "result") return site.result;
    if (site?.mergedBySync) mergedBySync = true;
  }

  // The merge is always pinned to the approved SHA (atomic expected-head guard).
  // NOT-1050: when the stale-base sync already merged that exact head through
  // its own pinned retry, the adapter is not called again.
  let merge: MergePrResult = mergedBySync
    ? { ok: true, alreadyMerged: true }
    : await mergePrImpl({
        cwd: resolvedCwd.cwd,
        number: issue.prNumber,
        expectedHeadSha: approval.headSha,
        repo: issue.repo,
      });
  if (!merge.ok && merge.headMoved) {
    if (mergeLaneCarryOver(issue, instance.id)) {
      // NOT-1323 repair round 2: the pinned merge confirming the head moved
      // to Dealer's own cleanly-synced head (exact durable audit from the
      // pre-sync approval) resumes the carry-over merge instead of holding.
      const proof = dealerOwnCleanSync(issue.id, instance.id, approval.headSha, merge.headMoved.currentHeadSha);
      if (proof) {
        const resumed = await resumeOperatorCleanSync(
          issue,
          instance.id,
          approval.headSha,
          merge.headMoved.currentHeadSha,
          proof
        );
        if (resumed.action === "result") return resumed.result;
        merge = { ok: true, alreadyMerged: true };
      } else {
        return laneHeadMovedHold(issue, instance.id, approval.headSha, merge.headMoved.currentHeadSha);
      }
    } else {
      return routeHeadMovedToReview(issue.id, instance.id, approval.headSha, merge.headMoved.currentHeadSha);
    }
  }
  // NOT-961: after the operator round, a base conflict is held for a human — the
  // sync's conflict-repair round or re-review would be a second loop.
  if (!merge.ok && mergeableOperatorRound(issue.id, instance.id)) {
    return escalateMergeFailure(issue, instance.id, `Operator round held: auto-merge failed: ${merge.reason}`);
  }
  // NOT-310: a not-mergeable failure is staleness Dealer can resolve itself —
  // sync the base, re-verify, retry — instead of escalating with no way forward.
  // Anything the sync refuses or cannot fix degrades to today's escalation.
  // retry_merge parks into this same finalize, so it is covered automatically.
  // NOT-747: the sync starts only from the approved head, and a synced head is a
  // new SHA — it goes to re-review, never merged on the old approval.
  if (!merge.ok && isMergeConflictFailure(merge.reason) && issue.branch) {
    const sync = await runMergeConflictSync({
      issueId: issue.id,
      instanceId: instance.id,
      repo: issue.repo,
      branch: issue.branch,
      headRemoteUrl: landingHeadRemoteUrl(issue.id, instance.id) ?? undefined,
      baseBranch: issue.baseBranch,
      prNumber: issue.prNumber,
      mergeReason: merge.reason,
      mergePr: checkedSyncRetry(issue, instance.id),
      approvedHeadSha: approval.headSha,
      holdOnConflict: isLandingApproval(issue.id, instance.id),
    });
    if (sync.outcome === "merged") {
      merge = sync.alreadyMerged ? { ok: true, alreadyMerged: true } : { ok: true };
    } else if (sync.outcome === "head_moved") {
      if (!sync.headSha) {
        return escalateMergeFailure(
          issue,
          instance.id,
          `Auto-merge failed: ${merge.reason} (synced ${issue.baseBranch} but could not read the new head to re-review)`
        );
      }
      if (mergeLaneCarryOver(issue, instance.id)) {
        // NOT-1739: a landing/operator head synced here carries over like the
        // stale-base path — never a reviewer round.
        const proof = dealerOwnCleanSync(issue.id, instance.id, approval.headSha, sync.headSha);
        if (!proof) {
          return laneHeadMovedHold(issue, instance.id, approval.headSha, sync.headSha);
        }
        const resumed = await resumeOperatorCleanSync(issue, instance.id, approval.headSha, sync.headSha, proof);
        if (resumed.action === "result") return resumed.result;
        merge = { ok: true, alreadyMerged: true };
      } else {
        return routeHeadMovedToReview(issue.id, instance.id, approval.headSha, sync.headSha);
      }
    } else if (sync.outcome === "repair_queued") {
      return {
        applied: true,
        issueStatus: "repairing",
        nextWorkItemId: sync.workItemId,
        humanActionId: null,
        instanceCompleted: false,
        triggerReflect: false,
      };
    } else if (sync.outcome === "escalate") {
      return escalateMergeFailure(issue, instance.id, sync.reason, sync.evidence);
    } else {
      return escalateMergeFailure(issue, instance.id, `Auto-merge failed: ${merge.reason}`);
    }
  }
  if (!merge.ok) {
    return escalateMergeFailure(issue, instance.id, `Auto-merge failed: ${merge.reason}`);
  }

  const merged = getDb().transaction((): AutoMergeFinalizeResult => {
    const current = getIssue(issueId)!;
    const active = getActiveWorkflowInstance(issueId);
    if (!active) {
      return {
        applied: true,
        issueStatus: current.status,
        nextWorkItemId: null,
        humanActionId: null,
        instanceCompleted: false,
        triggerReflect: false,
      };
    }
    // Already completed by a concurrent recovery tick — do not double-complete.
    if (current.status === "done") {
      dismissOpenHumanActionsForTerminalIssue(issueId, {
        note: "dismissed by system: issue moved to done via auto-merge finalize",
      });
      return {
        applied: true,
        issueStatus: "done",
        nextWorkItemId: null,
        humanActionId: null,
        instanceCompleted: true,
        triggerReflect: false,
      };
    }
    // A done issue never keeps an open human action: a racing failure may
    // have stacked several holds before the merge landed — dismiss every
    // non-exempt one in this transaction (needs_human → done is legal).
    dismissOpenHumanActionsForTerminalIssue(issueId, {
      note: "dismissed by system: issue moved to done via auto-merge finalize",
    });
    // NOT-961: only a confirmed merge marks the operator round merged.
    // NOT-1323 repair: the completed row reports the head actually merged —
    // the latest recorded approval, which a clean operator carry-over has
    // re-pointed at the synced head — never a stale pre-sync head.
    const operatorRound = mergeableOperatorRound(issueId, active.id);
    const mergedHeadSha = readMergeApproval(issueId, active.id)?.headSha ?? current.headSha;
    transitionIssue(issueId, "done", {
      currentOwner: "system",
      currentIntent: operatorRound ? "Merged operator-validated PR" : "Merged approved PR",
      headSha: mergedHeadSha,
    });
    if (operatorRound) {
      updateOperatorRound(issueId, { outcome: "merged", holdReason: null });
      appendWorkflowEvent({
        issueId,
        workflowInstanceId: active.id,
        workerSessionId: null,
        type: "operator_round.merged",
        actorType: "system",
        stage: "done",
        round: current.currentRound,
        payload: {
          prNumber: current.prNumber,
          headSha: mergedHeadSha ?? operatorRound.validatedHeadSha,
          alreadyMerged: merge.ok && merge.alreadyMerged === true,
        },
      });
    }
    completeWorkflowInstance(active.id, "done");
    appendWorkflowEvent({
      issueId,
      workflowInstanceId: active.id,
      workerSessionId: null,
      type: "issue.completed",
      actorType: "system",
      stage: "done",
      round: current.currentRound,
      payload: { autoMerge: true, prNumber: current.prNumber },
    });
    return {
      applied: true,
      issueStatus: "done",
      nextWorkItemId: null,
      humanActionId: null,
      instanceCompleted: true,
      triggerReflect: true,
    };
  })();
  // NOT-362: the merge landed — confirm the Linear source issue advanced (or
  // advance/flag it). Fire-and-forget: the check's bounded retry window (tens of
  // seconds) must not hold this finalize, which runs while holding the reviewer
  // session and slot. Never touches this issue's status, so it cannot change
  // the merge's result. Runs on every `done` landing, including the
  // already-merged recovery path.
  if (merged.issueStatus === "done") {
    triggerLinearPostMerge(issueId);
  }
  // NOT-356: the base just moved under every other open Dealer PR on this repo +
  // base — probe them and resolve the idle conflicting ones. Background and
  // self-contained: nothing it does can change this merge's result. Only for a
  // merge this call made: a PR GitHub already reports merged (a human merged it,
  // or a crash recovery re-runs the finalize) is not Dealer's merge.
  if (merged.triggerReflect && !merge.alreadyMerged) startBaseAdvancedScan(getIssue(issueId) ?? issue);
  return merged;
}

/** One visual-evidence hold, for the gate's reason/question. */
function formatVisualHold(hold: VisualEvidenceHold): string {
  return (
    `CI visual evidence for this head is ${hold.state}: ${hold.reason} ` +
    `Head: \`${hold.headSha}\`. ` +
    `Missing/unusable artifacts: ${hold.missingArtifacts.map((name) => `\`${name}\``).join(", ")}.`
  );
}

/**
 * NOT-314: the `[operator]` merge gate. After reviewer approve and before the
 * `gh` merge: when the frozen snapshot holds operator criteria and no result is
 * recorded for the current head (a `verified` artifact or a
 * `operator_verification.waived` event — both head-pinned), the PR stays
 * unmerged and the issue parks in `needs_human` with an `operator_verification`
 * action listing each criterion and its command.
 *
 * NOT-384: a UI-affecting head whose recorded CI visual evidence is `missing`
 * or `failed` holds at the same gate — same action type, same intent, same
 * verified/waive/repair resolutions. One open action covers the whole head
 * (criteria and visual items together), so one recorded result releases it;
 * no repair round is ever queued for missing evidence alone.
 *
 * NOT-575: each trailing-`[operator]` criterion needs a recorded result for
 * that exact criterion on the exact head SHA — a result recorded for one
 * criterion never releases another. The visual hold (no criterion list) still
 * releases on any recorded result for the head, so a combined action's one
 * resolve — which covers the gated criteria and counts as a head result —
 * still releases the whole head.
 *
 * Returns null when the merge may proceed (no operator criteria, no visual
 * hold, a recorded result for this head covering every criterion, or no
 * workflow to gate). Idempotent: a second finalize for the same head reuses
 * the open action instead of raising another.
 *
 * Fail-closed: when operator criteria exist, every non-proceed path returns a
 * result (never null), so a missing head SHA or an unexpected status blocks the
 * `gh` merge instead of letting it through.
 */
export function gateOperatorVerification(issueId: string): AutoMergeFinalizeResult | null {
  return getDb().transaction((): AutoMergeFinalizeResult | null => {
    const current = getIssue(issueId);
    if (!current) return null;
    const active = getActiveWorkflowInstance(issueId);
    if (!active) return null;
    const criteria = getOperatorCriteriaForIssue(current);
    const head = current.headSha;
    const visualHold = head ? readVisualEvidenceHold(issueId, head) : null;
    if (criteria.length === 0 && !visualHold) return null;
    if (head) {
      const criteriaCovered = missingOperatorCriteriaForHead(issueId, head, criteria).length === 0;
      const visualCovered = !visualHold || hasOperatorVerificationForHead(issueId, head);
      if (criteriaCovered && visualCovered) return null;
    }
    if (current.status === "done") return null;
    // Only the auto-merge park (or an already-gated issue) is gated — any other
    // status is a racer or a non-parked issue; do not invent an action there,
    // but do not let the merge through either — park the finalize as a no-op.
    if (current.status !== "final_review" && current.status !== "needs_human") {
      return {
        applied: true,
        issueStatus: current.status,
        nextWorkItemId: null,
        humanActionId: null,
        instanceCompleted: false,
        triggerReflect: false,
      };
    }
    // No head SHA to pin the verification to (no handoff recorded one): the
    // gate cannot name a head, so escalate instead of merging — retry_merge
    // re-enters this same finalize once a head exists and gates normally.
    // Repeat finalizes reuse the one open escalation (no duplicate action or
    // event), and the transition is skipped when already parked
    // (needs_human has no self-loop).
    if (!head) {
      const retry = findOpenHumanActionByRequestId(
        issueId,
        "policy_escalation",
        OPERATOR_VERIFICATION_NO_HEAD_REQUEST_ID
      );
      if (retry) {
        if (current.status !== "needs_human") {
          transitionIssue(issueId, "needs_human", {
            currentOwner: "human",
            currentIntent: OPERATOR_VERIFICATION_INTENT,
          });
        }
        return {
          applied: true,
          issueStatus: "needs_human",
          nextWorkItemId: null,
          humanActionId: retry.id,
          instanceCompleted: false,
          triggerReflect: false,
        };
      }
      const reason =
        `Reviewer approved, but ${criteria.length} acceptance ` +
        `${criteria.length === 1 ? "criterion requires" : "criteria require"} a human operator ` +
        `to verify (tagged [operator] in the frozen task snapshot) and no head SHA is ` +
        `recorded to pin the verification to. The PR stays unmerged.`;
      if (current.status !== "needs_human") {
        transitionIssue(issueId, "needs_human", {
          currentOwner: "human",
          currentIntent: reason,
        });
      }
      const action = createHumanAction({
        issueId,
        workflowInstanceId: active.id,
        actionType: "policy_escalation",
        reason,
        question: `${reason} Retry the merge once a head is recorded, queue another repair round, or close the issue?`,
        evidence: { [MERGE_FAILURE_EVIDENCE_KEY]: true, operatorVerificationBlocked: true },
        responseOptions: [...MERGE_FAILURE_RESPONSE_OPTIONS],
        requestId: OPERATOR_VERIFICATION_NO_HEAD_REQUEST_ID,
      });
      appendWorkflowEvent({
        issueId,
        workflowInstanceId: active.id,
        workerSessionId: null,
        type: "human_action.requested",
        actorType: "system",
        stage: "needs_human",
        round: current.currentRound,
        payload: { actionType: "policy_escalation", actionId: action.id, operatorVerificationBlocked: true },
      });
      return {
        applied: true,
        issueStatus: "needs_human",
        nextWorkItemId: null,
        humanActionId: action.id,
        instanceCompleted: false,
        triggerReflect: false,
      };
    }

    // One open action covers the whole head — criteria items, visual hold, or
    // both — so reuse is by head alone, never per hold flavor.
    const existing = findOpenHumanAction(issueId, "operator_verification");
    if (existing && operatorActionHeadSha(existing) === head) {
      if (current.status !== "needs_human") {
        transitionIssue(issueId, "needs_human", {
          currentOwner: "human",
          currentIntent: OPERATOR_VERIFICATION_INTENT,
        });
      }
      return {
        applied: true,
        issueStatus: "needs_human",
        nextWorkItemId: null,
        humanActionId: existing.id,
        instanceCompleted: false,
        triggerReflect: false,
      };
    }

    const shortHead = head.slice(0, 8);
    const criteriaReason =
      `Reviewer approved ${shortHead}, but ${criteria.length} acceptance ` +
      `${criteria.length === 1 ? "criterion requires" : "criteria require"} a human operator ` +
      `to verify (tagged [operator] in the frozen task snapshot) and no result is recorded ` +
      `for this head. The PR stays unmerged until the result is recorded:\n` +
      formatOperatorCriteria(criteria).join("\n");
    // Criteria-only keeps the exact NOT-314 text; a visual hold appends its
    // own section (or stands alone), always naming the head SHA and the
    // missing artifacts.
    const reason = !visualHold
      ? criteriaReason
      : criteria.length === 0
        ? `Reviewer approved ${shortHead}, but the head changes the web app and no result is recorded ` +
          `for this head. The PR stays unmerged until the result is recorded:\n` +
          formatVisualHold(visualHold)
        : `${criteriaReason}\nAdditionally, the head changes the web app: ${formatVisualHold(visualHold)}`;
    transitionIssue(issueId, "needs_human", {
      currentOwner: "human",
      currentIntent: OPERATOR_VERIFICATION_INTENT,
    });
    const questionSuffix =
      visualHold && criteria.length === 0
        ? `Verify the rendered UI for this head by hand and paste what you checked, waive with a reason, ` +
          `or send the work back for another repair round?`
        : `Paste the probe output to record verification, waive with a reason, ` +
          `or send the work back for another repair round?`;
    // Head-pinned request_id: a concurrent finalize for the same head dedupes
    // onto this action through createHumanAction's open-request conflict path;
    // new commits after the gate get a fresh action with their own commands.
    const action = createHumanAction({
      issueId,
      workflowInstanceId: active.id,
      actionType: "operator_verification",
      reason,
      question: `${reason}\n\n${questionSuffix}`,
      evidence: {
        operatorVerification: {
          criteria,
          headSha: head,
          ...(visualHold ? { visualEvidence: visualHold } : {}),
        },
      },
      responseOptions: [...OPERATOR_VERIFICATION_RESPONSE_OPTIONS],
      requestId: operatorVerificationRequestId(head),
    });
    appendWorkflowEvent({
      issueId,
      workflowInstanceId: active.id,
      workerSessionId: null,
      type: "human_action.requested",
      actorType: "system",
      stage: "needs_human",
      round: current.currentRound,
      payload: { actionType: "operator_verification", actionId: action.id, headSha: head },
    });
    return {
      applied: true,
      issueStatus: "needs_human",
      nextWorkItemId: null,
      humanActionId: action.id,
      instanceCompleted: false,
      triggerReflect: false,
    };
  })();
}

/** The head SHA an `operator_verification` action gates (null when unreadable). */
function operatorActionHeadSha(action: { evidenceJson: string | null }): string | null {
  if (!action.evidenceJson) return null;
  try {
    const evidence = JSON.parse(action.evidenceJson) as {
      operatorVerification?: { headSha?: unknown };
    };
    const headSha = evidence.operatorVerification?.headSha;
    return typeof headSha === "string" && headSha ? headSha : null;
  } catch {
    return null;
  }
}

/**
 * NOT-747: the PR head was confirmed to have moved off the approved SHA (before the
 * merge, during it, or by Dealer's own base sync). The approval does not cover the
 * new head, so the PR stays unmerged and exactly one reviewer is queued pinned to
 * it: final_review → reviewing, issue.headSha re-pinned. Its approve re-parks with
 * a fresh approval for that SHA.
 *
 * Idempotent: only the merge park (final_review) moves, inside one transaction —
 * a replay or racing finalize after the transition finds `reviewing` and is a
 * no-op, so one move queues exactly one reviewer. The key names both SHAs; a
 * suffix only avoids colliding with a terminal item from an earlier identical
 * move (an A→B→A→B cycle), which would otherwise strand the issue in reviewing.
 */
export function routeHeadMovedToReview(
  issueId: string,
  workflowInstanceId: string,
  approvedHeadSha: string,
  currentHeadSha: string
): AutoMergeFinalizeResult {
  return getDb().transaction((): AutoMergeFinalizeResult => {
    const current = getIssue(issueId)!;
    const active = getActiveWorkflowInstance(issueId);
    const noop: AutoMergeFinalizeResult = {
      applied: true,
      issueStatus: current.status,
      nextWorkItemId: null,
      humanActionId: null,
      instanceCompleted: current.status === "done",
      triggerReflect: false,
    };
    if (!active || active.id !== workflowInstanceId || current.status !== "final_review") return noop;

    const baseKey = `${active.id}:reviewer:merge-head-moved:${approvedHeadSha}:${currentHeadSha}`;
    const taken = new Set(listWorkItemsForIssue(issueId).map((w) => w.idempotencyKey));
    let idempotencyKey = baseKey;
    for (let n = 2; taken.has(idempotencyKey); n++) idempotencyKey = `${baseKey}:${n}`;

    transitionIssue(issueId, "reviewing", {
      currentOwner: "reviewer",
      currentIntent:
        `PR head moved from approved ${approvedHeadSha.slice(0, 8)} to ${currentHeadSha.slice(0, 8)}; ` +
        `re-reviewing before merge`,
      headSha: currentHeadSha,
    });
    const reviewerAgent = current.reviewerAgentId ? getAgent(current.reviewerAgentId) : null;
    const item = enqueueWorkItem({
      issueId,
      workflowInstanceId: active.id,
      kind: "reviewer",
      round: current.currentRound,
      payload: {
        inputSha: currentHeadSha,
        mergeHeadMoved: { approvedHeadSha },
        profileSnapshot: reviewerAgent
          ? serializeProfileSnapshot(buildProfileSnapshot(reviewerAgent, "reviewer"))
          : null,
      },
      idempotencyKey,
    });
    appendWorkflowEvent({
      issueId,
      workflowInstanceId: active.id,
      workerSessionId: null,
      type: "auto_merge.head_moved",
      actorType: "system",
      stage: "reviewing",
      round: current.currentRound,
      payload: { approvedHeadSha, currentHeadSha, workItemId: item.id },
    });
    return {
      applied: true,
      issueStatus: "reviewing",
      nextWorkItemId: item.id,
      humanActionId: null,
      instanceCompleted: false,
      triggerReflect: false,
    };
  })();
}

/**
 * NOT-967: the approved head's visual evidence refreshed to `available` after
 * the ready gate went green, but the approving review judged the draft-time
 * `missing` — no reviewer has judged these screenshots. The PR stays unmerged
 * and exactly one reviewer is queued pinned to the same head:
 * final_review → reviewing, head re-pinned (unchanged). Its approve re-parks
 * with a fresh approval, and the next finalize sees reviewer-recorded
 * `available` and merges without refreshing again.
 *
 * Idempotent like `routeHeadMovedToReview`: only the merge park
 * (final_review) moves, inside one transaction — a replay or racing finalize
 * after the transition finds `reviewing` and is a no-op, so one refresh queues
 * exactly one reviewer. A second call for the same head (the finalize already
 * recorded `VISUAL_REFRESH_REVIEW_EVENT` for it) is also a no-op — the
 * finalize never queues a second same-head review, it blocks instead.
 */
export function routeVisualRefreshToReview(
  issueId: string,
  workflowInstanceId: string,
  headSha: string
): AutoMergeFinalizeResult {
  return getDb().transaction((): AutoMergeFinalizeResult => {
    const current = getIssue(issueId)!;
    const active = getActiveWorkflowInstance(issueId);
    const noop: AutoMergeFinalizeResult = {
      applied: true,
      issueStatus: current.status,
      nextWorkItemId: null,
      humanActionId: null,
      instanceCompleted: current.status === "done",
      triggerReflect: false,
    };
    if (!active || active.id !== workflowInstanceId || current.status !== "final_review") return noop;
    if (hasVisualRefreshReview(issueId, workflowInstanceId, headSha)) return noop;

    const baseKey = `${active.id}:reviewer:visual-refresh:${headSha}`;
    const taken = new Set(listWorkItemsForIssue(issueId).map((w) => w.idempotencyKey));
    let idempotencyKey = baseKey;
    for (let n = 2; taken.has(idempotencyKey); n++) idempotencyKey = `${baseKey}:${n}`;

    transitionIssue(issueId, "reviewing", {
      currentOwner: "reviewer",
      currentIntent:
        `Visual evidence refreshed for ${headSha.slice(0, 8)} after promotion; ` +
        `re-reviewing the same head before merge`,
      headSha,
    });
    const reviewerAgent = current.reviewerAgentId ? getAgent(current.reviewerAgentId) : null;
    const item = enqueueWorkItem({
      issueId,
      workflowInstanceId: active.id,
      kind: "reviewer",
      round: current.currentRound,
      payload: {
        inputSha: headSha,
        visualRefresh: true,
        profileSnapshot: reviewerAgent
          ? serializeProfileSnapshot(buildProfileSnapshot(reviewerAgent, "reviewer"))
          : null,
      },
      idempotencyKey,
    });
    appendWorkflowEvent({
      issueId,
      workflowInstanceId: active.id,
      workerSessionId: null,
      type: VISUAL_REFRESH_REVIEW_EVENT,
      actorType: "system",
      stage: "reviewing",
      round: current.currentRound,
      payload: { headSha, workItemId: item.id },
    });
    return {
      applied: true,
      issueStatus: "reviewing",
      nextWorkItemId: item.id,
      humanActionId: null,
      instanceCompleted: false,
      triggerReflect: false,
    };
  })();
}

/**
 * NOT-1167 (repair round 2): every failure exit from an operator-requested base
 * sync re-escalates as a stale-base hold — never as a generic merge failure.
 * A skipped sync (occupied/dirty sync checkout, missing approval, spent
 * budget) rewrites the reason text, so without the stamped evidence+marker the
 * replacement hold would offer the code-only `repair` round again.
 */
function escalateStaleBaseSyncFailure(
  issue: Issue,
  workflowInstanceId: string,
  reason: string,
  evidence?: Record<string, unknown>
): AutoMergeFinalizeResult {
  const stamped = staleBaseMergeFailureEscalation(reason, evidence);
  return escalateMergeFailure(issue, workflowInstanceId, stamped.reason, stamped.evidence);
}

/**
 * NOT-1167: operator-initiated post-approval base sync from a stale-base merge-failure
 * hold (`sync_base`, or `repair` when the only problem is ancestry). Runs coordinator
 * merge-conflict sync under the same post-approval budget as automatic stale-base handling.
 */
export async function runHumanStaleBaseSync(issueId: string): Promise<AutoMergeFinalizeResult> {
  const issue = getIssue(issueId);
  if (!issue) throw new Error(`runHumanStaleBaseSync: issue not found ${issueId}`);
  const instance = getActiveWorkflowInstance(issueId);
  if (!instance) {
    return {
      applied: true,
      issueStatus: issue.status,
      nextWorkItemId: null,
      humanActionId: null,
      instanceCompleted: false,
      triggerReflect: false,
    };
  }
  if (issue.prNumber == null || !issue.branch) {
    return escalateStaleBaseSyncFailure(
      issue,
      instance.id,
      "Cannot sync base: the issue has no PR branch to sync."
    );
  }
  const approval = readMergeApproval(issueId, instance.id);
  if (!approval) {
    return escalateStaleBaseSyncFailure(
      issue,
      instance.id,
      "Cannot sync base: no merge approval is recorded for this workflow."
    );
  }
  // NOT-1534: no count-only park here either — the sync below runs clean-only
  // past the one update, so a clean base merge proceeds and a conflicting one
  // holds inside the sync with no push.
  getDb().transaction(() => {
    const current = getIssue(issueId)!;
    if (current.status === "needs_human") {
      transitionIssue(issueId, "final_review", {
        currentOwner: "system",
        currentIntent: AUTO_MERGE_INTENT,
      });
    }
  })();
  const issueNow = getIssue(issueId)!;
  const branch = issueNow.branch!;
  const sync = await runMergeConflictSync({
    issueId: issueNow.id,
    instanceId: instance.id,
    repo: issueNow.repo,
    branch,
    headRemoteUrl: landingHeadRemoteUrl(issueNow.id, instance.id) ?? undefined,
    baseBranch: issueNow.baseBranch,
    prNumber: issueNow.prNumber!,
    mergeReason: "stale-base hold — operator requested base sync",
    mergePr: checkedSyncRetry(issueNow, instance.id),
    approvedHeadSha: approval.headSha,
  });
  if (sync.outcome === "merged") {
    return finalizeAutoMerge(issueId);
  }
  if (sync.outcome === "head_moved") {
    if (!sync.headSha) {
      return escalateStaleBaseSyncFailure(
        issueNow,
        instance.id,
        "Auto-merge held: base sync ran but the new PR head could not be read for re-review."
      );
    }
    // NOT-1800: Dealer's own clean sync of an operator-validated or
    // landing-vouched head carries the vouch onto the synced head exactly
    // like the lane's automatic sync — never a hold or a review round.
    // Reviewer approvals keep routing the synced head to re-review.
    if (mergeLaneCarryOver(issueNow, instance.id)) {
      const proof = dealerOwnCleanSync(issueNow.id, instance.id, approval.headSha, sync.headSha);
      if (proof) {
        const resumed = await resumeOperatorCleanSync(issueNow, instance.id, approval.headSha, sync.headSha, proof);
        if (resumed.action === "result") return resumed.result;
        return finalizeAutoMerge(issueId);
      }
    }
    if (mergeableOperatorRound(issueNow.id, instance.id)) {
      return operatorHeadMovedHold(issueNow, instance.id, approval.headSha, sync.headSha);
    }
    return routeHeadMovedToReview(issueNow.id, instance.id, approval.headSha, sync.headSha);
  }
  if (sync.outcome === "repair_queued") {
    return {
      applied: true,
      issueStatus: "repairing",
      nextWorkItemId: sync.workItemId,
      humanActionId: null,
      instanceCompleted: false,
      triggerReflect: false,
    };
  }
  if (sync.outcome === "escalate") {
    return escalateStaleBaseSyncFailure(issueNow, instance.id, sync.reason, sync.evidence);
  }
  if (sync.outcome === "skipped") {
    return escalateStaleBaseSyncFailure(
      issueNow,
      instance.id,
      `Auto-merge held: base sync could not run: ${sync.reason}. The PR stays unmerged and no push was made.`
    );
  }
  const syncDetail = `unexpected sync outcome ${(sync as { outcome: string }).outcome} for operator base sync`;
  return escalateStaleBaseSyncFailure(
    issueNow,
    instance.id,
    `Auto-merge held: base sync did not complete (${syncDetail}). The PR stays unmerged and no push was made.`
  );
}

function escalateMergeFailure(
  issue: Issue,
  workflowInstanceId: string,
  reason: string,
  evidence: Record<string, unknown> = { [MERGE_FAILURE_EVIDENCE_KEY]: true }
): AutoMergeFinalizeResult {
  // NOT-1167: a stale-base classification carried by either the reason marker
  // or the evidence flag is stamped onto the stored action's evidence, so a
  // later replacement escalation (or choice validation) never loses it when
  // the reason text is rewritten.
  const stamped = isStaleBaseClassified(reason, evidence)
    ? staleBaseMergeFailureEscalation(reason, evidence)
    : { reason, evidence };
  const holdReason = stamped.reason;
  const holdEvidence = stamped.evidence;
  return getDb().transaction((): AutoMergeFinalizeResult => {
    const current = getIssue(issue.id)!;
    // Concurrent success already completed — never open a dangling escalation on done.
    if (current.status === "done") {
      return {
        applied: true,
        issueStatus: "done",
        nextWorkItemId: null,
        humanActionId: null,
        instanceCompleted: true,
        triggerReflect: false,
      };
    }
    // Concurrent recovery already escalated — leave the open action alone.
    if (current.status === "needs_human") {
      return {
        applied: true,
        issueStatus: "needs_human",
        nextWorkItemId: null,
        humanActionId: null,
        instanceCompleted: false,
        triggerReflect: false,
      };
    }
    // Only escalate from the auto-merge park — any other status is a racer or a
    // non-parked issue; do not invent a policy_escalation there.
    if (current.status !== "final_review") {
      return {
        applied: true,
        issueStatus: current.status,
        nextWorkItemId: null,
        humanActionId: null,
        instanceCompleted: false,
        triggerReflect: false,
      };
    }
    // NOT-961: a hold after the operator round is recorded on the round once, so the
    // timeline and API explain why it stopped (red CI, moved head, conflict, refusal).
    const operatorRound = mergeableOperatorRound(issue.id, workflowInstanceId);
    transitionIssue(issue.id, "needs_human", {
      currentOwner: "human",
      currentIntent: holdReason,
    });
    if (operatorRound) {
      updateOperatorRound(issue.id, { outcome: "needs_human", holdReason });
      appendWorkflowEvent({
        issueId: issue.id,
        workflowInstanceId,
        workerSessionId: null,
        type: "operator_round.held",
        actorType: "system",
        stage: "needs_human",
        round: issue.currentRound,
        payload: { reason: holdReason, stage: "merge" },
      });
    }
    // NOT-194: the work is approved, so "Resume development" is wrong. Offer a merge
    // retry on the current PR head, another repair round (same as final_review:repair),
    // or close. The reason keeps the underlying failure text verbatim so the operator can
    // pick retry vs repair. Evidence marks this as a merge failure for per-action choice
    // narrowing in resolveHumanActionAndAdvance (pre-NOT-194 open actions have no such
    // evidence and still resolve through resume). Pure stale-base holds narrow to
    // sync_base (budget remaining) or retry_merge/close (budget spent) — see
    // mergeFailureResponseOptionsFor.
    const responseOptions = mergeFailureResponseOptionsFor(issue.id, workflowInstanceId, holdReason, holdEvidence);
    const action = createHumanAction({
      issueId: issue.id,
      workflowInstanceId,
      actionType: "policy_escalation",
      reason: holdReason,
      question: mergeFailureQuestionFor(holdReason, responseOptions),
      evidence: holdEvidence,
      responseOptions,
    });
    appendWorkflowEvent({
      issueId: issue.id,
      workflowInstanceId,
      workerSessionId: null,
      type: "human_action.requested",
      actorType: "system",
      stage: "needs_human",
      round: issue.currentRound,
      payload: { actionType: "policy_escalation", actionId: action.id, autoMergeFailed: true },
    });
    return {
      applied: true,
      issueStatus: "needs_human",
      nextWorkItemId: null,
      humanActionId: action.id,
      instanceCompleted: false,
      triggerReflect: false,
    };
  })();
}

/** Issues parked for undraft+merge (autoMerge approve *or* human final_review:complete)
 * that are not already being finalized in this process. Keyed by AUTO_MERGE_INTENT —
 * not `autoMerge` — so autoMerge-off human accepts still recover after a crash. */
export function listStrandedAutoMerges(): Issue[] {
  return listIssues("final_review").filter(
    (i) =>
      i.currentOwner === "system" &&
      i.currentIntent === AUTO_MERGE_INTENT &&
      !finalizeInflight.has(i.id)
  );
}

/**
 * Retries finalizeAutoMerge for every stranded park. Called from startup recovery and the
 * coordinator poll so a crash after approve cannot leave the issue silently half-done.
 */
export async function recoverStrandedAutoMerges(): Promise<{ finalized: string[]; errors: string[] }> {
  const finalized: string[] = [];
  const errors: string[] = [];
  // NOT-1543: submit every stranded park first, then await them together,
  // so same-repository siblings register in one burst and the per-repo
  // queue can evaluate them as one speculative batch instead of paying a
  // serial base-sync + CI cycle per recovered PR. Submission order (the
  // merge order) is the list order either way.
  const stranded = listStrandedAutoMerges();
  const settled = await Promise.allSettled(stranded.map((issue) => finalizeAutoMerge(issue.id)));
  settled.forEach((outcome, i) => {
    const issue = stranded[i]!;
    if (outcome.status === "fulfilled") {
      finalized.push(issue.id);
      if (outcome.value.triggerReflect) {
        void import("./reflect-trigger.js").then(({ triggerIssueReflect }) =>
          triggerIssueReflect(issue.id).catch(() => {})
        );
      }
    } else {
      errors.push(`${issue.id}: ${String(outcome.reason)}`);
      console.error("[coordinator] recoverStrandedAutoMerges", issue.id, outcome.reason);
    }
  });
  return { finalized, errors };
}
