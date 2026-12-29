// NOT-1739: POST /api/landings — acceptance, existing-issue answers, and the
// no-issue/no-push refusals (closed/merged 409, head mismatch 409 naming
// both SHAs, unresolvable repository 422).
// Repair round 3: this file drives the route through the pre-existing
// registerRoutes registrar and the PR-lookup seam on auto-merge.js, so a
// pre-fix run reaches behavioral HTTP assertions (404 = route absent)
// instead of stopping at a missing-module import.
import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1739-landings-"));

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue, getIssue, listIssues, transitionIssue } = await import("../repository/issues.js");
const { listHumanActionsForIssue, createHumanAction } = await import("../repository/human-actions.js");
const { getActiveWorkflowInstance, startWorkflowInstance, listWorkflowEventsForIssue } = await import(
  "../repository/workflow-events.js"
);
const { listWorkItemsForIssue } = await import("../repository/work-items.js");
const { registerRoutes } = await import("./index.js");
const { setMergePrForTests, clearFinalizeInflightForTests, recordMergeApproval, setLandingPrLookupForTests } =
  await import("../coordinator/auto-merge.js");

let fixtureRepo = "";

before(() => {
  migrate();
  fixtureRepo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1739-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: fixtureRepo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: fixtureRepo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: fixtureRepo });
  fs.writeFileSync(path.join(fixtureRepo, "README.md"), "hi\n");
  execFileSync("git", ["add", "."], { cwd: fixtureRepo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: fixtureRepo });
});

let mergeCalls = 0;
beforeEach(() => {
  getDb().exec(`
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM findings;
    DELETE FROM review_publications;
    DELETE FROM artifacts;
    DELETE FROM usage_events;
    DELETE FROM worker_sessions;
    DELETE FROM workflow_instances;
    DELETE FROM issues;
  `);
  mergeCalls = 0;
  clearFinalizeInflightForTests();
  setMergePrForTests(async () => {
    mergeCalls++;
    return { ok: true };
  });
  setLandingPrLookupForTests?.(null);
});
afterEach(() => {
  setMergePrForTests(null);
  setLandingPrLookupForTests?.(null);
  clearFinalizeInflightForTests();
});

async function buildApp() {
  const app = Fastify();
  await registerRoutes(app);
  return app;
}

