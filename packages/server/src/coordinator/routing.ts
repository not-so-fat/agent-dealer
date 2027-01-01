// packages/server/src/coordinator/routing.ts
import { DEFAULT_MAX_CI_ATTEMPTS, type OperatorRoundReport } from "@agent-dealer/shared";
import { demoteUntracedBlockingFindings, incompleteReviewReason, normalizeReviewerResult, validateFrozenReview, type BlockingTraceContext, type FrozenBlocker, type ReviewerResult } from "./reviewer-result.js";
import type { PushDivergenceEvidence } from "./human-resolution.js";
import type { PushRejectionFacts } from "../adapters/git-worktree.js";
import {
  authParkReason,
  MAX_CONSECUTIVE_AUTH_PARKS,
  repeatedAuthEscalationReason,
  type AuthFailureRouting,
  type RuntimeAuthParkEvidence,
} from "./runtime-auth-park.js";

/** NOT-961: the operator session's parsed ````operator-round block (or why it is unusable). */
export interface OperatorReportEnvelope {
  report: OperatorRoundReport | null;
  error?: string;
}

export type DeveloperOutcome =
  | {
      kind: "clean_handoff";
      branch: string;
      headSha: string;
      baseSha: string;
      prNumber: number;
      prUrl: string;
      /** NOT-961: present only on the operator round's handoff. */
      operatorReport?: OperatorReportEnvelope;
    }
  | { kind: "no_pr" }
  /** Optional `reason` surfaces auth/runtime classifiers (NOT-113) while keeping preservation.
   * Optional `path` + `recoveryCommands` make the escalation actionable like worktree_conflict
   * (NOT-137 / NOT-145) when salvage could not land a tip. */
  | { kind: "dirty_worktree"; reason?: string; path?: string; recoveryCommands?: string[] }
  /** Local commits exist but the coordinator's own push was rejected (e.g. non-fast-forward).
   * `recoveryCommands` (NOT-137) mirrors worktree_conflict: divergence facts live in `reason`,
   * and the concrete recovery steps are folded into the escalation text at route time.
   * NOT-221: `branch` + `pushFacts` (NOT-137's structured rejection facts) + the preserved
   * `worktreePath` travel with the outcome so the escalation can offer a one-click
   * lease-pinned push instead of only resume/close. */
  | {
      kind: "unpushed_commit";
      reason: string;
      recoveryCommands?: string[];
      branch?: string;
      pushFacts?: PushRejectionFacts;
      worktreePath?: string;
    }
  /** A pre-push hook deterministically refused the push (its redacted line is
   * in `reason`): never divergence, never a lease/rebase recovery, and never
   * an infra attempt — retrying cannot change the hook's verdict. */
  | {
      kind: "push_hook_refused";
      reason: string;
      branch?: string;
      worktreePath?: string;
    }
  /** A prior round's worktree still holds the issue branch and can't be safely reused/removed
   * (dirty/unpushed, or not coordinator-managed) — see git-worktree.ts's resolveDeveloperWorktree. */
  | {
      kind: "worktree_conflict";
      path: string;
      reason: string;
      recoveryCommands: string[];
      /** NOT-280: stable blocker identity — an unchanged blocker reuses its human action. */
      fingerprint?: string;
    }
  /** NOT-127: leftover worktree still has a live owning process — do not adopt or treat as conflict. */
  | { kind: "live_owner"; path: string; ownerSessionId: string; reason: string }
  /** NOT-181: a Muse session's tool activity included `cron_create`/`cron_list`/`cron_delete`, which
   * Muse cannot disable (NOT-177). Detected after the fact; the session is failed and the operator
   * decides — never an infra retry, since a retry would hand the same model the same tool.
   * The worktree is left as it was (`path`) and `logPath` points at the normalized session log. */
  | { kind: "muse_cron_used"; reason: string; path?: string; logPath?: string }
  | { kind: "checks_failed"; details?: string; operatorReport?: OperatorReportEnvelope }
  /** NOT-1845: CI was interrupted (cancelled/timed out) on this head and the
   * one allowed rerun is spent (or impossible) — a CI-infrastructure hold for
   * a human. Never spends ci_attempts or a developer round: there is no code
   * verdict to repair. `reason` names the infrastructure cause and the run link. */
  | { kind: "checks_interrupted"; reason: string; headSha: string; prNumber: number; runUrl?: string }
  /** NOT-311: CI still queued/running (or not yet registered) at the poll timeout.
   * The developer session ended cleanly, so this never spends an infra attempt — the
   * item waits on backoff and re-polls. `waitStartedAt` is the first poll's start,
   * anchoring the overall wait ceiling across deferrals. */
  | {
      kind: "checks_pending";
      reason: string;
      branch: string;
      prNumber: number;
      headSha: string;
      waitStartedAt: string;
      /** NOT-1890: queued-for-a-runner vs running checks; absent = unknown (NOT-311 wall clock). */
      pendingPhase?: "queued_for_runner" | "running";
      /** NOT-1890: the current phase's anchor (queued-since / started-running). */
      pendingSince?: string;
    }
  /** NOT-354: the PR conflicts with its base, so CI never starts (GitHub creates no
   * merge ref). The effect already ran the NOT-310 base sync (`checks_wait` entry);
   * `sync` is what applyCompletion does next: re-poll the pushed head as a CI wait
   * (anchored at the original `waitStartedAt`, so the ceiling is never reset), queue
   * the one conflict-repair round, or escalate once. */
  | {
      kind: "checks_conflicting";
      branch: string;
      baseBranch: string;
      prNumber: number;
      headSha: string;
      waitStartedAt: string;
      sync: ChecksConflictSync;
    }
  /** NOT-355: the pre-publish probe found the unpushed branch conflicts with the
   * freshly fetched base, so nothing was pushed and no PR exists. applyCompletion
   * queues the one conflict-repair round naming `files`, or escalates once when the
   * episode's round is already spent. */
  | {
      kind: "base_conflict";
      branch: string;
      baseBranch: string;
      headSha: string;
      files: string[];
    }
  /** Covers both the developer session idle timeout and an exhausted CI-checks poll.
   * NOT-147: `commitsAhead` (when known) feeds the empty-tip no-progress gate; optional
   * worktree/log pointers make the human escalation actionable. */
  | {
      kind: "timed_out";
      reason?: string;
      commitsAhead?: number;
      worktreePath?: string;
      logPath?: string;
    }
  /** git/gh tooling itself errored during verification — not the agent's fault.
   * `publishable` names a branch whose commits the coordinator can still publish on its own:
   * already on the remote, or recovered from a dead attempt and merely waiting on a push
   * (NOT-129). Either way the infra retry re-runs coordinator publish only — spawning a fresh
   * agent to redo committed work is the expensive mistake, and a failed push does not undo
   * the commits that made the branch publishable in the first place. */
  | { kind: "adapter_failure"; reason: string; publishable?: { branch: string } }
  /** NOT-670: the token cannot read check runs and the Actions/commit-statuses
   * fallback is denied too — a permission problem no retry can fix. Routes
   * straight to one human policy_escalation with the missing-permission
   * message; never spends an infra attempt. */
  | { kind: "checks_unreadable"; reason: string }
  /** NOT-1933: the repository's configured GitHub credential is missing,
   * classic, or refused — park once naming the owner; no retry, no fallback. */
  | { kind: "github_credential_failed"; reason: string }
  /** Agent Deck config, connection, bound-deck, or required-playbook preflight failed. */
  | { kind: "deck_failure"; reason: string }
  /** NOT-197: the pre-branch `git fetch origin <base>` failed or timed out — nothing
   * spawned, nothing attempted, no branch created. Deferred
   * (no infra attempt, exponential backoff), never routed as a worker failure and never
   * retried against the stale local base. `until` is computed by the deferral.
   * NOT-355: `publishBranch` — the fetch was the pre-publish probe's, after the session
   * committed; the deferral re-queues that branch publish-only (no agent rerun). */
  | { kind: "base_fetch_failed"; reason: string; publishBranch?: string }
  /** Optional progress fields — see `timed_out` (NOT-147). */
  | {
      kind: "session_failed";
      reason?: string;
      commitsAhead?: number;
      worktreePath?: string;
      logPath?: string;
      /** NOT-1361: the Runner job died in setup (`run setup failed:`) before any
       * agent ran. Carried separately from `reason` because a coded Runner
       * failure (`<failure.code>: <failure.reason>`) no longer starts with that
       * prefix, but the setup-failure retry backoff still keys off it. */
      runnerSetupFailed?: boolean;
    }
  /** Runtime account usage cap — defer until unavailable_until, not an infra failure (NOT-111).
   * Optional `resume.retryReason` frames the next developer prompt when commits remain (NOT-117).
   * Branch identity stays `issue.branch ?? issue-${id}` — do not dual-write a payload.branch. */
  | {
      kind: "usage_capped";
      until: string;
      reason: string;
      evidence?: unknown;
      resume?: { retryReason: string };
    };

