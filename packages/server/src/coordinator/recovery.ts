// packages/server/src/coordinator/recovery.ts
//
// Startup + periodic recovery for the coordinator kernel. A crash can leave a work item
// `leased` with no live worker; once its lease expires (no heartbeat for `leaseMs`)
// recovery reclaims it and routes it through the *same* bounded retry/escalation policy as
// an observed failure — never merely a status rewrite (design §"Durable dispatch and
// recovery"). Mirrors recoverOrphanedRuns() in queue/dispatcher.ts, for the kernel.
//
// NOT-128: "the same policy" means the same *budget*. A presumed-dead reclaim is a host- or
// coordinator-level failure, so it spends `issues.infra_attempts` (bounded by
// `max_infra_attempts`, exhaustion escalating through routing's policy_escalation) and
// refunds the claim-time `attempt_count` bump. Three sleeping-laptop reclaims used to burn a
// ticket's entire developer allowance and dump it on a human, even though the agent never
// failed once — `attempt_count` is no longer load-bearing on this path at all.
//
// An expired lease is a *suspicion*, not a verdict (NOT-124/125). Before reclaiming, two
// gates ask whether the worker is actually gone: the spawned CLI's pid is checked for
// liveness, and a wall-clock jump that outran the monotonic clock (the host slept) buys
// every pre-jump lease one grace window. Both only ever BLOCK a reclaim — neither can
// cause one, and neither replaces the lease-token CAS that fences the write itself.
//
// NOT-1315: local worker execution was removed, so the pid gate is gone. A
// queued/running Runner job holds its Dealer lease on Runner evidence alone
// (below); a legacy local attempt has no Runner job and is rejected visibly
// at startup (`rejectLegacyStartupWorkers`) or reclaimed on lease expiry —
// never held or killed by pid polling.
//
// Each candidate is reclaimed in its OWN transaction. The reclaim CAS is fenced on both
// the lease token AND `lease_expires_at < now`, so a worker that heartbeats or completes
// between recovery's read-only snapshot and its write keeps/wins its lease. A dead-lettered
// item is CAS'd to `dead` and routed together, so a crash can't strand it with no next
// effect; and one item that fails to route never rolls back the others.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { canTransitionIssue, isTerminalIssueStatus, type Issue } from "@agent-dealer/shared";
import { getDb } from "../db/index.js";
import {
  getIssue,
  incrementIssueInfraAttempts,
  listIssues,
  recordIssuePublication,
  transitionIssue,
} from "../repository/issues.js";
import { listHumanActionsForIssue } from "../repository/human-actions.js";
import { enqueueIssueWithOutcome, getQueuedEntryForIssue } from "../repository/queue-entries.js";
import { appendWorkflowEvent, getActiveWorkflowInstance, hasRunnerQueuedEvent, listWorkflowEventsForIssue } from "../repository/workflow-events.js";
import type { WorkerSession } from "@agent-dealer/shared";
import {
  completeSession,
  getWorkerSession,
  hasRunnerRequiredPlacement,
  heartbeatSession,
  mergeSessionMetadata,
  recordRunnerQueuedAt,
} from "../repository/worker-sessions.js";
import { availabilityBlocksRouting, type ResolvedAvailability } from "../capacity/live-probe.js";
import { resolveCapacityAvailability } from "../capacity/capacity-account.js";
import {
  deferWorkItem,
  enqueueWorkItem,
  finishWorkItem,
  getWorkItem,
  listExpiredLeases,
  listWorkItemsForIssue,
  refreshHeartbeat,
  requeueWorkItem,
  type WorkItem,
} from "../repository/work-items.js";
import { infraAttemptsRemain } from "./routing.js";
import { activeClockJumpGrace, type ClockJump } from "./clock-jump.js";
import { COORDINATOR_PROCESS_OWNER } from "./process-liveness.js";
import { RunnerSilence, sessionIdleTimeoutMs } from "./session-timeouts.js";
import { getRunnerJobClient, persistRunnerState, queryRunnerJob, readRunnerState, resolveRunnerPollIntervalMs, type RunnerJobView } from "./runner-spawn.js";
import { emitHostSuspended } from "./agent-boundaries.js";
import { abortIssue, checkIssueReadiness, escalateForRecovery, queuedProfileSnapshot, routeAppliedOutcome } from "./commands.js";
import { dismissOpenHumanActionsOnTerminalIssues } from "./terminal-human-actions.js";
import {
  GH_MERGE_TIMEOUT_MS,
  isAutoMergeInFlight,
  listStrandedAutoMerges,
  recoverStrandedAutoMerges,
  resolveAutoMergeCwd,
} from "./auto-merge.js";
import { OPERATOR_FILING_INTENT, recoverStrandedOperatorRounds } from "./operator-round.js";
import { triggerLinearPostMerge } from "./linear-merge-verify.js";
import { flushSessionActivity, workerSessionPayload } from "./session-progress.js";
import { PRESUMED_DEAD_REASON, presumedDeadReclaimReason, succeededRunnerReclaimReason } from "./failure-reason.js";
import {
  adoptRunnerAttemptForCheckout,
  classifyIssueRepo,
  cleanupRunnerAttemptForCheckout,
} from "../adapters/managed-repo.js";
import { recordCausesForWorkerFailedEvent } from "./failure-cause.js";
import {
  baseRefCandidates,
  developerBranchName,
  hasPublishableWork,
  inspectBranchProgress,
  type PublishableBranch,
} from "./branch-progress.js";

const num = (name: string, dflt: number): number => Number(process.env[name] ?? dflt);

const recoverySilence = new Map<string, RunnerSilence>();

// ------------------------------------------------------------------------------------
// NOT-1544: reattach the event consumer for a held Runner job after a Dealer restart.
//
// Before this, recovery classified a persisted job as `held_worker` and renewed its
// lease on Runner evidence but left the adoption cursor untouched — the restarted
// process had no consumer, so fresh output never reached the session transcript,
// `heartbeatAt` froze, and live progress went stale while the job ran perfectly well.
// The helpers below reuse what the original consumer (`createRemoteSpawn`) persists:
// the same Runner job id and cursor on the same worker session, appending only events
// after the durable cursor (so repeats never replay), then the existing session
// progress handling (`flushSessionActivity`, deduped by durable log offset). Every
// poll is fenced on the current lease token: a lost lease stops the consumer without
// appending. A terminal view is consumed and the consumer stops — terminal recovery
// itself is unchanged (the succeeded job is still adopted by its successor on lease
// expiry, a failed/lost job still reclaims under the infra budget).
// ------------------------------------------------------------------------------------

const TERMINAL_RUNNER_VIEW_STATUSES: ReadonlySet<RunnerJobView["status"]> = new Set([
  "succeeded",
  "failed",
  "timed_out",
  "lost",
  "cancelled",
]);

type HeldConsumeOutcome = "held" | "terminal" | "lost";

const heldWorkerReattach = new Map<string, { sessionId: string; stop: () => void }>();

/** Stop every held-worker reattach consumer (shutdown / tests). Timers are unref'd; this is the explicit drain. */
export function stopAllHeldWorkerReattach(): void {
  for (const entry of [...heldWorkerReattach.values()]) entry.stop();
  heldWorkerReattach.clear();
}

/**
 * Append only the events after the session's durable cursor, then advance that cursor
 * (same order as `createRemoteSpawn.appendEvents`: bytes first, cursor second, so a
 * crash between them replays nothing — the replay is filtered by the fresh cursor).
 * Returns how many events were appended. A session with no log path keeps its cursor
 * untouched, exactly as before this reattach existed.
 */
function appendHeldRunnerEvents(args: {
  sessionId: string;
  logPath: string;
  jobId: string;
  view: RunnerJobView;
}): number {
  const freshState = readRunnerState(args.sessionId);
  if (!freshState || freshState.jobId !== args.jobId) return 0;
  const fresh = args.view.events
    .filter((e) => e.seq > freshState.cursor)
    .sort((a, b) => a.seq - b.seq);
  if (fresh.length === 0) return 0;
  const lines = fresh.map(({ chunk }) => (chunk && !chunk.endsWith("\n") ? chunk + "\n" : chunk));
  fs.appendFileSync(args.logPath, lines.join(""), "utf8");
  persistRunnerState(args.sessionId, { cursor: fresh[fresh.length - 1]!.seq, state: args.view.status });
  return fresh.length;
}

/**
 * One consumption step for a held job under its current lease. `renewLease` is true
 * for queued/running views (the lease is the fence and the liveness renewal); a
 * terminal view is fenced by a token/status re-read instead of extending the lease,
 * so the existing lease-expiry terminal recovery still owns what happens next.
 */
