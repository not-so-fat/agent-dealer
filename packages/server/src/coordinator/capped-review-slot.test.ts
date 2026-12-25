// packages/server/src/coordinator/capped-review-slot.test.ts
//
// NOT-1448: a review deferred on a usage-capped reviewer releases its admission
// slot. While the cap deferral is in the future the issue does not occupy;
// once the cap expires the review resumes only through normal admission
// (a free slot), on its existing round/branch, spending no infra attempt.

import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-capped-review-"));

const { migrate, getDb } = await import("../db/index.js");
const { createAgent } = await import("../repository/agents.js");
const { createIssue, getIssue, transitionIssue } = await import("../repository/issues.js");
const { getActiveWorkflowInstance } = await import("../repository/workflow-events.js");
const { enqueueIssue } = await import("../repository/queue-entries.js");
const { setMaxActiveIssues } = await import("../repository/admission-settings.js");
const { clearAllRuntimeAvailability, recordRuntimeAvailability } = await import(
  "../repository/runtime-availability.js"
);
const {
  claimWorkItem,
  deferWorkItem,
  enqueueWorkItem,
  getWorkItem,
  listWorkItemsForIssue,
  cancelWorkItem,
} = await import("../repository/work-items.js");
const { createWorkerSession, startSession } = await import("../repository/worker-sessions.js");
const { bindWorkItemSession } = await import("../repository/work-items.js");
const { startWorkflow, queuedProfileSnapshot } = await import("./commands.js");
const {
  admitNext,
  countOccupyingIssues,
  getAdmissionStatus,
  queueStatusForIssue,
  setAdmissionHealthCheckerForTests,
  resetCapacityPolicyForTests,
  resetEligibilityRulesForTests,
} = await import("./admission.js");
const { capWaitForIssue } = await import("./commands.js");
const { recoverCoordinator } = await import("./recovery.js");
const { registerEffectHandler, resetEffectHandlers } = await import("./effect-registry.js");
const { runCoordinatorTick, drainCoordinator } = await import("./worker-loop.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const { registerQueueRoutes } = await import("../routes/queue.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import(
  "../capacity/live-probe.js"
);
const { resetDependenciesForTests } = await import("./dependencies.js");

const DECK = "00000000-0000-4000-a000-000000000099";
const CAP_REASON = "Runner reports waiting: codex usage limited";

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

beforeEach(() => {
  getDb().exec(`
    DELETE FROM review_publications;
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM findings;
    DELETE FROM worker_sessions;
    DELETE FROM artifacts;
    DELETE FROM usage_events;
    DELETE FROM workflow_instances;
    DELETE FROM queue_entries;
    DELETE FROM issues;
    DELETE FROM runtime_availability;
  `);
  getDb().prepare("DELETE FROM intake_settings WHERE key = 'admission.maxActiveIssues'").run();
  clearAllRuntimeAvailability();
  resetEffectHandlers();
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  resetCapacityPolicyForTests();
  resetEligibilityRulesForTests();
  resetDependenciesForTests();
  stubUnknownLiveProbe();
});

afterEach(() => {
  resetEffectHandlers();
  setAdmissionHealthCheckerForTests(null);
  resetCapacityPolicyForTests();
  resetEligibilityRulesForTests();
  resetDependenciesForTests();
  setLiveProbeForTests(null);
  resetLiveProbeStateForTests();
  getDb().prepare("DELETE FROM intake_settings WHERE key = 'admission.maxActiveIssues'").run();
});

function seedAgents(suffix: string, reviewerName = "Codex Dev") {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `dealer-capped-repo-${suffix}-`));
  const dev = createAgent({ name: `dev-${suffix}`, runtime: "claude_code", deckId: DECK });
  const rev = createAgent({ name: reviewerName, runtime: "codex_local", deckId: DECK });
  return { repo, dev, rev };
}

function makeIssue(suffix: string, reviewerName?: string) {
  const { repo, dev, rev } = seedAgents(suffix, reviewerName);
  return createIssue({
    title: `Capped review ${suffix}`,
    description: "d",
    acceptanceCriteria: "It works",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 2,
    autoMerge: false,
    source: "manual",
  });
}

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * A `reviewing` issue whose only active work is a pending reviewer item leased
 * then deferred through the repository defer path — the same persisted shape
 * both cap-deferral writers produce (`error.kind`, `error.until`,
 * `available_at = until`, claim bump reverted).
 */