export type ChecksConflictSync =
  | { result: "synced"; headSha: string | null }
  | { result: "repair"; files: string[] }
  | { result: "escalate"; reason: string; evidence: Record<string, unknown> };

export type ReviewerOutcome =
  | {
      kind: "verdict";
      result: ReviewerResult;
    }
  | { kind: "stale"; currentHeadSha: string }
  | { kind: "session_failed"; reason?: string; runnerSetupFailed?: boolean }
  | { kind: "deck_failure"; reason: string }
  | { kind: "publish_failed"; reason?: string }
  /** NOT-1933: same credential park as the developer route, for review-time GitHub calls. */
  | { kind: "github_credential_failed"; reason: string }
  /** NOT-1403 repair: a draft was promoted (or a prior ready-head wait is
   * being resumed) but required checks never completed on the pinned head —
   * persistent skipped snapshot, poll timeout/abort/read failure, or a
   * failed `gh pr ready`. Nothing spawned and no attempt is spent: the
   * reviewer item defers like the developer CI wait (backoff, ceiling
   * escalation in commands.ts) and re-polls instead of reviewing on stale
   * or absent evidence. `waitStartedAt` anchors that ceiling across
   * deferrals. */
  | {
      kind: "checks_pending";
      reason: string;
      branch: string;
      prNumber: number;
      headSha: string;
      waitStartedAt: string;
      /** NOT-1890: queued-for-a-runner vs running checks; absent = unknown (NOT-311 wall clock). */
      pendingPhase?: "queued_for_runner" | "running";
      /** NOT-1890: the current phase's anchor (queued-since / started-running). */
      pendingSince?: string;
    }
  | { kind: "usage_capped"; until: string; reason: string; evidence?: unknown };

/** Default N for NOT-147: escalate empty-tip timeout/crash after this many failures (one auto-retry). */
export const DEFAULT_NO_PROGRESS_INFRA_ATTEMPTS = 2;

export interface RouteLimits {
  currentRound: number;
  maxReviewRounds: number;
  /** Session/git/gh/Agent Deck/publish failures spend this budget, never the review-round one. */
  infraAttempts: number;
  maxInfraAttempts: number;
  /**
   * NOT-313: CI-repair budget — only `checks_failed` spends it, bounded by
   * `maxCiAttempts`. Optional so pre-existing literals keep compiling; absent
   * reads as 0 spent of {@link DEFAULT_MAX_CI_ATTEMPTS}. commands.ts always
   * passes the issue's real counters.
   */
  ciAttempts?: number;
  maxCiAttempts?: number;
  /**
   * NOT-147: after this many timeout/crash failures with still-zero commits ahead of base,
   * escalate instead of another full spawn. Counts the failure being routed
   * (`infraAttempts` already spent + 1). Default {@link DEFAULT_NO_PROGRESS_INFRA_ATTEMPTS}.
   */
  noProgressInfraAttempts?: number;
  /**
   * NOT-368: high-confidence runtime auth failure context for session_failed / timed_out.
   * Prepared by the apply path (classify + live probe). Absent / medium-confidence auth
   * keeps the generic infra-retry path unchanged.
   */
  authFailure?: AuthFailureRouting;
  /**
   * NOT-961: true while this issue has not yet used its one automatic operator round.
   * At the last allowed review an exhausted changes_requested (or a bare escalation
   * with no product-scope question) routes to that round instead of parking on
   * `attempts_exhausted`. Absent/false keeps the pre-NOT-961 park — the round is spent.
   */
  operatorRoundAvailable?: boolean;
  /**
   * NOT-1145: true when the reviewer attempt being routed was itself the one
   * automatic retry of this review round after an Agent Deck bootstrap /
   * tool-connection failure (its work-item payload carries
   * {@link REVIEWER_DECK_BOOTSTRAP_RETRY_PAYLOAD_KEY}, set by commands.ts from
   * the retry enqueue). A second consecutive bootstrap failure then escalates
   * as infrastructure instead of retrying again — exactly two attempts.
   */
  reviewerDeckBootstrapRetrySpent?: boolean;
  /**
   * NOT-1714: health-refreshed failover context for a reviewer infra failure.
   * commands.ts prepares it outside the routing transaction (live health +
   * capacity probes, lease renewed), naming the profile that just failed,
   * every profile already failed in this round/head chain, the developer
   * profile, and the candidates that passed the refresh. When present, an
   * infra-failure retry moves to the next healthy independent reviewer
   * instead of retrying the pinned (failed) profile; when the chain is
   * exhausted it holds once instead of cycling. Absent keeps every
   * pre-NOT-1714 route byte-identical (legacy same-reviewer retries).
   */
  reviewerFailover?: ReviewerFailoverContext;
  /**
   * Operator already chose merge on this workflow instance (a durable
   * `final_review`-sourced merge approval) and the head being reviewed is
   * Dealer's own clean base-sync of the approved head (exact
   * `auto_merge.conflict_sync` audit pair). An approving verdict then parks
   * for the pinned finalize instead of opening a second `final_review`
   * human action the operator would have to answer again after every base
   * move. Absent/false keeps the human final_review route. Prepared by
   * commands.ts from the instance's durable events; a head Dealer did not
   * sync never sets it.
   */
  humanMergeChoiceOnDealerSyncHead?: boolean;
  /**
   * NOT-1901: the frozen first-blocking set of this pass, recovered by
   * commands.ts from persisted reviews. Absent/empty keeps every legacy
   * route byte-identical (no freeze established yet). When present, a
   * verdict that contradicts the freeze (missing dispositions, stale SHA,
   * unsupported new/reversal blockers) asks for one corrected verdict on
   * the same head instead of spending a developer round.
   */
  frozenBlockers?: readonly FrozenBlocker[] | null;
  lastReviewedSha?: string | null;
  /**
   * NOT-1901: this reviewer attempt was itself the one corrected-verdict
   * request for a contradictory verdict (its work-item payload carries
   * {@link REVIEWER_CORRECTED_VERDICT_PAYLOAD_KEY}). A repeat contradiction
   * then fails closed as a policy escalation — approval is never synthesized.
   */
  correctedVerdictSpent?: boolean;
  /**
   * NOT-1939: the trace context (frozen criteria + applicable Dealer gates)
   * a blocking finding must trace to. Prepared by commands.ts from the task
   * snapshot and the effective visual-review requirement. When present,
   * untraced evidence requests demote to advisory before the freeze check
   * and before routing — they never start a developer round. Absent keeps
   * every legacy route byte-identical.
   */
  blockingTraceContext?: BlockingTraceContext | null;
}

/** NOT-1714: one health-refreshed reviewer candidate offered to routing. */
export interface ReviewerFailoverCandidate {
  agentId: string;
  name?: string;
  runtime?: string;
  /** True only when the caller's fresh health refresh passed this profile. */
  healthy?: boolean;
}

export interface ReviewerFailoverContext {
  /** The profile whose attempt just failed. */
  failedReviewerAgentId?: string;
  /** Profiles that failed earlier in this round/head failover chain. */
  previouslyFailedReviewerIds?: string[];
  /** The issue's developer profile — never a reviewer fallback. */
  developerAgentId?: string;
  candidates?: ReviewerFailoverCandidate[];
}

/** NOT-1714: why a review moved to the next reviewer (also the audit reason). */
export type ReviewerFailoverReason =
  | "reviewer_unavailable"
  | "reviewer_auth_failure"
  | "usage_capped"
  | "reviewer_deck_bootstrap_failure"
  | "reviewer_unreadable_verdict";

/**
 * NOT-1714: the next independent reviewer for a failed review — the first
 * candidate that is healthy on the fresh refresh, is not the developer,
 * is not Muse (developer-only, never a reviewer), and is neither the
 * profile that just failed nor any profile already failed in this chain.
 * Health refresh itself happens in commands.ts; this is the pure pick.
 */
