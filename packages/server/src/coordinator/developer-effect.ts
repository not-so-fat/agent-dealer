// packages/server/src/coordinator/developer-effect.ts
//
// The real developer effect handler (NOT-61): worktree → spawn → verify
// (clean worktree, pushed branch, draft PR identity, base/head SHA, CI checks) → evidence
// artifacts → DeveloperOutcome. Registered via `registerEffectHandler("developer", ...)`.
//
// The developer worker never pushes or opens the PR itself — its prompt (prompts.ts)
// explicitly tells it not to. The coordinator does both, from this process, only after the
// worker's session has already ended, closing the enforcement gap NOT-60's review left
// open (see profile-snapshot.ts's `PermissionPolicy` doc comment: a credentialed push/PR
// effect can only be a real boundary from outside the worker's own process).
//
// Deps are an injectable seam so tests exercise real git/verification logic against a
// temp repo while faking the two pieces that would otherwise cost money or need network:
// the agent session itself (`spawn`) and GitHub (`github`).
import { namedBlock, sessionAnswer } from "../runners/session-report.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  capacityAccountKey,
  githubCredentialChildEnv,
  isMetaClaudeCodeSession,
  parseProfileSnapshot,
  roleCeiling,
  type Issue,
} from "@agent-dealer/shared";
import {
  runWithGithubCredential,
  type BoundGithubCredential,
} from "../adapters/credential-context.js";
import type { EffectContext } from "./effect-registry.js";
import type { DeveloperOutcome } from "./routing.js";
import {
  CONFLICTING_FILES_MAX,
  pendingDeferredBaseSync,
  runMergeConflictSync,
} from "./merge-conflict-sync.js";
import { abortIssue, getTaskSnapshot } from "./commands.js";
import {
  prepareSourceAttachmentInputs,
  SourceAttachmentError,
} from "./source-attachments.js";
import { operatorCriteriaForSnapshot } from "./operator-criteria.js";
import { buildDeveloperPrompt } from "./prompts.js";
import { extractOperatorReport, isOperatorRoundPayload } from "./operator-round.js";
import { redactSensitive } from "./operator-redact.js";
import { getOperatorRoundForIssue, updateOperatorRound } from "../repository/operator-rounds.js";
import type { OperatorReportEnvelope } from "./routing.js";
import {
  VISUAL_QA_EXCLUDE_LINE,
  browserProviderOffered,
  collectDeveloperVisualQa,
  developerVisualQaRequires,
} from "./visual-qa.js";
import { needsRenderedUiEvidence } from "./rendered-ui-routing.js";
import { SANDBOX_MOUNTPOINT_EXCLUDE_LINE, ensureWorktreeExcluded } from "../adapters/worktree-exclude.js";
import { guidanceForNextSession } from "./guidance.js";
import { developerSessionLogPath, type DeveloperSpawn, type DeveloperSpawnResult } from "./spawn.js";
import {
  developerSpawnDispatcher,
  importSpawnedRunnerRef,
  isRunnerUnschedulableError,
  isRunnerSetupFailureCode,
  resolveRunnerBaseSha,
  runnerFailureDiagnostic,
  runnerUnschedulableReason,
} from "./runner-spawn.js";
import {
  ensureWorktreeDeps,
  worktreeDepsTimeoutMs,
  type WorktreeDepsRunner,
} from "../adapters/worktree-deps.js";
import {
  DEFAULT_BASE_FETCH_TIMEOUT_MS,
  fastForwardLocalBranchToSha,
  resolveDeveloperWorktree,
  safeRemoveWorktree,
  isWorktreeClean,
  commitsAhead,
  pushBranch,
  mergeBase,
  branchExists,
  pushBranchRef,
  pushCommitToRef,
  cleanupRunnerAttemptRef,
  revParseHead,
  revParseRef,
  fetchRef,
  salvageDirtyWorktree,
  dirtyWorktreeRecoveryCommands,
  withRepoLock,
  leftoverFingerprint,
  fetchFreshBase,
  findUnresolvedConflictMarkers,
  isAncestor,
  isPushHookRefusedError,
  probeBaseConflict,
  refExists,
  type ProbeGitExec,
} from "../adapters/git-worktree.js";
import { recordIssueBaseSha } from "../repository/issues.js";
import {
  ensureIssueRepoCheckout,
  roleWorktreePathForResolution,
  resolveCheckoutBaseBranch,
  type IssueRepoResolution,
} from "../adapters/managed-repo.js";
import { baseRefCandidates, inspectBranchProgress } from "./branch-progress.js";
import {
  ChecksUnreadableError,
  GithubCredentialError,
  formatChecksFailureDetails,
  githubAdapterForRepo,
  realGithubAdapter,
  pollPrChecksDetailed,
  type GithubAdapter,
  type ChecksFailureEvidence,
  type ChecksSnapshot,
  type PollChecksDetail,
  type PrMergeableState,
  type PrView,
} from "../adapters/github.js";
import {
  checksPendingCeiling,
  checksQueuedWaitCeilingMs,
  checksWaitCeilingExceeded,
  checksWaitCeilingMs,
} from "./checks-wait-config.js";
import {
  baseComparisonOf,
  ciInfrastructureHoldReason,
  ciRerunMarkerPayload,
  classifyCiRerun,
  isInterruptedOnlyEvidence,
  isRerunnableOnlyEvidence,
  rerunnableRunIds,
} from "./checks-rerun.js";
import type { ChecksCompletedWaitReason, ChecksPendingOutcome } from "./usage-cap-defer.js";
import { museCapabilitySafetyNetAfterSession } from "../adapters/muse-capability.js";
import { getOrAssignSessionCorrelationId, getWorkerSession, mergeSessionMetadata, patchRunningSession, setSessionInputSha } from "../repository/worker-sessions.js";
import { museIdleMinutes, museStallMetadata } from "./muse-spawn.js";
import { sessionIdleTimeoutMs } from "./session-timeouts.js";
import { checkDeveloperWorktreeOwnerLiveness } from "./worktree-owner-liveness.js";
import { fenceWorkItemLease, getWorkItem, type WorkItem } from "../repository/work-items.js";
import { listFindingsForIssue } from "../repository/findings.js";
import { createIssueArtifact, latestIssueArtifact } from "../repository/artifacts.js";
import { recordUsageEvent } from "../repository/usage-events.js";
import { extractSpawnUsage, totalTokensInFromMuseUsage } from "./usage.js";
import { emitCheckpointObserved, emitRetryReuse } from "./checkpoint.js";
import { syncIssueBaseBranch } from "./sync-issue-base-branch.js";
import { emitAgentCompleted, emitAgentStarted } from "./agent-boundaries.js";
import { recordMuseUsageCap, recordRunnerReportedUsageCap, recordUsageCapFromLog } from "../runners/usage-cap.js";
import { currentAccountKey } from "../capacity/account-identity.js";
import { recordClaudeCapacityFromLog } from "../capacity/claude-events.js";
import { reasonForDirtyWorktree, reasonForSessionCrash } from "./failure-reason.js";
import {
  emitSessionMilestone,
  setLiveIntent,
  shortWorktreePath,
  flushSessionActivity,
  taskBriefIsComplete,
} from "./session-progress.js";
import {
  VERIFICATION_RECEIPT_KIND,
  extractVerificationReceiptFromLog,
  parseVerificationReceipt,
  receiptForCurrentHead,
  receiptSupersededByFailedChecks,
  shouldCarryVerificationReceipt,
  type VerificationReceipt,
} from "./verification-receipt.js";
import {
  DEFAULT_VERIFICATION_MAX_AGE_MS,
  VERIFICATION_DIAGNOSTICS_KIND,
  advanceVerificationOnce,
  evaluateVerificationReceipt,
  getVerificationRunnerClient,
  isVerificationRunnerEnabled,
  runVerificationCommands,
  verificationAdvanceKey,
  type LocalBuildRunner,
  type VerificationBlockCode,
  type VerificationRunnerClient,
} from "./verification-runner.js";
import { persistRedFirstProof, rebindRedFirstProofToPublishedHead } from "./red-first.js";
import { ticketSourceFor, withClosingLine } from "../ticket-sources/registry.js";

export { readRedFirstProof } from "./red-first.js";

const num = (name: string, dflt: number): number => Number(process.env[name] ?? dflt);

/**
 * NOT-1950: the issue's ticket-source linking decision, asked of the source
 * registered for `issue.source` — never of a named tracker. A source with no
 * registry entry (manual, agent, unknown) links nothing and the caller
 * keeps its conventional fallback, exactly as before. `prior: 0` at these
 * publish-time sites: the stored branch is ground truth when present, and
 * the derivation here is only a fallback for a missing one (the create-time
 * seed in `repository/issues.ts` is where a later pass gets its suffix).
 */
function ticketSourceLinkFor(issue: Issue) {
  return (
    ticketSourceFor(issue.source)?.link(
      {
        issueId: issue.id,
        externalId: issue.externalId,
        label: issue.externalLabel,
        title: issue.title,
        branchName: issue.branch,
      },
      { prior: 0 }
    ) ?? null
  );
}

function ticketSourceBranchFor(issue: Issue): string | null {
  return ticketSourceLinkFor(issue)?.branchName ?? null;
}

function withTicketSourceClosingLine(issue: Issue, body: string | null | undefined): string {
  return withClosingLine(body, ticketSourceLinkFor(issue)?.closingLine ?? null);
}

/**
 * NOT-147: attach commits-ahead + worktree/log pointers on timeout/crash so routing can
 * escalate empty tips instead of burning another full spawn. Prefers counting from the
 * worktree HEAD while it still exists; falls back to inspecting the issue branch ref.
 * Only sets `commitsAhead` when progress is known (`empty` → 0, or a positive ahead count).
 * `absent` / unresolvable git stays omitted so routing keeps the budget-only path.
 */
async function crashOrTimeoutOutcome(opts: {
  timedOut: boolean;
  reason: string;
  worktreePath: string;
  logPath?: string | null;
  repoPath: string;
  branchName: string;
  baseBranch: string;
  baseSha?: string | null;
  /** When known already (e.g. just salvaged), skip re-measurement. */
  commitsAhead?: number;
}): Promise<Extract<DeveloperOutcome, { kind: "timed_out" | "session_failed" }>> {
  let commitsAheadKnown: number | undefined = opts.commitsAhead;
  if (commitsAheadKnown === undefined) {
    const fromWorktree = await commitsAhead({
      worktreePath: opts.worktreePath,
      baseRef: `origin/${opts.baseBranch}`,
    }).catch(() => null);
    if (fromWorktree !== null) {
      commitsAheadKnown = fromWorktree;
    } else {
      const progress = await inspectBranchProgress({
        repo: opts.repoPath,
        branch: opts.branchName,
        baseRefs: baseRefCandidates({
          baseSha: opts.baseSha ?? null,
          baseBranch: opts.baseBranch,
        }),
      });
      if (progress.state === "empty") commitsAheadKnown = 0;
      else if (progress.state === "unpushed" || progress.state === "published") {
        commitsAheadKnown = progress.ahead;
      }
      // absent → leave undefined (unknown)
    }
  }
  return {
    kind: opts.timedOut ? "timed_out" : "session_failed",
    reason: opts.reason,
    ...(commitsAheadKnown !== undefined ? { commitsAhead: commitsAheadKnown } : {}),
    worktreePath: opts.worktreePath,
    ...(opts.logPath ? { logPath: opts.logPath } : {}),
  };
}

/**
 * NOT-307: idle-kill description for the timeout reason, or null for anything else
 * (crash or success). Minutes prefer the measured last-activity
 * time and fall back to the configured bound; the last tool name rides along so the
 * recorded reason — and the `muse_no_progress` classifier — names the stall point.
 */
function idleCrashInfoFor(
  spawned: Pick<DeveloperSpawnResult, "idleTimedOut" | "muse">
): { minutes: number | null; lastToolName: string | null } | null {
  if (!spawned.idleTimedOut) return null;
  return {
    minutes: museIdleMinutes({
      lastActivityAt: spawned.muse?.lastActivityAt ?? null,
      idleTimeoutMs: sessionIdleTimeoutMs(),
    }),
    lastToolName: spawned.muse?.lastToolName ?? null,
  };
}

export const developerEffectConfig = {
  get sessionTimeoutMs(): number {
    return sessionIdleTimeoutMs() ?? 0;
  },
  get checksPollTimeoutMs(): number {
    return num("CHECKS_POLL_TIMEOUT_MS", 10 * 60_000);
  },
  get checksPollIntervalMs(): number {
    return num("CHECKS_POLL_INTERVAL_MS", 15_000);
  },
  /** NOT-311: overall CI-wait ceiling measured from the first poll, across deferrals. */
  get checksWaitCeilingMs(): number {
    return checksWaitCeilingMs();
  },
  /** NOT-1890: bound for time spent only queued for a runner, never started. */
  get checksQueuedWaitCeilingMs(): number {
    return checksQueuedWaitCeilingMs();
  },
  /** NOT-197: bound for the pre-branch `git fetch origin <base>` on a fresh issue branch. */
  get baseFetchTimeoutMs(): number {
    return num("BASE_FETCH_TIMEOUT_MS", DEFAULT_BASE_FETCH_TIMEOUT_MS);
  },
  /** NOT-315: bound for `npm ci` in the fresh worktree (coordinator side, with network). */
  get worktreeDepsTimeoutMs(): number {
    return worktreeDepsTimeoutMs();
  },
  /** NOT-110: bounded window to let a lagging `gh pr view` catch up to a just-pushed HEAD. */
  get headReconcileTimeoutMs(): number {
    return num("HEAD_RECONCILE_TIMEOUT_MS", 30_000);
  },
  get headReconcileIntervalMs(): number {
    return num("HEAD_RECONCILE_INTERVAL_MS", 3_000);
  },
};

export interface DeveloperEffectDeps {
  spawn: DeveloperSpawn;
  github: GithubAdapter;
  /** NOT-315: test seam for the pre-spawn `npm ci` — tests inject a fake so no
   * registry is touched; production uses the default execFile runner. */
  depsRunner?: WorktreeDepsRunner;
  /** NOT-354: test seam for the base sync a conflicting PR's CI wait runs; production
   * uses the NOT-310 `runMergeConflictSync`. */
  conflictSync?: typeof runMergeConflictSync;
  /** NOT-355: test seam for the pre-publish `git merge-tree` probe; production
   * execFiles real git. */
  probeGitExec?: ProbeGitExec;
  /** NOT-1303/NOT-1315: Runner verification offload seam (only
   * consulted when `AGENT_DEALER_VERIFICATION_RUNNER_ENABLED` is on;
   * production defaults to the HTTP Runner client — verification commands
   * never execute on the coordinator host). `localBuild` is a legacy
   * recording seam retained for tests; it is never invoked. */
  verificationRunner?: {
    client?: VerificationRunnerClient;
    localBuild?: LocalBuildRunner;
    commands?: string[];
    timeoutMs?: number;
    pollIntervalMs?: number;
    pollSleep?: (ms: number) => Promise<void>;
    maxAgeMs?: number;
    /** Test seam for the pre-submit pin export; production pushes the pinned
     * SHA to the job's temp ref (see `persistVerificationReceiptIfAny`). */
    publishPin?: (job: { expectedSha?: string; ref: string }) => Promise<void>;
    /** Test seam for the post-run pin-ref deletion; production deletes the
     * job's temp ref after every terminal outcome (see
     * `persistVerificationReceiptIfAny`). */
    cleanupPin?: (job: { expectedSha?: string; ref: string }) => Promise<void>;
  };
}

// NOT-1302/NOT-1315: the default spawn is a leased Runner job (Runner-required;
// no local fallback — dispatch fails closed when the Runner is not enabled).
const defaultDeps: DeveloperEffectDeps = { spawn: developerSpawnDispatcher, github: realGithubAdapter };

/**
 * How long a passed publication fence guarantees the lease stays valid for —
 * comfortably beyond a push / `gh` PR-create call, mirroring the reviewer
 * publication fence (`review-publications.ts`). One-shot per fence, not
 * heartbeat-refreshed.
 */
function publicationLeaseExtensionMs(): number {
  return num("DEVELOPER_PUBLICATION_LEASE_EXTENSION_MS", 5 * 60_000);
}

/**
 * NOT-1315 repair: publication fence. A Runner attempt can reach its terminal
 * state after its Dealer lease was lost and the item reclaimed under a new
 * token — the heartbeat only trips `ctx.signal` on its next interval, and
 * the token-fenced `applyCompletion` CAS runs only after this effect's
 * external publication effects. Without this check that zombie completion
 * would still import its ref onto the real branch and push/open the PR even
 * though its outcome is later rejected. Re-read the live row and require it
 * still leased under the token this attempt claimed: status alone is not
 * enough, because a reclaimed item is `leased` again under a successor's
 * token — and neither is token+status, because an expired-but-not-yet-
 * reclaimed item sits `leased` under its old token for the whole window
 * between expiry and recovery's next sweep. So the tokened path is the
 * atomic fence (`fenceWorkItemLease`): one statement requires the lease
 * unexpired AND extends it, so recovery cannot reclaim it out from under
 * the import/push/PR operation that follows, and an already-expired lease
 * is never resurrected. A work item carrying no token (legacy direct calls)
 * defers to a read-only status+expiry check; worker-loop always carries
 * the claimed token, so production always takes the atomic fence.
 */
function leaseStillHeld(workItem: WorkItem): boolean {
  if (workItem.leaseToken) {
    return fenceWorkItemLease(workItem.id, workItem.leaseToken, publicationLeaseExtensionMs());
  }
  const live = getWorkItem(workItem.id);
  if (!live || live.status !== "leased" || !live.leaseToken) return false;
  return live.leaseExpiresAt != null && live.leaseExpiresAt > new Date().toISOString();
}

const LEASE_LOST_REASON =
  "lease lost before publication: stale Runner completion cannot publish (work item no longer leased under this attempt's token)";

/** Best-effort: the worker's session has already ended and the checkout is known-clean-and-pushed. */
async function bestEffortRemove(repo: string, worktreePath: string): Promise<void> {
  try {
    await safeRemoveWorktree({ repo, path: worktreePath, role: "developer", branchPushed: true });
  } catch {
    // leave it for crash-recovery inspection — cleanup is a courtesy, not part of the contract
  }
}

/**
 * NOT-961: an operator session's raw log carries its whole report (rationales,
 * validation commands, exception question, replacement proposal) verbatim. The
 * evidence surfaces — the implementation_conclusion artifact, the PR body and the
 * developer_transcript trace — get a redacted copy instead. Returns null (no trace
 * blob) rather than ever falling back to the raw log when the copy cannot be written.
 */
export function writeRedactedOperatorLog(logPath: string): string | null {
  try {
    const dest = `${logPath}.redacted.log`;
    fs.writeFileSync(dest, redactSensitive(fs.readFileSync(logPath, "utf8")));
    return dest;
  } catch (err) {
    console.warn(`[dealer] could not write a redacted operator transcript for ${logPath}: ${String(err)}`);
    return null;
  }
}

/** Last non-empty chunk of the transcript, per the prompt's "end with a conclusion" instruction. */
function extractConclusion(transcript: string): string {
  const trimmed = transcript.trim();
  if (!trimmed) return "";
  return trimmed.length > 4000 ? trimmed.slice(-4000) : trimmed;
}

