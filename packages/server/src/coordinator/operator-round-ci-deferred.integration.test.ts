// A sandbox-unavailable validation command owned by a `[ci]` acceptance
// criterion must not park the operator round on `needs_human` at handoff:
// the round records the command as deferred to CI and the existing
// ready-head PR-checks gate decides — green merges, red does not.
// DB-backed (same harness shape as operator-verification.integration.test.ts).
import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-op-ci-"));

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
const { getOperatorRoundForIssue } = await import("../repository/operator-rounds.js");
const { claimWorkItem } = await import("../repository/work-items.js");
const { startWorkflow, applyCompletion } = await import("./commands.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const {
  setMergePrForTests,
  setReadyCiGateForTests,
  clearFinalizeInflightForTests,
} = await import("./auto-merge.js");
const { stubManagedCloneForTests } = await import("../adapters/managed-repo.js");

const CI_CMD = "bash tests/public-component-install.sh";
const CI_SUMMARY = "not run in this repair sandbox — CI runs it at the final head";
const HEAD1 = "head1";
const HEAD2 = "head2";

const handoff = (headSha: string) => ({
  kind: "clean_handoff" as const,
  branch: "issue-1",
  headSha,
  baseSha: "base1",
  prNumber: 42,
  prUrl: "https://gh/pr/42",
});

const exhaustedVerdict = {
  kind: "verdict" as const,
  result: ReviewerResult.parse({
    verdict: "changes_requested",
    baseSha: "base1",
    headSha: HEAD1,
    acceptanceCriteriaAssessment: "partial",
    evidenceAssessment: "ok",
    findings: [
      { fingerprint: "regression", severity: "blocking", title: "Regression in AC1", rationale: "AC1 broke" },
    ],
    risks: [],
  }),
};

const operatorReport = {
  findings: [
    { fingerprint: "regression", disposition: "fixed", blocking: true, rationale: "Reproduced; fixed." },
  ],
  validation: {
    commands: [
      { command: "npm test -- operator", result: "pass", summary: "ok" },
      { command: CI_CMD, result: "unavailable", summary: CI_SUMMARY },
    ],
    passed: true,
  },
  finalSha: HEAD2,
  exception: null,
};

let merges: Array<{ cwd: string; number: number; expectedHeadSha: string }> = [];

before(() => {
  migrate();
  stubManagedCloneForTests("acme/app");
});
beforeEach(() => {
  getDb().exec(`
    DELETE FROM operator_follow_ups;
    DELETE FROM operator_follow_up_intents;
    DELETE FROM operator_rounds;
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM findings;
    DELETE FROM review_publications;
    DELETE FROM worker_sessions;
    DELETE FROM artifacts;
    DELETE FROM usage_events;
    DELETE FROM workflow_instances;
    DELETE FROM issues;
  `);
  clearFinalizeInflightForTests();
  merges = [];
  setMergePrForTests(async (opts) => {
    merges.push(opts);
    return { ok: true };
  });
});
afterEach(() => {
  setMergePrForTests(null);
  setReadyCiGateForTests(null);
  clearFinalizeInflightForTests();
});

function claim(issueId: string, label: string) {
  const item = claimWorkItem(`test-${issueId}-${label}`, { leaseMs: 60_000 });
  assert.ok(item && item.issueId === issueId, `expected to lease the ${label} work item`);
  return item!;
}

/** Drives one issue through review exhaustion and the operator handoff at HEAD2. */
async function runOperatorHandoff() {
  const issueId = createIssue({
    title: "CI-owned unavailable command",
    description: "d",
    acceptanceCriteria:
      "- [ ] AC1 works\n" +
      "- [ ] Add and run `bash tests/public-component-install.sh` on a fresh host without GitHub credentials [ci]",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 1,
    maxInfraAttempts: 3,
    source: "manual",
    autoMerge: true,
  }).id;
  startWorkflow(issueId);

  const dev = claim(issueId, "dev");
  const handed = await applyCompletion(dev.id, dev.leaseToken!, handoff(HEAD1));
  assert.equal(handed.applied, true, "developer handoff applies");

  const rev = claim(issueId, "review");
  const verdict = await applyCompletion(rev.id, rev.leaseToken!, exhaustedVerdict);
  assert.equal(verdict.applied, true, "exhausted verdict applies and queues the operator round");

  const operator = claim(issueId, "operator");
  const payload = JSON.parse(operator.payloadJson ?? "{}") as Record<string, unknown>;
  assert.equal(payload.operatorRound, true, "leased item is the operator round");
  const result = await applyCompletion(operator.id, operator.leaseToken!, {
    ...handoff(HEAD2),
    operatorReport: { report: operatorReport as never },
  });
  return { issueId, result };
}

function deferredToCiOnTimeline(issueId: string) {
  const filed = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "operator_round.follow_ups_filed");
  assert.equal(filed.length, 1, "follow_ups_filed timeline event recorded once");
  const payload = JSON.parse(filed[0]!.payloadJson ?? "{}") as { deferredToCi?: unknown };
  return payload.deferredToCi;
}

function deferredToCiOnRound(issueId: string) {
  const round = getOperatorRoundForIssue(issueId);
  assert.ok(round, "operator round persisted");
  return round!.deferredToCi;
}

test("CI-owned unavailable command: no needs_human at handoff, merges when the final-head PR checks succeed", async () => {
  setReadyCiGateForTests(async () => ({ kind: "proceed" as const, headSha: HEAD2, waited: true }));
  const { issueId, result } = await runOperatorHandoff();

  assert.equal(result.applied, true);
  if (result.applied) assert.equal(result.issueStatus, "done");
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(merges.length, 1, "merged exactly once");
  assert.equal(merges[0]!.number, 42);
  assert.equal(merges[0]!.expectedHeadSha, HEAD2);
  assert.equal(listHumanActionsForIssue(issueId).length, 0, "no human action — never parked for operator verification");
  assert.equal(
    listWorkflowEventsForIssue(issueId).some((e) => e.type === "operator_round.held"),
    false,
    "the round never held"
  );
  assert.deepEqual(deferredToCiOnTimeline(issueId), [
    { command: CI_CMD, summary: CI_SUMMARY, headSha: HEAD2 },
  ]);
  assert.deepEqual(deferredToCiOnRound(issueId), [
    { command: CI_CMD, summary: CI_SUMMARY, headSha: HEAD2 },
  ]);
});

test("CI-owned unavailable command: does not merge when the final-head PR checks fail", async () => {
  setReadyCiGateForTests(async () => ({
    kind: "ci_failed" as const,
    reason: "CI failed on the ready head",
    headSha: HEAD2,
  }));
  const { issueId, result } = await runOperatorHandoff();

  assert.equal(result.applied, true);
  if (result.applied) assert.equal(result.issueStatus, "needs_human");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(merges.length, 0, "red final-head checks never merge");
  const actions = listHumanActionsForIssue(issueId);
  assert.equal(actions.length, 1, "only the existing CI-failure hold opens");
  assert.equal(actions[0]!.actionType, "policy_escalation", "no operator_verification action for the CI-owned command");
  assert.match(actions[0]!.reason, /CI failed/);
  assert.deepEqual(deferredToCiOnTimeline(issueId), [
    { command: CI_CMD, summary: CI_SUMMARY, headSha: HEAD2 },
  ]);
  assert.deepEqual(deferredToCiOnRound(issueId), [
    { command: CI_CMD, summary: CI_SUMMARY, headSha: HEAD2 },
  ]);
});