export function selectNextReviewerForFailover(
  ctx: ReviewerFailoverContext
): ReviewerFailoverCandidate | null {
  const failed = new Set<string>(ctx.previouslyFailedReviewerIds ?? []);
  if (ctx.failedReviewerAgentId) failed.add(ctx.failedReviewerAgentId);
  for (const candidate of ctx.candidates ?? []) {
    if (!candidate.agentId) continue;
    if (candidate.healthy !== true) continue;
    if (candidate.runtime === "muse_code") continue;
    if (ctx.developerAgentId && candidate.agentId === ctx.developerAgentId) continue;
    if (failed.has(candidate.agentId)) continue;
    return candidate;
  }
  return null;
}

/** NOT-1714: every profile failed in this chain, current failure last. */
function reviewerFailoverFailedIds(limits: RouteLimits): string[] {
  const ctx = limits.reviewerFailover;
  if (!ctx) return [];
  const ids = [...(ctx.previouslyFailedReviewerIds ?? [])];
  if (ctx.failedReviewerAgentId && !ids.includes(ctx.failedReviewerAgentId)) {
    ids.push(ctx.failedReviewerAgentId);
  }
  return ids;
}

/** NOT-1714: work-item payload key carrying the failover chain across reloads. */
export const REVIEWER_FAILOVER_FAILED_IDS_PAYLOAD_KEY = "reviewerFailoverFailedAgentIds";

/** NOT-1145: work-item payload key marking a reviewer retry that spent the one deck-bootstrap retry. */
export const REVIEWER_DECK_BOOTSTRAP_RETRY_PAYLOAD_KEY = "reviewerDeckBootstrapRetry";

/** NOT-1901: work-item payload key marking a reviewer retry that spent the one corrected-verdict request. */
export const REVIEWER_CORRECTED_VERDICT_PAYLOAD_KEY = "reviewerCorrectedVerdict";

function roundsRemain(limits: RouteLimits): boolean {
  return limits.currentRound < limits.maxReviewRounds;
}

/**
 * The one definition of "is there infra budget left". Exported because recovery.ts asks the
 * same question about a presumed-dead reclaim (NOT-128): a host/coordinator failure is bounded
 * by `max_infra_attempts` exactly like an observed session failure, and a second copy of this
 * comparison living in recovery is the thing that would drift.
 */
export function infraAttemptsRemain(
  limits: Pick<RouteLimits, "infraAttempts" | "maxInfraAttempts">
): boolean {
  return limits.infraAttempts < limits.maxInfraAttempts;
}

/**
 * NOT-1414: Runner rejected the submit as `unschedulable` — no node can run
 * this attempt's runtime/model/placement. Retrying the same job content
 * would only resubmit into the same rejection, so both role routes hold
 * for a human (policy_escalation) immediately, with Runner's reason shown,
 * instead of spending the infra-retry budget.
 */
export const RUNNER_UNSCHEDULABLE_REASON_PREFIX = "run setup failed: unschedulable:";

/**
 * NOT-1548: a reviewer attempt whose turn (and its one verdict follow-up)
 * ended cleanly with no parseable JSON verdict. Its own cause, distinct
 * from a generic session crash: routing still treats it as one infra
 * attempt (no review round spent), and the streak marker the effect stamps
 * on the session drives the profile's reviewer_no_verdict health issue.
 */
export const REVIEWER_NO_VERDICT_REASON = "reviewer_no_verdict";

export function isRunnerUnschedulableReason(reason: string | null | undefined): boolean {
  // NOT-1361: a coded Runner failure renders as `unschedulable: <reason>`
  // (failure.code leading) instead of the legacy `run setup failed:
  // unschedulable: <reason>` effect text — both are the same hold.
  return (
    typeof reason === "string" &&
    (reason.startsWith(RUNNER_UNSCHEDULABLE_REASON_PREFIX) || reason.startsWith("unschedulable:"))
  );
}

/**
 * A rollout transient, distinct from the NOT-1414 hold above: every live
 * node is briefly below Runner's minimum version (e.g. the VPS node draining
 * a running job before it restarts onto the new Runner, while the Macs still
 * report the old version). The fleet becomes compatible on its own when the
 * rollout lands, so the issue waits and retries instead of parking on
 * needs_human. Matches Runner's `runnerVersion <current> below minimum
 * <minimum>` explanation on an otherwise-unschedulable rejection — but only
 * when that condition is the complete scheduling explanation. A mixed reason
 * (e.g. `no host match; runnerVersion … below minimum …`) is not resolved by
 * upgrading Runner, so it keeps the NOT-1414 hold.
 */
const RUNNER_VERSION_BELOW_MINIMUM_RE =
  /^runner\s*version\s*[:=]?\s*v?(\d+(?:\.\d+)+)?\s*below minimum\s+(?:required\s+(?:version\s+)?)?v?(\d+(?:\.\d+)+)\.?$/i;

export interface RunnerVersionBelowMinimum {
  currentVersion: string | null;
  minimumVersion: string;
}

export function runnerVersionBelowMinimum(
  reason: string | null | undefined
): RunnerVersionBelowMinimum | null {
  if (!isRunnerUnschedulableReason(reason)) return null;
  // Classify the complete explanation after the `unschedulable:` code, not a
  // substring: an extra clause (host mismatch, missing capability, …) means a
  // Runner upgrade alone cannot schedule this attempt.
  const explanation = reason!
    .slice(
      reason!.startsWith(RUNNER_UNSCHEDULABLE_REASON_PREFIX)
        ? RUNNER_UNSCHEDULABLE_REASON_PREFIX.length
        : "unschedulable:".length
    )
    .trim();
  const match = RUNNER_VERSION_BELOW_MINIMUM_RE.exec(explanation);
  if (!match) return null;
  return { currentVersion: match[1] ?? null, minimumVersion: match[2]! };
}

/** Operator-visible wait text naming the minimum Runner version awaited, or null when not this transient. */
export function runnerVersionBelowMinimumWaitReason(
  reason: string | null | undefined
): string | null {
  if (typeof reason !== "string") return null;
  const hit = runnerVersionBelowMinimum(reason);
  if (!hit) return null;
  return `Waiting for a Runner node at >= ${hit.minimumVersion} — ${reason.trim()}`;
}

function runnerUnschedulableHoldReason(reason: string): string {
  return `${reason} Runner cannot schedule this attempt on any node for its runtime; holding for a human instead of retrying it.`;
}

/**
 * NOT-313: the one definition of "is there CI-repair budget left", mirroring
 * {@link infraAttemptsRemain}. Absent counters read as a fresh default budget.
 */
export function ciAttemptsRemain(
  limits: Pick<RouteLimits, "ciAttempts" | "maxCiAttempts">
): boolean {
  return (limits.ciAttempts ?? 0) < (limits.maxCiAttempts ?? DEFAULT_MAX_CI_ATTEMPTS);
}

export type DeveloperRouteResult =
  /** headSha is the coordinator-verified SHA (not agent self-report) the reviewer must be pinned to. */
  | { next: "spawn_reviewer"; headSha: string }
  /** Bounded retry — a fresh developer session on the same branch, no review round
   * spent. `reason` carries WHY the prior attempt failed into the next session's prompt —
   * without it, a retried developer can't tell checks_failed from adapter_failure from a
   * plain crash, and (round 1 specifically) would be told to start on a "fresh branch"
   * despite reusing one that already carries a failed attempt's commits.
   * NOT-313: `budget: "ci"` marks a CI-repair retry (spends `ci_attempts`);
   * absent means an infra retry (spends `infra_attempts`). Only the CI path sets
   * it, so existing infra routes keep their exact shape.
   * NOT-368: `authTransientRetry` marks the one allowed infra retry after a high-confidence
   * auth failure whose live probe passed (transient); a second high-conf auth then parks. */
  | { next: "retry_developer"; reason: string; budget?: "ci"; authTransientRetry?: true }
  /** Re-run the coordinator's own publish stage only — no agent spawn. Usually the branch is
   * already on origin and just gh/PR/checks is redone, but a recovered branch whose push has
   * not landed yet is pushed first (developer-effect's runPublishOnlyHandoff decides from the
   * branch, so this route must never be read as "the remote is already correct"). */
  | { next: "retry_publish"; reason: string; branch: string }
  | {
      next: "human_action";
      actionType: "attempts_exhausted" | "policy_escalation";
      reason: string;
      /** NOT-221: divergence facts for a rejected push — carried to the action's
       * evidence so the operator gets a one-click lease-pinned push. */
      pushDivergence?: PushDivergenceEvidence;
      /** NOT-280: a worktree blocker's fingerprint — the same unchanged blocker lands on
       * its existing action instead of opening an identical one. */
      blockerFingerprint?: string;
      /** NOT-368: confirmed runtime login park — stored as human-action evidence so
       * resolve re-probes before re-queueing. Absent on the 4th repeated-login escalation. */
      runtimeAuthPark?: RuntimeAuthParkEvidence;
    }
  /** Only a usage cap supplies its own reset time. */
  | { next: "defer_work"; reason: string; until?: string };

