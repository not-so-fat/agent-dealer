// packages/server/src/coordinator/commands.test.ts
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cmds-"));

const { migrate, getDb } = await import("../db/index.js");
const { spendOperatorRoundForTests } = await import("../test-support/operator-round.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createAgent } = await import("../repository/agents.js");
const { parseProfileSnapshot } = await import("@agent-dealer/shared");
const { randomUUID } = await import("node:crypto");
const { createIssue, getIssue, updateIssue } = await import("../repository/issues.js");
const { listWorkflowEventsForIssue, getActiveWorkflowInstance } = await import(
  "../repository/workflow-events.js"
);
const { createHumanAction, getHumanAction, listHumanActionsForIssue, resolveHumanAction } = await import(
  "../repository/human-actions.js"
);
const { setResumeLiveHeadReaderForTests } = await import("./resume-live-head.js");
const { listFindingsForIssue, reconcileFinding } = await import("../repository/findings.js");
const { cancelWorkItem, claimWorkItem, listWorkItemsForIssue, getWorkItem, enqueueWorkItem } = await import(
  "../repository/work-items.js"
);
const { createWorkerSession, completeSession, startSession, listWorkerSessionsForIssue } = await import(
  "../repository/worker-sessions.js"
);
const {
  startWorkflow,
  applyCompletion,
  applyParkedEdit,
  capWaitForIssue,
  resolveHumanActionAndAdvance,
  resolveHumanActionAndAdvanceAsync,
  getTaskSnapshot,
  diffTaskSnapshotFromLive,
  canEditParkedIssue,
  parkCapWait,
  TASK_SNAPSHOT_ARTIFACT_KIND,
  checkIssueReadiness,
  abortIssue} = await import("./commands.js");
const { replaceSourceAttachments, listSourceAttachments } = await import("../repository/source-attachments.js");
const { deferLeasedWorkItemForUsageCap } = await import("./usage-cap-defer.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const { listArtifactsForIssue } = await import("../repository/artifacts-for-issue.js");
const { setMergePrForTests, clearFinalizeInflightForTests } = await import("./auto-merge.js");
const { dismissOpenHumanActionsOnTerminalIssues } = await import("./terminal-human-actions.js");
const { stubManagedCloneForTests } = await import("../adapters/managed-repo.js");

before(() => migrate());
beforeEach(() => {
  getDb().exec("DELETE FROM work_items");
  clearFinalizeInflightForTests();
  setMergePrForTests(async () => ({ ok: true }));
  setResumeLiveHeadReaderForTests(null);
  stubManagedCloneForTests("acme/app");
});

interface Opts {
  acceptanceCriteria?: string | null;
  maxReviewRounds?: number;
  maxInfraAttempts?: number;
}
function newIssue(opts: Opts = {}): string {
  return createIssue({
    title: "Coordinate me",
    description: "d",
    acceptanceCriteria: opts.acceptanceCriteria === undefined ? "It works" : opts.acceptanceCriteria ?? undefined,
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: opts.maxReviewRounds ?? 3,
    maxInfraAttempts: opts.maxInfraAttempts ?? 3,
    // NOT-489: omitted now means auto-merge; this suite exercises final human review.
    autoMerge: false,
    source: "manual"}).id;
}

/** Claim the issue's single queued work item (what the effect worker does) and return it. */
function claim(issueId: string) {
  const item = claimWorkItem(`test-${issueId}`, { leaseMs: 60_000 });
  assert.ok(item && item.issueId === issueId, "expected to lease this issue's work item");
  return item!;
}

/**
 * NOT-1257: in-flight caps now reroute or park in applyCompletion, so a
 * parkable cap *wait* (the manual-park surface below) is created through the
 * unchanged pre-spawn deferral instead.
 */
function deferCap(issueId: string, until: string, reason: string): void {
  const item = claim(issueId);
  const issue = getIssue(issueId)!;
  const instance = getActiveWorkflowInstance(issueId)!;
  const res = deferLeasedWorkItemForUsageCap(item, item.leaseToken!, { kind: "usage_capped", until, reason }, issue, instance);
  assert.equal(res.deferred, true);
}

/** Claim + apply the issue's current work item's outcome. */
async function complete(issueId: string, outcome: Parameters<typeof applyCompletion>[2]) {
  const item = claim(issueId);
  return { item, result: await applyCompletion(item.id, item.leaseToken!, outcome) };
}

const okReview = (verdict: "approved" | "changes_requested" | "escalated") =>
  ReviewerResult.parse({
    verdict,
    baseSha: "b",
    headSha: "h",
    acceptanceCriteriaAssessment: "ok",
    evidenceAssessment: "ok",
    findings: [],
    risks: []});
const cleanHandoff = { kind: "clean_handoff", branch: "issue-1", headSha: "abc123", baseSha: "base1", prNumber: 42, prUrl: "https://gh/pr/42" } as const;

test("startWorkflow writes instance + workflow.started + a queued developer work item in one shot", () => {
  const issueId = newIssue();
  const res = startWorkflow(issueId);
  assert.equal(res.ok, true);
  if (res.ok !== true) return;

  assert.equal(getIssue(issueId)!.status, "developing");
  assert.equal(getActiveWorkflowInstance(issueId)!.id, res.instance.id);
  const items = listWorkItemsForIssue(issueId);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "developer");
  assert.equal(items[0].status, "pending");
  assert.deepEqual(listWorkflowEventsForIssue(issueId).map((e) => e.type), ["workflow.started"]);
  assert.equal(listWorkflowEventsForIssue(issueId)[0].workflowInstanceId, res.instance.id);
});

test("startWorkflow freezes a task_snapshot artifact; getTaskSnapshot reads it back over live issue fields", () => {
  const issueId = newIssue();
  startWorkflow(issueId);

  const artifacts = listArtifactsForIssue(issueId).filter((a) => a.kind === TASK_SNAPSHOT_ARTIFACT_KIND);
  assert.equal(artifacts.length, 1);
  const content = JSON.parse(artifacts[0].contentJson!);
  assert.equal(content.title, "Coordinate me");
  assert.equal(content.acceptanceCriteria, "It works");

  const snapshot = getTaskSnapshot(getIssue(issueId)!);
  assert.equal(snapshot.title, "Coordinate me");
  assert.equal(snapshot.baseBranch, "main");
  assert.equal(snapshot.workflowVersion, "dev_reviewer_v1");
});

test("getTaskSnapshot falls back to live issue fields when no snapshot artifact exists", () => {
  const issueId = newIssue();
  const snapshot = getTaskSnapshot(getIssue(issueId)!);
  assert.equal(snapshot.title, "Coordinate me");
  assert.equal(snapshot.acceptanceCriteria, "It works");
});

test("checkIssueReadiness reports missing acceptance criteria and is silent once satisfied", () => {
  const issueId = newIssue({ acceptanceCriteria: null });
  const before = checkIssueReadiness(getIssue(issueId)!);
  assert.equal(before.ok, false);
  assert.deepEqual(before.missing, ["acceptance criteria"]);

  const ready = checkIssueReadiness(getIssue(newIssue())!);
  assert.deepEqual(ready, { ok: true, missing: [] });
});

test("NOT-118: startWorkflow with no acceptance criteria fails the precondition and opens no product_scope_decision", () => {
  const issueId = newIssue({ acceptanceCriteria: null });
  const res = startWorkflow(issueId);
  assert.equal(res.ok, false);
  if (res.ok === false) {
    assert.equal(res.code, 400);
    assert.match(res.error, /acceptance criteria/i);
  }
  assert.equal(getActiveWorkflowInstance(issueId), null);
  assert.equal(getIssue(issueId)!.status, "ready");
  // Under-specified issues wait in the admission queue with a reason — they never open a
  // human action nobody asked for (NOT-118 reverses the pre-start scope gate).
  assert.equal(listHumanActionsForIssue(issueId).length, 0);
});

test("starting after criteria are added closes out a stale product_scope_decision instead of leaving it open", () => {
  const issueId = newIssue({ acceptanceCriteria: null });
  // A reviewer-escalated scope gate (routing.ts) that the operator answered by editing the
  // issue: it must not stay open beside a running workflow.
  const action = createHumanAction({
    issueId,
    actionType: "product_scope_decision",
    reason: "no acceptance criteria",
    question: "Add acceptance criteria",
    responseOptions: [{ choice: "resume", label: "Added — start" }]});

  updateIssue(issueId, { acceptanceCriteria: "It works now" });
  const started = startWorkflow(issueId);
  assert.equal(started.ok, true);

  assert.equal(listHumanActionsForIssue(issueId).find((a) => a.id === action.id)!.status, "resolved");
  assert.equal(getIssue(issueId)!.status, "developing");
});

test("a second startWorkflow while active is rejected with 409", () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  const again = startWorkflow(issueId);
  assert.equal(again.ok, false);
  if (again.ok === false) assert.equal(again.code, 409);
});

test("NOT-88: startWorkflow's 409 while an open human action is blocking names it, instead of an opaque dead end", async () => {
  const issueId = newIssue({ maxInfraAttempts: 0 });
  startWorkflow(issueId);
  await complete(issueId, { kind: "session_failed" }); // infra-exhausted on the first attempt -> policy_escalation

  const action = listHumanActionsForIssue(issueId).find((a) => a.status === "open")!;
  assert.equal(action.actionType, "policy_escalation");

  const again = startWorkflow(issueId);
  assert.equal(again.ok, false);
  if (again.ok === false) {
    assert.equal(again.code, 409);
    assert.match(again.error, /policy_escalation/);
    assert.match(again.error, new RegExp(action.id));
    assert.match(again.error, /resolve/i);
  }
});

test("developer clean handoff → reviewing + a reviewer work item + PR recorded on the issue", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  const { result } = await complete(issueId, cleanHandoff);
  assert.equal(result.applied, true);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "reviewing");
  assert.equal(issue.headSha, "abc123");
  assert.equal(issue.prNumber, 42);
  const reviewerItems = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending" && i.kind === "reviewer");
  assert.equal(reviewerItems.length, 1);
  // The reviewer must be pinned to the coordinator-verified head SHA, not left to a live
  // resolve — a review round found the initial spawn_reviewer projection omitted this.
  assert.deepEqual(JSON.parse(reviewerItems[0].payloadJson!).inputSha, "abc123");
  const types = listWorkflowEventsForIssue(issueId).map((e) => e.type);
  assert.ok(types.includes("worker.completed") && types.includes("pull_request.opened"));
});

