// packages/server/src/coordinator/reviewer-effect.ts
//
// The real reviewer effect handler (NOT-62): detached-HEAD worktree at the pinned SHA →
// deck bind → spawn → parse the structured verdict → re-verify the PR is still at that
// SHA (stale check) → publish the review to GitHub → ReviewerOutcome. Registered via
// `registerEffectHandler("reviewer", ...)`.
//
// Unlike the developer effect, the reviewer never writes, pushes, or calls `gh` itself —
// it reads the pinned change locally and returns the verdict parsed by reviewer-result.ts.
// The coordinator provides checkout evidence, checks and prior findings. All
// publishing happens here, after the worker's session has already ended — the same
// "credentialed effect never runs inside the worker's own process" boundary NOT-61 used
// for push/PR-creation (see profile-snapshot.ts's `PermissionPolicy` doc comment).
//
// `ReviewerOutcome` (routing.ts, accepted in the NOT-59 kernel review) has no separate
// `timed_out` or `adapter_failure` kind the way `DeveloperOutcome` does — routing.ts's own
// doc comment for `session_failed` already covers "failed, timed out, or its worktree
// checkout failed," while `deck_failure` preserves explicit Agent Deck diagnostics and
// `publish_failed` covers re-verification / GitHub publication infrastructure. All three
// remain bounded infra failures; the split is for accurate operator-facing reasons.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { capacityAccountKey, githubCredentialChildEnv, isMetaClaudeCodeSession, parseProfileSnapshot, roleCeiling } from "@agent-dealer/shared";
import { runWithGithubCredential, type BoundGithubCredential } from "../adapters/credential-context.js";
import type { EffectContext } from "./effect-registry.js";
import { REVIEWER_NO_VERDICT_REASON, type ReviewerOutcome } from "./routing.js";
import { getTaskSnapshot } from "./commands.js";
import { classifySnapshotCriteria, listOperatorAttestations, operatorCriteriaForSnapshot } from "./operator-criteria.js";
import { blockingBasisSection, buildReviewerPrompt, frozenBlockersSection, redFirstGateApplies, REVIEWER_VERDICT_SCHEMA, reviewerVisualReviewRequirement, type ReviewerVisualReviewRequirement } from "./prompts.js";
import {
  cleanupStagedVisualArtifacts,
  collectStagedVisualInputFiles,
  effectiveReviewerVisualReviewRequirement,
  evidenceAssessmentRecordsVisualNotRun,
  persistVisualReviewHold,
  persistVisualReviewJudged,
  republishAuthoritativeVisualReviewRecord,
  resolveReviewerVisualEvidence,
  resolveTackVisualEvidence,
  stageDeveloperVisualQaScreenshots,
  toReviewerVisualEvidenceInput,
  toTackVisualPromptInput,
  repositoryHasWebSurface,
  visualPairFromNames,
  type ResolvedReviewerVisualEvidence,
  type VisualEvidenceFetcher,
} from "./reviewer-visual-evidence.js";
import { readLatestVisualQa } from "./visual-qa.js";
import { readRedFirstProof } from "./red-first.js";
import { guidanceForNextSession } from "./guidance.js";
import { reviewerSessionLogPath, type ReviewerSpawn, type ReviewerSpawnInput } from "./spawn.js";
import {
  isRunnerUnschedulableError,
  isRunnerSetupFailureCode,
  isSelfContainedRunnerJob,
  reviewerSpawnDispatcher,
  runnerFailureDiagnostic,
  runnerUnschedulableReason,
} from "./runner-spawn.js";
import { redactSensitive } from "./operator-redact.js";
import {
  demoteUnsupportedBlockingFindings,
  incompleteReviewReason,
  parseReviewerResult,
  normalizeReviewerResult,
  REVIEWER_CONTRADICTORY_VERDICT_REASON,
  validateFrozenReview,
  ReviewerResult as ReviewerResultSchema,
  type BlockingBasisContext,
  type FrozenBlocker,
  type ReviewerResult,
  type ReviewerVerdict,
} from "./reviewer-result.js";
import { frozenStateFromEvents } from "./review-freeze.js";
import { renderReviewScopeDisclosure } from "./review-scope.js";
import {
  createRoleWorktree,
  safeRemoveWorktree,
  isWorktreeClean,
  listChangedFiles,
  mergeBase,
  fetchRef,
  diffShortstat,
} from "../adapters/git-worktree.js";
import {
  ensureIssueRepoCheckout,
  roleWorktreePathForResolution,
  resolveCheckoutBaseBranch,
} from "../adapters/managed-repo.js";
import { GithubCredentialError, githubAdapterForRepo, pollPrChecksDetailed, realGithubAdapter, type GithubAdapter, type ReviewEvent } from "../adapters/github.js";
import {
  getOrAssignSessionCorrelationId,
  getWorkerSession,
  mergeSessionMetadata,
  patchRunningSession,
  REVIEWER_NO_VERDICT_AT_METADATA_KEY,
  REVIEWER_VERDICT_AT_METADATA_KEY,
} from "../repository/worker-sessions.js";
import { sessionIdleTimeoutMs } from "./session-timeouts.js";
import { getWorkItem } from "../repository/work-items.js";
import { listWorkflowEventsForIssue } from "../repository/workflow-events.js";
import { listFindingsForIssue } from "../repository/findings.js";
import { createIssueArtifact, latestIssueArtifact } from "../repository/artifacts.js";
import { recordUsageEvent } from "../repository/usage-events.js";
import { extractSpawnUsage } from "./usage.js";
import { classifyRunnerLogFailure } from "./failure-reason.js";
import { emitAgentCompleted, emitAgentStarted } from "./agent-boundaries.js";
import { recordRunnerReportedUsageCap, recordUsageCapFromLog } from "../runners/usage-cap.js";
import { currentAccountKey } from "../capacity/account-identity.js";
import { recordClaudeCapacityFromLog } from "../capacity/claude-events.js";
import {
  emitSessionMilestone,
  setLiveIntent,
  shortWorktreePath,
  flushSessionActivity,
  taskBriefIsComplete,
} from "./session-progress.js";
import { syncIssueBaseBranch } from "./sync-issue-base-branch.js";
import {
  claimReviewPublication,
  getReviewPublication,
  reclaimFailedReviewPublication,
  recordReviewPublished,
  recordReviewPublishFailed,
  type ReviewPublicationRow,
} from "../repository/review-publications.js";

const num = (name: string, dflt: number): number => Number(process.env[name] ?? dflt);

