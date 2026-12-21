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
// Each candidate is reclaimed in its OWN transaction. The reclaim CAS is fenced on both
// the lease token AND `lease_expires_at < now`, so a worker that heartbeats or completes
// between recovery's read-only snapshot and its write keeps/wins its lease. A dead-lettered
// item is CAS'd to `dead` and routed together, so a crash can't strand it with no next
// effect; and one item that fails to route never rolls back the others.
import { execFile } from "node:child_process";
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
import { appendWorkflowEvent, getActiveWorkflowInstance, hasRunnerQueuedEvent } from "../repository/workflow-events.js";
import type { WorkerSession } from "@agent-dealer/shared";
import { completeSession, getWorkerSession } from "../repository/worker-sessions.js";
import { availabilityBlocksRouting, type ResolvedAvailability } from "../capacity/live-probe.js";
import { resolveCapacityAvailability } from "../capacity/capacity-account.js";
import {
  deferWorkItem,
  enqueueWorkItem,
  finishWorkItem,
  listExpiredLeases,
  listWorkItemsForIssue,
  refreshHeartbeat,
  requeueWorkItem,
  type WorkItem,
} from "../repository/work-items.js";
import { infraAttemptsRemain } from "./routing.js";
import { activeClockJumpGrace, type ClockJump } from "./clock-jump.js";
import { COORDINATOR_PROCESS_OWNER, inspectWorkerProcess, terminateWorkerProcess } from "./process-liveness.js";
import { getRunnerJobClient, queryRunnerJob, readRunnerState } from "./runner-spawn.js";
import { maxAliveHoldMsFor } from "./session-timeouts.js";
import { emitHostSuspended } from "./agent-boundaries.js";
import { abortIssue, checkIssueReadiness, escalateForRecovery, queuedProfileSnapshot, routeAppliedOutcome } from "./commands.js";
import {
  GH_MERGE_TIMEOUT_MS,
  isAutoMergeInFlight,
  listStrandedAutoMerges,
  recoverStrandedAutoMerges,
  resolveAutoMergeCwd,
} from "./auto-merge.js";
import { OPERATOR_FILING_INTENT, recoverStrandedOperatorRounds } from "./operator-round.js";
import { triggerLinearPostMerge } from "./linear-merge-verify.js";
import { workerSessionPayload } from "./session-progress.js";
import { PRESUMED_DEAD_REASON, presumedDeadReclaimReason } from "./failure-reason.js";
import { recordCausesForWorkerFailedEvent } from "./failure-cause.js";
import {
  baseRefCandidates,
  developerBranchName,
  hasPublishableWork,
  inspectBranchProgress,
  type PublishableBranch,
} from "./branch-progress.js";

