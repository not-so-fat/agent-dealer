// NOT-1720: an explicit `attempts_exhausted:retry` grants a FULL fresh review
// budget (the issue's configured allowance) instead of one round. allowance 3:
// 3/3 → retry → 4/6 (rounds 4–5 continue automatically, 6 parks again) →
// retry → 7/9. The allowance is persisted on the issue row, so it survives a
// process reload (closing and reopening the cached DB connection, then
// re-running migrate()). allowance 2 repeats
// the grant; a replayed resolution grants nothing twice, and ordinary infra
// retries / closes never extend the review allowance.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-review-budget-"));

const { migrate, getDb, closeDb } = await import("../db/index.js");
const { spendOperatorRoundForTests } = await import("../test-support/operator-round.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { createHumanAction, listHumanActionsForIssue, resolveHumanAction } =
  await import("../repository/human-actions.js");
const { appendWorkflowEvent } = await import("../repository/workflow-events.js");
const { claimWorkItem, listWorkItemsForIssue } = await import("../repository/work-items.js");
const { startWorkflow, applyCompletion, resolveHumanActionAndAdvance } = await import("./commands.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const { stubManagedCloneForTests } = await import("../adapters/managed-repo.js");

before(() => migrate());
beforeEach(() => {
  getDb().exec("DELETE FROM work_items");
  stubManagedCloneForTests("acme/app");
});

function newIssue(opts: { maxReviewRounds?: number; maxInfraAttempts?: number } = {}): string {
  return createIssue({
    title: "Review budget",
    description: "d",
    acceptanceCriteria: "It works",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: opts.maxReviewRounds ?? 3,
    maxInfraAttempts: opts.maxInfraAttempts ?? 3,
    autoMerge: false,
    source: "manual",
  }).id;
}

function claim(issueId: string) {
  // Claim-by-id: this file drives several parked issues in sequence and an
  // earlier scenario's pending item must never be leased for a later one.
  const pending = listWorkItemsForIssue(issueId).find((i) => i.status === "pending");
  assert.ok(pending, "expected a pending work item for this issue");
  const item = claimWorkItem(`test-${issueId}`, { leaseMs: 60_000, id: pending!.id });
  assert.ok(item && item.issueId === issueId, "expected to lease this issue's work item");
  return item!;
}

async function complete(issueId: string, outcome: Parameters<typeof applyCompletion>[2]) {
  const item = claim(issueId);
  return { item, result: await applyCompletion(item.id, item.leaseToken!, outcome) };
}

const cleanHandoff = {
  kind: "clean_handoff",
  branch: "issue-1",
  headSha: "abc123",
  baseSha: "base1",
  prNumber: 42,
  prUrl: "https://gh/pr/42",
} as const;
const changesRequested = {
  kind: "verdict",
  result: ReviewerResult.parse({
    verdict: "changes_requested",
    baseSha: "b",
    headSha: "h",
    acceptanceCriteriaAssessment: "not yet",
    evidenceAssessment: "not yet",
    findings: [],
    risks: [],
  }),
} as const;

/** One full developer → reviewer round ending in changes_requested. */
async function changesRound(issueId: string) {
  await complete(issueId, cleanHandoff);
  await complete(issueId, changesRequested);
}

const budget = (issueId: string) => {
  const issue = getIssue(issueId)!;
  return [issue.currentRound, issue.maxReviewRounds] as const;
};
const openExhausted = (issueId: string) =>
  listHumanActionsForIssue(issueId).find((a) => a.actionType === "attempts_exhausted" && a.status === "open");
const pendingFor = (issueId: string) =>
  listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").map((i) => [i.kind, i.round] as const);

test("NOT-1720: allowance 3 — 3/3 retry grants 4/6, rounds 4–5 continue automatically, exhaustion at 6 retries to 7/9 across a reload", async () => {
  const issueId = newIssue({ maxReviewRounds: 3 });
  startWorkflow(issueId);
  spendOperatorRoundForTests(issueId); // NOT-961: park at the limit instead of the operator round
  assert.deepEqual(budget(issueId), [1, 3]);
  assert.equal(getIssue(issueId)!.reviewAllowance, 3);

  await changesRound(issueId); // round 1 → automatic round 2
  assert.deepEqual(pendingFor(issueId), [["developer", 2]]);
  assert.equal(openExhausted(issueId), undefined);
  await changesRound(issueId); // round 2 → automatic round 3
  await changesRound(issueId); // round 3 → limit reached, parks
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.deepEqual(budget(issueId), [3, 3]);
  assert.ok(openExhausted(issueId), "parked on attempts_exhausted at 3/3");

  const first = resolveHumanActionAndAdvance(openExhausted(issueId)!.id, "yusuke", "retry");
  assert.equal(first.ok, true);
  // Full fresh budget: next round is 4 and the cumulative limit grew by the
  // whole configured allowance (3), not by one.
  assert.deepEqual(budget(issueId), [4, 6]);
  assert.equal(getIssue(issueId)!.reviewAllowance, 3, "the configured allowance stays stable across retries");
  assert.equal(getIssue(issueId)!.status, "repairing");
  assert.deepEqual(pendingFor(issueId), [["developer", 4]]);

  await changesRound(issueId); // round 4 → automatic round 5, no park
  assert.deepEqual(pendingFor(issueId), [["developer", 5]]);
  assert.equal(openExhausted(issueId), undefined, "round 4 changes continue automatically");
  await changesRound(issueId); // round 5 → automatic round 6
  assert.deepEqual(pendingFor(issueId), [["developer", 6]]);
  assert.equal(openExhausted(issueId), undefined, "round 5 changes continue automatically");
  await changesRound(issueId); // round 6 → limit reached again
  assert.deepEqual(budget(issueId), [6, 6]);
  assert.ok(openExhausted(issueId), "parked again at 6/6");

  // Process reload: close the cached connection and reopen it (a fresh
  // process would do the same), then re-run the boot migration pass — the
  // persisted allowance must survive and the second retry grants 3 again.
  closeDb();
  migrate();
  assert.equal(getIssue(issueId)!.reviewAllowance, 3, "allowance survives a process reload");

  const second = resolveHumanActionAndAdvance(openExhausted(issueId)!.id, "yusuke", "retry");
  assert.equal(second.ok, true);
  assert.deepEqual(budget(issueId), [7, 9]);
  assert.equal(getIssue(issueId)!.reviewAllowance, 3);
  assert.deepEqual(pendingFor(issueId), [["developer", 7]]);
});

test("NOT-1720: allowance 2 — retry grants 3/4, a replay grants nothing twice, infra resume and close never extend the allowance", async () => {
  const issueId = newIssue({ maxReviewRounds: 2 });
  startWorkflow(issueId);
  spendOperatorRoundForTests(issueId);
  await changesRound(issueId); // round 1 → automatic round 2
  await changesRound(issueId); // round 2 → parks at 2/2
  assert.deepEqual(budget(issueId), [2, 2]);
  const action = openExhausted(issueId)!;
  assert.ok(action);

  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "retry");
  assert.equal(resolved.ok, true);
  assert.deepEqual(budget(issueId), [3, 4], "allowance 2 grants two further rounds");
  assert.equal(getIssue(issueId)!.reviewAllowance, 2);
  assert.equal(getIssue(issueId)!.infraAttempts, 0, "a review grant never touches infra counting");

  // Replayed resolution of the same action: refused, and nothing is granted twice.
  const replay = resolveHumanActionAndAdvance(action.id, "yusuke", "retry");
  assert.equal(replay.ok, false);
  assert.deepEqual(budget(issueId), [3, 4], "a replayed resolution grants nothing twice");
  assert.deepEqual(pendingFor(issueId), [["developer", 3]], "no second developer round was queued");

  // Ordinary infra retry (policy_escalation resume) resets infra counting only.
  const infraId = newIssue({ maxReviewRounds: 2, maxInfraAttempts: 1 });
  startWorkflow(infraId);
  await complete(infraId, { kind: "session_failed" }); // spends the one infra attempt, auto-retries
  assert.deepEqual(pendingFor(infraId), [["developer", 1]], "infra retry stays on the same review round");
  await complete(infraId, { kind: "session_failed" }); // infra budget spent → policy_escalation
  const infra = getIssue(infraId)!;
  assert.equal(infra.status, "needs_human");
  assert.deepEqual([infra.currentRound, infra.maxReviewRounds, infra.infraAttempts], [1, 2, 1]);
  const infraAction = listHumanActionsForIssue(infraId).find(
    (a) => a.actionType === "policy_escalation" && a.status === "open"
  )!;
  assert.ok(infraAction);
  const resumed = resolveHumanActionAndAdvance(infraAction.id, "yusuke", "resume");
  assert.equal(resumed.ok, true);
  const afterResume = getIssue(infraId)!;
  assert.deepEqual(
    [afterResume.currentRound, afterResume.maxReviewRounds, afterResume.reviewAllowance, afterResume.infraAttempts],
    [1, 2, 2, 0],
    "infra resume resets infra attempts and never extends the review allowance"
  );

  // Close at exhaustion ends closed without extending anything.
  const closeId = newIssue({ maxReviewRounds: 2 });
  startWorkflow(closeId);
  spendOperatorRoundForTests(closeId);
  await changesRound(closeId);
  await changesRound(closeId);
  assert.deepEqual(budget(closeId), [2, 2]);
  const closed = resolveHumanActionAndAdvance(openExhausted(closeId)!.id, "yusuke", "close");
  assert.equal(closed.ok, true);
  const afterClose = getIssue(closeId)!;
  assert.equal(afterClose.status, "closed");
  assert.deepEqual([afterClose.currentRound, afterClose.maxReviewRounds, afterClose.reviewAllowance], [2, 2, 2]);
});

// NOT-1720 repair: an issue configured for 2 rounds that was already retried
// once under the OLD +1 grant has an inflated cumulative limit (3/3). The
// allowance backfill must recover the ORIGINAL configured allowance (2) —
// max_review_rounds minus the prior +1 grants recorded as resolved
// attempts_exhausted:retry actions — so the next explicit retry reaches 4/5,
// not 4/6. This test runs last: it drops the column to simulate a
// pre-migration database and re-runs migrate().
test("NOT-1720: a previously retried issue recovers its original allowance 2 (not the inflated limit 3) and retries to 4/5", async () => {
  const issueId = newIssue({ maxReviewRounds: 2 });
  startWorkflow(issueId);
  spendOperatorRoundForTests(issueId);
  await changesRound(issueId); // round 1 → automatic round 2
  await changesRound(issueId); // round 2 → parks at 2/2
  assert.deepEqual(budget(issueId), [2, 2]);
  const firstAction = openExhausted(issueId)!;
  assert.ok(firstAction);

  // Simulate the OLD grant: resolving attempts_exhausted:retry bumped
  // current_round AND max_review_rounds by one (2/2 → 3/3) and parked again.
  // Recorded exactly as the old normal path did: the action resolved with
  // choice "retry" plus a (non-legacy) human_action.resolved workflow event.
  resolveHumanAction(firstAction.id, "yusuke", { choice: "retry" });
  appendWorkflowEvent({
    issueId,
    workflowInstanceId: firstAction.workflowInstanceId,
    type: "human_action.resolved",
    actorType: "human",
    actorRef: "yusuke",
    stage: "repairing",
    round: 2,
    payload: { actionType: "attempts_exhausted", choice: "retry" },
  });
  getDb().prepare("UPDATE issues SET current_round = 3, max_review_rounds = 3 WHERE id = ?").run(issueId);
  const secondAction = createHumanAction({
    issueId,
    workflowInstanceId: firstAction.workflowInstanceId,
    actionType: "attempts_exhausted",
    reason: "Review rounds exhausted.",
    question: "Retry?",
  });
  assert.deepEqual(budget(issueId), [3, 3], "the old +1 grant inflated the cumulative limit to 3");

  // Simulate a pre-NOT-1720 database (no allowance column) and re-run the
  // boot migration: the backfill must subtract the prior +1 grant.
  getDb().exec("ALTER TABLE issues DROP COLUMN review_allowance");
  migrate();
  assert.equal(
    getIssue(issueId)!.reviewAllowance,
    2,
    "recovered allowance is the configured 2, not the inflated limit 3"
  );

  const retried = resolveHumanActionAndAdvance(secondAction.id, "yusuke", "retry");
  assert.equal(retried.ok, true);
  assert.deepEqual(budget(issueId), [4, 5], "the next retry grants the recovered allowance 2");
  assert.equal(getIssue(issueId)!.reviewAllowance, 2);
  assert.deepEqual(pendingFor(issueId), [["developer", 4]]);
});