/** Full contents of the last valid fenced `pr-description` block. */
export function extractPrDescription(transcript: string): string | null {
  const last = namedBlock(transcript, "pr-description");
  return last?.trim() ? last : null;
}

/** A body refresh must never turn completed developer work into a failed round. */
async function bestEffortUpdatePrBody(opts: {
  github: GithubAdapter;
  cwd: string;
  number: number;
  body: string;
  issueId: string;
}): Promise<void> {
  if (!opts.github.updatePrBody) return;
  const bodyDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-pr-body-"));
  const bodyFilePath = path.join(bodyDir, "body.md");
  try {
    fs.writeFileSync(bodyFilePath, opts.body);
    await opts.github.updatePrBody({ cwd: opts.cwd, number: opts.number, bodyFilePath });
  } catch (err) {
    console.warn(`[dealer] PR body update failed for ${opts.issueId} (#${opts.number}): ${String(err)}`);
  } finally {
    fs.rmSync(bodyDir, { recursive: true, force: true });
  }
}

/** NOT-130: mine + persist a SHA-scoped suite receipt while the worktree still exists.
 * Tip-tree equivalence: only vouch for HEAD when the tree is clean — a green suite on a
 * dirty checkout must not be reloaded as tip evidence after a later clean/revert.
 * Returns the persisted receipt so the caller can record its checkpoint.
 *
 * NOT-1303: when verification offload is enabled, the commands run as an
 * isolated Runner job pinned to HEAD instead of being trusted from
 * the session log — no local build spawn happens on this path. A matching
 * successful receipt persists (once per advance key) and is returned; a
 * rejected run persists its diagnostics and returns `blocked` so the push
 * gate below refuses PR advancement with the evidence intact. Policy and
 * git checks remain coordinator-side either way. */
async function persistVerificationReceiptIfAny(opts: {
  issueId: string;
  sessionId: string;
  logPath: string;
  worktreePath: string;
  repo: string;
  verification?: DeveloperEffectDeps["verificationRunner"];
  /** Attempt abort signal: forwarded so a cancelled attempt cancels its
   * queued/running verification job instead of polling it forever. */
  signal?: AbortSignal;
}): Promise<{
  receipt: VerificationReceipt | null;
  blocked: { code: VerificationBlockCode; reason: string } | null;
}> {
  const clean = await isWorktreeClean(opts.worktreePath).catch(() => false);
  if (!clean) return { receipt: null, blocked: null };
  const headShaHint = await revParseHead(opts.worktreePath).catch(() => null);
  if (!headShaHint) return { receipt: null, blocked: null };

  if (!isVerificationRunnerEnabled()) {
    const receipt = extractVerificationReceiptFromLog(opts.logPath, { headShaHint });
    if (!receipt) return { receipt: null, blocked: null };
    createIssueArtifact({
      issueId: opts.issueId,
      workerSessionId: opts.sessionId,
      kind: VERIFICATION_RECEIPT_KIND,
      author: "system",
      content: receipt,
    });
    return { receipt, blocked: null };
  }

  const verification = opts.verification;
  const maxAgeMs = verification?.maxAgeMs ?? DEFAULT_VERIFICATION_MAX_AGE_MS;
  const mined = extractVerificationReceiptFromLog(opts.logPath, { headShaHint });
  const minedCommands = mined?.commands.map((c) => c.command) ?? [];
  const commands =
    verification?.commands ?? (minedCommands.length ? minedCommands : ["npm run typecheck", "npm test"]);
  const outcome = await runVerificationCommands({
    client: verification?.client ?? getVerificationRunnerClient(opts.worktreePath),
    localBuild: verification?.localBuild,
    placement: "runner",
    issueId: opts.issueId,
    sessionId: opts.sessionId,
    repo: opts.repo,
    expectedSha: headShaHint,
    commands,
    cwd: opts.worktreePath,
    timeoutMs: verification?.timeoutMs,
    pollIntervalMs: verification?.pollIntervalMs,
    pollSleep: verification?.pollSleep,
    maxAgeMs,
    signal: opts.signal,
    // Verification runs before the real branch is pushed, so the pinned
    // local tip is not fetchable yet — export it to the job's temp ref
    // first (a salvaged/new commit, or a cleaned-up attempt ref, would
    // otherwise leave the disposable checkout with nothing to fetch).
    publishPin:
      verification?.publishPin ??
      (async (job) => {
        const pushed = await pushCommitToRef({
          cwd: opts.worktreePath,
          sha: job.expectedSha ?? headShaHint,
          ref: job.ref,
        });
        if (!pushed.ok) throw new Error(pushed.reason);
      }),
    // The pin ref holds an unpublished commit: delete it after every
    // terminal outcome (success, failure, cancellation, transport) so
    // enabled verification never leaks one remote ref per run. The
    // runner treats cleanup as best-effort; a miss here is recovered by
    // the next attempt import cleaning the same ref.
    cleanupPin:
      verification?.cleanupPin ??
      (async (job) => {
        await cleanupRunnerAttemptRef({ repo: opts.worktreePath, ref: job.ref });
      }),
  });
  if (!outcome.ok) {
    createIssueArtifact({
      issueId: opts.issueId,
      workerSessionId: opts.sessionId,
      kind: VERIFICATION_DIAGNOSTICS_KIND,
      author: "system",
      content: { code: outcome.code, reason: outcome.reason, ...outcome.diagnostics },
    });
    return { receipt: null, blocked: { code: outcome.code, reason: outcome.reason } };
  }
  const priorArt = latestIssueArtifact(opts.issueId, VERIFICATION_RECEIPT_KIND);
  let previousKey: string | null = null;
  if (priorArt?.contentJson) {
    try {
      previousKey = verificationAdvanceKey(parseVerificationReceipt(JSON.parse(priorArt.contentJson)));
    } catch {
      previousKey = null;
    }
  }
  const advance = advanceVerificationOnce({
    previousKey,
    receipt: outcome.receipt,
    expectedSha: headShaHint,
    maxAgeMs,
    expectedCommands: commands,
  });
  if (!advance.advance && advance.code !== "already_advanced") {
    createIssueArtifact({
      issueId: opts.issueId,
      workerSessionId: opts.sessionId,
      kind: VERIFICATION_DIAGNOSTICS_KIND,
      author: "system",
      content: { code: advance.code, reason: advance.reason, ...advance.diagnostics },
    });
    return { receipt: null, blocked: { code: advance.code, reason: advance.reason } };
  }
  if (advance.advance) {
    createIssueArtifact({
      issueId: opts.issueId,
      workerSessionId: opts.sessionId,
      kind: VERIFICATION_RECEIPT_KIND,
      author: "system",
      content: outcome.receipt,
    });
  }
  return { receipt: outcome.receipt, blocked: null };
}

function loadPriorVerificationReceipt(
  issueId: string,
  currentHeadSha: string | null
): VerificationReceipt | undefined {
  const art = latestIssueArtifact(issueId, VERIFICATION_RECEIPT_KIND);
  if (!art?.contentJson) return undefined;
  try {
    const parsed = parseVerificationReceipt(JSON.parse(art.contentJson));
    const atHead = receiptForCurrentHead(parsed, currentHeadSha);
    if (!atHead) return undefined;
    const checksArt = latestIssueArtifact(issueId, "checks_evidence");
    if (checksArt?.contentJson) {
      try {
        const evidence = JSON.parse(checksArt.contentJson) as {
          snapshot?: unknown;
          headSha?: unknown;
        };
        if (receiptSupersededByFailedChecks(atHead, evidence)) return undefined;
      } catch {
        // ignore malformed checks evidence
      }
    }
    return atHead;
  } catch {
    return undefined;
  }
}

/**
 * The ticket requires verifying "draft PR identity, base SHA, and current head SHA" —
 * not just accepting whatever `gh pr view` returns. A review round found the original
 * code took `prView` on faith: wrong base, a PR number that silently changed between
 * rounds, or a stale `headRefOid` would all have been accepted as a clean handoff.
 * `localHead` is this process's own `git rev-parse HEAD` right after the push it just
 * performed — the actual ground truth `gh`'s view is checked against.
 *
 * NOT-255: draft-ness is deliberately NOT identity. A failed `retry_merge` undrafts
 * the PR before attempting the squash-merge (`ready-ci-gate.ts` runs `gh pr ready`
 * first), so a merge-failure repair/resume round legitimately starts with a non-draft
 * PR whose branch, base, number, and head still verify. Requiring `isDraft` here
 * turned that legitimate state into an `adapter_failure` loop no repair round could
 * exit. A non-draft PR whose branch/base/number/head all verify proceeds; the
 * identity-drift cases above still fail exactly as before.
 */
async function validatePrIdentity(
  prView: PrView,
  opts: { branchName: string; baseBranch: string; priorPrNumber: number | null; localHead: string }
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (prView.headRefName !== opts.branchName) {
    return { ok: false, reason: `PR head branch ${prView.headRefName} does not match the issue branch ${opts.branchName}` };
  }
  if (prView.baseRefName !== opts.baseBranch) {
    return { ok: false, reason: `PR base ${prView.baseRefName} does not match the issue base branch ${opts.baseBranch}` };
  }
  if (opts.priorPrNumber != null && opts.priorPrNumber !== prView.number) {
    return { ok: false, reason: `PR number changed from #${opts.priorPrNumber} to #${prView.number}` };
  }
  if (prView.headRefOid !== opts.localHead) {
    return { ok: false, reason: `gh reports head ${prView.headRefOid}, but the locally pushed HEAD is ${opts.localHead}` };
  }
  return { ok: true };
}

/**
 * NOT-110: right after a successful `git push`, `gh pr view`'s GraphQL-backed head can
 * briefly lag the real remote tip — the commit is already on `origin`, but the PR view
 * hasn't caught up yet. A one-shot mismatch there was indistinguishable from "the push
 * never actually happened" and got treated as an `adapter_failure` (burning an infra
 * retry) even though nothing was wrong. Poll `gh pr view` (by the already-identity-
 * validated PR number, same reason `pollPrChecks` prefers number over branch) until its
 * headRefOid catches up to `localHead`, or give up at the deadline — the caller's
 * `validatePrIdentity` then reports a real, persistent mismatch exactly as before. Both
 * `number` and `branch` are forwarded on every re-read, same selector the caller already
 * resolved `prView` with (NOT-82: never let a re-fetch regress to bare current-branch
 * inference).
 */
async function reconcilePrHead(
  github: GithubAdapter,
  opts: { cwd: string; number: number; branch: string; localHead: string; timeoutMs: number; intervalMs: number }
): Promise<PrView | null> {
  const deadline = Date.now() + opts.timeoutMs;
  const fetch = () => github.viewPr({ cwd: opts.cwd, number: opts.number, branch: opts.branch });
  let view = await fetch();
  while (view && view.headRefOid !== opts.localHead && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(opts.intervalMs, Math.max(deadline - Date.now(), 0))));
    view = await fetch();
  }
  return view;
}

/**
 * NOT-1403: promotion of an existing draft PR before its checks poll.
 * (This also satisfies the NOT-1401 repair round that first added a
 * conditional variant of this promotion on the placement branch: the
 * merge with main kept this fail-closed form as the single mechanism —
 * re-read + identity validation + `acceptSkipped: false` — instead of
 * running both promotions.)
 *
 * PR creation opens ready only when the trusted base is *recognized* as
 * draft-skipping; a PR opened as a draft before that detection existed (or
 * where it misses) would otherwise hand a `skipped` snapshot to review and
 * the reviewer/[ci] judgement would have no CI evidence for the final head.
 * At publish time the developer session has ended, so the coordinator —
 * never the worker, never a human asked to click ready — marks the draft
 * ready and the caller polls with `acceptSkipped: false`, discarding the
 * stale skipped draft snapshot until the ready-head run reports. A head
 * that moved during promotion is re-read here and rejected by the caller's
 * identity validation, exactly like a move during the poll.
 *
 * An adapter without `markPrReady` (legacy test fakes) cannot promote: the
 * helper is then a no-op and the caller keeps the pre-NOT-1403 poll.
 * Returns the re-read view on success, or a failure reason the caller wraps
 * in its own `adapter_failure` shape (branch already pushed, retryable).
 */
async function promoteDraftPrBeforeChecks(opts: {
  github: GithubAdapter;
  cwd: string;
  prView: PrView;
  branch: string;
}): Promise<{ promoted: boolean; prView: PrView } | { promoted: boolean; reason: string }> {
  if (!opts.prView.isDraft || !opts.github.markPrReady) return { promoted: false, prView: opts.prView };
  try {
    await opts.github.markPrReady({ cwd: opts.cwd, number: opts.prView.number });
  } catch (err) {
    return {
      promoted: true,
      reason: `could not mark draft PR #${opts.prView.number} ready before the checks poll: ${String(err)}`,
    };
  }
  const after = await opts.github.viewPr({ cwd: opts.cwd, number: opts.prView.number, branch: opts.branch });
  if (!after) {
    return {
      promoted: true,
      reason: `PR #${opts.prView.number} could not be re-verified after marking it ready`,
    };
  }
  return { promoted: true, prView: after };
}

/**
 * NOT-252: after a terminal `failure` poll with a freshly re-validated PR/head identity,
 * best-effort fetch the failing check names + a bounded sanitized log excerpt, persist
 * them in the existing `checks_evidence` artifact, and thread the prompt-ready summary
 * into `checks_failed.details` (routing prefers it; `buildDeveloperPrompt` carries it
 * into "Last failure" unchanged). Never throws; enrichment failures yield the shapeless
 * outcome and routing falls back to the exact generic reason. NOT-1845 exception: an
 * interrupted-only failure (cancelled/timed_out) is rerun once or held as CI
 * infrastructure instead of becoming a repair round (see below).
 */
