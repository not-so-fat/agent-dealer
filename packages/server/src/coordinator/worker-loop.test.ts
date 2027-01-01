// packages/server/src/coordinator/worker-loop.test.ts
//
// End-to-end kernel behaviour with fake effect handlers — the ticket's acceptance
// scenarios: crash before effect, crash after effect / duplicate completion, lease expiry,
// restart recovery, and duplicate dispatch.
import { test, before, beforeEach, afterEach } from "node:test";
// NOT-1302 repair: the Runner job shapes are declared locally (not imported
// from ./runner-spawn.js) so this fixture still compiles against the
// pre-feature base — there it fails on the behavioral assertions below
// (queued lease held, durable cursor carried, queuedAtRunner exposed),
// not on a missing-module import error.
type RunnerJobStatus = "queued" | "running" | "succeeded" | "failed" | "timed_out" | "lost" | "cancelled";
interface RunnerJobV1 {
  version: 1;
  jobId: string;
  issueId: string;
  attemptId: string;
  role: string;
  repo: string;
  baseSha: string | null;
  ref: string;
  realBranch: string | null;
  runtime: string;
  model: string | null;
  effort: unknown;
  permissionPolicy: unknown;
  deckId: string | null;
  deckCorrelationId: string | null;
  jobProfile: string;
  prompt: string;
  timeoutMs: number;
}
interface RunnerJobView {
  jobId: string;
  status: RunnerJobStatus;
  cursor: number;
  events: { seq: number; chunk: string }[];
  queuedAtRunner: string | null;
  result: { ref: string; headSha: string; baseSha: string | null; exitCode: number } | null;
  error: string | null;
}
interface RunnerJobClient {
  submit(job: RunnerJobV1): Promise<RunnerJobView>;
  get(jobId: string, cursor: number): Promise<RunnerJobView>;
  cancel(jobId: string): Promise<void>;
}
import type { DeveloperSpawn, DeveloperSpawnInput, DeveloperSpawnResult } from "./spawn.js";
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
const { deferLeasedWorkItemForUsageCap } = await import("./usage-cap-defer.js");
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
      // NOT-1901: round 2 approves the repaired head2 and dispositions the
      // frozen round-1 blocker f1 with evidence (stale-SHA / disposition-less
      // approvals are contradictory and fail closed).
      : { kind: "verdict" as const, result: ReviewerResult.parse({
          verdict: "approved",
          baseSha: "base1",
          headSha: "head2",
          acceptanceCriteriaAssessment: "ok",
          evidenceAssessment: "ok",
          findings: [],
          frozenDispositions: [{ fingerprint: "f1", disposition: "resolved", evidence: "head2 repair fixes T" }],
          risks: []})}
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
    // NOT-1257: the deferred wait under test is now the pre-spawn shape —
    // in-flight caps reroute or park in applyCompletion instead of deferring.
    const deferred = deferLeasedWorkItemForUsageCap(
      claimed,
      claimed.leaseToken!,
      { kind: "usage_capped", until, reason: "claude_code usage capped — five_hour limit rejected" },
      getIssue(issueId)!,
      getActiveWorkflowInstance(issueId)!
    );
    assert.equal(deferred.deferred, true);
    assert.ok(capWaitForIssue(issueId), "the deferral parks the issue in capWait");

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

// --- NOT-961: the one automatic operator round -----------------------------------

const { setReadyCiGateForTests } = await import("./auto-merge.js");
const { setOperatorIntakeForTests, createOperatorDealerChild } = await import("./operator-intake.js");
const { recoverStrandedOperatorRounds } = await import("./operator-round.js");
const { getOperatorRoundForIssue, operatorRoundSummary, operatorParentIdsFor, updateOperatorRound } = await import(
  "../repository/operator-rounds.js"
);

const OP_FINDINGS = [
  { fingerprint: "regression", severity: "blocking", title: "Regression in AC1", rationale: "AC1 broke" },
  { fingerprint: "polish", severity: "non_blocking", title: "Rename helper", rationale: "naming" },
] as const;

function exhaustedVerdict(
  verdict: "changes_requested" | "escalated" = "changes_requested",
  findings: ReadonlyArray<{ fingerprint: string; severity: string; title: string; rationale: string }> = OP_FINDINGS
) {
  return {
    kind: "verdict" as const,
    result: ReviewerResult.parse({
      verdict,
      baseSha: "base1",
      headSha: "head1",
      acceptanceCriteriaAssessment: "partial",
      evidenceAssessment: "ok",
      findings: findings.map((f) => ({ ...f })),
      risks: [],
    }),
  };
}

type OpReport = Record<string, unknown>;
const mixedReport = (finalSha: string): OpReport => ({
  findings: [
    { fingerprint: "regression", disposition: "fixed", blocking: true, rationale: "Reproduced with the AC1 test; fixed." },
    {
      fingerprint: "polish",
      disposition: "follow_up",
      blocking: false,
      rationale: "Naming only; not a contract defect.",
      followUp: { title: "Rename helper", description: "Rename for clarity.", acceptanceCriteria: "- [ ] helper renamed" },
    },
  ],
  validation: { commands: [{ command: "node --test routing.test.ts", result: "pass", summary: "67 pass" }], passed: true },
  finalSha,
  exception: null,
});

function opHandoff(headSha: string, report: OpReport | null) {
  return {
    ...cleanHandoff(headSha),
    ...(report ? { operatorReport: { report: report as never } } : {}),
  };
}

function newOperatorIssue(opts: { autoMerge?: boolean; source?: "manual" | "agent" } = {}): string {
  return createIssue({
    title: "Operator me",
    acceptanceCriteria: "- [ ] AC1 works",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 1,
    maxInfraAttempts: 3,
    autoMerge: opts.autoMerge ?? true,
    source: opts.source ?? "manual",
  }).id;
}

interface OpHarness {
  merges: Array<{ expectedHeadSha: string }>;
  intakeCalls: string[];
  devPayloads: Array<Record<string, unknown>>;
  failIntakeOnce: Set<string>;
}

function installOperatorHarness(): OpHarness {
  const h: OpHarness = { merges: [], intakeCalls: [], devPayloads: [], failIntakeOnce: new Set() };
  setMergePrForTests(async ({ expectedHeadSha }) => {
    h.merges.push({ expectedHeadSha });
    return { ok: true };
  });
  setOperatorIntakeForTests({
    async file(req) {
      h.intakeCalls.push(req.findingKey);
      if (h.failIntakeOnce.delete(req.findingKey)) throw new Error("Linear 502");
      return { issueId: createOperatorDealerChild(req).id };
    },
  });
  return h;
}

/** Developer: round 1 hands off head1; the operator item hands off whatever `operator` returns. */
function registerDeveloper(h: OpHarness, operator: (n: number) => unknown): void {
  let operatorCalls = 0;
  registerEffectHandler("developer", async (ctx) => {
    const payload = JSON.parse(ctx.workItem.payloadJson ?? "{}") as Record<string, unknown>;
    h.devPayloads.push(payload);
    if (payload.operatorRound === true) return operator(++operatorCalls) as never;
    return cleanHandoff("head1");
  });
}

afterEach(() => {
  setOperatorIntakeForTests(null);
  setReadyCiGateForTests(null);
});

test("NOT-961: a mixed final review reaches done on the validated head with one linked follow-up, one operator session and zero human actions", async () => {
  const h = installOperatorHarness();
  const issueId = newOperatorIssue();
  registerDeveloper(h, () => opHandoff("head2", mixedReport("head2")));
  let reviews = 0;
  registerEffectHandler("reviewer", async () => {
    reviews++;
    return exhaustedVerdict();
  });
  startWorkflow(issueId);
  await pump();

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "done", JSON.stringify(listHumanActionsForIssue(issueId).map((a) => a.reason)));
  assert.equal(reviews, 1, "no extra reviewer after the operator round");
  assert.equal(issue.currentRound, 1, "no review round spent or reset");
  assert.equal(issue.maxReviewRounds, 1, "review limit unchanged");
  assert.equal(listHumanActionsForIssue(issueId).length, 0, "zero human actions");
  assert.deepEqual(h.merges, [{ expectedHeadSha: "head2" }], "merged exactly once, pinned to the validated head");

  // One fresh session on the configured developer runtime, distinct from round 1's.
  const sessions = listWorkerSessionsForIssue(issueId);
  assert.deepEqual(sessions.map((s) => s.role), ["developer", "reviewer", "developer"]);
  assert.notEqual(sessions[0]!.id, sessions[2]!.id);
  assert.equal(sessions[2]!.runtime, sessions[0]!.runtime);
  const operatorItems = listWorkItemsForIssue(issueId).filter((w) => JSON.parse(w.payloadJson ?? "{}").operatorRound);
  assert.equal(operatorItems.length, 1, "single operator dispatch");
  assert.equal(operatorItems[0]!.round, 1);

  // Persisted result + lineage exposed for the API.
  const summary = operatorRoundSummary(issueId)!;
  assert.equal(summary.outcome, "merged");
  assert.equal(summary.trigger, "changes_requested");
  assert.equal(summary.validatedHeadSha, "head2");
  assert.equal(summary.followUpIds.length, 1);
  const child = getIssue(summary.followUpIds[0]!)!;
  assert.equal(child.title, "Rename helper");
  assert.equal(child.repo, issue.repo);
  assert.equal(child.status, "ready", "follow-up never blocks the parent");
  assert.match(child.description ?? "", new RegExp(issueId));
  assert.equal(operatorParentIdsFor([child.id]).get(child.id), issueId);
  assert.deepEqual(h.intakeCalls, ["polish"], "only the non-blocker is filed");

  // Carried findings: frozen criteria + every last-review finding.
  const round = getOperatorRoundForIssue(issueId)!;
  assert.deepEqual(round.findings.map((f) => f.fingerprint), ["regression", "polish"]);
  const types = listWorkflowEventsForIssue(issueId).map((e) => e.type);
  for (const t of [
    "operator_round.started",
    "operator_round.reported",
    "operator_round.follow_ups_filed",
    "operator_round.merged",
  ] as const) {
    assert.equal(types.filter((x) => x === t).length, 1, `${t} once`);
  }
  assert.ok(!types.includes("operator_round.held"));
});

test("NOT-961: duplicate reviewer completion and a restart never open a second operator round; bare escalation is the trigger", async () => {
  installOperatorHarness();
  const issueId = newOperatorIssue();
  startWorkflow(issueId);
  const dev = claimWorkItem("w1", { leaseMs: 60_000 })!;
  await applyCompletion(dev.id, dev.leaseToken!, cleanHandoff("head1"));
  const rev = claimWorkItem("w1", { leaseMs: 60_000 })!;
  const verdict = exhaustedVerdict("escalated");
  const first = await applyCompletion(rev.id, rev.leaseToken!, verdict);
  assert.equal(first.applied, true);
  const dup = await applyCompletion(rev.id, rev.leaseToken!, verdict);
  assert.equal(dup.applied, false);
  await recoverCoordinator();

  const operatorItems = listWorkItemsForIssue(issueId).filter((w) => JSON.parse(w.payloadJson ?? "{}").operatorRound);
  assert.equal(operatorItems.length, 1);
  assert.equal(getOperatorRoundForIssue(issueId)!.trigger, "bare_escalation");
  assert.equal(getIssue(issueId)!.status, "repairing");
  assert.equal(listHumanActionsForIssue(issueId).length, 0, "no initial human action");
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === "operator_round.started").length,
    1
  );
});