export function routeDeveloperOutcome(outcome: DeveloperOutcome, limits: RouteLimits): DeveloperRouteResult {
  switch (outcome.kind) {
    case "clean_handoff":
      return { next: "spawn_reviewer", headSha: outcome.headSha };
    case "dirty_worktree": {
      // Never spends any budget — an unclean handoff is preserved for inspection, not retried blindly.
      // Prefer classified reason (e.g. Cursor keychain died mid-run) when the effect attached one.
      // When path/recovery are present (NOT-145 salvage failure, or any preserved dirt), fold them
      // in the same shape as worktree_conflict so the UI is actionable (NOT-137).
      const base =
        outcome.reason ?? "Developer worktree has uncommitted changes after the session ended.";
      const reason =
        outcome.recoveryCommands && outcome.recoveryCommands.length > 0
          ? `${base} Recovery:\n${outcome.recoveryCommands.join("\n")}`
          : base;
      return {
        next: "human_action",
        actionType: "policy_escalation",
        reason,
      };
    }
    case "unpushed_commit": {
      // Same bucket as dirty_worktree: local work exists that must not be silently discarded
      // or force-retried — a human decides how to resolve the rejected push. When the adapter
      // attached recovery commands (NOT-137), fold them the same way worktree_conflict does
      // so the escalation is actionable instead of raw git stderr.
      const prefix = `Developer's commits could not be pushed: ${outcome.reason}`;
      const recovery = outcome.recoveryCommands?.length
        ? ` Recovery:\n${outcome.recoveryCommands.join("\n")}`
        : "";
      // NOT-221: structured divergence facts ride along (not just the folded text) so the
      // escalation can offer the exact lease-pinned push as a one-click resolution.
      const pushDivergence =
        outcome.branch && outcome.pushFacts
          ? {
              branch: outcome.branch,
              localSha: outcome.pushFacts.localSha,
              remoteSha: outcome.pushFacts.remoteSha,
              ahead: outcome.pushFacts.ahead,
              behind: outcome.pushFacts.behind,
              relationship: outcome.pushFacts.relationship,
              ...(outcome.worktreePath ? { worktreePath: outcome.worktreePath } : {}),
            }
          : undefined;
      return {
        next: "human_action",
        actionType: "policy_escalation",
        reason: `${prefix}${recovery}`,
        ...(pushDivergence ? { pushDivergence } : {}),
      };
    }
    case "push_hook_refused": {
      // Deterministic hook verdict: park once naming the redacted hook line.
      // No infra attempt, no retry, and no divergence/lease recovery — the
      // push never reached the transport, so there is nothing to rebase onto.
      return {
        next: "human_action",
        actionType: "policy_escalation",
        reason: outcome.reason,
      };
    }
    case "worktree_conflict":
      // Never spends infra-attempt budget — the branch is provably still checked out
      // somewhere, so a blind auto-retry would collide identically every time. Preserved
      // for inspection, same bucket as dirty_worktree/unpushed_commit, with the path and
      // recovery commands folded into the reason so the escalation is actionable instead
      // of an opaque git error (design §"Worktree lifecycle and concurrency").
      return {
        next: "human_action",
        actionType: "policy_escalation",
        reason: `${outcome.reason} Recovery:\n${outcome.recoveryCommands.join("\n")}`,
        ...(outcome.fingerprint ? { blockerFingerprint: outcome.fingerprint } : {}),
      };
    case "muse_cron_used":
      // Spends no budget and never retries: a policy breach the operator must look at, like a
      // preserved dirty worktree.
      return { next: "human_action", actionType: "policy_escalation", reason: outcome.reason };
    case "live_owner":
      // NOT-127: predecessor CLI is still running in this worktree. Never escalate as a
      // worktree_conflict (that mislabels live WIP as abandoned dirt) and never adopt the
      // path. Bounded infra retry — once the predecessor is actually gone, the next attempt
      // hits the normal clean-reuse / dirty-conflict path.
      return infraAttemptsRemain(limits)
        ? {
            next: "retry_developer",
            reason: outcome.reason,
          }
        : {
            next: "human_action",
            actionType: "policy_escalation",
            reason: `${outcome.reason} (infra-attempt limit reached).`,
          };
    case "adapter_failure": {
      const reason = infraFailureReason(outcome);
      if (outcome.publishable && infraAttemptsRemain(limits)) {
        return { next: "retry_publish", reason, branch: outcome.publishable.branch };
      }
      return infraAttemptsRemain(limits)
        ? { next: "retry_developer", reason }
        : { next: "human_action", actionType: "policy_escalation", reason: `${reason} (infra-attempt limit reached).` };
    }
    case "checks_unreadable":
      // NOT-670: a missing GitHub permission — retrying the developer (or the
      // poll) cannot grant it, so escalate once with the exact message: no
      // infra attempt spent, no retry, no limit-reached suffix.
      return { next: "human_action", actionType: "policy_escalation", reason: outcome.reason };
    case "github_credential_failed":
      // NOT-1933: the configured per-owner credential is missing/classic/refused.
      // Retrying cannot fix it and any other login is forbidden, so park once
      // naming the owner — no infra attempt spent, no retry.
      return { next: "human_action", actionType: "policy_escalation", reason: outcome.reason };
    case "no_pr":
    case "deck_failure": {
      // Unified infra-failure policy: the session/environment failed to produce a
      // reviewable result at all — bounded auto-retry on max_infra_attempts, decoupled
      // from the review-round budget, then a human policy_escalation.
      const reason = infraFailureReason(outcome);
      return infraAttemptsRemain(limits)
        ? { next: "retry_developer", reason }
        : { next: "human_action", actionType: "policy_escalation", reason: `${reason} (infra-attempt limit reached).` };
    }
    case "checks_failed": {
      // NOT-313: a failing CI check is the expected feedback loop, not an
      // infrastructure failure — bounded on max_ci_attempts, never the infra
      // budget. The retry reason names the attempt number so the next session's
      // prompt reads "CI repair attempt N of M"; the escalation names the same
      // count plus the failing checks (via the NOT-252 enrichment), never the
      // infra-attempt text. policy_escalation (not attempts_exhausted) so a human
      // "resume" resets budgets without spending a review round.
      const spent = limits.ciAttempts ?? 0;
      const max = limits.maxCiAttempts ?? DEFAULT_MAX_CI_ATTEMPTS;
      const base = checksFailedDetails(outcome);
      if (ciAttemptsRemain(limits)) {
        return {
          next: "retry_developer",
          reason: `CI repair attempt ${spent + 1} of ${max}: ${base}`,
          budget: "ci",
        };
      }
      return {
        next: "human_action",
        actionType: "policy_escalation",
        reason: `CI checks still failing after ${spent} repair attempts (limit ${max}). ${base}`,
      };
    }
    case "checks_interrupted":
      // NOT-1845: interrupted CI (cancelled/timed out again on the same head,
      // or a rerun that could not be requested) is infrastructure, not a code
      // failure — hold for a human with the run link, spending neither
      // ci_attempts nor a developer round.
      return { next: "human_action", actionType: "policy_escalation", reason: outcome.reason };
    case "session_failed":
    case "timed_out": {
      // Same infra budget as above, plus NOT-147: empty tip after N timeout/crashes → human
      // gate so we do not burn attempts 3–4 on a branch that never moved.
      // NOT-368: a high-confidence runtime auth failure with a still-failing (or already
      // spent) probe parks for login remediation instead of charging infra.
      // NOT-1414: an unschedulable Runner submit holds immediately — no
      // retry can change which nodes exist.
      const reason = infraFailureReason(outcome);
      // A below-minimum Runner fleet is a rollout transient: wait and retry
      // on backoff (commands.ts deferral) instead of the NOT-1414 hold.
      const versionWait = runnerVersionBelowMinimumWaitReason(reason);
      if (versionWait) {
        return { next: "defer_work", reason: versionWait };
      }
      if (isRunnerUnschedulableReason(reason)) {
        return {
          next: "human_action",
          actionType: "policy_escalation",
          reason: runnerUnschedulableHoldReason(reason),
        };
      }
      const authPark = routeHighConfidenceAuthFailure(limits);
      if (authPark) return authPark;
      if (!infraAttemptsRemain(limits)) {
        return {
          next: "human_action",
          actionType: "policy_escalation",
          reason: `${reason} (infra-attempt limit reached).`,
        };
      }
      const noProgressGate = emptyTipNoProgressGate(outcome, limits, reason);
      if (noProgressGate) return noProgressGate;
      return { next: "retry_developer", reason };
    }
    case "usage_capped":
      return { next: "defer_work", until: outcome.until, reason: outcome.reason };
    case "base_fetch_failed":
      // NOT-197: a hard-down network is not retryable on the infra-attempt timescale, and
      // nothing was spawned, so there is no attempt to charge. Wait for the network instead.
      return { next: "defer_work", reason: outcome.reason };
    case "checks_pending":
      // NOT-311: slow or not-yet-registered CI is not a developer failure — the
      // session ended cleanly with a pushed branch and an open PR. Wait on backoff
      // and re-poll; the deferral path (not this route) enforces the wait ceiling.
      return { next: "defer_work", reason: outcome.reason };
    case "checks_conflicting":
      // NOT-354: applyCompletion handles this before routing (it needs the lease to
      // queue the repair round). Reaching here is a bug — fail safe to a human.
      return {
        next: "human_action",
        actionType: "policy_escalation",
        reason:
          outcome.sync.result === "escalate"
            ? outcome.sync.reason
            : `PR #${outcome.prNumber} conflicts with ${outcome.baseBranch}; CI cannot start.`,
      };
    case "base_conflict":
      // NOT-355: applyCompletion handles this before routing (same reason as above).
      return {
        next: "human_action",
        actionType: "policy_escalation",
        reason: `Branch ${outcome.branch} conflicts with ${outcome.baseBranch}; it was not published.`,
      };
  }
}