async function checksFailedOutcome(opts: {
  github: GithubAdapter;
  cwd: string;
  prNumber: number;
  branch: string;
  headSha: string;
  issueId: string;
  sessionId: string;
  /** NOT-1845: anchors the CI wait a requested rerun defers into. */
  pollStartedAt?: string;
  /**
   * NOT-1845 repair: the poll's last snapshot. `"interrupted"` is a verdict
   * the poll already reached — if the enrichment re-read below is unavailable
   * (null or thrown), that verdict is preserved (wait, or hold past the wait
   * ceiling) instead of degrading to a generic `checks_failed`, which would
   * spend `ci_attempts` and queue a developer repair round.
   */
  lastSnapshot?: ChecksSnapshot | null;
  /**
   * NOT-1845 repair: the anchored CI-wait start (the prior deferral's
   * `checksWaitStartedAt`, else the poll start) so a preserved-interrupted
   * wait shares the NOT-311 ceiling across re-polls instead of resetting it
   * every round.
   */
  waitStartedAt?: string;
  /**
   * NOT-1902: the PR's base ref, forwarded to the evidence fetch so the
   * adapter compares the failed rollup with the exact current tip of
   * `origin/<baseRef>`. Absent (legacy callers/fakes) means no comparison.
   */
  baseRef?: string;
}): Promise<DeveloperOutcome> {
  const baseContent = { snapshot: "failure", prNumber: opts.prNumber, headSha: opts.headSha };
  let details: string | undefined;
  let extra: Record<string, unknown> = {};
  let evidence: ChecksFailureEvidence | null = null;
  try {
    evidence =
      (await opts.github.fetchChecksFailureEvidence?.({
        cwd: opts.cwd,
        number: opts.prNumber,
        branch: opts.branch,
        expectedHeadSha: opts.headSha,
        prNumber: opts.prNumber,
        ...(opts.baseRef ? { baseRef: opts.baseRef } : {}),
      })) ?? null;
    if (evidence) {
      details = evidence.details;
      extra = {
        failedChecks: evidence.failedChecks,
        excerpt: evidence.excerpt,
        excerptTruncated: evidence.excerptTruncated,
        logsUnavailable: evidence.logsUnavailable,
        // NOT-1902: the base evidence (both SHAs, run IDs, match reasons)
        // is recorded in checks_evidence for every compared observation.
        ...(evidence.baseComparison ? { baseComparison: evidence.baseComparison } : {}),
      };
    }
  } catch {
    // best-effort — fall through to the generic outcome below
    evidence = null;
  }
  // NOT-1902: a mixed rollup (some failures reproduced on the base tip,
  // some PR-only) keeps the repair path — but only for the PR-only
  // failures. The inherited diagnostics are stripped from the details and
  // excerpt threaded into the repair prompt, so the developer never chases
  // a failure the base already has. Real-adapter evidence arrives already
  // filtered; this makes hand-built evidence behave the same.
  const mixedComparison =
    evidence?.baseComparison?.status === "mixed" ? evidence.baseComparison : undefined;
  if (mixedComparison && mixedComparison.prOnlyChecks.length > 0 && !isRerunnableOnlyEvidence(evidence)) {
    const prOnlyChecks = mixedComparison.prOnlyChecks;
    // NOT-1902 repair round 3: no fallback to the whole-rollup excerpt —
    // matched and PR-only checks can share a run, so that excerpt carries
    // the inherited diagnostic. A PR-only check with no fingerprint
    // contributes no excerpt lines; the details still name it.
    const prOnlyExcerpt = prOnlyChecks
      .map((c) => c.failureEvidence)
      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      .join("\n");
    details = formatChecksFailureDetails({
      headSha: opts.headSha,
      prNumber: opts.prNumber,
      failedChecks: prOnlyChecks.slice(0, 10),
      excerpt: prOnlyExcerpt,
    });
    extra = { ...extra, failedChecks: prOnlyChecks, excerpt: prOnlyExcerpt };
  }
  // NOT-1845: an interrupted-only failure (every failed check cancelled/timed
  // out) never judged this code, so it must not become a repair round. Rerun
  // the interrupted run(s) once on the same head and wait on CI (no attempt
  // spent, no developer round); cancelled again on the same head — or a
  // rerun that cannot be requested — holds as CI infrastructure with the run
  // link. A genuine failure anywhere keeps today's checks_failed path below,
  // log excerpt and all.
  let interruptedOutcome: DeveloperOutcome | undefined;
  // NOT-1902: base-matched-only failures take this same rerun path as
  // interrupted-only ones (shared marker + newer-attempt evidence below).
  if (isRerunnableOnlyEvidence(evidence)) {
    const runIds = rerunnableRunIds(evidence);
    // NOT-1845 repair: the decision is per run against the durable markers.
    // A run never rerun on this head is rerun (even beside an already-rerun
    // run); a rerun already requested whose observation still shows the
    // pre-rerun attempt is GitHub lag, not a second cancellation — wait for
    // the rerun to register (bounded by the wait ceiling below); only a
    // newer attempt's own cancellation holds.
    const decision = classifyCiRerun(opts.issueId, opts.headSha, evidence);
    const waitStartedAt = opts.waitStartedAt ?? opts.pollStartedAt ?? new Date().toISOString();
    const conclusions = [...new Set(evidence.failedChecks.map((c) => c.conclusion))];
    const inheritedComparison = baseComparisonOf(evidence);
    const kindLabel = isInterruptedOnlyEvidence(evidence)
      ? `CI interrupted (${conclusions.join(", ")})`
      : `CI failure reproduced on base ${inheritedComparison?.baseSha ?? "(unknown base)"} (${inheritedComparison?.matchedChecks.map((m) => m.name).join(", ") ?? ""})`;
    const firstLink = evidence.failedChecks.find((c) => c.detailsUrl)?.detailsUrl;
    const hold = (holdOpts: { alreadyRerun?: boolean; rerunError?: string }): DeveloperOutcome => ({
      kind: "checks_interrupted",
      reason: ciInfrastructureHoldReason({
        headSha: opts.headSha,
        prNumber: opts.prNumber,
        failedChecks: evidence!.failedChecks,
        baseComparison: baseComparisonOf(evidence),
        ...holdOpts,
      }),
      headSha: opts.headSha,
      prNumber: opts.prNumber,
      ...(firstLink ? { runUrl: firstLink } : {}),
    });
    if (decision.action === "hold") {
      interruptedOutcome = hold({ alreadyRerun: decision.alreadyRerun });
    } else if (decision.action === "wait_for_rerun") {
      interruptedOutcome = checksWaitCeilingExceeded(waitStartedAt)
        ? hold({ alreadyRerun: true })
        : {
            kind: "checks_pending",
            reason:
              `${kindLabel} on PR #${opts.prNumber} @ ${opts.headSha}; ` +
              `a rerun was already requested on this head and GitHub still reports the pre-rerun attempt — ` +
              `waiting for the rerun to register, no attempt spent`,
            branch: opts.branch,
            prNumber: opts.prNumber,
            headSha: opts.headSha,
            waitStartedAt,
          };
    } else if (!opts.github.rerunWorkflowRun) {
      interruptedOutcome = hold({});
    } else {
      const rerunSucceeded: string[] = [];
      try {
        for (const runId of decision.runIds) {
          await opts.github.rerunWorkflowRun({ cwd: opts.cwd, runId });
          rerunSucceeded.push(runId);
          // NOT-1845: persist this run's marker BEFORE requesting the next
          // rerun. With several interrupted runs, a later rerun failing (or
          // the process stopping) between calls must not leave an already-
          // succeeded rerun unmarked — recovery would rerun it a second time.
          createIssueArtifact({
            issueId: opts.issueId,
            workerSessionId: opts.sessionId,
            kind: "checks_evidence",
            author: "system",
            content: {
              ...baseContent,
              ...extra,
              ciInterrupted: { conclusions, runIds: [...rerunSucceeded] },
              ciRerunRequested: ciRerunMarkerPayload(opts.headSha, rerunSucceeded, evidence),
            },
          });
        }
        // Only a successful rerun consumes the one rerun: the marker is
        // persisted per successful run above (and folded into the artifact
        // below) before returning the CI wait.
        extra = {
          ...extra,
          ciInterrupted: { conclusions, runIds: rerunSucceeded },
          ciRerunRequested: ciRerunMarkerPayload(opts.headSha, rerunSucceeded, evidence),
        };
        interruptedOutcome = {
          kind: "checks_pending",
          reason:
            `${kindLabel} on PR #${opts.prNumber} @ ${opts.headSha}; ` +
            `reran the interrupted run(s) once on the same head — waiting for CI, no attempt spent`,
          branch: opts.branch,
          prNumber: opts.prNumber,
          headSha: opts.headSha,
          waitStartedAt,
        };
      } catch (err) {
        // Partial success stays marked: runs already rerun above keep their
        // per-run markers; the failed run consumed no rerun.
        if (rerunSucceeded.length > 0) {
          extra = {
            ...extra,
            ciRerunRequested: ciRerunMarkerPayload(opts.headSha, rerunSucceeded, evidence),
          };
        }
        interruptedOutcome = hold({ rerunError: err instanceof Error ? err.message : String(err) });
      }
    }
    if (interruptedOutcome?.kind === "checks_interrupted" || decision.action === "wait_for_rerun") {
      extra = { ...extra, ciInterrupted: { conclusions, runIds } };
    }
  } else if (!evidence && opts.lastSnapshot === "interrupted") {
    // NOT-1845 repair: the poll observed an interrupted-only rollup, but the
    // enrichment re-read is unavailable (null, thrown, or no adapter method),
    // so there are no run ids to rerun and no log to thread into a prompt.
    // The poll's interrupted verdict still stands — CI never judged this
    // head — so preserve it instead of falling through to `checks_failed`
    // below: wait on CI (anchored to the shared wait ceiling, so repeated
    // unavailable reads eventually hold), and once the ceiling is spent hold
    // as CI infrastructure. Fresher genuine evidence, when the re-read does
    // succeed, still wins via the branches above/below.
    const waitStartedAt = opts.waitStartedAt ?? opts.pollStartedAt ?? new Date().toISOString();
    extra = {
      ...extra,
      snapshot: "interrupted",
      ciInterrupted: { conclusions: [] as string[], runIds: [] as string[] },
      interruptedEvidenceUnavailable: true,
    };
    interruptedOutcome =
      checksWaitCeilingExceeded(waitStartedAt)
        ? {
            kind: "checks_interrupted",
            reason:
              `CI infrastructure: the interrupted check on PR #${opts.prNumber} @ ${opts.headSha} ` +
              `could not be rerun because its failure evidence stayed unavailable past the CI wait ceiling, ` +
              `so it holds here instead of spending a repair round on code CI never judged.`,
            headSha: opts.headSha,
            prNumber: opts.prNumber,
          }
        : {
            kind: "checks_pending",
            reason:
              `CI interrupted on PR #${opts.prNumber} @ ${opts.headSha}; ` +
              `rerun evidence unavailable — waiting for CI, no attempt spent`,
            branch: opts.branch,
            prNumber: opts.prNumber,
            headSha: opts.headSha,
            waitStartedAt,
          };
  }
  createIssueArtifact({
    issueId: opts.issueId,
    workerSessionId: opts.sessionId,
    kind: "checks_evidence",
    author: "system",
    content: { ...baseContent, ...extra },
  });
  if (interruptedOutcome) return interruptedOutcome;
  return details ? { kind: "checks_failed", details } : { kind: "checks_failed" };
}

/**
 * NOT-311: the `checksWaitStartedAt` persisted by a prior `checks_pending` deferral,
 * anchoring the overall wait ceiling across re-polls. Null on a first wait (or an
 * unparseable payload) — the caller then anchors at its own poll start.
 */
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
 * clocks span re-polls instead of restarting at each poll.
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
 * NOT-311: decide what a finished checks poll means. Returns a `checks_pending`
 * outcome when CI is still queued/running at the timeout (or reports no checks while
 * the base branch has a `pull_request` workflow — "not yet registered", never "no
 * CI"), and null when the caller stays on today's path (success, failure, an aborted
 * wait, or `none` with no workflow configured). Also yields the `checks.completed`
 * milestone reason for the wait cases.
 *
 * A missing/unknown workflow answer (no adapter method, unreadable base ref) waits
 * fail-closed: sending an unverified PR to review is the outcome this exists to
 * prevent, and the wait ceiling still bounds it.
 *
 * NOT-354: "no checks" on a CONFLICTING PR is not a queued wait — GitHub creates no
 * merge ref, so the workflow never starts. That case returns `conflicting` (and the
 * `conflicting` milestone reason) so the caller runs the base sync instead of
 * deferring. UNKNOWN mergeability is "not computed yet" and keeps today's wait.
 */
async function resolveChecksWait(opts: {
  github: GithubAdapter;
  cwd: string;
  prNumber: number;
  baseRef: string;
  headSha: string;
  branch: string;
  poll: PollChecksDetail;
  signal?: AbortSignal;
  payloadJson: string | null;
  pollStartedAt: string;
}): Promise<{
  pending: ChecksPendingOutcome | null;
  milestoneReason?: ChecksCompletedWaitReason;
  conflicting?: { waitStartedAt: string };
}> {
  const resumedWaitStartedAt = checksWaitStartedAtFromPayload(opts.payloadJson);
  const waitStartedAt = resumedWaitStartedAt ?? opts.pollStartedAt;
  const base = {
    kind: "checks_pending" as const,
    branch: opts.branch,
    prNumber: opts.prNumber,
    headSha: opts.headSha,
    waitStartedAt,
  };
  const noChecks = opts.poll.result === "none" || (opts.poll.result === "timeout" && opts.poll.lastSnapshot === "none");
  if (noChecks) {
    let hasWorkflow: boolean | null = null;
    try {
      hasWorkflow = (await opts.github.hasPullRequestWorkflow?.({ cwd: opts.cwd, baseRef: opts.baseRef })) ?? null;
    } catch {
      hasWorkflow = null;
    }
    if (hasWorkflow === false) {
      return { pending: null, milestoneReason: "none_no_workflow" };
    }
    let mergeable: PrMergeableState = "UNKNOWN";
    try {
      mergeable = (await opts.github.prMergeableState?.({ cwd: opts.cwd, number: opts.prNumber })) ?? "UNKNOWN";
    } catch {
      mergeable = "UNKNOWN";
    }
    if (mergeable === "CONFLICTING") {
      return { pending: null, milestoneReason: "conflicting", conflicting: { waitStartedAt } };
    }
    return {
      pending: { ...base, reason: "Waiting for CI (queued) - no attempt spent" },
      milestoneReason: "none_with_workflow",
    };
  }
  if (opts.poll.result === "timeout" && opts.poll.lastSnapshot === "pending" && !opts.poll.aborted && !opts.signal?.aborted) {
    // NOT-1890: ask whether the pending checks have started at all. Queued-only
    // time (behind a busy self-hosted runner) runs on its own bound and must
    // not spend the running ceiling; running time counts from when the checks
    // started. No detail (legacy fake, unreadable rollup) keeps NOT-311's
    // wall-clock-from-first-poll behavior exactly.
    let detail: Awaited<ReturnType<NonNullable<GithubAdapter["checksPendingDetail"]>>> = null;
    try {
      detail =
        (await opts.github.checksPendingDetail?.({
          cwd: opts.cwd,
          number: opts.prNumber,
          expectedHeadSha: opts.headSha,
        })) ?? null;
    } catch {
      detail = null;
    }
    if (!detail) {
      const milestoneReason = checksWaitCeilingExceeded(waitStartedAt) ? ("pending_ceiling" as const) : undefined;
      return {
        pending: { ...base, reason: "Waiting for CI (running) - no attempt spent" },
        ...(milestoneReason ? { milestoneReason } : {}),
      };
    }
    const anchors = checksWaitAnchorsFromPayload(opts.payloadJson);
    // NOT-1890 repair: when the running detail was observed — after the poll
    // finished. A poll can run up to CHECKS_POLL_TIMEOUT_MS and the job may
    // leave the runner queue near its end; anchoring at poll start would
    // charge that queued interval to the running ceiling.
    const detailObservedAt = new Date().toISOString();
    if (detail.phase === "queued_for_runner") {
      const queuedSince = anchors.queuedSince ?? waitStartedAt;
      const ceiling = checksPendingCeiling({ phase: detail.phase, queuedSince, waitStartedAt });
      return {
        pending: {
          ...base,
          reason: "Waiting for CI (queued for a runner) - no attempt spent",
          pendingPhase: detail.phase,
          pendingSince: queuedSince,
        },
        ...(ceiling.reason ? { milestoneReason: ceiling.reason } : {}),
      };
    }
    // Running: GitHub's reported start wins; without one, the persisted anchor
    // stands — or, when the wait was queued before, this poll is the first
    // running observation, so queue time is not retro-counted as running. The
    // anchor is the detail observation time, never the poll start (which
    // would charge in-poll queue time) nor the queued anchor. That also
    // covers a FIRST poll with no persisted anchor at all (`waitStartedAt`
    // there is just the poll start): the check may have left the queue near
    // the end of a poll lasting up to CHECKS_POLL_TIMEOUT_MS, and anchoring
    // at the poll start would charge that same in-poll queue interval here.
    // A resumed wait with a persisted `waitStartedAt` but no phase anchor
    // (prior polls read as unknown-phase) keeps that anchor instead: its
    // pending time was proven, just never proven queued.
    const runningSince =
      detail.startedAt ??
      anchors.runningSince ??
      (anchors.queuedSince || resumedWaitStartedAt == null ? detailObservedAt : waitStartedAt);
    const ceiling = checksPendingCeiling({ phase: detail.phase, runningSince, waitStartedAt });
    return {
      pending: {
        ...base,
        reason: "Waiting for CI (running) - no attempt spent",
        pendingPhase: detail.phase,
        pendingSince: runningSince,
      },
      ...(ceiling.reason ? { milestoneReason: ceiling.reason } : {}),
    };
  }
  // NOT-1403: the poll ran with `acceptSkipped: false` after a draft→ready
  // promotion and only ever saw the stale skipped draft snapshot — ready
  // alone did not start a run for this head. That is a CI wait (bounded by
  // the NOT-311 ceiling, then escalated there), never a clean handoff: a
  // skipped required check never passes.
  if (opts.poll.result === "timeout" && opts.poll.lastSnapshot === "skipped" && !opts.poll.aborted && !opts.signal?.aborted) {
    return {
      pending: { ...base, reason: "Waiting for CI (ready-head run not started) - no attempt spent" },
      milestoneReason: checksWaitCeilingExceeded(waitStartedAt) ? "pending_ceiling" : "skipped_after_ready",
    };
  }
  return { pending: null };
}

/**
 * NOT-354: a conflicting PR's CI wait runs the NOT-310 base sync (`checks_wait`
 * entry: plain push, never force/rebase, one sync + one repair round per episode)
 * from the effect, which still holds the lease. applyCompletion acts on the
 * result. A refusal (`skipped`) becomes the single escalation, never a wait.
 */