function reviewingWithDeferredReviewer(
  suffix: string,
  deferral: { error: Record<string, unknown>; availableAt: string },
  reviewerName?: string
): { issueId: string; item: ReturnType<typeof enqueueWorkItem> } {
  const issue = makeIssue(suffix, reviewerName);
  assert.equal(startWorkflow(issue.id).ok, true);
  for (const item of listWorkItemsForIssue(issue.id)) {
    if (item.status === "pending") cancelWorkItem(item.id);
  }
  transitionIssue(issue.id, "reviewing", {
    branch: "dealer-cap-review",
    headSha: "head1",
  });
  const instance = getActiveWorkflowInstance(issue.id)!;
  const item = enqueueWorkItem({
    issueId: issue.id,
    workflowInstanceId: instance.id,
    kind: "reviewer",
    round: getIssue(issue.id)!.currentRound,
    payload: {
      inputSha: "head1",
      profileSnapshot: queuedProfileSnapshot(getIssue(issue.id)!, "reviewer"),
    },
  });
  const claimed = claimWorkItem("seed-capped-review", { leaseMs: 60_000 })!;
  assert.equal(claimed.id, item.id);
  const deferred = deferWorkItem(item.id, claimed.leaseToken!, {
    availableAt: deferral.availableAt,
    error: deferral.error,
    revertAttemptCount: true,
  })!;
  assert.equal(deferred.status, "pending");
  return { issueId: issue.id, item: deferred };
}

function futureCap(until: string, reason = CAP_REASON) {
  return { error: { kind: "usage_capped", until, reason }, availableAt: until };
}

test("NOT-1448: five capped reviews release all five slots; a ready issue admits", async () => {
  setMaxActiveIssues(5);
  const until = new Date(Date.now() + 2 * 3_600_000).toISOString();
  for (let i = 0; i < 5; i++) {
    reviewingWithDeferredReviewer(`ac1-${i}`, futureCap(until));
  }
  const ready = makeIssue("ac1-ready");
  enqueueIssue(ready.id);

  const beforeStatus = getAdmissionStatus();
  assert.equal(beforeStatus.active, 0, "capped reviews occupy nothing");
  assert.equal(beforeStatus.limit - beforeStatus.active, 5, "free slots before admission is 5");
  assert.equal(countOccupyingIssues(), 0);

  const admitted = await admitNext();
  assert.equal(admitted?.issueId, ready.id);
  assert.equal(getIssue(ready.id)!.status, "developing");
  assert.equal(getAdmissionStatus().active, 1);
});

test("NOT-1448: an actively reviewing sixth issue still occupies (free slots = 4)", async () => {
  setMaxActiveIssues(5);
  const until = new Date(Date.now() + 2 * 3_600_000).toISOString();
  for (let i = 0; i < 5; i++) {
    reviewingWithDeferredReviewer(`ac2-${i}`, futureCap(until));
  }
  // Sixth issue: reviewing with a plain pending reviewer item (no deferral).
  const active = makeIssue("ac2-active");
  assert.equal(startWorkflow(active.id).ok, true);
  for (const item of listWorkItemsForIssue(active.id)) {
    if (item.status === "pending") cancelWorkItem(item.id);
  }
  transitionIssue(active.id, "reviewing");
  const instance = getActiveWorkflowInstance(active.id)!;
  enqueueWorkItem({
    issueId: active.id,
    workflowInstanceId: instance.id,
    kind: "reviewer",
    round: getIssue(active.id)!.currentRound,
    payload: { inputSha: "head1" },
  });

  const status = getAdmissionStatus();
  assert.equal(status.active, 1, "only the actively reviewing issue occupies");
  assert.equal(status.limit - status.active, 4, "free slots = 4");
  assert.equal(countOccupyingIssues(), 1);
});