function consumeHeldRunnerView(args: {
  workItemId: string;
  leaseToken: string;
  leaseMs: number;
  session: WorkerSession;
  jobId: string;
  view: RunnerJobView;
  renewLease: boolean;
}): HeldConsumeOutcome {
  if (args.renewLease) {
    if (!refreshHeartbeat(args.workItemId, args.leaseToken, { leaseMs: args.leaseMs })) return "lost";
  } else {
    const item = getWorkItem(args.workItemId);
    if (!item || item.status !== "leased" || item.leaseToken !== args.leaseToken) return "lost";
  }
  const terminal = TERMINAL_RUNNER_VIEW_STATUSES.has(args.view.status);
  let appended = 0;
  const logPath = args.session.logPath;
  if (logPath) {
    try {
      appended = appendHeldRunnerEvents({
        sessionId: args.session.id,
        logPath,
        jobId: args.jobId,
        view: args.view,
      });
    } catch (err) {
      // Bytes not appended -> cursor not advanced -> the next poll retries the same
      // events. The lease was still renewed above, so liveness evidence is not lost.
      console.error("[coordinator] held worker transcript append", args.session.id, err);
    }
    if (args.view.status === "queued") {
      if (args.view.queuedAtRunner && args.session.queuedAtRunner == null) {
        recordRunnerQueuedAt(args.session.id, args.view.queuedAtRunner);
      }
      persistRunnerState(args.session.id, { state: "queued" });
    }
  }
  heartbeatSession(args.session.id);
  if (appended > 0 && logPath && (args.session.role === "developer" || args.session.role === "reviewer")) {
    try {
      flushSessionActivity({
        issueId: args.session.issueId,
        role: args.session.role,
        round: args.session.round,
        logPath,
        workerSessionId: args.session.id,
      });
    } catch (err) {
      console.error("[coordinator] held worker session progress flush", args.session.id, err);
    }
  }
  return terminal ? "terminal" : "held";
}

/**
 * Start (once per Runner job) the background consumer that keeps a held worker's
 * transcript / heartbeat / live progress advancing after a restart. Repeated
 * reconciliation is a no-op while an entry exists, and the consumer stops itself on
 * terminal evidence, a lost lease, a non-running session, an unqueryable Runner, or
 * the same idle-silence evidence lease-expiry recovery uses — in every case leaving
 * the existing recovery policy to own what happens next.
 */
export function ensureHeldWorkerReattach(args: {
  workItemId: string;
  leaseToken: string;
  sessionId: string;
  jobId: string;
  leaseMs: number;
}): void {
  if (heldWorkerReattach.has(args.jobId)) return;
  const pollIntervalMs = resolveRunnerPollIntervalMs();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const entry = {
    sessionId: args.sessionId,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (heldWorkerReattach.get(args.jobId) === entry) heldWorkerReattach.delete(args.jobId);
    },
  };
  heldWorkerReattach.set(args.jobId, entry);
  // The consumer tracks silence itself; the shared recovery map is seeded only
  // when this consumer stops on idle (below), so a later lease-expiry pass sees
  // the same idle evidence and reclaims/cancels instead of renewing a fresh cycle.
  const silence = new RunnerSilence();
  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const item = getWorkItem(args.workItemId);
      if (
        !item ||
        item.status !== "leased" ||
        item.leaseToken !== args.leaseToken ||
        item.workerSessionId !== args.sessionId
      ) {
        entry.stop();
        return;
      }
      const session = getWorkerSession(args.sessionId);
      if (!session || session.status !== "running") {
        entry.stop();
        return;
      }
      const state = readRunnerState(args.sessionId);
      if (!state || state.jobId !== args.jobId) {
        entry.stop();
        return;
      }
      const view = await queryRunnerJob(getRunnerJobClient(), args.jobId, state.cursor);
      if (!view) {
        entry.stop();
        return;
      }
      if (view.status === "running" && silence.expired(view.events, undefined, Date.now())) {
        // Idle evidence complete: stop without renewing, and seed the recovery
        // map with an equally-stale tracker so the lease-expiry pass reclaims
        // and cancels this job rather than starting a fresh hold cycle.
        const idleMs = sessionIdleTimeoutMs();
        if (idleMs) {
          const seeded = new RunnerSilence();
          seeded.expired([], undefined, Date.now() - idleMs - 1);
          recoverySilence.set(args.jobId, seeded);
        }
        entry.stop();
        return;
      }
      const outcome = consumeHeldRunnerView({
        workItemId: args.workItemId,
        leaseToken: args.leaseToken,
        leaseMs: args.leaseMs,
        session,
        jobId: args.jobId,
        view,
        renewLease: !TERMINAL_RUNNER_VIEW_STATUSES.has(view.status),
      });
      if (outcome !== "held") {
        entry.stop();
        return;
      }
    } catch (err) {
      console.error("[coordinator] held worker reattach", args.jobId, err);
      entry.stop();
      return;
    }
    if (!stopped) {
      timer = setTimeout(() => {
        void tick();
      }, pollIntervalMs);
      timer.unref?.();
    }
  };
  void tick();
}

export interface RecoverResult {
  /** Work items requeued for another (full) attempt. */
  reclaimed: string[];
  /** Reclaims re-pointed at the no-agent publish path because the branch already had
   * commits (NOT-129) — disjoint from `reclaimed`. */
  republished: string[];
  /** Work items past the issue's infra-attempt limit — dead-lettered and routed to a human
   * action. Never bounded by `attempt_count`: the agent didn't fail (NOT-128). */
  deadLettered: string[];
  /** Issues whose auto-merge park was finalized after a crash (NOT-102). */
  autoMergesFinalized: string[];
  /** Expired leases deferred (not spent) because the runtime is known usage-capped (NOT-111). */
  deferredForCap: string[];
  /** Expired leases left alone because their Runner job is queued/running (NOT-1302). */
  heldAlive: string[];
  /** Expired leases left alone because the host was suspended across them (NOT-125). */
  heldAcrossClockJump: string[];
  /** NOT-333: reviewer work items re-enqueued for issues stranded in `reviewing`
   * with an open instance and no pending/leased work. */
  strandedReviewingRecovered: string[];
}

/**
 * NOT-333: an issue parked in `reviewing` with an open workflow instance but no
 * pending/leased work item is stranded — nothing will ever claim it (the NOT-200
 * shape: a resume round that pushed nothing deduped its reviewer enqueue against the
 * already-terminal reviewer row). Re-enqueue one reviewer round at the current head.
 *
 * Bounded by construction: the fresh pending row makes the very next pass a no-op, so
 * this fires at most once per stranding. Item history is required — reaching
 * `reviewing` always enqueues a reviewer, so a bare row with no work items at all has
 * nothing to resume and is left alone.
 */
export function recoverStrandedReviewing(): string[] {
  const recovered: string[] = [];
  for (const issue of listIssues("reviewing")) {
    const instance = getActiveWorkflowInstance(issue.id);
    if (!instance) continue;
    const items = listWorkItemsForIssue(issue.id);
    if (items.length === 0) continue;
    if (items.some((w) => w.status === "pending" || w.status === "leased")) continue;
    const headSha = issue.headSha ?? null;
    const baseKey = `${instance.id}:reviewer:${issue.currentRound}${headSha ? `:${headSha}` : ""}:stranded-recovery`;
    const taken = new Set(items.map((w) => w.idempotencyKey));
    let key = baseKey;
    for (let n = 2; taken.has(key); n++) key = `${baseKey}:${n}`;
    console.warn("[coordinator] issue stranded in reviewing with no active work — re-enqueueing reviewer", {
      issueId: issue.id,
      workflowInstanceId: instance.id,
      round: issue.currentRound,
      headSha,
    });
    const next = enqueueWorkItem({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      kind: "reviewer",
      round: issue.currentRound,
      payload: {
        ...(headSha ? { inputSha: headSha } : {}),
        profileSnapshot: queuedProfileSnapshot(issue, "reviewer"),
      },
      idempotencyKey: key,
    });
    recovered.push(next.id);
  }
  return recovered;
}

/** Fail a worker_session still `running` for an item whose worker is gone. */
function failOrphanSession(workerSessionId: string | null): void {
  if (!workerSessionId) return;
  const row = getDb()
    .prepare("SELECT status FROM worker_sessions WHERE id = ?")
    .get(workerSessionId) as { status: string } | undefined;
  if (row?.status === "running") {
    completeSession(workerSessionId, {
      status: "failed",
      errorJson: JSON.stringify({ reason: PRESUMED_DEAD_REASON }),
    });
  }
}

/** Commits the reclaim is about to republish, by branch state (0 when there is nothing). */
function republishCommits(republish: PublishableBranch | null): number {
  if (republish === null) return 0;
  return republish.state === "unpushed" ? republish.unpushed : republish.ahead;
}

/**
 * The prose reason for one reclaim, resolved once per item so the timeline event, the next
 * session's `retryReason` prompt and the work item's `error_json` all say the same thing.
 */
function reclaimReason(item: WorkItem, republish: PublishableBranch | null): string {
  const role = item.kind === "developer" ? "developer" : "reviewer";
  return presumedDeadReclaimReason(
    role,
    republish
      ? {
          branch: republish.branch,
          commits: republishCommits(republish),
          alreadyPushed: republish.state === "published",
        }
      : null
  );
}

/**
 * Timeline-visible failure for a soft reclaim (infra budget remaining). Does not change issue
 * status — the item is requeued — but operators need the presumed-dead reason on the
 * timeline the same way worker.deferred surfaces a cap reason (NOT-113).
 *
 * `republish` (NOT-129) makes the two shapes of reclaim distinguishable: "we're just
 * republishing what it already did" must not look like "the agent is redoing this". Both the
 * prose reason and the machine-readable `recovery`/`branchState` fields carry it, and the
 * republish case additionally rewrites the issue's live intent — during the three-hour
 * NOT-121 window nothing on screen said which of the two was happening.
 */
