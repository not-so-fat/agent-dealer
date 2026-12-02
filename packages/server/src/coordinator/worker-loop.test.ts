// packages/server/src/coordinator/worker-loop.test.ts
//
// End-to-end kernel behaviour with fake effect handlers — the ticket's acceptance
// scenarios: crash before effect, crash after effect / duplicate completion, lease expiry,
// restart recovery, and duplicate dispatch.
import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-loop-"));
process.env.MAX_COORDINATOR_CONCURRENCY = "4";
process.env.COORDINATOR_HEARTBEAT_MS = "20";
process.env.COORDINATOR_FAIL_BACKOFF_MS = "0";

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { getActiveWorkflowInstance, listWorkflowEventsForIssue } = await import(
  "../repository/workflow-events.js"
);
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { listWorkerSessionsForIssue, createWorkerSession, startSession, getWorkerSession } = await import(
  "../repository/worker-sessions.js"
);
const { listWorkItemsForIssue, claimWorkItem, getWorkItem, bindWorkItemSession } = await import(
  "../repository/work-items.js"
);
const { startWorkflow, applyCompletion, resolveHumanActionAndAdvanceAsync, capWaitForIssue } = await import("./commands.js");
const { registerEffectHandler, resetEffectHandlers } = await import("./effect-registry.js");
const { runCoordinatorTick, drainCoordinator, activeAttemptCount, startCoordinatorLoop, stopCoordinatorLoop } =
  await import("./worker-loop.js");
const { recoverCoordinator } = await import("./recovery.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const { setMergePrForTests, clearFinalizeInflightForTests } = await import("./auto-merge.js");
const { stubManagedCloneForTests } = await import("../adapters/managed-repo.js");
const { setAdmissionHealthCheckerForTests } = await import("./admission.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import(
  "../capacity/live-probe.js"
);
const { setAccountIdentityForTests } = await import("../capacity/account-identity.js");
const { recordRuntimeAvailability, clearAllRuntimeAvailability } = await import(
  "../repository/runtime-availability.js"
);

/** NOT-733: stored caps are re-checked live — default to unknown (honor the row). */
function stubUnknownLiveProbe(): void {
  resetLiveProbeStateForTests();
  setLiveProbeForTests(async () => ({
    status: "unknown",
    accountId: null,
    resetAt: null,
    providerMessage: "default test stub",
    observedAt: new Date().toISOString(),
  }));
}

before(() => migrate());
// claimWorkItem / recovery scan the whole table (one loop in production); start each
// case from an empty queue so a prior test's un-processed item is never claimed here.
beforeEach(() => {
  getDb().exec("DELETE FROM work_items");
  clearFinalizeInflightForTests();
  setMergePrForTests(async () => ({ ok: true }));
  stubManagedCloneForTests("acme/app");
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  stubUnknownLiveProbe();
});
afterEach(() => {
  resetEffectHandlers();
  setAdmissionHealthCheckerForTests(null);
  setLiveProbeForTests(null);
  resetLiveProbeStateForTests();
});

function newIssue(maxReviewRounds = 3): string {
  return createIssue({
    title: "Loop me",
    acceptanceCriteria: "It works",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds,
    maxInfraAttempts: 3,
    // NOT-489: omitted now means auto-merge; this suite exercises final human review.
    autoMerge: false,
    source: "manual"}).id;
}

const cleanHandoff = (headSha = "head1") => ({
  kind: "clean_handoff" as const,
  branch: "issue-1",
  headSha,
  baseSha: "base1",
  prNumber: 7,
  prUrl: "https://gh/pr/7"});
const approvedVerdict = {
  kind: "verdict" as const,
  result: ReviewerResult.parse({
    verdict: "approved",
    baseSha: "base1",
    headSha: "head1",
    acceptanceCriteriaAssessment: "ok",
    evidenceAssessment: "ok",
    findings: [],
    risks: []})};

/** Runs ticks until nothing is claimable and all in-flight work has drained. */
async function pump(max = 20): Promise<void> {
  for (let i = 0; i < max; i++) {
    const started = await runCoordinatorTick({ leaseOwner: "pump" });
    await drainCoordinator();
    if (started === 0) return;
  }
}

test("happy path: developer → reviewer(approved) → final_review, resolved complete → done", async () => {
  const issueId = newIssue();
  registerEffectHandler("developer", async () => cleanHandoff());
  registerEffectHandler("reviewer", async () => approvedVerdict);
  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "final_review");
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review")!;
  await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "complete");
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(getActiveWorkflowInstance(issueId), null);

  const roles = listWorkerSessionsForIssue(issueId).map((s) => s.role);
  assert.deepEqual(roles, ["developer", "reviewer"]);
  assert.ok(listWorkerSessionsForIssue(issueId).every((s) => s.status === "done"));
});