async function checksConflictOutcome(
  ctx: EffectContext,
  deps: DeveloperEffectDeps,
  opts: { branch: string; baseBranch: string; prNumber: number; headSha: string; waitStartedAt: string }
): Promise<DeveloperOutcome> {
  const sync = deps.conflictSync ?? runMergeConflictSync;
  const conflictReason =
    `PR #${opts.prNumber} conflicts with ${opts.baseBranch} (mergeable: CONFLICTING), ` +
    `so its CI cannot start.`;
  const base = {
    kind: "checks_conflicting" as const,
    branch: opts.branch,
    baseBranch: opts.baseBranch,
    prNumber: opts.prNumber,
    headSha: opts.headSha,
    waitStartedAt: opts.waitStartedAt,
  };
  let result: Awaited<ReturnType<typeof runMergeConflictSync>>;
  try {
    result = await sync({
      issueId: ctx.issue.id,
      instanceId: ctx.instance.id,
      repo: ctx.issue.repo,
      branch: opts.branch,
      baseBranch: opts.baseBranch,
      prNumber: opts.prNumber,
      mergeReason: conflictReason,
      entry: "checks_wait",
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    result = { outcome: "skipped", reason: `base sync errored: ${detail}` };
  }
  switch (result.outcome) {
    case "synced":
      return { ...base, sync: { result: "synced", headSha: result.headSha } };
    case "repair_needed":
      return {
        ...base,
        sync: {
          result: "repair",
          files: result.files,
        },
      };
    case "escalate":
      return { ...base, sync: { result: "escalate", reason: result.reason, evidence: result.evidence } };
    default:
      // skipped (or a merge-only outcome that cannot occur on this entry).
      return {
        ...base,
        sync: {
          result: "escalate",
          reason: `${conflictReason} Dealer could not sync ${opts.baseBranch}: ${
            result.outcome === "skipped" ? result.reason : result.outcome
          }`,
          evidence: { checksConflict: true },
        },
      };
  }
}

/**
 * NOT-976: red CI on a branch whose base advanced while a worker session was
 * running. The sibling scan deferred that advance (`active_worker`) and no
 * later path picked it up when the merge was textually clean — so CI kept
 * failing on tests/workflows the branch never received and every repair
 * attempt was wasted. Before this outcome becomes a CI repair attempt, run
 * the deferred sync (the same push-only `base_advanced` path an idle sibling
 * gets): a clean merge pushes the base and the outcome becomes a normal CI
 * wait on the new head (no CI attempt, no review round spent); a textual
 * conflict becomes the one conflict-repair round via `checks_conflicting`.
 * The sync runs as a deferred base sync, so earlier episode activity (a spent
 * repair round, an earlier push-only sync) does not block the merge attempt:
 * a clean merge still spends neither counter. The bound applies only to an
 * actual conflict — repair round spent → the sync escalates and this returns
 * null (no second repair round); otherwise `repair_needed` queues the one
 * round. Null — today's `checks_failed` stands — when nothing is pending,
 * the branch already contains the deferred base, this is the operator round
 * (its red CI holds, never repairs), or the sync refuses/escalates. The
 * caller must already have removed any checkout holding the branch.
 */
async function deferredBaseSyncOutcome(
  ctx: EffectContext,
  deps: DeveloperEffectDeps,
  opts: { repoPath: string; branch: string; baseBranch: string; prNumber: number; headSha: string; pollStartedAt: string }
): Promise<DeveloperOutcome | null> {
  if (isOperatorRoundPayload(ctx.workItem.payloadJson)) return null;
  const pending = pendingDeferredBaseSync(ctx.issue.id, ctx.instance.id);
  if (!pending) return null;
  const containsBase = await isAncestor(opts.repoPath, pending.baseSha, opts.headSha).catch(() => false);
  if (containsBase) return null;
  const waitStartedAt = checksWaitStartedAtFromPayload(ctx.workItem.payloadJson) ?? opts.pollStartedAt;
  const sync = deps.conflictSync ?? runMergeConflictSync;
  let result: Awaited<ReturnType<typeof runMergeConflictSync>>;
  try {
    result = await sync({
      issueId: ctx.issue.id,
      instanceId: ctx.instance.id,
      repo: ctx.issue.repo,
      branch: opts.branch,
      baseBranch: opts.baseBranch,
      prNumber: opts.prNumber,
      mergeReason:
        `${opts.baseBranch} advanced while a worker session was running; ` +
        `merging the deferred base advance before any CI repair attempt.`,
      entry: "base_advanced",
      expectedHeadSha: opts.headSha,
      deferredBaseSync: true,
    });
  } catch (err) {
    console.error("[coordinator] deferred base sync", opts.branch, err);
    return null;
  }
  if (result.outcome === "synced") {
    const headSha = result.headSha ?? opts.headSha;
    return {
      kind: "checks_pending",
      reason: `Synced ${opts.baseBranch} into PR #${opts.prNumber} (deferred base advance); waiting for CI on ${headSha.slice(0, 12)} - no attempt spent`,
      branch: opts.branch,
      prNumber: opts.prNumber,
      headSha,
      waitStartedAt,
    };
  }
  if (result.outcome === "repair_needed") {
    return {
      kind: "checks_conflicting",
      branch: opts.branch,
      baseBranch: opts.baseBranch,
      prNumber: opts.prNumber,
      headSha: opts.headSha,
      waitStartedAt,
      sync: {
        result: "repair",
        files: result.files,
      },
    };
  }
  return null;
}

/** What stops a first push: a real conflict, a base we could not fetch, or a probe
 * that established nothing. */
type PrePublishBlock = Extract<DeveloperOutcome, { kind: "base_conflict" | "base_fetch_failed" | "unpushed_commit" }>;

/**
 * NOT-355: before a developer branch's first push, fetch the base fresh and ask
 * `git merge-tree --write-tree` whether merging it into the branch would conflict.
 * Local git, so it never waits on GitHub's lazily computed mergeability. Returns null
 * to publish exactly as before — on `clean`, or on a git without `--write-tree` (the
 * only fail-open case) — and otherwise the outcome that blocks the push:
 * - conflict → `base_conflict` (applyCompletion queues the one repair round);
 * - base fetch failed → `base_fetch_failed` (NOT-197's network deferral), re-queued
 *   publish-only so the next run re-probes instead of re-running the agent;
 * - any other probe failure → `unpushed_commit`, a human decision with the commits kept.
 * `worktreePath` null probes the local branch ref from the repo (the publish-only
 * path). Every probe records one `base.probe` event. Never merges, rebases, or
 * force-pushes.
 */
async function prePublishBaseProbe(opts: {
  repoPath: string;
  worktreePath: string | null;
  branchName: string;
  baseBranch: string;
  /** NOT-1738: required — the fast-forward below may only ever move this
   * issue's finished developer checkout, never another issue's holder. */
  expectedIssueId: string;
  exec?: ProbeGitExec;
  emit: (intent: string, payload: Record<string, unknown>) => void;
}): Promise<PrePublishBlock | null> {
  const { repoPath, worktreePath, branchName, baseBranch } = opts;
  const headSha = await (worktreePath ? revParseHead(worktreePath) : revParseRef(repoPath, `refs/heads/${branchName}`)).catch(
    () => null
  );
  const common = { baseBranch, branch: branchName, headSha };
  const notPublished = (reason: string): PrePublishBlock => ({
    kind: "unpushed_commit",
    reason: `${reason}; branch ${branchName} was not published.`,
    branch: branchName,
    ...(worktreePath ? { worktreePath } : {}),
  });
  // A session's commits must survive on the local issue branch before its checkout
  // goes (strictly a fast-forward — the worker may have committed on a side branch).
  const keepCommits = async (): Promise<boolean> => {
    if (!worktreePath) return true;
    if (!headSha) return false;
    const kept = await fastForwardLocalBranchToSha({
      repo: repoPath,
      branch: branchName,
      sha: headSha,
      expectedIssueId: opts.expectedIssueId,
    }).catch(() => false);
    if (kept) await bestEffortRemove(repoPath, worktreePath);
    return kept;
  };

  const fresh = await fetchFreshBase(repoPath, baseBranch, developerEffectConfig.baseFetchTimeoutMs);
  if (!fresh.ok) {
    opts.emit(`Developer · base probe deferred: could not fetch ${baseBranch}`, {
      result: "deferred",
      reason: fresh.reason,
      ...common,
    });
    if (!(await keepCommits())) {
      return notPublished(`Could not fetch ${baseBranch} to probe for conflicts (${fresh.reason})`);
    }
    return { kind: "base_fetch_failed", reason: fresh.reason, publishBranch: branchName };
  }
  if (!headSha) {
    opts.emit(`Developer · base probe failed`, { result: "failed", reason: "branch head does not resolve", ...common });
    return notPublished(`Base conflict probe against ${baseBranch} failed (branch head does not resolve)`);
  }
  const probe = await probeBaseConflict({
    worktreePath: worktreePath ?? repoPath,
    baseRef: fresh.sha,
    headRef: worktreePath ? "HEAD" : `refs/heads/${branchName}`,
    exec: opts.exec,
  });
  if (probe.state === "skipped") {
    console.warn(`[dealer] base probe skipped for ${branchName}: ${probe.reason}`);
    opts.emit(`Developer · base probe skipped`, { result: "skipped", reason: probe.reason, baseSha: fresh.sha, ...common });
    return null;
  }
  if (probe.state === "error") {
    opts.emit(`Developer · base probe failed`, { result: "failed", reason: probe.reason, baseSha: fresh.sha, ...common });
    return notPublished(`Base conflict probe against ${baseBranch} failed (${probe.reason})`);
  }
  if (probe.state === "clean") {
    // NOT-1384: a clean merge-tree probe proves the base merges, not that the
    // head is marker-free — a head sitting on the coordinator's pinned marked
    // merge probes clean while still carrying markers. Reject those before
    // publishing (`git diff --check` plus a changed-file content scan).
    const markerFiles = await findUnresolvedConflictMarkers({
      repo: worktreePath ?? repoPath,
      baseSha: fresh.sha,
      headSha,
    }).catch(() => null);
    if (markerFiles === null) {
      opts.emit(`Developer · base probe failed`, { result: "failed", reason: "conflict-marker scan failed", baseSha: fresh.sha, ...common });
      return notPublished(`Base conflict-marker scan against ${baseBranch} failed`);
    }
    if (markerFiles.length > 0) {
      opts.emit(`Developer · branch carries unresolved conflict markers; not publishing`, {
        result: "conflict_markers",
        files: markerFiles,
        baseSha: fresh.sha,
        ...common,
      });
      return notPublished(
        `Branch ${branchName} still carries unresolved conflict markers in ${markerFiles.slice(0, 20).join(", ")}`
      );
    }
    opts.emit(`Developer · base probe clean`, { result: "clean", baseSha: fresh.sha, ...common });
    return null;
  }
  const files = probe.files.slice(0, CONFLICTING_FILES_MAX);
  opts.emit(`Developer · branch conflicts with ${baseBranch}; not publishing`, {
    result: "conflict",
    files: probe.files,
    baseSha: fresh.sha,
    ...common,
  });
  // The repair round continues from the local issue branch; keepCommits leaves the
  // checkout in place when it cannot fast-forward, for crash-recovery inspection.
  await keepCommits();
  return { kind: "base_conflict", branch: branchName, baseBranch, headSha, files };
}

/**
 * Infra retry that skips the agent: publish whatever the branch already carries. Uses the
 * issue repo as `gh` cwd and `origin/<branch>` as the verified head (any worktree was
 * already removed on the prior failure path).
 *
 * Two callers reach here. The post-push `adapter_failure` retry (routing.ts) arrives with
 * the branch already on origin and only the gh/PR/checks stage left to redo. A presumed-dead
 * reclaim (NOT-129) may instead arrive with commits that exist ONLY locally — the attempt
 * died between `git commit` and the coordinator's push — so this also pushes when, and only
 * when, the local branch is strictly ahead of its remote-tracking ref.
 */
async function runPublishOnlyHandoff(
  ctx: EffectContext,
  deps: DeveloperEffectDeps,
  branchName: string
): Promise<DeveloperOutcome> {
  const { issue, workItem, instance } = ctx;
  const sessionId = workItem.workerSessionId!;
  const taskSnapshot = getTaskSnapshot(issue);
  const round = workItem.round;
  const stage = issue.status;

  let cwd: string;
  let baseBranch: string;
  try {
    const checkout = await ensureIssueRepoCheckout(issue.repo);
    cwd = checkout.repoPath;
    baseBranch = resolveCheckoutBaseBranch(issue.baseBranch, checkout);
    syncIssueBaseBranch(issue, baseBranch);
  } catch (err) {
    // Same outcome shape as the main developer checkout path — legacy local paths that
    // no longer exist (or clone failures) must not escape as an uncaught throw.
    return {
      kind: "adapter_failure",
      reason: `repository checkout failed: ${String(err)}`,
      publishable: { branch: branchName },
    };
  }

  const milestone = (
    type: Parameters<typeof emitSessionMilestone>[0]["type"],
    intent: string,
    payload?: unknown
  ) =>
    emitSessionMilestone({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      workerSessionId: sessionId,
      role: "developer",
      stage,
      round,
      type,
      intent,
      payload,
    });

  try {
    setLiveIntent(issue.id, `Developer · retrying GitHub publish (round ${round})`);

    // NOT-172: a publish-only run is inherently a retry over prior work — record the
    // reuse once per session (durable + idempotent, so a repeated run is a no-op).
    // Coordinator-only: no agent process, so this attempt adds zero agent waste.
    try {
      let publishRetryReason: string | null = null;
      try {
        if (workItem.payloadJson) {
          const parsed = JSON.parse(workItem.payloadJson) as { retryReason?: unknown };
          if (typeof parsed.retryReason === "string") publishRetryReason = parsed.retryReason;
        }
      } catch {
        // keep null
      }
      emitRetryReuse({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        workerSessionId: sessionId,
        role: "developer",
        stage,
        round,
        kinds: ["publish_only"],
        retryReason: publishRetryReason,
      });
    } catch {
      // reuse evidence must never fail the attempt itself
    }

    // Serialize fetch/push against the shared managed clone (same withRepoLock as
    // ensureIssueRepoCheckout / createRoleWorktree) so concurrent issues on one repo
    // cannot race repo-root git metadata.
    const publishGit = await withRepoLock(cwd, async (): Promise<
      | { kind: "early"; outcome: DeveloperOutcome }
      | { kind: "ok"; remoteHead: string }
    > => {
      // Only a branch strictly ahead of origin is pushed here: the post-push retry path must
      // keep touching the remote not at all, and a local ref that has somehow fallen BEHIND
      // origin (someone pushed outside the coordinator) must not be turned into a rejected
      // push and a spurious escalation — origin is the better artifact in that case.
      const progress = await inspectBranchProgress({
        repo: cwd,
        branch: branchName,
        baseRefs: baseRefCandidates(issue),
        fetch: true,
      });
      if (progress.state === "unpushed") {
        // NOT-355: commits origin has never seen (a reclaim, or a probe deferred on a
        // base fetch) get the same pre-publish probe as a live attempt's first push.
        if (!(await refExists(cwd, `refs/remotes/origin/${branchName}`))) {
          const blocked = await prePublishBaseProbe({
            repoPath: cwd,
            worktreePath: null,
            branchName,
            baseBranch,
            expectedIssueId: issue.id,
            exec: deps.probeGitExec,
            emit: (intent, payload) => milestone("base.probe", intent, payload),
          });
          if (blocked) return { kind: "early", outcome: blocked };
        }
        // NOT-1315 repair: same publication fence as the live path — a
        // publish-only holder whose lease was lost/reclaimed must not push.
        if (!leaseStillHeld(workItem)) {
          return { kind: "early", outcome: { kind: "session_failed", reason: LEASE_LOST_REASON } };
        }
        setLiveIntent(
          issue.id,
          `Developer · pushing ${progress.unpushed} recovered commit${progress.unpushed === 1 ? "" : "s"} (round ${round})`
        );
        const recovered = await pushBranchRef({
          repo: cwd,
          branch: branchName,
          lastKnownHeadSha: issue.headSha,
        });
        if (!recovered.ok) {
          // A hook refusal is deterministic and never reached the transport:
          // park naming its redacted line instead of the publish-only infra
          // retry (which would re-run the same hook verdict).
          if (recovered.hookRefused) {
            return {
              kind: "early",
              outcome: {
                kind: "push_hook_refused",
                reason: recovered.reason,
                branch: branchName,
              },
            };
          }
          // Same policy as a live attempt's push: a clean rejection is a human decision, a
          // tooling error is a bounded infra retry. Either way the commits stay on the branch.
          //
          // The retry must stay publish-only. A transient remote failure (DNS, a dropped
          // connection) says nothing about whether the work exists — it plainly still does, on
          // this branch — so dropping the marker here would spend the very ~40-minute agent
          // rerun this path was built to avoid, on the one failure most likely to be gone by
          // the next attempt.
          return {
            kind: "early",
            outcome: recovered.rejected
              ? {
                  kind: "unpushed_commit",
                  reason: recovered.reason,
                  recoveryCommands: recovered.facts?.recoveryCommands,
                  // NOT-221: the publish-only retry runs from the repo, not a worktree —
                  // no worktreePath, so a later push_with_lease resolves from the checkout.
                  branch: branchName,
                  ...(recovered.facts ? { pushFacts: recovered.facts } : {}),
                }
              : {
                  kind: "adapter_failure",
                  reason: `push of recovered branch ${branchName} failed: ${recovered.reason}`,
                  publishable: { branch: branchName },
                },
          };
        }
        milestone(
          "branch.pushed",
          `Developer · recovered branch pushed (${progress.unpushed} commit${progress.unpushed === 1 ? "" : "s"})`,
          {
            branch: branchName,
            commitsAhead: progress.ahead,
            recoveredCommits: progress.unpushed,
            // NOT-220: a lease-recovered rewrite is auditable — old and new SHA.
            ...(recovered.leasePush
              ? {
                  viaLeasePush: true,
                  oldSha: recovered.leasePush.oldSha,
                  newSha: recovered.leasePush.newSha,
                }
              : {}),
          }
        );
        // NOT-172: durable branch-pushed checkpoint at the existing success point.
        // Read-only: the push just updated the remote-tracking ref.
        try {
          const pushedSha = await revParseRef(cwd, `origin/${branchName}`).catch(() => null);
          emitCheckpointObserved({
            issueId: issue.id,
            workflowInstanceId: instance.id,
            workerSessionId: sessionId,
            role: "developer",
            stage,
            round,
            kind: "branch_pushed",
            observedSha: pushedSha,
            branch: branchName,
          });
        } catch {
          // checkpoint evidence must never fail the attempt itself
        }
      }

      await fetchRef(cwd, branchName);
      const remoteHead = await revParseRef(cwd, `origin/${branchName}`);
      return { kind: "ok", remoteHead };
    });
    if (publishGit.kind === "early") return publishGit.outcome;
    const remoteHead = publishGit.remoteHead;

    let prView = await deps.github.viewPr({ cwd, branch: branchName });
    if (issue.prNumber != null && !prView) {
      return {
        kind: "adapter_failure",
        reason: `Could not verify existing PR #${issue.prNumber} for ${branchName}; no replacement PR was created`,
      };
    }
    if (!prView) {
      // NOT-1315 repair: fence PR creation on the current lease token (see
      // the live path) — a stale publish-only holder opens no PR.
      if (!leaseStillHeld(workItem)) {
        return { kind: "session_failed", reason: LEASE_LOST_REASON };
      }
      setLiveIntent(issue.id, `Developer · opening draft PR (publish retry, round ${round})`);
      const prior = latestIssueArtifact(issue.id, "implementation_conclusion");
      let body = taskSnapshot.description;
      if (prior?.contentJson) {
        try {
          const parsed = JSON.parse(prior.contentJson) as { text?: string; prDescription?: string };
          if (typeof parsed.prDescription === "string" && parsed.prDescription.trim()) {
            body = parsed.prDescription;
          } else if (typeof parsed.text === "string" && parsed.text.trim()) {
            body = parsed.text.trim();
          }
        } catch {
          // keep description
        }
      }
      const bodyDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-pr-body-"));
      const bodyFilePath = path.join(bodyDir, "body.md");
      // NOT-1950: the issue's source closing line (if any) ends its PR body
      // on every emission (creation here, live creation and rewrites below).
      fs.writeFileSync(bodyFilePath, withTicketSourceClosingLine(issue, body));
      const created = await deps.github.createDraftPr({
        cwd,
        base: baseBranch,
        head: branchName,
        title: taskSnapshot.title,
        bodyFilePath,
      });
      fs.rmSync(bodyDir, { recursive: true, force: true });
      if (!created.ok) {
        return created.noCommits
          ? { kind: "no_pr" }
          : {
              kind: "adapter_failure",
              reason: `Branch already pushed (${branchName}); only draft PR create failed: ${created.reason}`,
              publishable: { branch: branchName },
            };
      }
      prView = await deps.github.viewPr({ cwd, branch: branchName });
      if (!prView) {
        return {
          kind: "adapter_failure",
          reason: `Branch already pushed (${branchName}); PR created but could not be re-verified via gh pr view`,
          publishable: { branch: branchName },
        };
      }
    }

    if (prView.headRefOid !== remoteHead) {
      prView =
        (await reconcilePrHead(deps.github, {
          cwd,
          number: prView.number,
          branch: branchName,
          localHead: remoteHead,
          timeoutMs: developerEffectConfig.headReconcileTimeoutMs,
          intervalMs: developerEffectConfig.headReconcileIntervalMs,
        })) ?? prView;
    }
    const identityOpts = {
      branchName,
      baseBranch,
      priorPrNumber: issue.prNumber,
      localHead: remoteHead,
    };
    const identity = await validatePrIdentity(prView, identityOpts);
    if (!identity.ok) {
      return {
        kind: "adapter_failure",
        reason: `Branch already pushed (${branchName}); ${identity.reason}`,
        publishable: { branch: branchName },
      };
    }

    // NOT-1250: publication is now verified (remoteHead === PR head) — bind
    // the proof recorded by the original attempt to the published head. This
    // path has no transcript to re-extract from, so the rebind carries the
    // stored state/proof forward unchanged. The payload names the
    // originating attempt's session (`redFirstProofSessionId`, set when the
    // publish-only item was enqueued); a reclaim whose dead attempt never
    // recorded a proof carries its session too, finds no row, and binds
    // nothing — an earlier round's proof must never be re-labelled onto a
    // head it never exercised. Items enqueued before that field existed
    // fall back to the latest unbound row inside the rebind helper.
    let redFirstSourceSession: string | null | undefined;
    try {
      const parsedPayload = workItem.payloadJson
        ? (JSON.parse(workItem.payloadJson) as { redFirstProofSessionId?: unknown })
        : {};
      if (typeof parsedPayload.redFirstProofSessionId === "string") {
        redFirstSourceSession = parsedPayload.redFirstProofSessionId;
      } else if (parsedPayload.redFirstProofSessionId === null) {
        redFirstSourceSession = null;
      }
    } catch {
      redFirstSourceSession = undefined;
    }
    rebindRedFirstProofToPublishedHead({
      issueId: issue.id,
      workerSessionId: sessionId,
      headSha: remoteHead,
      sourceWorkerSessionId: redFirstSourceSession,
    });

    // NOT-1403: an existing draft is promoted by the coordinator before the
    // poll, so the poll waits on the ready-head run instead of consuming the
    // stale skipped draft snapshot. A moved head fails identity exactly as a
    // move during the poll would.
    const promotion = await promoteDraftPrBeforeChecks({ github: deps.github, cwd, prView, branch: branchName });
    if ("reason" in promotion) {
      return {
        kind: "adapter_failure",
        reason: `Branch already pushed (${branchName}); ${promotion.reason}`,
        publishable: { branch: branchName },
      };
    }
    prView = promotion.prView;
    const promotionIdentity = await validatePrIdentity(prView, identityOpts);
    if (!promotionIdentity.ok) {
      return {
        kind: "adapter_failure",
        reason: `Branch already pushed (${branchName}); PR changed while being marked ready: ${promotionIdentity.reason}`,
        publishable: { branch: branchName },
      };
    }

    milestone("checks.started", `Developer · waiting on checks (publish retry, round ${round})`, {
      prNumber: prView.number,
      headSha: prView.headRefOid,
      ...(promotion.promoted ? { promotedFromDraft: true } : {}),
    });
    const pollStartedAt = new Date().toISOString();
    const poll = await pollPrChecksDetailed(deps.github, {
      cwd,
      timeoutMs: developerEffectConfig.checksPollTimeoutMs,
      intervalMs: developerEffectConfig.checksPollIntervalMs,
      signal: ctx.signal,
      number: prView.number,
      ...(promotion.promoted ? { acceptSkipped: false } : {}),
    });
    // NOT-311: pending/queued CI at the timeout (or no checks yet with a
    // `pull_request` workflow on the base) waits with backoff instead of spending
    // an infra attempt — resolved here so the milestone carries the wait reason.
    const wait = await resolveChecksWait({
      github: deps.github,
      cwd,
      prNumber: prView.number,
      baseRef: prView.baseRefName,
      headSha: prView.headRefOid,
      branch: branchName,
      poll,
      signal: ctx.signal,
      payloadJson: workItem.payloadJson,
      pollStartedAt,
    });
    const checks = poll.result;
    milestone("checks.completed", `Developer · checks ${checks}`, {
      snapshot: checks,
      prNumber: prView.number,
      headSha: prView.headRefOid,
      ...(wait.milestoneReason ? { reason: wait.milestoneReason } : {}),
    });

    const postPollView = await deps.github.viewPr({ cwd, branch: branchName });
    if (!postPollView) {
      return {
        kind: "adapter_failure",
        reason: `Branch already pushed (${branchName}); PR could not be re-verified after the checks poll`,
        publishable: { branch: branchName },
      };
    }
    const postPollIdentity = await validatePrIdentity(postPollView, identityOpts);
    if (!postPollIdentity.ok) {
      return {
        kind: "adapter_failure",
        reason: `Branch already pushed (${branchName}); PR changed while waiting on checks: ${postPollIdentity.reason}`,
        publishable: { branch: branchName },
      };
    }
    prView = postPollView;

    if (checks === "failure") {
      const failed = await checksFailedOutcome({
        github: deps.github,
        cwd,
        prNumber: prView.number,
        branch: branchName,
        headSha: prView.headRefOid,
        issueId: issue.id,
        sessionId,
        pollStartedAt,
        lastSnapshot: poll.lastSnapshot,
        waitStartedAt: checksWaitStartedAtFromPayload(workItem.payloadJson) ?? pollStartedAt,
        baseRef: prView.baseRefName,
      });
      // NOT-976: a deferred base advance syncs before this becomes a CI
      // repair attempt (a publish-only re-poll is where a still-red head
      // lands after an earlier deferral).
      const deferred = await deferredBaseSyncOutcome(ctx, deps, {
        repoPath: cwd,
        branch: branchName,
        baseBranch: prView.baseRefName,
        prNumber: prView.number,
        headSha: prView.headRefOid,
        pollStartedAt,
      });
      return deferred ?? failed;
    }
    createIssueArtifact({
      issueId: issue.id,
      workerSessionId: sessionId,
      kind: "checks_evidence",
      author: "system",
      content: { snapshot: checks, prNumber: prView.number, headSha: prView.headRefOid },
    });
    // NOT-354: a conflicting PR never gets checks — sync the base instead of waiting.
    if (wait.conflicting) {
      return checksConflictOutcome(ctx, deps, {
        branch: branchName,
        baseBranch: prView.baseRefName,
        prNumber: prView.number,
        headSha: prView.headRefOid,
        waitStartedAt: wait.conflicting.waitStartedAt,
      });
    }
    // NOT-311: still-waiting CI defers with backoff (no attempt spent) instead of
    // timing out the session. An aborted wait keeps today's `timed_out`.
    if (wait.pending) return wait.pending;
    if (checks === "timeout") return { kind: "timed_out" };

    await fetchRef(cwd, prView.baseRefName);
    const baseSha = await mergeBase({
      repo: cwd,
      base: `origin/${prView.baseRefName}`,
      head: prView.headRefOid,
    });

    return {
      kind: "clean_handoff",
      branch: branchName,
      headSha: prView.headRefOid,
      baseSha,
      prNumber: prView.number,
      prUrl: prView.url,
    };
  } catch (err) {
    // NOT-670: unreadable checks (token lacks Checks read and the fallback is
    // denied too) is a permission problem, not infra — escalate once without
    // spending an attempt instead of entering the adapter_failure retry loop.
    if (err instanceof ChecksUnreadableError) {
      return { kind: "checks_unreadable", reason: err.message };
    }
    // NOT-1933: a configured credential that is missing/classic/refused parks
    // once naming the owner — no retry, no fallback login.
    if (err instanceof GithubCredentialError) {
      return { kind: "github_credential_failed", reason: err.message };
    }
    return {
      kind: "adapter_failure",
      reason: String(err),
      publishable: { branch: branchName },
    };
  }
}

export async function runDeveloperEffect(
  ctx: EffectContext,
  rawDeps: DeveloperEffectDeps = defaultDeps
): Promise<DeveloperOutcome> {
  const { issue } = ctx;
  // NOT-1933: resolve this issue's repository credential once, before any
  // session spend. A configured-but-unusable credential parks here, once,
  // naming the owner — no child spawns and no other login is tried. A
  // matched token is bound to every git/gh child below (adapter env for
  // `gh`, async context for `git`); ambient owners behave exactly as today.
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
  const deps: DeveloperEffectDeps = { ...rawDeps, github: githubAdapterForRepo(rawDeps.github, issue.repo) };
  return runWithGithubCredential(bound, () => runDeveloperEffectInner(ctx, deps));
}

async function runDeveloperEffectInner(
  ctx: EffectContext,
  deps: DeveloperEffectDeps
): Promise<DeveloperOutcome> {
  const { issue, workItem, instance } = ctx;
  const sessionId = workItem.workerSessionId;
  if (!sessionId) return { kind: "session_failed" };

  let payload: {
    retryReason?: string | null;
    publishOnly?: boolean;
    branch?: string;
    scopeDecisionNote?: string | null;
    conflictRepair?: { baseBranch?: unknown; branch?: unknown; files?: unknown; failedHeadSha?: unknown; syncedHeadSha?: unknown; failureDetails?: unknown } | null;
    operatorRepairNote?: string | null;
    /** NOT-1302: recovery resume of a succeeded Runner job — adopt, don't resubmit. */
    runnerResume?: { jobId: string; cursor?: number | null; priorLogPath?: string | null; sawQueued?: boolean; ref?: string; headSha?: string; baseSha?: string } | null;
  } = {};
  try {
    if (workItem.payloadJson) payload = JSON.parse(workItem.payloadJson);
  } catch {
    payload = {};
  }
  // NOT-961: the issue's one automatic operator round (or an infra retry of it).
  const operatorRound = isOperatorRoundPayload(workItem.payloadJson) ? getOperatorRoundForIssue(issue.id) : null;
  let operatorReport: OperatorReportEnvelope | undefined;

  // No-agent infra retry: the branch already carries the work, so publish it — push only if
  // origin is behind (NOT-129's reclaim), then gh/PR/checks.
  if (payload.publishOnly) {
    // NOT-1950: a row whose seeded branch is somehow absent still derives
    // its source name here rather than the conventional one.
    const branchName =
      payload.branch?.trim() ||
      issue.branch ||
      ticketSourceBranchFor(issue) ||
      `issue-${issue.id}`;
    return runPublishOnlyHandoff(ctx, deps, branchName);
  }

  const session = getWorkerSession(sessionId);
  const snapshot = parseProfileSnapshot(session?.profileSnapshotJson);
  // NOT-305: opaque per-session Deck correlation UUID, persisted before spawn and
  // carried as observability metadata in every runtime launch config below.
  const deckCorrelationId = session?.deckCorrelationId ?? getOrAssignSessionCorrelationId(sessionId);
  let taskSnapshot = getTaskSnapshot(issue);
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
      role: "developer",
      stage,
      round,
      type,
      intent,
      payload,
    });

  // issue.branch is ground truth for the branch NAME (written on a verified
  // clean_handoff, seeded from Linear's branchName at intake — NOT-362 — or
  // from the external label at creation — NOT-1934), but
  // not for the branch's EXISTENCE: a seeded branch has no local ref and the
  // remote never saw it. A first-round attempt after an earlier retryable
  // failure in the SAME round (no_pr/session_failed/timed_out/checks_failed all remove
  // their worktree but leave the local branch ref behind) would otherwise re-run
  // `git worktree add -b <same name>` and fail with "branch already exists" — a review
  // round reproduced this directly. Check the branch itself, not just issue.branch, and
  // reuse it (preserving whatever local commits it already carries) when it's there
  // (resolveDeveloperWorktree cuts a nonexistent reuse-path branch fresh from base).
  const branchName =
    issue.branch ??
    ticketSourceBranchFor(issue) ??
    `issue-${issue.id}`;
  let repoPath: string;
  let desiredWorktreePath: string;
  let baseBranch: string;
  // NOT-1302: retained for the post-spawn Runner ref import below.
  let checkoutResolution: IssueRepoResolution | null = null;
  try {
    const checkout = await ensureIssueRepoCheckout(issue.repo);
    checkoutResolution = checkout;
    repoPath = checkout.repoPath;
    desiredWorktreePath = roleWorktreePathForResolution(checkout, sessionId, "developer");
    baseBranch = resolveCheckoutBaseBranch(issue.baseBranch, checkout);
    syncIssueBaseBranch(issue, baseBranch);
    taskSnapshot = getTaskSnapshot(issue);
    if (checkout.kind === "managed" && checkout.defaultBranch) {
      try {
        await fetchRef(repoPath, checkout.defaultBranch);
      } catch {
        /* local objects may still suffice */
      }
    }
  } catch (err) {
    return { kind: "adapter_failure", reason: `repository checkout failed: ${String(err)}` };
  }

  // NOT-362: a seeded issue.branch names a branch that exists nowhere yet — the
  // local ref is the only existence signal honest enough for reuse accounting
  // below (a seeded name must not count as "prior commits to reuse").
  const localBranchPreexists = await branchExists(repoPath, branchName);
  const reuseBranch = issue.branch != null || localBranchPreexists;

  let worktreePath: string;
  // NOT-172: whether the retry-resolution reused an existing checkout (source for
  // the retry-reuse record emitted once the retry begins).
  let worktreeReused = false;
  try {
    // Detects a leftover worktree from an earlier round/escalation that still holds this
    // branch (a plain `git worktree add` would collide with it and surface as an opaque
    // adapter_failure — the exact loop this ticket fixes). A clean leftover is reused in
    // place; a dirty/unpushed one is reported as a worktree_conflict escalation instead.
    // NOT-127: a leftover whose owning session still has a live process is neither adopted
    // nor escalated as a conflict — that is the same-worker case.
    const resolved = await resolveDeveloperWorktree({
      repo: repoPath,
      sessionId,
      branchName,
      baseBranch,
      reuseBranch,
      worktreePath: desiredWorktreePath,
      ownerLiveness: checkDeveloperWorktreeOwnerLiveness,
      fetchTimeoutMs: developerEffectConfig.baseFetchTimeoutMs,
      // NOT-917/NOT-987: an ordinary retry whose branch diverged from its base merges
      // the freshly fetched base in its clean worktree before launch and holds only on
      // a genuine conflict; a round that itself owns integrating the base keeps the
      // preserved branch instead: a NOT-355 conflict-repair round, or a repair round
      // on a published PR (base drift there is NOT-354/310 base sync's).
      divergentBase: payload.conflictRepair || issue.prNumber != null ? "integrate" : "stop",
      // Operator-rewrite resync: the last head Dealer pushed/verified proves a
      // reused worktree at exactly that tip holds no unpushed work, so a branch
      // rewritten on the remote while held may be reset to the new remote head.
      lastKnownHeadSha: issue.headSha ?? undefined,
    });
    if (resolved.kind === "base_unavailable") {
      // NOT-197: the pre-branch fetch failed or timed out — defer the start (no branch
      // was created, nothing spawned, no attempt spent) instead of falling back to the
      // stale local base.
      return { kind: "base_fetch_failed", reason: resolved.reason };
    }
    if (resolved.kind === "conflict") {
      return {
        kind: "worktree_conflict",
        path: resolved.path,
        reason: resolved.reason,
        recoveryCommands: resolved.recoveryCommands,
        ...(resolved.fingerprint ? { fingerprint: resolved.fingerprint } : {}),
      };
    }
    if (resolved.kind === "live_owner") {
      return {
        kind: "live_owner",
        path: resolved.path,
        ownerSessionId: resolved.ownerSessionId,
        reason: resolved.reason,
      };
    }
    worktreePath = resolved.path;
    worktreeReused = resolved.kind === "reused";
    if (resolved.kind === "reused" && resolved.remoteResync) {
      // Operator-rewrite resync landed before launch: the round starts from the
      // rewritten remote head, so its next push descends from the operator's head.
      milestone("worktree.resynced", `Developer · worktree resynced to rewritten origin/${branchName} (round ${round})`, {
        fromSha: resolved.remoteResync.fromSha,
        toSha: resolved.remoteResync.toSha,
        branch: branchName,
      });
    }
    if (resolved.kind === "reused" && resolved.salvage) {
      // NOT-280: a dead predecessor's dirt was committed on the issue branch (or found
      // already committed after a restart) — one durable checkpoint per salvage commit,
      // tied to the predecessor session when Dealer still has its row.
      // Unlike ordinary checkpoint evidence, this row is a deliverable: if it cannot be
      // persisted (after one retry) the attempt stops before spawning, leaving the clean
      // checkout and its salvage tip in place. The next Resume re-detects that tip
      // (`recovered`) and retries the idempotent insert; an unchanged failure keeps the
      // same fingerprint, so it reuses its human action instead of opening another.
      const salvage = resolved.salvage;
      const recordSalvage = () =>
        emitCheckpointObserved({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          workerSessionId: getWorkerSession(salvage.predecessorSessionId)
            ? salvage.predecessorSessionId
            : sessionId,
          role: "developer",
          stage,
          round,
          kind: "commit",
          observedSha: salvage.commitSha,
          origin: "salvage",
          branch: branchName,
          resumeSalvage: true,
        });
      let checkpointError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          recordSalvage();
          checkpointError = null;
          break;
        } catch (err) {
          checkpointError = err;
        }
      }
      if (checkpointError !== null) {
        const reason =
          `Salvage tip ${salvage.commitSha.slice(0, 7)} of dead session ${salvage.predecessorSessionId}'s work ` +
          `was committed on ${branchName} at ${worktreePath}, but its durable checkpoint could not be recorded: ` +
          `${checkpointError instanceof Error ? checkpointError.message : String(checkpointError)}. ` +
          "The checkout was left intact; Resume retries the checkpoint without re-committing.";
        return {
          kind: "worktree_conflict",
          path: worktreePath,
          reason,
          recoveryCommands: [`cd ${worktreePath}`, "git log --oneline -3", "# fix the Dealer database, then Resume"],
          fingerprint: await leftoverFingerprint(worktreePath, reason),
        };
      }
    }
    if (resolved.kind === "created" && resolved.baseSha) {
      // NOT-197: record the true branch point while it is known — the verified handoff
      // re-checks it via merge-base, but crash/timeout progress inspection below already
      // reads issue.baseSha.
      recordIssueBaseSha(issue.id, resolved.baseSha);
      issue.baseSha = resolved.baseSha;
    }
    // NOT-315: provision dependencies here, outside the sandbox, with network — the
    // builder sandbox has none, so an in-session install can never work. A throw
    // lands in the worktree-setup adapter_failure below: visible and
    // infra-retryable, never a silent hour-long stall. The session is not spawned.
    const depsResult = await ensureWorktreeDeps(worktreePath, {
      runner: deps.depsRunner,
      timeoutMs: developerEffectConfig.worktreeDepsTimeoutMs,
    });
    milestone("worktree.deps_ready", `Developer · dependencies ready (round ${round})`, {
      ...(depsResult.ran ? { ran: true as const } : { ran: false as const, reason: depsResult.reason }),
      durationMs: depsResult.durationMs,
    });
  } catch (err) {
    return { kind: "adapter_failure", reason: `worktree setup failed: ${String(err)}` };
  }

  patchRunningSession(sessionId, { worktreePath });
  milestone("worktree.ready", `Developer · worktree ready (round ${round})`, {
    worktreePath: shortWorktreePath(worktreePath),
  });

  // NOT-1458: a developer attempt is submitted as a Runner job listing the
  // frozen ticket files as input files — Dealer hands the verified stored
  // bytes to the job at submit and never copies them into its own worktree
  // (the node delivers them into its checkout). Every file is checked
  // against its frozen SHA-256 here, before any job is built or submitted,
  // with the same checks and error texts materialization always raised; a
  // failure fails the attempt closed with no spawn. Operator rounds carry
  // no files, and a runnerResume adopts an already-submitted job instead
  // of submitting one.
  let preparedInputFiles: ReturnType<typeof prepareSourceAttachmentInputs> = [];
  if (!operatorRound && !payload.runnerResume) {
    try {
      preparedInputFiles = prepareSourceAttachmentInputs(taskSnapshot.sourceAttachments);
    } catch (err) {
      const reason =
        err instanceof SourceAttachmentError
          ? err.message
          : `source attachment materialization failed: ${String(err)}`;
      return { kind: "adapter_failure", reason };
    }
  }

  // NOT-381: git-ignore the transient visual-QA directory before the session
  // spawns, so worker screenshots neither dirty the tree (which would break the
  // verification receipt's clean gate and the handoff's clean check) nor get
  // swept into a salvage commit — screenshots must never reach the product repo.
  try {
    ensureWorktreeExcluded(worktreePath, VISUAL_QA_EXCLUDE_LINE);
  } catch (err) {
    return { kind: "adapter_failure", reason: `visual-QA worktree exclude failed: ${String(err)}` };
  }

  // NOT-975: git-ignore the Muse sandbox's `.tbh-sandbox-mountpoint.<pid>` marker files
  // (unanchored, so any depth) before the session spawns, so the developer's own `git add -A`
  // and the coordinator's salvage/clean checks can never sweep them into a commit.
  try {
    ensureWorktreeExcluded(worktreePath, SANDBOX_MOUNTPOINT_EXCLUDE_LINE);
  } catch (err) {
    return { kind: "adapter_failure", reason: `sandbox-mountpoint worktree exclude failed: ${String(err)}` };
  }

  // NOT-172: capture the worktree HEAD as this session's input-SHA baseline before
  // the agent spawns — developer work items are never enqueued with an input SHA,
  // so without this the session_end fallback has
  // nothing per-session to compare against. Read-only `rev-parse`; a retry on a
  // reused branch baselines at the inherited tip, so only commits this session
  // adds count as its evidence. Persisted set-once: a restart re-entrant into the
  // same session keeps the original baseline.
  let samplerInputSha: string | null = session?.inputSha ?? null;
  try {
    const baselineHead = await revParseHead(worktreePath).catch(() => null);
    if (baselineHead && samplerInputSha === null) {
      try {
        setSessionInputSha(sessionId, baselineHead);
      } catch {
        // baseline persistence must never fail the attempt itself
      }
      samplerInputSha = baselineHead;
    }
  } catch {
    // baseline capture must never fail the attempt itself
  }

  const policy = snapshot?.permissionPolicy ?? roleCeiling("developer");

  // NOT-278: every runtime, Muse included, is fail-closed without a deck — nothing spawns.
  const isMuse = runtime === "muse_code";
  // NOT-225: marks the setup/spawn boundary for the outer catch below. Only a throw
  // before the worker's process exists is a "could not start" — anything after a
  // successful spawn (push, PR verify, checks poll) keeps the pre-existing
  // adapter_failure path, since the session did start, run, and possibly commit.
  let sessionStarted = false;
  try {
    if (!snapshot?.deckId) {
      await bestEffortRemove(repoPath, worktreePath);
      return {
        kind: "deck_failure",
        reason: "Agent profile has no Agent Deck — workers never start without one",
      };
    }
    // NOT-1392: no coordinator-side deck setup on the Runner path. The Runner
    // passes the assigned deck (the profile's deckId — the only Deck input)
    // directly via the job's launch headers; there is no NOT-1338 grant mint,
    // preflight, per-attempt MCP config, or grant cleanup here. The worker
    // asserts the fixed binding in-session (get_bound_deck ID check — see
    // prompts.ts `agentDeckSection`, mirroring the reviewer gate).
    milestone("deck.connected", `Developer · deck connected (round ${round})`, {
      deckId: snapshot.deckId,
    });

    // NOT-278: Muse is deck-bound like every other runtime, so the same brief rule applies.
    if (taskBriefIsComplete(taskSnapshot)) {
      milestone("brief.resolved", `Developer · brief ready (Task/AC complete)`, {
        resolution: "task_complete",
      });
    } else {
      milestone("brief.resolved", `Developer · brief via Agent Deck (Linear fetch)`, {
        resolution: "deferred_to_agent",
      });
    }

    const openFindings = listFindingsForIssue(issue.id).filter(
      (f) => f.status === "open" || f.status === "recurring"
    );
    const guidance = guidanceForNextSession(issue.id, sessionId);
    const retryReason = payload.retryReason ?? undefined;
    // NOT-272: the scope note rides only the work item queued by the resolution —
    // exactly this round reads it; nothing is re-read from the DB.
    const scopeDecisionNote =
      typeof payload.scopeDecisionNote === "string" && payload.scopeDecisionNote.trim()
        ? payload.scopeDecisionNote.trim()
        : undefined;
    // NOT-314: same one-shot ride for an operator_verification repair note.
    const operatorRepairNote =
      typeof payload.operatorRepairNote === "string" && payload.operatorRepairNote.trim()
        ? payload.operatorRepairNote.trim()
        : undefined;
    // NOT-314: the frozen snapshot's operator criteria, parsed here so the
    // worker never re-derives them — the section renders only when non-empty.
    // NOT-575: the same union the gate uses (AC text + structured contract).
    const operatorCriteria = operatorCriteriaForSnapshot(taskSnapshot);
    const hasOperatorCriteria = operatorCriteria.length > 0 ? operatorCriteria : undefined;
    // NOT-310: the conflict directive rides only the work item queued by the merge
    // path — exactly this round reads it; nothing is re-read from the DB. Shaped
    // defensively: a malformed directive renders nothing rather than breaking the
    // prompt (conflictRepairSection also guards on empty base/branch).
    const conflictRepair =
      payload.conflictRepair &&
      typeof payload.conflictRepair === "object" &&
      typeof payload.conflictRepair.baseBranch === "string" &&
      typeof payload.conflictRepair.branch === "string"
        ? {
            baseBranch: payload.conflictRepair.baseBranch,
            branch: payload.conflictRepair.branch,
            files: Array.isArray(payload.conflictRepair.files)
              ? payload.conflictRepair.files.filter((f): f is string => typeof f === "string")
              : [],
            // NOT-1534: post-sync CI-failure repair fields ride the same directive.
            ...(typeof payload.conflictRepair.failedHeadSha === "string" && payload.conflictRepair.failedHeadSha.trim()
              ? { failedHeadSha: payload.conflictRepair.failedHeadSha }
              : {}),
            ...(typeof payload.conflictRepair.syncedHeadSha === "string" && payload.conflictRepair.syncedHeadSha.trim()
              ? { syncedHeadSha: payload.conflictRepair.syncedHeadSha }
              : {}),
            ...(typeof payload.conflictRepair.failureDetails === "string" && payload.conflictRepair.failureDetails.trim()
              ? { failureDetails: payload.conflictRepair.failureDetails }
              : {}),
          }
        : undefined;
    let priorConclusion: string | undefined;
    let priorVerificationReceipt: VerificationReceipt | undefined;
    if (retryReason) {
      const prior = latestIssueArtifact(issue.id, "implementation_conclusion");
      if (prior?.contentJson) {
        try {
          const parsed = JSON.parse(prior.contentJson) as { text?: string };
          if (typeof parsed.text === "string" && parsed.text.trim()) {
            priorConclusion = parsed.text.trim();
          }
        } catch {
          // ignore malformed prior conclusion
        }
      }
      // SHA gate + reason gate: only carry when tip still matches AND this retry is not
      // checks_failed (local green at this SHA is what CI just rejected — do not tell the
      // agent to skip re-running).
      if (shouldCarryVerificationReceipt(retryReason)) {
        const currentHead = await revParseHead(worktreePath).catch(() => null);
        priorVerificationReceipt = loadPriorVerificationReceipt(issue.id, currentHead);
      }
    }
    const prompt = buildDeveloperPrompt({
      taskSnapshot,
      round: workItem.round,
      // NOT-961: the operator round classifies exactly the last review's findings.
      findings: operatorRound ? undefined : openFindings.length ? openFindings : undefined,
      ...(operatorRound
        ? {
            operatorRound: {
              trigger: operatorRound.trigger,
              findings: operatorRound.findings,
              // NOT-1008: the spent re-ask (count + payload-free error persisted on
              // the round) renders the corrected-report-only section — including
              // on an infra retry of the re-ask item, which reads the same record.
              ...(operatorRound.reportReaskAttempts > 0 && operatorRound.reportReaskError
                ? { reask: { error: operatorRound.reportReaskError } }
                : {}),
            },
          }
        : {}),
      retryReason,
      priorConclusion,
      priorVerificationReceipt,
      worktreePath,
      deckId: snapshot?.deckId ?? null,
      museDeveloper: isMuse,
      // NOT-381: runtime-aware visual-QA guidance (Muse preflight vs the
      // capable-runtime in-session attempt).
      runtime,
      guidance: guidance.length ? guidance : undefined,
      scopeDecisionNote,
      conflictRepair,
      operatorCriteria: hasOperatorCriteria,
      operatorRepairNote,
    });

    // NOT-83 review finding: the session is marked `running` (worker-loop.ts) before this
    // handler ever runs, so an abort landing during worktree setup/deck-bind above already
    // cancelled this item in the DB while nothing here had noticed yet — the heartbeat-
    // driven ctx.signal only trips on its next tick (up to COORDINATOR_HEARTBEAT_MS later),
    // which is too slow to reliably catch this before the real spawn. Re-check the item's
    // live status right before incurring that cost, and never remove the worktree here —
    // nothing has run in it yet, so leaving it is always safe, and force-removing it is
    // exactly what the abort contract (NOT-83) says never to do.
    if (!leaseStillHeld(workItem)) {
      return { kind: "session_failed" };
    }

    const logPath = developerSessionLogPath(sessionId);
    patchRunningSession(sessionId, { logPath, worktreePath });
    setLiveIntent(issue.id, `Developer · session running (round ${round})`);

    // NOT-172: when a retry/recovery begins, record which prior work it actually
    // reuses — existing resolution/recovery paths are the sources (reused
    // checkout, existing commit/branch, carried SHA-scoped receipt). A retry
    // with none of these is recorded with empty kinds: an explicit cold retry.
    if (retryReason) {
      try {
        const reuseKinds: Array<"worktree" | "commit" | "verification_receipt"> = [];
        if (worktreeReused) reuseKinds.push("worktree");
        if (priorVerificationReceipt) reuseKinds.push("verification_receipt");
        if (reuseBranch) {
          const ahead = await commitsAhead({
            worktreePath,
            baseRef: `origin/${baseBranch}`,
          }).catch(() => null);
          if ((ahead !== null && ahead > 0) || (ahead === null && localBranchPreexists)) {
            reuseKinds.push("commit");
          }
        }
        emitRetryReuse({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          workerSessionId: sessionId,
          role: "developer",
          stage,
          round,
          kinds: reuseKinds,
          retryReason,
        });
      } catch {
        // reuse evidence must never fail the attempt itself
      }
    }

    // NOT-1315: no activity sampler polls the session log while this Runner
    // attempt runs. The transcript is consumed once, in the spawn finally
    // below (`flushSessionActivity`); first-commit evidence comes from the
    // session-end fallback at the post-session checkpoints (NOT-172),
    // against the input-SHA baseline captured above.

    const spawnStartedAt = Date.now();
    // NOT-733 round 7: the login this worker session runs as. An operator
    // account switch while it runs must not re-key its cap onto the new
    // login — the snapshot travels into cap persistence below.
    const workerAccountKey = currentAccountKey(runtime);
    const agentModel = snapshot?.model ?? null;
    // NOT-1302: the temp-ref contract's base for a remote job is the
    // attempt's current input tip (samplerInputSha/HEAD — including commits
    // a reused issue branch already carries), never the merge base against
    // the base branch: a merge-base job would drop those commits and its
    // head could not fast-forward the real branch on import. Only computed
    // when remote placement is on; the local spawn never reads it.
    const runnerBaseSha = resolveRunnerBaseSha(
      samplerInputSha ?? (await revParseHead(worktreePath).catch(() => null)),
      issue.baseSha ?? null
    );
    let agentPid: number | null = null;
    // NOT-1822: a UI developer job requests the node browser only when it
    // passes the existing visual gate (capable runtime + rendered-UI evidence
    // demanded by the ticket) and a browser provider is offered. Every other
    // payload submits without requires; the prompt's unavailable receipt
    // remains the record when no browser is available in-session.
    const visualQaRequires = developerVisualQaRequires({
      role: operatorRound ? "operator" : "developer",
      runtime,
      renderedUiEvidence: needsRenderedUiEvidence(taskSnapshot),
      browserOffered: browserProviderOffered(),
    });
    let spawned;
    try {
      spawned = await deps.spawn({
        sessionId,
        runtime,
        policy,
        model: agentModel,
        effort: snapshot?.effort ?? null,
        // NOT-278/NOT-1392: the frozen profile deck is the only Deck input —
        // the Runner passes it directly. No grant or MCP material rides the job.
        deckId: snapshot?.deckId ?? null,
        // NOT-305: opaque per-session Deck correlation UUID → the Muse settings
        // `x-agent-deck-correlation-id` observability header.
        deckCorrelationId,
        prompt,
        cwd: worktreePath,
        timeoutMs: developerEffectConfig.sessionTimeoutMs,
        // NOT-1302: remote leased-job context (ignored by the local spawn).
        // Operator rounds are developer items; the job role names them so the
        // Runner applies the operator per-job profile.
        role: operatorRound ? "operator" : "developer",
        issueId: issue.id,
        repo: issue.repo,
        baseSha: runnerBaseSha,
        // NOT-1452: Dealer holds no placement setting. The wire builder
        // declares this job self-contained (placement {remote: true})
        // when it is a managed-repo coding attempt on a node CLI
        // runtime; operator rounds, local-path checkouts and muse_code
        // carry no placement.
        realBranch: branchName,
        runnerJobId: payload.runnerResume?.jobId ?? null,
        runnerCursor: payload.runnerResume?.cursor ?? null,
        runnerPriorLogPath: payload.runnerResume?.priorLogPath ?? null,
        runnerSawQueued: payload.runnerResume?.sawQueued ?? null,
        // NOT-1458: the frozen ticket files ride this developer job.
        ...(preparedInputFiles.length > 0 ? { inputFiles: preparedInputFiles } : {}),
        // NOT-1822: gated UI developer jobs request the node browser.
        ...(visualQaRequires ? { requires: visualQaRequires } : {}),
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
              role: "developer",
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
      });
    } catch (err) {
      // NOT-169: a spawn that threw after process creation still closes the agent
      // interval; a throw before onSpawn leaves setup evidence only (no fake agent).
      if (agentPid !== null) {
        try {
          emitAgentCompleted({
            issueId: issue.id,
            workflowInstanceId: instance.id,
            workerSessionId: sessionId,
            role: "developer",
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
      flushSessionActivity({ issueId: issue.id, role: "developer", round, logPath, workerSessionId: sessionId });
    }
    // NOT-225: deps.spawn resolved — the worker's process existed. Every throw from
    // here on (usage, receipt, push, PR verify, checks poll) is post-spawn and must
    // not be mislabeled as a session that could not start.
    sessionStarted = true;
    // NOT-1458: the job was accepted with its frozen files — record the
    // inputs milestone now (Dealer no longer materializes them locally).
    if (preparedInputFiles.length > 0) {
      milestone("inputs.materialized", `Developer · source attachments ready (round ${round})`, {
        files: preparedInputFiles.map((m) => m.path),
      });
    }
    // NOT-1315 repair: fence publication on the current lease token BEFORE
    // importing the Runner ref (or any later push/PR). A lease lost while the
    // Runner job ran — heartbeat abort still pending — makes this completion
    // stale: import nothing, push nothing, open no PR; the successor holding
    // the lease adopts or re-runs the attempt. The fenced applyCompletion CAS
    // alone cannot undo effects already taken, which is exactly the race
    // this check closes.
    if (!leaseStillHeld(workItem)) {
      return { kind: "session_failed", reason: LEASE_LOST_REASON };
    }
    const runner = spawned.runner;
    // NOT-1390: a Runner node fenced-pushes committed WIP to the attempt's
    // temporary ref even when the job then fails, times out, or is
    // cancelled. Resolve that published head up front and salvage it
    // through the same verified import the success path uses (fence, exact
    // head, descendant-of-base, fast-forward, conflict markers), so the
    // existing timeout/crash handling below sees a normal committed tip on
    // the real branch and retries from it. This is NOT the ordinary import:
    // succeeded attempts still import only below (#367), and an unsuccessful
    // attempt never continues to push/PR on this path — its original
    // failure/cancellation reason is retained and only gains a salvage note.
    // Absent or stale publication (no ref/head, or head still equal to the
    // base pin the coordinator exported pre-submit) salvages nothing and
    // cannot move the branch or mask that reason; a rejected import likewise
    // leaves the branch untouched (the import fence fails closed).
    let salvagedRunnerSha: string | null = null;
    let salvagedRunnerNote = "";
    // NOT-1847 (repair): the code commit beneath a stripped visual-QA
    // transport commit on this attempt's SUCCEEDED import. An adoption
    // merge pushes a new stripped commit, while the receipt names this
    // code SHA; collection accepts it as a coordinator-verified alias and
    // persists the receipt bound to the pushed head.
    let runnerVisualQaCodeSha: string | null = null;
    const salvagePublishedRunnerHead = async (): Promise<void> => {
      if (!runner || runner.status === "succeeded" || runner.lost || runner.status === "lost") return;
      const unsuccessful =
        runner.status === "failed" ||
        runner.status === "timed_out" ||
        runner.status === "cancelled" ||
        Boolean(runner.cancelled) ||
        Boolean(spawned.timedOut);
      if (!unsuccessful) return;
      if (!runner.ref || !runner.headSha || !runner.baseSha) return;
      if (runner.headSha.toLowerCase() === runner.baseSha.toLowerCase()) return;
      if (!checkoutResolution) return;
      const imported = await importSpawnedRunnerRef({
        checkout: checkoutResolution,
        spawned,
        issueId: issue.id,
        sessionId,
        realBranch: branchName,
        worktreePath,
      });
      if (!imported.ok) return;
      salvagedRunnerSha = imported.sha;
      salvagedRunnerNote = ` Salvaged published Runner work at ${imported.sha} from the unsuccessful attempt.`;
      try {
        emitCheckpointObserved({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          workerSessionId: sessionId,
          role: "developer",
          stage,
          round,
          kind: "commit",
          observedSha: imported.sha,
          origin: "salvage",
          inputSha: samplerInputSha,
          branch: branchName,
        });
      } catch {
        // checkpoint evidence must never fail the attempt itself
      }
      if (imported.cleanupError) {
        console.warn(`[dealer] runner temp-ref cleanup pending for ${issue.id}: ${imported.cleanupError}`);
      }
    };
    // Runner held the job only because this client is usage-capped on every
    // node; Dealer cancelled the never-started job. Take the usage-cap path
    // (NOT-1257 fallback or visible park) instead of the cancel/abort path.
    if (runner?.usageCapped) {
      const cap = recordRunnerReportedUsageCap(runner.usageCapped, capacityAccountKey(runtime, agentModel), {
        jobId: runner.jobId,
      });
      await bestEffortRemove(repoPath, worktreePath);
      return { kind: "usage_capped", until: cap.unavailableUntil, reason: cap.reason, evidence: cap.evidence };
    }
    if (runner?.cancelled || runner?.status === "cancelled") {
      await salvagePublishedRunnerHead();
      // The lease fence above prevents an obsolete attempt aborting its successor.
      // NOT-1390: salvage the published head onto the branch first, then the
      // cancellation stands — aborting the issue means no retry is queued, so
      // a cancelled job is never restarted automatically.
      const reason = `Runner job cancelled${salvagedRunnerNote}`;
      abortIssue(issue.id, "system", undefined, { systemReason: reason });
      return { kind: "session_failed", reason }; // completion CAS sees the cancelled item
    }
    if (runner?.lost || runner?.status === "lost") {
      return { kind: "session_failed", reason: `Runner job lost on node ${runner.nodeId ?? "unknown"}` };
    }
    // No agent ran. Charge the infra budget without treating an empty
    // checkout as evidence that an agent made no coding progress.
    // NOT-1416: coded workspace-prep failures (`failure.code:
    // workspace_*`, e.g. workspace_ref_drift) carry no `run setup
    // failed:` prefix — they are setup failures too.
    if (
      runner?.status === "failed" &&
      (runner.reason?.startsWith("run setup failed:") || isRunnerSetupFailureCode(runner.failure?.code))
    ) {
      await bestEffortRemove(repoPath, worktreePath);
      // NOT-1361: a coded Runner failure leads with `<failure.code>:
      // <failure.reason>` (+ tail) instead of the bare setup reason; without a
      // failure object (older Runner) the setup reason stands byte-for-byte.
      // `runnerSetupFailed` preserves the setup-failure retry backoff, which
      // keyed off the `run setup failed:` prefix this text no longer carries.
      const setupReason =
        runnerFailureDiagnostic(runner.failure) ?? runner.reason ?? "run setup failed: Runner developer could not start";
      return {
        kind: "session_failed",
        reason: redactSensitive(setupReason).slice(0, 1000),
        runnerSetupFailed: true,
      };
    }
    // NOT-1390: salvage a failed/timed-out attempt's published head (above)
    // before the success-only import below and the timeout/crash handling
    // further down, so both see the salvaged tip as a normal local commit.
    await salvagePublishedRunnerHead();
    // NOT-1302: a remote attempt's work lands only on its fenced temporary
    // ref. Import + verify it here (coordinator-side, NOT-1301) and converge
    // the worktree onto it, so every check below — clean tree, push, PR
    // identity, CI — runs exactly as for a local session. A rejection is a
    // session failure: the real branch never moved and the temp ref is
    // preserved for inspection. PR authority stays with the coordinator.
    if (runner?.status === "succeeded") {
      if (!checkoutResolution) {
        return { kind: "session_failed", reason: "runner attempt import failed: no resolved checkout" };
      }
      const imported = await importSpawnedRunnerRef({
        checkout: checkoutResolution,
        spawned,
        issueId: issue.id,
        sessionId,
        realBranch: branchName,
        worktreePath,
      });
      if (!imported.ok) {
        return { kind: "session_failed", reason: imported.reason };
      }
      if (imported.visualQaCodeSha) {
        runnerVisualQaCodeSha = imported.visualQaCodeSha;
      }
      if (imported.cleanupError) {
        console.warn(`[dealer] runner temp-ref cleanup pending for ${issue.id}: ${imported.cleanupError}`);
      }
    }
    // NOT-307: stall evidence for every Muse session (timed out or not) — merged
    // into metadata_json while the row is still running, so the classifier and the
    // operator can read last-activity evidence whatever the outcome. Best-effort:
    // evidence must never fail the attempt it describes.
    if (spawned.muse) {
      try {
        mergeSessionMetadata(sessionId, museStallMetadata(spawned.muse));
      } catch {
        // ignore
      }
    }
    // NOT-169: exactly one agent.completed per spawned process, at child exit and before
    // any receipt mining, usage extraction, or validation. Raw outcome only — no
    // failure classification.
    if (agentPid !== null) {
      try {
        emitAgentCompleted({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          workerSessionId: sessionId,
          role: "developer",
          stage,
          round,
          runtime,
          // NOT-919: a Muse session reports only what the runtime confirmed (null when it
          // never did) — the requested model is not evidence that it ran.
          model: spawned.muse ? spawned.muse.confirmedModel : agentModel,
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

    // NOT-308 safety net: a Muse session that left the worktree dirty without a
    // single shell tool call is what a shell-less build looks like from the outside —
    // when the running version is not yet the confirmed baseline, re-verify it in the
    // background immediately (bypassing the error backoff) and escalate a `missing`
    // verdict on this issue. Fire-and-forget: never throws, never changes this outcome.
    // Dirtiness is read here, before salvage/commit handling below can clean the tree.
    if (runtime === "muse_code") {
      try {
        const dirtyAtSessionEnd = !(await isWorktreeClean(worktreePath).catch(() => true));
        museCapabilitySafetyNetAfterSession({
          issueId: issue.id,
          runtime,
          logPath: spawned.logPath,
          dirty: dirtyAtSessionEnd,
          // NOT-1191: the ended session's snapshot model associates the forced probe with
          // this session's Muse developer profile.
          model: agentModel,
        });
      } catch {
        // Observational only — the session outcome stands on its own.
      }
    }

    // NOT-130: record suite evidence even when the session later fails/times out — an
    // interrupted-but-verified tip must carry the receipt into the retry prompt.
    // `let`: a dirty successful attempt is salvaged into a commit below (NOT-275),
    // moving HEAD — verification then reruns against the salvaged SHA there.
    let { receipt: verificationReceipt, blocked: verificationBlocked } =
      await persistVerificationReceiptIfAny({
        issueId: issue.id,
        sessionId,
        logPath: spawned.logPath,
        worktreePath,
        repo: issue.repo,
        verification: deps.verificationRunner,
        signal: ctx.signal,
      });

    // NOT-172: durable checkpoints at the existing post-session success points.
    // All read-only and idempotent per (session, kind); NOT-1315 removed the
    // mid-session sampler, so the session_end commit emit below is primary.
    try {
      if (verificationReceipt) {
        emitCheckpointObserved({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          workerSessionId: sessionId,
          role: "developer",
          stage,
          round,
          kind: "verification_receipt",
          observedSha: verificationReceipt.headSha,
        });
      }
      const endHead = await revParseHead(worktreePath).catch(() => null);
      // A null baseline means HEAD was unreadable at session start, so a commit
      // here cannot be attributed to this session (it may be inherited from a
      // reused branch) — skip rather than misattribute.
      if (endHead && samplerInputSha && endHead !== samplerInputSha) {
        const endAhead = await commitsAhead({
          worktreePath,
          baseRef: `origin/${baseBranch}`,
        }).catch(() => null);
        if ((endAhead !== null && endAhead > 0) || (endAhead === null && localBranchPreexists)) {
          emitCheckpointObserved({
            issueId: issue.id,
            workflowInstanceId: instance.id,
            workerSessionId: sessionId,
            role: "developer",
            stage,
            round,
            kind: "commit",
            observedSha: endHead,
            origin: "session_end",
            inputSha: samplerInputSha,
          });
        }
      }
    } catch {
      // checkpoint evidence must never fail the attempt itself
    }

    // Recorded unconditionally, before any early return below: cost is incurred the
    // moment the process runs, whether or not the session subsequently timed out,
    // exited non-zero, or failed later-stage verification.
    // Muse reports usage only in its on-disk session log, already parsed by the spawn; tokens stay
    // null when it did not report them and cost is always null (Muse has no cost figure, NOT-177).
    const usage = spawned.muse
      ? {
          // Muse input excludes cache (same as Claude); sum so TOKENS IN matches volume.
          tokensIn: totalTokensInFromMuseUsage(spawned.muse.usage),
          tokensOut: spawned.muse.usage.outputTokens,
          costUsd: spawned.muse.usage.costUsd,
        }
      : extractSpawnUsage(spawned.logPath, runtime, agentModel);
    recordUsageEvent({
      issueId: issue.id,
      workerSessionId: sessionId,
      role: "developer",
      runtime,
      // What actually ran: Muse's server-confirmed model (null when unconfirmed — NOT-919 never
      // credits the requested model), else what the frozen profile asked for.
      model: spawned.muse ? spawned.muse.confirmedModel : (snapshot?.model ?? null),
      durationMs: Date.now() - spawnStartedAt,
      ...usage,
    });

    // NOT-181: Muse cannot disable `cron_*`, so a session that touched any is failed and handed to
    // the operator before anything else is decided. Detection only — a scheduled job could already
    // have fired inside the process; its per-attempt data dir (and the job store in it) is gone.
    if (spawned.muse && spawned.muse.cronCalls.length > 0) {
      const cronTraceBlob = operatorRound ? writeRedactedOperatorLog(spawned.logPath) : spawned.logPath;
      createIssueArtifact({
        issueId: issue.id,
        workerSessionId: sessionId,
        kind: "developer_transcript",
        author: "system",
        ...(cronTraceBlob ? { blobPath: cronTraceBlob } : { content: { redacted: true, unavailable: true } }),
      });
      return {
        kind: "muse_cron_used",
        reason:
          `muse_cron_used: the Muse session called ${[...new Set(spawned.muse.cronCalls)].join(", ")}, ` +
          `which Muse cannot disable. Worktree ${worktreePath} and session log ${spawned.logPath} were left ` +
          `for inspection; nothing was pushed.`,
        path: worktreePath,
        logPath: spawned.logPath,
      };
    }

    const usageCap = spawned.muse
      ? recordMuseUsageCap(spawned.muse.failure, Date.now(), { observedAccountKey: workerAccountKey })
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
      if (!clean) {
        return {
          kind: "dirty_worktree",
          reason: reasonForDirtyWorktree(spawned.logPath, runtime),
          path: worktreePath,
          recoveryCommands: dirtyWorktreeRecoveryCommands(repoPath, worktreePath),
        };
      }

      const sessionOk = !spawned.timedOut && spawned.exitCode === 0;
      const ahead = await commitsAhead({
        worktreePath,
        baseRef: `origin/${baseBranch}`,
      }).catch(() => 0);

      // NOT-117: a successful clean tip must continue to push/PR. Cap is already recorded
      // for future agent spawns; deferring here discarded the tip and the resume prompt
      // looked like a blank round-1 rebuild.
      if (!(sessionOk && ahead > 0)) {
        await bestEffortRemove(repoPath, worktreePath);
        return {
          kind: "usage_capped",
          until: usageCap.unavailableUntil,
          reason: usageCap.reason,
          evidence: usageCap.evidence,
          ...(ahead > 0
            ? {
                resume: {
                  retryReason:
                    "Prior developer session was deferred for a usage cap after local commits existed. Continue from the existing branch — do not re-implement from scratch." +
                    // NOT-1390: name the exact salvaged Runner head when the cap deferral carries one.
                    (salvagedRunnerSha ? salvagedRunnerNote : ""),
                },
              }
            : {}),
        };
      }
    }

    if (spawned.timedOut || spawned.exitCode !== 0) {
      const stderr = runner?.failure?.stderrTail;
      // NOT-1361: a coded Runner failure leads with `<failure.code>:
      // <failure.reason>` followed by its bounded stderr tail; without a
      // coded failure (older Runner, or a tail-only failure) the legacy
      // `reason: stderrTail` join stands byte-for-byte. (This supersedes
      // the NOT-1416 diagnostic the real-Runner fixture first forced.)
      const diagnostic =
        runnerFailureDiagnostic(runner?.failure) ??
        [runner?.reason, typeof stderr === "string" ? stderr.trim() : null].filter(Boolean).join(": ");
      const crashReason = diagnostic ? redactSensitive(diagnostic).slice(0, 1000) : reasonForSessionCrash({
        timedOut: Boolean(spawned.timedOut),
        logPath: spawned.logPath,
        runtime,
        idle: idleCrashInfoFor(spawned),
      });
      // NOT-1390: the original failure/cancellation reason leads; a salvaged
      // published Runner head is appended as a note so the retry prompt
      // continues from that exact commit without masking why it retries.
      const effectiveCrashReason = salvagedRunnerSha ? `${crashReason}${salvagedRunnerNote}` : crashReason;
      // NOT-145: on infra death, never wipe uncommitted WIP. Prefer a salvage tip on the
      // issue branch (durable checkpoint — parent NOT-143) so retry_developer can continue;
      // only when auto-commit fails do we preserve the dirty checkout and escalate with
      // path + recovery (same actionability as worktree_conflict / NOT-137).
      //
      // Pre-NOT-145 this returned dirty_worktree immediately when dirty (preserving the
      // checkout so the next add wouldn't collide). Salvage is strictly better: the tip is
      // reusable, and the worktree can be removed cleanly for the retry.
      const clean = await isWorktreeClean(worktreePath).catch(() => false);
      if (!clean) {
        const salvageKind = spawned.timedOut ? "timeout" : "crash";
        const salvaged = await salvageDirtyWorktree(worktreePath, salvageKind);
        if (salvaged.ok) {
          // NOT-172: durable salvage-commit checkpoint at the existing success point.
          try {
            emitCheckpointObserved({
              issueId: issue.id,
              workflowInstanceId: instance.id,
              workerSessionId: sessionId,
              role: "developer",
              stage,
              round,
              kind: "commit",
              observedSha: salvaged.commitSha,
              origin: "salvage",
              inputSha: samplerInputSha,
              branch: branchName,
            });
          } catch {
            // checkpoint evidence must never fail the attempt itself
          }
          // Measure progress while the worktree still exists (same rule as the clean
          // timeout/crash path below), then remove. Salvage always lands ≥1 tip commit.
          const salvageNote = `Salvaged uncommitted work as ${salvaged.message} (${salvaged.commitSha.slice(0, 7)}).`;
          const crashOutcome = await crashOrTimeoutOutcome({
            timedOut: Boolean(spawned.timedOut),
            reason: `${effectiveCrashReason} ${salvageNote}`,
            worktreePath,
            logPath: spawned.logPath,
            repoPath,
            branchName,
            baseBranch,
            baseSha: issue.baseSha,
          });
          // Lens (NOT-145 class post-salvage-remove-unchecked): only route infra retry when
          // the checkout is actually gone. If remove preserves (or throws), escalate with
          // path+recovery instead of retrying into a branch still held by a leftover tree.
          let removed = false;
          try {
            const removal = await safeRemoveWorktree({
              repo: repoPath,
              path: worktreePath,
              role: "developer",
              branchPushed: true,
            });
            removed = removal.removed === true;
          } catch {
            removed = false;
          }
          if (!removed) {
            const dirtyReason = reasonForDirtyWorktree(spawned.logPath, runtime);
            return {
              kind: "dirty_worktree",
              reason: `${dirtyReason} Salvage tip ${salvaged.message} (${salvaged.commitSha.slice(0, 7)}) landed but the worktree could not be removed for retry.`,
              path: worktreePath,
              recoveryCommands: dirtyWorktreeRecoveryCommands(repoPath, worktreePath),
            };
          }
          return crashOutcome;
        }
        // Salvage failed — do not remove. Escalate with actionable recovery.
        const dirtyReason = reasonForDirtyWorktree(spawned.logPath, runtime);
        return {
          kind: "dirty_worktree",
          reason: `${dirtyReason} Auto-commit salvage failed: ${salvaged.reason}`,
          path: worktreePath,
          recoveryCommands: dirtyWorktreeRecoveryCommands(repoPath, worktreePath),
        };
      }
      const crashOutcome = await crashOrTimeoutOutcome({
        timedOut: Boolean(spawned.timedOut),
        reason: effectiveCrashReason,
        worktreePath,
        logPath: spawned.logPath,
        repoPath,
        branchName,
        baseBranch,
        baseSha: issue.baseSha,
      });
      await bestEffortRemove(repoPath, worktreePath);
      return crashOutcome;
    }

    // Persisted as soon as the session itself completes — a review round found these
    // dropped on any later verification failure (checks failing, a gh error), even though
    // NOT-61 requires the conclusion/raw trace to stay available through the evidence API
    // regardless of how the handoff subsequently resolves.
    // NOT-961: operator rounds publish only redacted text on every evidence surface;
    // the structured report below is still parsed from the raw transcript (and
    // redacted itself before persistence), since redaction may alter its JSON.
    const answer = sessionAnswer(spawned.transcript);
    const evidenceTranscript = operatorRound ? redactSensitive(answer) : answer;
    const prDescription = extractPrDescription(evidenceTranscript);
    if (operatorRound) {
      // Persisted as soon as the session completes, so a publish-only retry of this
      // round still evaluates the same report. NOT-1008: the extraction error rides
      // beside it — a schema-failed (null) report would otherwise be
      // indistinguishable from a missing one on that replay.
      operatorReport = extractOperatorReport(spawned.transcript);
      try {
        updateOperatorRound(issue.id, { report: operatorReport.report, reportError: operatorReport.error ?? null });
      } catch (err) {
        console.warn(`[dealer] operator report persist failed for ${issue.id}: ${String(err)}`);
      }
    }
    createIssueArtifact({
      issueId: issue.id,
      workerSessionId: sessionId,
      kind: "implementation_conclusion",
      author: "agent",
      content: { text: extractConclusion(evidenceTranscript), prDescription },
    });
    const traceBlob = operatorRound ? writeRedactedOperatorLog(spawned.logPath) : spawned.logPath;
    createIssueArtifact({
      issueId: issue.id,
      workerSessionId: sessionId,
      kind: "developer_transcript",
      author: "system",
      ...(traceBlob ? { blobPath: traceBlob } : { content: { redacted: true, unavailable: true } }),
    });
    // NOT-1250: record the round's red-first proof beside the conclusion
    // artifact. Record-only: missing/malformed never fails, retries or
    // escalates the round (the persist helper itself never throws). Bound to
    // headSha null here — nothing is published yet (the no_pr check, base
    // probe, push and PR-identity validation are all still ahead, and a
    // dirty-worktree salvage may still move HEAD), so claiming the local
    // worktree SHA would report an unpublished head as published. It is
    // re-bound to the verified published head once PR identity validates
    // below; any earlier exit leaves the null binding intact.
    persistRedFirstProof({
      issueId: issue.id,
      workerSessionId: sessionId,
      transcript: evidenceTranscript,
      headSha: null,
    });

    // NOT-275: a clean exit (exitCode 0, not timed out, no usage cap) that leaves
    // the worktree dirty hit the same escalation as a crash before this — the
    // session did real ticket-scoped work but never ran `git commit`. Salvage
    // first (same mechanism as the crash/timeout path above): on success fall
    // through to push/PR as if the agent had committed itself; only when the
    // salvage commit itself fails do we escalate dirty_worktree with recovery.
    let salvagedSha: string | null = null;
    if (!(await isWorktreeClean(worktreePath))) {
      const salvaged = await salvageDirtyWorktree(worktreePath, "crash");
      if (!salvaged.ok) {
        return {
          kind: "dirty_worktree",
          reason: `${reasonForDirtyWorktree(spawned.logPath, runtime)} Auto-commit salvage failed: ${salvaged.reason}`,
          path: worktreePath,
          recoveryCommands: dirtyWorktreeRecoveryCommands(repoPath, worktreePath),
        };
      }
      salvagedSha = salvaged.commitSha;
      // NOT-172: durable salvage-commit checkpoint at the existing success point.
      try {
        emitCheckpointObserved({
          issueId: issue.id,
          workflowInstanceId: instance.id,
          workerSessionId: sessionId,
          role: "developer",
          stage,
          round,
          kind: "commit",
          observedSha: salvaged.commitSha,
          origin: "salvage",
          inputSha: samplerInputSha,
          branch: branchName,
        });
      } catch {
        // checkpoint evidence must never fail the attempt itself
      }
    }

    // NOT-1303 repair: the first verification pass ran while the worktree was
    // still dirty, so it produced neither a receipt nor blocked diagnostics —
    // and the salvage commit above just moved HEAD to a SHA no Runner job has
    // verified. Rerun verification now, pinned to the final salvaged SHA, so
    // a dirty successful attempt can advance exactly like a self-committed
    // one; a rejected rerun persists its diagnostics here and blocks below.
    if (isVerificationRunnerEnabled() && salvagedSha && !verificationReceipt && !verificationBlocked) {
      const rerun = await persistVerificationReceiptIfAny({
        issueId: issue.id,
        sessionId,
        logPath: spawned.logPath,
        worktreePath,
        repo: issue.repo,
        verification: deps.verificationRunner,
        signal: ctx.signal,
      });
      verificationReceipt = rerun.receipt;
      verificationBlocked = rerun.blocked;
      if (verificationReceipt) {
        try {
          emitCheckpointObserved({
            issueId: issue.id,
            workflowInstanceId: instance.id,
            workerSessionId: sessionId,
            role: "developer",
            stage,
            round,
            kind: "verification_receipt",
            observedSha: verificationReceipt.headSha,
          });
        } catch {
          // checkpoint evidence must never fail the attempt itself
        }
      }
    }

    const ahead = await commitsAhead({ worktreePath, baseRef: `origin/${baseBranch}` });
    if (ahead === 0) {
      await bestEffortRemove(repoPath, worktreePath);
      return { kind: "no_pr" };
    }

    // NOT-1303: with verification offload on, PR advancement requires the
    // offloaded receipt to still match the current HEAD and be fresh —
    // wrong SHA, a failed command, a missing result, or a stale receipt
    // stops here with diagnostics preserved (artifact + this reason) and
    // the worktree left in place; nothing is pushed.
    if (isVerificationRunnerEnabled()) {
      const headNow = await revParseHead(worktreePath).catch(() => null);
      const evaluation = verificationBlocked
        ? { ok: false as const, code: verificationBlocked.code, reason: verificationBlocked.reason }
        : evaluateVerificationReceipt(verificationReceipt, headNow ?? "", {
            maxAgeMs: deps.verificationRunner?.maxAgeMs ?? DEFAULT_VERIFICATION_MAX_AGE_MS,
          });
      if (!evaluation.ok) {
        return {
          kind: "session_failed",
          reason: `verification offload blocked PR advancement (${evaluation.code}): ${evaluation.reason}`,
        };
      }
    }

    // NOT-355: a branch never pushed before (no PR can exist yet) is probed against
    // the fresh base first — a conflicting branch gets a repair round, not a
    // conflicting draft PR CI never runs on. Published branches are NOT-354/310's.
    if (!(await refExists(worktreePath, `refs/remotes/origin/${branchName}`))) {
      const blocked = await prePublishBaseProbe({
        repoPath,
        worktreePath,
        branchName,
        baseBranch,
        expectedIssueId: issue.id,
        exec: deps.probeGitExec,
        emit: (intent, payload) => milestone("base.probe", intent, payload),
      });
      if (blocked) return blocked;
    }

    // NOT-1384: reject unresolved conflict markers before publishing. A
    // session that committed markers must not push a marker-laden head:
    // `git diff --check` + a changed-file scan against the fetched base.
    // Commits stay local in the preserved worktree for a human decision.
    const markerBaseSha = await revParseRef(worktreePath, `origin/${baseBranch}`).catch(() => null);
    const markerHeadSha = markerBaseSha ? await revParseHead(worktreePath).catch(() => null) : null;
    if (markerBaseSha && markerHeadSha) {
      const markerFiles = await findUnresolvedConflictMarkers({
        repo: worktreePath,
        baseSha: markerBaseSha,
        headSha: markerHeadSha,
      }).catch(() => null);
      if (markerFiles === null) {
        return {
          kind: "session_failed",
          reason: `conflict-marker scan against ${baseBranch} failed before publishing ${branchName}; nothing was pushed`,
        };
      }
      if (markerFiles.length > 0) {
        return {
          kind: "unpushed_commit",
          reason: `Branch ${branchName} still carries unresolved conflict markers in ${markerFiles.slice(0, 20).join(", ")}; branch was not published.`,
          branch: branchName,
          worktreePath,
        };
      }
    }

    // NOT-1315 repair: verification/salvage above can take as long as a Runner
    // wait — re-fence on the lease token immediately before the push so a
    // lease lost in between cannot publish the branch.
    if (!leaseStillHeld(workItem)) {
      return { kind: "session_failed", reason: LEASE_LOST_REASON };
    }
    setLiveIntent(issue.id, `Developer · pushing branch (round ${round})`);
    // NOT-220: pushBranch retries once with a lease pin when the divergence is
    // proven safe (remote tip is issue.headSha, remote-only commits
    // patch-equivalent locally). Anything else keeps the escalation below.
    const pushed = await pushBranch({
      worktreePath,
      branch: branchName,
      lastKnownHeadSha: issue.headSha,
    });
    if (!pushed.ok) {
      // A hook refusal is deterministic and never reached the transport: park
      // naming its redacted line — not divergence, no lease/rebase recovery,
      // no infra attempt. The worktree stays preserved either way.
      if (pushed.hookRefused) {
        return {
          kind: "push_hook_refused",
          reason: pushed.reason,
          branch: branchName,
          worktreePath,
        };
      }
      // Local commits preserved either way — never discarded, never force-retried
      // beyond the proven-equivalent lease recovery inside pushBranch. The worktree is
      // deliberately NOT removed here: it is the preserved checkout a later
      // push_with_lease resolution pushes from (NOT-221).
      return pushed.rejected
        ? {
            kind: "unpushed_commit",
            reason: pushed.reason,
            recoveryCommands: pushed.facts?.recoveryCommands,
            branch: branchName,
            ...(pushed.facts ? { pushFacts: pushed.facts } : {}),
            worktreePath,
          }
        : { kind: "adapter_failure", reason: pushed.reason };
    }
    milestone("branch.pushed", `Developer · branch pushed (${ahead} commit${ahead === 1 ? "" : "s"})`, {
      branch: branchName,
      commitsAhead: ahead,
      // NOT-220: a lease-recovered rewrite is auditable — old and new SHA.
      ...(pushed.leasePush
        ? { viaLeasePush: true, oldSha: pushed.leasePush.oldSha, newSha: pushed.leasePush.newSha }
        : {}),
    });
    // NOT-219: the worker may have committed on a side branch while this push just
    // published HEAD to the issue branch — the managed clone's local issue-branch ref
    // is then still at its pre-session tip. Fast-forward it to the pushed SHA so a
    // leftover worktree or later reuse never sees a stale ref. Strictly a
    // fast-forward: local-only commits are never discarded (and the next repair
    // round's fetch heals a ref this missed anyway), so this stays best-effort.
    const pushedHead = await revParseHead(worktreePath).catch(() => null);
    if (pushedHead) {
      await fastForwardLocalBranchToSha({ repo: repoPath, branch: branchName, sha: pushedHead, expectedIssueId: issue.id }).catch(() => false);
    }
    // NOT-172: durable branch-pushed checkpoint at the existing success point.
    try {
      emitCheckpointObserved({
        issueId: issue.id,
        workflowInstanceId: instance.id,
        workerSessionId: sessionId,
        role: "developer",
        stage,
        round,
        kind: "branch_pushed",
        observedSha: pushedHead,
        branch: branchName,
      });
    } catch {
      // checkpoint evidence must never fail the attempt itself
    }
    // From here on the branch is safely on the remote — a worktree removal on any
    // subsequent failure path loses nothing (bestEffortRemove is safe to call).

    // The coordinator already knows the exact generated branch — pass it explicitly
    // rather than asking `gh` to infer "the current branch" from upstream tracking, which
    // pushBranch's push does not reliably leave configured (NOT-82).
    let prView = await deps.github.viewPr({ cwd: worktreePath, branch: branchName });
    const prAlreadyExisted = prView !== null;
    if (issue.prNumber != null && !prView) {
      return {
        kind: "adapter_failure",
        reason: `Could not verify existing PR #${issue.prNumber} for ${branchName}; no replacement PR was created`,
      };
    }
    if (!prView) {
      // NOT-1315 repair: fence again immediately before PR creation — a lease
      // lost during the push must not let this zombie open the PR. The branch
      // is already pushed durably; the successor holder adopts it.
      if (!leaseStillHeld(workItem)) {
        return { kind: "session_failed", reason: LEASE_LOST_REASON };
      }
      setLiveIntent(issue.id, `Developer · opening draft PR (round ${round})`);
      const bodyDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-pr-body-"));
      const bodyFilePath = path.join(bodyDir, "body.md");
      fs.writeFileSync(
        bodyFilePath,
        withTicketSourceClosingLine(
          issue,
          (prDescription ?? extractConclusion(evidenceTranscript)) || taskSnapshot.description
        )
      );
      const created = await deps.github.createDraftPr({
        cwd: worktreePath,
        base: baseBranch,
        head: branchName,
        title: taskSnapshot.title,
        bodyFilePath,
      });
      fs.rmSync(bodyDir, { recursive: true, force: true });
      if (!created.ok) {
        await bestEffortRemove(repoPath, worktreePath);
        return created.noCommits
          ? { kind: "no_pr" }
          : {
              kind: "adapter_failure",
              reason: `Branch already pushed (${branchName}); only draft PR create failed: ${created.reason}`,
              publishable: { branch: branchName },
            };
      }
      prView = await deps.github.viewPr({ cwd: worktreePath, branch: branchName });
      if (!prView) {
        await bestEffortRemove(repoPath, worktreePath);
        return {
          kind: "adapter_failure",
          reason: `Branch already pushed (${branchName}); PR created but could not be re-verified via gh pr view`,
          publishable: { branch: branchName },
        };
      }
    }

    const localHead = await revParseHead(worktreePath);
    if (prView.headRefOid !== localHead) {
      prView =
        (await reconcilePrHead(deps.github, {
          cwd: worktreePath,
          number: prView.number,
          branch: branchName,
          localHead,
          timeoutMs: developerEffectConfig.headReconcileTimeoutMs,
          intervalMs: developerEffectConfig.headReconcileIntervalMs,
        })) ?? prView;
    }
    const identityOpts = { branchName, baseBranch, priorPrNumber: issue.prNumber, localHead };
    const identity = await validatePrIdentity(prView, identityOpts);
    if (!identity.ok) {
      await bestEffortRemove(repoPath, worktreePath);
      return {
        kind: "adapter_failure",
        reason: `Branch already pushed (${branchName}); ${identity.reason}`,
        publishable: { branch: branchName },
      };
    }

    // NOT-1250: the published head is now verified (localHead === PR head).
    // Replace the conclusion-time null-bound record with one bound to it, so
    // the latest artifact claims a head only once publication is verified.
    // Scoped to this session: only the proof this attempt recorded binds.
    rebindRedFirstProofToPublishedHead({
      issueId: issue.id,
      workerSessionId: sessionId,
      headSha: localHead,
      sourceWorkerSessionId: sessionId,
    });

    if (prAlreadyExisted && prDescription) {
      await bestEffortUpdatePrBody({
        github: deps.github,
        cwd: worktreePath,
        number: prView.number,
        // NOT-1950: every rewrite re-ends the body with the source's one
        // closing line, so a later round can never drop or duplicate it.
        body: withTicketSourceClosingLine(issue, prDescription),
        issueId: issue.id,
      });
    }

    // NOT-381/NOT-1847: collect the structured Visual QA receipt against the
    // just-pushed head, before the checks wait. Accepted screenshots move
    // to Dealer-owned storage and the transient worktree directory is
    // removed; a rejection is persisted loudly but never blocks the
    // handoff — visual QA is evidence for review, not a gate, so a bad
    // receipt must not burn another round. A Runner attempt's PNGs rode
    // the temp-ref transport commit and were extracted into this
    // worktree at import (the transport commit itself was stripped); a
    // named PNG that did not return degrades to explicit `unavailable`.
    try {
      const visual = collectDeveloperVisualQa({
        issueId: issue.id,
        sessionId,
        worktreePath,
        conclusion: extractConclusion(evidenceTranscript),
        expectedHeadSha: localHead,
        remoteAttempt: spawned.runner != null,
        // Adoption-merge alias: the receipt names the code commit beneath
        // the stripped transport commit, which the verified import proved
        // is this pushed head's parent lineage; collection normalizes the
        // persisted binding to `localHead`. Absent for local/fast-forward
        // attempts (where receipt SHA already equals the pushed head).
        ...(runnerVisualQaCodeSha ? { acceptedHeadShas: [runnerVisualQaCodeSha] } : {}),
      });
      if (visual.kind === "rejected") {
        console.warn(`[dealer] visual QA receipt rejected for ${issue.id}: ${visual.reason}`);
      }
    } catch (err) {
      // Evidence must never fail the handoff it describes.
      console.warn(`[dealer] visual QA collection failed for ${issue.id}: ${String(err)}`);
    }

    // NOT-1403: same promotion as the publish-retry path — an existing draft
    // (opened before create-time ready detection, or missed by it) is marked
    // ready by the coordinator now that the session has ended, and the poll
    // below discards the stale skipped snapshot instead of handing it to
    // review as CI evidence for the final head.
    const promotion = await promoteDraftPrBeforeChecks({ github: deps.github, cwd: worktreePath, prView, branch: branchName });
    if ("reason" in promotion) {
      await bestEffortRemove(repoPath, worktreePath);
      return {
        kind: "adapter_failure",
        reason: `${promotion.reason}`,
        publishable: { branch: branchName },
      };
    }
    prView = promotion.prView;
    const promotionIdentity = await validatePrIdentity(prView, identityOpts);
    if (!promotionIdentity.ok) {
      await bestEffortRemove(repoPath, worktreePath);
      return {
        kind: "adapter_failure",
        reason: `PR changed while being marked ready: ${promotionIdentity.reason}`,
        publishable: { branch: branchName },
      };
    }

    milestone("checks.started", `Developer · waiting on checks (round ${round})`, {
      prNumber: prView.number,
      headSha: prView.headRefOid,
      ...(promotion.promoted ? { promotedFromDraft: true } : {}),
    });
    const pollStartedAt = new Date().toISOString();
    const poll = await pollPrChecksDetailed(deps.github, {
      cwd: worktreePath,
      timeoutMs: developerEffectConfig.checksPollTimeoutMs,
      intervalMs: developerEffectConfig.checksPollIntervalMs,
      signal: ctx.signal,
      // prView.number is already identity-validated above — prefer it over branch (same
      // reviewer blocker as NOT-82's original fix: never let the checks-poll stage fall
      // back to a bare `gh pr view` either).
      number: prView.number,
      ...(promotion.promoted ? { acceptSkipped: false } : {}),
    });
    // NOT-311: pending/queued CI at the timeout (or no checks yet with a
    // `pull_request` workflow on the base) waits with backoff instead of spending
    // an infra attempt — resolved here so the milestone carries the wait reason.
    const wait = await resolveChecksWait({
      github: deps.github,
      cwd: worktreePath,
      prNumber: prView.number,
      baseRef: prView.baseRefName,
      headSha: prView.headRefOid,
      branch: branchName,
      poll,
      signal: ctx.signal,
      payloadJson: workItem.payloadJson,
      pollStartedAt,
    });
    const checks = poll.result;
    milestone("checks.completed", `Developer · checks ${checks}`, {
      snapshot: checks,
      prNumber: prView.number,
      headSha: prView.headRefOid,
      ...(wait.milestoneReason ? { reason: wait.milestoneReason } : {}),
    });

    // The poll can run for up to checksPollTimeoutMs (default 10 minutes) — re-fetch and
    // re-validate identity against the SAME localHead before trusting either the checks
    // or the SHA about to be handed to the reviewer. A review round found the original
    // code reused the pre-poll `prView` unconditionally: if the branch moved while this
    // process was waiting (another push, a zombie retry from a reclaimed lease), the
    // checks queried could describe a different commit than the one about to be recorded
    // as the verified handoff, breaking the exact-current-SHA contract.
    const postPollView = await deps.github.viewPr({ cwd: worktreePath, branch: branchName });
    if (!postPollView) {
      await bestEffortRemove(repoPath, worktreePath);
      return {
        kind: "adapter_failure",
        reason: `Branch already pushed (${branchName}); PR could not be re-verified after the checks poll`,
        publishable: { branch: branchName },
      };
    }
    const postPollIdentity = await validatePrIdentity(postPollView, identityOpts);
    if (!postPollIdentity.ok) {
      await bestEffortRemove(repoPath, worktreePath);
      return {
        kind: "adapter_failure",
        reason: `Branch already pushed (${branchName}); PR changed while waiting on checks: ${postPollIdentity.reason}`,
        publishable: { branch: branchName },
      };
    }
    prView = postPollView;

    if (checks === "failure") {
      const outcome = await checksFailedOutcome({
        github: deps.github,
        cwd: worktreePath,
        prNumber: prView.number,
        branch: branchName,
        headSha: prView.headRefOid,
        issueId: issue.id,
        sessionId,
        pollStartedAt,
        lastSnapshot: poll.lastSnapshot,
        waitStartedAt: checksWaitStartedAtFromPayload(workItem.payloadJson) ?? pollStartedAt,
        baseRef: prView.baseRefName,
      });
      await bestEffortRemove(repoPath, worktreePath);
      // NOT-976: the session has ended and its worktree is gone — run any
      // base advance the sibling scan deferred for this session before the
      // failure becomes a CI repair attempt on a branch missing the new base.
      const deferred = await deferredBaseSyncOutcome(ctx, deps, {
        repoPath,
        branch: branchName,
        baseBranch: prView.baseRefName,
        prNumber: prView.number,
        headSha: prView.headRefOid,
        pollStartedAt,
      });
      if (deferred) return deferred;
      return operatorReport && outcome.kind === "checks_failed" ? { ...outcome, operatorReport } : outcome;
    }
    createIssueArtifact({
      issueId: issue.id,
      workerSessionId: sessionId,
      kind: "checks_evidence",
      author: "system",
      content: { snapshot: checks, prNumber: prView.number, headSha: prView.headRefOid },
    });
    // NOT-354: a conflicting PR never gets checks — sync the base instead of waiting.
    // The worktree goes first: the sync refuses a branch still checked out elsewhere.
    if (wait.conflicting) {
      await bestEffortRemove(repoPath, worktreePath);
      return checksConflictOutcome(ctx, deps, {
        branch: branchName,
        baseBranch: prView.baseRefName,
        prNumber: prView.number,
        headSha: prView.headRefOid,
        waitStartedAt: wait.conflicting.waitStartedAt,
      });
    }
    // NOT-311: still-waiting CI defers with backoff (no attempt spent) instead of
    // timing out the session. An aborted wait keeps today's `timed_out`.
    if (wait.pending) {
      await bestEffortRemove(repoPath, worktreePath);
      return wait.pending;
    }
    if (checks === "timeout") {
      await bestEffortRemove(repoPath, worktreePath);
      return { kind: "timed_out" };
    }

    // Resolve the base SHA against the *fetched* base ref (design §"Verify handoff"), not
    // whatever the local branch happened to point to before this session ran — a review
    // round found a stale local base could record the wrong merge-base if origin's base
    // branch had moved.
    await fetchRef(worktreePath, prView.baseRefName);
    const baseSha = await mergeBase({ repo: worktreePath, base: `origin/${prView.baseRefName}`, head: prView.headRefOid });

    await bestEffortRemove(repoPath, worktreePath);
    return {
      kind: "clean_handoff",
      branch: branchName,
      headSha: prView.headRefOid,
      baseSha,
      prNumber: prView.number,
      prUrl: prView.url,
      ...(operatorReport ? { operatorReport } : {}),
    };
  } catch (err) {
    // NOT-225: only a throw before the worker's process existed (worktree setup,
    // prompt build, deps.spawn) surfaces as "could not start" — the
    // NUL-byte spawn throw used to be swallowed upstream as a generic failure with
    // no pid and no log. Paths that already set a reason (usage cap, deck failure,
    // dirty worktree) return above and keep theirs. A throw after a successful
    // spawn (transient git fetch, PR-checks poll, gh verify) keeps the pre-existing
    // adapter_failure: the session did start, run, and possibly commit, so calling
    // it "could not start" would feed a false reason into the retry prompt.
    // NOT-1933: a credential failure parks before any of that routing — it
    // is neither a could-not-start nor an adapter_failure retry.
    if (err instanceof GithubCredentialError) {
      return { kind: "github_credential_failed", reason: err.message };
    }
    // A refused runner base pin never spawned the session, but it is not an
    // infra failure either: the pre-push hook's verdict will not change on
    // retry. Park once naming the redacted hook line.
    if (isPushHookRefusedError(err)) {
      return { kind: "push_hook_refused", reason: `Pre-push hook refused the push: ${err.hookReason}` };
    }
    if (!sessionStarted) {
      // NOT-1414: a Runner `unschedulable` submit rejection holds the issue
      // (routing) with Runner's reason instead of retrying the same job.
      if (isRunnerUnschedulableError(err)) {
        const reason = `run setup failed: unschedulable: ${runnerUnschedulableReason(err).slice(0, 500)}`;
        console.error("[coordinator] developer attempt unschedulable on Runner", { issueId: issue.id, sessionId, round, err });
        return { kind: "session_failed", reason };
      }
      const message = err instanceof Error ? err.message : String(err);
      const reason = `Developer session could not start: ${message.slice(0, 300)}`;
      console.error("[coordinator] developer session could not start", { issueId: issue.id, sessionId, round, err });
      return { kind: "session_failed", reason };
    }
    // NOT-670: same permission short-circuit as the publish-only path above.
    if (err instanceof ChecksUnreadableError) {
      return { kind: "checks_unreadable", reason: err.message };
    }
    return { kind: "adapter_failure", reason: String(err) };
  }
}