/** Poll a real condition (~10ms) with a loud deadline instead of sleeping a guessed duration. */
async function pollFor(label: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function seedLiveIssue(opts: { prNumber: number; headSha: string }): string {
  const issue = createIssue({
    title: "Already Dealer's",
    description: "d",
    acceptanceCriteria: "It works",
    repo: fixtureRepo,
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
    autoMerge: true,
  });
  const instance = startWorkflowInstance(issue.id, "dev_reviewer_v1");
  void instance;
  transitionIssue(issue.id, "developing", {
    currentOwner: "developer",
    currentIntent: "developing",
    branch: "issue-1",
    headSha: opts.headSha,
    prNumber: opts.prNumber,
    prUrl: `https://gh/pr/${opts.prNumber}`,
  });
  return issue.id;
}

test("landings: open PR with no Dealer issue answers a new issue id (201, created:true) and no work items yet", async () => {
  const app = await buildApp();
  try {
    setLandingPrLookupForTests?.(async () => ({
      state: "OPEN",
      headSha: "head-1",
      headRefName: "issue-1",
      baseRefName: "main",
      url: "https://gh/pr/7",
    }));
    const res = await app.inject({
      method: "POST",
      url: "/api/landings",
      payload: { repo: fixtureRepo, prNumber: 7, expectedHeadSha: "head-1", requestedBy: "op" },
    });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as { issueId: string; created: boolean };
    assert.equal(body.created, true);
    assert.ok(body.issueId);
    const issue = getIssue(body.issueId)!;
    assert.equal(issue.prNumber, 7);
    assert.equal(issue.headSha, "head-1");
    assert.deepEqual(listWorkItemsForIssue(body.issueId), [], "a landing enqueues no developer or reviewer work");
    // The faked merge completes the parked landing on its own.
    await pollFor("landing issue done", () => getIssue(body.issueId)?.status === "done");
    assert.equal(mergeCalls, 1);
    assert.ok(listWorkflowEventsForIssue(body.issueId).some((e) => e.type === "landing.requested"));
  } finally {
    await app.close();
  }
});

test("landings: PR owned by a live Dealer issue answers created:false and the same issue id, changing nothing", async () => {
  const app = await buildApp();
  try {
    const issueId = seedLiveIssue({ prNumber: 9, headSha: "head-9" });
    setLandingPrLookupForTests?.(async () => ({
      state: "OPEN",
      headSha: "head-9",
      headRefName: "issue-1",
      baseRefName: "main",
      url: "https://gh/pr/9",
    }));
    const res = await app.inject({
      method: "POST",
      url: "/api/landings",
      payload: { repo: fixtureRepo, prNumber: 9, expectedHeadSha: "head-9", requestedBy: "op" },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { issueId, created: false });
    assert.equal(listIssues().length, 1, "no second issue created");
    assert.equal(getIssue(issueId)!.status, "developing", "a non-parked live issue is left untouched");
  } finally {
    await app.close();
  }
});

test("landings: stale-base merge-failure hold re-enters the lane when the head matches; 409 when it differs", async () => {
  const app = await buildApp();
  try {
    const issueId = seedLiveIssue({ prNumber: 11, headSha: "head-11" });
    const instance = getActiveWorkflowInstance(issueId)!;
    recordMergeApproval({
      issueId,
      workflowInstanceId: instance.id,
      headSha: "head-11",
      source: "reviewer",
      stage: "final_review",
      round: 1,
    });
    const holdReason =
      "Auto-merge held: the latest main tip abc123 is not an ancestor of approved head def456 (stale base). The PR stays unmerged.";
    transitionIssue(issueId, "needs_human", { currentOwner: "human", currentIntent: holdReason });
    const action = createHumanAction({
      issueId,
      workflowInstanceId: instance.id,
      actionType: "policy_escalation",
      reason: holdReason,
      question: `${holdReason} Sync, retry, or close?`,
      evidence: { mergeFailure: true, staleBase: true },
      responseOptions: [
        { choice: "sync_base", label: "Sync base" },
        { choice: "retry_merge", label: "Retry merge" },
        { choice: "close", label: "Close" },
      ],
    });
    setLandingPrLookupForTests?.(async () => ({
      state: "OPEN",
      headSha: "head-11",
      headRefName: "issue-1",
      baseRefName: "main",
      url: "https://gh/pr/11",
    }));

    // Head differs: 409 naming both SHAs, hold untouched.
    const mismatch = await app.inject({
      method: "POST",
      url: "/api/landings",
      payload: { repo: fixtureRepo, prNumber: 11, expectedHeadSha: "someone-else", requestedBy: "op" },
    });
    assert.equal(mismatch.statusCode, 409, mismatch.body);
    assert.match(mismatch.body, /head-11/);
    assert.match(mismatch.body, /someone-else/);
    assert.equal(getIssue(issueId)!.status, "needs_human");
    assert.equal(listHumanActionsForIssue(issueId).find((a) => a.id === action.id)!.status, "open");
    assert.equal(listIssues().length, 1);

    // Head matches: hold resolves, issue re-enters the lane and lands.
    const res = await app.inject({
      method: "POST",
      url: "/api/landings",
      payload: { repo: fixtureRepo, prNumber: 11, expectedHeadSha: "head-11", requestedBy: "op" },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json(), { issueId, created: false });
    await pollFor("re-entered issue done", () => getIssue(issueId)?.status === "done");
    const resolved = listHumanActionsForIssue(issueId).find((a) => a.id === action.id)!;
    assert.equal(resolved.status, "resolved");
    assert.equal(mergeCalls, 1, "the re-entered lane merged the vouched head pinned");
  } finally {
    await app.close();
  }
});

test("landings refusals: closed/merged PR 409, head mismatch 409 naming both SHAs, unresolvable repo 422 — zero issues, zero merges", async () => {
  const app = await buildApp();
  try {
    for (const state of ["CLOSED", "MERGED"]) {
      setLandingPrLookupForTests?.(async () => ({
        state,
        headSha: "head-x",
        headRefName: "issue-1",
        baseRefName: "main",
        url: "https://gh/pr/3",
      }));
      const res = await app.inject({
        method: "POST",
        url: "/api/landings",
        payload: { repo: fixtureRepo, prNumber: 3, expectedHeadSha: "head-x", requestedBy: "op" },
      });
      assert.equal(res.statusCode, 409, `${state}: ${res.body}`);
      assert.match(res.body, new RegExp(state.toLowerCase()));
    }

    setLandingPrLookupForTests?.(async () => ({
      state: "OPEN",
      headSha: "live-sha",
      headRefName: "issue-1",
      baseRefName: "main",
      url: "https://gh/pr/4",
    }));
    const mismatch = await app.inject({
      method: "POST",
      url: "/api/landings",
      payload: { repo: fixtureRepo, prNumber: 4, expectedHeadSha: "vouched-sha", requestedBy: "op" },
    });
    assert.equal(mismatch.statusCode, 409, mismatch.body);
    assert.match(mismatch.body, /live-sha/);
    assert.match(mismatch.body, /vouched-sha/);

    const unresolvable = await app.inject({
      method: "POST",
      url: "/api/landings",
      payload: { repo: "/definitely/missing/checkout-not1739", prNumber: 5, expectedHeadSha: "head-y", requestedBy: "op" },
    });
    assert.equal(unresolvable.statusCode, 422, unresolvable.body);

    const badShape = await app.inject({
      method: "POST",
      url: "/api/landings",
      payload: { repo: fixtureRepo, prNumber: "seven" },
    });
    assert.equal(badShape.statusCode, 400, badShape.body);

    assert.equal(listIssues().length, 0, "refusals create no issue");
    assert.equal(mergeCalls, 0, "refusals merge nothing");
  } finally {
    await app.close();
  }
});

test("landings: fork PR whose head repository cannot be resolved answers 409 — zero issues, zero merges", async () => {
  const app = await buildApp();
  try {
    setLandingPrLookupForTests?.(async () => ({
      state: "OPEN",
      headSha: "head-fork",
      headRefName: "feature",
      baseRefName: "main",
      url: "https://gh/pr/21",
      isCrossRepository: true,
      // No headRepositoryUrl and no headRepositoryNameWithOwner: Dealer
      // cannot resolve where the head branch lives, so it must refuse
      // rather than accept the branch name into the base repository.
    }));
    const res = await app.inject({
      method: "POST",
      url: "/api/landings",
      payload: { repo: fixtureRepo, prNumber: 21, expectedHeadSha: "head-fork", requestedBy: "op" },
    });
    assert.equal(res.statusCode, 409, res.body);
    assert.match(res.body, /head repository could not be resolved/);
    assert.equal(listIssues().length, 0, "an unresolved fork head creates no issue");
    assert.equal(mergeCalls, 0, "an unresolved fork head merges nothing");
  } finally {
    await app.close();
  }
});