test("changes_requested drives an automatic repair round with no human involvement", async () => {
  const issueId = newIssue(3);
  let devCalls = 0;
  registerEffectHandler("developer", async () => {
    devCalls++;
    return cleanHandoff(`head${devCalls}`);
  });
  registerEffectHandler("reviewer", async () =>
    devCalls === 1
      ? {
          kind: "verdict" as const,
          result: ReviewerResult.parse({
            verdict: "changes_requested",
            baseSha: "b",
            headSha: "head1",
            acceptanceCriteriaAssessment: "partial",
            evidenceAssessment: "ok",
            findings: [{ fingerprint: "f1", severity: "blocking", title: "T", rationale: "R" }],
            risks: []})}
      : approvedVerdict
  );
  startWorkflow(issueId);
  await pump();

  assert.equal(devCalls, 2);
  assert.equal(getIssue(issueId)!.status, "final_review");
  assert.equal(getIssue(issueId)!.currentRound, 2);
  assert.equal(listHumanActionsForIssue(issueId).filter((a) => a.actionType !== "final_review").length, 0);
});

test("crash before effect: a leased item with no completion is recovered and advances once", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  const devItem = listWorkItemsForIssue(issueId)[0];

  // Simulate the crash: claim the item and never complete it, bypassing the loop.
  claimWorkItem("dead-worker", { leaseMs: 60_000 });
  assert.equal(getWorkItem(devItem.id)!.status, "leased");

  // Recovery requeues the orphaned lease once it has expired…
  await recoverCoordinator({ now: Date.now() + 120_000 });
  assert.equal(getWorkItem(devItem.id)!.status, "pending");

  // …now a working handler picks it up and the issue advances exactly once.
  registerEffectHandler("developer", async () => cleanHandoff());
  registerEffectHandler("reviewer", async () => approvedVerdict);
  await pump();
  assert.equal(getIssue(issueId)!.status, "final_review");
  assert.equal(
    listWorkItemsForIssue(issueId).filter((i) => i.kind === "developer").length,
    1,
    "the recovered item was reused, not duplicated"
  );
});