test("NOT-1757: operator-only findings stay once on the Dealer round (no leaders tree, no coding child), mixed coding follow-ups file once across a partial failure and restart, then merge", async () => {
  const h = installOperatorHarness();
  h.failIntakeOnce.add("b-docs");
  const findings = [
    { fingerprint: "host", severity: "non_blocking", title: "Capture sidebar screenshot", rationale: "needs host" },
    { fingerprint: "live", severity: "non_blocking", title: "Verify live GitHub access", rationale: "token=private" },
    { fingerprint: "a-copy", severity: "non_blocking", title: "Copy tweak", rationale: "wording" },
    { fingerprint: "b-docs", severity: "non_blocking", title: "Docs gap", rationale: "missing doc" },
  ];
  const issueId = newOperatorIssue();
  const root = process.env.AGENT_DEALER_HOME!;
  // No leaders tree exists at these paths — and none may be created or read,
  // including on the filing-error/replay path below.
  const missingLeadersRoot = path.join(root, "no-such-leaders-tree");
  const missingSupervisorState = path.join(root, "no-such-supervisor-state");
  const previous = {
    AGENT_BOX_LEADERS_ROOT: process.env.AGENT_BOX_LEADERS_ROOT,
    AGENT_BOX_DEALER_SUPERVISOR_STATE: process.env.AGENT_BOX_DEALER_SUPERVISOR_STATE,
  };
  process.env.AGENT_BOX_LEADERS_ROOT = missingLeadersRoot;
  process.env.AGENT_BOX_DEALER_SUPERVISOR_STATE = missingSupervisorState;
  // Observe the state the replay starts from: no false success after the partial failure.
  const seenAtRetry: Array<{ status: string; outcome: string; children: number; merges: number }> = [];
  setOperatorIntakeForTests({
    async file(req) {
      h.intakeCalls.push(req.findingKey);
      if (req.findingKey === "b-docs" && h.intakeCalls.filter((k) => k === "b-docs").length === 2) {
        seenAtRetry.push({
          status: getIssue(issueId)!.status,
          outcome: getOperatorRoundForIssue(issueId)!.outcome,
          children: operatorRoundSummary(issueId)!.followUpIds.length,
          merges: h.merges.length,
        });
      }
      if (h.failIntakeOnce.delete(req.findingKey)) throw new Error("Linear 502");
      return { issueId: createOperatorDealerChild(req).id };
    },
  });
  registerDeveloper(h, () =>
    opHandoff("head1", {
      findings: findings.map((f) => ({
        fingerprint: f.fingerprint,
        disposition: "follow_up",
        blocking: false,
        rationale: `${f.title} is polish`,
        followUp: { title: `Follow-up: ${f.title}`, description: f.rationale, acceptanceCriteria:
          f.fingerprint === "host" || f.fingerprint === "live"
            ? `- [ ] ${f.title} [operator]`
            : `- [ ] ${f.title} done` },
      })),
      validation: { commands: [{ command: "npm test -- x", result: "pass" }], passed: true },
      finalSha: "head1",
      exception: null,
    })
  );
  registerEffectHandler("reviewer", async () => exhaustedVerdict("changes_requested", findings));
  startWorkflow(issueId);
  try {
    await pump(); // the first filing fails on b-docs; the next recovery tick replays it
    await recoverStrandedOperatorRounds();

    assert.deepEqual(seenAtRetry, [{ status: "repairing", outcome: "filing", children: 1, merges: 0 }]);
    // Operator-only findings never reach coding intake; the persisted coding
    // child is reused and only the failed one is retried — one child per finding.
    assert.deepEqual(h.intakeCalls, ["a-copy", "b-docs", "b-docs"]);
    const summary = operatorRoundSummary(issueId)!;
    assert.equal(summary.followUpIds.length, 2);
    assert.equal(new Set(summary.followUpIds).size, 2);
    assert.equal(summary.outcome, "merged");
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(h.merges.length, 1);
    assert.equal(listHumanActionsForIssue(issueId).length, 0);

    // Each operator-only finding is visible exactly once on the existing
    // Dealer round handoff: stable finding key, redacted evidence/proposal,
    // and no claim that any file was created.
    const filed = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "operator_round.follow_ups_filed");
    assert.equal(filed.length, 1);
    const payload = JSON.parse(filed[0]!.payloadJson ?? "{}") as {
      followUpIds?: string[];
      operatorFindings?: Array<{ findingKey: string; title: string; description: string; acceptanceCriteria: string; evidence: string }>;
    };
    assert.deepEqual(payload.followUpIds, summary.followUpIds);
    assert.deepEqual(payload.operatorFindings?.map((f) => f.findingKey), ["host", "live"]);
    for (const finding of payload.operatorFindings!) {
      assert.match(finding.title, /Follow-up:/);
      assert.match(finding.acceptanceCriteria, /\[operator\]/);
      assert.ok(finding.evidence.length > 0);
      assert.doesNotMatch(JSON.stringify(finding), /token=private/);
    }
    assert.match(payload.operatorFindings![1]!.description, /token=\[REDACTED\]/);
    assert.doesNotMatch(filed[0]!.payloadJson ?? "", /dealer-check-|\.md\b|no-such-leaders-tree/);
    assert.equal(
      summary.report?.findings.filter((f) => f.fingerprint === "host").length,
      1,
      "the operator-only finding stays on the persisted round report"
    );

    // A further replay after completion files nothing twice.
    await recoverStrandedOperatorRounds();
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === "operator_round.follow_ups_filed").length,
      1
    );
    assert.deepEqual(h.intakeCalls, ["a-copy", "b-docs", "b-docs"]);

    // Operator-only report (no coding follow-up at all): one visible operator
    // finding on the round, zero children, no intake call, parent still merges.
    const onlyId = newOperatorIssue();
    registerDeveloper(h, () =>
      opHandoff("head1", {
        findings: [{
          fingerprint: "host",
          disposition: "follow_up",
          blocking: false,
          rationale: "needs host proof",
          followUp: { title: "Follow-up: Capture sidebar screenshot", description: "needs host", acceptanceCriteria: "- [ ] Capture sidebar screenshot [operator]" },
        }],
        validation: { commands: [{ command: "npm test -- x", result: "pass" }], passed: true },
        finalSha: "head1",
        exception: null,
      })
    );
    registerEffectHandler("reviewer", async () =>
      exhaustedVerdict("changes_requested", [
        { fingerprint: "host", severity: "non_blocking", title: "Capture sidebar screenshot", rationale: "needs host" },
      ])
    );
    startWorkflow(onlyId);
    await pump();
    const onlySummary = operatorRoundSummary(onlyId)!;
    assert.deepEqual(onlySummary.followUpIds, []);
    assert.equal(onlySummary.outcome, "merged");
    assert.equal(getIssue(onlyId)!.status, "done");
    assert.deepEqual(h.intakeCalls, ["a-copy", "b-docs", "b-docs"], "no coding child scheduled for the operator-only finding");
    const onlyFiled = listWorkflowEventsForIssue(onlyId).filter((e) => e.type === "operator_round.follow_ups_filed");
    assert.equal(onlyFiled.length, 1);
    const onlyPayload = JSON.parse(onlyFiled[0]!.payloadJson ?? "{}") as {
      operatorFindings?: Array<{ findingKey: string }>;
    };
    assert.deepEqual(onlyPayload.operatorFindings?.map((f) => f.findingKey), ["host"]);

    // Unavailable-command hold (NOT-1081 path): the operator-only finding must
    // already be recorded once on the Dealer round BEFORE the hold returns —
    // the hold action names only the unavailable command, and the resolution
    // parks for merge without re-finalizing, so a finding emitted only on the
    // merge-park path would never be visible.
    const holdId = newOperatorIssue();
    const intakeBeforeHold = [...h.intakeCalls];
    const mergesBeforeHold = h.merges.length;
    registerDeveloper(h, () =>
      opHandoff("head1", {
        findings: [
          {
            fingerprint: "host",
            disposition: "follow_up",
            blocking: false,
            rationale: "needs host proof",
            followUp: { title: "Follow-up: Capture sidebar screenshot", description: "needs host", acceptanceCriteria: "- [ ] Capture sidebar screenshot [operator]" },
          },
          {
            fingerprint: "a-copy",
            disposition: "follow_up",
            blocking: false,
            rationale: "wording polish",
            followUp: { title: "Follow-up: Copy tweak", description: "wording", acceptanceCriteria: "- [ ] Copy tweak done" },
          },
        ],
        validation: {
          commands: [
            { command: "npm test -- x", result: "pass" },
            { command: "npm run probe:postgres", result: "unavailable", summary: "no Postgres in the sandbox" },
          ],
          passed: true,
        },
        finalSha: "head1",
        exception: null,
      })
    );
    registerEffectHandler("reviewer", async () =>
      exhaustedVerdict("changes_requested", [
        { fingerprint: "host", severity: "non_blocking", title: "Capture sidebar screenshot", rationale: "needs host" },
        { fingerprint: "a-copy", severity: "non_blocking", title: "Copy tweak", rationale: "wording" },
      ])
    );
    startWorkflow(holdId);
    await pump();

    const holdSummary = operatorRoundSummary(holdId)!;
    assert.equal(holdSummary.outcome, "needs_human", "unavailable command holds the round");
    assert.equal(getIssue(holdId)!.status, "needs_human");
    assert.deepEqual(h.intakeCalls, [...intakeBeforeHold, "a-copy"], "coding follow-up filed once before the hold; operator-only finding scheduled no child");
    assert.equal(holdSummary.followUpIds.length, 1);
    assert.equal(h.merges.length, mergesBeforeHold, "held round never merges");
    const holdActions = listHumanActionsForIssue(holdId);
    assert.equal(holdActions.length, 1);
    assert.equal(holdActions[0]!.actionType, "operator_verification");
    assert.match(holdActions[0]!.question, /probe:postgres/, "hold names the unavailable command");
    assert.doesNotMatch(holdActions[0]!.question, /Capture sidebar screenshot/, "hold question is not the operator-only proposal");

    const holdFiled = listWorkflowEventsForIssue(holdId).filter((e) => e.type === "operator_round.follow_ups_filed");
    assert.equal(holdFiled.length, 1, "operator finding handoff persisted once before the unavailable-command hold");
    const holdPayload = JSON.parse(holdFiled[0]!.payloadJson ?? "{}") as {
      followUpIds?: string[];
      operatorFindings?: Array<{ findingKey: string; title: string; acceptanceCriteria: string; evidence: string }>;
    };
    assert.deepEqual(holdPayload.followUpIds, holdSummary.followUpIds);
    assert.deepEqual(holdPayload.operatorFindings?.map((f) => f.findingKey), ["host"]);
    assert.match(holdPayload.operatorFindings![0]!.title, /Capture sidebar screenshot/);
    assert.match(holdPayload.operatorFindings![0]!.acceptanceCriteria, /\[operator\]/);
    assert.ok(holdPayload.operatorFindings![0]!.evidence.length > 0);

    // Replays while held duplicate neither the finding nor the coding child.
    await recoverStrandedOperatorRounds();
    assert.equal(
      listWorkflowEventsForIssue(holdId).filter((e) => e.type === "operator_round.follow_ups_filed").length,
      1
    );
    assert.deepEqual(h.intakeCalls, [...intakeBeforeHold, "a-copy"]);

    // Coding follow-up filing exhausts its retries (NOT-1757 repair): the
    // operator-only finding must STILL be persisted once on the Dealer round
    // before the filing hold opens — recovery never re-finalizes a held round,
    // so emitting only on the merge-park / unavailable-hold paths would lose it.
    // The failing coding finding comes FIRST, so the operator finding is only
    // reachable if it is built independently of the coding intake loop.
    const exhaustId = newOperatorIssue();
    const intakeBeforeExhaust = [...h.intakeCalls];
    const mergesBeforeExhaust = h.merges.length;
    setOperatorIntakeForTests({
      async file(req) {
        h.intakeCalls.push(req.findingKey);
        throw new Error("Linear 502");
      },
    });
    registerDeveloper(h, () =>
      opHandoff("head1", {
        findings: [
          {
            fingerprint: "a-copy",
            disposition: "follow_up",
            blocking: false,
            rationale: "wording polish",
            followUp: { title: "Follow-up: Copy tweak", description: "wording", acceptanceCriteria: "- [ ] Copy tweak done" },
          },
          {
            fingerprint: "host",
            disposition: "follow_up",
            blocking: false,
            rationale: "needs host proof token=private",
            followUp: { title: "Follow-up: Capture sidebar screenshot", description: "needs host token=private", acceptanceCriteria: "- [ ] Capture sidebar screenshot [operator]" },
          },
        ],
        validation: { commands: [{ command: "npm test -- x", result: "pass" }], passed: true },
        finalSha: "head1",
        exception: null,
      })
    );
    registerEffectHandler("reviewer", async () =>
      exhaustedVerdict("changes_requested", [
        { fingerprint: "a-copy", severity: "non_blocking", title: "Copy tweak", rationale: "wording" },
        { fingerprint: "host", severity: "non_blocking", title: "Capture sidebar screenshot", rationale: "needs host" },
      ])
    );
    startWorkflow(exhaustId);
    await pump();
    for (let i = 0; i < 4; i++) await recoverStrandedOperatorRounds();

    const exhaustSummary = operatorRoundSummary(exhaustId)!;
    assert.equal(exhaustSummary.outcome, "needs_human", "exhausted filing holds the round");
    assert.equal(getIssue(exhaustId)!.status, "needs_human");
    assert.deepEqual(
      h.intakeCalls.slice(intakeBeforeExhaust.length),
      ["a-copy", "a-copy", "a-copy"],
      "coding filing bounded by MAX_OPERATOR_FILING_ATTEMPTS; operator-only finding scheduled no child"
    );
    assert.deepEqual(exhaustSummary.followUpIds, []);
    assert.equal(h.merges.length, mergesBeforeExhaust, "held round never merges");
    assert.equal(listHumanActionsForIssue(exhaustId).length, 1);

    const exhaustFiled = listWorkflowEventsForIssue(exhaustId).filter((e) => e.type === "operator_round.follow_ups_filed");
    assert.equal(exhaustFiled.length, 1, "operator finding handoff persisted once before the filing-exhaustion hold");
    const exhaustPayload = JSON.parse(exhaustFiled[0]!.payloadJson ?? "{}") as {
      followUpIds?: string[];
      operatorFindings?: Array<{ findingKey: string; title: string; description: string; acceptanceCriteria: string; evidence: string }>;
    };
    assert.deepEqual(exhaustPayload.followUpIds, []);
    assert.deepEqual(exhaustPayload.operatorFindings?.map((f) => f.findingKey), ["host"]);
    assert.match(exhaustPayload.operatorFindings![0]!.title, /Capture sidebar screenshot/);
    assert.match(exhaustPayload.operatorFindings![0]!.acceptanceCriteria, /\[operator\]/);
    assert.ok(exhaustPayload.operatorFindings![0]!.evidence.length > 0);
    assert.doesNotMatch(JSON.stringify(exhaustPayload.operatorFindings), /token=private/);
    assert.match(exhaustPayload.operatorFindings![0]!.description, /token=\[REDACTED\]/);

    // Replays while held duplicate neither the finding nor the coding attempts.
    await recoverStrandedOperatorRounds();
    assert.equal(
      listWorkflowEventsForIssue(exhaustId).filter((e) => e.type === "operator_round.follow_ups_filed").length,
      1
    );
    assert.deepEqual(h.intakeCalls.slice(intakeBeforeExhaust.length), ["a-copy", "a-copy", "a-copy"]);

    assert.equal(fs.existsSync(missingLeadersRoot), false, "no leaders tree read or created");
    assert.equal(fs.existsSync(missingSupervisorState), false, "no supervisor state read or created");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("NOT-961: a failed validation or an unfixed blocker holds once — never merged, nothing filed", async () => {
  for (const [label, report] of [
    [
      "failed validation",
      {
        ...mixedReport("head2"),
        validation: { commands: [{ command: "npm test", result: "fail", summary: "1 failing" }], passed: false },
      },
    ],
    [
      "unfixed blocker",
      {
        ...mixedReport("head2"),
        findings: [
          {
            fingerprint: "regression",
            disposition: "follow_up",
            blocking: true,
            rationale: "too big",
            followUp: { title: "Regression in AC1", description: "AC1 broke", acceptanceCriteria: "- [ ] AC1 fixed" },
          },
          { fingerprint: "polish", disposition: "rejected", blocking: false, rationale: "fine" },
        ],
      },
    ],
    ["missing report", null],
    ["stale validated SHA", mixedReport("head1")],
  ] as const) {
    const h = installOperatorHarness();
    const issueId = newOperatorIssue();
    registerDeveloper(h, () => opHandoff("head2", report as OpReport | null));
    registerEffectHandler("reviewer", async () => exhaustedVerdict());
    startWorkflow(issueId);
    await pump();
    resetEffectHandlers();

    assert.equal(getIssue(issueId)!.status, "needs_human", label);
    assert.equal(h.merges.length, 0, label);
    assert.deepEqual(h.intakeCalls, [], label);
    const actions = listHumanActionsForIssue(issueId);
    assert.equal(actions.length, 1, label);
    assert.equal(actions[0]!.actionType, "policy_escalation");
    assert.match(actions[0]!.reason, /Operator round held/, label);
    const summary = operatorRoundSummary(issueId)!;
    assert.equal(summary.outcome, "needs_human", label);
    assert.deepEqual(summary.followUpIds, []);
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === "operator_round.held").length,
      1,
      label
    );
  }
});

