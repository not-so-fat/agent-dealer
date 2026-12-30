// packages/server/src/coordinator/reviewer-no-verdict.test.ts
//
// NOT-1548: a reviewer profile that keeps ending turns without a parseable
// JSON verdict is reported unhealthy for the reviewer role after
// REVIEWER_NO_VERDICT_STREAK_THRESHOLD consecutive no-verdict outcomes, and
// a claimed review on it reroutes to a healthy reviewer through the
// NOT-1450 pre-spawn path. One parsed verdict clears the streak.

import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-no-verdict-"));

const { migrate, getDb } = await import("../db/index.js");
const { createAgent, getAgent } = await import("../repository/agents.js");
const { createIssue, getIssue, transitionIssue } = await import("../repository/issues.js");
const { getActiveWorkflowInstance, listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
const {
  cancelWorkItem,
  enqueueWorkItem,
  getWorkItem,
  listWorkItemsForIssue,
} = await import("../repository/work-items.js");
const {
  completeSession,
  createWorkerSession,
  mergeSessionMetadata,
  REVIEWER_NO_VERDICT_AT_METADATA_KEY,
  REVIEWER_VERDICT_AT_METADATA_KEY,
} = await import("../repository/worker-sessions.js");
const { startWorkflow, queuedProfileSnapshot } = await import("./commands.js");
const { setAdmissionHealthCheckerForTests, checkAgentHealthyForRole } = await import("./admission.js");
const { registerEffectHandler, resetEffectHandlers } = await import("./effect-registry.js");
const { drainCoordinator, runCoordinatorTick } = await import("./worker-loop.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const {
  healthForAgent,
  reviewerNoVerdictIssueForAgent,
  REVIEWER_NO_VERDICT_STREAK_THRESHOLD,
  setRuntimeIssuesUncachedForTests,
  clearAgentHealthCaches,
} = await import("../adapters/agent-health.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import(
  "../capacity/live-probe.js"
);
const { resetDependenciesForTests } = await import("./dependencies.js");

const DECK = "00000000-0000-4000-a000-000000000099";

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
    DELETE FROM agents;
    DELETE FROM runtime_availability;
  `);
  resetEffectHandlers();
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  resetDependenciesForTests();
  stubUnknownLiveProbe();
});

afterEach(() => {
  resetEffectHandlers();
  setAdmissionHealthCheckerForTests(null);
  resetDependenciesForTests();
  setLiveProbeForTests(null);
  resetLiveProbeStateForTests();
});

/** One completed reviewer session for `agentId` carrying the streak marker
 * the reviewer effect writes (`no_verdict` / `verdict` / neither). */
function seedReviewerOutcomeSession(opts: {
  issueId: string;
  agentId: string;
  outcome: "no_verdict" | "verdict" | null;
}): void {
  const session = createWorkerSession({
    issueId: opts.issueId,
    role: "reviewer",
    round: 1,
    agentId: opts.agentId,
    runtime: "cursor_local",
  });
  if (opts.outcome === "no_verdict") {
    mergeSessionMetadata(session.id, { [REVIEWER_NO_VERDICT_AT_METADATA_KEY]: new Date().toISOString() });
  } else if (opts.outcome === "verdict") {
    mergeSessionMetadata(session.id, { [REVIEWER_VERDICT_AT_METADATA_KEY]: new Date().toISOString() });
  }
  completeSession(session.id, { status: opts.outcome === "verdict" ? "done" : "failed" });
}

function makeIssueWithReviewer(suffix: string, reviewerName: string) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `dealer-no-verdict-repo-${suffix}-`));
  const dev = createAgent({ name: `dev-${suffix}`, runtime: "claude_code", deckId: DECK });
  const rev = createAgent({ name: reviewerName, runtime: "cursor_local", deckId: DECK });
  const issue = createIssue({
    title: `No-verdict review ${suffix}`,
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
  return { issue, dev, rev };
}

test("NOT-1797: the verdict follow-up prompt names coverage as a required field with its required shape", async () => {
  const { buildReviewerVerdictFollowUpPrompt } = await import("./reviewer-effect.js");
  const prompt = buildReviewerVerdictFollowUpPrompt({
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    priorTranscript: "reviewed the diff",
  });
  assert.match(prompt, /coverage/);
  assert.match(prompt, /"coverage"/);
  assert.match(prompt, /"complete":\s*true/);
  assert.match(prompt, /"ranges":\[\{"start":1,"end":200\}\]/);
});

test("NOT-1548: two consecutive reviewer_no_verdict outcomes mark the profile unhealthy; one parsed verdict clears it", async () => {
  assert.equal(REVIEWER_NO_VERDICT_STREAK_THRESHOLD, 2, "the streak threshold is the constant 2");
  const { issue, rev } = makeIssueWithReviewer("health", "Cursor No-Verdict");
  const agent = getAgent(rev.id)!;
  const healthOf = () =>
    healthForAgent(agent, true, new Map(), { status: "registered" }, undefined, []);

  // One no-verdict outcome: still healthy.
  seedReviewerOutcomeSession({ issueId: issue.id, agentId: rev.id, outcome: "no_verdict" });
  assert.equal(reviewerNoVerdictIssueForAgent(agent), null, "a single no-verdict outcome is not yet unhealthy");
  let health = await healthOf();
  assert.equal(health.healthy, true, "healthy after one no-verdict outcome");

  // Second consecutive no-verdict: unhealthy with code reviewer_no_verdict.
  seedReviewerOutcomeSession({ issueId: issue.id, agentId: rev.id, outcome: "no_verdict" });
  const streakIssue = reviewerNoVerdictIssueForAgent(agent);
  assert.equal(streakIssue?.code, "reviewer_no_verdict");
  health = await healthOf();
  assert.equal(health.healthy, false, "unhealthy after two consecutive no-verdict outcomes");
  assert.ok(
    health.issues.some((i) => i.code === "reviewer_no_verdict"),
    "GET /api/agents (listAgentsWithHealth via healthForAgent) reports code reviewer_no_verdict"
  );

  // One parsed verdict clears the streak and the issue.
  seedReviewerOutcomeSession({ issueId: issue.id, agentId: rev.id, outcome: "verdict" });
  assert.equal(reviewerNoVerdictIssueForAgent(agent), null, "a parsed verdict clears the streak");
  health = await healthOf();
  assert.equal(health.healthy, true, "healthy again after one parsed verdict");
});

test("NOT-1548: a review claimed on a reviewer_no_verdict-unhealthy profile reroutes to a healthy reviewer (NOT-1450 path)", async () => {
  const { issue, rev } = makeIssueWithReviewer("reroute", "Cursor Bad Verdicts");
  const fallback = createAgent({ name: "Claude Fallback Rev", runtime: "claude_code", deckId: DECK });

  assert.equal(startWorkflow(issue.id).ok, true);
  for (const item of listWorkItemsForIssue(issue.id)) {
    if (item.status === "pending") cancelWorkItem(item.id);
  }
  transitionIssue(issue.id, "reviewing", { branch: "dealer-no-verdict-review", headSha: "head1" });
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

  // The assigned Cursor profile has already ended two consecutive turns
  // without a verdict.
  seedReviewerOutcomeSession({ issueId: issue.id, agentId: rev.id, outcome: "no_verdict" });
  seedReviewerOutcomeSession({ issueId: issue.id, agentId: rev.id, outcome: "no_verdict" });

  // Only the fallback is a healthy candidate, so selection is deterministic.
  setAdmissionHealthCheckerForTests(async (agent) =>
    agent.id === fallback.id
      ? { ok: true }
      : { ok: false, reason: `reviewer unhealthy: ${agent.name} — NOT-1548 test gate` }
  );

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

  const roundBefore = getIssue(issue.id)!.currentRound;
  await runCoordinatorTick({ leaseOwner: "not1548-reroute-1" });
  await drainCoordinator();

  const rerouted = getIssue(issue.id)!;
  assert.equal(rerouted.reviewerAgentId, fallback.id, "reviewer switches to the healthy reviewer at claim");
  assert.equal(rerouted.currentRound, roundBefore, "round unchanged");
  assert.equal(rerouted.headSha, "head1", "pinned head unchanged");
  assert.equal(getWorkItem(item.id)!.status, "done", "the claimed item finished via the reroute");

  const reassigned = listWorkflowEventsForIssue(issue.id).filter((e) => e.type === "issue.reassigned");
  assert.equal(reassigned.length, 1, "exactly one issue.reassigned event");
  const payload = JSON.parse(reassigned[0]!.payloadJson!) as Record<string, unknown>;
  assert.equal(payload.reason, "reviewer_no_verdict");
  assert.equal(payload.fromReviewerAgentId, rev.id);
  assert.equal(payload.toReviewerAgentId, fallback.id);

  const pending = listWorkItemsForIssue(issue.id).filter(
    (i) => i.kind === "reviewer" && i.status === "pending"
  );
  assert.equal(pending.length, 1, "the reroute re-enqueues exactly one reviewer item");
  assert.equal(pending[0]!.round, item.round, "continuation stays in the same round");
  const pendingPayload = JSON.parse(pending[0]!.payloadJson!) as { inputSha?: string; profileSnapshot?: string };
  assert.equal(pendingPayload.inputSha, "head1", "pinned head rides the reroute");
  const snapshot = pendingPayload.profileSnapshot
    ? (JSON.parse(pendingPayload.profileSnapshot) as { agentId?: string })
    : null;
  assert.equal(snapshot?.agentId, fallback.id, "continuation snapshot is the healthy reviewer's");
  assert.equal(reviewerCalls, 0, "the reroute itself does not spawn a session");

  await runCoordinatorTick({ leaseOwner: "not1548-reroute-2" });
  await drainCoordinator();
  assert.equal(reviewerCalls, 1, "the review starts on the healthy reviewer");
  assert.equal(
    listWorkflowEventsForIssue(issue.id).filter((e) => e.type === "issue.reassigned").length,
    1,
    "re-claiming the rerouted item does not reroute twice"
  );
});

// Repair round 2 (reviewer finding): the reviewer_no_verdict streak marks a
// profile unhealthy for the reviewer role only. The same profile in the
// developer role (e.g. Cursor Dev as developer) must stay admissible through
// the real (non-injected) admission health checker — otherwise developer
// work on it defers as agent_unhealthy until an operator steps in, and no
// developer verdict can ever clear a reviewer streak.
test("NOT-1548 repair: a reviewer_no_verdict streak does not make the same profile unhealthy for the developer role", async () => {
  const { issue, rev } = makeIssueWithReviewer("dev-role", "Cursor Dual Role");
  seedReviewerOutcomeSession({ issueId: issue.id, agentId: rev.id, outcome: "no_verdict" });
  seedReviewerOutcomeSession({ issueId: issue.id, agentId: rev.id, outcome: "no_verdict" });
  const agent = getAgent(rev.id)!;
  assert.equal(reviewerNoVerdictIssueForAgent(agent)?.code, "reviewer_no_verdict", "precondition: reviewer streak present");

  // Real defaultAgentHealth path (checker cleared), with every other health
  // input stubbed healthy: runtime probe -> [], `gh auth status` -> logged in.
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-no-verdict-gh-"));
  const ghStub = path.join(stubDir, "gh");
  fs.writeFileSync(ghStub, "#!/bin/sh\necho 'Logged in to github.com account dealer-test'\nexit 0\n");
  fs.chmodSync(ghStub, 0o755);
  const savedPath = process.env.PATH;
  const savedSkip = process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
  process.env.PATH = `${stubDir}${path.delimiter}${process.env.PATH ?? ""}`;
  delete process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
  setAdmissionHealthCheckerForTests(null);
  // clearAgentHealthCaches also clears the runtime stub, so set it after.
  clearAgentHealthCaches();
  setRuntimeIssuesUncachedForTests(async () => []);
  try {
    const developer = await checkAgentHealthyForRole(agent, "developer", { deckOnline: true });
    assert.deepEqual(
      developer,
      { ok: true },
      "developer health stays ok on a reviewer_no_verdict-streaked profile"
    );

    const reviewer = await checkAgentHealthyForRole(agent, "reviewer", { deckOnline: true });
    assert.equal(reviewer.ok, false, "reviewer health still fails on the streak");
    assert.match(
      reviewer.ok ? "" : reviewer.reason,
      /reviewer_no_verdict/,
      "reviewer rejection names the reviewer_no_verdict issue"
    );
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    if (savedSkip === undefined) delete process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
    else process.env.AGENT_DEALER_SKIP_AGENT_HEALTH = savedSkip;
    setRuntimeIssuesUncachedForTests(null);
    clearAgentHealthCaches();
    setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  }
});
