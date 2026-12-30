// packages/server/src/coordinator/worker-loop.ts
//
// The leased effect worker + its poll loop. A dispatcher claims a queued work item with a
// compare-and-set (so concurrent dispatchers never run one twice), records a running
// worker_session, keeps a token-fenced heartbeat while the effect handler runs, then
// applies the structured completion transactionally. Concurrent dispatch; non-overlapping
// polling.
//
// NOT-59 exports startCoordinatorLoop/stopCoordinatorLoop but does NOT wire them into the
// server — index.ts integration lands with NOT-60.
import { v4 as uuid } from "uuid";
import { getDb } from "../db/index.js";
import { getAgent } from "../repository/agents.js";
import { getIssue, isOperatorPaused } from "../repository/issues.js";
import {
  getWorkflowInstance,
  getActiveWorkflowInstance,
  appendWorkflowEvent,
} from "../repository/workflow-events.js";
import {
  createWorkerSession,
  startSession,
  heartbeatSession,
  completeSession,
  stampRunnerRequiredPlacement,
} from "../repository/worker-sessions.js";
import {
  attemptCapReached,
  bindWorkItemSession,
  claimWorkItem,
  finishWorkItem,
  getWorkItem,
  peekClaimableWorkItem,
  refreshHeartbeat,
  requeueWorkItem,
  type WorkItem,
  type WorkItemKind,
} from "../repository/work-items.js";
import { applyCompletion, routeAppliedOutcome, routeCapEscalation, tryRerouteCappedPreSpawn, tryRerouteReviewerNoVerdictPreSpawn } from "./commands.js";
import { getEffectHandler } from "./effect-registry.js";
import { parseProfileSnapshot } from "@agent-dealer/shared";
import { buildProfileSnapshot, serializeProfileSnapshot } from "./profile-snapshot.js";
import type { DeveloperOutcome, ReviewerOutcome } from "./routing.js";
import { recoverCoordinator } from "./recovery.js";
import { observeClockJump } from "./clock-jump.js";
import { admitNext, cappedReviewAwaitingAdmissionSlot, checkRoleAgentHealthy, noteCappedReviewAwaitingAdmissionSlot } from "./admission.js";
import { workerSessionPayload } from "./session-progress.js";
import { availabilityBlocksRouting } from "../capacity/live-probe.js";
import { resolveCapacityAvailability } from "../capacity/capacity-account.js";
import {
  deferLeasedWorkItemForUsageCap,
  deferLeasedWorkItemForAgentUnhealthy,
  type UsageCappedOutcome,
} from "./usage-cap-defer.js";
import { outcomeShouldRecordError, reasonForWorkerFailedEvent } from "./failure-reason.js";
import { checkAgentDeckHealth } from "../adapters/agent-deck.js";
import { reviewerNoVerdictIssueForAgent } from "../adapters/agent-health.js";

const num = (name: string, dflt: number): number => Number(process.env[name] ?? dflt);

export const coordinatorConfig = {
  get leaseMs(): number {
    // Default 60s — coordinator Node-worker liveness, not Cursor think time. See
    // docs/TROUBLESHOOTING.md#coordinator-lease--heartbeat-not-113 (NOT-113 decision).
    return num("COORDINATOR_LEASE_MS", 60_000);
  },
  get heartbeatMs(): number {
    return num("COORDINATOR_HEARTBEAT_MS", 15_000);
  },
  get failBackoffMs(): number {
    return num("COORDINATOR_FAIL_BACKOFF_MS", 10_000);
  },
  get pollIntervalMs(): number {
    return num("COORDINATOR_POLL_INTERVAL_MS", 3_000);
  },
};

const roleFor: Record<WorkItemKind, "developer" | "reviewer"> = {
  developer: "developer",
  reviewer: "reviewer",
};

// Keyed by lease token, not work-item id: recovery can requeue an expired item while its
// zombie handler is still unwinding, and a later tick may re-claim the same id. Keying by
// the per-attempt token keeps the two tracked separately, so shutdown
// awaits both via drainCoordinator.
const active = new Map<string, Promise<void>>();

/** Visible for tests — the number of effect attempts this process is running. */
export function activeAttemptCount(): number {
  return active.size;
}