test("NOT-961: red CI after the operator round holds once — no CI repair, no review, repeated callbacks are no-ops", async () => {
  const h = installOperatorHarness();
  const issueId = newOperatorIssue();
  registerDeveloper(h, () => ({ kind: "checks_failed", details: "unit: 2 failing", operatorReport: { report: mixedReport("head2") } }));
  let reviews = 0;
  registerEffectHandler("reviewer", async () => {
    reviews++;
    return exhaustedVerdict();
  });
  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(getIssue(issueId)!.ciAttempts, 0, "no CI-repair round spent");
  assert.equal(reviews, 1);
  assert.equal(h.devPayloads.filter((p) => p.operatorRound).length, 1, "no second repair");
  assert.equal(h.merges.length, 0);
  const actions = listHumanActionsForIssue(issueId);
  assert.equal(actions.length, 1);
  assert.match(actions[0]!.reason, /CI failed/);
  const opItem = listWorkItemsForIssue(issueId).find((w) => JSON.parse(w.payloadJson ?? "{}").operatorRound)!;
  const again = await applyCompletion(opItem.id, "stale-token", { kind: "checks_failed" });
  assert.equal(again.applied, false);
  await recoverStrandedOperatorRounds();
  assert.equal(listHumanActionsForIssue(issueId).length, 1);
  assert.equal(operatorRoundSummary(issueId)!.outcome, "needs_human");
});

test("NOT-961: ready-head CI red, or a head that moved off the validated SHA, holds once instead of re-reviewing", async () => {
  for (const ready of [
    { kind: "ci_failed" as const, reason: "CI failed on the ready head", headSha: "head2" },
    { kind: "proceed" as const, headSha: "head3", waited: true },
  ]) {
    const h = installOperatorHarness();
    setReadyCiGateForTests(async () => ready);
    const issueId = newOperatorIssue();
    registerDeveloper(h, () => opHandoff("head2", mixedReport("head2")));
    let reviews = 0;
    registerEffectHandler("reviewer", async () => {
      reviews++;
      return exhaustedVerdict();
    });
    startWorkflow(issueId);
    await pump();
    resetEffectHandlers();

    assert.equal(getIssue(issueId)!.status, "needs_human", ready.kind);
    assert.equal(reviews, 1, "no re-review after the operator round");
    assert.equal(h.merges.length, 0, "stale green cannot merge");
    assert.equal(listHumanActionsForIssue(issueId).length, 1);
    const summary = operatorRoundSummary(issueId)!;
    assert.equal(summary.outcome, "needs_human");
    assert.equal(summary.followUpIds.length, 1, "follow-ups filed before the merge attempt stay linked");
    assert.ok(summary.holdReason);
  }
});

test("NOT-961: with auto-merge off the validated head waits in final review; merge confirms the round", async () => {
  const h = installOperatorHarness();
  const issueId = newOperatorIssue({ autoMerge: false });
  registerDeveloper(h, () => opHandoff("head2", mixedReport("head2")));
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "final_review");
  assert.equal(h.merges.length, 0);
  assert.equal(operatorRoundSummary(issueId)!.outcome, "final_review");
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review")!;
  await resolveHumanActionAndAdvanceAsync(action.id, "operator", "merge");
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(h.merges.length, 1);
  assert.equal(operatorRoundSummary(issueId)!.outcome, "merged");
});

test("NOT-961: pending CI waits without merging, then the green head merges once", async () => {
  const h = installOperatorHarness();
  const issueId = newOperatorIssue();
  registerDeveloper(h, (n) => {
    if (n === 1) {
      // The real effect persists the report as soon as the session ends.
      updateOperatorRound(issueId, { report: mixedReport("head2") as never });
      return {
        kind: "checks_pending",
        reason: "CI still running",
        branch: "issue-1",
        prNumber: 7,
        headSha: "head2",
        waitStartedAt: new Date().toISOString(),
      };
    }
    return opHandoff("head2", null); // publish-only re-poll: no transcript
  });
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "repairing");
  assert.equal(h.merges.length, 0, "pending checks never merge");
  assert.equal(operatorRoundSummary(issueId)!.outcome, "running");

  getDb().prepare("UPDATE work_items SET available_at = ? WHERE status = 'pending'").run(new Date(0).toISOString());
  await pump();
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(h.merges.length, 1);
  assert.equal(operatorRoundSummary(issueId)!.outcome, "merged");
  assert.equal(h.devPayloads.filter((p) => p.operatorRound).length, 2, "the re-poll is the same operator item");
});

test("NOT-961: spec and secret exceptions stop before work with one plain question; close files a linked replacement", async () => {
  for (const kind of [
    "wrong_spec",
    "contradictory_spec",
    "unbuildable_spec",
    "needs_production_data",
    "needs_secrets",
  ] as const) {
    const h = installOperatorHarness();
    const issueId = newOperatorIssue();
    const before = getIssue(issueId)!;
    registerDeveloper(h, () =>
      opHandoff("head1", {
        findings: [],
        exception: {
          kind,
          question: "Should AC1 or AC2 win? (token=ghp_abcdefghijklmnopqrstuvwxyz123456)",
          replacement: { title: "Corrected AC1/AC2", description: "Pick AC1.", acceptanceCriteria: "- [ ] AC1 only" },
        },
      })
    );
    registerEffectHandler("reviewer", async () => exhaustedVerdict());
    startWorkflow(issueId);
    await pump();
    resetEffectHandlers();

    const issue = getIssue(issueId)!;
    assert.equal(issue.status, "needs_human", kind);
    assert.equal(issue.acceptanceCriteria, before.acceptanceCriteria, "frozen criteria unchanged");
    assert.equal(h.merges.length, 0);
    assert.deepEqual(h.intakeCalls, []);
    const actions = listHumanActionsForIssue(issueId);
    assert.equal(actions.length, 1);
    assert.match(actions[0]!.question, /Should AC1 or AC2 win\?/);
    assert.doesNotMatch(actions[0]!.question, /ghp_/, "no sensitive value exposed");
    assert.deepEqual(
      JSON.parse(actions[0]!.responseOptionsJson ?? "[]").map((o: { choice: string }) => o.choice),
      ["close"]
    );
    const resume = await resolveHumanActionAndAdvanceAsync(actions[0]!.id, "operator", "resume");
    assert.equal(resume.ok, false, "an exception is never resumed into more work");

    const closed = await resolveHumanActionAndAdvanceAsync(actions[0]!.id, "operator", "close");
    assert.equal(closed.ok, true);
    assert.equal(getIssue(issueId)!.status, "closed");
    assert.equal(getIssue(issueId)!.acceptanceCriteria, before.acceptanceCriteria);
    assert.deepEqual(h.intakeCalls, ["__replacement__"]);
    const replacementId = [...operatorParentIdsFor(listIssuesIds())].find(([, p]) => p === issueId)?.[0];
    assert.ok(replacementId, "replacement linked to the closed parent");
    assert.equal(getIssue(replacementId!)!.title, "Corrected AC1/AC2");
    assert.deepEqual(operatorRoundSummary(issueId)!.followUpIds, [], "a replacement is not a follow-up");
  }
});

function listIssuesIds(): string[] {
  return (getDb().prepare("SELECT id FROM issues").all() as Array<{ id: string }>).map((r) => r.id);
}

test("NOT-961: follow-up intake that keeps failing holds once after bounded retries — never a false success", async () => {
  const h = installOperatorHarness();
  setOperatorIntakeForTests({
    async file(req) {
      h.intakeCalls.push(req.findingKey);
      throw new Error("Linear unavailable");
    },
  });
  const issueId = newOperatorIssue();
  registerDeveloper(h, () => opHandoff("head2", mixedReport("head2")));
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  startWorkflow(issueId);
  await pump();
  for (let i = 0; i < 4; i++) await recoverStrandedOperatorRounds();

  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(h.intakeCalls.length, 3, "bounded by MAX_OPERATOR_FILING_ATTEMPTS");
  assert.equal(h.merges.length, 0);
  assert.equal(listHumanActionsForIssue(issueId).length, 1);
  assert.equal(operatorRoundSummary(issueId)!.outcome, "needs_human");
  assert.match(operatorRoundSummary(issueId)!.holdReason ?? "", /could not file the follow-up for polish/);
});

test("NOT-961: a crash after a child is created but before it is linked replays onto the same child — no duplicate", async () => {
  const h = installOperatorHarness();
  const findings = [
    { fingerprint: "a-copy", severity: "non_blocking", title: "Copy tweak", rationale: "wording" },
    { fingerprint: "b-docs", severity: "non_blocking", title: "Docs gap", rationale: "missing doc" },
  ];
  const keys = new Map<string, string[]>();
  let crashed = false;
  setOperatorIntakeForTests({
    async file(req) {
      h.intakeCalls.push(req.findingKey);
      keys.set(req.findingKey, [...(keys.get(req.findingKey) ?? []), req.idempotencyKey]);
      const child = createOperatorDealerChild(req);
      // The child exists (Linear + Dealer) but the process dies before the link is persisted.
      if (req.findingKey === "b-docs" && !crashed) {
        crashed = true;
        throw new Error("coordinator crashed after creating the child");
      }
      return { issueId: child.id };
    },
  });
  const issueId = newOperatorIssue();
  registerDeveloper(h, () =>
    opHandoff("head1", {
      findings: findings.map((f) => ({
        fingerprint: f.fingerprint,
        disposition: "follow_up",
        blocking: false,
        rationale: `${f.title} is polish`,
        followUp: { title: f.title, description: f.rationale, acceptanceCriteria: `- [ ] ${f.title} done` },
      })),
      validation: { commands: [{ command: "npm test -- x", result: "pass" }], passed: true },
      finalSha: "head1",
      exception: null,
    })
  );
  registerEffectHandler("reviewer", async () => exhaustedVerdict("changes_requested", findings));
  startWorkflow(issueId);
  await pump();
  await recoverStrandedOperatorRounds();

  assert.deepEqual(h.intakeCalls, ["a-copy", "b-docs", "b-docs"]);
  const bKeys = keys.get("b-docs")!;
  assert.equal(bKeys[0], bKeys[1], "the replay carries the idempotency key persisted before the first attempt");
  const summary = operatorRoundSummary(issueId)!;
  assert.equal(summary.outcome, "merged");
  assert.equal(summary.followUpIds.length, 2);
  assert.ok(summary.followUpIds.includes(bKeys[0]!), "the child created before the crash is the one linked");
  const titles = (getDb().prepare("SELECT title FROM issues WHERE title IN ('Copy tweak', 'Docs gap')").all() as Array<{
    title: string;
  }>).map((r) => r.title);
  assert.deepEqual(titles.sort(), ["Copy tweak", "Docs gap"], "exactly one child per finding");
  assert.equal(h.merges.length, 1);
});