function infraFailureReason(outcome: DeveloperOutcome & { kind: "no_pr" | "session_failed" | "timed_out" | "adapter_failure" | "deck_failure" }): string {
  switch (outcome.kind) {
    case "no_pr":
      return "Developer session produced no PR.";
    case "session_failed":
      return outcome.reason ?? "Developer session failed or crashed.";
    case "timed_out":
      return outcome.reason ?? "Developer session timed out.";
    case "adapter_failure":
      return `Git/GitHub verification failed: ${outcome.reason}`;
    case "deck_failure":
      return `Agent Deck ${outcome.reason}`;
  }
}

/**
 * NOT-252: prefer the sanitized enrichment the effect threaded into `details`
 * (failing check names + bounded untrusted excerpt at the verified head SHA).
 * Blank/absent details keep the exact generic reason.
 */
function checksFailedDetails(outcome: DeveloperOutcome & { kind: "checks_failed" }): string {
  return outcome.details?.trim() ? outcome.details : "Developer's PR checks failed.";
}

/**
 * NOT-368: high-confidence attributed auth failure → live-probe tie-breaker.
 * Probe still failing (or the one transient retry already spent) → park with remediation,
 * no infra charge. Probe passing on the first such failure → one infra retry. After
 * {@link MAX_CONSECUTIVE_AUTH_PARKS} parks, the next confirmed failure escalates as a
 * distinct "repeated login failures" policy_escalation (not another auth park).
 * Medium / unattributed auth never sets `limits.authFailure`, so those stay on the
 * generic infra-retry path below.
 */
function routeHighConfidenceAuthFailure(
  limits: RouteLimits
): Extract<DeveloperRouteResult, { next: "human_action" | "retry_developer" }> | null {
  const auth = limits.authFailure;
  if (!auth || auth.confidence !== "high") return null;

  if (auth.consecutiveAuthParks >= MAX_CONSECUTIVE_AUTH_PARKS) {
    return {
      next: "human_action",
      actionType: "policy_escalation",
      reason: repeatedAuthEscalationReason({
        runtime: auth.runtime,
        remediation: auth.remediation,
        rawCause: auth.rawCause,
        priorParks: auth.consecutiveAuthParks,
      }),
    };
  }

  const shouldPark = auth.probeStillFailing || auth.authTransientRetrySpent;
  if (shouldPark) {
    const consecutivePark = auth.consecutiveAuthParks + 1;
    return {
      next: "human_action",
      actionType: "policy_escalation",
      reason: authParkReason({
        runtime: auth.runtime,
        remediation: auth.remediation,
        rawCause: auth.rawCause,
      }),
      runtimeAuthPark: {
        runtime: auth.runtime,
        remediation: auth.remediation,
        rawCause: auth.rawCause,
        consecutivePark,
      },
    };
  }

  // Probe passed and the one transient retry is still available — charge infra like today.
  if (!infraAttemptsRemain(limits)) {
    return {
      next: "human_action",
      actionType: "policy_escalation",
      reason: `${authParkReason({
        runtime: auth.runtime,
        remediation: auth.remediation,
        rawCause: auth.rawCause,
      })} (infra-attempt limit reached).`,
    };
  }
  return {
    next: "retry_developer",
    reason: authParkReason({
      runtime: auth.runtime,
      remediation: auth.remediation,
      rawCause: auth.rawCause,
    }),
    authTransientRetry: true,
  };
}

/**
 * NOT-147: when a timeout/crash left the branch with zero commits ahead of base, stop
 * burning full agent spawns after N failures (default 2 = one auto-retry). Only trips when
 * `commitsAhead` is explicitly known to be 0 — missing progress keeps the budget-only path.
 */
function emptyTipNoProgressGate(
  outcome: DeveloperOutcome & { kind: "timed_out" | "session_failed" },
  limits: RouteLimits,
  lastFailureReason: string
): Extract<DeveloperRouteResult, { next: "human_action" }> | null {
  if (outcome.commitsAhead !== 0) return null;
  const n = limits.noProgressInfraAttempts ?? DEFAULT_NO_PROGRESS_INFRA_ATTEMPTS;
  // infraAttempts = retries already spent; +1 includes the failure being routed.
  const failuresIncludingCurrent = limits.infraAttempts + 1;
  if (failuresIncludingCurrent < n) return null;
  const pointers = [
    outcome.worktreePath ? `worktree: ${outcome.worktreePath}` : null,
    outcome.logPath ? `log: ${outcome.logPath}` : null,
  ].filter((p): p is string => p != null);
  const pointerSuffix = pointers.length > 0 ? ` ${pointers.join("; ")}.` : "";
  return {
    next: "human_action",
    actionType: "policy_escalation",
    reason: `stuck: no commits after ${n} timeouts/crashes. Last failure: ${lastFailureReason}.${pointerSuffix}`,
  };
}

export type ReviewerRouteResult =
  | { next: "final_review"; reason?: string }
  /** Reviewer approved and the issue opted into per-issue auto-merge (NOT-102).
   * `humanMergeChoiceCarried` marks the non-autoMerge variant: the operator
   * already chose merge on this instance and this head is Dealer's own
   * base-sync of the approved head, so the finalize preserves the human
   * choice as the new approval's source instead of a fresh reviewer one. */
  | { next: "auto_merge"; humanMergeChoiceCarried?: true }
  | { next: "retry_developer_with_findings" }
  /** NOT-961: the last allowed review ended without approval — run the issue's one
   * automatic operator round (fresh developer session, same branch and head, frozen
   * criteria and every last-review finding) instead of parking on attempts_exhausted.
   * Spends no review round and resets no budget. */
  | { next: "operator_round"; trigger: "changes_requested" | "bare_escalation"; reason: string }
  /** Head moved mid-review — re-review at the freshly verified SHA, never the stale one.
   * Never spends a review round, but DOES spend an infra attempt: an unbounded chain of
   * these (the head kept moving faster than the reviewer could catch up) would otherwise
   * let the coordinator spawn reviewer sessions indefinitely. */
  | { next: "retry_reviewer_at_new_head"; headSha: string }
  /** Bounded infra retry — a fresh reviewer session at the SAME already-verified head.
   * NOT-368: `authTransientRetry` marks the one allowed infra retry after a high-confidence
   * auth failure whose live probe passed (same contract as developer retry_developer).
   * NOT-1145: `reviewerDeckBootstrapRetry` marks the one allowed same-round retry after
   * a reviewer-reported Agent Deck bootstrap / tool-connection failure. */
  | {
      next: "retry_reviewer";
      headSha: string;
      reason: string;
      authTransientRetry?: true;
      reviewerDeckBootstrapRetry?: true;
      reviewIncomplete?: true;
      /** NOT-1901: this retry is the one corrected-verdict request on the same head. */
      correctedVerdict?: true;
      /** NOT-1714: dispatch the retry to this next healthy independent
       * reviewer (persisted as the issue's reviewer by commands.ts before
       * enqueue, with an `issue.reassigned` audit event). */
      nextReviewerAgentId?: string;
      reviewerFailoverReason?: ReviewerFailoverReason;
      /** NOT-1714: cumulative failed-profile chain for this round/head. */
      failedReviewerAgentIds?: string[];
    }
  | {
      next: "human_action";
      actionType: "attempts_exhausted" | "policy_escalation" | "product_scope_decision";
      reason: string;
      /** NOT-368: confirmed runtime login park — same evidence shape as the developer path. */
      runtimeAuthPark?: RuntimeAuthParkEvidence;
      /** NOT-1145: infrastructure escalation of a repeated reviewer-reported deck
       * bootstrap failure — commands.ts resumes it as a fresh reviewer attempt. */
      reviewerDeckBootstrapFailure?: true;
      reviewIncomplete?: true;
      /** NOT-1714: every eligible reviewer already failed in this chain and
       * no other healthy independent reviewer remains — one actionable hold. */
      reviewerFailoverExhausted?: true;
      reviewerFailoverReason?: ReviewerFailoverReason;
      failedReviewerAgentIds?: string[];
      /** NOT-1901: a corrected verdict was already requested and the verdict stayed contradictory. */
      correctedVerdictFailed?: true;
    }
  /** See DeveloperRouteResult's defer_work — `until` is absent for pending checks. */
  | { next: "defer_work"; reason: string; until?: string };