function emitPresumedDeadFailed(
  item: WorkItem,
  republish: PublishableBranch | null,
  reason: string,
  // NOT-1546: the completed Runner job this reclaim is adopting, when it is one.
  runner?: RunnerAdoptionInfo | null
): void {
  failOrphanSession(item.workerSessionId);
  const issue = getIssue(item.issueId);
  const instance = getActiveWorkflowInstance(item.issueId);
  if (!issue || !instance || instance.id !== item.workflowInstanceId) return;
  const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
  const role = item.kind === "developer" ? "developer" : "reviewer";
  const alreadyPushed = republish?.state === "published";
  const commits = republishCommits(republish);
  const event = appendWorkflowEvent({
    issueId: issue.id,
    workflowInstanceId: instance.id,
    workerSessionId: item.workerSessionId,
    type: "worker.failed",
    actorType: role,
    stage: issue.status,
    round: item.round,
    payload: {
      ...workerSessionPayload({
        runtime: session?.runtime,
        model: session?.model,
        sessionId: item.workerSessionId ?? "",
        worktreePath: session?.worktreePath,
      }),
      outcome: "session_failed",
      reason,
      recovery: republish ? "republish" : "rerun",
      ...(republish ? { branchState: republish.state, branch: republish.branch, commits } : {}),
      ...(runner
        ? {
            runnerRef: runner.ref,
            runnerHeadSha: runner.headSha,
            runnerBaseSha: runner.baseSha,
            runnerCommits: runner.commits,
            ...(runner.adoptedSha ? { runnerAdoptedSha: runner.adoptedSha } : {}),
          }
        : {}),
    },
  });
  // NOT-171: the same classifier as observed failures. Append-only; errorJson untouched.
  recordCausesForWorkerFailedEvent({
    issueId: issue.id,
    workflowInstanceId: instance.id,
    event,
    outcomeKind: "session_failed",
    outcomeReason: reason,
    recovery: republish ? "republish" : "rerun",
  });

  // The live intent is cosmetic; the reclaim is not. Only stages with a legal self-loop are
  // touched, so a status that cannot re-enter itself can never throw here and roll back the
  // requeue that shares this transaction.
  if (!republish || !canTransitionIssue(issue.status, issue.status)) return;
  transitionIssue(issue.id, issue.status, {
    currentOwner: role,
    currentIntent: runner?.adoptedSha
      ? `Adopting completed Runner work from ${runner.ref} (no agent)`
      : alreadyPushed
        ? `Re-verifying the PR for ${republish.branch} (no agent) — recovered attempt`
        : `Republishing ${commits} recovered commit${commits === 1 ? "" : "s"} (no agent)`,
  });
}

/**
 * Should this reclaim republish the branch instead of re-running the agent (NOT-129)?
 *
 * Called OUTSIDE the reclaim transaction: git is async and the reclaim is a synchronous
 * SQLite transaction. That is safe because the answer is advisory — the reclaim CAS is still
 * fenced on the lease token, so an attempt that heartbeats in the meantime keeps its lease
 * and this result is simply discarded. The branch can only have gained commits by then,
 * never lost them, so a stale read can under-report work, never invent it.
 */
async function republishTargetFor(item: WorkItem): Promise<PublishableBranch | null> {
  // Reviewer items publish nothing of their own, and an item whose infra budget is spent goes
  // to a human rather than to any next attempt.
  if (item.kind !== "developer") return null;
  const issue = getIssue(item.issueId);
  if (!issue || !infraAttemptsRemain(issue)) return null;
  const progress = await inspectBranchProgress({
    repo: issue.repo,
    branch: developerBranchName(issue),
    baseRefs: baseRefCandidates(issue),
  });
  return hasPublishableWork(progress) ? progress : null;
}

/** NOT-1546: the fenced ref a `succeeded` Runner job completed with. */
interface SucceededRunnerInfo {
  ref: string;
  headSha: string;
  baseSha: string;
}

/** NOT-1546: a succeeded job recovery is adopting (or hands to its successor to adopt). */
interface RunnerAdoptionInfo extends SucceededRunnerInfo {
  commits: number | null;
  branch: string;
  /** The branch tip after recovery-side adoption; null when the successor imports. */
  adoptedSha: string | null;
}

type RunnerAdoptionAttempt =
  | { kind: "adopted"; sha: string; commits: number | null }
  | { kind: "blocked"; reason: string }
  | { kind: "unavailable" };

/**
 * NOT-1546: import a succeeded job's runner ref onto the issue branch BEFORE
 * any successor can re-cut that branch from a newer base — the ordering that
 * made the fenced import reject `wrong_base` and discard ~2h of work. Runs
 * only against a checkout Dealer already has locally (a legacy path, or a
 * managed clone that exists); without one the successor-adoption path
 * (`runnerResume`, whose import now adopts-merges too) is the fallback and
 * this reports `unavailable` rather than cloning from recovery. A failed
 * adoption is `blocked`: the caller parks the issue `needs_human` naming the
 * ref instead of re-running the developer from a newer base.
 */