test("applyCompletion is idempotent — a duplicate completion (same or stale token) advances the issue once", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  const item = claim(issueId);

  const first = await applyCompletion(item.id, item.leaseToken!, cleanHandoff);
  assert.equal(first.applied, true);
  const second = await applyCompletion(item.id, item.leaseToken!, cleanHandoff);
  assert.equal(second.applied, false);
  if (second.applied === false) assert.equal(second.reason, "already_terminal");
  const third = await applyCompletion(item.id, "some-other-token", cleanHandoff);
  assert.equal(third.applied, false);

  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer").length, 1);
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === "pull_request.opened").length,
    1
  );
});

test("reviewer approved → final_review human action; resolving complete merges and finishes the workflow", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(getIssue(issueId)!.status, "final_review");
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review")!;
  assert.ok(action);

  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "complete");
  assert.equal(resolved.ok, true);
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  assert.equal((resolved as { triggerReflect: boolean }).triggerReflect, true);
  const types = listWorkflowEventsForIssue(issueId).map((e) => e.type);
  assert.ok(types.includes("human_action.resolved") && types.includes("issue.completed"));
});

test("resolving final_review as repair never sets triggerReflect", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review")!;

  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "repair");
  assert.equal(resolved.ok, true);
  assert.equal((resolved as { triggerReflect: boolean }).triggerReflect, false);
});

test("reviewer changes_requested with rounds left → repair round with a fresh developer work item", async () => {
  const issueId = newIssue({ maxReviewRounds: 3 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, {
    kind: "verdict",
    result: {
      ...okReview("changes_requested"),
      findings: [{ fingerprint: "f1", severity: "blocking", title: "Bug", rationale: "why" }]}});

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "repairing");
  assert.equal(issue.currentRound, 2);
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.deepEqual(pending.map((i) => [i.kind, i.round]), [["developer", 2]]);
  assert.equal(listFindingsForIssue(issueId).length, 1);
  assert.ok(listWorkflowEventsForIssue(issueId).map((e) => e.type).includes("repair.started"));
});

test("a later completed review resolves findings it no longer reports and keeps re-reported ones", async () => {
  const issueId = newIssue({ maxReviewRounds: 4 });
  const otherId = newIssue({ maxReviewRounds: 4 });
  reconcileFinding({ issueId: otherId, fingerprint: "f1", severity: "blocking", title: "Other", rationale: "r", round: 1 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  const finding = (fingerprint: string) => ({ fingerprint, severity: "blocking" as const, title: fingerprint, rationale: "why" });
  await complete(issueId, {
    kind: "verdict",
    result: { ...okReview("changes_requested"), findings: [finding("f1"), finding("f2")] }});
  await complete(issueId, cleanHandoff);
  await complete(issueId, {
    kind: "verdict",
    result: { ...okReview("changes_requested"), findings: [finding("f2"), finding("f3")] }});

  const byFp = Object.fromEntries(listFindingsForIssue(issueId).map((f) => [f.fingerprint, f]));
  assert.equal(byFp.f1.status, "resolved");
  assert.equal(byFp.f2.status, "recurring");
  assert.equal(byFp.f2.lastRound, 2);
  assert.equal(byFp.f3.status, "open");
  assert.equal(listFindingsForIssue(otherId)[0].status, "open", "other issues' findings are untouched");
});

// NOT-1145: a reviewer-reported Agent Deck bootstrap failure arrives in a
// verdict envelope but is no completed review either — folded here (not a new
// case) to keep the frozen four-case budget.
test("a failed, verdict-less, or deck-bootstrap-failed reviewer session resolves no findings and submits no review", async () => {
  const issueId = newIssue({ maxReviewRounds: 4, maxInfraAttempts: 5 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, {
    kind: "verdict",
    result: { ...okReview("changes_requested"), findings: [{ fingerprint: "f1", severity: "blocking", title: "Bug", rationale: "why" }] }});
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "session_failed" });
  await complete(issueId, { kind: "stale", currentHeadSha: "head-B" });

  assert.deepEqual(listFindingsForIssue(issueId).map((f) => f.status), ["open"]);

  const eventTypes = () => listWorkflowEventsForIssue(issueId).map((e) => e.type);
  const submittedBefore = eventTypes().filter((t) => t === "review.submitted").length;
  const completedBefore = eventTypes().filter((t) => t === "worker.completed").length;
  assert.equal(submittedBefore, 1, "setup: exactly the round-1 completed review was submitted");

  const bootstrapFailure = (assessment: string, evidence: string, question: string) => ({
    kind: "verdict" as const,
    result: {
      ...okReview("escalated"),
      acceptanceCriteriaAssessment: assessment,
      evidenceAssessment: evidence,
      findings: [],
      risks: [],
      productScopeQuestion: question,
    },
  });

  // First failed bootstrap: same-round retry. The findings-free report must
  // not resolve the still-open round-1 finding, and no review is submitted.
  await complete(issueId, bootstrapFailure(
    "not reviewed: Agent Deck bootstrap stalled before the review",
    "no review evidence collected",
    "get_bound_deck never returned — should I review without the Agent Deck?"
  ));
  assert.deepEqual(listFindingsForIssue(issueId).map((f) => f.status), ["open"], "first bootstrap failure resolves nothing");
  assert.equal(eventTypes().filter((t) => t === "review.submitted").length, submittedBefore);
  assert.equal(getIssue(issueId)!.status, "reviewing");
  assert.deepEqual(
    listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").map((i) => [i.kind, i.round]),
    [["reviewer", 2]],
    "the same review round retries once"
  );

  // Repeated failure (the retry item carries the spent marker): infrastructure
  // escalation, never product_scope_decision, still resolving nothing and
  // submitting no review — the worker failed, it did not complete.
  await complete(issueId, bootstrapFailure(
    "not reviewed",
    "Agent Deck bootstrap failure: get_playbook returned an error: deck unreachable",
    "get_bound_deck timed out again — should I proceed without the deck?"
  ));
  assert.deepEqual(listFindingsForIssue(issueId).map((f) => f.status), ["open"], "repeated bootstrap failure resolves nothing");
  assert.equal(eventTypes().filter((t) => t === "review.submitted").length, submittedBefore, "no review submitted for either failed attempt");
  assert.equal(eventTypes().filter((t) => t === "worker.completed").length, completedBefore, "failed bootstrap attempts are worker.failed, not worker.completed");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const actions = listHumanActionsForIssue(issueId);
  assert.ok(actions.some((a) => a.actionType === "policy_escalation"), "repeated failure escalates as infrastructure");
  assert.ok(!actions.some((a) => a.actionType === "product_scope_decision"), "no product action opens");
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0, "no further retry");
});