function isFailureOutcome(outcome: DeveloperOutcome | ReviewerOutcome): boolean {
  return (
    outcome.kind === "session_failed" ||
    outcome.kind === "publish_failed" ||
    outcome.kind === "deck_failure" ||
    outcome.kind === "muse_cron_used"
  );
}

/** `timed_out` is the only outcome meaning the agent process itself hit its idle timeout —
 * every other kind (no_pr, dirty_worktree, checks_failed, ...) is a session that ran to
 * completion and handed off a (possibly unwanted) verified result. */
function isTimedOutOutcome(outcome: DeveloperOutcome | ReviewerOutcome): boolean {
  return outcome.kind === "timed_out";
}

/** completeSession is bookkeeping — its failure must never re-route or revive a work item. */
function safeCompleteSession(sessionId: string, status: "done" | "failed" | "timed_out" | "cancelled", error?: unknown): void {
  try {
    completeSession(sessionId, {
      status,
      errorJson: error !== undefined ? JSON.stringify(error) : undefined,
    });
  } catch (err) {
    console.error("[coordinator] completeSession", sessionId, err);
  }
  // NOT-305: best-effort actual-use receipt the moment the session goes terminal — a
  // later issue-completion trigger re-attempts anything still missing, so this never
  // throws and never changes the session outcome or the issue state.
  try {
    void import("./playbook-feedback.js").then(({ collectPlaybookUseReceipt }) =>
      collectPlaybookUseReceipt(sessionId).catch(() => {})
    );
  } catch (err) {
    console.error("[coordinator] playbook receipt", sessionId, err);
  }
}

/**
 * A failed effect (handler threw, or lost its lease mid-run). One transaction, fenced on
 * the lease token: either requeue with backoff, or — at the attempt cap — CAS to `dead`
 * AND route it as `session_failed` together, so a crash can't strand the workflow with a
 * dead item and no next effect.
 */
function handleEffectFailure(itemId: string, leaseToken: string, error: unknown): void {
  getDb().transaction(() => {
    const item = getWorkItem(itemId);
    if (!item || item.status !== "leased") return; // already reclaimed / finished by a peer

    if (!attemptCapReached(item)) {
      requeueWorkItem(itemId, leaseToken, error, { backoffMs: coordinatorConfig.failBackoffMs });
      return;
    }

    const dead = finishWorkItem(itemId, leaseToken, { status: "dead", error });
    if (!dead) return; // a peer won the CAS

    const issue = getIssue(dead.issueId);
    const instance = getActiveWorkflowInstance(dead.issueId);
    if (issue && instance && instance.id === dead.workflowInstanceId) {
      const reason =
        error && typeof error === "object" && "reason" in error && typeof (error as { reason: unknown }).reason === "string"
          ? (error as { reason: string }).reason
          : error && typeof error === "object" && "error" in error && typeof (error as { error: unknown }).error === "string"
            ? (error as { error: string }).error
            : String(error);
      routeAppliedOutcome(issue, instance, dead, { kind: "session_failed", reason });
    }
  })();
}

/** Test seam: replace the leased-attempt body (lifecycle tests). */
let processWorkItemHeldForTests:
  | ((claimed: WorkItem, leaseToken: string) => Promise<void>)
  | null = null;

export function setProcessWorkItemHeldForTests(
  fn: ((claimed: WorkItem, leaseToken: string) => Promise<void>) | null
): void {
  processWorkItemHeldForTests = fn;
}

async function processWorkItem(claimed: WorkItem): Promise<void> {
  const leaseToken = claimed.leaseToken;
  if (!leaseToken) return; // not actually leased — defensive

  // NOT-1315: no host-awake hold for attempts. The worker runs on the Runner;
  // keeping the coordinator host awake cannot protect it and only masked
  // sleep recovery. (Auto-merge's coordinator-local git/PR work still holds.)
  await (processWorkItemHeldForTests ?? processWorkItemHeld)(claimed, leaseToken);
}

/** Drive the real processWorkItem path from lifecycle tests (fake body). */
export async function processWorkItemForTests(claimed: WorkItem): Promise<void> {
  await processWorkItem(claimed);
}