test("NOT-1448: an expired capped review waits for a free slot, then resumes same round/branch spending nothing", async () => {
  setMaxActiveIssues(5);
  const pastUntil = new Date(Date.now() - 60_000).toISOString();
  const { issueId, item } = reviewingWithDeferredReviewer(
    "ac3",
    futureCap(pastUntil)
  );
  const roundBefore = getIssue(issueId)!.currentRound;
  const infraBefore = getIssue(issueId)!.infraAttempts;
  const branchBefore = getIssue(issueId)!.branch;

  // Five other issues occupying every slot.
  const occupants: string[] = [];
  for (let i = 0; i < 5; i++) {
    const occupant = makeIssue(`ac3-occ-${i}`);
    getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("developing", occupant.id);
    occupants.push(occupant.id);
  }
  assert.equal(countOccupyingIssues(), 6, "the expired review counts again; the others hold all 5 slots");

  let reviewerCalls = 0;
  registerEffectHandler("reviewer", async () => {
    reviewerCalls += 1;
    return {
      kind: "verdict" as const,
      result: ReviewerResult.parse({
        verdict: "approved",
        baseSha: "base1",
        headSha: "head1",
        acceptanceCriteriaAssessment: "ok",
        evidenceAssessment: "ok",
        findings: [],
        risks: [],
      }),
    };
  });

  const startedWhileFull = await runCoordinatorTick({ leaseOwner: "ac3-full" });
  await drainCoordinator();
  assert.equal(startedWhileFull, 0, "the review does not start while every slot is taken");
  assert.equal(reviewerCalls, 0);
  assert.equal(getWorkItem(item.id)!.status, "pending", "still pending — never claimed");
  assert.equal(getWorkItem(item.id)!.attemptCount, 0, "no claim attempt spent");
  assert.equal(getIssue(issueId)!.currentRound, roundBefore);
  assert.equal(getIssue(issueId)!.infraAttempts, infraBefore);
  assert.equal(getIssue(issueId)!.branch, branchBefore);
  // NOT-1448 (repair): the gated expired review says it waits for a slot —
  // not the stale "slot released" intent — naming the capped reviewer.
  const waitingIntent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(waitingIntent, /waiting for slot/, "expired review intent names the slot wait");
  assert.match(waitingIntent, /Codex Dev/, "intent names the capped reviewer");
  assert.doesNotMatch(waitingIntent, /slot released/, "stale released intent is replaced");

  // One slot frees: the same pending item (same round) now starts.
  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("needs_human", occupants[0]!);
  await runCoordinatorTick({ leaseOwner: "ac3-free" });
  await drainCoordinator();
  assert.equal(reviewerCalls, 1, "the review resumed once a slot freed");
  assert.equal(getIssue(issueId)!.status, "final_review", "the approved verdict landed");
  const resumed = getWorkItem(item.id)!;
  assert.equal(resumed.status, "done");
  assert.equal(resumed.round, item.round, "same review round — no new round minted");
  assert.equal(getIssue(issueId)!.currentRound, roundBefore);
  assert.equal(getIssue(issueId)!.infraAttempts, infraBefore, "no infra attempt spent");
  assert.equal(getIssue(issueId)!.branch, branchBefore, "same branch");
});

test("NOT-1448: a recovery-path cap deferral releases the slot the same way", async () => {
  setMaxActiveIssues(5);
  // Reviewing issue whose reviewer lease expired on a usage-capped runtime;
  // recoverCoordinator's deferExpiredLeaseForCap writes the deferral.
  const rev = createAgent({ name: "Recovery Reviewer", runtime: "claude_code", deckId: DECK });
  const dev = createAgent({ name: "recovery-dev", runtime: "claude_code", deckId: DECK });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-capped-recovery-"));
  const issue = createIssue({
    title: "Recovery capped review",
    description: "d",
    acceptanceCriteria: "It works",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 0,
    autoMerge: false,
    source: "manual",
  });
  assert.equal(startWorkflow(issue.id).ok, true);
  for (const pending of listWorkItemsForIssue(issue.id)) {
    if (pending.status === "pending") cancelWorkItem(pending.id);
  }
  transitionIssue(issue.id, "reviewing");
  const instance = getActiveWorkflowInstance(issue.id)!;
  const item = enqueueWorkItem({
    issueId: issue.id,
    workflowInstanceId: instance.id,
    kind: "reviewer",
    round: getIssue(issue.id)!.currentRound,
    payload: { inputSha: "head1" },
  });
  const claimed = claimWorkItem("crashed-reviewer", { leaseMs: 1 })!;
  assert.equal(claimed.id, item.id);
  const session = createWorkerSession({
    issueId: issue.id,
    role: "reviewer",
    round: item.round,
    agentId: rev.id,
    runtime: "claude_code",
  });
  startSession(session.id);
  assert.equal(bindWorkItemSession(item.id, session.id, claimed.leaseToken!), true);

  const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
  recordRuntimeAvailability({
    runtime: "claude_code",
    unavailableUntil: until,
    reason: "claude_code usage capped — test",
  });
  try {
    const res = await recoverCoordinator({ now: Date.now() + 10_000, clockJump: null });
    assert.deepEqual(res.deferredForCap, [item.id], "recovery deferred the reviewer lease for the cap");
    const deferred = getWorkItem(item.id)!;
    assert.equal(deferred.status, "pending");
    const error = JSON.parse(deferred.errorJson!) as { kind?: string; until?: string };
    assert.equal(error.kind, "usage_capped");
    assert.equal(error.until, until);

    assert.equal(countOccupyingIssues(), 0, "the recovery-deferred review releases its slot");
    assert.equal(getAdmissionStatus().active, 0);
    assert.match(getIssue(issue.id)!.currentIntent ?? "", /slot released/);
  } finally {
    clearAllRuntimeAvailability();
  }
});