test("NOT-116: startup too early to reclaim → later poll tick reclaims without a second restart", async () => {
  // Mid-run restart: leases still valid at boot, so recoverCoordinator() at startup is a
  // no-op. Heartbeats are gone; once the lease expires the *next poll tick* must reclaim
  // — not wait for another process restart.
  const issueId = newIssue();
  startWorkflow(issueId);
  const devItem = listWorkItemsForIssue(issueId)[0]!;

  const claimed = claimWorkItem("loop-old-pid", { leaseMs: 60_000 })!;
  const session = createWorkerSession({
    issueId,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: null});
  startSession(session.id);
  assert.equal(bindWorkItemSession(devItem.id, session.id, claimed.leaseToken!), true);
  assert.equal(getWorkItem(devItem.id)!.status, "leased");
  assert.equal(listWorkerSessionsForIssue(issueId)[0]!.status, "running");

  // Restart recovery while the lease is still valid — no reclaim (the observed bug window).
  await runCoordinatorTick({ leaseOwner: "loop-restart", now: Date.now() });
  assert.equal(getWorkItem(devItem.id)!.status, "leased");
  assert.equal(listWorkerSessionsForIssue(issueId)[0]!.status, "running");

  // Later tick after lease expiry — reclaim via the poll path (manipulate clock; do not
  // hang a fake handler to simulate the dead worker).
  registerEffectHandler("developer", async () => cleanHandoff());
  registerEffectHandler("reviewer", async () => approvedVerdict);
  await runCoordinatorTick({ leaseOwner: "loop-later", now: Date.now() + 120_000 });
  await drainCoordinator();

  const orphan = listWorkerSessionsForIssue(issueId).find((s) => s.id === session.id)!;
  assert.equal(orphan.status, "failed");
  assert.match(orphan.errorJson ?? "", /presumed dead/);
  // Reclaim requeued then this same tick claimed + completed the developer work item.
  assert.equal(getWorkItem(devItem.id)!.status, "done");
  assert.ok(
    listWorkerSessionsForIssue(issueId).some((s) => s.id !== session.id && s.role === "developer"),
    "a fresh developer session ran after reclaim"
  );
});

test("crash after effect: a duplicate applyCompletion (same or stale token) is a no-op", async () => {
  const issueId = newIssue();
  const handoff = cleanHandoff();
  startWorkflow(issueId);

  const claimed = claimWorkItem("w1", { leaseMs: 60_000 })!;
  const first = await applyCompletion(claimed.id, claimed.leaseToken!, handoff);
  assert.equal(first.applied, true);
  // The worker "crashed" after committing but before recording success — it retries.
  const second = await applyCompletion(claimed.id, claimed.leaseToken!, handoff);
  assert.equal(second.applied, false);
  // Recovery also races an apply against the same (now stale) observed token.
  const stale = await applyCompletion(claimed.id, claimed.leaseToken!, { kind: "session_failed" });
  assert.equal(stale.applied, false);
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer").length, 1);
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === "pull_request.opened").length,
    1
  );
});

test("fail-after-done: a completeSession failure never revives a work item that already advanced", async () => {
  // Regression for the reviewer's "failure path can undo a successful apply".
  const issueId = newIssue();
  startWorkflow(issueId);
  const claimed = claimWorkItem("w1", { leaseMs: 60_000 })!;
  await applyCompletion(claimed.id, claimed.leaseToken!, cleanHandoff());
  assert.equal(getWorkItem(claimed.id)!.status, "done");

  // A late token-fenced failure attempt (what the old catch path would have done) is a no-op.
  const { requeueWorkItem, finishWorkItem } = await import("../repository/work-items.js");
  assert.equal(requeueWorkItem(claimed.id, claimed.leaseToken!, { e: 1 }, { backoffMs: 0 }), false);
  assert.equal(finishWorkItem(claimed.id, claimed.leaseToken!, { status: "dead" }), null);
  assert.equal(getWorkItem(claimed.id)!.status, "done");
});

test("lease expiry: a hung worker's late completion is dropped; the requeued item wins", async () => {
  const issueId = newIssue();
  registerEffectHandler("developer", async () => cleanHandoff());
  registerEffectHandler("reviewer", async () => approvedVerdict);
  startWorkflow(issueId);
  const devItemId = listWorkItemsForIssue(issueId)[0].id;

  // A hung worker: it holds the lease but its heartbeat stopped (process frozen).
  const hung = claimWorkItem("hung", { leaseMs: 20 })!;
  await new Promise((r) => setTimeout(r, 40));

  // The periodic reclaim requeues the now-expired lease.
  const res = await recoverCoordinator({ now: Date.now() });
  assert.deepEqual(res.reclaimed, [devItemId]);
  assert.equal(getWorkItem(devItemId)!.status, "pending");

  // The hung worker finally wakes and reports success — but its token is dead: no-op.
  const late = await applyCompletion(devItemId, hung.leaseToken!, cleanHandoff());
  assert.equal(late.applied, false);

  // A fresh worker reprocesses the requeued item and drives the workflow forward.
  await pump();
  assert.equal(getIssue(issueId)!.status, "final_review");
});