async function tryAdoptSucceededRunnerRef(args: {
  issue: Issue;
  jobId: string;
  sessionId: string | null;
  info: SucceededRunnerInfo;
}): Promise<RunnerAdoptionAttempt> {
  let resolution;
  try {
    resolution = classifyIssueRepo(args.issue.repo);
  } catch {
    return { kind: "unavailable" };
  }
  if (
    resolution.kind === "managed" &&
    !fs.existsSync(path.join(resolution.repoPath, ".git")) &&
    !fs.existsSync(path.join(resolution.repoPath, "HEAD"))
  ) {
    return { kind: "unavailable" };
  }
  // A stub/empty `.git` (test helpers mark managed clones that way) is not a
  // checkout adoption can import into — report unavailable so the successor
  // adoption path owns the job, exactly as before NOT-1546.
  try {
    await promisify(execFile)("git", ["-C", resolution.repoPath, "rev-parse", "--git-dir"], {
      encoding: "utf8",
      timeout: 10_000,
    });
  } catch {
    return { kind: "unavailable" };
  }
  const attemptId = args.jobId.startsWith("dealer:") ? args.jobId.slice("dealer:".length) : args.sessionId;
  if (!attemptId) return { kind: "unavailable" };
  const branch = developerBranchName(args.issue);
  let adopted;
  try {
    adopted = await adoptRunnerAttemptForCheckout({
      checkout: resolution,
      ref: args.info.ref,
      expectedIssueId: args.issue.id,
      expectedAttemptId: attemptId,
      expectedBaseSha: args.info.baseSha,
      expectedHeadSha: args.info.headSha,
      realBranch: branch,
    });
  } catch (err) {
    return {
      kind: "blocked",
      reason: `adopting ${args.info.ref} onto ${branch} failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!adopted.ok) return { kind: "blocked", reason: adopted.reason };
  const cleanup = await cleanupRunnerAttemptForCheckout({ checkout: resolution, ref: args.info.ref });
  if (!cleanup.ok) {
    console.warn(`[coordinator] runner temp-ref cleanup pending for ${args.issue.id}: ${cleanup.reason}`);
  }
  if (args.sessionId) {
    try {
      mergeSessionMetadata(args.sessionId, { runnerImportedSha: adopted.sha });
    } catch {
      // evidence only — the branch advance above is the durable record
    }
  }
  return { kind: "adopted", sha: adopted.sha, commits: adopted.commits };
}

/** NOT-1546 (repair): bound on successor handoffs for one succeeded job whose
 * ref could not be adopted locally. Each handoff is infra-exempt, so without a
 * separate bound a successor that keeps losing its lease before importing
 * would requeue forever where the infra limit previously stopped at 3. */
const MAX_RUNNER_ADOPTION_HANDOFFS = 3;

/** Prior infra-exempt handoffs for this ref, counted from the durable timeline
 * (`worker.failed` events naming it without a recovery-side adopted sha). */
function priorRunnerAdoptionHandoffs(issueId: string, ref: string): number {
  let count = 0;
  for (const event of listWorkflowEventsForIssue(issueId)) {
    if (event.type !== "worker.failed" || !event.payloadJson) continue;
    try {
      const payload = JSON.parse(event.payloadJson) as { runnerRef?: unknown; runnerAdoptedSha?: unknown };
      if (payload.runnerRef === ref && !payload.runnerAdoptedSha) count++;
    } catch {
      // evidence only — an unparseable older payload cannot count as a handoff
    }
  }
  return count;
}

/** Park `needs_human` naming a preserved runner ref that recovery could not
 * adopt or hand off safely. The fenced CAS means only the lease winner parks. */
function parkUnadoptableRunnerRef(args: {
  item: WorkItem;
  token: string;
  nowIso: string;
  info: SucceededRunnerInfo;
  jobId: string | null;
  parkReason: string;
  adoptionReason: string;
}): boolean {
  return getDb().transaction(() => {
    const dead = finishWorkItem(args.item.id, args.token, {
      status: "dead",
      error: { reason: args.parkReason },
      onlyIfExpiredBefore: args.nowIso,
    });
    if (!dead) return false;
    failOrphanSession(args.item.workerSessionId);
    const out = escalateForRecovery(args.item.issueId, {
      reason: args.parkReason,
      requestId: `runner-adoption:${args.item.id}`,
      evidence: {
        runnerRef: args.info.ref,
        runnerHeadSha: args.info.headSha,
        runnerBaseSha: args.info.baseSha,
        runnerJobId: args.jobId,
        workItemId: args.item.id,
        adoptionReason: args.adoptionReason,
      },
    });
    if (!out) throw new Error(`could not park ${args.item.issueId} for unadoptable runner ref ${args.info.ref}`);
    return true;
  })();
}

/**
 * Payload for the requeued attempt. Always carries `retryReason` so the next session opens
 * with the presumed-dead cause (NOT-128) the way every routed infra retry does — an in-place
 * requeue used to be the one retry that told the next agent nothing about why it was running.
 * When there is something to republish the item is additionally re-pointed at
 * developer-effect's no-agent publish path (NOT-129). Either way the frozen
 * execution-profile snapshot the original enqueue put on the payload is preserved — a
 * publishOnly item still opens a worker_session, so it still needs one.
 */
function reclaimPayloadJson(
  item: WorkItem,
  reason: string,
  republish: PublishableBranch | null,
  // NOT-1302: a succeeded Runner job is adopted by the next attempt (poll
  // from cursor, import the verified ref) instead of resubmitted.
  // `priorLogPath` carries the predecessor session's durably appended
  // transcript so the successor composes it without refetching from seq 0.
  runnerResume?: {
    jobId: string;
    cursor: number;
    priorLogPath?: string | null;
    sawQueued?: boolean;
    // NOT-1546: the succeeded job's fenced ref + exact head/base, so the
    // successor's import is fenced to the completed attempt, never re-cut.
    ref?: string;
    headSha?: string;
    baseSha?: string;
  } | null,
  imported = false
): string {
  let payload: Record<string, unknown> = {};
  try {
    if (item.payloadJson) payload = JSON.parse(item.payloadJson) as Record<string, unknown>;
  } catch {
    payload = {};
  }
  return JSON.stringify({
    ...payload,
    retryReason: reason,
    ...(republish || imported
      ? {
          publishOnly: true,
          branch: republish?.branch ?? payload.branch,
          // NOT-1250: the reclaimed attempt is the only session whose proof
          // this republish may bind. It died before any conclusion-time
          // record in the presumed-dead case, so the scoped rebind finds
          // no row and binds nothing — an earlier round's proof is never
          // re-labelled onto the recovered head. (Null when the dead item
          // never had a session: provenance known absent.)
          redFirstProofSessionId: item.workerSessionId ?? null,
        }
      : {}),
    ...(runnerResume ? { runnerResume } : {}),
  });
}

/**
 * NOT-733: resolve the crashed lease's runtime against live capacity. Runs
 * outside the reclaim transaction (probes are async subprocess/network reads
 * that must never hold a DB transaction open).
 */
async function capVerdictForRecovery(item: WorkItem): Promise<ResolvedAvailability | null> {
  const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
  if (!session?.runtime) return null;
  // NOT-1256: per capacity account (Ember Dev's Meta key vs Claude Dev's `claude_code`).
  return resolveCapacityAvailability(session.runtime, session.model);
}

/**
 * A crashed-worker lease belongs to a runtime known usage-capped (its own runner observed
 * the cap and wrote runtime_availability, but the coordinator crashed before applying the
 * usage_capped completion) — defer it like a live deferral instead of spending an
 * attempt/infra retry on it.
 */
function deferExpiredLeaseForCap(
  item: WorkItem,
  token: string,
  nowIso: string,
  avail: ResolvedAvailability | null,
  // NOT-1546 (repair): a succeeded job deferred before adoption must carry
  // its runnerResume fence into the deferred payload, so the successor
  // adopts the preserved ref instead of ever re-cutting from newer main.
  payloadJson?: string
): boolean {
  const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
  if (!session?.runtime) return false;
  if (!avail || !availabilityBlocksRouting(avail)) return false;

  const deferred = deferWorkItem(item.id, token, {
    availableAt: avail.until!,
    error: { kind: "usage_capped", until: avail.until!, reason: avail.reason! },
    revertAttemptCount: true,
    onlyIfExpiredBefore: nowIso,
    payloadJson,
  });
  if (!deferred) return false;
  failOrphanSession(item.workerSessionId);

  const issue = getIssue(deferred.issueId);
  const instance = getActiveWorkflowInstance(deferred.issueId);
  if (issue && instance && instance.id === deferred.workflowInstanceId) {
    const role = deferred.kind === "developer" ? "developer" : "reviewer";
    appendWorkflowEvent({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      workerSessionId: deferred.workerSessionId,
      type: "worker.deferred",
      actorType: role,
      stage: issue.status,
      round: deferred.round,
      payload: {
        ...workerSessionPayload({
          runtime: session.runtime,
          model: session.model,
          sessionId: deferred.workerSessionId ?? "",
          worktreePath: session.worktreePath,
        }),
        reason: avail.reason!,
        until: avail.until!,
        outcome: "usage_capped",
      },
    });
    const untilLabel = new Date(avail.until!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    // NOT-1448: a capped reviewer releases its admission slot while deferred.
    const slotReleased = role === "reviewer" ? " — slot released" : "";
    transitionIssue(issue.id, issue.status, {
      currentOwner: role,
      currentIntent: `${role === "developer" ? "Developer" : "Reviewer"} deferred — ${avail.reason} (until ${untilLabel})${slotReleased}`,
    });
  }
  return true;
}

/**
 * A lease that expired at or before the moment a clock jump was detected was healthy when
 * the host went down — the gap was suspension, not silence, so it is not evidence of a dead
 * worker (NOT-125). Leases that expired *after* the jump elapsed in real time and are
 * reclaimed normally.
 */
function protectedByClockJump(item: WorkItem, grace: ClockJump | null): boolean {
  if (!grace || !item.leaseExpiresAt) return false;
  return Date.parse(item.leaseExpiresAt) <= grace.detectedAt;
}

/**
 * NOT-1315 drained migration: fence every active legacy (local) attempt at
 * startup. After the drain, no local worker may legitimately be running, so
 * a leased item whose session is a pre-NOT-1315 legacy row — no Runner job
 * AND no durable Runner-placement marker — is rejected visibly (dead +
 * human escalation) instead of being adopted, held, or pid-polled. Runner
 * attempts are untouched: their lease is the evidence, checked by
 * recoverCoordinator. That includes a current pre-submit attempt: the
 * worker loop stamps the placement marker at session creation, before the
 * health checks / worktree / deck setup and the eventual job submit, so a
 * coordinator crash in that window leaves placement-but-no-job — recoverable
 * by lease-expiry reclaim, never a legacy rejection. The recorded legacy
 * pid (when present) is preserved in the escalation evidence for the
 * operator, never probed or signalled.
 */
export function rejectLegacyStartupWorkers(): void {
  for (const issue of listIssues(["developing", "reviewing", "repairing"])) {
    for (const item of listWorkItemsForIssue(issue.id)) {
      const leaseToken = item.leaseToken;
      if (item.status !== "leased" || !leaseToken || !item.workerSessionId) continue;
      const session = getWorkerSession(item.workerSessionId);
      if (session && session.status !== "running") continue;
      // A Runner attempt's lease is its liveness evidence — never a legacy
      // rejection, whatever any stale local pid evidence says. That holds
      // for a persisted job AND for a placement-marked pre-submit session
      // (crash between creation and submit): both are current attempts.
      // Only a marker-less, job-less row is a drained legacy attempt.
      if (session && (readRunnerState(session.id)?.jobId || hasRunnerRequiredPlacement(session))) continue;

      const reason =
        "legacy local worker attempt rejected at startup (NOT-1315): local execution was removed and the attempt has no Runner job, so it was not adopted. Verify the branch before resuming or closing.";
      getDb().transaction(() => {
        if (!finishWorkItem(item.id, leaseToken, { status: "dead", error: { reason } })) return;
        const action = escalateForRecovery(issue.id, {
          reason,
          requestId: `startup-worker:${item.id}`,
          evidence: {
            workItemId: item.id,
            workerSessionId: item.workerSessionId,
            legacyPid: session?.processPid ?? null,
            legacy: true,
          },
        });
        if (!action) throw new Error(`Could not reject legacy startup worker for ${issue.id}`);
      })();
    }
  }
}

/** @deprecated NOT-1315 alias — startup now rejects legacy attempts (above). */
export const parkUnverifiableStartupWorkers = rejectLegacyStartupWorkers;

/**
 * @param opts.now  current epoch ms (injectable for tests). Recovery reclaims every lease
 *                  whose `lease_expires_at` is before this — the recovery latency for an
 *                  orphaned item is bounded by `COORDINATOR_LEASE_MS`.
 * @param opts.clockJump  overrides the ambient clock-jump grace window (tests). Pass `null`
 *                  to force plain timestamp behaviour.
 */
export async function recoverCoordinator(opts?: {
  now?: number;
  clockJump?: ClockJump | null;
}): Promise<RecoverResult> {
  const now = opts?.now ?? Date.now();
  const nowIso = new Date(now).toISOString();
  // Backfill: a done/closed issue never keeps an open human action. Clear
  // non-exempt leftovers from before the terminal sweep existed (or any
  // that raced it) without changing those issues.
  try {
    dismissOpenHumanActionsOnTerminalIssues();
  } catch (err) {
    console.error("[coordinator] dismissOpenHumanActionsOnTerminalIssues", err);
  }
  const backoffMs = num("COORDINATOR_FAIL_BACKOFF_MS", 10_000);
  const leaseMs = num("COORDINATOR_LEASE_MS", 60_000);
  const grace = opts?.clockJump !== undefined ? opts.clockJump : activeClockJumpGrace(now);
  const candidates = listExpiredLeases(now);

  const reclaimed: string[] = [];
  const republished: string[] = [];
  const deadLettered: string[] = [];
  const deferredForCap: string[] = [];
  const heldAlive: string[] = [];
  const heldAcrossClockJump: string[] = [];

  for (const item of candidates) {
    if (!item.leaseToken) continue;
    const token = item.leaseToken;

    const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
    // NOT-1302/NOT-1315: a remote attempt's liveness is its Runner lease —
    // there is no local pid to poll. Queued (waiting for capacity) or
    // running at the Runner holds the Dealer lease (the Runner lease bounds
    // the hold). A lost/failed job (or an unreachable Runner) falls through
    // to the existing reclaim policy below, fenced by the same CAS; a
    // succeeded job is carried into the requeue payload so the next attempt
    // adopts it instead of resubmitting. A pre-submit attempt (placement
    // marker stamped at creation, no job yet — a crash before submit)
    // likewise falls through: lease-expiry reclaim re-runs it. Only a
    // marker-less, job-less legacy row was rejected earlier at startup by
    // rejectLegacyStartupWorkers.
    const runnerState = session ? readRunnerState(session.id) : null;
    let idleJobId: string | undefined;
    let runnerResume: {
      jobId: string;
      cursor: number;
      priorLogPath: string | null;
      sawQueued: boolean;
      ref?: string;
      headSha?: string;
      baseSha?: string;
    } | null = null;
    // NOT-1546: set only for a `succeeded` job that completed non-empty work.
    let succeededInfo: SucceededRunnerInfo | null = null;
    // After a fenced import the branch is authoritative, even when the
    // Runner job or its temporary ref is no longer available.
    const imported = item.kind === "developer" && !!runnerState?.importedSha;
    if (runnerState?.jobId && !imported) {
      const view = await queryRunnerJob(getRunnerJobClient(), runnerState.jobId, runnerState.cursor);
      // Recovery reads the same cursor repeatedly. Only new log bytes renew
      // liveness, and only while running. NOT-1544: the held branch below now
      // consumes those bytes (transcript + cursor + heartbeat + progress) and
      // reattaches the consumer, instead of renewing the lease over a frozen
      // cursor.
      const silence = protectedByClockJump(item, grace) ? new RunnerSilence() : recoverySilence.get(runnerState.jobId) ?? new RunnerSilence();
      const running = view?.status === "running";
      const idle = running && silence.expired(view.events, undefined, now);
      if (running && !idle) recoverySilence.set(runnerState.jobId, silence);
      else recoverySilence.delete(runnerState.jobId);
      if (idle) idleJobId = runnerState.jobId;
      if (view?.status === "queued" || (running && !idle)) {
        // NOT-1544: consume this view under the current lease (fenced renewal,
        // transcript append past the durable cursor, session heartbeat, progress
        // flush) and reattach the background consumer so output keeps flowing
        // between recovery passes. A lost lease consumes nothing and holds nothing.
        const outcome =
          session && view
            ? consumeHeldRunnerView({
                workItemId: item.id,
                leaseToken: token,
                leaseMs,
                session,
                jobId: runnerState.jobId,
                view,
                renewLease: true,
              })
            : "lost";
        if (outcome === "held") {
          heldAlive.push(item.id);
          ensureHeldWorkerReattach({
            workItemId: item.id,
            leaseToken: token,
            sessionId: session!.id,
            jobId: runnerState.jobId,
            leaseMs,
          });
          console.warn("[coordinator] lease expired but Runner job is leased — extending", {
            workItemId: item.id,
            workerSessionId: item.workerSessionId,
            runnerJobId: runnerState.jobId,
            runnerStatus: view.status,
          });
        }
        continue;
      }
      if (view?.status === "succeeded") {
        const result = view.result;
        if (
          result?.ref &&
          result.headSha &&
          result.baseSha &&
          result.headSha.toLowerCase() !== result.baseSha.toLowerCase()
        ) {
          succeededInfo = { ref: result.ref, headSha: result.headSha, baseSha: result.baseSha };
        }
        runnerResume = {
          jobId: runnerState.jobId,
          cursor: runnerState.cursor,
          priorLogPath: session?.logPath ?? null,
          // NOT-1308 repair: carry the predecessor's durable queue evidence
          // to the successor. The successor session has no queued stamp of
          // its own, so without this its first (terminal) poll would skip
          // the replayable runner.started transition after runner.queued.
          sawQueued:
            session?.queuedAtRunner != null ||
            runnerState.state === "queued" ||
            view.queuedAtRunner != null ||
            (session ? hasRunnerQueuedEvent(session.id) : false),
          ...(succeededInfo
            ? { ref: succeededInfo.ref, headSha: succeededInfo.headSha, baseSha: succeededInfo.baseSha }
            : {}),
        };
      }
    }
    // NOT-125: a host suspension across this lease is not evidence the
    // attempt died — hold pre-jump leases for one grace window; a worker
    // genuinely gone is still reclaimed once it passes.
    if (protectedByClockJump(item, grace)) {
      heldAcrossClockJump.push(item.id);
      // NOT-169: durable sleep evidence, one idempotent host.suspended per affected
      // session/jump. Observational only — the hold decision above is unchanged, and a
      // failure here never fails, retries, or reassigns the item.
      try {
        const issue = getIssue(item.issueId);
        const instance = getActiveWorkflowInstance(item.issueId);
        if (issue && instance && instance.id === item.workflowInstanceId && item.workerSessionId && grace) {
          const role = item.kind === "developer" ? "developer" : "reviewer";
          emitHostSuspended({
            issueId: issue.id,
            workflowInstanceId: instance.id,
            workerSessionId: item.workerSessionId,
            role,
            stage: issue.status,
            round: item.round,
            detectedAt: grace.detectedAt,
            graceUntil: grace.graceUntil,
            wallGapMs: grace.wallGapMs,
            unelapsedMs: grace.unelapsedMs,
            unobservedMs: grace.unobservedMs,
          });
        }
      } catch {
        // evidence must never change recovery decisions
      }
      continue;
    }

    // NOT-733: live capacity verdict BEFORE any adoption (repair). Adoption
    // advances the branch, deletes the temp ref and stamps
    // `runnerImportedSha`; deferring after that left a later pass on the
    // ordinary republish reclaim, which charged an infra attempt for a job
    // that completed normally. A capped succeeded job now defers first, with
    // its runnerResume fence carried in the deferred payload.
    const capVerdict = await capVerdictForRecovery(item);
    if (succeededInfo && item.kind === "developer" && capVerdict && availabilityBlocksRouting(capVerdict)) {
      const adoptionIssue = getIssue(item.issueId);
      const deferReason = succeededRunnerReclaimReason({
        ...succeededInfo,
        commits: null,
        branch: adoptionIssue ? developerBranchName(adoptionIssue) : "",
      });
      const payloadJson = reclaimPayloadJson(item, deferReason, null, runnerResume, imported);
      let deferred = false;
      try {
        deferred = getDb().transaction(() => deferExpiredLeaseForCap(item, token, nowIso, capVerdict, payloadJson))();
      } catch (err) {
        console.error("[coordinator] recoverCoordinator succeeded-job cap defer", item.id, err);
      }
      if (deferred) deferredForCap.push(item.id);
      // Deferred, or the lease was lost concurrently: never adopt on a lease
      // this pass does not hold / a runtime that cannot take the successor yet.
      continue;
    }

    // NOT-1546: a job that completed normally is adopted, never re-run from
    // a newer base and never charged an infra attempt. Recovery imports its
    // runner ref onto the issue branch first (so no successor re-cut can
    // strand it `wrong_base`); when no local checkout is available the
    // successor adopts the job via `runnerResume` and imports there. If
    // adoption is attempted and cannot be made safe, park `needs_human`
    // naming the ref — the preserved work is never silently dropped.
    let runnerAdoption: RunnerAdoptionInfo | null = null;
    let parkAndContinue = false;
    if (succeededInfo && item.kind === "developer") {
      const adoptionIssue = getIssue(item.issueId);
      if (adoptionIssue) {
        const branchName = developerBranchName(adoptionIssue);
        const attempt = await tryAdoptSucceededRunnerRef({
          issue: adoptionIssue,
          jobId: runnerResume?.jobId ?? runnerState?.jobId ?? "",
          sessionId: item.workerSessionId,
          info: succeededInfo,
        });
        if (attempt.kind === "adopted") {
          runnerAdoption = { ...succeededInfo, commits: attempt.commits, branch: branchName, adoptedSha: attempt.sha };
        } else if (attempt.kind === "blocked") {
          const parkReason =
            `recovered — Runner job succeeded but its completed work on ${succeededInfo.ref} ` +
            `(head ${succeededInfo.headSha.slice(0, 7)}, base ${succeededInfo.baseSha.slice(0, 7)}) could not be ` +
            `adopted onto ${branchName}: ${attempt.reason}. The runner ref is preserved; inspect it, then resume or close.`;
          try {
            if (
              parkUnadoptableRunnerRef({
                item,
                token,
                nowIso,
                info: succeededInfo,
                jobId: runnerResume?.jobId ?? null,
                parkReason,
                adoptionReason: attempt.reason,
              })
            ) {
              deadLettered.push(item.id);
            }
          } catch (err) {
            console.error("[coordinator] recoverCoordinator runner adoption park", item.id, err);
          }
          parkAndContinue = true;
        } else {
          // Repair: handoffs to a successor are infra-exempt, so bound them
          // separately — after MAX_RUNNER_ADOPTION_HANDOFFS prior handoffs for
          // this ref, park naming the ref instead of requeueing forever.
          const handoffs = priorRunnerAdoptionHandoffs(item.issueId, succeededInfo.ref);
          if (handoffs >= MAX_RUNNER_ADOPTION_HANDOFFS) {
            const parkReason =
              `recovered — Runner job succeeded but its completed work on ${succeededInfo.ref} ` +
              `(head ${succeededInfo.headSha.slice(0, 7)}, base ${succeededInfo.baseSha.slice(0, 7)}) was handed to ` +
              `${handoffs} successor session(s) without being adopted onto ${branchName} (no local checkout to import into). ` +
              `The runner ref is preserved; inspect it, then resume or close.`;
            try {
              if (
                parkUnadoptableRunnerRef({
                  item,
                  token,
                  nowIso,
                  info: succeededInfo,
                  jobId: runnerResume?.jobId ?? null,
                  parkReason,
                  adoptionReason: `successor handoffs exhausted (${handoffs}/${MAX_RUNNER_ADOPTION_HANDOFFS})`,
                })
              ) {
                deadLettered.push(item.id);
              }
            } catch (err) {
              console.error("[coordinator] recoverCoordinator runner adoption handoff park", item.id, err);
            }
            parkAndContinue = true;
          } else {
            runnerAdoption = { ...succeededInfo, commits: null, branch: branchName, adoptedSha: null };
          }
        }
      }
    }
    if (parkAndContinue) continue;

    let republish = await republishTargetFor(item);
    if (runnerAdoption?.adoptedSha) {
      republish ??= {
        state: "unpushed",
        branch: runnerAdoption.branch,
        ahead: runnerAdoption.commits ?? 0,
        unpushed: runnerAdoption.commits ?? 0,
      };
    }
    const reason = runnerAdoption
      ? succeededRunnerReclaimReason(runnerAdoption)
      : reclaimReason(item, republish);
    // `capVerdict` was resolved above (NOT-733), before any adoption.

    try {
      const kind = getDb().transaction((): "reclaimed" | "republished" | "dead" | "lost" | "deferred" => {
        if (deferExpiredLeaseForCap(item, token, nowIso, capVerdict)) return "deferred";

        // NOT-128: which budget bounds this loop. A presumed-dead reclaim is an infra
        // failure — the same bucket routing.ts puts an observed `session_failed` in — so it
        // is bounded by `max_infra_attempts` and charged to `issues.infra_attempts`, and the
        // claim-time `attempt_count` bump is refunded (the NOT-111 precedent). Read inside
        // the transaction: the snapshot `item` is from before the CAS, and a concurrent route
        // may have spent the budget since.
        //
        // No issue row at all can only mean it was deleted out from under the queue: there is
        // no budget to consult and no issue to escalate onto, so requeue (the harmless half)
        // and spend nothing.
        const budgetIssue = getIssue(item.issueId);
        // NOT-1546: a succeeded job's adoption is not an infra failure — it is
        // neither bounded by nor charged to the infra budget.
        if (!budgetIssue || infraAttemptsRemain(budgetIssue) || runnerAdoption) {
          const ok = requeueWorkItem(
            item.id,
            token,
            { reason },
            {
              backoffMs,
              onlyIfExpiredBefore: nowIso,
              revertAttemptCount: true,
              payloadJson: reclaimPayloadJson(
                item,
                reason,
                republish,
                // Adopted here: the branch is durable and the temp ref is
                // cleaned up, so the successor publishes publishOnly instead
                // of adopting the job again.
                runnerAdoption?.adoptedSha ? null : runnerResume,
                imported
              ),
            }
          );
          if (!ok) return "lost"; // completed or heartbeated concurrently
          emitPresumedDeadFailed(item, republish, reason, runnerAdoption);
          // After the requeue, never before: an infra attempt is only spent once the reclaim
          // has actually happened, and the CAS above is what decides that.
          // NOT-1546: a normally completed job spends none.
          if (budgetIssue && !runnerAdoption) incrementIssueInfraAttempts(budgetIssue.id);
          return republish ? "republished" : "reclaimed";
        }

        const dead = finishWorkItem(item.id, token, {
          status: "dead",
          error: { reason: `${PRESUMED_DEAD_REASON} (infra-attempt limit reached)` },
          onlyIfExpiredBefore: nowIso,
        });
        if (!dead) return "lost";
        failOrphanSession(item.workerSessionId);

        const issue = getIssue(dead.issueId);
        const instance = getActiveWorkflowInstance(dead.issueId);
        if (issue && instance && instance.id === dead.workflowInstanceId) {
          // errorJson already has PRESUMED_DEAD_REASON; attach the same on the outcome so
          // worker.failed payload reason is set even if the session row was missing.
          routeAppliedOutcome(issue, instance, dead, {
            kind: "session_failed",
            reason: PRESUMED_DEAD_REASON,
          });
        }
        return "dead";
      })();
      // Cancel only after winning the expired-lease CAS. A concurrent
      // heartbeat or completion still owns its job.
      if (idleJobId && kind !== "lost") await getRunnerJobClient().cancel(idleJobId).catch(() => undefined);
      if (kind === "reclaimed") reclaimed.push(item.id);
      else if (kind === "republished") republished.push(item.id);
      else if (kind === "dead") deadLettered.push(item.id);
      else if (kind === "deferred") deferredForCap.push(item.id);
    } catch (err) {
      // One item's routing failure must not abort recovery of the rest — it stays leased
      // and the next recovery pass retries it.
      console.error("[coordinator] recoverCoordinator", item.id, err);
    }
  }

  if (heldAcrossClockJump.length) {
    // The operator-facing half of NOT-125's AC: "laptop slept" must read differently from
    // "worker hung", and it is exactly these items that would have been wrongly failed.
    console.warn(
      `[coordinator] clock jump absorbed — holding ${heldAcrossClockJump.length} lease(s) that predate it`,
      {
        unelapsedMs: grace?.unelapsedMs,
        wallGapMs: grace?.wallGapMs,
        graceUntil: grace ? new Date(grace.graceUntil).toISOString() : undefined,
        workItemIds: heldAcrossClockJump,
      }
    );
  }

  if (republished.length) {
    console.warn(
      `[coordinator] ${republished.length} reclaim(s) routed to republish — branch already had commits, no new agent session`,
      { workItemIds: republished }
    );
  }

  const stranded = await recoverStrandedAutoMerges();
  // NOT-961: resume an operator round whose follow-up filing was interrupted.
  await recoverStrandedOperatorRounds();
  // NOT-333: re-enqueue a reviewer for issues stranded in `reviewing` with no active
  // work (runs every tick alongside the lease reclaim above — the fresh pending row
  // makes the next pass a no-op, so this recovers exactly once per stranding).
  const strandedReviewingRecovered = recoverStrandedReviewing();
  return {
    reclaimed,
    republished,
    deadLettered,
    deferredForCap,
    heldAlive,
    heldAcrossClockJump,
    autoMergesFinalized: stranded.finalized,
    strandedReviewingRecovered,
  };
}

// ------------------------------------------------------------------------------------
// NOT-779: startup reconciliation of every in-flight issue.
//
// recoverCoordinator() above reasons from *expired leases*; a restart also has to answer
// the question for every non-terminal issue, including ones with no lease at all: is it
// represented by a valid existing worker, a durable next step, an intentional wait, or a
// visible human action? This pass answers it once at startup, before the coordinator loop
// can claim anything, using only state the coordinator already persists (issue status,
// branch, PR number, work items and their bound worker sessions) plus a bounded read of
// the issue's PR on GitHub.
//
// It never merges, never pushes, never creates a PR and never starts Actions. Its only
// writes are: persist a PR it found for the issue's own branch (fill-only), re-enqueue one
// work item for a stranded issue (keyed, so a repeat is a no-op), complete an issue whose
// confirmed-MERGED PR landed while Dealer was down (through abortIssue's existing
// external-merge path), escalate to needs_human with a concrete reason, or admit a
// `ready`, readiness-passing issue that has no queue row through the existing queue
// mechanism (NOT-1195 — a row write only; the admitter still owns slot/blocker gates).
// A leased item is never touched here — lease recovery owns it, fenced by the lease token.
// ------------------------------------------------------------------------------------

export type ReconcileVerdict =
  /** A leased item with a Runner job (queued/running) — held; lease recovery extends it on Runner evidence. */
  | "held_worker"
  /** A leased legacy item with no Runner job — the lease (<= COORDINATOR_LEASE_MS) reclaims it, or startup already rejected it. */
  | "awaiting_lease_reclaim"
  /** A leased item with no worker session bound — cannot be classified. */
  | "unknown_worker"
  /** A pending work item (incl. a CI wait / cap deferral) is the durable next step. */
  | "pending_next_step"
  /** Stranded (no pending/leased work) — one work item re-enqueued for the same issue. */
  | "requeued"
  /** Parked on an open human action. */
  | "human_wait"
  /** final_review parked for the auto-merge finalizer (recoverStrandedAutoMerges owns it). */
  | "auto_merge_wait"
  /** Admission queue wait: a `ready` issue with no workflow and a live queue row
   * (including one this pass just admitted — see the `detail`). */
  | "queued"
  /** A `ready` issue with no workflow and no queue row that this pass did not admit
   * (readiness failing, or admission refused) — filed, never admitted. */
  | "not_queued"
  /** Escalated to needs_human by this pass, with a concrete reason. */
  | "escalated"
  /** The issue's PR merged while Dealer was down — completed as done. */
  | "completed_merged"
  /** GitHub could not be read; nothing was guessed and the existing next step stands. */
  | "remote_unknown";

export interface ReconcileEntry {
  issueId: string;
  status: string;
  verdict: ReconcileVerdict;
  detail?: string;
  workItemId?: string;
  prNumber?: number | null;
  humanActionId?: string;
}

export interface RecoveryRemotePr {
  number: number;
  /** Raw `gh` state: OPEN | MERGED | CLOSED. */
  state: string;
  headRefName: string | null;
  headRefOid: string | null;
  baseRefName?: string;
  isCrossRepository?: boolean;
}

/** GitHub reads the reconciliation needs. Throwing means "unknown" — never a guess. */
export interface RecoveryRemote {
  viewPr(issue: Issue, number: number): Promise<RecoveryRemotePr>;
  listBranchPrs(issue: Issue, branch: string): Promise<RecoveryRemotePr[]>;
}

const runGh = promisify(execFile);

function ghCwd(issue: Issue): string {
  const resolved = resolveAutoMergeCwd(issue.repo);
  if (!resolved.ok) throw new Error(resolved.reason);
  return resolved.cwd;
}

const PR_FIELDS = "number,state,headRefName,headRefOid,baseRefName,isCrossRepository";

const realRecoveryRemote: RecoveryRemote = {
  async viewPr(issue, number) {
    const { stdout } = await runGh("gh", ["pr", "view", String(number), "--json", PR_FIELDS], {
      cwd: ghCwd(issue),
      encoding: "utf8",
      timeout: GH_MERGE_TIMEOUT_MS,
    });
    return JSON.parse(stdout) as RecoveryRemotePr;
  },
  async listBranchPrs(issue, branch) {
    const { stdout } = await runGh(
      "gh",
      ["pr", "list", "--head", branch, "--state", "all", "--json", PR_FIELDS],
      { cwd: ghCwd(issue), encoding: "utf8", timeout: GH_MERGE_TIMEOUT_MS }
    );
    return JSON.parse(stdout) as RecoveryRemotePr[];
  },
};

let recoveryRemote: RecoveryRemote = realRecoveryRemote;

/** Test hook — inject a fake GitHub so tests never shell out to `gh`. */
export function setRecoveryRemoteForTests(fake: RecoveryRemote | null): void {
  recoveryRemote = fake ?? realRecoveryRemote;
}

const RECOVERY_ACTOR = "system:startup-recovery";

type RemoteRead = { kind: "pr"; pr: RecoveryRemotePr } | { kind: "none" } | { kind: "unknown"; reason: string };

/**
 * What GitHub says about the issue's PR. With a persisted PR number it reads that PR;
 * without one (a branch pushed before the PR was persisted) it lists PRs for the issue's
 * own branch — more than one is ambiguous, surfaced by the caller.
 */
async function readRemote(issue: Issue): Promise<RemoteRead | { kind: "ambiguous"; prs: RecoveryRemotePr[] }> {
  try {
    if (issue.prNumber != null) {
      return { kind: "pr", pr: await recoveryRemote.viewPr(issue, issue.prNumber) };
    }
    const prs = await recoveryRemote.listBranchPrs(issue, developerBranchName(issue));
    if (prs.length === 0) return { kind: "none" };
    if (prs.length > 1) return { kind: "ambiguous", prs };
    return { kind: "pr", pr: prs[0] };
  } catch (err) {
    return { kind: "unknown", reason: err instanceof Error ? err.message : String(err) };
  }
}

function emitReconciled(issue: Issue, instanceId: string | null, startupId: string, entry: ReconcileEntry): void {
  try {
    appendWorkflowEvent({
      issueId: issue.id,
      workflowInstanceId: instanceId,
      type: "recovery.reconciled",
      actorType: "system",
      actorRef: RECOVERY_ACTOR,
      stage: issue.status,
      round: issue.currentRound,
      payload: {
        verdict: entry.verdict,
        ...(entry.detail ? { detail: entry.detail } : {}),
        ...(entry.workItemId ? { workItemId: entry.workItemId } : {}),
        ...(entry.prNumber != null ? { prNumber: entry.prNumber } : {}),
        ...(entry.humanActionId ? { humanActionId: entry.humanActionId } : {}),
      },
      idempotencyKey: `recovery-reconciled:${startupId}:${issue.id}:${entry.verdict}`,
    });
  } catch (err) {
    // Evidence must never change a recovery decision.
    console.error("[coordinator] recovery.reconciled event", issue.id, err);
  }
}

/** Re-enqueue one developer round for a developing/repairing issue with no live work. */
function requeueStrandedDeveloper(issue: Issue, instanceId: string, items: WorkItem[], openPr: RecoveryRemotePr | null): WorkItem {
  const baseKey = `${instanceId}:developer:${issue.currentRound}:startup-recovery`;
  const taken = new Set(items.map((w) => w.idempotencyKey));
  let key = baseKey;
  for (let n = 2; taken.has(key); n++) key = `${baseKey}:${n}`;
  const branch = developerBranchName(issue);
  const retryReason = openPr
    ? `Recovered after a Dealer restart: PR #${openPr.number} on ${branch} is open with no active work — re-verifying it (no agent).`
    : "Recovered after a Dealer restart: no active work was recorded for this round — resuming on the existing branch.";
  return enqueueWorkItem({
    issueId: issue.id,
    workflowInstanceId: instanceId,
    kind: "developer",
    round: issue.currentRound,
    payload: {
      profileSnapshot: queuedProfileSnapshot(issue, "developer"),
      retryReason,
      // An open PR means the work is published: re-verify it on the no-agent path (push
      // if behind, re-find the SAME PR by branch, re-poll CI) rather than spawn an agent.
      ...(openPr ? { publishOnly: true, branch } : {}),
    },
    idempotencyKey: key,
  });
}

/**
 * NOT-779: reconcile every non-terminal issue after a restart. Safe to repeat: every
 * write is keyed (work item idempotency key, human-action request id, event idempotency
 * key) or fill-only, so a second pass yields the same issue state with no new branch, PR,
 * work item or action.
 *
 * @param opts.startupId  scopes the timeline events to one startup (defaults to this
 *                        coordinator process), so a repeat pass adds no duplicate events.
 */
export async function reconcileInFlightIssues(opts?: { startupId?: string }): Promise<ReconcileEntry[]> {
  const startupId = opts?.startupId ?? COORDINATOR_PROCESS_OWNER;
  const results: ReconcileEntry[] = [];
  const nonTerminal = listIssues().filter((i) => !isTerminalIssueStatus(i.status));
  for (const snapshot of nonTerminal) {
    try {
      const entry = await reconcileOne(snapshot);
      if (!entry) continue;
      results.push(entry);
      const fresh = getIssue(snapshot.id) ?? snapshot;
      const instance = getActiveWorkflowInstance(snapshot.id);
      emitReconciled(fresh, instance?.id ?? null, startupId, entry);
    } catch (err) {
      // One issue's failure never blocks the rest; the next restart (or the tick's lease
      // and stranded-review recovery) gets another look.
      console.error("[coordinator] reconcileInFlightIssues", snapshot.id, err);
    }
  }
  return results;
}

async function reconcileOne(snapshot: Issue): Promise<ReconcileEntry | null> {
  const instance = getActiveWorkflowInstance(snapshot.id);
  const base = { issueId: snapshot.id, status: snapshot.status };
  if (!instance) {
    // `ready` only means filed: `enqueue:false` creates a draft the admitter never
    // sees. NOT-1195: a ready issue whose readiness passes is admitted here through
    // the existing queue mechanism — idempotent (the partial unique index keeps a
    // repeat pass at one row) and a row write only, so the admitter still applies
    // slot limits and blocked-by dependencies before starting anything. `queued`
    // is still reported only with a live queue row (NOT-1093): what this pass does
    // not admit — readiness failing, or admission refused — stays `not_queued`
    // and gets no row.
    if (snapshot.status !== "ready") return null;
    if (getQueuedEntryForIssue(snapshot.id)) return { ...base, verdict: "queued" };
    const fresh = getIssue(snapshot.id) ?? snapshot;
    if (!checkIssueReadiness(fresh).ok) {
      return {
        ...base,
        verdict: "not_queued",
        detail: "ready but not in the admission queue; POST /api/queue to admit",
      };
    }
    try {
      const { entry, created } = enqueueIssueWithOutcome(snapshot.id);
      if (!created) {
        // A concurrent enqueue won the race between the check above and the insert;
        // the live row makes `queued` truthful, with no second admission to log.
        return { ...base, verdict: "queued" };
      }
      console.warn("[coordinator] recovery admitted ready issue to the admission queue", {
        issueId: snapshot.id,
        queueEntryId: entry.id,
        position: entry.position,
      });
      return {
        ...base,
        verdict: "queued",
        detail: `admitted by startup recovery: ready but was not in the admission queue (queue entry ${entry.id})`,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error("[coordinator] recovery could not admit ready issue", { issueId: snapshot.id, reason });
      return {
        ...base,
        verdict: "not_queued",
        detail: `ready but not in the admission queue; recovery admission failed: ${reason}`,
      };
    }
  }

  // 1. A leased item belongs to lease recovery. Classify the worker; never touch GitHub
  //    or the item here — the worker may still publish, and the lease token fences it.
  const items = listWorkItemsForIssue(snapshot.id);
  const leased = items.find((w) => w.status === "leased");
  if (leased) {
    const session = leased.workerSessionId ? getWorkerSession(leased.workerSessionId) : null;
    // NOT-1315: no pid polling. A Runner job is the liveness evidence
    // (held_worker); a placement-marked pre-submit attempt without one
    // awaits lease reclaim (startup leaves it leased, see
    // rejectLegacyStartupWorkers — only marker-less legacy rows are
    // rejected there); no session at all is unclassifiable.
    const runnerJobId = session ? readRunnerState(session.id)?.jobId : null;
    const verdict: ReconcileVerdict = runnerJobId
      ? "held_worker"
      : session
        ? "awaiting_lease_reclaim"
        : "unknown_worker";
    if (verdict === "unknown_worker") {
      console.warn("[coordinator] restart: in-flight worker has no session — lease recovery will reclaim it unverified", {
        issueId: snapshot.id,
        workItemId: leased.id,
        workerSessionId: leased.workerSessionId,
      });
    }
    // NOT-1544: a held worker gets its event consumer back at startup, under its
    // current lease — not only once that lease happens to expire. Repeated passes
    // are no-ops while the one consumer per job is registered.
    if (verdict === "held_worker" && runnerJobId && session && leased.leaseToken) {
      ensureHeldWorkerReattach({
        workItemId: leased.id,
        leaseToken: leased.leaseToken,
        sessionId: session.id,
        jobId: runnerJobId,
        leaseMs: num("COORDINATOR_LEASE_MS", 60_000),
      });
    }
    return {
      ...base,
      verdict,
      workItemId: leased.id,
      prNumber: snapshot.prNumber,
      detail: session
        ? `worker session ${session.id} (runner job ${runnerJobId ?? "none"})`
        : `no worker session bound to work item ${leased.id}`,
    };
  }

  // The auto-merge finalizer owns its park (and its reviewed-head + CI gates).
  if (snapshot.status === "final_review" && (listStrandedAutoMerges().some((i) => i.id === snapshot.id) || isAutoMergeInFlight(snapshot.id))) {
    return { ...base, verdict: "auto_merge_wait", prNumber: snapshot.prNumber };
  }

  const pending = items.find((w) => w.status === "pending");
  const openAction = listHumanActionsForIssue(snapshot.id).find((a) => a.status === "open");
  const developerHistory = items.some((w) => w.kind === "developer");

  // 2. GitHub: only when there is a PR to read, or a developer attempt that may have
  //    pushed one before its number was persisted.
  let openPr: RecoveryRemotePr | null = null;
  let remoteUnknown: string | null = null;
  if (snapshot.prNumber != null || developerHistory) {
    const remote = await readRemote(snapshot);
    const expectedBranch = developerBranchName(snapshot);
    if (remote.kind === "unknown") {
      remoteUnknown = remote.reason;
    } else if (remote.kind === "ambiguous") {
      const numbers = remote.prs.map((p) => `#${p.number} (${p.state})`).join(", ");
      return escalated(snapshot, base, {
        code: "ambiguous-pr",
        reason: `Restart recovery found ${remote.prs.length} PRs for branch ${expectedBranch} (${numbers}) and cannot tell which one this issue owns. Pick the right PR, then resume or close.`,
        evidence: { branch: expectedBranch, prs: remote.prs },
      });
    } else if (remote.kind === "pr") {
      const pr = remote.pr;
      if (
        pr.headRefName !== expectedBranch ||
        (snapshot.prNumber != null && snapshot.prNumber !== pr.number) ||
        (pr.baseRefName != null && pr.baseRefName !== snapshot.baseBranch) ||
        pr.isCrossRepository
      ) {
        return escalated(snapshot, base, {
          code: `pr-branch-mismatch:${pr.number}`,
          reason: `Restart recovery: PR #${pr.number} does not match the saved issue and branch ${expectedBranch}; its identity is ambiguous.`,
          evidence: { prNumber: pr.number, headRefName: pr.headRefName, expectedBranch },
        });
      }
      if (snapshot.prNumber == null) {
        // The branch was pushed and the PR opened before the coordinator persisted it.
        // Adopt it (fill-only) so every later step reuses this PR instead of opening one.
        recordIssuePublication(snapshot.id, { branch: expectedBranch, prNumber: pr.number });
      }
      if (pr.state === "MERGED") {
        const done = abortIssue(snapshot.id, RECOVERY_ACTOR, undefined, {
          externalMergeState: "merged",
          externalMergePrNumber: pr.number,
          systemReason: "pr_merged_outside_dealer",
        });
        if (done.ok && done.issueStatus === "done") {
          triggerLinearPostMerge(snapshot.id);
          return { ...base, verdict: "completed_merged", prNumber: pr.number, detail: `PR #${pr.number} merged while Dealer was down` };
        }
        return escalated(snapshot, base, {
          code: `merged-not-completed:${pr.number}`,
          reason: `Restart recovery: PR #${pr.number} is merged but the issue could not be completed automatically.`,
          evidence: { prNumber: pr.number },
        });
      }
      if (pr.state === "CLOSED") {
        if (openAction) return { ...base, verdict: "human_wait", prNumber: pr.number, humanActionId: openAction.id };
        return escalated(snapshot, base, {
          code: `pr-closed:${pr.number}`,
          reason: `Restart recovery: PR #${pr.number} was closed without merging. Reopen it and resume, or close the issue.`,
          evidence: { prNumber: pr.number, branch: expectedBranch },
        });
      }
      if (pr.state === "OPEN") openPr = pr;
    }
  }

  const prNumber = getIssue(snapshot.id)?.prNumber ?? snapshot.prNumber;
  // A developer effect, including publish-only work, can push or create a PR.
  // Hold it when we cannot establish the identity of a possibly existing PR.
  if (remoteUnknown && (pending?.kind === "developer" || (!pending && !openAction))) {
    const publication = prNumber == null ? `the PR for branch ${developerBranchName(snapshot)}` : `PR #${prNumber}`;
    return escalated(snapshot, base, {
      code: "remote-unknown",
      reason: `Restart recovery could not read ${publication} on GitHub (${remoteUnknown}); verify the PR and then resume or close.`,
      evidence: { prNumber, branch: developerBranchName(snapshot), error: remoteUnknown },
    });
  }

  // A pending step is already durable. Its own review and CI gates still apply.
  if (pending) {
    return {
      ...base,
      verdict: remoteUnknown ? "remote_unknown" : "pending_next_step",
      workItemId: pending.id,
      prNumber,
      ...(remoteUnknown ? { detail: `GitHub unreadable (${remoteUnknown}); pending ${pending.kind} item stands` } : {}),
    };
  }
  if (openAction) return { ...base, verdict: "human_wait", humanActionId: openAction.id, prNumber };
  // NOT-961: an operator round parked while filing follow-ups is re-driven by
  // recoverStrandedOperatorRounds (persisted children are reused) — never re-run the developer.
  if (snapshot.status === "repairing" && snapshot.currentIntent === OPERATOR_FILING_INTENT) {
    return { ...base, verdict: "pending_next_step", prNumber, detail: "operator round filing follow-ups" };
  }

  switch (snapshot.status) {
    case "developing":
    case "repairing": {
      const next = requeueStrandedDeveloper(getIssue(snapshot.id) ?? snapshot, instance.id, items, openPr);
      return { ...base, verdict: "requeued", workItemId: next.id, prNumber };
    }
    case "reviewing": {
      // recoverStrandedReviewing (NOT-333) already ran in recoverCoordinator; reaching
      // here means it had no history to resume from.
      const requeued = recoverStrandedReviewing();
      if (requeued.length) {
        const mine = listWorkItemsForIssue(snapshot.id).find((w) => w.status === "pending");
        if (mine) return { ...base, verdict: "requeued", workItemId: mine.id, prNumber };
      }
      return escalated(snapshot, base, {
        code: "reviewing-no-history",
        reason: "Restart recovery: issue is reviewing but has no recorded review work to resume.",
        evidence: { prNumber },
      });
    }
    case "final_review":
    case "needs_human":
    default:
      return escalated(snapshot, base, {
        code: `no-open-action:${snapshot.status}`,
        reason: `Restart recovery: issue is ${snapshot.status} with no open human action and no queued work.`,
        evidence: { prNumber },
      });
  }
}

function escalated(
  issue: Issue,
  base: { issueId: string; status: string },
  input: { code: string; reason: string; evidence: Record<string, unknown> }
): ReconcileEntry {
  const instance = getActiveWorkflowInstance(issue.id);
  const out = escalateForRecovery(issue.id, {
    reason: input.reason,
    requestId: `startup-recovery:${instance?.id ?? "none"}:${input.code}`,
    evidence: { code: input.code, ...input.evidence },
  });
  return {
    ...base,
    verdict: "escalated",
    detail: input.reason,
    prNumber: getIssue(issue.id)?.prNumber ?? issue.prNumber,
    ...(out ? { humanActionId: out.humanActionId } : {}),
  };
}