async function processWorkItemHeld(claimed: WorkItem, leaseToken: string): Promise<void> {
  const issue = getIssue(claimed.issueId);
  const instance = getWorkflowInstance(claimed.workflowInstanceId);
  if (!issue || !instance) {
    handleEffectFailure(claimed.id, leaseToken, { reason: "issue or workflow instance vanished" });
    return;
  }

  // NOT-1780: defense in depth behind the tick's peek gate — a hold that
  // landed after the claim (a direct processWorkItem caller, a test seam)
  // returns the item to pending untouched instead of spawning behind it.
  if (isOperatorPaused(issue)) {
    requeueWorkItem(claimed.id, leaseToken, { kind: "operator_paused" }, { backoffMs: 0, revertAttemptCount: true });
    return;
  }

  let payload: { inputSha?: string | null; profileSnapshot?: string | null } = {};
  try {
    if (claimed.payloadJson) payload = JSON.parse(claimed.payloadJson);
  } catch {
    payload = {};
  }
  const inputSha = payload.inputSha ?? null;

  // The execution-profile snapshot was frozen into the work-item payload when the item
  // was *queued* (commands.ts), so a profile edit between enqueue and claim can never
  // change this session (design §"Immutable execution-profile snapshot" / NOT-60
  // acceptance criteria). Fall back to a live resolve only for a legacy item queued
  // before the snapshot was carried on the payload.
  const role = roleFor[claimed.kind];
  const agentId = claimed.kind === "developer" ? issue.developerAgentId : issue.reviewerAgentId;
  let snapshot = parseProfileSnapshot(payload.profileSnapshot);
  if (!snapshot) {
    const agent = agentId ? getAgent(agentId) : null;
    snapshot = agent ? buildProfileSnapshot(agent, role) : null;
  }

  const runtime = snapshot?.runtime ?? null;
  if (runtime) {
    // NOT-733: re-check live capacity before re-deferring on a stored cap —
    // a resumed run after an account switch must not return straight to capWait.
    // NOT-1256: per capacity account — Ember Dev (Meta) and Claude Dev (Anthropic) are distinct.
    const avail = await resolveCapacityAvailability(runtime, snapshot?.model ?? null);
    if (availabilityBlocksRouting(avail)) {
      const cap: UsageCappedOutcome = {
        kind: "usage_capped",
        until: avail.until!,
        reason: avail.reason!,
      };
      // NOT-1450/NOT-1454: a claimed item (reviewer or developer) whose
      // assigned account's cap is already known reroutes to the first
      // healthy eligible fallback for its role (NOT-1257 fallback path,
      // never onto the issue's opposite-role profile) in the same round
      // instead of sitting deferred for the whole cap. Only when no
      // candidate qualifies does it fall through to the deferral below
      // (NOT-1448 slot release for reviewers; a deferred developer keeps
      // its slot, exactly as today).
      // A probing/transaction error must not strand the leased item on a
      // reroute that never landed — fall through to today's deferral,
      // which is fenced on the same lease token.
      let rerouted = false;
      try {
        rerouted = await tryRerouteCappedPreSpawn(claimed.id, leaseToken, cap);
      } catch (err) {
        console.error("[coordinator] pre-spawn cap reroute", claimed.id, err);
      }
      if (rerouted) return;
      const deferResult = deferLeasedWorkItemForUsageCap(claimed, leaseToken, cap, issue, instance);
      if (deferResult.deferred) return;
      if (deferResult.escalated) {
        getDb().transaction(() => {
          const finished = finishWorkItem(claimed.id, leaseToken, { status: "done", result: cap });
          if (finished) routeCapEscalation(issue, instance, finished, cap);
        })();
      }
      return;
    }

    // NOT-1548: a claimed reviewer item whose assigned profile is on a
    // reviewer_no_verdict streak (healthier read: the profile health gate
    // below would defer it agent_unhealthy) reroutes to a healthy reviewer
    // through the NOT-1450 pre-spawn mechanism instead of spawning another
    // turn on a profile that keeps ending without a verdict. The streak
    // read is database-only; the role health check confirms the profile is
    // in fact unhealthy before anything is rerouted (test skips and
    // injected checkers keep their existing semantics). No qualifying
    // fallback falls through to the post-bind health deferral below.
    if (claimed.kind === "reviewer") {
      const streakAgentId = snapshot?.agentId ?? issue.reviewerAgentId;
      const streakAgent = streakAgentId ? getAgent(streakAgentId) : null;
      const noVerdictIssue = streakAgent ? reviewerNoVerdictIssueForAgent(streakAgent) : null;
      if (noVerdictIssue) {
        const health = await checkRoleAgentHealthy(issue, "reviewer", {
          deckOnline: await checkAgentDeckHealth(),
        });
        if (!health.ok) {
          let rerouted = false;
          try {
            rerouted = await tryRerouteReviewerNoVerdictPreSpawn(
              claimed.id,
              leaseToken,
              noVerdictIssue.message
            );
          } catch (err) {
            console.error("[coordinator] pre-spawn reviewer_no_verdict reroute", claimed.id, err);
          }
          if (rerouted) return;
        }
      }
    }
  }

  // Create + bind + start the session
  // leaves a running session that recovery (which keys off work_items) cannot locate. The
  // bind is fenced on the lease token: if this attempt lost its lease between claim and
  // here, the transaction rolls back (session creation undone) and the attempt is dropped.
  //
  // Session setup stays synchronous until the first await below so `runCoordinatorTick`
  // callers (and abort fences) still see a bound running session when started ≥ 1.
  let session;
  try {
    session = getDb().transaction(() => {
      const s = createWorkerSession({
        issueId: claimed.issueId,
        role,
        round: claimed.round,
        agentId,
        runtime: snapshot?.runtime ?? null,
        model: snapshot?.model ?? null,
        budgetJson: snapshot?.budgetJson ?? null,
        inputSha,
        metadataJson: JSON.stringify({ workItemId: claimed.id }),
        profileSnapshotJson: snapshot ? serializeProfileSnapshot(snapshot) : null,
      });
      if (!bindWorkItemSession(claimed.id, s.id, leaseToken)) {
        throw new Error("lease lost before session setup");
      }
      startSession(s.id);
      // NOT-1315 (repair): stamp the durable Runner-placement marker in this
      // same transaction, before any await below (health checks, worktree /
      // deck setup, the Runner submit in the effect). A crash in that window
      // must not read as a drained legacy attempt at startup — the marker is
      // what distinguishes a current pre-submit Runner-required attempt
      // (lease-expiry reclaim) from a pre-marker legacy row (startup reject).
      stampRunnerRequiredPlacement(s.id);
      // NOT-109: attribute start to the role (not system) so Issue Detail shows
      // "Developer started" / "Reviewer started" with a role badge, and carry runtime /
      // model / session id for ops debugging.
      appendWorkflowEvent({
        issueId: claimed.issueId,
        workflowInstanceId: instance.id,
        workerSessionId: s.id,
        type: "worker.started",
        actorType: role,
        stage: issue.status,
        round: claimed.round,
        payload: workerSessionPayload({
          runtime: snapshot?.runtime ?? null,
          model: snapshot?.model ?? null,
          sessionId: s.id,
        }),
      });
      return s;
    })();
  } catch (err) {
    console.error("[coordinator] session setup", claimed.id, err);
    return; // lost the lease — recovery will reprocess the item when the lease expires
  }

  // NOT-156: fail-closed for the role about to spawn only. Reviewer health must not have
  // blocked developer admit; once a reviewer item is leased, park here (after bind, before
  // the effect) instead of crashing into a deck/CLI failure loop. Checked after session
  // bind so an await does not leave a leased item with no session for abort to fence.
  {
    const deckOnline = await checkAgentDeckHealth();
    const health = await checkRoleAgentHealthy(issue, role, { deckOnline });
    if (!health.ok) {
      const live = getWorkItem(claimed.id) ?? claimed;
      deferLeasedWorkItemForAgentUnhealthy(
        live,
        leaseToken,
        { kind: "agent_unhealthy", reason: health.reason },
        issue,
        instance
      );
      safeCompleteSession(session.id, "cancelled", { reason: health.reason });
      return;
    }
  }

  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    if (refreshHeartbeat(claimed.id, leaseToken, { leaseMs: coordinatorConfig.leaseMs })) {
      heartbeatSession(session.id);
    } else {
      controller.abort();
    }
  }, coordinatorConfig.heartbeatMs);

  let outcome: DeveloperOutcome | ReviewerOutcome;
  try {
    outcome = await getEffectHandler(claimed.kind)({
      workItem: { ...claimed, workerSessionId: session.id },
      issue,
      instance,
      signal: controller.signal,
    });
  } catch (err) {
    clearInterval(heartbeat);
    try {
      handleEffectFailure(claimed.id, leaseToken, { error: String(err) });
    } catch (routeErr) {
      // routing threw — leave the item leased for recovery to retry
      console.error("[coordinator] handleEffectFailure", claimed.id, routeErr);
    }
    safeCompleteSession(session.id, "failed", { error: String(err) });
    return;
  }
  // NOT-1257 (repair): keep the heartbeat running through applyCompletion. The
  // usage-capped route probes fallback health (Deck + sequential per-profile
  // checks, seconds each) before its CAS; clearing the heartbeat at the effect
  // boundary let the lease expire mid-selection, so recovery reclaimed and
  // deferred the item behind an active status and the late completion lost
  // the CAS. Aborting the (already-finished) effect on a lost lease is harmless.
  //
  // The completion CAS is fenced on leaseToken and is the only path to a terminal state —
  // a duplicate or a reclaimed-then-late completion applies nothing.
  let result: Awaited<ReturnType<typeof applyCompletion>>;
  try {
    result = await applyCompletion(claimed.id, leaseToken, outcome);
  } finally {
    clearInterval(heartbeat);
  }
  if (!result.applied) {
    safeCompleteSession(session.id, "cancelled", { reason: result.reason });
    return;
  }
  // NOT-197: a base-fetch failure never spawned (and created no branch) —
  // unless it was NOT-355's pre-publish fetch, after a session that did run.
  if (outcome.kind === "base_fetch_failed" && !outcome.publishBranch) {
    safeCompleteSession(session.id, "cancelled", { reason: outcome.reason });
    return;
  }
  const sessionStatus =
    outcome.kind === "usage_capped"
      ? "done"
      : isTimedOutOutcome(outcome)
        ? "timed_out"
        : isFailureOutcome(outcome)
          ? "failed"
          : "done";
  // NOT-113: persist a prose reason on failure-ish completions (including dirty_worktree,
  // which stays status=done for preservation but still needs errorJson for the detail strip).
  const errorPayload = outcomeShouldRecordError(outcome)
    ? {
        reason: reasonForWorkerFailedEvent({
          outcome,
          logPath: session.logPath,
          runtime: session.runtime ?? undefined,
        }),
      }
    : undefined;
  // NOT-305: the session row goes terminal BEFORE the issue-level reflect trigger
  // below. triggerIssueReflect collects receipts for every terminal session, and
  // completeSession writes the terminal status synchronously — firing reflect first
  // would exclude this just-finished session from the signal's worker sessions and
  // playbook evidence.
  safeCompleteSession(session.id, sessionStatus, errorPayload);
  if (result.triggerReflect) {
    const { triggerIssueReflect } = await import("./reflect-trigger.js");
    void triggerIssueReflect(claimed.issueId).catch(() => {});
  }
}