test("NOT-961: secrets in an operator report never reach the timeline, the persisted round or the API", async () => {
  const h = installOperatorHarness();
  const token = "ghp_abcdefghijklmnopqrstuvwxyz123456";
  const issueId = newOperatorIssue();
  registerDeveloper(h, () =>
    opHandoff("head2", {
      ...mixedReport("head2"),
      findings: [
        { fingerprint: "regression", disposition: "fixed", blocking: true, rationale: `Fixed; used token=${token}` },
        {
          fingerprint: "polish",
          disposition: "follow_up",
          blocking: false,
          rationale: `Naming only (${token})`,
          followUp: { title: "Rename helper", description: `key ${token}`, acceptanceCriteria: "- [ ] renamed" },
        },
      ],
      validation: {
        commands: [{ command: `GITHUB_TOKEN=${token} npm test`, result: "pass", summary: `ok ${token}` }],
        passed: true,
      },
    })
  );
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "done");
  const events = JSON.stringify(listWorkflowEventsForIssue(issueId).map((e) => e.payloadJson));
  assert.doesNotMatch(events, /ghp_/, "timeline events are redacted");
  const stored = getDb().prepare("SELECT report_json FROM operator_rounds WHERE issue_id = ?").get(issueId) as {
    report_json: string;
  };
  assert.doesNotMatch(stored.report_json, /ghp_/, "persisted report is redacted");
  const summary = operatorRoundSummary(issueId)!;
  assert.doesNotMatch(JSON.stringify(summary), /ghp_/, "API projection is redacted");
  assert.match(JSON.stringify(summary), /\[REDACTED\]/);
  const child = getIssue(summary.followUpIds[0]!)!;
  assert.doesNotMatch(`${child.title} ${child.description} ${child.acceptanceCriteria}`, /ghp_/);
});

test("NOT-961: an exception reported after the branch moved is not honored as stop-before-edits", async () => {
  const h = installOperatorHarness();
  const issueId = newOperatorIssue();
  registerDeveloper(h, () =>
    opHandoff("head2", {
      findings: [],
      exception: {
        kind: "wrong_spec",
        question: "Is AC1 right?",
        replacement: { title: "Corrected AC1", description: "x", acceptanceCriteria: "- [ ] y" },
      },
    })
  );
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(h.merges.length, 0);
  const actions = listHumanActionsForIssue(issueId);
  assert.equal(actions.length, 1);
  assert.match(actions[0]!.reason, /did not stop before editing/);
  assert.doesNotMatch(actions[0]!.reason, /stopped before any edit/);
  assert.deepEqual(
    JSON.parse(actions[0]!.responseOptionsJson ?? "[]").map((o: { choice: string }) => o.choice),
    ["resume", "close"],
    "no close-and-replace offer for an edited branch"
  );
  const evidence = JSON.parse(actions[0]!.evidenceJson ?? "{}").operatorRound;
  assert.equal(evidence.exception, undefined);
  const closed = await resolveHumanActionAndAdvanceAsync(actions[0]!.id, "operator", "close");
  assert.equal(closed.ok, true);
  assert.deepEqual(h.intakeCalls, [], "no replacement proposed for an unverified exception");
});

test("NOT-961: a report that fixes a non-blocker, repeats a finding or invents one holds — nothing filed or merged", async () => {
  const fixedPolish = { fingerprint: "polish", disposition: "fixed", blocking: false, rationale: "renamed it anyway" };
  const regression = mixedReport("head2").findings as Array<Record<string, unknown>>;
  for (const [label, findings, pattern] of [
    ["out-of-scope fix", [regression[0], fixedPolish], /non-blocking finding\(s\) were changed/],
    ["duplicate", [regression[0], regression[1], regression[1]], /classified more than once/],
    [
      "invented",
      [
        regression[0],
        regression[1],
        {
          fingerprint: "made-up",
          disposition: "follow_up",
          blocking: false,
          rationale: "new idea",
          followUp: { title: "New idea", description: "Not raised by the review.", acceptanceCriteria: "- [ ] idea done" },
        },
      ],
      /did not raise \(1 unknown fingerprint\(s\)\)/,
    ],
  ] as const) {
    const h = installOperatorHarness();
    const issueId = newOperatorIssue();
    registerDeveloper(h, () => opHandoff("head2", { ...mixedReport("head2"), findings }));
    registerEffectHandler("reviewer", async () => exhaustedVerdict());
    startWorkflow(issueId);
    await pump();
    resetEffectHandlers();

    assert.equal(getIssue(issueId)!.status, "needs_human", label);
    assert.equal(h.merges.length, 0, label);
    assert.deepEqual(h.intakeCalls, [], label);
    const actions = listHumanActionsForIssue(issueId);
    assert.equal(actions.length, 1, label);
    assert.match(actions[0]!.reason, pattern, label);
    assert.equal(operatorRoundSummary(issueId)!.outcome, "needs_human", label);
  }
});

test("NOT-961: a failed replacement proposal keeps the exception open; a retried close files it once and closes", async () => {
  const h = installOperatorHarness();
  let failReplacement = true;
  setOperatorIntakeForTests({
    async file(req) {
      h.intakeCalls.push(req.findingKey);
      if (failReplacement) throw new Error("Linear 502");
      return { issueId: createOperatorDealerChild(req).id };
    },
  });
  const issueId = newOperatorIssue();
  registerDeveloper(h, () =>
    opHandoff("head1", {
      findings: [],
      exception: {
        kind: "contradictory_spec",
        question: "Should AC1 or AC2 win?",
        replacement: { title: "Corrected AC1/AC2", description: "Pick AC1.", acceptanceCriteria: "- [ ] AC1 only" },
      },
    })
  );
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  startWorkflow(issueId);
  await pump();
  const [action] = listHumanActionsForIssue(issueId);

  const failed = await resolveHumanActionAndAdvanceAsync(action!.id, "operator", "close");
  assert.equal(failed.ok, false);
  assert.match(failed.ok ? "" : failed.error, /replacement/);
  assert.equal(getIssue(issueId)!.status, "needs_human", "not closed without the replacement");
  assert.equal(listHumanActionsForIssue(issueId)[0]!.status, "open", "the action stays open to retry");

  failReplacement = false;
  const closed = await resolveHumanActionAndAdvanceAsync(action!.id, "operator", "close");
  assert.equal(closed.ok, true);
  assert.equal(getIssue(issueId)!.status, "closed");
  const replacements = [...operatorParentIdsFor(listIssuesIds())].filter(([, p]) => p === issueId);
  assert.equal(replacements.length, 1, "one replacement");
  assert.equal(getIssue(replacements[0]![0])!.title, "Corrected AC1/AC2");
});

test("NOT-961: an all-follow-up report cannot publish an unrelated head", async () => {
  const h = installOperatorHarness();
  const issueId = newOperatorIssue();
  registerDeveloper(h, () => opHandoff("head2", {
    ...mixedReport("head2"),
    findings: OP_FINDINGS.map(({ fingerprint, title, rationale }) => ({
      fingerprint,
      disposition: "follow_up",
      blocking: false,
      rationale: "Only polish",
      followUp: { title, description: rationale, acceptanceCriteria: `- [ ] ${title} done` },
    })),
  }));
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(listHumanActionsForIssue(issueId)[0]!.reason, /no fixed findings/);
  assert.deepEqual(h.intakeCalls, []);
  assert.deepEqual(h.merges, []);
});

test("NOT-961: pending CI past the wait ceiling holds the operator round once", async () => {
  const h = installOperatorHarness();
  const issueId = newOperatorIssue();
  registerDeveloper(h, () => ({
    kind: "checks_pending",
    reason: "CI still running",
    branch: "issue-1",
    prNumber: 7,
    headSha: "head2",
    waitStartedAt: new Date().toISOString(),
  }));
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  const prev = process.env.CHECKS_WAIT_CEILING_MS;
  process.env.CHECKS_WAIT_CEILING_MS = "0";
  try {
    startWorkflow(issueId);
    await pump();
  } finally {
    if (prev === undefined) delete process.env.CHECKS_WAIT_CEILING_MS;
    else process.env.CHECKS_WAIT_CEILING_MS = prev;
  }
  await recoverStrandedOperatorRounds();
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const round = getOperatorRoundForIssue(issueId)!;
  assert.equal(round.outcome, "needs_human");
  const actions = listHumanActionsForIssue(issueId);
  assert.equal(actions.length, 1);
  assert.equal(round.holdReason, actions[0]!.reason);
  const events = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "operator_round.held");
  assert.equal(events.length, 1);
  assert.equal(JSON.parse(events[0]!.payloadJson!).reason, round.holdReason);
  assert.deepEqual(h.merges, []);
});

// --- NOT-1008: one corrected-report re-ask, through the coordinator -----------------
// The pure fixtures in operator-round.test.ts classify the error; these drive the
// real applyCompletion lifecycle: the first malformed handoff reserves the single
// re-ask (persisted on the round), enqueues exactly one more operator item, opens
// no human action, and the second report alone decides proceed vs hold.

const missingDispositionReport = (headSha: string): OpReport => ({
  ...mixedReport(headSha),
  findings: [
    { fingerprint: "regression", blocking: true, rationale: "Reproduced with the AC1 test; fixed." },
    (mixedReport(headSha).findings as Array<Record<string, unknown>>)[1],
  ],
});

const duplicateFingerprintReport = (headSha: string): OpReport => {
  const findings = mixedReport(headSha).findings as Array<Record<string, unknown>>;
  return { ...mixedReport(headSha), findings: [findings[0], findings[1], findings[1]] };
};

function operatorItemsOf(issueId: string) {
  return listWorkItemsForIssue(issueId).filter((w) => JSON.parse(w.payloadJson ?? "{}").operatorRound);
}

test("NOT-1008: a first malformed report reserves one persisted re-ask with no human action, and a valid corrected report on the same head proceeds", async () => {
  const h = installOperatorHarness();
  const issueId = newOperatorIssue();
  const seenAtReask: Array<{
    attempts: number;
    validatedHeadSha: string | null;
    humans: number;
    operatorItems: number;
    status: string;
  }> = [];
  registerDeveloper(h, (n) => {
    if (n === 1) return opHandoff("head2", missingDispositionReport("head2"));
    // The re-ask session starts only after the first handoff applied: the spend
    // and the pinned head must already be persisted on the round record.
    const round = getOperatorRoundForIssue(issueId)!;
    seenAtReask.push({
      attempts: round.reportReaskAttempts,
      validatedHeadSha: round.validatedHeadSha,
      humans: listHumanActionsForIssue(issueId).length,
      operatorItems: operatorItemsOf(issueId).length,
      status: getIssue(issueId)!.status,
    });
    assert.match(round.reportReaskError ?? "", /findings\[0\]\.disposition/);
    assert.equal((round.reportReaskError ?? "").includes("Reproduced with the AC1 test"), false, "payload-free");
    return opHandoff("head2", mixedReport("head2"));
  });
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  startWorkflow(issueId);
  await pump();

  assert.deepEqual(seenAtReask, [
    { attempts: 1, validatedHeadSha: "head2", humans: 0, operatorItems: 2, status: "repairing" },
  ]);
  assert.equal(getIssue(issueId)!.status, "done");
  assert.deepEqual(h.merges, [{ expectedHeadSha: "head2" }], "merged once, on the pinned first head");
  assert.deepEqual(h.intakeCalls, ["polish"]);
  assert.equal(listHumanActionsForIssue(issueId).length, 0, "no human action for a corrected report");
  assert.equal(h.devPayloads.filter((p) => p.operatorRound).length, 2, "exactly one re-ask session");
  assert.equal(operatorItemsOf(issueId).length, 2);
  const round = getOperatorRoundForIssue(issueId)!;
  assert.equal(round.reportReaskAttempts, 1);
  assert.equal(round.validatedHeadSha, "head2");
  assert.equal(round.outcome, "merged");
  const started = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "operator_round.started");
  assert.equal(started.length, 2, "initial dispatch plus the one re-ask");
  const reaskEvent = JSON.parse(started[1]!.payloadJson!) as { reask?: boolean; validationError?: string };
  assert.equal(reaskEvent.reask, true);
  assert.match(reaskEvent.validationError ?? "", /findings\[0\]\.disposition/);
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === "operator_round.held").length,
    0
  );

  // A replayed/duplicate completion and a restart pass change nothing.
  const reaskItem = operatorItemsOf(issueId).at(-1)!;
  const dup = await applyCompletion(reaskItem.id, "stale-token", opHandoff("head2", mixedReport("head2")));
  assert.equal(dup.applied, false);
  await recoverStrandedOperatorRounds();
  assert.equal(h.merges.length, 1);
  assert.equal(listHumanActionsForIssue(issueId).length, 0);
  assert.equal(getOperatorRoundForIssue(issueId)!.reportReaskAttempts, 1);
});