test("NOT-1448: missing/past until and non-cap deferrals still occupy", () => {
  const future = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();

  // Future-available deferrals first (so claim-seeding below stays unambiguous);
  // the claimable past-until deferral is seeded last.
  reviewingWithDeferredReviewer("ac5-missing", {
    error: { kind: "usage_capped", reason: CAP_REASON },
    availableAt: future,
  });
  reviewingWithDeferredReviewer("ac5-unhealthy", {
    error: { kind: "agent_unhealthy", until: future, reason: "reviewer unhealthy: x" },
    availableAt: future,
  });
  reviewingWithDeferredReviewer("ac5-basefetch", {
    error: { kind: "base_fetch_failed", until: future, reason: "network down" },
    availableAt: future,
  });
  reviewingWithDeferredReviewer("ac5-past", futureCap(past));

  assert.equal(countOccupyingIssues(), 4, "every non-releasing deferral still occupies");
  assert.equal(getAdmissionStatus().active, 4);
});

test("NOT-1448: queue status excludes released reviews; no synthetic queue row, intent/capWait show the reason", async () => {
  setMaxActiveIssues(5);
  const until = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const { issueId } = reviewingWithDeferredReviewer("ac6", futureCap(until), "Codex Dev");
  // Mirror the live deferral writers' intent on the issue row (both
  // deferLeasedWorkItemForUsageCap and recovery write this shape).
  transitionIssue(issueId, "reviewing", {
    currentIntent: `Reviewer deferred — ${CAP_REASON} (until ${timeLabel(until)}) — slot released`,
  });

  const f = Fastify();
  await registerQueueRoutes(f);
  try {
    const statusRes = await f.inject({ method: "GET", url: "/api/queue/status" });
    assert.equal(statusRes.statusCode, 200);
    const status = statusRes.json() as { active: number; waiting: number; limit: number };
    assert.equal(status.active, 0, "released capped review is not active");
    assert.equal(status.limit, 5);
    assert.equal(status.waiting, 0, "a released review is not waiting in the persisted queue");

    const queueRes = await f.inject({ method: "GET", url: "/api/queue" });
    assert.equal(queueRes.statusCode, 200);
    const entries = queueRes.json() as Array<{ id: string; issueId: string; waitReason: string | null }>;
    // Repair: released reviews must NOT be injected as synthetic queued rows
    // (the dashboard renders every row with queue actions that would 404/409,
    // and the header count would disagree with status.waiting).
    assert.equal(entries.find((e) => e.issueId === issueId), undefined, "no synthetic queue row for a released review");
    assert.equal(entries.length, status.waiting, "queue rows and status.waiting agree");
    assert.equal(queueStatusForIssue(issueId), null, "a reviewing released issue has no queue entry/position");

    // The ticket allows the wait reason on the issue intent: it names the
    // capped reviewer (cap reason), its until time, and the released slot.
    const intent = getIssue(issueId)!.currentIntent ?? "";
    assert.match(intent, /slot released/);
    assert.match(intent, new RegExp(`until ${timeLabel(until).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(intent, /codex usage limited/, "intent names the capped reviewer runtime");
    // Issue detail's capWait carries the same until/reason separately.
    const capWait = capWaitForIssue(issueId);
    assert.equal(capWait?.kind, "usage_capped");
    assert.equal(capWait?.until, until);
    assert.equal(capWait?.reason, CAP_REASON);
  } finally {
    await f.close();
  }
});