/**
 * Claims and starts all eligible work items, then returns the
 * count started. Not awaited internally — each item runs to completion in the background
 * and is tracked in `active`.
 *
 * Each tick also runs `recoverCoordinator` so expired leases are reclaimed without waiting
 * for another process restart (NOT-116). Startup recovery alone is too early when the
 * coordinator restarts while leases are still valid — heartbeats are gone, then leases
 * expire later with nothing polling reclaim.
 */
export async function runCoordinatorTick(opts?: {
  leaseOwner?: string;
  /** Injectable clock for recovery (tests). Defaults to Date.now(). */
  now?: number;
}): Promise<number> {
  // NOT-116 / NOT-102: reclaim expired leases + finish auto-merges stranded before a crash.
  // recoverCoordinator also runs recoverStrandedAutoMerges.
  try {
    await recoverCoordinator({ now: opts?.now });
  } catch (err) {
    console.error("[coordinator] recoverCoordinator", err);
  }
  // NOT-103: level-triggered admission — free slot + eligible queued entry → startWorkflowCore.
  // Not hooked into terminal transitions; polling recovers correctly after restart.
  try {
    await admitNext();
  } catch (err) {
    console.error("[coordinator] admitNext", err);
  }
  const leaseOwner = opts?.leaseOwner ?? `loop-${process.pid}-${uuid().slice(0, 8)}`;
  let started = 0;
  // NOT-1448: an expired capped review resumes only through normal admission.
  // Peek before claiming so a gated review never spends its claim attempt bump;
  // gated items are excluded for this tick and later claimable work proceeds.
  const awaitingSlot = new Set<string>();
  // NOT-1780: an operator-paused issue's pending work (a queued reviewer, a
  // retry, a publish-only checks wait, already-queued anything) is never
  // claimed while the hold is on — it stays pending, untouched, for its
  // saved step after Resume.
  const operatorPaused = new Set<string>();
  while (true) {
    const candidate = peekClaimableWorkItem({ excludeIds: [...awaitingSlot, ...operatorPaused] });
    if (!candidate) break;
    if (isOperatorPaused(candidate.issueId)) {
      operatorPaused.add(candidate.id);
      continue;
    }
    if (cappedReviewAwaitingAdmissionSlot(candidate)) {
      awaitingSlot.add(candidate.id);
      // NOT-1448 (repair): replace the stale "slot released" intent so the
      // expired review reads as waiting for a slot, not released.
      noteCappedReviewAwaitingAdmissionSlot(candidate);
      continue;
    }
    // Claim exactly the peeked (and gated) item: re-selecting the oldest
    // claimable item here could claim a different, older capped reviewer
    // item whose available_at passed between peek and claim, bypassing the gate.
    const item = claimWorkItem(leaseOwner, {
      leaseMs: coordinatorConfig.leaseMs,
      excludeIds: [...awaitingSlot],
      id: candidate.id,
    });
    if (!item || !item.leaseToken) {
      // Lost the race for this id (a peer claimed it) or it became
      // unclaimable — exclude it for this tick and peek the next item.
      awaitingSlot.add(candidate.id);
      continue;
    }
    const key = item.leaseToken;
    const job = processWorkItem(item)
      .catch((err) => console.error("[coordinator] processWorkItem", item.id, err))
      .finally(() => active.delete(key));
    active.set(key, job);
    started++;
  }
  return started;
}