test("duplicate dispatch: two racing ticks run one worker session, one advance", async () => {
  const issueId = newIssue();
  registerEffectHandler("developer", async () => {
    await new Promise((r) => setTimeout(r, 15));
    return cleanHandoff();
  });
  registerEffectHandler("reviewer", async () => approvedVerdict);
  startWorkflow(issueId);

  await Promise.all([
    runCoordinatorTick({ leaseOwner: "A" }),
    runCoordinatorTick({ leaseOwner: "B" }),
  ]);
  await drainCoordinator();

  assert.equal(
    listWorkerSessionsForIssue(issueId).filter((s) => s.role === "developer").length,
    1
  );
  await pump();
  assert.equal(getIssue(issueId)!.status, "final_review");
});

test("a recovery-requeued re-attempt is tracked separately from its zombie predecessor", async () => {
  // Regression for "active.set(item.id) replaces the old promise" — key by lease token.
  const prevHb = process.env.COORDINATOR_HEARTBEAT_MS;
  const prevLease = process.env.COORDINATOR_LEASE_MS;
  process.env.COORDINATOR_HEARTBEAT_MS = "100000"; // effectively never during the test
  process.env.COORDINATOR_LEASE_MS = "10";
  try {
    const issueId = newIssue();
    let calls = 0;
    let releaseA: () => void = () => {};
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    registerEffectHandler("developer", async () => {
      calls++;
      if (calls === 1) await gateA;
      return cleanHandoff(`h${calls}`);
    });
    registerEffectHandler("reviewer", async () => approvedVerdict);
    startWorkflow(issueId);

    await runCoordinatorTick({ leaseOwner: "A" }); // attempt A starts, hangs on gateA
    assert.equal(activeAttemptCount(), 1);

    await new Promise((r) => setTimeout(r, 25)); // the 10ms lease expires; no heartbeat fires
    await recoverCoordinator({ now: Date.now() }); // requeues the item + fails A's session
    const predecessorSessionId = listWorkerSessionsForIssue(issueId)[0].id;
    assert.equal(listWorkerSessionsForIssue(issueId)[0].status, "failed");

    await runCoordinatorTick({ leaseOwner: "B" }); // attempt B claims the requeued item
    assert.equal(activeAttemptCount(), 2, "zombie A + re-attempt B tracked separately");

    releaseA();
    await drainCoordinator();
    assert.equal(activeAttemptCount(), 0);
    // A's late completion must NOT overwrite recovery's terminal evidence on its session.
    const predecessor = listWorkerSessionsForIssue(issueId).find((s) => s.id === predecessorSessionId)!;
    assert.equal(predecessor.status, "failed");
    assert.match(predecessor.errorJson ?? "", /presumed dead/);

    await pump(); // run the reviewer B enqueued
    assert.equal(getIssue(issueId)!.status, "final_review");
  } finally {
    restoreEnv("COORDINATOR_HEARTBEAT_MS", prevHb);
    restoreEnv("COORDINATOR_LEASE_MS", prevLease);
  }
});

function restoreEnv(key: string, prev: string | undefined): void {
  if (prev === undefined) delete process.env[key];
  else process.env[key] = prev;
}