// NOT-1797: a coverage-only rejection enqueues ONE guided same-reviewer
// retry whose persisted payload carries the spent marker + the rejection
// text; completing that retry item (read back from the DB) with the same
// coverage gap does not grant a second guided retry.
test("NOT-1797: coverage-only rejection persists the guided-retry marker read from the retry work item payload", async () => {
  const issueId = newIssue({ maxReviewRounds: 3, maxInfraAttempts: 5 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  const reviewerBefore = getIssue(issueId)!.reviewerAgentId;
  const roundBefore = getIssue(issueId)!.currentRound;

  const coverageGapVerdict = {
    kind: "verdict" as const,
    result: {
      ...okReview("changes_requested"),
      acceptanceCriteriaAssessment:
        "not reviewed: incomplete review — coverage gap: src/a.ts lines 201-201 at head h",
      evidenceAssessment: "no review evidence collected",
      findings: [],
      risks: [],
      coverage: {
        baseSha: "b",
        headSha: "h",
        complete: false,
        files: [{ path: "src/a.ts", ranges: [{ start: 1, end: 200 }] }],
        gaps: [{ path: "src/a.ts", start: 201, end: 201 }],
      },
    },
  };

  // First coverage rejection: same reviewer, same head/round, guided marker
  // + rejection text persisted on the queued retry item.
  await complete(issueId, coverageGapVerdict);
  assert.equal(getIssue(issueId)!.reviewerAgentId, reviewerBefore, "no failover reassignment on the first coverage gap");
  assert.equal(getIssue(issueId)!.currentRound, roundBefore, "guided retry stays in the same round");
  assert.equal(getIssue(issueId)!.status, "reviewing");
  const guidedItems = listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer" && i.status === "pending");
  assert.equal(guidedItems.length, 1, "one guided retry is queued");
  const guidedPayload = JSON.parse(guidedItems[0]!.payloadJson!) as Record<string, unknown>;
  assert.equal(guidedPayload.reviewerCoverageGuidedRetry, true, "spent marker persisted on the retry work item");
  assert.match(String(guidedPayload.coverageGuidedRetryReason ?? ""), /coverage gap: src\/a\.ts lines 201-201/);
  assert.match(String(guidedPayload.retryReason ?? ""), /coverage gap: src\/a\.ts lines 201-201/);

  // Completing the guided retry (claimed from the persisted queue — the
  // marker is read from its payload) with the same coverage gap must NOT
  // grant a second guided retry: the next item carries the spent marker
  // forward without a new guided prompt reason.
  await complete(issueId, coverageGapVerdict);
  const nextItems = listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer" && i.status === "pending");
  assert.equal(nextItems.length, 1, "the spent route still queues at most one retry");
  const nextPayload = JSON.parse(nextItems[0]!.payloadJson!) as Record<string, unknown>;
  assert.equal(nextPayload.reviewerCoverageGuidedRetry, true, "spent marker survives — no second guided retry is armed");
  assert.equal(nextPayload.coverageGuidedRetryReason, undefined, "no second guided prompt reason is issued");
});

test("reviewer changes_requested at the round limit → attempts_exhausted", async () => {
  const issueId = newIssue({ maxReviewRounds: 1 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  spendOperatorRoundForTests(issueId); // NOT-961: park instead of the one operator round
  await complete(issueId, { kind: "verdict", result: okReview("changes_requested") });

  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(
    listHumanActionsForIssue(issueId).find((a) => a.status === "open")!.actionType,
    "attempts_exhausted"
  );
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0);
});

test("developer infra failure retries on the infra budget, not the review-round budget; the reviewer is never involved", async () => {
  const issueId = newIssue({ maxReviewRounds: 3 });
  startWorkflow(issueId);
  await complete(issueId, { kind: "session_failed" });

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "developing");
  assert.equal(issue.currentRound, 1, "an infra failure must not spend a review round");
  assert.equal(issue.infraAttempts, 1);
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.deepEqual(pending.map((i) => [i.kind, i.round]), [["developer", 1]]);
});

test("developer infra failures escalate as policy_escalation (not attempts_exhausted) once the infra-attempt limit is reached", async () => {
  const issueId = newIssue({ maxInfraAttempts: 0 });
  startWorkflow(issueId);
  await complete(issueId, { kind: "session_failed" });

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  assert.equal(issue.currentRound, 1, "review-round budget is untouched by infra exhaustion");
  assert.equal(
    listHumanActionsForIssue(issueId).find((a) => a.status === "open")!.actionType,
    "policy_escalation"
  );
});

test("resolving attempts_exhausted:retry grants one more round instead of instantly re-exhausting", async () => {
  const issueId = newIssue({ maxReviewRounds: 1 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  spendOperatorRoundForTests(issueId); // NOT-961: park instead of the one operator round
  await complete(issueId, { kind: "verdict", result: okReview("changes_requested") });
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.deepEqual([getIssue(issueId)!.currentRound, getIssue(issueId)!.maxReviewRounds], [1, 1]);

  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "attempts_exhausted")!;
  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "retry");
  assert.equal(resolved.ok, true);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "repairing");
  // A "retry" must grant a fresh round, not just re-spend the one that was already
  // exhausted — otherwise the very next changes_requested re-creates attempts_exhausted.
  assert.deepEqual([issue.currentRound, issue.maxReviewRounds], [2, 2]);
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.deepEqual(pending.map((i) => [i.kind, i.round]), [["developer", 2]]);
  // currentIntent's round number must match the round the queued item actually carries.
  assert.equal(issue.currentIntent, "Developer implementing round 2");
});

/** Park an issue at attempts_exhausted (round budget 1, changes requested once). */
async function parkAtAttemptsExhausted(): Promise<{ issueId: string; actionId: string }> {
  const issueId = newIssue({ maxReviewRounds: 1 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  spendOperatorRoundForTests(issueId); // NOT-961: park instead of the one operator round
  await complete(issueId, { kind: "verdict", result: okReview("changes_requested") });
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "attempts_exhausted")!;
  return { issueId, actionId: action.id };
}

const snapshotArtifacts = (issueId: string) =>
  listArtifactsForIssue(issueId).filter((a) => a.kind === TASK_SNAPSHOT_ARTIFACT_KIND);

test("NOT-185/NOT-358: canEditParkedIssue is true only at an open attempts_exhausted or policy_escalation with nothing pending or leased", async () => {
  const { issueId } = await parkAtAttemptsExhausted();
  assert.equal(canEditParkedIssue(getIssue(issueId)!), true);

  // NOT-358: a policy_escalation park (e.g. after a developer budget failure) is
  // editable the same way, so the owner can swap agents and resume in place.
  const cappedId = newIssue({ maxInfraAttempts: 0 });
  startWorkflow(cappedId);
  await complete(cappedId, { kind: "session_failed" });
  assert.equal(
    listHumanActionsForIssue(cappedId).find((a) => a.status === "open")!.actionType,
    "policy_escalation"
  );
  assert.equal(canEditParkedIssue(getIssue(cappedId)!), true);

  const instance = getActiveWorkflowInstance(issueId)!;
  const item = enqueueWorkItem({
    issueId,
    workflowInstanceId: instance.id,
    kind: "developer",
    round: 1,
    payload: {},
    idempotencyKey: `${instance.id}:test:pending`,
  });
  assert.equal(canEditParkedIssue(getIssue(issueId)!), false, "a pending work item blocks the edit");
  const leased = claim(issueId);
  assert.equal(leased.id, item.id);
  assert.equal(canEditParkedIssue(getIssue(issueId)!), false, "a leased work item blocks the edit");
  cancelWorkItem(item.id);
  assert.equal(canEditParkedIssue(getIssue(issueId)!), true);

  const other = newIssue();
  startWorkflow(other);
  assert.equal(canEditParkedIssue(getIssue(other)!), false, "a running issue is not editable");
});

test("NOT-185: retry after an edit freezes a new snapshot, records a refresh event, and both roles read it", async () => {
  const { issueId, actionId } = await parkAtAttemptsExhausted();
  assert.equal(snapshotArtifacts(issueId).length, 1);
  updateIssue(issueId, { description: "d2", acceptanceCriteria: "It works, and also does Y" });

  const resolved = resolveHumanActionAndAdvance(actionId, "yusuke", "retry");
  assert.equal(resolved.ok, true);

  assert.equal(snapshotArtifacts(issueId).length, 2);
  const snap = getTaskSnapshot(getIssue(issueId)!);
  assert.equal(snap.description, "d2");
  assert.equal(snap.acceptanceCriteria, "It works, and also does Y");
  assert.equal(snap.title, "Coordinate me");

  const events = listWorkflowEventsForIssue(issueId);
  const refreshed = events.filter((e) => e.type === "task_snapshot.refreshed");
  assert.equal(refreshed.length, 1);
  assert.deepEqual(JSON.parse(refreshed[0].payloadJson!).changedFields, ["description", "acceptanceCriteria"]);
  assert.equal(refreshed[0].actorType, "human");
  // The refresh lands before the next developer round is announced.
  const types = events.map((e) => e.type);
  assert.ok(types.indexOf("task_snapshot.refreshed") < types.lastIndexOf("repair.started"));
  assert.deepEqual(
    listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").map((i) => [i.kind, i.round]),
    [["developer", 2]]
  );
});

test("NOT-185: retry with no edit creates no new snapshot artifact or refresh event", async () => {
  const { issueId, actionId } = await parkAtAttemptsExhausted();
  const resolved = resolveHumanActionAndAdvance(actionId, "yusuke", "retry");
  assert.equal(resolved.ok, true);
  assert.equal(snapshotArtifacts(issueId).length, 1);
  assert.equal(listWorkflowEventsForIssue(issueId).filter((e) => e.type === "task_snapshot.refreshed").length, 0);
});

test("NOT-185: closing an edited attempts_exhausted issue does not re-freeze the snapshot", async () => {
  const { issueId, actionId } = await parkAtAttemptsExhausted();
  updateIssue(issueId, { title: "Renamed" });
  const resolved = resolveHumanActionAndAdvance(actionId, "yusuke", "close");
  assert.equal(resolved.ok, true);
  assert.equal(snapshotArtifacts(issueId).length, 1);
});

/** NOT-422: park at an active-workflow `product_scope_decision` the way a reviewer's escalated verdict does. */
async function parkAtProductScope(): Promise<{ issueId: string; actionId: string }> {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, {
    kind: "verdict",
    result: { ...okReview("escalated"), productScopeQuestion: "Should deleted users retain sessions?" },
  });
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "product_scope_decision")!;
  return { issueId, actionId: action.id };
}

test("NOT-422: canEditParkedIssue is true at an open product_scope_decision with nothing pending or leased", async () => {
  const { issueId } = await parkAtProductScope();
  assert.equal(canEditParkedIssue(getIssue(issueId)!), true);

  const instance = getActiveWorkflowInstance(issueId)!;
  const item = enqueueWorkItem({
    issueId,
    workflowInstanceId: instance.id,
    kind: "developer",
    round: 1,
    payload: {},
    idempotencyKey: `${instance.id}:test:n422-pending`,
  });
  assert.equal(canEditParkedIssue(getIssue(issueId)!), false, "a pending work item blocks the edit");
  const leased = claim(issueId);
  assert.equal(leased.id, item.id);
  assert.equal(canEditParkedIssue(getIssue(issueId)!), false, "a leased work item blocks the edit");
  cancelWorkItem(item.id);
  assert.equal(canEditParkedIssue(getIssue(issueId)!), true);
});

test("NOT-422: other open action types keep the parked-edit surface closed", async () => {
  const { issueId, actionId } = await parkAtProductScope();
  // Close the scope decision without advancing (repository-level): needs_human +
  // active workflow + no open action is not contract-editable.
  resolveHumanAction(actionId, "test", { choice: "resume" });
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(canEditParkedIssue(getIssue(issueId)!), false, "no open action");
  // And a non-contract-editable open action does not open it either.
  createHumanAction({
    issueId,
    actionType: "final_review",
    reason: "r",
    question: "q",
    responseOptions: [{ choice: "merge", label: "Merge" }],
  });
  assert.equal(canEditParkedIssue(getIssue(issueId)!), false, "final_review is not contract-editable");
  // applyParkedEdit fails closed the same way, with no row or event change.
  const before = getIssue(issueId)!;
  const eventsBefore = listWorkflowEventsForIssue(issueId).length;
  const refused = applyParkedEdit(issueId, { title: "Nope" });
  assert.equal(refused.ok, false);
  if (refused.ok !== false) return;
  assert.equal(refused.code, 409);
  assert.deepEqual(getIssue(issueId)!, before);
  assert.equal(listWorkflowEventsForIssue(issueId).length, eventsBefore);
});