/** Awaits every in-flight work item — for tests and graceful shutdown. */
export async function drainCoordinator(): Promise<void> {
  await Promise.all([...active.values()]);
}

let loopTimer: ReturnType<typeof setInterval> | null = null;
let ticking = false;

export function startCoordinatorLoop(): void {
  if (loopTimer) return;
  const leaseOwner = `loop-${process.pid}-${uuid().slice(0, 8)}`;
  loopTimer = setInterval(() => {
    // NOT-125: sampled HERE, in the timer itself, rather than inside runCoordinatorTick.
    // Half of what this measures is "did the poll timer fire on schedule?", and only this
    // callback runs on a schedule — runCoordinatorTick is also driven ad hoc (tests, manual
    // recovery), where the gap between two calls means nothing and would read as a sleep.
    // Before the `ticking` guard, too, so a tick that overruns the interval still leaves the
    // clock baseline advancing at the true cadence.
    const jump = observeClockJump();
    if (jump) {
      console.warn(
        `[coordinator] host clock jumped ${Math.round(jump.wallGapMs / 1000)}s between poll ticks — likely host sleep`,
        {
          unelapsedMs: Math.round(jump.unelapsedMs),
          unobservedMs: Math.round(jump.unobservedMs),
          graceUntil: new Date(jump.graceUntil).toISOString(),
        }
      );
    }

    if (ticking) return; // non-overlapping polling
    ticking = true;
    runCoordinatorTick({ leaseOwner })
      .catch((err) => console.error("[coordinator] tick", err))
      .finally(() => {
        ticking = false;
      });
  }, coordinatorConfig.pollIntervalMs);
}

export function stopCoordinatorLoop(): void {
  if (loopTimer) clearInterval(loopTimer);
  loopTimer = null;
  ticking = false;
}