test("startCoordinatorLoop actually polls and drives an issue forward without any manual tick (NOT-65 wiring)", async () => {
  const prevPoll = process.env.COORDINATOR_POLL_INTERVAL_MS;
  process.env.COORDINATOR_POLL_INTERVAL_MS = "10";
  try {
    const issueId = newIssue();
    registerEffectHandler("developer", async () => cleanHandoff());
    registerEffectHandler("reviewer", async () => approvedVerdict);
    startWorkflow(issueId);

    startCoordinatorLoop();
    try {
      // Poll the DB (not runCoordinatorTick) — this is the same interval-driven loop
      // index.ts wires into the real server, not a test harness calling the tick fn.
      const deadline = Date.now() + 5000;
      while (getIssue(issueId)!.status !== "final_review" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      stopCoordinatorLoop();
      await drainCoordinator();
    }

    assert.equal(getIssue(issueId)!.status, "final_review");
  } finally {
    restoreEnv("COORDINATOR_POLL_INTERVAL_MS", prevPoll);
  }
});

test("placeholder handlers escalate rather than fabricating a PR", async () => {
  const issueId = newIssue();
  // no handlers registered → defaults return session_failed, an infra-class outcome
  startWorkflow(issueId);
  await pump();
  // maxInfraAttempts 3 → session_failed retries until exhausted, then policy_escalation
  // (never attempts_exhausted — that stays pure to a reviewer's changes_requested).
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(
    listHumanActionsForIssue(issueId).find((a) => a.status === "open")!.actionType,
    "policy_escalation"
  );
});

// NOT-156: after developer handoff, an unhealthy reviewer parks (explicit reason) instead of
// spawning into a crash loop. Infra / attempt budgets stay untouched.
test("NOT-156: reviewer unhealthy at review start parks with reviewer wait reason", async () => {
  const prevBackoff = process.env.DECK_OUTAGE_BACKOFF_BASE_MS;
  process.env.DECK_OUTAGE_BACKOFF_BASE_MS = "60000";
  try {
    const issueId = newIssue();
    let reviewerSpawns = 0;
    registerEffectHandler("developer", async () => cleanHandoff());
    registerEffectHandler("reviewer", async () => {
      reviewerSpawns++;
      return approvedVerdict;
    });

    // Developer round is healthy; only the reviewer role fails health when lease time comes.
    setAdmissionHealthCheckerForTests(async (_agent, role) => {
      if (role === "reviewer") {
        return {
          ok: false,
          reason: `reviewer unhealthy: ${_agent.name} — Run agent-deck setup --client claude --start (Claude MCP not registered)`,
        };
      }
      return { ok: true };
    });

    startWorkflow(issueId);
    await pump(5);

    assert.equal(getIssue(issueId)!.status, "reviewing");
    assert.equal(reviewerSpawns, 0, "unhealthy reviewer must not spawn");
    assert.match(getIssue(issueId)!.currentIntent ?? "", /reviewer unhealthy/);
    assert.match(getIssue(issueId)!.currentIntent ?? "", /MCP not registered/);

    const reviewerItem = listWorkItemsForIssue(issueId).find((w) => w.kind === "reviewer")!;
    assert.ok(reviewerItem);
    assert.equal(reviewerItem.status, "pending");
    assert.equal(reviewerItem.attemptCount, 0, "health park must not spend attempt budget");
    assert.ok(Date.parse(reviewerItem.availableAt) > Date.now());
    // Session is bound before the health await (abort fence), then cancelled on park —
    // never left running, and the effect must not have run.
    assert.ok(reviewerItem.workerSessionId, "park after bind still records the session");
    assert.equal(getWorkerSession(reviewerItem.workerSessionId!)!.status, "cancelled");
    assert.ok(
      listWorkflowEventsForIssue(issueId).some((e) => e.type === "worker.deferred"),
      "timeline must record the park"
    );
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
      0,
      "must not open a human gate for a recoverable health wait"
    );
  } finally {
    if (prevBackoff === undefined) delete process.env.DECK_OUTAGE_BACKOFF_BASE_MS;
    else process.env.DECK_OUTAGE_BACKOFF_BASE_MS = prevBackoff;
  }
});

function not733Probe(status: "available" | "capped" | "unknown") {
  return async () => ({
    status,
    accountId: "o***@example.com",
    resetAt: null,
    providerMessage: null,
    observedAt: new Date().toISOString(),
  });
}