test("NOT-1008: a still-invalid corrected report holds exactly once, saying the re-ask was already tried", async () => {
  const h = installOperatorHarness();
  const issueId = newOperatorIssue();
  const seenAtReask: Array<{ attempts: number; validatedHeadSha: string | null; humans: number }> = [];
  registerDeveloper(h, (n) => {
    if (n >= 2) {
      const round = getOperatorRoundForIssue(issueId)!;
      seenAtReask.push({
        attempts: round.reportReaskAttempts,
        validatedHeadSha: round.validatedHeadSha,
        humans: listHumanActionsForIssue(issueId).length,
      });
      assert.match(round.reportReaskError ?? "", /classified more than once/);
    }
    return opHandoff("head2", duplicateFingerprintReport("head2"));
  });
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  startWorkflow(issueId);
  await pump();

  assert.deepEqual(seenAtReask, [{ attempts: 1, validatedHeadSha: "head2", humans: 0 }], "one re-ask, no third session");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.deepEqual(h.merges, []);
  assert.deepEqual(h.intakeCalls, []);
  assert.equal(h.devPayloads.filter((p) => p.operatorRound).length, 2, "no second re-ask");
  assert.equal(operatorItemsOf(issueId).length, 2);
  const actions = listHumanActionsForIssue(issueId);
  assert.equal(actions.length, 1, "holds once");
  assert.match(actions[0]!.reason, /classified more than once/);
  assert.match(actions[0]!.reason, /re-ask for a corrected operator-round report was already tried once/);
  const round = getOperatorRoundForIssue(issueId)!;
  assert.equal(round.reportReaskAttempts, 1, "replay never re-asks twice");
  assert.equal(round.validatedHeadSha, "head2");
  assert.equal(round.outcome, "needs_human");
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === "operator_round.held").length,
    1
  );

  const reaskItem = operatorItemsOf(issueId).at(-1)!;
  const dup = await applyCompletion(reaskItem.id, "stale-token", opHandoff("head2", duplicateFingerprintReport("head2")));
  assert.equal(dup.applied, false);
  await recoverStrandedOperatorRounds();
  assert.equal(listHumanActionsForIssue(issueId).length, 1, "still exactly one hold after replay");
  assert.equal(operatorItemsOf(issueId).length, 2);
});

test("NOT-1008: a corrected report on a changed head holds — the first handoff head stays pinned, never merged", async () => {
  const h = installOperatorHarness();
  const issueId = newOperatorIssue();
  registerDeveloper(h, (n) => {
    if (n === 1) return opHandoff("head2", duplicateFingerprintReport("head2"));
    // The re-ask session made a new commit (or the branch advanced): it returns a
    // different verified head with an otherwise-valid report naming that head.
    const round = getOperatorRoundForIssue(issueId)!;
    assert.equal(round.validatedHeadSha, "head2", "first handoff head is pinned before the re-ask runs");
    assert.equal(round.reportReaskAttempts, 1);
    return opHandoff("head3", mixedReport("head3"));
  });
  registerEffectHandler("reviewer", async () => exhaustedVerdict());
  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.deepEqual(h.merges, [], "changes that were never part of the completed operator work must not merge");
  assert.deepEqual(h.intakeCalls, [], "nothing filed off the changed head");
  assert.equal(h.devPayloads.filter((p) => p.operatorRound).length, 2, "the changed head earns no further re-ask");
  const actions = listHumanActionsForIssue(issueId);
  assert.equal(actions.length, 1, "holds once");
  assert.match(actions[0]!.reason, /different head/);
  assert.match(actions[0]!.reason, /pinned/);
  assert.match(actions[0]!.reason, /head2/);
  const round = getOperatorRoundForIssue(issueId)!;
  assert.equal(round.validatedHeadSha, "head2", "the pinned head is never overwritten by the second handoff");
  assert.equal(round.reportReaskAttempts, 1);
  assert.equal(round.outcome, "needs_human");
  assert.equal(operatorItemsOf(issueId).length, 2);
});

test("Linear follow-up retries title assignment before storing the Dealer draft", async (t) => {
  const { realOperatorIntake } = await import("./operator-intake.js");
  const parent = getIssue(newOperatorIssue())!;
  const req = {
    parent: { ...parent, source: "linear" as const, externalId: "parent", externalLabel: "NOT-1245" },
    kind: "follow_up" as const,
    findingKey: "polish",
    idempotencyKey: crypto.randomUUID(),
    evidence: "Review",
    proposal: { title: "NOT-1245: Rename helper (follow-up of NOT-1245)", description: "", acceptanceCriteria: "" },
  };
  const expected = "NOT-1246: Rename helper (follow-up of NOT-1245)";
  const oldKey = process.env.LINEAR_API_KEY;
  process.env.LINEAR_API_KEY = "test";
  t.after(() => {
    if (oldKey === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = oldKey;
  });
  let creates = 0;
  let updates = 0;
  const child = { id: req.idempotencyKey, identifier: "NOT-1246", url: "https://linear.app/test", parent: { identifier: "NOT-1245" } };
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    const reply = (data: unknown) => Response.json({ data });
    if (query.includes("query Existing")) return reply({ issue: creates ? child : null });
    if (query.includes("query Parent")) return reply({ issue: { id: "parent", identifier: "NOT-1245", team: { id: "team" } } });
    if (query.includes("issueCreate")) {
      creates++;
      assert.equal(variables.input.title, "Rename helper");
      return reply({ issueCreate: { success: true, issue: child } });
    }
    // NOT-1562: createLinearChild now counts unarchived issues for headroom
    // before issueCreate. An empty workspace means no archiving is needed.
    if (query.includes("HeadroomIssues")) {
      return reply({ issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } });
    }
    if (query.includes("HeadroomIssue(") || query.includes("issueArchive")) {
      return reply({ issue: null, issueArchive: { success: true } });
    }
    assert.match(query, /issueUpdate/);
    assert.equal(variables.id, child.id);
    assert.equal(variables.title, expected);
    return reply({ issueUpdate: { success: ++updates > 1 } });
  });
  await assert.rejects(realOperatorIntake.file(req), /issueUpdate/);
  assert.ok(!getIssue(child.id));
  await realOperatorIntake.file(req);
  assert.equal(getIssue(child.id)!.title, expected);
  assert.equal(creates, 1);
  assert.equal(updates, 2);
});

// NOT-1562: at the operator-round level, a Linear parent follow-up whose first
// issueCreate answers USAGE_LIMIT_EXCEEDED is filed after one archive pass and
// one retry — the round merges with no policy_escalation human action. Uses the
// real intake (no fake) over a fake fetch, at a faked 245/250 workspace.
test("NOT-1562: operator round files a Linear follow-up after USAGE_LIMIT_EXCEEDED retry, with no human action", async (t) => {
  const h = installOperatorHarness();
  setOperatorIntakeForTests(null); // real intake over the fake fetch below
  const issueId = createIssue({
    title: "Operator me",
    acceptanceCriteria: "- [ ] AC1 works",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 1,
    maxInfraAttempts: 3,
    autoMerge: true,
    source: "linear",
    externalId: "parent-uuid",
    externalLabel: "NOT-1245",
    externalUrl: "https://linear.app/test/NOT-1245",
  }).id;
  registerDeveloper(h, () => opHandoff("head2", mixedReport("head2")));
  registerEffectHandler("reviewer", async () => exhaustedVerdict());

  const oldKey = process.env.LINEAR_API_KEY;
  process.env.LINEAR_API_KEY = "test";
  t.after(() => {
    if (oldKey === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = oldKey;
  });
  const now = Date.now();
  const day = 86_400_000;
  interface FakeLinIssue { id: string; identifier: string; stateType: string; completedAt: string | null; archivedAt: string | null }
  const linIssues: FakeLinIssue[] = [];
  const oldIdentifiers: string[] = [];
  for (let i = 0; i < 30; i++) {
    const identifier = `NOT-${101 + i}`;
    oldIdentifiers.push(identifier);
    linIssues.push({ id: `lin-${identifier}`, identifier, stateType: "completed", completedAt: new Date(now - (10 - i * 0.2) * day).toISOString(), archivedAt: null });
  }
  for (let i = 0; i < 215; i++) {
    linIssues.push({ id: `lin-filler-${i}`, identifier: `NOT-${1001 + i}`, stateType: "completed", completedAt: new Date(now - day).toISOString(), archivedAt: null });
  }
  const archiveCalls: string[] = [];
  let createCalls = 0;
  const toLinNode = (i: FakeLinIssue) => ({
    id: i.id, identifier: i.identifier, archivedAt: i.archivedAt, completedAt: i.completedAt, canceledAt: null,
    state: { name: i.stateType, type: i.stateType }, children: { nodes: [] },
  });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables?: Record<string, unknown> };
    const reply = (data: unknown) => Response.json({ data });
    if (query.includes("HeadroomIssues")) {
      const unarchived = linIssues.filter((i) => !i.archivedAt);
      const first = Number(variables?.first ?? 100);
      const offset = variables?.after ? Number(variables.after) : 0;
      return reply({
        issues: {
          nodes: unarchived.slice(offset, offset + first).map(toLinNode),
          pageInfo: { hasNextPage: offset + first < unarchived.length, endCursor: String(offset + first) },
        },
      });
    }
    if (query.includes("HeadroomIssue(")) {
      const found = linIssues.find((i) => i.id === String(variables?.id));
      return reply({ issue: found ? toLinNode(found) : null });
    }
    if (query.includes("issueArchive")) {
      const found = linIssues.find((i) => i.id === String(variables?.id))!;
      found.archivedAt = new Date().toISOString();
      archiveCalls.push(found.identifier);
      return reply({ issueArchive: { success: true, issue: { id: found.id, identifier: found.identifier } } });
    }
    if (query.includes("query Existing")) return reply({ issue: null });
    if (query.includes("query Parent")) return reply({ issue: { id: "parent-uuid", identifier: "NOT-1245", team: { id: "team" } } });
    if (query.includes("issueCreate")) {
      createCalls += 1;
      if (createCalls === 1) {
        return Response.json({ errors: [{ message: "USAGE_LIMIT_EXCEEDED: workspace issue limit reached", extensions: { code: "USAGE_LIMIT_EXCEEDED" } }] });
      }
      const input = variables?.input as { id: string };
      return reply({ issueCreate: { success: true, issue: { id: input.id, identifier: "NOT-1246", url: "https://linear.app/test/NOT-1246", parent: { identifier: "NOT-1245" } } } });
    }
    if (query.includes("issueUpdate")) return reply({ issueUpdate: { success: true } });
    return Response.json({}, { status: 404 });
  });

  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "done", JSON.stringify(listHumanActionsForIssue(issueId).map((a) => a.reason)));
  assert.equal(listHumanActionsForIssue(issueId).length, 0, "no policy_escalation human action");
  const summary = operatorRoundSummary(issueId)!;
  assert.equal(summary.outcome, "merged");
  assert.equal(summary.followUpIds.length, 1, "the follow-up was filed (after the retry)");
  assert.equal(getIssue(summary.followUpIds[0]!)!.externalLabel, "NOT-1246");
  assert.deepEqual(archiveCalls, oldIdentifiers.slice(0, 15), "oldest >3-day completed issues archived first");
  assert.equal(createCalls, 2, "exactly one retry after USAGE_LIMIT_EXCEEDED");
});