/** Rendered-UI intake/review developer switching lives in
 * `rendered-ui-routing.ts`; re-exported here so outcome routing and
 * developer routing share one import surface. */
export { needsRenderedUiEvidence } from "./rendered-ui-routing.js";

/**
 * NOT-1145 repair: true when this route came from a reviewer-reported Agent
 * Deck bootstrap failure (the one same-round retry, or the infrastructure
 * escalation after it). Such an outcome never reviewed the diff, so callers
 * must not treat its verdict envelope as a completed review — no
 * `review.submitted`, no finding reconcile/resolve.
 */
export function isReviewerDeckBootstrapFailureRoute(route: ReviewerRouteResult): boolean {
  return (
    (route.next === "retry_reviewer" && route.reviewerDeckBootstrapRetry === true) ||
    (route.next === "human_action" && route.reviewerDeckBootstrapFailure === true) ||
    // NOT-1714: a failover move (or exhaustion hold) caused by a bootstrap
    // failure is the same not-reviewed infrastructure route.
    ("reviewerFailoverReason" in route && route.reviewerFailoverReason === "reviewer_deck_bootstrap_failure")
  );
}

export function isReviewerNotReviewedRoute(route: ReviewerRouteResult): boolean {
  return (
    isReviewerDeckBootstrapFailureRoute(route) ||
    ("reviewIncomplete" in route && route.reviewIncomplete === true) ||
    // NOT-1901: a contradictory verdict (and its one corrected-verdict
    // request) never reviewed the frozen set validly — it must not submit
    // a review, reconcile findings, or resolve frozen blockers.
    ("correctedVerdict" in route && route.correctedVerdict === true) ||
    ("correctedVerdictFailed" in route && route.correctedVerdictFailed === true)
  );
}

/**
 * NOT-1714: the failover route for a reviewer infrastructure failure, or
 * null when routing must keep its legacy route. Null cases: no failover
 * context was prepared (legacy callers/tests), or no candidate qualifies
 * and no profile has yet been moved off (a first failure with nowhere to
 * move keeps the legacy bounded same-reviewer retry / auth park /
 * one-bootstrap-retry routes, so single-reviewer setups are unchanged).
 * With a qualifying candidate the retry moves to that reviewer at the
 * identical pinned head (spending one infra attempt — the overall bound
 * still applies). Once the chain has moved at least once and no candidate
 * remains, the result is the single actionable exhaustion hold: previously
 * failed profiles are never revisited, so the chain cannot cycle.
 */
function routeReviewerFailover(
  limits: RouteLimits,
  pinnedHeadSha: string,
  category: ReviewerFailoverReason,
  baseReason: string,
  notReviewed: "bootstrap" | "incomplete" | undefined
): ReviewerRouteResult | null {
  const ctx = limits.reviewerFailover;
  if (!ctx) return null;
  const failedIds = reviewerFailoverFailedIds(limits);
  const markers: { reviewIncomplete?: true; reviewerDeckBootstrapFailure?: true } = {
    ...(notReviewed === "incomplete" ? { reviewIncomplete: true as const } : {}),
    ...(notReviewed === "bootstrap" ? { reviewerDeckBootstrapFailure: true as const } : {}),
  };
  const next = selectNextReviewerForFailover(ctx);
  if (next) {
    if (!infraAttemptsRemain(limits)) {
      return {
        next: "human_action",
        actionType: "policy_escalation",
        reason: `${baseReason} (infra-attempt limit reached).`,
        ...markers,
        reviewerFailoverReason: category,
        failedReviewerAgentIds: failedIds,
      };
    }
    const label = next.name ? `${next.name} (${next.agentId})` : next.agentId;
    return {
      next: "retry_reviewer",
      headSha: pinnedHeadSha,
      reason: `${baseReason} Moving the review to ${label}, the next healthy independent reviewer, at the same head and round.`,
      // A failover retry is not the legacy one-shot bootstrap retry: the
      // failed-id chain (persisted on the work item) bounds the next hop.
      ...(notReviewed === "incomplete" ? { reviewIncomplete: true as const } : {}),
      nextReviewerAgentId: next.agentId,
      reviewerFailoverReason: category,
      failedReviewerAgentIds: failedIds,
    };
  }
  if ((ctx.previouslyFailedReviewerIds ?? []).length === 0) return null;
  const failedList = failedIds.length > 0 ? failedIds.join(", ") : "none";
  return {
    next: "human_action",
    actionType: "policy_escalation",
    reason:
      `${baseReason} No other healthy independent reviewer is available to take this review ` +
      `(already failed at this head and round: ${failedList}; the developer, Muse and unhealthy profiles are skipped). ` +
      `The review is held at the same head and round — fix a reviewer's health or assign a healthy reviewer, then resume.`,
    ...markers,
    reviewerFailoverExhausted: true,
    reviewerFailoverReason: category,
    failedReviewerAgentIds: failedIds,
  };
}