test("NOT-422: applyParkedEdit at a scope pause accepts task text but rejects swaps, locked fields, pending items and running sessions", async () => {
  const { issueId, actionId } = await parkAtProductScope();
  const before = getIssue(issueId)!;

  const edited = applyParkedEdit(issueId, {
    title: "Rescoped title",
    description: "d2",
    acceptanceCriteria: "It works, and also does Y",
  });
  assert.equal(edited.ok, true);
  if (edited.ok !== true) return;
  assert.equal(edited.issue.title, "Rescoped title");
  assert.equal(edited.issue.description, "d2");
  assert.equal(edited.issue.acceptanceCriteria, "It works, and also does Y");
  // Everything else stays as the running workflow saw it, the scope action
  // stays open, and the snapshot still carries the old text until Resume.
  assert.equal(edited.issue.repo, before.repo);
  assert.equal(edited.issue.baseBranch, before.baseBranch);
  assert.equal(edited.issue.developerAgentId, before.developerAgentId);
  assert.equal(edited.issue.reviewerAgentId, before.reviewerAgentId);
  assert.equal(edited.issue.branch, before.branch);
  assert.equal(edited.issue.headSha, before.headSha);
  assert.equal(getHumanAction(actionId)!.status, "open");
  assert.equal(snapshotArtifacts(issueId).length, 1);
  assert.equal(getTaskSnapshot(getIssue(issueId)!).description, "d");

  // An agent swap at a scope pause is a 409 — the task-text allowlist names no roles.
  const swap = applyParkedEdit(issueId, { developerAgentId: BUILTIN_AGENT_CURSOR_ID });
  assert.equal(swap.ok, false);
  if (swap.ok !== false) return;
  assert.equal(swap.code, 409);
  assert.match(swap.error, /Only title, description and acceptanceCriteria can be edited while parked/);
  assert.equal(getIssue(issueId)!.developerAgentId, before.developerAgentId);

  for (const patch of [{ repo: "acme/other" }, { maxReviewRounds: 5 }, { autoMerge: true }]) {
    const blocked = applyParkedEdit(issueId, patch);
    assert.equal(blocked.ok, false, JSON.stringify(patch));
    if (blocked.ok !== false) return;
    assert.equal(blocked.code, 409);
  }

  // A pending work item blocks the edit; cancelling it re-opens the surface.
  const instance = getActiveWorkflowInstance(issueId)!;
  const item = enqueueWorkItem({
    issueId,
    workflowInstanceId: instance.id,
    kind: "developer",
    round: 1,
    payload: {},
    idempotencyKey: `${instance.id}:test:n422-pending-2`,
  });
  const queued = applyParkedEdit(issueId, { title: "Racing edit" });
  assert.equal(queued.ok, false);
  if (queued.ok !== false) return;
  assert.equal(queued.code, 409);
  cancelWorkItem(item.id);
  assert.equal(applyParkedEdit(issueId, { title: "After cancel" }).ok, true);

  // An actively running session blocks the edit even with nothing pending/leased.
  const session = createWorkerSession({
    issueId,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: "claude_code",
  });
  startSession(session.id);
  const running = applyParkedEdit(issueId, { title: "Racing session" });
  assert.equal(running.ok, false);
  if (running.ok !== false) return;
  assert.equal(running.code, 409);
  assert.match(running.error, /actively running session/);
  completeSession(session.id, { status: "done" });
  const afterSession = applyParkedEdit(issueId, { title: "After session" });
  assert.equal(afterSession.ok, true);
});

test("NOT-422: product-scope resume after an edit freezes one new snapshot before repair.started, note still riding", async () => {
  const { issueId, actionId } = await parkAtProductScope();
  assert.equal(snapshotArtifacts(issueId).length, 1);
  updateIssue(issueId, { description: "d2", acceptanceCriteria: "It works, and also does Y" });

  const resolved = resolveHumanActionAndAdvance(actionId, "yusuke", "resume", { note: "Scope says Y" });
  assert.equal(resolved.ok, true);

  assert.equal(snapshotArtifacts(issueId).length, 2);
  const snap = getTaskSnapshot(getIssue(issueId)!);
  assert.equal(snap.description, "d2");
  assert.equal(snap.acceptanceCriteria, "It works, and also does Y");
  assert.equal(snap.title, "Coordinate me");

  const events = listWorkflowEventsForIssue(issueId);
  const refreshed = events.filter((e) => e.type === "task_snapshot.refreshed");
  assert.equal(refreshed.length, 1);
  assert.deepEqual(JSON.parse(refreshed[0].payloadJson!).changedFields, ["description", "acceptanceCriteria"]);
  assert.equal(JSON.parse(refreshed[0].payloadJson!).actionId, actionId);
  assert.equal(refreshed[0].actorType, "human");
  const types = events.map((e) => e.type);
  assert.ok(types.indexOf("task_snapshot.refreshed") < types.lastIndexOf("repair.started"));
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.deepEqual(pending.map((i) => [i.kind, i.round]), [["developer", 1]]);
  // The one-shot scope-decision note still accompanies that same work item.
  assert.equal((JSON.parse(pending[0].payloadJson!) as { scopeDecisionNote?: string }).scopeDecisionNote, "Scope says Y");
});

test("NOT-422: product-scope resume with no edit creates no new snapshot artifact or refresh event", async () => {
  const { issueId, actionId } = await parkAtProductScope();
  const resolved = resolveHumanActionAndAdvance(actionId, "yusuke", "resume");
  assert.equal(resolved.ok, true);
  assert.equal(snapshotArtifacts(issueId).length, 1);
  assert.equal(listWorkflowEventsForIssue(issueId).filter((e) => e.type === "task_snapshot.refreshed").length, 0);
});

test("NOT-422: attachment-only row change re-freezes the manifest on product-scope resume", async () => {
  const { issueId, actionId } = await parkAtProductScope();
  assert.equal(snapshotArtifacts(issueId).length, 1);
  // The post-reload row state with the text untouched: a new file manifest.
  replaceSourceAttachments(issueId, [
    {
      linearAttachmentId: "att-file-1",
      kind: "file",
      title: "repro.tar.gz",
      safeFileName: "repro.tar.gz",
      blobPath: "/blobs/repro.tar.gz",
      contentType: "application/gzip",
      sizeBytes: 12,
      sha256: "v2-sha",
      url: "https://uploads.linear.app/abc/repro.tar.gz",
    },
  ]);
  assert.deepEqual(diffTaskSnapshotFromLive(getIssue(issueId)!), ["sourceAttachments"]);

  const resolved = resolveHumanActionAndAdvance(actionId, "yusuke", "resume");
  assert.equal(resolved.ok, true);

  assert.equal(snapshotArtifacts(issueId).length, 2);
  assert.deepEqual(getTaskSnapshot(getIssue(issueId)!).sourceAttachments, listSourceAttachments(issueId));
  const events = listWorkflowEventsForIssue(issueId);
  const refreshed = events.filter((e) => e.type === "task_snapshot.refreshed");
  assert.equal(refreshed.length, 1);
  assert.deepEqual(JSON.parse(refreshed[0].payloadJson!).changedFields, ["sourceAttachments"]);
  const types = events.map((e) => e.type);
  assert.ok(types.indexOf("task_snapshot.refreshed") < types.lastIndexOf("repair.started"));
});

test("NOT-422: product-scope resume with an unchanged attachment manifest creates no refresh", async () => {
  const issueId = newIssue();
  replaceSourceAttachments(issueId, [
    {
      linearAttachmentId: "att-file-1",
      kind: "file",
      title: "repro.tar.gz",
      safeFileName: "repro.tar.gz",
      blobPath: "/blobs/repro.tar.gz",
      contentType: "application/gzip",
      sizeBytes: 12,
      sha256: "v1-sha",
      url: "https://uploads.linear.app/abc/repro.tar.gz",
    },
    { linearAttachmentId: "att-link-1", kind: "link", title: "Design doc", url: "https://docs.example.com/spec" },
  ]);
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, {
    kind: "verdict",
    result: { ...okReview("escalated"), productScopeQuestion: "Still needed?" },
  });
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "product_scope_decision")!;
  // Rows frozen at start, untouched since — the diff must be empty, not a
  // false-positive manifest change from the row round-trip.
  assert.deepEqual(diffTaskSnapshotFromLive(getIssue(issueId)!), []);
  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);
  assert.equal(snapshotArtifacts(issueId).length, 1);
  assert.equal(listWorkflowEventsForIssue(issueId).filter((e) => e.type === "task_snapshot.refreshed").length, 0);
});

test("resolving policy_escalation:resume resets the infra-attempt budget without spending a review round", async () => {
  const issueId = newIssue({ maxInfraAttempts: 1 });
  startWorkflow(issueId);
  await complete(issueId, { kind: "session_failed" }); // attempt 1: retries (0 < 1)
  await complete(issueId, { kind: "session_failed" }); // attempt 2: exhausts (1 < 1 is false)
  const before = getIssue(issueId)!;
  assert.equal(before.status, "needs_human");
  assert.equal(before.infraAttempts, 1);

  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation")!;
  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "developing");
  assert.equal(issue.infraAttempts, 0, "resuming past an infra escalation resets the infra budget");
  assert.equal(issue.currentRound, before.currentRound, "an infra resume must not spend a review round");
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.deepEqual(pending.map((i) => i.kind), ["developer"]);
  // currentIntent must say the round that's actually queued (unchanged), not currentRound + 1.
  assert.equal(issue.currentIntent, `Developer implementing round ${before.currentRound}`);
});

test("resolving policy_escalation:resume after a reviewer-side infra exhaustion re-queues a REVIEWER at the pinned head, not a developer", async () => {
  const issueId = newIssue({ maxInfraAttempts: 0 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff); // -> reviewing, headSha pinned to cleanHandoff.headSha
  await complete(issueId, { kind: "session_failed" }); // 0 infra attempts allowed -> exhausts immediately

  const before = getIssue(issueId)!;
  assert.equal(before.status, "needs_human");
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation")!;
  assert.deepEqual(JSON.parse(action.continuationPreviewJson!), {
    resumeRole: "reviewer",
    resumeHeadSha: cleanHandoff.headSha});

  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "reviewing", "nothing was wrong with the code — resuming re-reviews, it doesn't restart development");
  assert.equal(issue.currentOwner, "reviewer");
  assert.equal(issue.currentRound, before.currentRound, "an infra resume must not spend a review round");
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.deepEqual(pending.map((i) => i.kind), ["reviewer"]);
  assert.equal(JSON.parse(pending[0].payloadJson!).inputSha, cleanHandoff.headSha);
  // The action's own labels must match the operation it actually resumes.
  assert.match(action.question, /Retry the review/);
  assert.deepEqual(JSON.parse(action.responseOptionsJson!), [
    { choice: "resume", label: "Retry review" },
    { choice: "close", label: "Close" },
  ]);
});

test("resolving a reviewer-origin escalation records human_action.resolved under 'reviewing' and never emits repair.started", async () => {
  const issueId = newIssue({ maxInfraAttempts: 0 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "session_failed" });
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation")!;
  resolveHumanActionAndAdvance(action.id, "yusuke", "resume");

  const events = listWorkflowEventsForIssue(issueId);
  const resolvedEvent = [...events].reverse().find((e) => e.type === "human_action.resolved")!;
  assert.equal(resolvedEvent.stage, "reviewing", "the resume's own events must reflect the status it actually resumes to");
  assert.ok(!events.some((e) => e.type === "repair.started"), "a reviewer resume is a review retry, not a repair round");
});