export const reviewerEffectConfig = {
  get sessionTimeoutMs(): number {
    return sessionIdleTimeoutMs() ?? 0;
  },
  /** How long a loser waits for an in-flight claimant before giving up as `publish_failed`. */
  get publicationWaitAttempts(): number {
    return num("REVIEWER_PUBLISH_WAIT_ATTEMPTS", 5);
  },
  get publicationWaitIntervalMs(): number {
    return num("REVIEWER_PUBLISH_WAIT_INTERVAL_MS", 200);
  },
  /** NOT-1403: bounds for the pre-review draft→ready checks wait (same knobs/defaults as the developer poll). */
  get checksPollTimeoutMs(): number {
    return num("CHECKS_POLL_TIMEOUT_MS", 10 * 60_000);
  },
  get checksPollIntervalMs(): number {
    return num("CHECKS_POLL_INTERVAL_MS", 15_000);
  },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type PublicationClaim = { owns: true } | { owns: false; row: ReviewPublicationRow | null };

/**
 * Serializes entry into the actual `gh pr review` call across overlapping attempts on
 * the same work item (round 2/3): a read-only "does a review already exist" lookup
 * alone is a check-then-publish race two such attempts could both pass before either
 * has published. Gated on `leaseToken` (round 4) — only whoever currently holds the
 * work item's one lease token can ever win or reclaim this claim, so a zombie whose
 * lease has already been reclaimed can never win it out from under the actual current
 * holder no matter how the two attempts' wall-clock timing falls (see the module doc
 * on `repository/review-publications.ts`). This loops because a loser may find the
 * winner still `claimed` (in flight) rather than settled yet — it waits, bounded,
 * rather than guessing; if the winner instead already failed, this attempt safely
 * reclaims and becomes the new winner itself.
 */
async function acquireOrAwaitPublication(workItemId: string, leaseToken: string): Promise<PublicationClaim> {
  for (let attempt = 0; attempt < reviewerEffectConfig.publicationWaitAttempts; attempt++) {
    if (claimReviewPublication(workItemId, leaseToken)) return { owns: true };
    const row = getReviewPublication(workItemId);
    if (row?.state === "published") return { owns: false, row };
    if (row?.state === "failed") {
      if (reclaimFailedReviewPublication(workItemId, leaseToken)) return { owns: true };
      continue; // someone else reclaimed it in the same instant — loop and re-check
    }
    // row is null (raced right at the insert boundary) or still 'claimed' (in flight).
    await sleep(reviewerEffectConfig.publicationWaitIntervalMs);
  }
  return { owns: false, row: getReviewPublication(workItemId) };
}

export interface ReviewerEffectDeps {
  listChangedFiles?: typeof listChangedFiles;
  diffShortstat?: typeof diffShortstat;
  spawn: ReviewerSpawn;
  github: GithubAdapter;
  /** Test-only seam: fake Visual run lookup + artifact downloads so tests stage
   * fixture files without a reachable GitHub. Defaults to the `github`
   * adapter's NOT-384 methods. */
  visualEvidenceFetcher?: VisualEvidenceFetcher | null;
}

// Production review uses Runner only.
const defaultDeps: ReviewerEffectDeps = { spawn: reviewerSpawnDispatcher, github: realGithubAdapter };

const EVENT_FOR_VERDICT: Record<ReviewerVerdict, ReviewEvent> = {
  approved: "APPROVE",
  changes_requested: "REQUEST_CHANGES",
  escalated: "COMMENT",
};

/** Best-effort: the worker never writes, so a non-clean checkout here is unexpected, not valuable work. */
async function bestEffortRemove(repo: string, worktreePath: string): Promise<void> {
  try {
    // NOT-384: staged visual evidence goes first, so no residue survives the
    // attempt even when the worktree removal below fails.
    cleanupStagedVisualArtifacts(worktreePath);
  } catch {
    // same courtesy as below — staging cleanup must never fail the attempt
  }
  try {
    await safeRemoveWorktree({ repo, path: worktreePath, role: "reviewer" });
  } catch {
    // leave it for crash-recovery inspection — cleanup is a courtesy, not part of the contract
  }
}

function readImplementationConclusion(issueId: string): string | null {
  const artifact = latestIssueArtifact(issueId, "implementation_conclusion");
  if (!artifact?.contentJson) return null;
  try {
    return (JSON.parse(artifact.contentJson) as { text?: string }).text ?? null;
  } catch {
    return null;
  }
}

function readChecksSummary(issueId: string, pinnedHeadSha: string): string | null {
  const artifact = latestIssueArtifact(issueId, "checks_evidence");
  if (!artifact?.contentJson) return null;
  try {
    const data = JSON.parse(artifact.contentJson) as { snapshot?: string; headSha?: string; baseWorkflowCount?: unknown };
    if (!data.snapshot) return null;
    // NOT-1403 repair (round 4): the pin is REQUIRED, not optional — the
    // caller always passes the reviewed head, and evidence must match it
    // by exact `headSha`. Evidence recorded for any other head — or with
    // no head pin at all (a legacy/malformed artifact such as a bare
    // `{snapshot: "success"}`) — is stale/unproven for this head: discard
    // it rather than presenting another commit's (or no commit's) checks
    // as this head's CI. This holds on every path that reaches the prompt,
    // including an already-ready PR whose pre-review gate waved through
    // on recorded evidence: only an exact pin is ever presented.
    // The post-spawn stale check still guards the verdict itself; this
    // guard is about what the prompt claims before the reviewer runs.
    if (!pinnedHeadSha || data.headSha !== pinnedHeadSha) return null;
    const label = `${data.snapshot}${data.headSha ? ` (at ${data.headSha.slice(0, 8)})` : ""}`;
    // NOT-1106/NOT-1403: a skipped snapshot never ran CI — say so plainly so
    // the reviewer does not read it as green, and never as [ci] evidence.
    // (Promotion before review normally replaces it with the ready-head run.)
    if (data.snapshot === "skipped")
      return `${label} — CI did not run on this head; a skipped check never satisfies [ci] criteria`;
    // NOT-1825: a `none` snapshot produced by the zero-workflow completion
    // (confirmed empty workflow list on the trusted base) is complete
    // evidence that no checks can run — say exactly that, rather than a
    // bare "none" the reviewer could read as missing evidence.
    if (data.snapshot === "none" && data.baseWorkflowCount === 0)
      return `${label} — checks complete with none: zero workflows on the trusted base, so no checks ran on this head`;
    return label;
  } catch {
    return null;
  }
}

/**
 * NOT-575: the PR's live body for the reviewer prompt. Null without a PR
 * number, without the adapter read, or on any lookup failure — every one of
 * those renders no section rather than failing the review.
 */
export async function readPrBodyForReview(
  github: GithubAdapter,
  cwd: string,
  prNumber: number | null
): Promise<string | null> {
  if (prNumber == null || !github.prBody) return null;
  try {
    return await github.prBody({ cwd, number: prNumber });
  } catch {
    return null;
  }
}

/**
 * NOT-1403: terminal (`success`/`failure`) checks evidence recorded for the
 * pinned head, or null when absent, stale (another head), or non-terminal
 * (skipped/none). Mirrors {@link readChecksSummary}'s head pin. This is the
 * ONE evidence predicate: review proceeds on recorded evidence only when
 * the snapshot is terminal AND `headSha` equals the reviewed SHA; skipped,
 * none, absent, or stale evidence always falls through to the poll.
 */
function terminalChecksSnapshotForHead(issueId: string, pinnedHeadSha: string): "success" | "failure" | null {
  const artifact = latestIssueArtifact(issueId, "checks_evidence");
  if (!artifact?.contentJson) return null;
  try {
    const data = JSON.parse(artifact.contentJson) as { snapshot?: string; headSha?: string };
    // NOT-1403 repair: unpinned evidence (a legacy/malformed artifact with no
    // headSha) proves nothing about the reviewed head — only an exact pin
    // counts, so absent/mismatched pins read as no terminal evidence.
    if (data.headSha !== pinnedHeadSha) return null;
    return data.snapshot === "success" || data.snapshot === "failure" ? data.snapshot : null;
  } catch {
    return null;
  }
}

/** NOT-311-shaped anchor carried in a deferred item's payload: when present, this attempt is resuming a CI wait. */
function checksWaitStartedAtFromPayload(payloadJson: string | null): string | null {
  if (!payloadJson) return null;
  try {
    const v = (JSON.parse(payloadJson) as { checksWaitStartedAt?: unknown }).checksWaitStartedAt;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

/**
 * NOT-1890: the persisted phase anchors of a prior `checks_pending` deferral
 * (`checksQueuedSince` / `checksRunningSince`), so the queued and running
 * clocks span re-polls instead of restarting at each poll — mirrors
 * developer-effect.ts's helper of the same name.
 */
function checksWaitAnchorsFromPayload(payloadJson: string | null): {
  queuedSince: string | null;
  runningSince: string | null;
} {
  const none = { queuedSince: null, runningSince: null };
  if (!payloadJson) return none;
  try {
    const v = JSON.parse(payloadJson) as { checksQueuedSince?: unknown; checksRunningSince?: unknown };
    return {
      queuedSince: typeof v.checksQueuedSince === "string" && v.checksQueuedSince ? v.checksQueuedSince : null,
      runningSince: typeof v.checksRunningSince === "string" && v.checksRunningSince ? v.checksRunningSince : null,
    };
  } catch {
    return none;
  }
}

/**
 * NOT-1403: backstop promotion before final review. The developer poll
 * normally promotes an existing draft at publish; a draft that still reaches
 * review (a head pushed by a repair/sync path, a PR re-drafted by hand, an
 * issue parked in `reviewing` across an upgrade) is marked ready here — by
 * the coordinator, never by asking a human — and the ready-head checks are
 * waited out before visual evidence resolves and the prompt is built, so
 * the reviewer and the `[ci]` criteria judge real CI for the pinned head.
 *
 * Fail-closed once the promotion path is engaged (an adapter with
 * `markPrReady`, or a resumed `checks_pending` deferral whose payload
 * carries `checksWaitStartedAt`): a failed ready operation, a poll read
 * failure, a timeout/abort, or a poll that never leaves the stale skipped
 * snapshot returns `wait` — the caller defers the reviewer item
 * (`checks_pending`, backoff + the normal CI-wait ceiling) instead of
 * spawning final review on old or absent evidence. The deferred retry
 * re-enters here with the PR already ready and re-polls. A completed poll
 * (success or failure) is persisted as fresh `checks_evidence` pinned to
 * the reviewed head, replacing the stale one, and only then proceeds.
 * NOT-1825: a `none` poll (or timeout with last snapshot `none`) on a base
 * whose trusted workflow scan confirms ZERO workflow files likewise
 * completes — persisted as pinned `none` evidence — while workflows that
 * exist without a `pull_request` trigger still wait, with that evidenced
 * cause in the wait reason.
 *
 * Not engaged (proceeds exactly as before): no PR number, a PR whose head
 * already moved (the post-spawn stale check owns that outcome), an
 * already-ready PR with no wait to resume whose recorded evidence is
 * terminal (`success`/`failure`) and pinned by exact headSha to the
 * reviewed head, an unreadable PR with terminal
 * evidence already recorded for this head (the post-spawn re-verification
 * owns publication), and a draft on a legacy adapter without `markPrReady`
 * at all (the production adapter always has it; such a draft proceeds
 * exactly as before). An already-ready PR whose latest evidence is absent,
 * mismatched, unpinned (legacy), or non-terminal (a pinned `skipped`/`none`
 * snapshot never ran CI) falls through to the ready-head poll:
 * unpinned or non-terminal evidence never reaches the reviewer prompt as
 * this head's CI evidence.
 */
type ReadyHeadChecksGate =
  | { action: "proceed"; promoted: boolean }
  | {
      action: "wait";
      reason: string;
      prNumber: number;
      waitStartedAt: string;
      /** NOT-1890: pending phase/anchor when the poll timed out on pending checks. */
      pendingPhase?: "queued_for_runner" | "running";
      pendingSince?: string;
    };

async function awaitReadyHeadChecksForReview(opts: {
  github: GithubAdapter;
  cwd: string;
  prNumber: number | null;
  headSha: string;
  baseBranch: string;
  issueId: string;
  sessionId: string;
  signal?: AbortSignal;
  resumeWaitStartedAt: string | null;
  /** NOT-1890: persisted phase anchors of the wait being resumed (if any). */
  resumePhaseAnchors?: { queuedSince: string | null; runningSince: string | null };
}): Promise<ReadyHeadChecksGate> {
  const waitStartedAt = opts.resumeWaitStartedAt ?? new Date().toISOString();
  if (opts.prNumber == null) return { action: "proceed", promoted: false };
  const prNumber = opts.prNumber;
  const wait = (reason: string): Extract<ReadyHeadChecksGate, { action: "wait" }> => ({
    action: "wait",
    reason,
    prNumber,
    waitStartedAt,
  });
  const resumed = opts.resumeWaitStartedAt != null;

  let view: Awaited<ReturnType<GithubAdapter["viewPr"]>> = null;
  let viewFailed = false;
  try {
    view = await opts.github.viewPr({ cwd: opts.cwd, number: prNumber });
  } catch (err) {
    if (err instanceof GithubCredentialError) throw err;
    viewFailed = true;
  }
  // A moved head is the stale outcome's business, not a CI wait: the
  // reviewer is pinned to `headSha` locally and the post-spawn
  // re-verification reports the move (spawn wasted, verdict never
  // published) exactly as before this gate existed.
  if (view && view.headRefOid !== opts.headSha) return { action: "proceed", promoted: false };
  if (view && !view.isDraft && !resumed) {
    // Already ready: its developer-poll evidence stands only when terminal
    // (`success`/`failure`) and pinned by exact headSha to the reviewed
    // head. Absent/mismatched/unpinned (legacy) or non-terminal (pinned
    // `skipped`/`none`) evidence proves no completed CI run for this head —
    // fall through to the poll below, which persists fresh pinned evidence
    // before review proceeds.
    if (terminalChecksSnapshotForHead(opts.issueId, opts.headSha)) return { action: "proceed", promoted: false };
  }
  if ((viewFailed || !view) && !resumed) {
    // Unreadable PR: with terminal evidence for this head already recorded
    // the review can proceed and the post-spawn re-verification owns
    // publication failure; without it, there is no evidence a draft was
    // ever promoted to wait on — defer rather than guess.
    if (terminalChecksSnapshotForHead(opts.issueId, opts.headSha)) return { action: "proceed", promoted: false };
    return wait(`Waiting for CI (could not read PR #${prNumber} before review) - no attempt spent`);
  }

  let promoted = false;
  if (view?.isDraft) {
    if (!opts.github.markPrReady) {
      // Legacy adapter without the promotion method (never the production
      // adapter): the pre-NOT-1403 no-op, unless a prior deferral already
      // engaged the wait, in which case the poll below still runs.
      if (!resumed) return { action: "proceed", promoted: false };
    } else {
      try {
        await opts.github.markPrReady({ cwd: opts.cwd, number: prNumber });
        promoted = true;
      } catch (err) {
        if (err instanceof GithubCredentialError) throw err;
        const detail = err instanceof Error ? err.message : String(err);
        return wait(
          `Waiting for CI (could not mark draft PR #${prNumber} ready before review: ${detail.slice(0, 200)}) - no attempt spent`
        );
      }
    }
  }

  let poll: Awaited<ReturnType<typeof pollPrChecksDetailed>> | null = null;
  let pollError: string | null = null;
  try {
    poll = await pollPrChecksDetailed(opts.github, {
      cwd: opts.cwd,
      timeoutMs: reviewerEffectConfig.checksPollTimeoutMs,
      intervalMs: reviewerEffectConfig.checksPollIntervalMs,
      signal: opts.signal,
      number: prNumber,
      acceptSkipped: false,
    });
  } catch (err) {
    if (err instanceof GithubCredentialError) throw err;
    pollError = err instanceof Error ? err.message : String(err);
  }
  if (poll && (poll.result === "success" || poll.result === "failure")) {
    createIssueArtifact({
      issueId: opts.issueId,
      workerSessionId: opts.sessionId,
      kind: "checks_evidence",
      author: "system",
      content: { snapshot: poll.result, prNumber, headSha: opts.headSha },
    });
    return { action: "proceed", promoted };
  }
  if (pollError) {
    return wait(
      `Waiting for CI (ready-head checks could not be read for PR #${prNumber}: ${pollError.slice(0, 200)}) - no attempt spent`
    );
  }
  if (poll?.aborted) {
    return wait(`Waiting for CI (ready-head checks wait interrupted for PR #${prNumber}) - no attempt spent`);
  }
  // NOT-1825: a `none` rollup (poll-confirmed, or a timeout whose last
  // snapshot was `none`) on a base with a CONFIRMED EMPTY workflow list can
  // never gain checks — complete with none evidence pinned to this head
  // and start review on this first gate evaluation instead of deferring
  // to the policy cap. Workflows that exist but none trigger on
  // `pull_request` keep waiting (their cause is named in the wait reason,
  // which the cap escalation carries verbatim); a PR-triggering workflow
  // or an unknown/failed scan keeps today's generic last-snapshot wait.
  // `hasPullRequestWorkflow === false` alone never suffices here: it
  // covers both the empty list and the non-PR cases above.
  const noChecks =
    poll != null &&
    !poll.aborted &&
    (poll.result === "none" || (poll.result === "timeout" && poll.lastSnapshot === "none"));
  if (noChecks) {
    const baseRef = view?.baseRefName ?? opts.baseBranch;
    let scan: Awaited<ReturnType<NonNullable<GithubAdapter["baseWorkflowScan"]>>> = null;
    try {
      scan = (await opts.github.baseWorkflowScan?.({ cwd: opts.cwd, baseRef })) ?? null;
    } catch (err) {
      if (err instanceof GithubCredentialError) throw err;
      scan = null;
    }
    if (scan?.workflowCount === 0) {
      createIssueArtifact({
        issueId: opts.issueId,
        workerSessionId: opts.sessionId,
        kind: "checks_evidence",
        author: "system",
        content: { snapshot: "none", prNumber, headSha: opts.headSha, baseWorkflowCount: 0 },
      });
      return { action: "proceed", promoted };
    }
    if (scan && scan.workflowCount > 0 && !scan.hasPullRequestWorkflow) {
      return wait(
        `Waiting for CI (no checks can arrive for PR #${prNumber} at ${opts.headSha}: ` +
          `${scan.workflowCount} workflow(s) on base ${baseRef} exist but none trigger on pull_request; ` +
          `last snapshot: none) - no attempt spent`
      );
    }
  }
  const last = poll?.lastSnapshot ? ` (last snapshot: ${poll.lastSnapshot})` : "";
  // NOT-1890: a poll that timed out on pending checks reports whether they
  // started, so the shared deferral counts running time (or the queued bound)
  // instead of one wall clock from the first poll.
  if (poll?.result === "timeout" && poll.lastSnapshot === "pending" && !poll.aborted) {
    let detail: Awaited<ReturnType<NonNullable<GithubAdapter["checksPendingDetail"]>>> = null;
    try {
      detail =
        (await opts.github.checksPendingDetail?.({
          cwd: opts.cwd,
          number: prNumber,
          expectedHeadSha: opts.headSha,
        })) ?? null;
    } catch (err) {
      if (err instanceof GithubCredentialError) throw err;
      detail = null;
    }
    // NOT-1890 repair: when the running detail was observed — after the poll
    // finished. A poll can run up to CHECKS_POLL_TIMEOUT_MS and the job may
    // leave the runner queue near its end; anchoring at poll start would
    // charge that queued interval to the running ceiling.
    const detailObservedAt = new Date().toISOString();
    const anchors = opts.resumePhaseAnchors ?? { queuedSince: null, runningSince: null };
    if (detail?.phase === "queued_for_runner") {
      return {
        ...wait("Waiting for CI (queued for a runner) - no attempt spent"),
        pendingPhase: detail.phase,
        pendingSince: anchors.queuedSince ?? waitStartedAt,
      };
    }
    if (detail?.phase === "running") {
      // Running: GitHub's reported start wins; without one, the persisted
      // running anchor stands — or, when the wait was queued before, this
      // poll is the first running observation, so queue time is not
      // retro-counted as running (the resumed `waitStartedAt` is still the
      // original queued anchor and must never be reused here). The anchor is
      // the detail observation time, never the poll start (which would
      // charge in-poll queue time). That also covers a FIRST poll with no
      // persisted anchor at all (`waitStartedAt` there is just the gate-entry
      // time): the check may have left the queue near the end of a poll
      // lasting up to CHECKS_POLL_TIMEOUT_MS. A resumed wait whose
      // `waitStartedAt` exists but no phase anchor does (prior polls read as
      // unknown-phase) keeps that anchor: its pending time was proven, just
      // never proven queued.
      return {
        ...wait(`Waiting for CI (ready-head checks did not complete for PR #${prNumber}${last}) - no attempt spent`),
        pendingPhase: detail.phase,
        pendingSince:
          detail.startedAt ??
          anchors.runningSince ??
          (anchors.queuedSince || !resumed ? detailObservedAt : waitStartedAt),
      };
    }
  }
  return wait(`Waiting for CI (ready-head checks did not complete for PR #${prNumber}${last}) - no attempt spent`);
}

/**
 * Unique per queued reviewer work item — embedded in the published review body purely
 * as a human-readable audit trail back to the exact work item that produced it.
 * Duplicate-publication prevention itself is the `review_publications` DB claim
 * (`acquireOrAwaitPublication`), not this marker; round 3 moved that guarantee off a
 * GitHub-side lookup entirely (see `github.ts`'s `publishReview` doc comment).
 */
function reviewMarker(workItemId: string): string {
  return `<!-- agent-dealer:review:${workItemId} -->`;
}

function renderReviewBody(result: ReviewerResult, marker: string, changedFiles: readonly string[] = []): string {
  const lines = [
    `**Verdict:** ${result.verdict}`,
    ``,
    `**Acceptance criteria assessment**`,
    result.acceptanceCriteriaAssessment,
    ``,
    `**Evidence assessment**`,
    result.evidenceAssessment,
  ];
  // NOT-306: the exit-predicate verdict rides with the review when the task
  // carried an execution contract; legacy reviews simply omit the section.
  if (result.exitPredicateAssessment?.trim()) {
    lines.push(``, `**Exit predicate assessment**`, result.exitPredicateAssessment);
  }
  if (result.findings.length) {
    lines.push(``, `**Findings**`);
    for (const f of result.findings) {
      const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
      lines.push(`- [${f.severity}] ${f.title}${loc}: ${f.rationale}`);
    }
  }
  // NOT-1901: the frozen-set dispositions ride with the published review so
  // the original blockers' resolution evidence is visible on the PR.
  if (result.frozenDispositions?.length) {
    lines.push(``, `**Frozen blocker dispositions**`);
    for (const d of result.frozenDispositions) {
      lines.push(
        `- [${d.disposition}] ${d.fingerprint}: ${d.evidence}${d.failedBehavior ? ` Failed behavior: ${d.failedBehavior}` : ""}`
      );
    }
  }
  if (result.risks.length) {
    lines.push(``, `**Risks**`, ...result.risks.map((r) => `- ${r}`));
  }
  if (result.productScopeQuestion) {
    lines.push(``, `**Escalation — product scope question**`, result.productScopeQuestion);
  }
  // NOT-1779 follow-up: disclose the coordinator-known scope (in scope vs
  // generated/lock/vendored exempt). Disclosure only, never a gate.
  if (changedFiles.length) lines.push(``, ...renderReviewScopeDisclosure(changedFiles));
  lines.push(``, `_agent-dealer automated review (base ${result.baseSha.slice(0, 8)} → head ${result.headSha.slice(0, 8)})_`, marker);
  return lines.join("\n");
}

/**
 * NOT-1548: the one bounded verdict follow-up for a reviewer turn that
 * exited cleanly with no parseable JSON verdict (NOT-1545: Cursor ask-mode
 * reviewers calling `createPlanRequestQuery` and ending with prose). The
 * prompt asks only for the reviewer JSON verdict for the same pinned
 * `baseSha`/`headSha` — echoing them in the exact form the reviewer
 * contract and the SHA echo check use — and carries the first turn's
 * output (bounded tail) so a fresh one-shot turn can answer from the work
 * already done. Dealer's production spawn is a Runner job with no
 * same-session CLI resume on the wire, so the follow-up is a fresh turn
 * through the same spawn seam; it spends no infra attempt.
 */
export function buildReviewerVerdictFollowUpPrompt(opts: {
  baseSha: string;
  headSha: string;
  priorTranscript: string;
  /** NOT-1901: frozen set shown on the follow-up too (same schema, same set). */
  frozenBlockers?: readonly FrozenBlocker[] | null;
  lastReviewedSha?: string | null;
  /** NOT-1901: when set, this follow-up is the corrected-verdict request and names why the prior verdict was rejected. */
  correctionReason?: string;
  /** NOT-1939: citable frozen [agent] criteria + whether Dealer visual review is in force, so the follow-up turn traces blockers the same way. */
  agentCriteria?: readonly string[];
  visualReviewRequired?: boolean;
}): string {
  const prior = opts.priorTranscript.slice(-6000);
  const lines = [
    opts.correctionReason
      ? `Your previous review turn returned a contradictory verdict for this same revision: ${opts.correctionReason}. This is the one corrected-verdict request on the same head — do not re-review from scratch and do not create a plan. Return one valid corrected verdict based on the work you already did.`
      : `Your previous review turn ended without the required JSON verdict.`,
    `Do not re-review from scratch and do not create a plan. Based on the work you already did, end this turn with exactly one JSON verdict object for the same revision:`,
    ``,
    `Set "baseSha" to exactly "${opts.baseSha}" and "headSha" to exactly "${opts.headSha}".`,
    `The JSON object must match the reviewer verdict schema reused on every reviewer turn:`,
    REVIEWER_VERDICT_SCHEMA,
    `Reply with the JSON verdict only.`,
  ];
  if (opts.frozenBlockers?.length) {
    lines.push(``, ...frozenBlockersSection(opts.frozenBlockers, opts.lastReviewedSha));
  }
  // NOT-1939: same citable-criteria section as the initial/retry prompts.
  if (opts.agentCriteria !== undefined) {
    lines.push(``, ...blockingBasisSection(opts.agentCriteria, opts.visualReviewRequired === true));
  }
  lines.push(``, `## Your previous turn's output (bounded tail)`, prior);
  return lines.join("\n");
}

export async function runReviewerEffect(
  ctx: EffectContext,
  rawDeps: ReviewerEffectDeps = defaultDeps
): Promise<ReviewerOutcome> {
  const { issue } = ctx;
  // NOT-1933: resolve this issue's repository credential once, before any
  // session spend. A configured-but-unusable credential parks here, once,
  // naming the owner; a matched token binds every git/gh child below.
  let bound: BoundGithubCredential | undefined;
  try {
    const { env, tokenResolution, secretEnvNames } = githubCredentialChildEnv(issue.repo);
    if (tokenResolution && env) {
      bound = {
        env,
        token: tokenResolution.token,
        owner: tokenResolution.owner,
        pattern: tokenResolution.pattern,
        repoSlug: `${tokenResolution.owner}/${tokenResolution.repo}`,
        secretEnvNames: secretEnvNames ?? [],
      };
    }
  } catch (err) {
    if (err instanceof GithubCredentialError) {
      return { kind: "github_credential_failed", reason: err.message };
    }
    throw err;
  }
  const deps: ReviewerEffectDeps = { ...rawDeps, github: githubAdapterForRepo(rawDeps.github, issue.repo) };
  return runWithGithubCredential(bound, () => runReviewerEffectInner(ctx, deps));
}

async function runReviewerEffectInner(
  ctx: EffectContext,
  deps: ReviewerEffectDeps
): Promise<ReviewerOutcome> {
  const { issue, workItem, instance } = ctx;
  const sessionId = workItem.workerSessionId;
  if (!sessionId) return { kind: "session_failed" };
  const leaseToken = workItem.leaseToken;
  if (!leaseToken) return { kind: "session_failed" };

  const session = getWorkerSession(sessionId);
  const snapshot = parseProfileSnapshot(session?.profileSnapshotJson);
  // NOT-305: opaque per-session Deck correlation UUID, persisted before spawn and
  // carried as observability metadata in the materialized launch config below.
  const deckCorrelationId = session?.deckCorrelationId ?? getOrAssignSessionCorrelationId(sessionId);
  const taskSnapshot = getTaskSnapshot(issue);
  const runtime = snapshot?.runtime ?? "claude_code";
  const round = workItem.round;
  const stage = issue.status;

  const milestone = (
    type: Parameters<typeof emitSessionMilestone>[0]["type"],
    intent: string,
    payload?: unknown
  ) =>
    emitSessionMilestone({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      workerSessionId: sessionId,
      role: "reviewer",
      stage,
      round,
      type,
      intent,
      payload,
    });

  let payload: {
    inputSha?: string | null;
    /** NOT-1901: this attempt is the one corrected-verdict request after a contradictory verdict. */
    reviewerCorrectedVerdict?: boolean;
    /** NOT-1302: recovery resume of a succeeded Runner job — adopt, don't resubmit. */
    runnerResume?: { jobId: string; cursor?: number | null; priorLogPath?: string | null; sawQueued?: boolean } | null;
  } = {};
  try {
    if (workItem.payloadJson) payload = JSON.parse(workItem.payloadJson);
  } catch {
    payload = {};
  }
  // A reviewer work item is always enqueued with an atHeadSha (commands.ts) — the live
  // issue.headSha fallback only covers a legacy item queued before that was carried.
  const headSha = payload.inputSha ?? issue.headSha;
  if (!headSha) return { kind: "session_failed" };

  let worktreePath: string;
  let result: ReviewerResult;
  let repoPath: string;
  let baseBranch: string;
  // NOT-1087 operator round: this attempt's evidence resolution, lifted out
  // of the try below so the post-publication hold reconciliation (which runs
  // only after publication ownership is resolved) can read the pair this
  // attempt actually staged.
  let baseSha = "";
  // NOT-1779 follow-up: the coordinator-listed changed paths, kept for the
  // review-body scope disclosure (in scope / exempt) at publication.
  let reviewChangedFiles: readonly string[] = [];
  let resolvedVisualEvidence: ResolvedReviewerVisualEvidence | undefined;
  // NOT-1578: supplemental Tack ci.yml bundle resolution for this attempt
  // (separate from the legacy gate above; never holds or releases it).
  let resolvedTackVisualEvidence: Awaited<ReturnType<typeof resolveTackVisualEvidence>> | undefined;
  let developerVisualScreenshots: ReturnType<typeof stageDeveloperVisualQaScreenshots> | undefined;
  let visualReview: ReviewerVisualReviewRequirement | undefined;
  let repoHasWebSurface: boolean | undefined;
  // NOT-1087 repair round 3 + operator round: an approved required review
  // must have BOTH the desktop/375 pair actually available at this head AND
  // a recorded judgment of it. The prompt forbids a visual pass without
  // both; this persists the operator hold when either half is missing, and
  // the judged counterpart when both hold — but ONLY for the authoritative
  // published result (called from the claim-owning path after publish, never
  // from a losing attempt, whose own evidence must not overwrite the
  // winner's record as latest; see the loser branch below).
  const reconcileVisualReviewForPublished = (published: ReviewerResult): void => {
    if (!visualReview?.required || published.verdict !== "approved" || !resolvedVisualEvidence) return;
    // NOT-1404: a `not_applicable` resolution (head touches no UI files, or
    // the repository has no Visual workflow) never holds for screenshots —
    // persisting the pair hold here would resurrect the false gate the
    // resolution just released.
    if (resolvedVisualEvidence.state === "not_applicable") return;
    const pair = visualPairFromNames([
      ...(resolvedVisualEvidence.files?.["ui-screenshots"]?.files ?? []),
      ...(developerVisualScreenshots?.files ?? []),
    ]);
    const pairComplete = pair.hasDesktop && pair.has375;
    const explicitlyNotRun = evidenceAssessmentRecordsVisualNotRun(published.evidenceAssessment);
    const base = {
      issueId: issue.id,
      workerSessionId: sessionId,
      headSha,
      baseSha,
      runId: resolvedVisualEvidence.runId,
      artifactNames: resolvedVisualEvidence.artifactNames,
      hasDesktopScreenshot: pair.hasDesktop,
      has375Screenshot: pair.has375,
    };
    if (!pairComplete || explicitlyNotRun) {
      persistVisualReviewHold({
        ...base,
        reason: explicitlyNotRun
          ? "reviewer approved but recorded `visual QA: not run` for the required desktop/375 review — the pair was not judged"
          : `required desktop/375 pair was not actually available at this head (available widths: ${pair.widths.join(", ") || "none"} — the 390px CI shot never counts as 375px)`,
      });
    } else {
      persistVisualReviewJudged(base);
    }
  };
  try {
    const checkout = await ensureIssueRepoCheckout(issue.repo);
    repoPath = checkout.repoPath;
    baseBranch = resolveCheckoutBaseBranch(issue.baseBranch, checkout);
    syncIssueBaseBranch(issue, baseBranch);
    const worktree = await createRoleWorktree({
      repo: repoPath,
      role: "reviewer",
      sessionId,
      ref: headSha,
      worktreePath: roleWorktreePathForResolution(checkout, sessionId, "reviewer"),
    });
    worktreePath = worktree.path;
    patchRunningSession(sessionId, { worktreePath });
    milestone("worktree.ready", `Reviewer · worktree ready (round ${round})`, {
      worktreePath: shortWorktreePath(worktreePath),
      headSha: headSha.slice(0, 8),
    });

    // One resolution, two consumers: the materialized MCP config's tool surface below and
    // the spawn args' tool surface further down. They were resolved separately and had to
    // agree by inspection — the exact shape this stack exists to remove (NOT-134 review).
    const policy = snapshot?.permissionPolicy ?? roleCeiling("reviewer");

    if (!snapshot?.deckId) {
      await bestEffortRemove(repoPath, worktreePath);
      return {
        kind: "deck_failure",
        reason: "Agent profile has no Agent Deck — workers never start without one",
      };
    }
    // NOT-1392 / NOT-1393: no coordinator-side deck setup on the Runner path —
    // the same as the developer. The Runner job carries the assigned deck
    // (the profile's deckId) and the worker binds it through the local MCP
    // header; Agent Deck 4.0.0 retired per-run grants, so there is no grant
    // mint, preflight, per-attempt MCP config, or grant cleanup here. The
    // reviewer asserts the fixed binding in-session (get_bound_deck ID check).
    milestone("deck.connected", `Reviewer · deck connected (round ${round})`, {
      deckId: snapshot.deckId,
    });

    if (taskBriefIsComplete(taskSnapshot)) {
      milestone("brief.resolved", `Reviewer · brief ready (Task/AC complete)`, {
        resolution: "task_complete",
      });
    } else {
      milestone("brief.resolved", `Reviewer · brief via Agent Deck`, {
        resolution: "deferred_to_agent",
      });
    }

    // Recomputed here rather than trusted off `issue.baseSha`: a retry_reviewer_at_new_head
    // round only re-patches `headSha` (commands.ts's applyReviewer), so the issue's stored
    // baseSha could describe a different head than the one this session is pinned to.
    await fetchRef(worktreePath, baseBranch);
    baseSha = await mergeBase({ repo: worktreePath, base: `origin/${baseBranch}`, head: headSha });
    const pair = { worktreePath, baseSha, headSha };
    let changedFiles: string[];
    let shortstat: string;
    try {
      changedFiles = await (deps.listChangedFiles ?? listChangedFiles)(pair);
      shortstat = await (deps.diffShortstat ?? diffShortstat)(pair);
      reviewChangedFiles = changedFiles;
    } catch (err) {
      await bestEffortRemove(repoPath, worktreePath);
      const message = err instanceof Error ? err.message : String(err);
      return { kind: "session_failed", reason: `reviewer change set could not be computed: ${message}` };
    }
    // NOT-1087 repair round 3: the raw visual-review requirement is computed
    // here (changed files plus the screenshots-mention trigger) and handed
    // to evidence resolution. NOT-1404 repair round 2: that raw requirement
    // is preliminary — immediately after resolution it is gated by the
    // resolution's applicability result (`effectiveReviewerVisualReview-
    // Requirement`: UI files changed AND a Visual workflow present), and the
    // gated value is the one shared by the reviewer prompt below and both
    // post-publication reconciliations, so a released head (`not_applicable`)
    // never receives mandatory desktop/375 instructions even when its
    // criteria mention screenshots.
    // The verified developer receipt's shot names/viewports count toward the
    // pair alongside CI captures (its copies are staged after CI staging).
    // NOT-1403: a draft that reaches review is promoted and its ready-head
    // checks waited out BEFORE visual evidence resolves (a ready-triggered
    // Visual run is then visible to resolution) and before the prompt is
    // built, so final review receives completed checks for the pinned head.
    // Repair round: once that promotion/wait path is engaged, an incomplete
    // ready-head poll (skipped/timeout/abort/read failure/failed ready)
    // defers this reviewer item as `checks_pending` — final review never
    // spawns on stale or absent evidence, and no attempt is spent. The
    // deferred retry re-enters here via the payload's `checksWaitStartedAt`
    // anchor and re-polls the now-ready PR.
    const readyHeadGate = await awaitReadyHeadChecksForReview({
      github: deps.github,
      cwd: worktreePath,
      prNumber: issue.prNumber,
      headSha,
      baseBranch,
      issueId: issue.id,
      sessionId,
      signal: ctx.signal,
      resumeWaitStartedAt: checksWaitStartedAtFromPayload(workItem.payloadJson),
      resumePhaseAnchors: checksWaitAnchorsFromPayload(workItem.payloadJson),
    });
    if (readyHeadGate.action === "wait") {
      await bestEffortRemove(repoPath, worktreePath);
      return {
        kind: "checks_pending",
        reason: readyHeadGate.reason,
        branch: issue.branch ?? `issue-${issue.id}`,
        prNumber: readyHeadGate.prNumber,
        headSha,
        waitStartedAt: readyHeadGate.waitStartedAt,
        ...(readyHeadGate.pendingPhase ? { pendingPhase: readyHeadGate.pendingPhase } : {}),
        ...(readyHeadGate.pendingSince ? { pendingSince: readyHeadGate.pendingSince } : {}),
      };
    }
    if (readyHeadGate.promoted) {
      milestone("checks.started", `Reviewer · marked draft PR ready; waiting on ready-head checks (round ${round})`, {
        prNumber: issue.prNumber,
        headSha: headSha.slice(0, 8),
        promotedFromDraft: true,
      });
    }
    const visualQaRecordEarly = readLatestVisualQa(issue.id);
    // A conventional entry name alone (`src/index.js`) requires visual review
    // only when the checked-out repository has a web/visual surface.
    repoHasWebSurface = repositoryHasWebSurface(worktreePath);
    visualReview = reviewerVisualReviewRequirement({
      acceptanceCriteria: taskSnapshot.acceptanceCriteria,
      changedFiles,
      repoHasWebSurface,
    });
    const developerScreenshotNames =
      visualQaRecordEarly?.kind === "receipt" &&
      visualQaRecordEarly.content.status === "verified" &&
      visualQaRecordEarly.content.headSha?.trim().toLowerCase() === headSha.trim().toLowerCase()
        ? [
            ...visualQaRecordEarly.content.screenshots.map((s) => s.fileName),
            ...visualQaRecordEarly.content.viewports,
          ]
        : [];
    resolvedVisualEvidence = await resolveReviewerVisualEvidence({
      issueId: issue.id,
      workerSessionId: sessionId,
      worktreePath,
      baseSha,
      headSha,
      changedFiles,
      github: deps.github,
      fetcher: deps.visualEvidenceFetcher ?? null,
      visualReviewRequired: visualReview.required,
      repoHasWebSurface,
      additionalScreenshotNames: developerScreenshotNames,
    });
    // NOT-1404 repair round 2: replace the raw requirement with the effective
    // one from this resolution (see the compute-site comment above). Every
    // later consumer reads `visualReview` — the prompt input, the winner
    // reconciliation, and the loser republish check — so all three agree
    // with the merge gate by construction.
    if (visualReview) {
      visualReview = effectiveReviewerVisualReviewRequirement(visualReview, resolvedVisualEvidence);
    }
    const visualEvidence = toReviewerVisualEvidenceInput(resolvedVisualEvidence);
    // NOT-1578: supplemental Tack exact-head bundle from ci.yml (no
    // visual.yml in Tack). Resolved AFTER the legacy staging above (its
    // staging would wipe the shared staging root), scoped to the PR repo
    // (`issue.repo`), and kept entirely separate from the legacy 375px gate:
    // it never holds, releases, or satisfies that gate. Never throws.
    resolvedTackVisualEvidence = await resolveTackVisualEvidence({
      issueId: issue.id,
      workerSessionId: sessionId,
      worktreePath,
      baseSha,
      headSha,
      changedFiles,
      expectedRepo: issue.repo,
      github: deps.github,
      fetcher: deps.visualEvidenceFetcher ?? null,
    });
    const tackVisualEvidence = toTackVisualPromptInput(resolvedTackVisualEvidence);

    const openFindings = listFindingsForIssue(issue.id).filter(
      (f) => f.status === "open" || f.status === "recurring"
    );
    // NOT-1901: recover the frozen first-blocking set from this instance's
    // persisted reviews — identical after a restart or a reviewer change,
    // and untouched by any invalid response (never persisted as a review).
    // NOT-1939: the blocking-basis context (frozen criteria classified from
    // the snapshot + the EFFECTIVE visual requirement above) demotes
    // untraced evidence requests before the freeze and before validation.
    const classifiedCriteria = classifySnapshotCriteria(taskSnapshot);
    const blockingBasis: BlockingBasisContext = {
      ...classifiedCriteria,
      visualReviewRequired: visualReview?.required === true,
      redFirstGate: redFirstGateApplies(taskSnapshot.executionContract),
      ciGateRequired: classifiedCriteria.ciCriteria.length > 0,
    };
    const frozenState = frozenStateFromEvents(listWorkflowEventsForIssue(issue.id), instance.id, blockingBasis);
    const guidance = guidanceForNextSession(issue.id, sessionId);
    // NOT-314: the frozen snapshot's operator criteria — the reviewer must not
    // treat missing operator evidence as a defect (Dealer gates the merge), but
    // the probe and doc must exist. Rendered only when non-empty.
    // NOT-575: the same union the gate uses (AC text + structured contract).
    const operatorCriteria = operatorCriteriaForSnapshot(taskSnapshot);
    // NOT-381: the latest coordinator-validated visual receipt (or loud
    // rejection), SHA-checked against the pinned head inside the prompt section.
    const visualQaRecord = readLatestVisualQa(issue.id);
    // NOT-1087: stage read-only copies of the verified head-bound developer
    // screenshots inside this worktree (existing `.agent-dealer-visual`
    // staging, after CI staging above) so the reviewer can open the actual
    // images — Dealer blobs and PR-body links are unreachable in the sandbox.
    // Best-effort: staging nothing (stale/unavailable receipt, unreadable
    // blobs) never fails the review; the prompt's missing-evidence path applies.
    developerVisualScreenshots = stageDeveloperVisualQaScreenshots({
      worktreePath,
      record: visualQaRecord,
      pinnedHeadSha: headSha,
    });
    // Self-contained reviewer (NOT-1452): the job may run on any node, where
    // this coordinator worktree and its staged copies do not exist — and the
    // prompt guard rejects its absolute paths. Instead the staged CI +
    // developer screenshots travel with the job as inputFiles, materialize
    // under the reviewer's own checkout at repo-relative paths, and the
    // prompt names those relative paths. Non-self-contained reviews keep
    // the absolute staged paths (and the coordinator-local staged files).
    const reviewerSelfContained = isSelfContainedRunnerJob({
      role: "reviewer",
      repo: issue.repo,
      baseSha: headSha,
      runtime,
    });
    const visualInputFiles = reviewerSelfContained
      ? collectStagedVisualInputFiles({
          worktreePath,
          staged: resolvedVisualEvidence?.staged ?? null,
          developerScreenshots: developerVisualScreenshots ?? null,
          tackVisual: resolvedTackVisualEvidence?.staged ?? null,
        })
      : [];
    // NOT-575: the PR's live body and recorded operator attestations — best
    // effort, never failing the review. A lookup failure (or an adapter
    // without the read) yields no section, and the reviewer judges without
    // it; a missing body is never evidence of anything.
    const prBody = await readPrBodyForReview(deps.github, worktreePath, issue.prNumber);
    const operatorAttestations = listOperatorAttestations(issue.id);
    // NOT-1251: the latest NOT-1250 `red_first_proof` artifact (canonical
    // reader; absent/unusable reads as its state). When its recorded head
    // differs from the reviewed head, compute the recorded..reviewed changed
    // files here (`listChangedFiles` — both sides of renames/deletions, so a
    // listed test file renamed away after recording still reads as changed).
    // A failed diff (recorded SHA unavailable in this worktree) reads as
    // null so the prompt renders the proof unverifiable, never acceptable.
    const redFirstProof = readRedFirstProof(issue.id);
    let redFirstProofChangedSinceRecorded: string[] | null | undefined;
    if (
      redFirstGateApplies(taskSnapshot.executionContract) &&
      redFirstProof?.state === "present" &&
      redFirstProof.headSha &&
      redFirstProof.headSha.trim().toLowerCase() !== headSha.trim().toLowerCase()
    ) {
      redFirstProofChangedSinceRecorded = await listChangedFiles({
        worktreePath,
        baseSha: redFirstProof.headSha,
        headSha,
      }).catch(() => null);
    }
    const prompt = buildReviewerPrompt({
      taskSnapshot,
      round: workItem.round,
      baseSha,
      headSha,
      shortstat,
      implementationConclusion: readImplementationConclusion(issue.id),
      checksSummary: readChecksSummary(issue.id, headSha),
      findings: openFindings.length ? openFindings : undefined,
      worktreePath,
      deckId: snapshot?.deckId ?? null,
      guidance: guidance.length ? guidance : undefined,
      operatorCriteria: operatorCriteria.length > 0 ? operatorCriteria : undefined,
      visualEvidence,
      // NOT-1578: supplemental Tack ci.yml bundle (separate from the legacy
      // 375px gate); undefined for not_applicable heads.
      tackVisualEvidence,
      // NOT-1404 repair round 2: the effective (applicability-gated)
      // requirement, not the raw trigger — a `not_applicable` head gets no
      // mandatory desktop/375 section or Visual-review verdict gate.
      visualReviewRequirement: visualReview,
      changedFiles,
      repoHasWebSurface,
      developerVisualScreenshots,
      ...(reviewerSelfContained ? { visualStagedPathsRelative: true } : {}),
      visualQa: visualQaRecord ? { record: visualQaRecord, pinnedHeadSha: headSha } : undefined,
      prBody: prBody ?? undefined,
      operatorAttestations: operatorAttestations.length > 0 ? operatorAttestations : undefined,
      // NOT-1251: the latest red_first_proof artifact (never throws — an
      // absent/unusable proof reads as its state, which the prompt renders;
      // non-feature/bug-fix reviews ignore it byte-for-byte), plus the
      // coordinator-computed recorded..reviewed changed files for a stale
      // recorded head (see above).
      redFirstProof,
      redFirstProofChangedSinceRecorded,
      // NOT-1548: cursor_local reviewers get the no-plan instruction in
      // their prompt (see prompts.ts); every other runtime is unchanged.
      runtime,
      // NOT-1901: frozen set + last reviewed SHA on initial and retry turns
      // alike; a corrected-verdict retry says so explicitly.
      frozenBlockers: frozenState.blockers.length ? frozenState.blockers : undefined,
      lastReviewedSha: frozenState.lastReviewedSha,
      correctedVerdict: payload.reviewerCorrectedVerdict === true,
    });

    // NOT-83 review finding — see developer-effect.ts's identical check for the full
    // rationale: re-verify this item is still leased right before the real spawn, since an
    // abort during worktree/deck-bind setup above can cancel it before ctx.signal's
    // heartbeat-driven abort would ever trip. Never remove the worktree here — nothing has
    // run in it yet.
    if (getWorkItem(workItem.id)?.status !== "leased") {
      return { kind: "session_failed" };
    }

    const logPath = reviewerSessionLogPath(sessionId);
    patchRunningSession(sessionId, { logPath, worktreePath });
    setLiveIntent(issue.id, `Reviewer · session running (round ${round})`);
    // NOT-1315: no activity sampler polls the session log while this Runner
    // attempt runs; the transcript is consumed once in the spawn finally.

    const spawnStartedAt = Date.now();
    // NOT-733 round 7: the login this worker session runs as. An operator
    // account switch while it runs must not re-key its cap onto the new
    // login — the snapshot travels into cap persistence below.
    const workerAccountKey = currentAccountKey(runtime);
    const agentModel = snapshot?.model ?? null;
    let agentPid: number | null = null;
    let spawned;
    // NOT-1548: the spawn input is built once so the one verdict follow-up
    // below can re-run the identical turn shape (runtime/policy/model/deck/
    // cwd/timeout/signal) with only its prompt, log, and Runner identity
    // changed.
    const spawnInput: ReviewerSpawnInput = {
        sessionId,
        runtime,
        policy,
        model: agentModel,
        effort: snapshot?.effort ?? null,
        prompt,
        cwd: worktreePath,
        timeoutMs: reviewerEffectConfig.sessionTimeoutMs,
        deckId: snapshot.deckId,
        jobProfile: "readonly",
        // NOT-1302: remote leased-job context (ignored by the local spawn).
        // A reviewer publishes nothing, so no ref import follows a remote
        // review — the fenced outbox transcript carries the verdict.
        role: "reviewer",
        issueId: issue.id,
        repo: issue.repo,
        baseSha: headSha ?? null,
        // Self-contained reviews: staged visual evidence rides the job and
        // materializes under the reviewer's checkout at the repo-relative
        // paths the prompt names (see visualInputFiles above).
        ...(visualInputFiles.length > 0 ? { inputFiles: visualInputFiles } : {}),
        // NOT-1452: no placement is supplied here — the wire builder
        // declares managed-repo reviewer jobs self-contained, and the
        // local worktree workspace stays off the wire job.
        // NOT-1302: a succeeded predecessor reviewer job is adopted from its
        // durable cursor (transcript seeded from the prior log), never
        // resubmitted — same recovery contract as the developer effect.
        runnerJobId: payload.runnerResume?.jobId ?? null,
        runnerCursor: payload.runnerResume?.cursor ?? null,
        runnerPriorLogPath: payload.runnerResume?.priorLogPath ?? null,
        runnerSawQueued: payload.runnerResume?.sawQueued ?? null,
        logPath,
        // NOT-126: without this the abort stops at the handler — the CLI itself keeps
        // running, editing this worktree under a session already marked failed.
        signal: ctx.signal,
        // NOT-169: the onSpawn callback is the source of truth for agent.started — it
        // fires only after the CLI child actually exists, never before slot acquisition.
        // NOT-1315: production attempts are Runner jobs and never fire this (no
        // local child exists); the seam remains for test doubles and the
        // coordinator-local browser probe. No pid is persisted — there is no
        // local-worker liveness left to feed.
        onSpawn: (pid) => {
          agentPid = pid;
          try {
            emitAgentStarted({
              issueId: issue.id,
              workflowInstanceId: instance.id,
              workerSessionId: sessionId,
              role: "reviewer",
              stage,
              round,
              runtime,
              model: agentModel,
              pid,
            });
          } catch {
            // boundary evidence must never fail the attempt itself
          }
        },
    };
    try {
      spawned = await deps.spawn(spawnInput);
    } catch (err) {
      // NOT-169: a spawn that threw after process creation still closes the agent
      // interval; a throw before onSpawn leaves setup evidence only (no fake agent).
      if (agentPid !== null) {
        try {
          emitAgentCompleted({
            issueId: issue.id,
            workflowInstanceId: instance.id,
            workerSessionId: sessionId,
            role: "reviewer",
            stage,
            round,
            runtime,
            model: agentModel,
            pid: agentPid,
            exitCode: null,
            timedOut: false,
            aborted: Boolean(ctx.signal.aborted),
            thrown: true,
          });
        } catch {
          // ignore
        }
      }
      throw err;
    } finally {
      // NOT-1315: one-shot consumption of the settled attempt's transcript —
      // intent refresh + structured activity persistence, no polling loop.
      flushSessionActivity({ issueId: issue.id, role: "reviewer", round, logPath, workerSessionId: sessionId });
    }
    // NOT-169: exactly one agent.completed per spawned process, at child exit and before
    // any usage extraction or validation. Raw outcome only — no failure classification.
    if (agentPid !== null) {
      try {
        emitAgentCompleted({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          workerSessionId: sessionId,
          role: "reviewer",
          stage,
          round,
          runtime,
          model: agentModel,
          pid: agentPid,
          exitCode: spawned.exitCode,
          timedOut: spawned.timedOut,
          aborted: Boolean(ctx.signal.aborted),
          thrown: false,
        });
      } catch {
        // ignore
      }
    }

    // See developer-effect.ts's identical call: recorded before any early return so a
    // failed/timed-out reviewer session still attributes its incurred cost.
    const usage = extractSpawnUsage(spawned.logPath, runtime, agentModel);
    recordUsageEvent({
      issueId: issue.id,
      workerSessionId: sessionId,
      role: "reviewer",
      runtime,
      durationMs: Date.now() - spawnStartedAt,
      ...usage,
    });

    // Runner held the job only because this client is usage-capped on every
    // node (Dealer cancelled the never-started job): Runner's cap and reset win.
    const usageCap = spawned.runner?.usageCapped
      ? recordRunnerReportedUsageCap(spawned.runner.usageCapped, capacityAccountKey(runtime, agentModel), {
          jobId: spawned.runner.jobId,
        })
      : recordUsageCapFromLog(spawned.logPath, runtime, Date.now(), {
          observedAccountKey: workerAccountKey,
          // NOT-1256: Ember Dev caps land under its own (Meta) capacity key.
          capacityKey: capacityAccountKey(runtime, agentModel),
        });
    // NOT-248: naturally observed Claude unified windows become capacity
    // snapshots. Observational and best-effort — never fails the session
    // effect, never launches a probe, never touches NOT-111 cap rows.
    // Events without their own timestamp fall back to spawnStartedAt so a
    // long session's early reading is never stamped as just observed.
    try {
      // NOT-1256: an Ember (Meta) session's rate-limit events describe Meta's account, not the
      // Anthropic subscription windows these snapshots represent.
      if (!isMetaClaudeCodeSession(runtime, agentModel)) {
        recordClaudeCapacityFromLog(spawned.logPath, runtime, Date.now(), spawnStartedAt);
      }
    } catch {
      // Capacity is advisory; session outcome stands on its own.
    }
    if (usageCap) {
      const clean = await isWorktreeClean(worktreePath).catch(() => false);
      if (!clean) return { kind: "session_failed" };
      await bestEffortRemove(repoPath, worktreePath);
      return {
        kind: "usage_capped",
        until: usageCap.unavailableUntil,
        reason: usageCap.reason,
        evidence: usageCap.evidence,
      };
    }

    if (spawned.timedOut || spawned.exitCode !== 0) {
      await bestEffortRemove(repoPath, worktreePath);
      // NOT-133: a reviewer that died on runtime auth reads as "Worker session failed or
      // crashed" without this. Null when nothing classifies, which keeps that fallback.
      // NOT-1361: a coded Runner failure (`failure.code`/`failure.reason`, plus its
      // bounded stderr tail) leads the reason on every failed reviewer job — setup
      // failures included — instead of the generic setup/session text. Without a
      // coded failure (older Runner) the legacy branches below stand byte-for-byte.
      // `runnerSetupFailed` preserves the setup-failure retry backoff, which keyed
      // off the `run setup failed:` prefix the coded text no longer carries.
      const runner = spawned.runner;
      const failureText = runnerFailureDiagnostic(runner?.failure);
      // NOT-1416: coded workspace-prep failures carry no prefix either.
      const runnerSetupFailed = Boolean(
        runner?.status === "failed" &&
          (runner.reason?.startsWith("run setup failed:") || isRunnerSetupFailureCode(runner?.failure?.code))
      );
      const reason =
        failureText !== null
          ? redactSensitive(failureText).slice(0, 1000)
          : // NOT-1414: preserve an unschedulable reason verbatim so routing
            // holds with Runner's explanation instead of a generic setup label.
            runner?.status === "failed" && runner.reason?.startsWith("run setup failed: unschedulable:")
            ? runner.reason.slice(0, 1000)
            : runner?.status === "failed" && runner.reason?.startsWith("run setup failed:")
              ? "run setup failed: Runner reviewer could not start"
              : classifyRunnerLogFailure(spawned.logPath, runtime) ?? undefined;
      return {
        kind: "session_failed",
        reason,
        ...(runnerSetupFailed ? { runnerSetupFailed: true } : {}),
      };
    }

    // Persisted as soon as the session itself completes, regardless of how verification/
    // publication subsequently resolves — mirrors developer-effect.ts's evidence timing.
    createIssueArtifact({
      issueId: issue.id,
      workerSessionId: sessionId,
      kind: "reviewer_transcript",
      author: "system",
      blobPath: spawned.logPath,
    });

    // NOT-1548: streak markers for reviewer health (agent-health.ts derives
    // the consecutive no-verdict streak from the session metadata). Any
    // parsed verdict stamps the verdict marker; only the final
    // double-no-verdict outcome stamps the no-verdict marker.
    const markReviewerVerdict = (): void => {
      try {
        mergeSessionMetadata(sessionId, { [REVIEWER_VERDICT_AT_METADATA_KEY]: new Date().toISOString() });
      } catch {
        // Health evidence must never fail the attempt itself.
      }
    };
    const markReviewerNoVerdict = (): void => {
      try {
        mergeSessionMetadata(sessionId, { [REVIEWER_NO_VERDICT_AT_METADATA_KEY]: new Date().toISOString() });
      } catch {
        // Health evidence must never fail the attempt itself.
      }
    };

    // NOT-1901 repair: parse WITHOUT normalization so the frozen-set check
    // below judges the reviewer's raw verdict. Normalizing first would
    // rewrite a contradictory `approved` verdict carrying a blocking
    // finding into `changes_requested`, and an unresolved frozen blocker
    // would then validate as legitimate — spending a developer round
    // without the required corrected-verdict request. Normalization is
    // applied once, after validation, when `result` is assigned.
    let parsed = parseReviewerResult(spawned.transcript, { normalize: false });
    if (!parsed) {
      // NOT-1548: the turn exited cleanly (non-zero/timeout returned above)
      // with no parseable verdict — e.g. a Cursor ask-mode reviewer that
      // called createPlanRequestQuery and ended with prose. Resume the
      // session once for the verdict only: one bounded follow-up turn
      // through the same spawn seam, spending no infra attempt. The
      // follow-up runs under a derived session id so the Runner dispatcher
      // mints a fresh job instead of adopting the completed first job
      // (whose deterministic id is keyed to `sessionId`); its prompt
      // carries the first turn's output tail (builder above).
      const followUpLogPath = reviewerSessionLogPath(`${sessionId}-verdict-followup`);
      let followUpSpawned: Awaited<ReturnType<typeof deps.spawn>> | null = null;
      try {
        followUpSpawned = await deps.spawn({
          ...spawnInput,
          sessionId: `${sessionId}-verdict-followup`,
          prompt: buildReviewerVerdictFollowUpPrompt({
            baseSha,
            headSha,
            priorTranscript: spawned.transcript,
            frozenBlockers: frozenState.blockers.length ? frozenState.blockers : undefined,
            lastReviewedSha: frozenState.lastReviewedSha,
            agentCriteria: classifiedCriteria.agentCriteria,
            visualReviewRequired: blockingBasis.visualReviewRequired,
          }),
          logPath: followUpLogPath,
          runnerJobId: null,
          runnerCursor: null,
          runnerPriorLogPath: null,
          runnerSawQueued: null,
          onSpawn: undefined,
        });
      } catch {
        followUpSpawned = null;
      } finally {
        flushSessionActivity({
          issueId: issue.id,
          role: "reviewer",
          round,
          logPath: followUpLogPath,
          workerSessionId: sessionId,
        });
      }
      if (!followUpSpawned || followUpSpawned.timedOut || followUpSpawned.exitCode !== 0) {
        // The follow-up itself produced no usable turn: the attempt still
        // ended without a verdict, so it classifies the same way.
        markReviewerNoVerdict();
        await bestEffortRemove(repoPath, worktreePath);
        return { kind: "session_failed", reason: REVIEWER_NO_VERDICT_REASON };
      }
      // The follow-up turn's cost belongs to the same reviewer session.
      recordUsageEvent({
        issueId: issue.id,
        workerSessionId: sessionId,
        role: "reviewer",
        runtime,
        durationMs: Date.now() - spawnStartedAt,
        ...extractSpawnUsage(followUpSpawned.logPath, runtime, agentModel),
      });
      createIssueArtifact({
        issueId: issue.id,
        workerSessionId: sessionId,
        kind: "reviewer_transcript",
        author: "system",
        blobPath: followUpSpawned.logPath,
      });
      parsed = parseReviewerResult(followUpSpawned.transcript, { normalize: false });
      if (!parsed) {
        // Both turns ended without a verdict: exactly one infra attempt
        // with reason reviewer_no_verdict, never a second attempt and
        // never a spent review round.
        markReviewerNoVerdict();
        await bestEffortRemove(repoPath, worktreePath);
        return { kind: "session_failed", reason: REVIEWER_NO_VERDICT_REASON };
      }
    }
    markReviewerVerdict();
    // The reviewer is told to echo these exact values (prompts.ts's reviewer contract);
    // a result that doesn't cannot be trusted to have actually reviewed the pinned
    // revision — reject it rather than let a wrong-SHA verdict approve or advance the
    // issue (design's exact-SHA protocol applies to the reviewer's output too, not just
    // the developer's handoff).
    const staleSha = parsed.baseSha !== baseSha || parsed.headSha !== headSha;
    if (staleSha && frozenState.blockers.length === 0) {
      await bestEffortRemove(repoPath, worktreePath);
      return { kind: "session_failed" };
    }

    // NOT-1901: a verdict against a frozen set must disposition every
    // original blocker with evidence on this exact base/head. A
    // contradictory verdict — including a stale baseSha/headSha echo,
    // which validateFrozenReview reports as a reason — gets exactly one
    // corrected-verdict request on the same head (same schema, same frozen
    // set) before the existing invalid-review handling; if it stays
    // contradictory the attempt fails closed through that handling
    // (session_failed, bounded infra retry) — approval is never synthesized
    // and no developer round is spent on unsupported findings. Incomplete
    // bootstrap reports and genuine escalations on the correct SHAs keep
    // their existing routes. With no frozen set a stale SHA keeps the
    // legacy immediate rejection above (NOT-1548).
    if (
      frozenState.blockers.length > 0 &&
      (staleSha ||
        (!incompleteReviewReason(parsed) && normalizeReviewerResult(parsed).verdict !== "escalated"))
    ) {
      const validation = validateFrozenReview(parsed, frozenState.blockers, { baseSha, headSha }, blockingBasis);
      if (!validation.valid) {
        const correctionReason = validation.reasons.join("; ");
        const correctedLogPath = reviewerSessionLogPath(`${sessionId}-corrected-verdict`);
        let correctedSpawned: Awaited<ReturnType<typeof deps.spawn>> | null = null;
        try {
          correctedSpawned = await deps.spawn({
            ...spawnInput,
            sessionId: `${sessionId}-corrected-verdict`,
            prompt: buildReviewerVerdictFollowUpPrompt({
              baseSha,
              headSha,
              priorTranscript: JSON.stringify(parsed),
              frozenBlockers: frozenState.blockers,
              lastReviewedSha: frozenState.lastReviewedSha,
              correctionReason,
              agentCriteria: classifiedCriteria.agentCriteria,
              visualReviewRequired: blockingBasis.visualReviewRequired,
            }),
            logPath: correctedLogPath,
            runnerJobId: null,
            runnerCursor: null,
            runnerPriorLogPath: null,
            runnerSawQueued: null,
            onSpawn: undefined,
          });
        } catch {
          correctedSpawned = null;
        } finally {
          flushSessionActivity({
            issueId: issue.id,
            role: "reviewer",
            round,
            logPath: correctedLogPath,
            workerSessionId: sessionId,
          });
        }
        const corrected =
          correctedSpawned && !correctedSpawned.timedOut && correctedSpawned.exitCode === 0
            ? parseReviewerResult(correctedSpawned.transcript, { normalize: false })
            : null;
        if (correctedSpawned) {
          recordUsageEvent({
            issueId: issue.id,
            workerSessionId: sessionId,
            role: "reviewer",
            runtime,
            durationMs: Date.now() - spawnStartedAt,
            ...extractSpawnUsage(correctedSpawned.logPath, runtime, agentModel),
          });
          createIssueArtifact({
            issueId: issue.id,
            workerSessionId: sessionId,
            kind: "reviewer_transcript",
            author: "system",
            blobPath: correctedSpawned.logPath,
          });
        }
        const correctedValid =
          corrected !== null &&
          corrected.baseSha === baseSha &&
          corrected.headSha === headSha &&
          !incompleteReviewReason(corrected) &&
          (normalizeReviewerResult(corrected).verdict === "escalated" ||
            validateFrozenReview(corrected, frozenState.blockers, { baseSha, headSha }, blockingBasis).valid);
        if (!correctedValid) {
          await bestEffortRemove(repoPath, worktreePath);
          return {
            kind: "session_failed",
            reason: `${REVIEWER_CONTRADICTORY_VERDICT_REASON}: verdict stayed contradictory after one corrected-verdict request on the same head: ${correctionReason}`,
          };
        }
        markReviewerVerdict();
        parsed = corrected;
      }
    }
    // Normalization happens only now, after the raw verdict has passed the
    // frozen-set check: a valid approval carries no blocking finding and a
    // valid changes_requested already names its legitimate blockers.
    // NOT-1939: demote untraced evidence requests to advice first (frozen
    // fingerprints exempt — their disposition decided above), so the
    // published review, the persisted freeze derivation, and routing all
    // see the same non_blocking finding and an approval when nothing else
    // blocks.
    result = normalizeReviewerResult(
      demoteUnsupportedBlockingFindings(
        parsed,
        blockingBasis,
        new Set(frozenState.blockers.map((b) => b.fingerprint))
      )
    );

    // NOT-1087 operator round: the post-verdict hold/judged record used to
    // persist here, BEFORE publication ownership was resolved — a losing
    // concurrent attempt could then overwrite the winner's hold as the
    // latest `visual_evidence` row and return the winner's result without
    // restoring it. It now persists only for the authoritative published
    // result: `reconcileVisualReviewForPublished` on the claim-owning path
    // after publish, and `republishAuthoritativeVisualReviewRecord` on the
    // loser path below.
   } catch (err) {
    // NOT-1933: a credential failure parks before could-not-start routing.
    if (err instanceof GithubCredentialError) {
      return { kind: "github_credential_failed", reason: err.message };
    }
    // NOT-225: this catch covers worktree setup, change-set/prompt build, and deps.spawn —
    // a synchronous spawn throw (e.g. a NUL byte in argv pre-sanitize) used to be
    // swallowed here as a reason-less session_failed ("Worker session failed or
    // crashed", no pid, no agent.started). Surface the setup error instead. Paths
    // that already set a reason (usage cap, runtime-auth classification, deck
    // failure) return above and keep theirs.
    // NOT-1414: an unschedulable Runner submit holds (routing) with
    // Runner's reason instead of the generic could-not-start label.
    if (isRunnerUnschedulableError(err)) {
      const reason = `run setup failed: unschedulable: ${runnerUnschedulableReason(err).slice(0, 500)}`;
      console.error("[coordinator] reviewer attempt unschedulable on Runner", { issueId: issue.id, sessionId, round, err });
      return { kind: "session_failed", reason };
    }
    const message = err instanceof Error ? err.message : String(err);
    const reason = `Reviewer session could not start: ${message.slice(0, 300)}`;
    console.error("[coordinator] reviewer session could not start", { issueId: issue.id, sessionId, round, err });
    return { kind: "session_failed", reason };
   }

  if (issue.prNumber == null) {
    // Can't identify which PR to re-verify/publish against — the detached worktree has
    // no branch for `gh` to fall back to resolving this from.
    await bestEffortRemove(repoPath, worktreePath);
    return { kind: "publish_failed" };
  }

  try {
    const prView = await deps.github.viewPr({ cwd: worktreePath, number: issue.prNumber });
    if (!prView) {
      await bestEffortRemove(repoPath, worktreePath);
      return { kind: "publish_failed" };
    }
    if (prView.headRefOid !== headSha) {
      // design §5: stale output is stored as evidence, not discarded and not published.
      createIssueArtifact({
        issueId: issue.id,
        workerSessionId: sessionId,
        kind: "stale_review_evidence",
        author: "agent",
        content: { review: result, staleAtSha: headSha, currentHeadSha: prView.headRefOid },
      });
      await bestEffortRemove(repoPath, worktreePath);
      return { kind: "stale", currentHeadSha: prView.headRefOid };
    }

    // Never publish an infrastructure report as a GitHub change request.
    if (incompleteReviewReason(result)) {
      await bestEffortRemove(repoPath, worktreePath);
      return { kind: "verdict", result };
    }

    const requestedEvent = EVENT_FOR_VERDICT[result.verdict];

    const claim = await acquireOrAwaitPublication(workItem.id, leaseToken);
    if (!claim.owns) {
      await bestEffortRemove(repoPath, worktreePath);
      // The winner's *actual* published result is authoritative here — never this
      // attempt's own independently-parsed `result`, which a review round found could
      // genuinely disagree with the winner's (two separate reviewer sessions are two
      // separate model calls, and can produce different verdicts/findings for the same
      // diff). A `row` with no recorded result (still `claimed` after every wait
      // attempt, or the winner itself failed) has nothing safe to report — escalate.
      if (claim.row?.state === "published" && claim.row.resultJson) {
        const winnerParsed = ReviewerResultSchema.parse(JSON.parse(claim.row.resultJson));
        const winner = normalizeReviewerResult(winnerParsed);
        // NOT-1087 operator round: this attempt's own pre-spawn resolution
        // record may be the latest `visual_evidence` row now, sitting on top
        // of the winner's post-verdict hold/judged record. Re-persist the
        // winner's authoritative record so the merge gate reads the
        // published approval's evidence state, never this loser's.
        if (visualReview?.required && winner.verdict === "approved") {
          republishAuthoritativeVisualReviewRecord({ issueId: issue.id, headSha });
        }
        return {
          kind: "verdict",
          result: winner,
        };
      }
      return { kind: "publish_failed" };
    }

    const marker = reviewMarker(workItem.id);
    const bodyDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-review-body-"));
    const bodyFilePath = path.join(bodyDir, "body.md");
    fs.writeFileSync(bodyFilePath, renderReviewBody(result, marker, reviewChangedFiles));
    const published = await deps.github.publishReview({
      cwd: worktreePath,
      number: issue.prNumber,
      event: requestedEvent,
      bodyFilePath,
    });
    fs.rmSync(bodyDir, { recursive: true, force: true });
    if (!published.ok) {
      recordReviewPublishFailed(workItem.id);
      await bestEffortRemove(repoPath, worktreePath);
      return { kind: "publish_failed" };
    }

    recordReviewPublished(workItem.id, {
      resultJson: JSON.stringify(result),
      event: published.event,
      usedCommentFallback: published.usedCommentFallback,
    });
    // NOT-1087 operator round: this attempt won the publication claim and
    // its result is now the authoritative published review — persist the
    // hold/judged record from THIS result (and this attempt's staged pair)
    // as the latest `visual_evidence` row, after ownership, never before.
    reconcileVisualReviewForPublished(result);
    createIssueArtifact({
      issueId: issue.id,
      workerSessionId: sessionId,
      kind: "review_published",
      author: "system",
      content: { event: published.event, usedCommentFallback: published.usedCommentFallback, verdict: result.verdict },
    });

    await bestEffortRemove(repoPath, worktreePath);
    return {
      kind: "verdict",
      result,
    };
  } catch (err) {
    await bestEffortRemove(repoPath, worktreePath);
    // NOT-1933: a refused/missing configured credential parks once naming
    // the owner — never a publish_failed retry on another login.
    if (err instanceof GithubCredentialError) {
      return { kind: "github_credential_failed", reason: err.message };
    }
    return { kind: "publish_failed" };
  }
}