export function routeReviewerOutcome(
  outcome: ReviewerOutcome,
  limits: RouteLimits & { autoMerge?: boolean },
  pinnedHeadSha: string
): ReviewerRouteResult {
  switch (outcome.kind) {
    case "stale":
      return infraAttemptsRemain(limits)
        ? { next: "retry_reviewer_at_new_head", headSha: outcome.currentHeadSha }
        : {
            next: "human_action",
            actionType: "policy_escalation",
            reason: "The PR head kept moving before the reviewer could evaluate it (infra-attempt limit reached).",
          };
    case "session_failed":
    case "deck_failure":
    case "publish_failed": {
      // NOT-368: reviewer login deaths use the same auth-park tie-breaker as developers.
      // Only session_failed carries auth (timed_out is folded into session_failed for reviewers).
      const authPark = outcome.kind === "session_failed" ? routeHighConfidenceAuthFailure(limits) : null;
      const reason =
        outcome.kind === "deck_failure"
          ? `Agent Deck ${outcome.reason}`
          : outcome.kind === "session_failed"
          ? (outcome.reason ??
            "Reviewer session failed, timed out, its worktree checkout failed, or its output was unparseable.")
          : (outcome.reason ?? "Review publication to GitHub failed.");
      // A below-minimum Runner fleet is a rollout transient: wait and retry
      // on backoff (commands.ts deferral) instead of the NOT-1414 hold.
      const versionWait =
        outcome.kind === "session_failed" ? runnerVersionBelowMinimumWaitReason(reason) : null;
      if (versionWait) {
        return { next: "defer_work", reason: versionWait };
      }
      // NOT-1414: same unschedulable hold as the developer route.
      if (outcome.kind === "session_failed" && isRunnerUnschedulableReason(reason)) {
        return {
          next: "human_action",
          actionType: "policy_escalation",
          reason: runnerUnschedulableHoldReason(reason),
        };
      }
      // NOT-1714: a reviewer-profile infrastructure failure (auth death,
      // crashed/timed-out session, Deck preflight failure) moves the review
      // to the next healthy independent reviewer when the health refresh
      // found one, instead of retrying the failed profile or parking while
      // a healthy reviewer sits idle. A publish failure is GitHub-side, not
      // profile-side, so it keeps the legacy same-reviewer retry below.
      if (outcome.kind !== "publish_failed") {
        const failover = routeReviewerFailover(
          limits,
          pinnedHeadSha,
          authPark ? "reviewer_auth_failure" : "reviewer_unavailable",
          authPark ? authPark.reason : reason,
          undefined
        );
        if (failover) return failover;
      }
      if (authPark) {
        if (authPark.next === "human_action") {
          return {
            next: "human_action",
            actionType: authPark.actionType,
            reason: authPark.reason,
            ...("runtimeAuthPark" in authPark && authPark.runtimeAuthPark
              ? { runtimeAuthPark: authPark.runtimeAuthPark }
              : {}),
          };
        }
        // Transient auth retry → fresh reviewer at the pinned head (not a developer round).
        return {
          next: "retry_reviewer",
          headSha: pinnedHeadSha,
          reason: authPark.reason,
          ...(authPark.authTransientRetry ? { authTransientRetry: true as const } : {}),
        };
      }
      return infraAttemptsRemain(limits)
        ? { next: "retry_reviewer", headSha: pinnedHeadSha, reason }
        : { next: "human_action", actionType: "policy_escalation", reason: `${reason} (infra-attempt limit reached).` };
    }
    case "usage_capped":
      // NOT-1714: with a health-refreshed next reviewer the review moves to
      // them at the pinned head/round instead of deferring on the capped
      // profile. (commands.ts intercepts usage_capped before routing and
      // reroutes the same way, spending one infra attempt under the same
      // bound; this arm covers direct routing callers.) No candidate keeps
      // today's deferral.
      return (
        routeReviewerFailover(
          limits,
          pinnedHeadSha,
          "usage_capped",
          `Reviewer usage-capped until ${outcome.until}: ${outcome.reason}`,
          undefined
        ) ?? { next: "defer_work", until: outcome.until, reason: outcome.reason }
      );
    case "checks_pending":
      // NOT-1403 repair: applyCompletion intercepts this kind into the CI-wait
      // deferral before routing (same as the developer kind); reaching routing
      // directly (unit callers) must still read as a wait, never a review.
      return { next: "defer_work", reason: outcome.reason };
    case "github_credential_failed":
      // NOT-1933: park once naming the credential owner; never fail over to
      // another reviewer or login for a GitHub-side credential problem.
      return { next: "human_action", actionType: "policy_escalation", reason: outcome.reason };
    case "verdict":
      return routeVerdict(outcome.result, limits, pinnedHeadSha);
  }
}

/**
 * NOT-1145: a reviewer that stopped at the deck bootstrap gate reports the
 * failure in its verdict text instead of a review — often as an escalated
 * verdict whose `productScopeQuestion` is really "bind/get_bound_deck hung,
 * should I proceed without the deck?". Routing that text to
 * `product_scope_decision` asks the operator a product question nobody asked
 * (the 2026-12-16 stalls).
 *
 * Repair round 2: deck-failure wording inside a *completed* review's
 * findings/risks is a review finding about deck-tool error handling, not a
 * session bootstrap failure. This classifier therefore never scans
 * `findings`/`risks`, and a top-level deck-failure match only counts on a
 * findings-free verdict with a not-reviewed signal (explicit "not reviewed
 * / could not review / stopped before the review" in an assessment or the
 * product question, or the inferred shape of a findings-free escalated
 * verdict asking to proceed without the deck). A completed escalated
 * review with a genuine product question, and a completed
 * changes_requested review about deck-tool error
 * handling, fall through to their normal routes.
 */
const DECK_FAILURE_WORDS =
  "fail(?:ed|ure)?|error|timed?\\s*out|timeout|never returned|no response|hung|stall(?:ed)?|unreachable|unavailable|absent|missing|could not connect|disconnect";
const DECK_TOOL_ALTERNATION = "bind_workspace|get_bound_deck|get_playbook";
const DECK_BOOTSTRAP_FAILURE_PATTERNS: RegExp[] = [
  new RegExp(`(?:${DECK_TOOL_ALTERNATION})[^.\\n]{0,80}(?:${DECK_FAILURE_WORDS})`, "i"),
  new RegExp(`(?:${DECK_FAILURE_WORDS})[^.\\n]{0,80}(?:${DECK_TOOL_ALTERNATION})`, "i"),
  new RegExp(
    `(?:get_bound_deck|bind_workspace)[^.\\n]{0,80}(?:different deck|wrong deck|does not match|did not match|mismatch)`,
    "i"
  ),
  new RegExp(
    `agent deck[^.\\n]{0,80}(?:bootstrap|tool[- ]connection|connection|mcp)[^.\\n]{0,80}(?:${DECK_FAILURE_WORDS})`,
    "i"
  ),
  new RegExp(
    `(?:${DECK_FAILURE_WORDS})[^.\\n]{0,80}agent deck[^.\\n]{0,40}(?:bootstrap|tool[- ]connection|connection|mcp)`,
    "i"
  ),
  new RegExp(`(?:deck|mcp) tools?[^.\\n]{0,60}(?:${DECK_FAILURE_WORDS})`, "i"),
  new RegExp(`tool[- ]connection[^.\\n]{0,60}(?:${DECK_FAILURE_WORDS})`, "i"),
];
const DECK_CONTEXT_RE = /agent deck|bind_workspace|get_bound_deck|get_playbook|tool[- ]connection|\bmcp\b/i;

/**
 * Explicit not-reviewed signals in a top-level verdict field: the reviewer
 * states it never got to review. Bare "bootstrap failure" is weaker (a
 * completed review can discuss the app's bootstrap handling), so it only
 * counts on the inferred path below, never over completed findings. The
 * ambiguous bare phrase "no review evidence" is deliberately absent: a
 * completed review can say "No review evidence covers retry behavior after
 * get_bound_deck failure" about one gap while still delivering findings.
 * Every signal here only counts on a findings-free verdict (see below) —
 * the prescribed bootstrap shape carries no findings, so a verdict with
 * findings is always treated as a completed review.
 */
const STRONG_NOT_REVIEWED_PATTERNS: RegExp[] = [
  /\bnot reviewed\b/i,
  /\bdid not (?:complete )?(?:the )?review\b/i,
  /\bcould not (?:complete )?(?:the )?review\b/i,
  /\bunable to (?:complete )?(?:the )?review\b/i,
  /\bno review (?:was |had been )?(?:performed|completed|started|done)\b/i,
  /\breview (?:was |has |had been )?(?:not|never) (?:performed|completed|started|begun)\b/i,
  /\bbefore (?:the )?review(?:ing)?\b[^.\n]{0,40}\b(?:stalled|stopped|halted|hung|timed?\s*out|never returned|failed|error)\b|\b(?:stalled|stopped|halted|hung)\b[^.\n]{0,40}\bbefore (?:the )?review(?:ing)?\b/i,
  /\bstopped (?:at|before|during)\b[^.\n]{0,60}\bbootstrap\b/i,
];
/** A findings-free escalated verdict asking to proceed without the deck. */
const SESSION_WITHOUT_DECK_RE =
  /\bshould i\b|\bproceed without\b|\breview without\b|without (?:the )?(?:agent deck|deck)\b|\bi could not\b|\bunable to\b/i;

function reviewerDeckBootstrapFailure(result: ReviewerResult): string | null {
  // Top-level verdict text only — findings/risks describe the reviewed diff
  // (a completed review about deck-tool error handling is not a bootstrap
  // failure), so they are deliberately not scanned.
  const fields: Array<string | undefined> = [
    result.productScopeQuestion,
    result.acceptanceCriteriaAssessment,
    result.evidenceAssessment,
    result.exitPredicateAssessment,
  ];
  let deckFailureField: string | null = null;
  let genericBootstrap = false;
  for (const field of fields) {
    if (!field?.trim()) continue;
    const hit = DECK_BOOTSTRAP_FAILURE_PATTERNS.some((pattern) => pattern.test(field));
    // The prompt tells the reviewer to report "bootstrap failure" naming the
    // failed call — count it only with deck context in the same field, so a
    // product question about the app's own bootstrap failure is preserved.
    const generic = /\bbootstrap failure\b/i.test(field) && DECK_CONTEXT_RE.test(field);
    if ((hit || generic) && deckFailureField === null) deckFailureField = field.trim();
    if (generic) genericBootstrap = true;
  }
  if (deckFailureField === null) return null;

  // Findings gate: the prompt prescribes a findings-free bootstrap report
  // ("not reviewed: bootstrap failure — …", with no findings), so any
  // findings-bearing verdict is a completed review whose deck-failure
  // wording is a finding about the diff, never a session bootstrap failure.
  // Without this gate a completed changes_requested verdict whose
  // assessment merely mentions a coverage gap (e.g. "No review evidence
  // covers retry behavior after get_bound_deck failure") was retried as
  // infrastructure and its findings dropped.
  const strongNotReviewed =
    result.findings.length === 0 &&
    fields.some(
      (field) => field?.trim() && STRONG_NOT_REVIEWED_PATTERNS.some((pattern) => pattern.test(field))
    );
  if (strongNotReviewed) return deckFailureField;

  // Inferred path: no completed findings, and the failure is reported as the
  // "bootstrap failure" phrase or as an escalated question about proceeding
  // without the deck (the 2026-12-16 stall shape). A completed review always
  // carries findings, so this cannot swallow one.
  const product = result.productScopeQuestion?.trim() || null;
  if (
    result.findings.length === 0 &&
    (genericBootstrap ||
      (deckFailureField === product && product !== null && SESSION_WITHOUT_DECK_RE.test(product)))
  ) {
    return deckFailureField;
  }
  return null;
}