// NOT-1302 golden: a leased Runner job behind the flag. Queued at the Runner the
// attempt waits without a timeout even though its local pid evidence is dead;
// a restart resumes the stream from the persisted cursor (no resubmit, no
// replay) and resolves once after the coordinator imports the verified fenced
// ref. The cross-session path is exercised for real: recoverCoordinator carries
// job id + durable cursor + prior transcript into the requeue payload, a
// successor session adopts the job from that cursor (never seq 0) with its
// base at the reused branch tip, and imports under the job's fence. A lost
// Runner lease recovers exactly once through Dealer policy, and cancellation
// reaches the Runner. The coordinator keeps branch/PR authority: the worker
// pushes only the temporary ref, the import advances the real branch.
test("NOT-1302: remote Runner job queues without timeout as dead pid, restart resumes from cursor, imports verified ref once; lost recovers once; cancel reaches Runner", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const git = async (cwd: string, args: string[]) =>
    (await run("git", args, { cwd, encoding: "utf8" })).stdout.trim();
  // Non-literal specifier + catch: against the pre-feature base the
  // runner-spawn module does not exist, and this fixture must fail on the
  // behavioral probe below — never on an import/module-resolution error.
  const runnerSpawnSpecifier = "./runner-spawn.js";
  const runnerSpawnModule = (await import(runnerSpawnSpecifier).catch(() => null)) as unknown as {
    createRemoteSpawn?: (client: RunnerJobClient, opts?: { pollIntervalMs?: number }) => DeveloperSpawn;
    developerSpawnDispatcher?: DeveloperSpawn;
    importSpawnedRunnerRef?: (...args: never[]) => Promise<never>;
    isRemoteRunnerEnabled?: (env?: NodeJS.ProcessEnv) => boolean;
    persistRunnerState?: (sessionId: string, patch: { jobId?: string; cursor?: number; state?: RunnerJobStatus }) => void;
    setRunnerJobClientForTests?: (client: RunnerJobClient | null) => void;
    getRunnerJobClient?: () => RunnerJobClient & { localStandalone?: boolean };
    runnerCliJobClient?: RunnerJobClient;
    resolveRunnerBaseSha?: (tipSha: string | null, fallbackSha: string | null) => string | null;
    RunnerTransientError?: new (message: string) => Error;
  } | null;
  if (!runnerSpawnModule?.createRemoteSpawn) {
    // Pre-feature behavior probe (base APIs only): a leased attempt whose
    // Runner job is queued, with dead local pid evidence, must be held —
    // not reclaimed as a dead pid — and its durable cursor must ride the
    // recovery requeue so a restart resumes instead of refetching.
    const probeProblems: string[] = [];
    const { mergeSessionMetadata, recordSessionProcess } = await import("../repository/worker-sessions.js");
    const probeIssueId = newIssue();
    startWorkflow(probeIssueId);
    const probeItem = listWorkItemsForIssue(probeIssueId)[0]!;
    const probeClaim = claimWorkItem("not1302-probe", { leaseMs: 60_000 })!;
    const probeSession = createWorkerSession({
      issueId: probeIssueId,
      role: "developer",
      round: 1,
      agentId: BUILTIN_AGENT_CLAUDE_ID,
      runtime: null,
    });
    startSession(probeSession.id);
    if (!bindWorkItemSession(probeItem.id, probeSession.id, probeClaim.leaseToken!)) {
      probeProblems.push("probe setup: could not bind the leased probe session");
    }
    recordSessionProcess(probeSession.id, 999999, "deadhost:999999:deadbeef", "some start");
    mergeSessionMetadata(probeSession.id, { runnerJobId: "dealer:probe", runnerCursor: 2, runnerState: "queued" });
    if ((getWorkerSession(probeSession.id) as unknown as { queuedAtRunner?: string | null }).queuedAtRunner === undefined) {
      probeProblems.push("worker session state exposes no queuedAtRunner, so queued-at-runner capacity waits are invisible");
    }
    getDb()
      .prepare("UPDATE work_items SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), probeItem.id);
    const probeRecovery = await recoverCoordinator({ now: Date.now() + 120_000 });
    if (!probeRecovery.heldAlive.includes(probeItem.id)) {
      probeProblems.push("queued remote lease with dead local pid was reclaimed instead of held — a capacity wait times out as a dead pid");
    }
    const probePayload = JSON.parse(getWorkItem(probeItem.id)?.payloadJson ?? "{}") as {
      runnerResume?: { jobId?: string; cursor?: number } | null;
    };
    if (probePayload.runnerResume?.jobId !== "dealer:probe" || probePayload.runnerResume?.cursor !== 2) {
      probeProblems.push(
        `recovery requeue carries no durable runner cursor (runnerResume=${JSON.stringify(probePayload.runnerResume ?? null)}), so a restart cannot resume the stream`
      );
    }
    probeProblems.push("cancellation cannot reach a Runner job: no flag-gated dispatch forwards the abort signal to a Runner cancel");
    assert.deepEqual(probeProblems, [], `NOT-1302 pre-fix behavior: ${probeProblems.join("; ")}`);
  }
  const createRemoteSpawn = runnerSpawnModule!.createRemoteSpawn!;
  const developerSpawnDispatcher: DeveloperSpawn = runnerSpawnModule!.developerSpawnDispatcher!;
  const importSpawnedRunnerRef = runnerSpawnModule!.importSpawnedRunnerRef! as unknown as (opts: {
    checkout: unknown;
    spawned: DeveloperSpawnResult;
    issueId: string;
    sessionId: string;
    realBranch: string;
    worktreePath?: string;
    remote?: string;
  }) => Promise<{ ok: true; sha: string; ref: string; cleanupError: string | null } | { ok: false; reason: string }>;
  const isRemoteRunnerEnabled = runnerSpawnModule!.isRemoteRunnerEnabled!;
  const persistRunnerState = runnerSpawnModule!.persistRunnerState!;
  const setRunnerJobClientForTests = runnerSpawnModule!.setRunnerJobClientForTests!;
  const resolveRunnerBaseSha = runnerSpawnModule!.resolveRunnerBaseSha;
  const RunnerTransientErrorCtor = runnerSpawnModule!.RunnerTransientError;
  // The `runner` outcome rides on the spawn result only for remote jobs;
  // read it through a cast so this fixture compiles against a spawn result
  // without the field (pre-feature base) and fails behaviorally instead.
  const runnerOf = (spawned: DeveloperSpawnResult) =>
    (spawned as DeveloperSpawnResult & {
      runner?: { jobId: string; ref: string | null; headSha: string | null; baseSha: string | null; lost?: boolean; cancelled?: boolean };
    }).runner;
  const { recordSessionProcess } = await import("../repository/worker-sessions.js");
  const { inspectWorkerProcess } = await import("./process-liveness.js");
  const { roleCeiling } = await import("@agent-dealer/shared");

  interface FakeJob {
    job: RunnerJobV1;
    status: RunnerJobStatus;
    events: { seq: number; chunk: string }[];
    result: RunnerJobView["result"];
  }
  class FakeRunner implements RunnerJobClient {
    jobs = new Map<string, FakeJob>();
    submits: RunnerJobV1[] = [];
    cancels: string[] = [];
    gets: { jobId: string; cursor: number }[] = [];
    failNextGet = false;
    /** Job ids whose first submit response is "lost" after acceptance. */
    dropSubmitResponseFor = new Set<string>();
    /** Whether the session row already carried the job id at dispatch time. */
    jobIdPersistedAtSubmit = new Map<string, boolean>();
    async submit(job: RunnerJobV1): Promise<RunnerJobView> {
      this.submits.push(job);
      try {
        const meta = JSON.parse(getWorkerSession(job.attemptId)?.metadataJson ?? "{}") as { runnerJobId?: string };
        this.jobIdPersistedAtSubmit.set(job.jobId, meta.runnerJobId === job.jobId);
      } catch {
        this.jobIdPersistedAtSubmit.set(job.jobId, false);
      }
      const existing = this.jobs.get(job.jobId);
      if (existing) return this.view(existing, 0);
      const created: FakeJob = { job, status: "queued", events: [], result: null };
      this.jobs.set(job.jobId, created);
      if (this.dropSubmitResponseFor.has(job.jobId)) {
        this.dropSubmitResponseFor.delete(job.jobId);
        throw new (RunnerTransientErrorCtor ?? Error)(
          "runner accepted the job but the submit response was lost (simulated crash)"
        );
      }
      return this.view(created, 0);
    }
    async get(jobId: string, cursor: number): Promise<RunnerJobView> {
      this.gets.push({ jobId, cursor });
      if (this.failNextGet) {
        this.failNextGet = false;
        throw new Error("runner connection reset (simulated restart)");
      }
      const job = this.jobs.get(jobId);
      if (!job) throw new Error(`unknown runner job ${jobId}`);
      return this.view(job, cursor);
    }
    async cancel(jobId: string): Promise<void> {
      this.cancels.push(jobId);
      const job = this.jobs.get(jobId);
      if (job && job.status === "queued") job.status = "cancelled";
    }
    view(job: FakeJob, cursor: number): RunnerJobView {
      const events = job.events.filter((e) => e.seq > cursor);
      return {
        jobId: job.job.jobId,
        status: job.status,
        cursor: events.length ? events[events.length - 1]!.seq : cursor,
        events,
        queuedAtRunner: job.status === "queued" ? new Date().toISOString() : null,
        result: job.result,
        error: null,
      };
    }
    emit(jobId: string, chunk: string): void {
      const job = this.jobs.get(jobId)!;
      job.events.push({ seq: job.events.length + 1, chunk });
    }
  }

  // Disposable worker + coordinator checkout over one local bare remote.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1302-"));
  const bare = path.join(root, "remote.git");
  await git(root, ["init", "--bare", "-b", "main", bare]);
  const seed = path.join(root, "seed");
  await git(root, ["clone", bare, seed]);
  await git(seed, ["config", "user.email", "t@example.com"]);
  await git(seed, ["config", "user.name", "T"]);
  fs.writeFileSync(path.join(seed, "a.txt"), "base\n");
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "base"]);
  await git(seed, ["push", "origin", "HEAD:main"]);
  const baseSha = await git(seed, ["rev-parse", "HEAD"]);
  const managed = path.join(root, "managed");
  await git(root, ["clone", bare, managed]);
  await git(managed, ["config", "user.email", "t@example.com"]);
  await git(managed, ["config", "user.name", "T"]);
  const worker = path.join(root, "worker");
  await git(root, ["clone", bare, worker]);
  await git(worker, ["config", "user.email", "t@example.com"]);
  await git(worker, ["config", "user.name", "T"]);
  fs.writeFileSync(path.join(worker, "a.txt"), "work\n");
  await git(worker, ["add", "."]);
  await git(worker, ["commit", "-m", "worker work"]);
  const headSha = await git(worker, ["rev-parse", "HEAD"]);
  const checkout = { kind: "legacy_local" as const, repoPath: managed, identity: null };
  const realBranch = "issue-1302";

  const fake = new FakeRunner();
  setRunnerJobClientForTests(fake);
  const remoteSpawn = createRemoteSpawn(fake, { pollIntervalMs: 2 });
  const waitFor = async (cond: () => boolean, label: string, timeoutMs = 1500): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  const prevFlag = process.env.AGENT_DEALER_RUNNER_ENABLED;
  process.env.AGENT_DEALER_RUNNER_ENABLED = "1";
  try {
    assert.equal(isRemoteRunnerEnabled({}), false, "remote access stays off by default");
    assert.equal(isRemoteRunnerEnabled({ AGENT_DEALER_RUNNER_ENABLED: "1" }), true);

    const issueId = newIssue();
    let firstSpawnError: unknown = null;
    let importedSha = headSha;
    let devInvocations = 0;
    registerEffectHandler("developer", async (ctx) => {
      // Fail fast instead of hanging the suite on an unexpected retry: a
      // second invocation would submit a fresh job nobody drives to terminal.
      if (++devInvocations > 1) return { kind: "session_failed" as const, reason: "unexpected retry in NOT-1302 golden" };
      const sessionId = ctx.workItem.workerSessionId!;
      const input = {
        sessionId,
        runtime: "claude_code" as const,
        policy: roleCeiling("developer"),
        model: "m-test",
        role: "developer" as const,
        issueId,
        repo: "acme/app",
        baseSha,
        realBranch,
        prompt: "do the work",
        cwd: worker,
        timeoutMs: 60_000,
        logPath: path.join(root, `${sessionId}.ndjson`),
        signal: ctx.signal,
        jobProfile: "edit" as const,
      };
      let spawned;
      try {
        spawned = await remoteSpawn(input);
      } catch (err) {
        // Simulated coordinator restart: re-enter the spawn for the same session;
        // the persisted job id + cursor must resume, never resubmit or replay.
        firstSpawnError = err;
        spawned = await remoteSpawn(input);
      }
      if (runnerOf(spawned)?.lost) return { kind: "session_failed" as const, reason: "runner job lost" };
      if (spawned.exitCode !== 0) return { kind: "session_failed" as const, reason: "runner job failed" };
      const imported = await importSpawnedRunnerRef({ checkout, spawned, issueId, sessionId, realBranch });
      assert.equal(imported.ok, true, imported.ok ? "" : imported.reason);
      importedSha = imported.ok ? imported.sha : headSha;
      // Crash-after-cleanup restart: the temp ref is already deleted and the
      // real branch already sits at the verified head — a successor's
      // re-import must recognize the durable advance and succeed
      // idempotently, never reject the now-absent ref.
      const reimported = await importSpawnedRunnerRef({ checkout, spawned, issueId, sessionId, realBranch });
      assert.equal(
        reimported.ok,
        true,
        reimported.ok ? "" : `re-import after cleanup rejected: ${reimported.reason}`
      );
      return cleanHandoff(importedSha);
    });
    registerEffectHandler("reviewer", async () => ({
      kind: "verdict" as const,
      result: ReviewerResult.parse({
        verdict: "approved",
        baseSha: "base1",
        headSha: importedSha,
        acceptanceCriteriaAssessment: "ok",
        evidenceAssessment: "ok",
        findings: [],
        risks: [],
      }),
    }));
    startWorkflow(issueId);
    await runCoordinatorTick({ leaseOwner: "not1302" });

    await waitFor(() => fake.submits.length === 1, "runner submit", 5000);
    const job = fake.submits[0]!;
    assert.equal(job.version, 1);
    assert.equal(job.repo, "acme/app", "credentials are restricted to the attempt repo");
    assert.equal(job.runtime, "claude_code");
    assert.equal(job.jobProfile, "edit");
    assert.match(job.ref, /^refs\/heads\/runner\//);
    assert.equal((job as unknown as Record<string, unknown>).deckGrant, undefined, "no local bearer is sent to the Runner");
    const devItem = listWorkItemsForIssue(issueId).find((w) => w.kind === "developer")!;
    const sessionId = devItem.workerSessionId!;
    const queuedSession = getWorkerSession(sessionId)!;
    assert.ok(
      (queuedSession as unknown as { queuedAtRunner?: string | null }).queuedAtRunner,
      "queued_at_runner is exposed on session state"
    );
    await waitFor(() => {
      const s = getWorkerSession(sessionId)!;
      return (s as unknown as { queuedAtRunner?: string | null }).queuedAtRunner != null;
    }, "queued_at_runner persisted");

    // Dead local pid evidence (another host, no corroboration) must not time the
    // attempt out while the Runner still holds it queued.
    const deadOwner = "deadhost:999999:deadbeef";
    assert.equal(inspectWorkerProcess(999999, deadOwner, "some start").verdict, "unknown");
    recordSessionProcess(sessionId, 999999, deadOwner, "some start");
    getDb()
      .prepare("UPDATE work_items SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), devItem.id);
    const held = await recoverCoordinator({ now: Date.now() + 120_000 });
    assert.ok(held.heldAlive.includes(devItem.id), "queued remote lease is held, not reclaimed as a dead pid");
    assert.equal(getWorkItem(devItem.id)!.status, "leased");
    assert.equal(getWorkerSession(sessionId)!.status, "running");

    const fakeJob = fake.jobs.get(job.jobId)!;
    fakeJob.status = "running";
    fake.emit(job.jobId, "chunk-1\n");
    fake.emit(job.jobId, "chunk-2\n");
    await waitFor(() => {
      const meta = JSON.parse(getWorkerSession(sessionId)!.metadataJson ?? "{}") as { runnerCursor?: number };
      return meta.runnerCursor === 2;
    }, "stream cursor persisted at 2");
    fake.failNextGet = true;
    fake.emit(job.jobId, "chunk-3\n");
    // Push BEFORE flipping to succeeded: the resumed spawn may poll ahead of
    // this await, and the import must only ever observe a landed ref.
    await git(worker, ["push", "origin", `HEAD:${job.ref}`]);
    fakeJob.status = "succeeded";
    fakeJob.result = { ref: job.ref, headSha, baseSha, exitCode: 0 };
    await drainCoordinator();
    await pump();

    assert.ok(firstSpawnError instanceof Error, "first spawn was interrupted by the simulated restart");
    assert.equal(fake.submits.length, 1, "restart resumes the same job instead of resubmitting");
    assert.ok(fake.gets.some((g) => g.cursor === 2), "resume polls from the persisted cursor");
    const logText = fs.readFileSync(path.join(root, `${sessionId}.ndjson`), "utf8");
    assert.equal((logText.match(/chunk-1/g) ?? []).length, 1, "streamed chunks are never replayed after resume");
    assert.match(logText, /chunk-3/);
    assert.equal(getIssue(issueId)!.status, "final_review");
    assert.equal(
      listWorkItemsForIssue(issueId).filter((w) => w.kind === "reviewer").length,
      1,
      "the imported ref resolves the attempt exactly once"
    );
    assert.equal(await git(managed, ["rev-parse", `refs/heads/${realBranch}`]), headSha);
    assert.equal(await git(managed, ["ls-remote", "origin", job.ref]).catch(() => ""), "", "temporary ref is cleaned after durable import");

    // Cross-session recovery (the real restart path): a predecessor session's
    // succeeded job is carried by recoverCoordinator into the requeue payload;
    // a SUCCESSOR session adopts it from the durable cursor — no refetch from
    // seq 0, transcript seeded from the predecessor log, import resolves once
    // under the job's fence. The job base is the reused branch tip A2 (above
    // base B), never the merge base, so the import fast-forwards A2 -> C2.
    {
      const problems: string[] = [];
      const { patchRunningSession } = await import("../repository/worker-sessions.js");
      const retryBranch = "issue-1302-retry";
      await git(managed, ["checkout", "-q", "-b", retryBranch, headSha]);
      fs.writeFileSync(path.join(managed, "a2.txt"), "a2\n");
      await git(managed, ["add", "."]);
      await git(managed, ["commit", "-q", "-m", "attempt A2"]);
      const a2Sha = await git(managed, ["rev-parse", "HEAD"]);
      await git(managed, ["push", "-q", "origin", retryBranch]);
      await git(managed, ["checkout", "-q", "main"]);
      const worker2 = path.join(root, "worker2");
      await git(root, ["clone", "-q", bare, worker2]);
      await git(worker2, ["config", "user.email", "t@example.com"]);
      await git(worker2, ["config", "user.name", "T"]);
      await git(worker2, ["checkout", "-q", retryBranch]);
      fs.writeFileSync(path.join(worker2, "c2.txt"), "c2\n");
      await git(worker2, ["add", "."]);
      await git(worker2, ["commit", "-q", "-m", "attempt C2"]);
      const c2Sha = await git(worker2, ["rev-parse", "HEAD"]);
      const mergeBaseSha = await git(worker2, ["merge-base", "origin/main", "HEAD"]);

      const issue2 = newIssue();
      startWorkflow(issue2);
      const item2 = listWorkItemsForIssue(issue2)[0]!;
      const claim2 = claimWorkItem("not1302-retry", { leaseMs: 60_000 })!;
      const predSession = createWorkerSession({
        issueId: issue2,
        role: "developer",
        round: 1,
        agentId: BUILTIN_AGENT_CLAUDE_ID,
        runtime: null,
      });
      startSession(predSession.id);
      assert.equal(bindWorkItemSession(item2.id, predSession.id, claim2.leaseToken!), true);
      const predLog = path.join(root, `${predSession.id}.ndjson`);
      patchRunningSession(predSession.id, { logPath: predLog });
      const resolvedBase =
        typeof resolveRunnerBaseSha === "function" ? resolveRunnerBaseSha(a2Sha, mergeBaseSha) : null;
      if (resolvedBase !== a2Sha) {
        problems.push(
          `runner base must be current branch tip ${a2Sha}, got ${resolvedBase} (merge base ${mergeBaseSha})`
        );
      }
      const predInput = {
        sessionId: predSession.id,
        runtime: "claude_code" as const,
        policy: roleCeiling("developer"),
        model: "m-test",
        role: "developer" as const,
        issueId: issue2,
        repo: "acme/app",
        baseSha: resolvedBase ?? a2Sha,
        realBranch: retryBranch,
        prompt: "retry work",
        cwd: worker2,
        timeoutMs: 60_000,
        logPath: predLog,
        jobProfile: "edit" as const,
      };
      const predSpawn = remoteSpawn(predInput);
      await waitFor(() => fake.submits.some((j) => j.jobId === `dealer:${predSession.id}`), "predecessor submit", 5000);
      const predJobId = `dealer:${predSession.id}`;
      const predFake = fake.jobs.get(predJobId)!;
      predFake.status = "running";
      fake.emit(predJobId, "chunk-1\n");
      fake.emit(predJobId, "chunk-2\n");
      await waitFor(() => {
        const meta = JSON.parse(getWorkerSession(predSession.id)!.metadataJson ?? "{}") as { runnerCursor?: number };
        return meta.runnerCursor === 2;
      }, "predecessor cursor persisted at 2");
      await git(worker2, ["push", "-q", "origin", `HEAD:${predFake.job.ref}`]);
      predFake.status = "succeeded";
      predFake.result = { ref: predFake.job.ref, headSha: c2Sha, baseSha: a2Sha, exitCode: 0 };
      const predDone = await predSpawn;
      if (predDone.exitCode !== 0) problems.push(`predecessor spawn exit ${predDone.exitCode}`);

      getDb()
        .prepare("UPDATE work_items SET lease_expires_at = ? WHERE id = ?")
        .run(new Date(Date.now() - 1000).toISOString(), item2.id);
      const rec = await recoverCoordinator({ now: Date.now() + 120_000 });
      if (!(rec.reclaimed.includes(item2.id) || rec.deadLettered.includes(item2.id))) {
        problems.push("recovery did not reclaim the crashed predecessor item");
      }
      const payload2 = JSON.parse(getWorkItem(item2.id)?.payloadJson ?? "{}") as {
        runnerResume?: { jobId?: string; cursor?: number; priorLogPath?: string | null; sawQueued?: boolean };
      };
      if (payload2.runnerResume?.jobId !== predJobId) {
        problems.push(`recovery payload runnerResume.jobId=${payload2.runnerResume?.jobId}, want ${predJobId}`);
      }
      // NOT-1308 repair: the predecessor queued at the Runner (FakeRunner
      // submits queued), so recovery must carry that durable queue evidence
      // to the successor — otherwise a successor whose first poll is already
      // terminal never emits the replayable runner.started transition.
      if (payload2.runnerResume?.sawQueued !== true) {
        problems.push(`recovery payload runnerResume.sawQueued=${payload2.runnerResume?.sawQueued}, want true (predecessor queued at the Runner)`);
      }
      if (payload2.runnerResume?.cursor !== 2) {
        problems.push(`recovery payload runnerResume.cursor=${payload2.runnerResume?.cursor}, want durable cursor 2`);
      }
      if (payload2.runnerResume?.priorLogPath !== predLog) {
        problems.push(`recovery payload runnerResume.priorLogPath=${payload2.runnerResume?.priorLogPath}, want ${predLog}`);
      }

      const succSession = createWorkerSession({
        issueId: issue2,
        role: "developer",
        round: 1,
        agentId: BUILTIN_AGENT_CLAUDE_ID,
        runtime: null,
      });
      startSession(succSession.id);
      const succLog = path.join(root, `${succSession.id}.ndjson`);
      fake.emit(predJobId, "chunk-3\n");
      const getsBefore = fake.gets.length;
      // Left unannotated (inferred) so the fixture still compiles against a
      // spawn input without the runner resume fields (pre-fix they are
      // simply ignored and the cursor assertions below fail behaviorally).
      const succInput = {
        sessionId: succSession.id,
        runtime: "claude_code" as const,
        policy: roleCeiling("developer"),
        model: "m-test",
        role: "developer" as const,
        issueId: issue2,
        repo: "acme/app",
        baseSha: a2Sha,
        realBranch: retryBranch,
        prompt: "retry work",
        cwd: worker2,
        timeoutMs: 60_000,
        logPath: succLog,
        jobProfile: "edit" as const,
        runnerJobId: payload2.runnerResume?.jobId ?? predJobId,
        runnerCursor: payload2.runnerResume?.cursor ?? 2,
        runnerPriorLogPath: payload2.runnerResume?.priorLogPath ?? predLog,
        runnerSawQueued: payload2.runnerResume?.sawQueued ?? null,
      };
      const succSpawned = await remoteSpawn(succInput);
      const succGets = fake.gets.slice(getsBefore);
      if (succGets.length === 0 || succGets.some((g) => g.cursor < 2)) {
        problems.push(
          `successor refetched stream from cursor ${succGets.length ? Math.min(...succGets.map((g) => g.cursor)) : "none"} instead of resuming at durable cursor 2`
        );
      }
      if (succSpawned.exitCode !== 0) problems.push(`successor spawn exit ${succSpawned.exitCode}`);
      if (runnerOf(succSpawned)?.headSha !== c2Sha) {
        problems.push(`successor head ${runnerOf(succSpawned)?.headSha}, want ${c2Sha}`);
      }
      const succLogText = fs.existsSync(succLog) ? fs.readFileSync(succLog, "utf8") : "";
      for (const chunk of ["chunk-1", "chunk-2", "chunk-3"]) {
        if ((succLogText.match(new RegExp(chunk, "g")) ?? []).length !== 1) {
          problems.push(`successor transcript must contain ${chunk} exactly once, got ${JSON.stringify(succLogText)}`);
        }
      }
      const imported2 = await importSpawnedRunnerRef({
        checkout,
        spawned: succSpawned,
        issueId: issue2,
        sessionId: succSession.id,
        realBranch: retryBranch,
      });
      if (!imported2.ok) {
        problems.push(`successor import rejected: ${imported2.reason}`);
      } else {
        const localTip = await git(managed, ["rev-parse", `refs/heads/${retryBranch}`]);
        if (localTip !== c2Sha) problems.push(`retry branch did not fast-forward A2 -> C2 on successor import (tip ${localTip})`);
      }
      // Second crash of the successor: recovery keeps re-carrying the
      // predecessor cursor (2) in the payload, but the successor already
      // persisted a newer durable cursor (3, after chunk-3). Re-entry with
      // that stale carried cursor must resume at the persisted 3 — never
      // regress to 2 and replay chunk-3.
      fake.emit(predJobId, "chunk-4\n");
      const getsBeforeSecond = fake.gets.length;
      const secondInput = {
        ...succInput,
        runnerCursor: payload2.runnerResume?.cursor ?? 2,
      };
      const secondSpawned = await remoteSpawn(secondInput);
      const secondGets = fake.gets.slice(getsBeforeSecond);
      if (secondGets.length === 0 || secondGets.some((g) => g.cursor < 3)) {
        problems.push(
          `second restart regressed cursor: polls from ${secondGets.length ? Math.min(...secondGets.map((g) => g.cursor)) : "none"} instead of durable successor cursor 3`
        );
      }
      if (secondSpawned.exitCode !== 0) problems.push(`second-restart spawn exit ${secondSpawned.exitCode}`);
      const secondLogText = fs.existsSync(succLog) ? fs.readFileSync(succLog, "utf8") : "";
      for (const chunk of ["chunk-3", "chunk-4"]) {
        if ((secondLogText.match(new RegExp(chunk, "g")) ?? []).length !== 1) {
          problems.push(`second restart must contain ${chunk} exactly once, got ${JSON.stringify(secondLogText)}`);
        }
      }
      assert.deepEqual(problems, [], `cross-session recovery: ${problems.join("; ")}`);
      // The requeued item is spent (successor adopted + imported above);
      // remove it so the lost-lease phase's global claim sees only its item.
      getDb().prepare("DELETE FROM work_items WHERE id = ?").run(item2.id);
    }

    // Lost Runner lease: exactly one fenced recovery decision, via Dealer policy.
    const lostIssueId = newIssue();
    startWorkflow(lostIssueId);
    const lostItem = listWorkItemsForIssue(lostIssueId)[0]!;
    const lostClaim = claimWorkItem("not1302-lost", { leaseMs: 60_000 })!;
    const lostSession = createWorkerSession({
      issueId: lostIssueId,
      role: "developer",
      round: 1,
      agentId: BUILTIN_AGENT_CLAUDE_ID,
      runtime: null,
    });
    startSession(lostSession.id);
    assert.equal(bindWorkItemSession(lostItem.id, lostSession.id, lostClaim.leaseToken!), true);
    persistRunnerState(lostSession.id, { jobId: "dealer:lost", cursor: 0, state: "running" });
    const lostFake = fake.jobs.get("dealer:lost");
    assert.equal(lostFake, undefined);
    fake.jobs.set("dealer:lost", {
      job: { ...job, jobId: "dealer:lost" },
      status: "lost",
      events: [],
      result: null,
    });
    const infraBefore = getIssue(lostIssueId)!.infraAttempts;
    getDb()
      .prepare("UPDATE work_items SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), lostItem.id);
    const lostNow = Date.now() + 120_000;
    const firstRecovery = await recoverCoordinator({ now: lostNow });
    assert.ok(firstRecovery.reclaimed.includes(lostItem.id) || firstRecovery.deadLettered.includes(lostItem.id));
    assert.equal(getIssue(lostIssueId)!.infraAttempts, infraBefore + 1, "lost lease spends infra budget exactly once");
    const secondRecovery = await recoverCoordinator({ now: lostNow + 120_000 });
    assert.equal(secondRecovery.reclaimed.includes(lostItem.id), false);
    assert.equal(secondRecovery.deadLettered.includes(lostItem.id), false);
    assert.equal(getIssue(lostIssueId)!.infraAttempts, infraBefore + 1, "second recovery pass is a no-op");

    // Cancellation reaches the Runner; reviewer/operator jobs carry their profiles.
    const submitsBeforeCancel = fake.submits.length;
    const cancelController = new AbortController();
    const cancelInput = {
      sessionId: "11111111-1111-4111-8111-111111111111",
      runtime: "claude_code" as const,
      policy: roleCeiling("developer"),
      model: "m-test",
      role: "operator" as const,
      issueId,
      repo: "acme/app",
      baseSha,
      prompt: "operate",
      cwd: worker,
      timeoutMs: 60_000,
      logPath: path.join(root, "cancel.ndjson"),
      signal: cancelController.signal,
      jobProfile: "edit" as const,
    };
    const cancelSpawn = remoteSpawn(cancelInput);
    await waitFor(() => fake.submits.length === submitsBeforeCancel + 1, "operator submit");
    assert.equal(fake.submits[submitsBeforeCancel]!.role, "operator");
    assert.equal(fake.submits[submitsBeforeCancel]!.jobProfile, "edit");
    cancelController.abort();
    const cancelled = await cancelSpawn;
    assert.equal(runnerOf(cancelled)?.cancelled, true);
    assert.ok(fake.cancels.includes(fake.submits[submitsBeforeCancel]!.jobId), "abort cancels the Runner job");

    const submitsBeforeReviewer = fake.submits.length;
    const reviewerInput = {
      sessionId: "22222222-2222-4222-8222-222222222222",
      runtime: "cursor_local" as const,
      policy: roleCeiling("reviewer"),
      model: null,
      role: "reviewer" as const,
      issueId,
      repo: "acme/app",
      baseSha,
      prompt: "review",
      cwd: worker,
      timeoutMs: 60_000,
      logPath: path.join(root, "review.ndjson"),
      jobProfile: "readonly" as const,
    };
    const reviewerPromise = remoteSpawn(reviewerInput);
    await waitFor(() => fake.submits.length === submitsBeforeReviewer + 1, "reviewer submit");
    assert.equal(fake.submits[submitsBeforeReviewer]!.jobProfile, "readonly");
    const reviewerJob = fake.jobs.get(fake.submits[submitsBeforeReviewer]!.jobId)!;
    reviewerJob.status = "succeeded";
    reviewerJob.result = { ref: reviewerJob.job.ref, headSha, baseSha, exitCode: 0 };
    const reviewerDone = await reviewerPromise;
    assert.equal(reviewerDone.exitCode, 0);

    // Ambiguous submit outcome: the Runner accepted the job but the response
    // was lost (crash/timeout between dispatch and any later persist). The job
    // id must already be durable at dispatch time, and the spawn must adopt
    // that same job — never resubmit under a fresh identity.
    {
      const dropSession = createWorkerSession({
        issueId,
        role: "developer",
        round: 1,
        agentId: BUILTIN_AGENT_CLAUDE_ID,
        runtime: null,
      });
      startSession(dropSession.id);
      const dropJobId = `dealer:${dropSession.id}`;
      fake.dropSubmitResponseFor.add(dropJobId);
      const dropPromise = remoteSpawn({
        sessionId: dropSession.id,
        runtime: "claude_code" as const,
        policy: roleCeiling("developer"),
        model: "m-test",
        role: "developer" as const,
        issueId,
        repo: "acme/app",
        baseSha,
        realBranch,
        prompt: "dropped response work",
        cwd: worker,
        timeoutMs: 60_000,
        logPath: path.join(root, "drop.ndjson"),
        jobProfile: "edit" as const,
      });
      void dropPromise.catch(() => undefined);
      await waitFor(() => fake.jobs.has(dropJobId), "dropped-response job accepted at runner", 5000);
      assert.equal(
        fake.jobIdPersistedAtSubmit.get(dropJobId),
        true,
        "runner job id must be persisted before dispatch so a crash after acceptance can adopt the job"
      );
      const dropFake = fake.jobs.get(dropJobId)!;
      dropFake.status = "succeeded";
      dropFake.result = { ref: dropFake.job.ref, headSha, baseSha, exitCode: 0 };
      const dropDone = await dropPromise;
      assert.equal(dropDone.exitCode, 0, "adopted job resolves after ambiguous submit");
      assert.equal(
        fake.submits.filter((j) => j.jobId === dropJobId).length,
        1,
        "ambiguous submit adopts the same idempotent job instead of resubmitting"
      );
    }

    // Reviewer adoption boundary (folded into this golden per the NOT-1302
    // one-scenario budget): a recovered reviewer attempt whose predecessor
    // Runner job already succeeded adopts that job from its durable cursor —
    // the real reviewer effect forwards payload.runnerResume into the spawn
    // input — instead of resubmitting, and still resolves/publishes once.
    {
      const { createAgent } = await import("../repository/agents.js");
      const { queuedProfileSnapshot } = (await import("./commands.js")) as unknown as {
        queuedProfileSnapshot: (issue: unknown, kind: string) => string | null;
      };
      const { runReviewerEffect } = await import("./reviewer-effect.js");
      const TEST_DECK_ID = "00000000-0000-4000-a000-000000000099";
      const revAgent = createAgent({ name: `rev-not1302-${Math.random()}`, runtime: "claude_code", deckId: TEST_DECK_ID });
      const devAgent = createAgent({ name: `dev-not1302-${Math.random()}`, runtime: "claude_code", deckId: TEST_DECK_ID });
      const revIssueId = createIssue({
        title: "Review via adopted runner job",
        description: "Build the widget.",
        acceptanceCriteria: "Widget renders.",
        repo: managed,
        baseBranch: "main",
        developerAgentId: devAgent.id,
        reviewerAgentId: revAgent.id,
        maxReviewRounds: 3,
        maxInfraAttempts: 3,
        autoMerge: false,
        source: "manual",
      }).id;
      startWorkflow(revIssueId);
      const revItem = listWorkItemsForIssue(revIssueId)[0]!;
      const revSession = createWorkerSession({
        issueId: revIssueId,
        role: "reviewer",
        round: revItem.round,
        agentId: revAgent.id,
        runtime: "claude_code",
        profileSnapshotJson: queuedProfileSnapshot(getIssue(revIssueId), "reviewer"),
      });
      startSession(revSession.id);
      const revPriorLogPath = path.join(root, "rev-prior.ndjson");
      fs.writeFileSync(revPriorLogPath, "prior chunk\n");
      const revPayload = JSON.parse(revItem.payloadJson ?? "{}") as Record<string, unknown>;
      const revLeaseToken = "not1302-rev-adopt-token";
      getDb()
        .prepare(
          "UPDATE work_items SET status = 'leased', lease_token = ?, lease_expires_at = ?, worker_session_id = ?, payload_json = ? WHERE id = ?"
        )
        .run(
          revLeaseToken,
          new Date(Date.now() + 60_000).toISOString(),
          revSession.id,
          JSON.stringify({
            ...revPayload,
            inputSha: baseSha,
            runnerResume: { jobId: "dealer:rev-pred", cursor: 2, priorLogPath: revPriorLogPath },
          }),
          revItem.id
        );
      getDb().prepare("UPDATE issues SET pr_number = 7 WHERE id = ?").run(revIssueId);
      const seenResume: Array<{ runnerJobId: string | null; runnerCursor: number | null; runnerPriorLogPath: string | null }> = [];
      let publishCalls = 0;
      const outcome = await runReviewerEffect(
        {
          workItem: getWorkItem(revItem.id)!,
          issue: getIssue(revIssueId)!,
          instance: getActiveWorkflowInstance(revIssueId)!,
          signal: new AbortController().signal,
        },
        {
          spawn: (async (input: unknown) => {
            const resume = input as {
              runnerJobId?: string | null;
              runnerCursor?: number | null;
              runnerPriorLogPath?: string | null;
              prompt: string;
            };
            seenResume.push({
              runnerJobId: resume.runnerJobId ?? null,
              runnerCursor: resume.runnerCursor ?? null,
              runnerPriorLogPath: resume.runnerPriorLogPath ?? null,
            });
            const body = {
              verdict: "approved",
              baseSha: resume.prompt.match(/"baseSha" to exactly "([0-9a-f]+)"/)?.[1],
              headSha: resume.prompt.match(/"headSha" to exactly "([0-9a-f]+)"/)?.[1],
              acceptanceCriteriaAssessment: "Assessed.",
              evidenceAssessment: "Evidence checked.",
              findings: [],
              risks: [],
            };
            return {
              exitCode: 0,
              transcript: `preamble\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\`\n`,
              logPath: "/dev/null",
              timedOut: false,
            };
          }) as never,
          github: {
            viewPr: async () => ({
              number: 7,
              url: "https://gh/pr/7",
              baseRefName: "main",
              headRefName: "issue-rev",
              headRefOid: baseSha,
              isDraft: true,
            }),
            createDraftPr: async () => ({ ok: true, number: 7, url: "https://gh/pr/7" }),
            checksSnapshot: async () => "success",
            publishReview: async ({ event }: { event: string }) => {
              publishCalls++;
              return { ok: true, event, usedCommentFallback: false };
            },
          } as never,
        }
      );
      assert.deepEqual(
        seenResume,
        [{ runnerJobId: "dealer:rev-pred", runnerCursor: 2, runnerPriorLogPath: revPriorLogPath }],
        "reviewer effect forwards runnerResume into the spawn input (adopt, never resubmit)"
      );
      assert.equal(outcome.kind, "verdict", "adopted reviewer job still resolves the attempt once");
      assert.equal(publishCalls, 1, "adopted reviewer verdict publishes exactly once");
    }

    // NOT-1452: flag off no longer fails closed. With no Runner
    // configured the dispatcher selects the standalone in-process local
    // client (attempts run on Dealer's own host); with the flag on it
    // selects the configured-Runner CLI client exactly as before.
    delete process.env.AGENT_DEALER_RUNNER_ENABLED;
    setRunnerJobClientForTests(null);
    try {
      const standaloneClient: any = runnerSpawnModule!.getRunnerJobClient?.();
      assert.equal(standaloneClient?.localStandalone, true, "standalone Dealer selects the in-process local Runner client — no runner_required failure");
      process.env.AGENT_DEALER_RUNNER_ENABLED = "1";
      const remoteClient: any = runnerSpawnModule!.getRunnerJobClient?.();
      assert.equal(remoteClient, runnerSpawnModule!.runnerCliJobClient, "with the Runner enabled the configured CLI client is selected");
    } finally {
      setRunnerJobClientForTests(fake);
    }
  } finally {
    setRunnerJobClientForTests(null);
    if (prevFlag === undefined) delete process.env.AGENT_DEALER_RUNNER_ENABLED;
    else process.env.AGENT_DEALER_RUNNER_ENABLED = prevFlag;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