test("a reviewer head that cycles A→B→A does not collide with the original A enqueue's idempotency key", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff); // reviewer queued pinned to cleanHandoff.headSha ("A")
  await complete(issueId, { kind: "stale", currentHeadSha: "head-B" }); // -> reviewing at B, infraAttempts 1

  const afterB = getIssue(issueId)!;
  assert.equal(afterB.headSha, "head-B");
  assert.equal(afterB.infraAttempts, 1);

  await complete(issueId, { kind: "stale", currentHeadSha: cleanHandoff.headSha }); // cycles back to A
  const afterA = getIssue(issueId)!;
  assert.equal(afterA.headSha, cleanHandoff.headSha);
  assert.equal(afterA.infraAttempts, 2);
  assert.equal(afterA.status, "reviewing");

  // Without an attempt number in the key, this enqueue would derive the SAME idempotency
  // key as the original A enqueue (same instance/round/head) and collide with that now-
  // terminal work item, silently returning it instead of creating a new pending one.
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer" && i.status === "pending");
  assert.equal(pending.length, 1, "a fresh reviewer item must be queued at the re-cycled head, not dropped via a key collision");
  assert.equal(JSON.parse(pending[0].payloadJson!).inputSha, cleanHandoff.headSha);
});

test("a stale review that exhausts the infra budget still records the newly observed head; resuming queues the reviewer there, not at the old pinned SHA", async () => {
  const issueId = newIssue({ maxInfraAttempts: 0 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff); // reviewing at cleanHandoff.headSha ("A")
  await complete(issueId, { kind: "stale", currentHeadSha: "head-B" }); // 0 infra attempts allowed -> exhausts on this very stale event

  const before = getIssue(issueId)!;
  assert.equal(before.status, "needs_human");
  assert.equal(before.headSha, "head-B", "the newly observed head must be recorded even though no reviewer ran there yet");
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation")!;
  assert.deepEqual(JSON.parse(action.continuationPreviewJson!), { resumeRole: "reviewer", resumeHeadSha: "head-B" });

  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, "reviewer");
  assert.equal(
    JSON.parse(pending[0].payloadJson!).inputSha,
    "head-B",
    "resuming must review the newly observed head, not the stale SHA that was pinned before the head moved"
  );
});

/** A reviewer escalation pinned at the pre-fix head; the injected live head moved on. */
async function openReviewerEscalationPinnedAtCleanHandoff() {
  const issueId = newIssue({ maxInfraAttempts: 0 });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff); // -> reviewing, pinned at cleanHandoff.headSha, PR #42
  await complete(issueId, { kind: "session_failed" }); // 0 infra attempts allowed -> exhausts
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation")!;
  assert.deepEqual(JSON.parse(action.continuationPreviewJson!), {
    resumeRole: "reviewer",
    resumeHeadSha: cleanHandoff.headSha});
  return { issueId, action };
}

const liveHeadB = "d369964abcdef0123456789abcdef0123456789ab";

test("NOT-226: reviewer resume re-pins to the PR live head when the branch moved while parked", async () => {
  const { issueId, action } = await openReviewerEscalationPinnedAtCleanHandoff();
  const before = getIssue(issueId)!;
  const instanceId = getActiveWorkflowInstance(issueId)!.id;

  setResumeLiveHeadReaderForTests(async () => liveHeadB);
  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "reviewing");
  assert.equal(issue.currentOwner, "reviewer");
  assert.equal(issue.currentRound, before.currentRound, "a re-pin must not spend a review round");
  assert.equal(issue.infraAttempts, 0, "round and infra reset behavior is unchanged");
  assert.equal(issue.headSha, liveHeadB, "issues.head_sha moves to the live head");
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, "reviewer");
  assert.equal(JSON.parse(pending[0].payloadJson!).inputSha, liveHeadB);
  assert.equal(
    pending[0].idempotencyKey,
    `${instanceId}:reviewer:resume:${action.id}`,
    "the idempotency key is unchanged, so a double-click still yields one work item"
  );
  assert.equal(
    issue.currentIntent,
    `Reviewer re-evaluating at ${liveHeadB.slice(0, 8)} (was ${cleanHandoff.headSha.slice(0, 8)})`
  );
  assert.deepEqual(JSON.parse(getHumanAction(action.id)!.resolutionJson!), {
    choice: "resume",
    resumedFromHeadSha: cleanHandoff.headSha,
    resumeLiveHeadSha: liveHeadB});
});

test("NOT-226: reviewer resume keeps the pinned head when the live head matches (no re-pin note)", async () => {
  const { issueId, action } = await openReviewerEscalationPinnedAtCleanHandoff();

  setResumeLiveHeadReaderForTests(async () => cleanHandoff.headSha);
  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);

  const issue = getIssue(issueId)!;
  assert.equal(issue.headSha, cleanHandoff.headSha);
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(JSON.parse(pending[0].payloadJson!).inputSha, cleanHandoff.headSha);
  assert.equal(issue.currentIntent, `Reviewer re-evaluating at ${cleanHandoff.headSha.slice(0, 8)}`);
  assert.deepEqual(JSON.parse(getHumanAction(action.id)!.resolutionJson!), { choice: "resume" });
});

test("NOT-226: reviewer resume still succeeds at the pinned head when the live-head lookup throws", async () => {
  const { issueId, action } = await openReviewerEscalationPinnedAtCleanHandoff();

  setResumeLiveHeadReaderForTests(async () => {
    throw new Error("gh is down");
  });
  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "reviewing");
  assert.equal(issue.headSha, cleanHandoff.headSha, "a failed lookup must never re-pin");
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(JSON.parse(pending[0].payloadJson!).inputSha, cleanHandoff.headSha);
  assert.equal(issue.currentIntent, `Reviewer re-evaluating at ${cleanHandoff.headSha.slice(0, 8)}`);
});

test("NOT-226: reviewer resume on an issue with no PR never consults the live head", async () => {
  const issueId = newIssue({ maxInfraAttempts: 0 });
  startWorkflow(issueId); // developing — no handoff yet, so no PR number
  const instanceId = getActiveWorkflowInstance(issueId)!.id;
  // Retire the starter developer item so the resume has exactly one next effect to queue
  // (the one-active work-item index rejects a second pending/leased item per instance).
  cancelWorkItem(listWorkItemsForIssue(issueId)[0].id);
  const action = createHumanAction({
    issueId,
    workflowInstanceId: instanceId,
    actionType: "policy_escalation",
    reason: "reviewer session failed",
    question: "Retry the review, or close the issue?",
    continuationPreview: { resumeRole: "reviewer", resumeHeadSha: "head-A" },
    responseOptions: [
      { choice: "resume", label: "Retry review" },
      { choice: "close", label: "Close" },
    ]});

  setResumeLiveHeadReaderForTests(async () => {
    throw new Error("must not look up a live head without a PR number");
  });
  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "reviewing");
  assert.equal(issue.headSha, null, "no re-pin without a PR");
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(JSON.parse(pending[0].payloadJson!).inputSha, "head-A");
  assert.equal(issue.currentIntent, "Reviewer re-evaluating at head-A");
});

test("NOT-226: developer-role continuations ignore the live head", async () => {
  const issueId = newIssue({ maxInfraAttempts: 1 });
  startWorkflow(issueId);
  await complete(issueId, { kind: "session_failed" }); // attempt 1: retries
  await complete(issueId, { kind: "session_failed" }); // attempt 2: exhausts -> developer continuation
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation")!;
  assert.equal(JSON.parse(action.continuationPreviewJson ?? "null"), null);

  setResumeLiveHeadReaderForTests(async () => liveHeadB);
  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "developing");
  assert.equal(issue.headSha, null, "a developer resume never re-pins a head");
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.deepEqual(pending.map((i) => i.kind), ["developer"]);
  assert.equal(issue.currentIntent, "Developer implementing round 1");
  assert.deepEqual(JSON.parse(getHumanAction(action.id)!.resolutionJson!), { choice: "resume" });
});

test("NOT-226: closing a reviewer escalation never consults the live head", async () => {
  const { issueId, action } = await openReviewerEscalationPinnedAtCleanHandoff();

  setResumeLiveHeadReaderForTests(async () => {
    throw new Error("close must not look up a live head");
  });
  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "close");
  assert.equal(resolved.ok, true);

  assert.equal(getIssue(issueId)!.status, "closed");
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0);
});

test("fail → retry → exhaust → resume → fail again does not collide with the pre-escalation retry's idempotency key", async () => {
  // Reproduces the reviewer's report: policy_escalation:resume resets infraAttempts to 0,
  // so an automatic retry after resuming can re-derive the exact (round, infraAttempts)
  // pair an earlier, now-terminal, PRE-escalation retry already used — an
  // infraAttempts-keyed enqueue would then collide and silently return that old row.
  const issueId = newIssue({ maxInfraAttempts: 1 });
  startWorkflow(issueId);

  await complete(issueId, { kind: "session_failed" }); // attempt 1: retries (infraAttempts 0 -> 1)
  const firstRetryItem = listWorkItemsForIssue(issueId).find((i) => i.status === "pending")!;
  assert.equal(getIssue(issueId)!.infraAttempts, 1);

  await complete(issueId, { kind: "session_failed" }); // attempt 2: exhausts (1 < 1 is false) -> policy_escalation
  assert.equal(getIssue(issueId)!.status, "needs_human");

  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation")!;
  resolveHumanActionAndAdvance(action.id, "yusuke", "resume"); // resets infraAttempts to 0
  assert.equal(getIssue(issueId)!.infraAttempts, 0);

  await complete(issueId, { kind: "session_failed" }); // attempt after resume: retries again (0 -> 1) — SAME (round, infraAttempts) pair as the very first retry above

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "developing", "must still have live work, not silently stranded");
  assert.equal(issue.infraAttempts, 1);
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1, "a fresh item must be enqueued — the old (round, infraAttempts)-keyed row must not be silently reused");
  assert.notEqual(pending[0].id, firstRetryItem.id, "must be a NEW work item, not the pre-escalation retry's now-terminal row");
});