test("NOT-733: pre-spawn gate probes — available proceeds despite a stored cap", async () => {
  setAccountIdentityForTests({ claude_code: "o***@example.com" });
  setLiveProbeForTests(not733Probe("available"));
  try {
    const issueId = newIssue();
    let spawns = 0;
    registerEffectHandler("developer", async () => {
      spawns += 1;
      return cleanHandoff();
    });
    registerEffectHandler("reviewer", async () => approvedVerdict);
    startWorkflow(issueId);
    recordRuntimeAvailability({
      runtime: "claude_code",
      unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
      reason: "claude_code usage capped — stale",
      accountId: "o***@example.com",
    });
    await pump();
    assert.equal(spawns, 1, "live capacity proceeds past the stale row");
    assert.equal(listWorkItemsForIssue(issueId)[0]!.status, "done");
  } finally {
    setAccountIdentityForTests(null);
    clearAllRuntimeAvailability();
  }
});

test("NOT-733: a resumed cap-wait re-defers on unknown and proceeds on available", async () => {
  setAccountIdentityForTests({ claude_code: "o***@example.com" });
  try {
    const issueId = newIssue();
    let spawns = 0;
    registerEffectHandler("developer", async () => {
      spawns += 1;
      return cleanHandoff();
    });
    registerEffectHandler("reviewer", async () => approvedVerdict);
    startWorkflow(issueId);
    // The runner observed a cap and the completion deferred the item (capWait).
    const until = new Date(Date.now() + 300_000).toISOString();
    recordRuntimeAvailability({
      runtime: "claude_code",
      unavailableUntil: until,
      reason: "claude_code usage capped — five_hour limit rejected",
      accountId: "o***@example.com",
    });
    const claimed = claimWorkItem("seed", { leaseMs: 60_000 })!;
    await applyCompletion(claimed.id, claimed.leaseToken!, {
      kind: "usage_capped",
      until,
      reason: "claude_code usage capped — five_hour limit rejected",
    });
    assert.ok(capWaitForIssue(issueId), "the completion parks the issue in capWait");

    // Resume comes back claimable (reset passed / operator resumed).
    const makeClaimable = () =>
      getDb().prepare("UPDATE work_items SET available_at = ? WHERE issue_id = ?").run(
        new Date(Date.now() - 1000).toISOString(),
        issueId
      );

    // Unknown probe: the resumed run returns to capWait, spending nothing.
    makeClaimable();
    await pump();
    assert.equal(spawns, 0);
    assert.ok(capWaitForIssue(issueId), "unknown keeps the resumed run waiting");
    assert.equal(getWorkItem(listWorkItemsForIssue(issueId)[0]!.id)!.attemptCount, 0);

    // Available probe: the same resumed run proceeds without a restart.
    setLiveProbeForTests(not733Probe("available"));
    resetLiveProbeStateForTests();
    makeClaimable();
    await pump();
    assert.equal(spawns, 1);
    assert.equal(listWorkItemsForIssue(issueId)[0]!.status, "done");
    assert.equal(capWaitForIssue(issueId), null);
  } finally {
    setAccountIdentityForTests(null);
    clearAllRuntimeAvailability();
  }
});

test("NOT-733: account switch lets a leased item proceed past the old cap", async () => {
  setAccountIdentityForTests({ claude_code: "n***@new.example" });
  let calls = 0;
  setLiveProbeForTests(async () => {
    calls += 1;
    return not733Probe("capped")();
  });
  try {
    const issueId = newIssue();
    let spawns = 0;
    registerEffectHandler("developer", async () => {
      spawns += 1;
      return cleanHandoff();
    });
    registerEffectHandler("reviewer", async () => approvedVerdict);
    startWorkflow(issueId);
    recordRuntimeAvailability({
      runtime: "claude_code",
      unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
      reason: "claude_code usage capped — old account",
      accountId: "o***@old.example",
    });
    await pump();
    assert.equal(spawns, 1);
    assert.equal(calls, 0, "invalidation needs no probe");
  } finally {
    setAccountIdentityForTests(null);
    clearAllRuntimeAvailability();
  }
});