const num = (name: string, dflt: number): number => Number(process.env[name] ?? dflt);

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
  /** Expired leases left alone because their spawned CLI is verifiably still running (NOT-124). */
  heldAlive: string[];
  /**
   * Reclaimed despite a live CLI, because the hold ran past `maxAliveHoldMsFor` (NOT-131).
   * The CLI is killed first — this is the bound that stops a hung worker holding a lease
   * forever now that an "alive" verdict survives a coordinator restart.
   */
  heldAliveExpired: string[];
  /**
   * Reclaims that could NOT confirm the predecessor's CLI was stopped (NOT-131): another
   * host, or a row written before the start-time evidence existed. An orphan may still be
   * running for these, so they are surfaced rather than silently assumed clean.
   */
  unverifiedOrphans: string[];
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
function emitPresumedDeadFailed(item: WorkItem, republish: PublishableBranch | null, reason: string): void {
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
    currentIntent: alreadyPushed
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
  runnerResume?: { jobId: string; cursor: number; priorLogPath?: string | null; sawQueued?: boolean } | null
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
    ...(republish
      ? {
          publishOnly: true,
          branch: republish.branch,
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
  avail: ResolvedAvailability | null
): boolean {
  const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
  if (!session?.runtime) return false;
  if (!avail || !availabilityBlocksRouting(avail)) return false;

  const deferred = deferWorkItem(item.id, token, {
    availableAt: avail.until!,
    error: { kind: "usage_capped", until: avail.until!, reason: avail.reason! },
    revertAttemptCount: true,
    onlyIfExpiredBefore: nowIso,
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
    transitionIssue(issue.id, issue.status, {
      currentOwner: role,
      currentIntent: `${role === "developer" ? "Developer" : "Reviewer"} deferred — ${avail.reason} (until ${untilLabel})`,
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
 * Has this session been held alive past the point any healthy run could still be going
 * (NOT-131)?
 *
 * The session's own wall clock is a `setTimeout` inside `spawnCli`, in the process that
 * spawned it. After a restart that timer is gone, so an "alive" verdict — which NOT-131
 * makes survive restarts — would otherwise re-extend a hung CLI's lease on every tick and
 * the item would never resolve. Measured from `started_at` (falling back to `created_at`,
 * so there is no branch that holds forever) against a ceiling that is generously larger
 * than the role's timeout, because `started_at` predates the spawn itself.
 */
function aliveHoldExpired(session: WorkerSession | null, now: number): boolean {
  if (!session) return false; // no session row: nothing was ever held on liveness evidence
  const since = Date.parse(session.startedAt ?? session.createdAt);
  if (!Number.isFinite(since)) return false;
  return now - since > maxAliveHoldMsFor(session.role);
}

/** Fence an unidentifiable predecessor before the startup lease sweep can requeue it. */
export function parkUnverifiableStartupWorkers(): void {
  for (const issue of listIssues(["developing", "reviewing", "repairing"])) {
    for (const item of listWorkItemsForIssue(issue.id)) {
      const leaseToken = item.leaseToken;
      if (item.status !== "leased" || !leaseToken || !item.workerSessionId) continue;
      const session = getWorkerSession(item.workerSessionId);
      if (session && session.status !== "running") continue;
      // NOT-1302: a remote attempt has no local pid evidence to verify — its
      // Runner lease is the liveness evidence, checked by recoverCoordinator.
      if (session && readRunnerState(session.id)?.jobId) continue;
      if (inspectWorkerProcess(
        session?.processPid ?? null,
        session?.processOwner ?? null,
        session?.processStartedAt ?? null
      ).verdict !== "unknown") continue;

      const reason = "Restart recovery cannot confirm the previous worker stopped. Verify that it has exited before resuming or closing.";
      getDb().transaction(() => {
        if (!finishWorkItem(item.id, leaseToken, { status: "dead", error: { reason } })) return;
        const action = escalateForRecovery(issue.id, {
          reason,
          requestId: `startup-worker:${item.id}`,
          evidence: { workItemId: item.id, workerSessionId: item.workerSessionId, pid: session?.processPid ?? null },
        });
        if (!action) throw new Error(`Could not park unverified startup worker for ${issue.id}`);
      })();
    }
  }
}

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
  const backoffMs = num("COORDINATOR_FAIL_BACKOFF_MS", 10_000);
  const leaseMs = num("COORDINATOR_LEASE_MS", 60_000);
  const grace = opts?.clockJump !== undefined ? opts.clockJump : activeClockJumpGrace(now);
  const candidates = listExpiredLeases(now);

  const reclaimed: string[] = [];
  const republished: string[] = [];
  const deadLettered: string[] = [];
  const deferredForCap: string[] = [];
  const heldAlive: string[] = [];
  const heldAliveExpired: string[] = [];
  const unverifiedOrphans: string[] = [];
  const heldAcrossClockJump: string[] = [];

  for (const item of candidates) {
    if (!item.leaseToken) continue;
    const token = item.leaseToken;

    // NOT-124: the lease says this worker stopped heartbeating; the pid says whether it
    // stopped running. Only the second one is evidence. A live CLI gets its lease extended
    // — the heartbeat timer that should have done so was frozen by the host, not by a
    // crash, and leaving the lease expired would just re-raise this candidate every tick.
    //
    // NOT-131: the verdict now survives a coordinator restart, because `process_started_at`
    // identifies the pid rather than merely naming it. That is what stops a restart from
    // reclaiming every live worker — and it is also why the hold below must be bounded.
    const session = item.workerSessionId ? getWorkerSession(item.workerSessionId) : null;
    // NOT-1302: a remote attempt's liveness is its Runner lease, not a local
    // pid. Queued (waiting for capacity) or running at the Runner holds the
    // Dealer lease exactly like a verified-alive local CLI — including when
    // local pid evidence is dead/absent — and is never bounded by the local
    // alive-hold ceiling (the Runner lease bounds it). A lost/failed job (or
    // an unreachable Runner) falls through to the existing reclaim policy
    // below, fenced by the same CAS; a succeeded job is carried into the
    // requeue payload so the next attempt adopts it instead of resubmitting.
    const runnerState = session ? readRunnerState(session.id) : null;
    let runnerResume: { jobId: string; cursor: number; priorLogPath: string | null; sawQueued: boolean } | null = null;
    if (runnerState?.jobId) {
      const view = await queryRunnerJob(getRunnerJobClient(), runnerState.jobId, runnerState.cursor);
      if (view?.status === "queued" || view?.status === "running") {
        if (refreshHeartbeat(item.id, token, { leaseMs })) {
          heldAlive.push(item.id);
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
        };
      }
    }
    let aliveButCapped = false;
    // One probe, reused for both the hold decision and the kill authorization below — two
    // separate probes could disagree, and a `ps` hiccup between them would kill a healthy
    // worker (see WorkerProcessCheck).
    const probe = inspectWorkerProcess(
      session?.processPid ?? null,
      session?.processOwner ?? null,
      session?.processStartedAt ?? null
    );

    if (probe.verdict === "alive") {
      // NOT-131: the CLI's own wall clock (`spawnCli`'s setTimeout) died with the process
      // that spawned it, so nothing but this bound will ever stop a hung-but-breathing
      // worker. Honouring "alive" forever would trade a destructive reclaim for a permanent
      // stall — strictly the worse failure, and the one this module's own comment warns of.
      const heldTooLong = aliveHoldExpired(session, now);
      if (!heldTooLong) {
        // Token-fenced like every other write here: a false return means this attempt already
        // lost its lease to a peer, in which case there is nothing here to reclaim either.
        if (refreshHeartbeat(item.id, token, { leaseMs })) {
          heldAlive.push(item.id);
          console.warn(
            `[coordinator] lease expired but worker pid ${session?.processPid} is alive — extending`,
            { workItemId: item.id, workerSessionId: item.workerSessionId }
          );
        }
        continue;
      }
      aliveButCapped = true;
    }

    // NOT-125: no usable pid (or a dead one) is not enough when the host itself was
    // suspended across this lease — the CLI may have finished cleanly while the coordinator
    // was frozen mid-publish. Hold pre-jump leases for one grace window; a worker that is
    // genuinely gone is still reclaimed once it passes.
    //
    // Checked before the ceiling above takes effect, and deliberately so: a host that slept
    // burned this session's wall-clock budget without the CLI running for any of it, so the
    // ceiling can fire on a perfectly healthy run. One grace window is enough for the
    // resumed heartbeat to renew the lease and drop the item from the candidate set.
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

    if (aliveButCapped) {
      heldAliveExpired.push(item.id);
      console.warn(
        `[coordinator] worker pid ${session?.processPid} still alive past its session ceiling — reclaiming`,
        {
          workItemId: item.id,
          workerSessionId: item.workerSessionId,
          startedAt: session?.startedAt,
          maxHoldMs: maxAliveHoldMsFor(session?.role ?? null),
        }
      );
    }

    // NOT-131 AC 2: never two live agents on one issue. Everything below reclaims the item,
    // and a later tick will spawn a successor into the same worktree — so the predecessor's
    // CLI must be gone *first*. NOT-126 kills it from the AbortController, but that lives in
    // the memory of the process that spawned it, which in the restart case is the process
    // that just died. This is the out-of-process equivalent, and it is deliberately outside
    // the transaction below: signalling is not rollback-able.
    //
    // A pid this probe did not positively identify is never signalled — a wrong verdict
    // costs one redundant attempt, a wrong kill takes out an unrelated program on the
    // developer's machine.
    if (session?.processPid && !runnerState?.jobId) {
      const stopped = await terminateWorkerProcess(session.processPid, probe.signalable).catch((err) => {
        console.error("[coordinator] terminateWorkerProcess", item.id, err);
        return "failed" as const;
      });
      if (stopped !== "stopped") {
        unverifiedOrphans.push(item.id);
        console.warn(
          `[coordinator] could not confirm worker pid ${session.processPid} is stopped (${stopped}) — ` +
            "a successor may run alongside it",
          { workItemId: item.id, workerSessionId: item.workerSessionId }
        );
      }
    }
    // NOT-129: the session is not the unit of progress, the branch is. A dead attempt that
    // already committed is republished (push + PR + checks, no agent) rather than redone
    // from zero by a fresh ~40-minute session. Resolved before the transaction below — see
    // republishTargetFor for why doing this outside the CAS is safe.
    //
    // Read *after* the kill above, deliberately: a predecessor CLI still running could land
    // another commit between the read and the requeue, and the republish would then push a
    // branch state nobody inspected. Once the pid is confirmed stopped, what git reports is
    // what the successor will publish.
    const republish = await republishTargetFor(item);
    const reason = reclaimReason(item, republish);
    // NOT-733: live capacity verdict before the CAS — a crashed lease on a
    // runtime with fresh capacity (or a switched account) reclaims instead of
    // re-deferring on the stale row.
    const capVerdict = await capVerdictForRecovery(item);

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
        if (!budgetIssue || infraAttemptsRemain(budgetIssue)) {
          const ok = requeueWorkItem(
            item.id,
            token,
            { reason },
            {
              backoffMs,
              onlyIfExpiredBefore: nowIso,
              revertAttemptCount: true,
              payloadJson: reclaimPayloadJson(item, reason, republish, runnerResume),
            }
          );
          if (!ok) return "lost"; // completed or heartbeated concurrently
          emitPresumedDeadFailed(item, republish, reason);
          // After the requeue, never before: an infra attempt is only spent once the reclaim
          // has actually happened, and the CAS above is what decides that.
          if (budgetIssue) incrementIssueInfraAttempts(budgetIssue.id);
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
    heldAliveExpired,
    unverifiedOrphans,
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
  /** A leased item whose CLI is verifiably still running — held; lease recovery extends it. */
  | "held_worker"
  /** A leased item whose CLI is gone — the lease (≤ COORDINATOR_LEASE_MS) reclaims it. */
  | "awaiting_lease_reclaim"
  /** A leased item whose worker cannot be identified (no session/pid, other host, no ps). */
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
    const probe = inspectWorkerProcess(
      session?.processPid ?? null,
      session?.processOwner ?? null,
      session?.processStartedAt ?? null
    );
    const verdict: ReconcileVerdict =
      probe.verdict === "alive" ? "held_worker" : probe.verdict === "dead" ? "awaiting_lease_reclaim" : "unknown_worker";
    if (verdict === "unknown_worker") {
      console.warn("[coordinator] restart: in-flight worker cannot be identified — lease recovery will reclaim it unverified", {
        issueId: snapshot.id,
        workItemId: leased.id,
        workerSessionId: leased.workerSessionId,
      });
    }
    return {
      ...base,
      verdict,
      workItemId: leased.id,
      prNumber: snapshot.prNumber,
      detail: session
        ? `worker session ${session.id} (pid ${session.processPid ?? "none"}, owner ${session.processOwner ?? "none"})`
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