test("NOT-333: a resume round that pushes nothing still enqueues a fresh reviewer instead of deduping against the terminal one", async () => {
  // The NOT-200 shape: reviewer round 1 at head H escalates with a product scope
  // question, the human resumes, and the developer round changes nothing — so its
  // handoff re-derives the exact idempotency key of the already-done reviewer item.
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  const firstReviewer = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer")!;
  await complete(issueId, {
    kind: "verdict",
    result: { ...okReview("escalated"), productScopeQuestion: "Should deleted users retain sessions?" },
  });

  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "product_scope_decision")!;
  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);
  assert.equal(getIssue(issueId)!.status, "developing");

  // The resume round pushes nothing: the handoff carries the very same head SHA.
  const { result } = await complete(issueId, cleanHandoff);
  assert.equal(result.applied, true);
  assert.equal(getIssue(issueId)!.status, "reviewing");
  assert.equal(getWorkItem(firstReviewer.id)!.status, "done");

  const reviewers = listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer");
  const pending = reviewers.filter((i) => i.status === "pending");
  assert.equal(pending.length, 1, "a fresh reviewer round must be queued, not dropped via a key collision");
  assert.notEqual(pending[0].id, firstReviewer.id, "must be a NEW work item, not the escalated round's now-terminal row");
  assert.match(pending[0].idempotencyKey!, /:retry-of:/, "the terminal duplicate is disambiguated like an infra retry");
  assert.equal(JSON.parse(pending[0].payloadJson!).inputSha, cleanHandoff.headSha);
});

test("NOT-333: a duplicate developer completion while the reviewer is still pending or leased enqueues no second reviewer", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  const item = claim(issueId);

  const first = await applyCompletion(item.id, item.leaseToken!, cleanHandoff);
  assert.equal(first.applied, true);
  // A retried callback redelivers the same completion while the reviewer is pending.
  const second = await applyCompletion(item.id, item.leaseToken!, cleanHandoff);
  assert.equal(second.applied, false);

  // Same while the reviewer is leased — still exactly one active reviewer row.
  const reviewer = claim(issueId);
  assert.equal(reviewer.kind, "reviewer");
  const third = await applyCompletion(item.id, item.leaseToken!, cleanHandoff);
  assert.equal(third.applied, false);

  const active = listWorkItemsForIssue(issueId).filter(
    (i) => i.kind === "reviewer" && (i.status === "pending" || i.status === "leased")
  );
  assert.equal(active.length, 1);
  assert.equal(active[0].id, reviewer.id);
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer").length, 1);
});

test("resolving product_scope_decision:resume after a reviewer's escalated+question resumes as the developer", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, {
    kind: "verdict",
    result: { ...okReview("escalated"), productScopeQuestion: "Should deleted users retain sessions?" },
  });

  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "product_scope_decision")!;
  assert.ok(action, "true product escalate opens product_scope_decision, not policy_escalation");

  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "developing");
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.deepEqual(pending.map((i) => i.kind), ["developer"]);
});

test("NOT-150: bare escalated verdict remaps to automatic repair, not policy_escalation", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("escalated") });

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "repairing");
  assert.ok(!listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation"));
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.kind === "developer" && i.status === "pending").length, 1);
  const findings = listFindingsForIssue(issueId);
  assert.ok(
    findings.some((f) => f.severity === "blocking"),
    "bare escalate remap must thread a blocking finding into repair"
  );
});

test("a stale review re-queues a reviewer at the new head without consuming a round", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  const before = getIssue(issueId)!.currentRound;
  await complete(issueId, { kind: "stale", currentHeadSha: "newhead9" });

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "reviewing");
  assert.equal(issue.currentRound, before);
  assert.equal(issue.headSha, "newhead9");
  assert.deepEqual(
    listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").map((i) => i.kind),
    ["reviewer"]
  );
});

test("applyCompletion on an unknown / never-leased work item is a no-op", async () => {
  assert.deepEqual(await applyCompletion("missing", "tok", { kind: "no_pr" }), {
    applied: false,
    reason: "not_found"});

  const issueId = newIssue();
  startWorkflow(issueId);
  const pendingId = listWorkItemsForIssue(issueId)[0].id; // never leased
  const res = await applyCompletion(pendingId, "tok", { kind: "no_pr" });
  assert.equal(res.applied, false);
  if (res.applied === false) assert.equal(res.reason, "lease_lost");
  assert.equal(getWorkItem(pendingId)!.status, "pending");
});

test("pre-start product_scope_decision: resolving without criteria leaves the action open", () => {
  const issueId = newIssue({ acceptanceCriteria: null });
  const actionId = createHumanAction({
    issueId,
    actionType: "product_scope_decision",
    reason: "no acceptance criteria",
    question: "Add acceptance criteria",
    responseOptions: [{ choice: "resume", label: "Added — start" }]}).id;

  const bad = resolveHumanActionAndAdvance(actionId, "yusuke", "resume");
  assert.equal(bad.ok, false);
  assert.equal(listHumanActionsForIssue(issueId)[0].status, "open");
  assert.equal(getActiveWorkflowInstance(issueId), null);

  // criteria added → resolve now starts the workflow atomically
  getDb().prepare("UPDATE issues SET acceptance_criteria = 'Now testable' WHERE id = ?").run(issueId);
  const good = resolveHumanActionAndAdvance(actionId, "yusuke", "resume");
  assert.equal(good.ok, true);
  if (good.ok) assert.equal(good.restarted, true);
  assert.equal(listHumanActionsForIssue(issueId)[0].status, "resolved");
  assert.equal(getActiveWorkflowInstance(issueId)!.workflowVersion, "dev_reviewer_v1");
});

test("abortIssue closes a pre-start issue with no active workflow", () => {
  const issueId = newIssue();
  const result = abortIssue(issueId, "yusuke");
  assert.deepEqual(result, { ok: true, issueStatus: "closed", alreadyClosed: false });
  assert.equal(getIssue(issueId)!.status, "closed");
  const events = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.closed");
  assert.equal(events.length, 1);
  assert.equal(events[0].payloadJson, JSON.stringify({ reason: "aborted_by_user" }));
});

test("abortIssue mid-workflow cancels the pending work item, closes the instance, and emits one issue.closed event", () => {
  const issueId = newIssue();
  const started = startWorkflow(issueId);
  assert.equal(started.ok, true);
  const pendingItemId = listWorkItemsForIssue(issueId)[0].id;

  const result = abortIssue(issueId, "yusuke");
  assert.deepEqual(result, { ok: true, issueStatus: "closed", alreadyClosed: false });

  assert.equal(getWorkItem(pendingItemId)!.status, "cancelled");
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "closed");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  assert.equal(events(issueId).filter((e) => e.type === "issue.closed").length, 1);
});

test("abortIssue resolves an open human action and drops it out of the open set", () => {
  const issueId = newIssue({ acceptanceCriteria: null });
  const action = createHumanAction({
    issueId,
    actionType: "product_scope_decision",
    reason: "no acceptance criteria",
    question: "Add acceptance criteria",
    responseOptions: [{ choice: "resume", label: "Added — start" }]});
  assert.equal(action.status, "open");

  const result = abortIssue(issueId, "yusuke");
  assert.deepEqual(result, { ok: true, issueStatus: "closed", alreadyClosed: false });
  assert.equal(listHumanActionsForIssue(issueId).every((a) => a.status !== "open"), true);
});

test("abortIssue is idempotent once the issue is already closed", () => {
  const issueId = newIssue();
  abortIssue(issueId, "yusuke");
  const before = events(issueId).length;

  const result = abortIssue(issueId, "yusuke");
  assert.deepEqual(result, { ok: true, issueStatus: "closed", alreadyClosed: true });
  assert.equal(events(issueId).length, before, "a repeated abort must not append another event");
});

test("abortIssue on an already-done issue is a no-op", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });
  const finalReviewAction = listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review" && a.status === "open")!;
  const resolved = await resolveHumanActionAndAdvanceAsync(finalReviewAction.id, "yusuke", "complete");
  assert.equal(resolved.ok, true);
  assert.equal(getIssue(issueId)!.status, "done");

  const result = abortIssue(issueId, "yusuke");
  assert.deepEqual(result, { ok: true, issueStatus: "done", alreadyClosed: true });
  assert.equal(getIssue(issueId)!.status, "done");
});

test("a resolve landing on closed dismisses every other stacked hold in the same step", () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  const mkHold = (reason: string) =>
    createHumanAction({
      issueId,
      workflowInstanceId: getActiveWorkflowInstance(issueId)!.id,
      actionType: "policy_escalation",
      reason,
      question: reason,
      responseOptions: [
        { choice: "resume", label: "Resume development" },
        { choice: "close", label: "Close" },
      ],
    });
  const older = mkHold("stale-base hold");
  const newer = mkHold("second hold");
  const result = resolveHumanActionAndAdvance(newer.id, "yusuke", "close");
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.issueStatus, "closed");
  assert.equal(getIssue(issueId)!.status, "closed");
  const olderAfter = getHumanAction(older.id)!;
  assert.equal(olderAfter.status, "resolved");
  assert.equal(olderAfter.resolvedBy, "system");
  const resolution = JSON.parse(olderAfter.resolutionJson!) as { choice: string; note: string };
  assert.equal(resolution.choice, "dismissed");
  assert.match(resolution.note, /moved to closed/);
});

async function doneIssueWithStaleHold(): Promise<{ issueId: string; staleId: string }> {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });
  const finalReviewAction = listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review" && a.status === "open")!;
  const resolved = await resolveHumanActionAndAdvanceAsync(finalReviewAction.id, "yusuke", "complete");
  assert.equal(resolved.ok, true);
  assert.equal(getIssue(issueId)!.status, "done");
  const stale = createHumanAction({
    issueId,
    actionType: "policy_escalation",
    reason: "stale-base hold left behind",
    question: "Retry?",
    evidence: { staleBase: true },
    responseOptions: [{ choice: "close", label: "Close" }],
  });
  return { issueId, staleId: stale.id };
}

test("resolve close on a stale hold of a done issue dismisses it and keeps the issue done", async () => {
  const { issueId, staleId } = await doneIssueWithStaleHold();
  const result = await resolveHumanActionAndAdvanceAsync(staleId, "yusuke", "close");
  assert.equal(result.ok, true, JSON.stringify(result));
  if (result.ok) assert.equal(result.issueStatus, "done");
  assert.equal(getIssue(issueId)!.status, "done");
  const after = getHumanAction(staleId)!;
  assert.equal(after.status, "resolved");
  assert.equal((JSON.parse(after.resolutionJson!) as { choice: string }).choice, "dismissed");
});