/**
 * NOT-1714: the infrastructure-failure text of a verdict envelope that never
 * reviewed the diff (unreadable/incomplete report, or a Deck bootstrap
 * failure on a non-approving verdict) — the same two signals routeVerdict
 * routes as infrastructure. commands.ts uses this to decide whether to
 * health-refresh a next reviewer before routing; null means the verdict is
 * a completed review and no failover applies.
 */
export function reviewerInfraReportReason(result: ReviewerResult): string | null {
  const incomplete = incompleteReviewReason(result);
  if (incomplete) return incomplete;
  if (normalizeReviewerResult(result).verdict !== "approved") {
    return reviewerDeckBootstrapFailure(result);
  }
  return null;
}

function routeVerdict(
  result: ReviewerResult,
  limits: RouteLimits & { autoMerge?: boolean },
  pinnedHeadSha: string
): ReviewerRouteResult {
  // Defense in depth: same invariants as parseReviewerResult / PRD §6.4 (NOT-150).
  // NOT-1939: demote untraced evidence blockers to advisory before routing —
  // a changes_requested verdict left with no traced blocker approves below
  // instead of spending a developer round.
  const normalized = normalizeReviewerResult(demoteUntracedBlockingFindings(result, limits.blockingTraceContext));
  // Checkout failures share the ordinary infrastructure budget. They must
  // neither spend the special Deck retry nor resolve earlier findings.
  const reason = incompleteReviewReason(result);
  if (reason) {
    // NOT-1714: an unreadable/incomplete verdict moves to the next healthy
    // reviewer when one was health-refreshed, instead of re-asking the
    // profile that just failed to produce a verdict at the same head.
    const failover = routeReviewerFailover(limits, pinnedHeadSha, "reviewer_unreadable_verdict", reason, "incomplete");
    if (failover) return failover;
    return infraAttemptsRemain(limits)
      ? { next: "retry_reviewer", headSha: pinnedHeadSha, reason, reviewIncomplete: true }
      : {
          next: "human_action",
          actionType: "policy_escalation",
          reviewIncomplete: true,
          reason: `${reason} (infra-attempt limit reached).`,
        };
  }
  // NOT-1145: a non-approving verdict that reports an Agent Deck bootstrap /
  // tool-connection failure never reviewed the diff — route it as
  // infrastructure, not as the finding/product question it is phrased as.
  // The same review round retries exactly once (the retry enqueue carries
  // `reviewerDeckBootstrapRetrySpent` for the next attempt); a repeat
  // escalates as infrastructure with the failure reason. An approved verdict
  // completed a review, so a passing mention in passing text stays normal.
  if (normalized.verdict !== "approved") {
    const bootstrapFailure = reviewerDeckBootstrapFailure(result);
    if (bootstrapFailure !== null) {
      // NOT-1714: with a health-refreshed next reviewer, move the review to
      // them (the failed-id chain bounds further hops) instead of spending
      // the one same-retry on the profile whose Deck bootstrap just failed.
      const failover = routeReviewerFailover(
        limits,
        pinnedHeadSha,
        "reviewer_deck_bootstrap_failure",
        `Agent Deck bootstrap failed: ${bootstrapFailure}`,
        "bootstrap"
      );
      if (failover) return failover;
      if (limits.reviewerDeckBootstrapRetrySpent) {
        return {
          next: "human_action",
          actionType: "policy_escalation",
          reason: `Agent Deck bootstrap failed after one retry: ${bootstrapFailure}`,
          reviewerDeckBootstrapFailure: true,
        };
      }
      return {
        next: "retry_reviewer",
        headSha: pinnedHeadSha,
        reason: `Agent Deck bootstrap failed: ${bootstrapFailure}`,
        reviewerDeckBootstrapRetry: true,
      };
    }
  }
  // NOT-1901: with a frozen first-blocking set, a later verdict must
  // disposition every original blocker with evidence on the current head.
  // Unsupported new blockers (late nits, undo requests without regression
  // evidence, repeated slugs without failed behavior) and contradictory
  // verdicts (approval over unresolved originals, stale SHA, missing
  // dispositions) spend zero developer rounds: one corrected verdict on
  // the same head, then fail closed. A genuine escalated product question
  // keeps its route below.
  if (limits.frozenBlockers?.length && normalized.verdict !== "escalated") {
    const validation = validateFrozenReview(result, limits.frozenBlockers, { headSha: pinnedHeadSha }, limits.blockingTraceContext);
    if (!validation.valid) {
      const detail = validation.reasons.join("; ");
      if (limits.correctedVerdictSpent) {
        return {
          next: "human_action",
          actionType: "policy_escalation",
          correctedVerdictFailed: true,
          reason:
            `Reviewer verdict stayed contradictory after the one corrected verdict request on the same head: ${detail}. ` +
            `Failing closed — approval is never synthesized and no developer round is spent on unsupported findings.`,
        };
      }
      if (!infraAttemptsRemain(limits)) {
        return {
          next: "human_action",
          actionType: "policy_escalation",
          correctedVerdictFailed: true,
          reason: `Contradictory reviewer verdict and no infra attempt remains for a corrected verdict: ${detail}.`,
        };
      }
      return {
        next: "retry_reviewer",
        headSha: pinnedHeadSha,
        correctedVerdict: true,
        reason: `Contradictory reviewer verdict: ${detail}. Requesting one corrected verdict on the same head.`,
      };
    }
  }
  switch (normalized.verdict) {
    case "approved":
      if (limits.autoMerge) return { next: "auto_merge" };
      // Operator already chose merge on this instance and Dealer itself
      // synced the base onto this head: the approving re-review parks for
      // the pinned finalize (merge once green) instead of asking again.
      if (limits.humanMergeChoiceOnDealerSyncHead) {
        return { next: "auto_merge", humanMergeChoiceCarried: true };
      }
      return { next: "final_review" };
    case "changes_requested":
      if (roundsRemain(limits)) return { next: "retry_developer_with_findings" };
      // NOT-150 remaps a bare escalate to changes_requested before routing; the raw
      // verdict still tells the two exhausted triggers apart for the operator round.
      return exhaustedRoute(
        limits,
        result.verdict === "escalated" ? "bare_escalation" : "changes_requested"
      );
    case "escalated":
      return normalized.productScopeQuestion
        ? { next: "human_action", actionType: "product_scope_decision", reason: normalized.productScopeQuestion }
        : // Illegal bare escalate — treat as changes_requested so repair can run (NOT-150).
          roundsRemain(limits)
          ? { next: "retry_developer_with_findings" }
          : exhaustedRoute(limits, "bare_escalation");
  }
}

/**
 * NOT-961: the review-round limit is reached without approval. The issue's one
 * operator round runs first; only once it is spent does the old attempts_exhausted
 * park apply (a human retry then grants a fresh review budget, NOT-1720).
 */
function exhaustedRoute(
  limits: RouteLimits,
  trigger: "changes_requested" | "bare_escalation"
): ReviewerRouteResult {
  const reason =
    trigger === "changes_requested"
      ? "Reviewer requested changes and the review-round limit is reached."
      : "Reviewer escalated without a product scope question and the review-round limit is reached.";
  if (limits.operatorRoundAvailable) {
    return { next: "operator_round", trigger, reason: `${reason} Running the one automatic operator round.` };
  }
  return { next: "human_action", actionType: "attempts_exhausted", reason };
}