test("terminal backfill dismisses stale holds on done issues without changing them, sparing exempt actions", async () => {
  const { issueId, staleId } = await doneIssueWithStaleHold();
  const reflection = createHumanAction({
    issueId,
    actionType: "reflection_interaction_required",
    reason: "reflect park",
    question: "Retry?",
    responseOptions: [{ choice: "retry", label: "Retry" }],
  });
  const linearNotice = createHumanAction({
    issueId,
    actionType: "policy_escalation",
    reason: "Linear stale notice",
    question: "Acknowledge?",
    evidence: { linearMergeStale: true },
    responseOptions: [{ choice: "acknowledge", label: "Acknowledge" }],
  });
  const dismissed = dismissOpenHumanActionsOnTerminalIssues();
  assert.ok(dismissed.includes(staleId));
  assert.equal(getHumanAction(staleId)!.status, "resolved");
  assert.equal(getHumanAction(reflection.id)!.status, "open");
  assert.equal(getHumanAction(linearNotice.id)!.status, "open");
  assert.equal(getIssue(issueId)!.status, "done");
  const outcome = (getDb().prepare("SELECT outcome FROM workflow_instances WHERE issue_id = ?").get(issueId) as { outcome: string }).outcome;
  assert.equal(outcome, "done");
});

test("abortIssue cancels a running worker session and terminates its registered process", () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  const item = claim(issueId);
  const session = createWorkerSession({
    issueId,
    role: "developer",
    round: 1,
    agentId: null,
    runtime: "claude_code"});
  startSession(session.id);

  const killed: string[] = [];
  const result = abortIssue(issueId, "yusuke", { killProcess: (id) => (killed.push(id), true) });
  assert.deepEqual(result, { ok: true, issueStatus: "closed", alreadyClosed: false });
  assert.deepEqual(killed, [session.id]);
  assert.equal(listWorkerSessionsForIssue(issueId).find((s) => s.id === session.id)!.status, "cancelled");
  assert.equal(getWorkItem(item.id)!.status, "cancelled");
});

test("a late completion after abort is fenced — applyCompletion is a no-op", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  const item = claim(issueId); // simulates the effect worker already holding the lease

  abortIssue(issueId, "yusuke");
  assert.equal(getIssue(issueId)!.status, "closed");

  // The zombie attempt's own completion arrives after the abort already committed.
  const res = await applyCompletion(item.id, item.leaseToken!, cleanHandoff);
  assert.equal(res.applied, false);
  assert.equal(getIssue(issueId)!.status, "closed", "a late completion must never reopen or mutate a closed issue");
});

function events(issueId: string) {
  return listWorkflowEventsForIssue(issueId);
}

// NOT-184: non-convergence — blocking findings on the same file in 3 consecutive rounds.
type TestFinding = { severity: "blocking" | "non_blocking"; file?: string; title: string };
let findingSeq = 0;

/** One developer handoff + one reviewer changes_requested verdict carrying `findings`. */
async function reviewRound(issueId: string, findings: TestFinding[]) {
  await complete(issueId, cleanHandoff);
  return complete(issueId, {
    kind: "verdict",
    result: {
      ...okReview("changes_requested"),
      // Fresh fingerprints every round, like the real loop — `recurring` must not be what fires.
      findings: findings.map((f) => ({ ...f, fingerprint: `fp-${findingSeq++}`, rationale: "why" })),
    },
  });
}

const blocking = (file: string | undefined, title: string): TestFinding => ({ severity: "blocking", file, title });

function openNonConvergence(issueId: string) {
  return listHumanActionsForIssue(issueId).find(
    (a) => a.status === "open" && a.actionType === "policy_escalation" && a.evidenceJson?.includes("nonConvergence")
  );
}

test("NOT-184: blocking findings on the same file in 3 consecutive rounds raise policy_escalation instead of round 4", async () => {
  const issueId = newIssue({ maxReviewRounds: 10 });
  startWorkflow(issueId);
  await reviewRound(issueId, [blocking("a.mjs", "first bypass")]);
  await reviewRound(issueId, [blocking("a.mjs", "second bypass"), blocking("b.md", "doc gap")]);
  assert.equal(getIssue(issueId)!.status, "repairing");
  await reviewRound(issueId, [blocking("a.mjs", "third bypass"), blocking("c.md", "other")]);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  assert.equal(issue.currentRound, 3, "no repair round is spent while escalating");
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0);

  const action = openNonConvergence(issueId)!;
  assert.ok(action);
  assert.match(action.reason, /a\.mjs/);
  assert.match(action.reason, /rounds 1, 2, 3/);
  assert.doesNotMatch(action.reason, /b\.md|c\.md/);
  const evidence = JSON.parse(action.evidenceJson!);
  assert.deepEqual(evidence.nonConvergence.files, [
    {
      file: "a.mjs",
      rounds: [
        { round: 1, titles: ["first bypass"] },
        { round: 2, titles: ["second bypass"] },
        { round: 3, titles: ["third bypass"] },
      ],
    },
  ]);
  assert.deepEqual(JSON.parse(action.responseOptionsJson!).map((o: { choice: string }) => o.choice), ["resume", "close"]);
});

async function assertNoNonConvergence(rounds: TestFinding[][]) {
  const issueId = newIssue({ maxReviewRounds: 10 });
  startWorkflow(issueId);
  for (const findings of rounds) await reviewRound(issueId, findings);
  assert.equal(getIssue(issueId)!.status, "repairing");
  assert.equal(openNonConvergence(issueId), undefined);
}

test("NOT-184: only two consecutive rounds on a file does not trigger it", () =>
  assertNoNonConvergence([[blocking("a.mjs", "x")], [blocking("a.mjs", "y")]]));

test("NOT-184: a gap round breaks the streak", () =>
  assertNoNonConvergence([[blocking("a.mjs", "x")], [blocking("b.mjs", "y")], [blocking("a.mjs", "z")]]));

test("NOT-184: a different file each round does not trigger it", () =>
  assertNoNonConvergence([[blocking("a.mjs", "x")], [blocking("b.mjs", "y")], [blocking("c.mjs", "z")]]));

test("NOT-184: non-blocking findings and findings without a file do not count", async () => {
  const issueId = newIssue({ maxReviewRounds: 10 });
  startWorkflow(issueId);
  // Round 2 has only a non-blocking finding on a.mjs; round 3 has a blocking one with no file.
  await reviewRound(issueId, [blocking("a.mjs", "x"), blocking(undefined, "no file")]);
  await reviewRound(issueId, [{ severity: "non_blocking", file: "a.mjs", title: "nit" }, blocking(undefined, "no file")]);
  await reviewRound(issueId, [blocking("a.mjs", "z"), blocking(undefined, "no file")]);
  await reviewRound(issueId, [blocking(undefined, "no file")]);
  assert.equal(getIssue(issueId)!.status, "repairing");
  assert.equal(openNonConvergence(issueId), undefined);
});

test("NOT-184: resolving the escalation with resume continues without re-triggering on the same rounds", async () => {
  const issueId = newIssue({ maxReviewRounds: 10 });
  startWorkflow(issueId);
  for (const t of ["x", "y", "z"]) await reviewRound(issueId, [blocking("a.mjs", t)]);
  const action = openNonConvergence(issueId)!;

  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "resume");
  assert.equal(resolved.ok, true);
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "developing");
  assert.equal(issue.currentRound, 4, "resuming spends the repair round the escalation stopped short of");
  assert.deepEqual(
    listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").map((i) => [i.kind, i.round]),
    [["developer", 4]]
  );

  // Rounds 4 and 5 still blocking on a.mjs: rounds 2–4 / 3–5 overlap the escalated rounds, so no trigger.
  await reviewRound(issueId, [blocking("a.mjs", "r4")]);
  assert.equal(getIssue(issueId)!.status, "repairing");
  await reviewRound(issueId, [blocking("a.mjs", "r5")]);
  assert.equal(getIssue(issueId)!.status, "repairing");
  assert.equal(openNonConvergence(issueId), undefined);

  // Three fresh rounds (4, 5, 6) trigger again.
  await reviewRound(issueId, [blocking("a.mjs", "r6")]);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(openNonConvergence(issueId)!.reason, /rounds 4, 5, 6/);
});

/** Swap-target profiles with runtimes distinct from the builtins the issue starts on. */
function n358Agents(): { dev: { id: string }; rev: { id: string } } {
  const deckId = "00000000-0000-4000-a000-000000000358";
  const dev = createAgent({ name: `n358-dev-${Math.random()}`, runtime: "codex_local", deckId });
  const rev = createAgent({ name: `n358-rev-${Math.random()}`, runtime: "cursor_local", deckId });
  return { dev, rev };
}

function reassignedEvents(issueId: string) {
  return listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.reassigned");
}

/** The frozen profile snapshot a resumed round carries — what the next session spawns from. */
function pendingSnapshot(issueId: string, kind: "developer" | "reviewer") {
  const item = listWorkItemsForIssue(issueId).find((i) => i.status === "pending" && i.kind === kind)!;
  assert.ok(item, `expected a pending ${kind} work item`);
  const payload = JSON.parse(item.payloadJson!) as { profileSnapshot?: string };
  const snapshot = parseProfileSnapshot(payload.profileSnapshot)!;
  assert.ok(snapshot, "the resumed round carries a frozen profile snapshot");
  return snapshot;
}

test("NOT-358: applyParkedEdit swaps each role alone and both, keeping worktree, branch and rounds, one reassigned event per swap", async () => {
  const { dev, rev } = n358Agents();
  const { issueId, actionId } = await parkAtAttemptsExhausted();
  const before = getIssue(issueId)!;
  assert.equal(before.branch, "issue-1");

  const devSwap = applyParkedEdit(issueId, { developerAgentId: dev.id });
  assert.equal(devSwap.ok, true);
  if (devSwap.ok !== true) return;
  assert.equal(devSwap.issue.developerAgentId, dev.id);
  assert.equal(devSwap.issue.reviewerAgentId, before.reviewerAgentId);
  assert.equal(devSwap.issue.branch, before.branch);
  assert.deepEqual(
    [devSwap.issue.currentRound, devSwap.issue.maxReviewRounds],
    [before.currentRound, before.maxReviewRounds]
  );
  assert.equal(reassignedEvents(issueId).length, 1);
  assert.deepEqual(JSON.parse(reassignedEvents(issueId)[0]!.payloadJson!), {
    fromRepo: before.repo,
    toRepo: before.repo,
    fromDeveloperAgentId: before.developerAgentId,
    toDeveloperAgentId: dev.id,
    fromReviewerAgentId: before.reviewerAgentId,
    toReviewerAgentId: before.reviewerAgentId,
  });

  const revSwap = applyParkedEdit(issueId, { reviewerAgentId: rev.id });
  assert.equal(revSwap.ok, true);
  if (revSwap.ok !== true) return;
  assert.equal(revSwap.issue.reviewerAgentId, rev.id);
  assert.equal(revSwap.issue.branch, before.branch);
  assert.deepEqual(
    [revSwap.issue.currentRound, revSwap.issue.maxReviewRounds],
    [before.currentRound, before.maxReviewRounds]
  );
  assert.equal(reassignedEvents(issueId).length, 2);

  // Both roles in one call: a single event carrying both changes.
  const both = await parkAtAttemptsExhausted();
  const bothSwap = applyParkedEdit(both.issueId, { developerAgentId: dev.id, reviewerAgentId: rev.id });
  assert.equal(bothSwap.ok, true);
  if (bothSwap.ok !== true) return;
  assert.equal(bothSwap.issue.developerAgentId, dev.id);
  assert.equal(bothSwap.issue.reviewerAgentId, rev.id);
  assert.equal(reassignedEvents(both.issueId).length, 1);

  // Resume freezes the NEW developer profile into the next round's payload — the
  // worker loop builds the spawned session's runtime from exactly this snapshot.
  const resolved = resolveHumanActionAndAdvance(actionId, "yusuke", "retry");
  assert.equal(resolved.ok, true);
  const snapshot = pendingSnapshot(issueId, "developer");
  assert.equal(snapshot.agentId, dev.id);
  assert.equal(snapshot.runtime, "codex_local");
  assert.equal(snapshot.role, "developer");
});

test("NOT-358: applyParkedEdit rejects unknown agents (400), locked fields, pending items and running sessions (409)", async () => {
  const { dev } = n358Agents();
  const { issueId } = await parkAtAttemptsExhausted();
  const before = getIssue(issueId)!;
  const reassignedBefore = reassignedEvents(issueId).length;

  const unknown = applyParkedEdit(issueId, { developerAgentId: randomUUID() });
  assert.equal(unknown.ok, false);
  if (unknown.ok !== false) return;
  assert.equal(unknown.code, 400);
  assert.match(unknown.error, /Unknown agent profile/);
  const unknownRev = applyParkedEdit(issueId, { reviewerAgentId: randomUUID() });
  assert.equal(unknownRev.ok, false);
  if (unknownRev.ok !== false) return;
  assert.equal(unknownRev.code, 400);
  assert.equal(getIssue(issueId)!.developerAgentId, before.developerAgentId);
  assert.equal(getIssue(issueId)!.reviewerAgentId, before.reviewerAgentId);
  assert.equal(reassignedEvents(issueId).length, reassignedBefore);

  for (const patch of [{ repo: "acme/other" }, { maxReviewRounds: 5 }, { autoMerge: true }]) {
    const blocked = applyParkedEdit(issueId, patch);
    assert.equal(blocked.ok, false, JSON.stringify(patch));
    if (blocked.ok !== false) return;
    assert.equal(blocked.code, 409);
  }
  assert.equal(getIssue(issueId)!.maxReviewRounds, before.maxReviewRounds);

  // A pending work item blocks the swap; cancelling it re-opens the surface.
  const instance = getActiveWorkflowInstance(issueId)!;
  const item = enqueueWorkItem({
    issueId,
    workflowInstanceId: instance.id,
    kind: "developer",
    round: 1,
    payload: {},
    idempotencyKey: `${instance.id}:test:n358-pending`,
  });
  const queued = applyParkedEdit(issueId, { developerAgentId: dev.id });
  assert.equal(queued.ok, false);
  if (queued.ok !== false) return;
  assert.equal(queued.code, 409);
  cancelWorkItem(item.id);
  const afterCancel = applyParkedEdit(issueId, { developerAgentId: dev.id });
  assert.equal(afterCancel.ok, true);

  // An actively running session blocks the swap even with nothing pending/leased.
  const session = createWorkerSession({
    issueId,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: "claude_code",
  });
  startSession(session.id);
  const running = applyParkedEdit(issueId, { reviewerAgentId: BUILTIN_AGENT_CLAUDE_ID });
  assert.equal(running.ok, false);
  if (running.ok !== false) return;
  assert.equal(running.code, 409);
  assert.match(running.error, /running session/);
  completeSession(session.id, { status: "done" });
  const afterSession = applyParkedEdit(issueId, { title: "Renamed at park" });
  assert.equal(afterSession.ok, true);
});

test("NOT-358: parkCapWait parks a usage-cap wait for a human; swap + resume continue in the same worktree", async () => {
  const { dev } = n358Agents();
  const issueId = newIssue();
  startWorkflow(issueId);
  const until = new Date(Date.now() + 300_000).toISOString();
  const capReason = "claude_code usage capped — five_hour limit rejected";
  deferCap(issueId, until, capReason);

  const wait = capWaitForIssue(issueId);
  assert.deepEqual(wait, { kind: "usage_capped", until, reason: capReason });

  // The attempt's session and branch predate the park — both must survive it.
  const session = createWorkerSession({
    issueId,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: "claude_code",
  });
  startSession(session.id);
  completeSession(session.id, { status: "done", worktreePath: "/tmp/n358-worktree" });
  const { transitionIssue } = await import("../repository/issues.js");
  transitionIssue(issueId, "developing", { branch: "dealer/n358-park" });

  const parked = parkCapWait(issueId, "op");
  assert.equal(parked.ok, true);
  if (parked.ok !== true) return;
  assert.equal(parked.issueStatus, "needs_human");

  const issue = getIssue(issueId)!;
  assert.equal(issue.currentOwner, "human");
  assert.match(issue.currentIntent ?? "", /five_hour/);
  assert.match(issue.currentIntent ?? "", new RegExp(until.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(issue.branch, "dealer/n358-park");
  assert.deepEqual([issue.currentRound, issue.maxReviewRounds], [1, 3]);

  const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1);
  assert.equal(open[0]!.actionType, "policy_escalation");
  assert.match(open[0]!.reason, /five_hour/);
  assert.match(open[0]!.reason, /wait until/);
  assert.equal(capWaitForIssue(issueId), null, "the wait is cancelled, not deferred again");
  assert.deepEqual(
    listWorkItemsForIssue(issueId).map((i) => i.status),
    ["cancelled"],
    "the deferred wait is cancelled"
  );
  const keptSession = listWorkerSessionsForIssue(issueId).find((s) => s.id === session.id)!;
  assert.equal(keptSession.worktreePath, "/tmp/n358-worktree");

  // Swap while parked, then resume — the next developer round carries the new profile.
  const swapped = applyParkedEdit(issueId, { developerAgentId: dev.id });
  assert.equal(swapped.ok, true);
  const resolved = resolveHumanActionAndAdvance(open[0]!.id, "op", "resume");
  assert.equal(resolved.ok, true);
  if (resolved.ok !== true) return;
  assert.equal(resolved.issueStatus, "developing");
  assert.equal(getIssue(issueId)!.branch, "dealer/n358-park");
  const snapshot = pendingSnapshot(issueId, "developer");
  assert.equal(snapshot.agentId, dev.id);
  assert.equal(snapshot.runtime, "codex_local");
});

test("NOT-358: a parked reviewer usage-cap wait resumes as reviewer", async () => {
  // A reviewer-role wait tags the continuation so resume re-queues a reviewer at the
  // pinned head instead of an unrelated developer round.
  const revId = newIssue();
  startWorkflow(revId);
  await complete(revId, cleanHandoff);
  deferCap(revId, new Date(Date.now() + 300_000).toISOString(), "usage capped");
  assert.equal(capWaitForIssue(revId)?.kind, "usage_capped");
  const revParked = parkCapWait(revId, "op");
  assert.equal(revParked.ok, true);
  const revOpen = listHumanActionsForIssue(revId).filter((a) => a.status === "open");
  assert.equal(revOpen.length, 1);
  const revResumed = resolveHumanActionAndAdvance(revOpen[0]!.id, "op", "resume");
  assert.equal(revResumed.ok, true);
  if (revResumed.ok !== true) return;
  assert.equal(revResumed.issueStatus, "reviewing");
  const pending = listWorkItemsForIssue(revId).filter((i) => i.status === "pending");
  assert.deepEqual(pending.map((i) => i.kind), ["reviewer"]);
  const payload = JSON.parse(pending[0]!.payloadJson!) as { inputSha?: string };
  assert.equal(payload.inputSha, "abc123");
});

test("NOT-358: parkCapWait rejects without a wait, with leased work, or with a running session", async () => {
  const readyId = newIssue();
  const noInstance = parkCapWait(readyId, "op");
  assert.equal(noInstance.ok, false);
  if (noInstance.ok !== false) return;
  assert.equal(noInstance.code, 409);

  const plainId = newIssue();
  startWorkflow(plainId);
  const noWait = parkCapWait(plainId, "op");
  assert.equal(noWait.ok, false);
  if (noWait.ok !== false) return;
  assert.equal(noWait.code, 409);
  assert.match(noWait.error, /usage-cap/);

  const leased = claim(plainId);
  const leasedPark = parkCapWait(plainId, "op");
  assert.equal(leasedPark.ok, false);
  if (leasedPark.ok !== false) return;
  assert.equal(leasedPark.code, 409);
  // The failed park changes nothing: the lease is intact and the issue still develops.
  assert.equal(getIssue(plainId)!.status, "developing");
  assert.equal(getWorkItem(leased.id)!.status, "leased");

  const until = new Date(Date.now() + 300_000).toISOString();
  const deferredRunning = deferLeasedWorkItemForUsageCap(
    leased,
    leased.leaseToken!,
    { kind: "usage_capped", until, reason: "claude_code usage capped — test" },
    getIssue(plainId)!,
    getActiveWorkflowInstance(plainId)!
  );
  assert.equal(deferredRunning.deferred, true);
  const running = createWorkerSession({
    issueId: plainId,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: "claude_code",
  });
  startSession(running.id);
  const runningPark = parkCapWait(plainId, "op");
  assert.equal(runningPark.ok, false);
  if (runningPark.ok !== false) return;
  assert.equal(runningPark.code, 409);
  assert.match(runningPark.error, /running session/);
  assert.equal(getIssue(plainId)!.status, "developing");
  assert.ok(capWaitForIssue(plainId), "the wait survives the rejected park");
});
