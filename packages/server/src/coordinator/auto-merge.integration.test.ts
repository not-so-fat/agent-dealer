// NOT-102 acceptance: auto-merge on/off, merge failure escalation, recent repos.
// NOT-151: portable github.com/… issue.repo must resolve to managed clone cwd, not the identity.
import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not102-"));

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue, getIssue, listRecentRepos } = await import("../repository/issues.js");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { getActiveWorkflowInstance, listWorkflowEventsForIssue } = await import(
  "../repository/workflow-events.js"
);
const { claimWorkItem, listWorkItemsForIssue } = await import("../repository/work-items.js");
const { startWorkflow, applyCompletion } = await import("./commands.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const {
  setMergePrForTests,
  setReadyCiGateForTests,
  setVisualEvidenceFetcherForTests,
  setSpeculativeStackCiForTests: setSpeculativeStackCiForTests1543,
  clearFinalizeInflightForTests,
  isAutoMergeInFlight,
  waitingFinalizeIssueIdsForTests,
  setLandingPrLookupForTests,
} = await import("./auto-merge.js");
// NOT-1739 (repair round 3): landing tests drive POST /api/landings through
// the pre-existing registerRoutes registrar, so a pre-fix run reaches
// behavioral HTTP assertions (404 = route absent) instead of stopping at a
// missing landing-module import.
const { registerRoutes } = await import("../routes/index.js");
const { managedRepoPath } = await import("../adapters/managed-repo.js");
const { buildDeveloperPrompt } = await import("./prompts.js");
const {
  defaultSyncGitExec,
  setConflictSyncGithubForTests,
  setConflictSyncGitExecForTests,
} = await import("./merge-conflict-sync.js");
// NOT-1050 gate imported at top, not mid-file: the NOT-1167 tests (registered
// far above the old NOT-967 import site) call it through makeGate1050, and a
// name-filtered run starts them during this file's mid-file top-level awaits,
// before a mid-file const would initialize.
const {
  promoteAndAwaitReadyCi: promoteAndAwaitReadyCi967,
  READY_PROMOTED_EVENT: READY_PROMOTED_EVENT967,
  mergeTreeMatchesHeadTree: mergeTreeMatchesHeadTree1543,
} = await import("./ready-ci-gate.js");

/** Real local checkout so resolveAutoMergeCwd accepts the default legacy repo. */
let fixtureRepo = "";

/** NOT-1117: immutable origin/local templates for initNot310Repos and
 * initSiblingRepos, built once in before() and copied per call (plus one
 * set-url) instead of init/config/commit/clone sequences in every test.
 * No after() cleanup on purpose: templates sit directly under the suite
 * scratch root (os.tmpdir() is redirected there by the preload/runners,
 * like fixtureRepo above) and scratch teardown removes the whole tree —
 * and a file-level after() here runs *before* filtered tests under
 * --test-name-pattern in this file (mid-file top-level awaits), which
 * would delete the templates out from under them. */
let not310OriginTemplate = "";
let not310LocalTemplate = "";
let siblingOriginTemplate = "";
let siblingLocalTemplate = "";

/**
 * NOT-1050 (repair round 2): a real commit in fixtureRepo descending from
 * `parent` (default: the main tip), created by plumbing so no checkout is
 * disturbed. Production-adapter stub tests approve these heads, because the
 * merge-site ancestry re-check resolves the approved head with real git —
 * a fake SHA is now (correctly) unknown ancestry and fails closed.
 */
function realFixtureHead(label: string, parent?: string): string {
  const p =
    parent ??
    execFileSync("git", ["rev-parse", "main"], { cwd: fixtureRepo, encoding: "utf8" }).trim();
  const tree = execFileSync("git", ["rev-parse", `${p}^{tree}`], {
    cwd: fixtureRepo,
    encoding: "utf8",
  }).trim();
  return execFileSync("git", ["commit-tree", tree, "-p", p, "-m", label], {
    cwd: fixtureRepo,
    encoding: "utf8",
  }).trim();
}

/** NOT-747: real fixture heads — A is approved, B is its child (a later push). */
let SHA_A = "";
let SHA_B = "";

function initFixtureRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not102-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "hi\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

before(() => {
  migrate();
  fixtureRepo = initFixtureRepo();
  // Give the production pre-merge fetch a local origin with the fixture main tip.
  execFileSync("git", ["remote", "add", "origin", fixtureRepo], { cwd: fixtureRepo });
  SHA_A = realFixtureHead("NOT-747 approved head A");
  SHA_B = realFixtureHead("NOT-747 moved head B", SHA_A);

  const buildTemplatePair = (originPrefix: string, localPrefix: string, files: Record<string, string>) => {
    const originT = fs.mkdtempSync(path.join(os.tmpdir(), originPrefix));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: originT });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: originT });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: originT });
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(originT, name), content);
    execFileSync("git", ["add", "."], { cwd: originT });
    execFileSync("git", ["commit", "-q", "-m", "A base"], { cwd: originT });
    const localT = fs.mkdtempSync(path.join(os.tmpdir(), localPrefix));
    fs.rmSync(localT, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", originT, localT]);
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: localT });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: localT });
    return { originT, localT };
  };
  ({ originT: not310OriginTemplate, localT: not310LocalTemplate } = buildTemplatePair(
    "dealer-not310-origin-template-",
    "dealer-not310-local-template-",
    { "base.txt": "v1\n", "shared.txt": "line1\nline2\n" },
  ));
  ({ originT: siblingOriginTemplate, localT: siblingLocalTemplate } = buildTemplatePair(
    "dealer-not356-origin-template-",
    "dealer-not356-local-template-",
    { "shared.txt": "line1\nline2\n" },
  ));
});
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
  clearFinalizeInflightForTests();
  setMergePrForTests(async () => ({ ok: true }));
  setReadyCiGateForTests(null);
  setSpeculativeStackCiForTests1543?.(null);
  setVisualEvidenceFetcherForTests(null);
  setConflictSyncGitExecForTests(null);
  setConflictSyncGithubForTests(null);
  setLandingPrLookupForTests?.(null);
});
afterEach(() => {
  setMergePrForTests(null);
  setReadyCiGateForTests(null);
  setSpeculativeStackCiForTests1543?.(null);
  setVisualEvidenceFetcherForTests(null);
  clearFinalizeInflightForTests();
  setConflictSyncGitExecForTests(null);
  setConflictSyncGithubForTests(null);
  setLandingPrLookupForTests?.(null);
});

function newIssue(opts: { autoMerge?: boolean; repo?: string; acceptanceCriteria?: string } = {}): string {
  return createIssue({
    title: "Coordinate me",
    description: "d",
    acceptanceCriteria: opts.acceptanceCriteria ?? "It works",
    repo: opts.repo ?? fixtureRepo,
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
    autoMerge: opts.autoMerge ?? false,
  }).id;
}

function claim(issueId: string) {
  const item = claimWorkItem(`test-${issueId}`, { leaseMs: 60_000 });
  assert.ok(item && item.issueId === issueId, "expected to lease this issue's work item");
  return item!;
}

async function complete(issueId: string, outcome: Parameters<typeof applyCompletion>[2]) {
  const item = claim(issueId);
  return applyCompletion(item.id, item.leaseToken!, outcome);
}

const okReview = (verdict: "approved" | "changes_requested" | "escalated") =>
  ReviewerResult.parse({
    verdict,
    baseSha: "b",
    headSha: "h",
    acceptanceCriteriaAssessment: "ok",
    evidenceAssessment: "ok",
    findings: [],
    risks: [],
  });

const cleanHandoff = {
  kind: "clean_handoff",
  branch: "issue-1",
  headSha: "abc123",
  baseSha: "base1",
  prNumber: 42,
  prUrl: "https://gh/pr/42",
} as const;

test("autoMerge off: reviewer approve opens final_review and does not merge yet", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue({ autoMerge: false });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(getIssue(issueId)!.status, "final_review");
  assert.equal(getIssue(issueId)!.currentOwner, "human");
  assert.ok(listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review"));
  assert.equal(calls.length, 0);
});

test("autoMerge off: final_review complete undrafts+merges then marks done", async () => {
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue({ autoMerge: false });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review")!;

  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "complete");
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.issueStatus, "done");
    assert.equal(resolved.instanceCompleted, true);
    assert.equal(resolved.triggerReflect, true);
  }
  assert.deepEqual(calls, [{ cwd: fixtureRepo, number: 42, expectedHeadSha: "abc123", repo: fixtureRepo }]);
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  assert.equal(listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length, 0);
});

test("autoMerge off: final_review complete with merge failure escalates (never done with draft)", async () => {
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  setMergePrForTests(async () => ({ ok: false, reason: "protected branch" }));

  const issueId = newIssue({ autoMerge: false });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review")!;

  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "complete");
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.issueStatus, "needs_human");
    assert.equal(resolved.instanceCompleted, false);
  }
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  assert.match(issue.currentIntent ?? "", /protected branch/);
  assert.ok(listHumanActionsForIssue(issueId).some((a) => a.actionType === "policy_escalation" && a.status === "open"));
});

/**
 * Operator chose merge on a non-autoMerge issue (head abc123), then the head
 * moved to `movedHead` and Dealer queued the head-moved re-review pinned to
 * it. `dealerSync` audits Dealer's own clean base push for exactly that pair
 * (approvedHeadSha abc123 → movedHead) before routing to review, mirroring
 * finalize's stale-base sync. The sync resolve parks for merge without
 * running finalize, so the merge fake only observes the re-review outcome.
 */
async function operatorMergeChoiceHeadMoved(opts: { dealerSync: boolean; movedHead: string }): Promise<{
  issueId: string;
  instanceId: string;
  mergeCalls: Array<{ number: number; expectedHeadSha: string }>;
}> {
  const { resolveHumanActionAndAdvance } = await import("./commands.js");
  const { routeHeadMovedToReview } = await import("./auto-merge.js");
  const { appendWorkflowEvent } = await import("../repository/workflow-events.js");
  const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
  setMergePrForTests(async (o) => {
    mergeCalls.push({ number: o.number, expectedHeadSha: o.expectedHeadSha });
    return { ok: true };
  });

  const issueId = newIssue({ autoMerge: false });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review")!;
  const resolved = resolveHumanActionAndAdvance(action.id, "yusuke", "merge");
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.pendingMerge, true);
  assert.equal(getIssue(issueId)!.status, "final_review");

  const instanceId = getActiveWorkflowInstance(issueId)!.id;
  if (opts.dealerSync) {
    appendWorkflowEvent({
      issueId,
      workflowInstanceId: instanceId,
      workerSessionId: null,
      type: "auto_merge.conflict_sync",
      actorType: "system",
      stage: "final_review",
      payload: {
        outcome: "base_update_pushed",
        branch: "issue-1",
        baseBranch: "main",
        baseSha: "base-new",
        approvedHeadSha: "abc123",
        headSha: opts.movedHead,
        mergeChangedHead: true,
      },
    });
  }
  const routed = routeHeadMovedToReview(issueId, instanceId, "abc123", opts.movedHead);
  assert.equal(routed.issueStatus, "reviewing");
  assertOneReviewerPinnedTo(issueId, opts.movedHead);
  return { issueId, instanceId, mergeCalls };
}

test("operator merge choice: Dealer base-sync re-review approval merges synced head with no new final_review action", async () => {
  const { issueId, mergeCalls } = await operatorMergeChoiceHeadMoved({
    dealerSync: true,
    movedHead: "synced456",
  });
  const finalReviewActionsBefore = listHumanActionsForIssue(issueId).filter(
    (a) => a.actionType === "final_review"
  ).length;

  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: "synced456" }]);
  assert.equal(listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length, 0);
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.actionType === "final_review").length,
    finalReviewActionsBefore,
    "no new final_review human action opened"
  );
});

test("operator merge choice: base-sync re-review requesting changes repairs and never merges", async () => {
  const { issueId, mergeCalls } = await operatorMergeChoiceHeadMoved({
    dealerSync: true,
    movedHead: "synced456",
  });

  await complete(issueId, { kind: "verdict", result: okReview("changes_requested") });

  assert.equal(getIssue(issueId)!.status, "repairing");
  assert.deepEqual(mergeCalls, []);
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.kind, "developer");
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.actionType === "final_review" && a.status === "open").length,
    0
  );
});

test("operator merge choice: red checks on the synced head never merge", async () => {
  setReadyCiGateForTests(async (o) => ({
    kind: "ci_failed",
    reason: "required checks failed on the synced head",
    headSha: o.expectedHeadSha ?? null,
  }));
  const { issueId, mergeCalls } = await operatorMergeChoiceHeadMoved({
    dealerSync: true,
    movedHead: "synced456",
  });

  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.deepEqual(mergeCalls, [], "red checks on the synced head never merge");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.ok(
    listHumanActionsForIssue(issueId).some((a) => a.actionType === "policy_escalation" && a.status === "open"),
    "the existing CI-failure hold runs instead of merging"
  );
});

test("operator merge choice: a head move Dealer did not make still opens a fresh final_review", async () => {
  const { issueId, mergeCalls } = await operatorMergeChoiceHeadMoved({
    dealerSync: false,
    movedHead: "foreign789",
  });

  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(getIssue(issueId)!.status, "final_review");
  assert.deepEqual(mergeCalls, []);
  const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1);
  assert.equal(open[0]!.actionType, "final_review");
});

test("operator merge choice: a previously Dealer-synced SHA restored after a repair push still opens a fresh final_review", async () => {
  const { appendWorkflowEvent } = await import("../repository/workflow-events.js");
  const { issueId, instanceId, mergeCalls } = await operatorMergeChoiceHeadMoved({
    dealerSync: true,
    movedHead: "synced456",
  });

  // The Dealer-synced re-review requests changes: the normal repair path runs
  // and the merge choice stops authorizing the synced head.
  await complete(issueId, { kind: "verdict", result: okReview("changes_requested") });
  assert.equal(getIssue(issueId)!.status, "repairing");
  assert.deepEqual(mergeCalls, []);

  // The developer repair pushes a new head (the developer-effect branch.pushed
  // milestone), and that head hands off to a reviewer pinned to it.
  appendWorkflowEvent({
    issueId,
    workflowInstanceId: instanceId,
    workerSessionId: null,
    type: "branch.pushed",
    actorType: "developer",
    stage: "developing",
    payload: { branch: "issue-1", commitsAhead: 1 },
  });
  await complete(issueId, { ...cleanHandoff, headSha: "repair789" });
  assertOneReviewerPinnedTo(issueId, "repair789");

  // An external push restores the previously Dealer-synced SHA; the reviewer
  // pinned to the repair head goes stale and a re-review at the restored head
  // queues. That current move was NOT Dealer's base sync.
  await complete(issueId, { kind: "stale", currentHeadSha: "synced456" });
  assertOneReviewerPinnedTo(issueId, "synced456");

  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(getIssue(issueId)!.status, "final_review");
  assert.deepEqual(mergeCalls, [], "the restored synced SHA never merges on the stale choice");
  const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1);
  assert.equal(open[0]!.actionType, "final_review");
});

test("autoMerge on: reviewer approve merges PR, marks done, skips final_review human action", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  const result = await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(result.applied, true);
  if (result.applied) {
    assert.equal(result.instanceCompleted, true);
    assert.equal(result.triggerReflect, true);
  }
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "done");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.actionType === "final_review").length,
    0
  );
  assert.deepEqual(calls, [{ cwd: fixtureRepo, number: 42, expectedHeadSha: "abc123", repo: fixtureRepo }]);
  assert.ok(listWorkflowEventsForIssue(issueId).some((e) => e.type === "issue.completed"));
});

test("NOT-151: portable github.com repo merges via managed clone path, not identity string", async () => {
  const identity = "github.com/not-so-fat/agent-dealer";
  const managed = managedRepoPath(identity);
  fs.mkdirSync(path.join(managed, ".git"), { recursive: true });

  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue({ autoMerge: true, repo: identity });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(getIssue(issueId)!.status, "done");
  assert.deepEqual(calls, [{ cwd: managed, number: 42, expectedHeadSha: "abc123", repo: identity }]);
  assert.notEqual(calls[0]?.cwd, identity);
});

test("NOT-151: missing managed clone escalates clearly without spawn gh ENOENT", async () => {
  let mergeCalled = false;
  setMergePrForTests(async () => {
    mergeCalled = true;
    return { ok: true };
  });

  const issueId = newIssue({ autoMerge: true, repo: "github.com/missing/no-clone" });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(mergeCalled, false);
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  assert.match(issue.currentIntent ?? "", /Managed clone missing/);
  assert.doesNotMatch(issue.currentIntent ?? "", /ENOENT/);
});

test("autoMerge on: merge failure escalates to policy_escalation; issue not left half-done as final_review", async () => {
  setMergePrForTests(async () => ({ ok: false, reason: "required status checks failed" }));

  const issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  assert.equal(issue.currentOwner, "human");
  assert.match(issue.currentIntent ?? "", /Auto-merge failed/);
  const action = listHumanActionsForIssue(issueId).find(
    (a) => a.actionType === "policy_escalation" && a.status === "open"
  );
  assert.ok(action, "expected open policy_escalation after merge failure");
  assert.match(action!.reason, /required status checks failed/);
  assert.ok(getActiveWorkflowInstance(issueId), "workflow stays active for human resume");
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0);
});

test("autoMerge on: gh timeout reason escalates (bounded hang must not leave final_review park)", async () => {
  const { GH_MERGE_TIMEOUT_MS } = await import("./auto-merge.js");
  setMergePrForTests(async () => ({
    ok: false,
    reason: `gh timed out after ${GH_MERGE_TIMEOUT_MS}ms`,
  }));

  const issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  const action = listHumanActionsForIssue(issueId).find(
    (a) => a.actionType === "policy_escalation" && a.status === "open"
  );
  assert.ok(action);
  assert.match(action!.reason, /timed out after/);
});

test("listRecentRepos returns distinct GitHub identities newest-first and skips legacy local paths", () => {
  const base = {
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main" as const,
    source: "manual" as const,
    acceptanceCriteria: "x",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
  };
  createIssue({ ...base, title: "legacy", repo: "/repos/legacy-local" });
  createIssue({ ...base, title: "old", repo: "github.com/acme/alpha" });
  const later = createIssue({ ...base, title: "new", repo: "github.com/acme/beta" });
  createIssue({ ...base, title: "alpha again", repo: "github.com/acme/alpha" });
  getDb().prepare("UPDATE issues SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), later.id);

  const repos = listRecentRepos();
  assert.equal(repos[0], "github.com/acme/beta");
  assert.ok(repos.includes("github.com/acme/alpha"));
  assert.equal(repos.filter((r) => r === "github.com/acme/alpha").length, 1);
  assert.equal(repos.some((r) => r.startsWith("/")), false);
});

test("recoverStrandedAutoMerges finalizes a parked auto-merge after a simulated crash", async () => {
  const { recoverStrandedAutoMerges, AUTO_MERGE_INTENT } = await import("./auto-merge.js");

  setMergePrForTests(async () => ({ ok: true }));
  const issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  // Simulate crash after approve routing parked for auto-merge (with its NOT-747
  // approval, written in the same txn) but before finalize.
  await parkForAutoMerge(issueId);

  assert.equal(getIssue(issueId)!.status, "final_review");
  assert.equal(getIssue(issueId)!.currentIntent, AUTO_MERGE_INTENT);
  assert.ok(getActiveWorkflowInstance(issueId));

  const recovered = await recoverStrandedAutoMerges();
  assert.ok(recovered.finalized.includes(issueId));
  assert.equal(getIssue(issueId)!.status, "done");
});

test("recoverStrandedAutoMerges recovers human-complete park even when autoMerge is off", async () => {
  const { recoverStrandedAutoMerges } = await import("./auto-merge.js");

  setMergePrForTests(async () => ({ ok: true }));
  const issueId = newIssue({ autoMerge: false });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await parkForAutoMerge(issueId);

  const recovered = await recoverStrandedAutoMerges();
  assert.ok(recovered.finalized.includes(issueId));
  assert.equal(getIssue(issueId)!.status, "done");
});

/** Park an auto-merge issue at final_review/system/AUTO_MERGE_INTENT with an active workflow.
 * NOT-747: the routing txn records the approved head with the park — mirror it
 * (the issue's current head) unless `approve: false` simulates a missing proof. */
async function parkForAutoMerge(issueId: string, opts: { approve?: boolean } = {}): Promise<void> {
  const { AUTO_MERGE_INTENT, recordMergeApproval } = await import("./auto-merge.js");
  const { transitionIssue } = await import("../repository/issues.js");
  transitionIssue(issueId, "reviewing", { currentOwner: "reviewer", currentIntent: "reviewing" });
  getDb().exec("DELETE FROM work_items");
  // NOT-1323 repair: preserve the handed-off PR identity (the two-PR
  // sequence hands the second issue off as PR 43); only issues parked
  // without a handoff fall back to the shared PR 42 fixture.
  const existing = getIssue(issueId)!;
  transitionIssue(issueId, "final_review", {
    currentOwner: "system",
    currentIntent: AUTO_MERGE_INTENT,
    prNumber: existing.prNumber ?? 42,
    prUrl: existing.prUrl ?? "https://gh/pr/42",
  });
  const issue = getIssue(issueId)!;
  if (opts.approve !== false && issue.headSha) {
    recordMergeApproval({
      issueId,
      workflowInstanceId: getActiveWorkflowInstance(issueId)!.id,
      headSha: issue.headSha,
      source: "reviewer",
      stage: "final_review",
      round: issue.currentRound,
    });
  }
}

test("concurrent finalizeAutoMerge calls coalesce: one merge, done, no dangling policy_escalation", async () => {
  const { finalizeAutoMerge, recoverStrandedAutoMerges } = await import("./auto-merge.js");

  let merges = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  setMergePrForTests(async () => {
    merges += 1;
    await gate;
    return { ok: true };
  });

  const issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await parkForAutoMerge(issueId);

  const p1 = finalizeAutoMerge(issueId);
  const p2 = finalizeAutoMerge(issueId);
  const p3 = recoverStrandedAutoMerges();
  // Give the first finalize a chance to register inflight before recover lists stranded.
  await Promise.resolve();
  release();
  const [r1, r2, recovered] = await Promise.all([p1, p2, p3]);

  assert.equal(merges, 1, "concurrent callers must share one gh merge");
  assert.equal(r1.issueStatus, "done");
  assert.equal(r2.issueStatus, "done");
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    0,
    "must not leave an open policy_escalation on a done issue"
  );
  // recover may skip (inflight filter) or coalesce — either way no error and issue is done.
  assert.equal(recovered.errors.length, 0);
});

test("success txn dismisses stale needs_human policy_escalation from a racing failure", async () => {
  const { finalizeAutoMerge } = await import("./auto-merge.js");
  const { transitionIssue } = await import("../repository/issues.js");
  const { createHumanAction } = await import("../repository/human-actions.js");

  let issueId = "";
  setMergePrForTests(async () => {
    // Simulate a racing escalateMergeFailure that wrote needs_human + open action
    // before this success path's DB transaction runs.
    const inst = getActiveWorkflowInstance(issueId)!;
    transitionIssue(issueId, "needs_human", {
      currentOwner: "human",
      currentIntent: "Auto-merge failed: transient rate limit",
    });
    createHumanAction({
      issueId,
      workflowInstanceId: inst.id,
      actionType: "policy_escalation",
      reason: "Auto-merge failed: transient rate limit",
      question: "Auto-merge failed: transient rate limit Resume development, or close the issue?",
      responseOptions: [
        { choice: "resume", label: "Resume development" },
        { choice: "close", label: "Close" },
      ],
    });
    createHumanAction({
      issueId,
      workflowInstanceId: inst.id,
      actionType: "policy_escalation",
      reason: "Auto-merge failed: diverged base sync",
      question: "Auto-merge failed: diverged Resume development, or close the issue?",
      responseOptions: [
        { choice: "resume", label: "Resume development" },
        { choice: "close", label: "Close" },
      ],
    });
    return { ok: true };
  });

  issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await parkForAutoMerge(issueId);

  const result = await finalizeAutoMerge(issueId);
  assert.equal(result.issueStatus, "done");
  assert.equal(getIssue(issueId)!.status, "done");
  const open = listHumanActionsForIssue(issueId).filter(
    (a) => a.actionType === "policy_escalation" && a.status === "open"
  );
  assert.equal(open.length, 0, "stale policy_escalation must be resolved on success");
  const resolved = listHumanActionsForIssue(issueId).find(
    (a) => a.actionType === "policy_escalation" && a.status === "resolved"
  );
  assert.ok(resolved, "expected the racing escalation to be marked resolved");
  const resolvedAll = listHumanActionsForIssue(issueId).filter(
    (a) => a.actionType === "policy_escalation" && a.status === "resolved"
  );
  assert.equal(resolvedAll.length, 2, "both stacked holds must be dismissed on merge");
  for (const a of resolvedAll) {
    const resolution = JSON.parse(a.resolutionJson!) as { choice: string; note: string };
    assert.equal(resolution.choice, "dismissed");
    assert.match(resolution.note, /moved to done via auto-merge finalize/);
  }
});

/** NOT-310: origin + local clone where branch `issue-1` (commit B) is behind a moved
 * base (commit C). With `conflict`, C edits the same line of shared.txt that B
 * touched; otherwise C adds an unrelated file and merges cleanly. With
 * `upToDate`, C lands before the branch is cut, so the branch already contains
 * the base tip (a "not mergeable" failure there is a policy block, not
 * staleness) — the conflict flag is then meaningless and must be false. */
function initNot310Repos(opts: { conflict: boolean; upToDate?: boolean }): {
  origin: string;
  local: string;
  baseMovedSha: string;
  /** NOT-747: the branch tip Dealer handed off (the head a review approves). */
  handoff: Omit<typeof cleanHandoff, "headSha"> & { headSha: string };
} {
  assert.equal(
    opts.upToDate === true && opts.conflict === true,
    false,
    "upToDate fixtures cannot also conflict"
  );
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not310-origin-"));
  fs.cpSync(not310OriginTemplate, origin, { recursive: true });

  const commitC = () => {
    if (opts.conflict) {
      fs.writeFileSync(path.join(origin, "shared.txt"), "line1\nbase change\n");
    } else {
      fs.writeFileSync(path.join(origin, "other.txt"), "c\n");
    }
    execFileSync("git", ["add", "."], { cwd: origin });
    execFileSync("git", ["commit", "-m", "C base moved"], { cwd: origin });
  };
  if (opts.upToDate) commitC();

  const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not310-local-"));
  fs.cpSync(not310LocalTemplate, local, { recursive: true });
  execFileSync("git", ["remote", "set-url", "origin", origin], { cwd: local });
  if (opts.upToDate) {
    // The template clone rests on A; a fresh clone after commitC would rest
    // on C — fetch + reset lands on the same tip.
    execFileSync("git", ["fetch", "-q", "origin", "main"], { cwd: local });
    execFileSync("git", ["reset", "--hard", "-q", "origin/main"], { cwd: local });
  }
  execFileSync("git", ["checkout", "-b", "issue-1"], { cwd: local });
  fs.writeFileSync(path.join(local, "shared.txt"), "line1\nfeature change\n");
  execFileSync("git", ["add", "."], { cwd: local });
  execFileSync("git", ["commit", "-m", "B feature"], { cwd: local });
  execFileSync("git", ["push", "-u", "origin", "issue-1"], { cwd: local });
  // Like a production managed clone, the main checkout rests on the base — the
  // issue branch must not be checked out anywhere for the sync to proceed.
  execFileSync("git", ["checkout", "-q", "main"], { cwd: local });

  const branchSha = execFileSync("git", ["rev-parse", "issue-1"], { cwd: local, encoding: "utf8" }).trim();
  if (!opts.upToDate) commitC();
  const baseMovedSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: origin, encoding: "utf8" }).trim();
  return { origin, local, baseMovedSha, handoff: { ...cleanHandoff, headSha: branchSha } };
}

function branchContains(repo: string, sha: string, branch: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, branch], { cwd: repo });
    return true;
  } catch {
    return false;
  }
}

const NOT_MERGEABLE = "Pull request #42 is not mergeable: the merge commit cannot be cleanly created";

// NOT-1050 ready-gate helpers, defined here (before the NOT-1167 tests that
// use them) and run1050 as a hoisted function declaration: a name-filtered run
// starts the NOT-1167 test during this file's mid-file top-level awaits, so a
// later const arrow would still be in its TDZ when the test body runs.
type Run1050 = { id: number; status: string; conclusion: string | null; event: string | null; name: string | null };
function run1050(id: number, conclusion: string | null, name = "CI", status = "completed"): Run1050 {
  return {
    id,
    status,
    conclusion,
    event: "pull_request",
    name,
  };
}

function makeGate1050(opts: {
  head: string;
  draft: boolean;
  preRunsByHead?: Record<string, Run1050[]>;
  runsByHead?: Record<string, Run1050[][]>;
  ancestryByHead?: (head: string) => { tip: string; ancestor: boolean | null };
  onListRuns?: (headSha: string, callIndex: number, script: { head: string; draft: boolean }) => void;
}) {
  const script = { head: opts.head, draft: opts.draft, log: [] as string[] };
  const idxByHead = new Map<string, number>();
  const gh: ReadyCiGh967 = {
    async viewPr() {
      script.log.push("viewPr");
      return { isDraft: script.draft, headSha: script.head, state: "OPEN" };
    },
    async markReady() {
      script.log.push("markReady");
      script.draft = false;
    },
    async listRunsForHead({ headSha }) {
      script.log.push(`listRuns ${headSha}`);
      if (script.draft) return opts.preRunsByHead?.[headSha] ?? [];
      const seq = opts.runsByHead?.[headSha] ?? [[]];
      const i = idxByHead.get(headSha) ?? 0;
      idxByHead.set(headSha, i + 1);
      opts.onListRuns?.(headSha, i, script);
      return seq[Math.min(i, seq.length - 1)]!;
    },
    async listJobsForRun() {
      return [];
    },
    async readyWorkflows() {
      return [
        { name: "CI", pathFiltered: false },
        { name: "Visual", pathFiltered: true },
      ];
    },
    async latestBaseTip() {
      script.log.push("latestBaseTip");
      return opts.ancestryByHead?.(script.head).tip ?? execFileSync("git", ["rev-parse", "main"], { cwd: fixtureRepo, encoding: "utf8" }).trim();
    },
    async isAncestor({ descendant }) {
      const a = opts.ancestryByHead?.(descendant);
      script.log.push(`isAncestor ${descendant}=${a?.ancestor ?? true}`);
      return a?.ancestor ?? true;
    },
  };
  const use = (timeoutMs = 60_000) => {
    let clock = 0;
    setReadyCiGateForTests((o) =>
      promoteAndAwaitReadyCi967({
        ...o,
        timeoutMs,
        intervalMs: 15_000,
        gh,
        now: () => clock,
        sleep: async (ms) => {
          script.log.push(`sleep ${ms}`);
          clock += ms;
        },
      })
    );
  };
  return { script, use };
}

test("NOT-310/NOT-747: clean base sync pushes without force, polls checks, then re-reviews the synced head before merging it", async () => {
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  const gitArgs: string[][] = [];
  setConflictSyncGitExecForTests(async (args, opts) => {
    gitArgs.push(args);
    return defaultSyncGitExec(args, opts);
  });
  let checksPolls = 0;
  setConflictSyncGithubForTests({
    checksSnapshot: async () => {
      checksPolls += 1;
      return "success";
    },
  });
  const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  let merges = 0;
  setMergePrForTests(async (opts) => {
    mergeCalls.push(opts);
    merges += 1;
    return merges === 1 ? { ok: false, reason: NOT_MERGEABLE } : { ok: true };
  });

  const issueId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(issueId);
  await complete(issueId, handoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  // The synced head is a new SHA the approval never covered: no retry merge,
  // exactly one reviewer pinned to it.
  const syncedSha = execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
  assert.notEqual(syncedSha, handoff.headSha);
  assert.equal(merges, 1, "the synced head is never merged on the old approval");
  assert.equal(getIssue(issueId)!.status, "reviewing");
  assert.equal(getIssue(issueId)!.headSha, syncedSha);
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.kind, "reviewer");
  assert.equal((JSON.parse(pending[0]!.payloadJson!) as { inputSha: string }).inputSha, syncedSha);

  // The re-review approves the synced head; only now does it merge, pinned to it.
  await complete(issueId, { kind: "verdict", result: okReview("approved") });
  assert.equal(merges, 2);
  assert.deepEqual(mergeCalls, [
    { cwd: local, number: 42, expectedHeadSha: handoff.headSha, repo: local },
    { cwd: local, number: 42, expectedHeadSha: syncedSha, repo: local },
  ]);
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    0,
    "no human action when the sync resolves the staleness"
  );
  assert.ok(checksPolls >= 1, "expected the checks poll to run after the sync push");
  // The sync merged the moved base and pushed it: origin's branch contains C.
  assert.equal(branchContains(origin, baseMovedSha, "issue-1"), true);
  // No force-push anywhere in the new path.
  const pushes = gitArgs.filter((a) => a[0] === "push");
  assert.ok(pushes.length >= 1, "expected at least one push");
  for (const args of pushes) {
    assert.ok(
      args.every((a) => !/^(-f|--force)/.test(a)),
      `push must never force: ${args.join(" ")}`
    );
  }
  assert.ok(
    gitArgs.some((a) => a.includes("merge") && a.includes("origin/main")),
    "expected a merge of the fetched base"
  );
  const root = path.join(local, ".agent-dealer-worktrees");
  const leftovers = fs.existsSync(root) ? fs.readdirSync(root).filter((e) => e.startsWith("merge-sync-")) : [];
  assert.deepEqual(leftovers, []);
});

// NOT-1534: terminally failed checks on a Dealer-synced merged head return to
// the developer (one CI-budget repair, SHA + details attached) instead of
// parking for a human; only an exhausted CI budget holds.
function postSyncCiScenario() {
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  const seenExpectedHeads: Array<string | undefined> = [];
  setConflictSyncGithubForTests({
    checksSnapshot: async (opts) => {
      seenExpectedHeads.push(opts.expectedHeadSha);
      return "failure";
    },
    fetchChecksFailureEvidence: async (opts) => ({
      headSha: opts.expectedHeadSha,
      prNumber: 42,
      failedChecks: [{ name: "CI", conclusion: "failure" }],
      excerpt: "unit boom",
      excerptTruncated: false,
      logsUnavailable: false,
      details: "CI failed: unit — boom",
    }),
  });
  const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  let merges = 0;
  let mergeShouldFail = true;
  setMergePrForTests(async (opts) => {
    mergeCalls.push(opts);
    merges += 1;
    return merges === 1 || mergeShouldFail
      ? { ok: false, reason: NOT_MERGEABLE }
      : { ok: true };
  });
  return {
    origin,
    local,
    baseMovedSha,
    handoff,
    seenExpectedHeads,
    mergeCalls,
    merges: () => merges,
    allowMerge: () => {
      mergeShouldFail = false;
    },
    syncedSha: () =>
      execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim(),
  };
}

test("NOT-1534: failed checks on the synced head queue one charged developer repair; beyond-merge fix re-reviews then merges pinned", async () => {
  const sc = postSyncCiScenario();
  const { finalizeAutoMerge } = await import("./auto-merge.js");
  {
    const issueId = newIssue({ autoMerge: true, repo: sc.local });
    startWorkflow(issueId);
    await complete(issueId, sc.handoff);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    const syncedSha = sc.syncedSha();
    assert.notEqual(syncedSha, sc.handoff.headSha);
    assert.ok(
      sc.seenExpectedHeads.length >= 1 && sc.seenExpectedHeads.every((h) => h === syncedSha),
      `checks poll pinned to the exact merged SHA, saw ${JSON.stringify(sc.seenExpectedHeads)}`
    );
    assert.equal(getIssue(issueId)!.status, "repairing", getIssue(issueId)!.currentIntent ?? "");
    assert.equal(getIssue(issueId)!.ciAttempts, 1, "one normal CI repair attempt charged");
    assert.equal(listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length, 0, "no human park");
    let pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.kind, "developer");
    const payload = JSON.parse(pending[0]!.payloadJson!) as {
      postSyncCiRepair?: { failedHeadSha?: string; syncedHeadSha?: string; approvedHeadSha?: string; details?: string };
      conflictRepair?: { failedHeadSha?: string; failureDetails?: string };
    };
    assert.equal(payload.postSyncCiRepair?.failedHeadSha, syncedSha);
    assert.equal(payload.postSyncCiRepair?.syncedHeadSha, syncedSha);
    assert.equal(payload.postSyncCiRepair?.approvedHeadSha, sc.handoff.headSha);
    assert.match(payload.postSyncCiRepair?.details ?? "", /CI failed: unit/);
    assert.equal(payload.conflictRepair?.failedHeadSha, syncedSha);
    const prompt = buildDeveloperPrompt({
      taskSnapshot: { title: "t", description: "d", acceptanceCriteria: "a", repo: sc.local, baseBranch: "main" },
      round: pending[0]!.round,
      conflictRepair: { baseBranch: "main", branch: "issue-1", files: [], ...(payload.conflictRepair ?? {}) },
    });
    assert.ok(prompt.includes(syncedSha) && prompt.includes("CI failed: unit"), "repair prompt names SHA + failure");

    // Duplicate callback: replaying finalize charges nothing and queues nothing new.
    await finalizeAutoMerge(issueId);
    assert.equal(getIssue(issueId)!.ciAttempts, 1, "duplicate callback charged only once in total");
    pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending" && i.kind === "developer");
    assert.equal(pending.length, 1, "duplicate callback queued no second repair");

    // The repair commits a fix beyond the base merge on top of the synced head.
    const g = (...args: string[]) => execFileSync("git", args, { cwd: sc.local, encoding: "utf8" }).trim();
    g("fetch", "-q", "origin", "issue-1");
    g("checkout", "-q", "issue-1");
    g("reset", "--hard", "-q", "origin/issue-1");
    assert.equal(g("rev-parse", "HEAD"), syncedSha);
    fs.writeFileSync(path.join(sc.local, "shared.txt"), "line1\nfeature change\nfix for synced CI\n");
    g("add", ".");
    g("commit", "-q", "-m", "fix synced CI");
    g("push", "-q", "origin", "issue-1");
    const repairedSha = g("rev-parse", "HEAD");
    assert.notEqual(repairedSha, syncedSha);

    await complete(issueId, { ...sc.handoff, headSha: repairedSha });
    assert.equal(getIssue(issueId)!.status, "reviewing", "changes beyond the merge re-review");
    assert.equal(getIssue(issueId)!.ciAttempts, 1);
    pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.kind, "reviewer");
    assert.equal((JSON.parse(pending[0]!.payloadJson!) as { inputSha: string }).inputSha, repairedSha);

    sc.allowMerge();
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(getIssue(issueId)!.headSha, repairedSha);
    assert.equal(
      sc.mergeCalls[sc.mergeCalls.length - 1]!.expectedHeadSha,
      repairedSha,
      "merged SHA is the repaired head, pinned"
    );
  }
});

test("NOT-1534: a post-sync repair with no changes beyond the base merge preserves approval and merges the synced head", async () => {
  const sc = postSyncCiScenario();
  const issueId = newIssue({ autoMerge: true, repo: sc.local });
  startWorkflow(issueId);
  await complete(issueId, sc.handoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });
  assert.equal(getIssue(issueId)!.status, "repairing");
  assert.equal(getIssue(issueId)!.ciAttempts, 1);
  const syncedSha = sc.syncedSha();

  // The repair round hands off the synced head itself: its PR diff against the
  // synced base is the approved diff, so no reviewer is spent.
  sc.allowMerge();
  await complete(issueId, { ...sc.handoff, headSha: syncedSha });

  assert.equal(getIssue(issueId)!.status, "done", getIssue(issueId)!.currentIntent ?? "");
  assert.equal(getIssue(issueId)!.headSha, syncedSha);
  assert.equal(
    listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer").length,
    1,
    "only the original approval review exists — approval preserved, no re-review"
  );
  assert.equal(sc.mergeCalls[sc.mergeCalls.length - 1]!.expectedHeadSha, syncedSha);
  const approvals = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "auto_merge.approved");
  const latestApproval = JSON.parse(approvals[approvals.length - 1]!.payloadJson!) as { headSha: string };
  assert.equal(latestApproval.headSha, syncedSha, "approval carried onto the exact merged head");
  assert.ok(
    listWorkflowEventsForIssue(issueId).some((e) => e.type === "auto_merge.post_sync_ci_approval_preserved"),
    "preservation is audited"
  );
});

test("NOT-1534: failed synced CI at the CI budget limit holds for a human with used/allowed, failing SHA, and no extra repair", async () => {
  const sc = postSyncCiScenario();
  const { incrementIssueCiAttempts } = await import("../repository/issues.js");
  const issueId = newIssue({ autoMerge: true, repo: sc.local });
  startWorkflow(issueId);
  await complete(issueId, sc.handoff);
  incrementIssueCiAttempts(issueId);
  incrementIssueCiAttempts(issueId);
  incrementIssueCiAttempts(issueId);
  assert.equal(getIssue(issueId)!.ciAttempts, 3);

  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  const syncedSha = sc.syncedSha();
  assert.equal(getIssue(issueId)!.status, "needs_human", getIssue(issueId)!.currentIntent ?? "");
  assert.equal(getIssue(issueId)!.ciAttempts, 3, "exhaustion itself charges nothing further");
  assert.equal(
    listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length,
    0,
    "no extra repair after exhaustion"
  );
  const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open" && a.actionType === "policy_escalation");
  assert.equal(open.length, 1);
  assert.match(open[0]!.reason, /used 3 of 3/);
  assert.ok(open[0]!.reason.includes(syncedSha), "hold names the failing SHA");
  assert.match(open[0]!.reason, /CI failed: unit/);
  const evidence = JSON.parse(open[0]!.evidenceJson!) as {
    postSyncCiRepairExhausted?: { failedHeadSha?: string; ciAttemptsUsed?: number; ciAttemptsAllowed?: number };
  };
  assert.equal(evidence.postSyncCiRepairExhausted?.failedHeadSha, syncedSha);
  assert.equal(evidence.postSyncCiRepairExhausted?.ciAttemptsUsed, 3);
  assert.equal(evidence.postSyncCiRepairExhausted?.ciAttemptsAllowed, 3);
});

test("NOT-1534: pending checks on the synced head never trigger a CI repair", async () => {
  const { origin, local, handoff } = initNot310Repos({ conflict: false });
  void origin;
  setConflictSyncGithubForTests({ checksSnapshot: async () => "pending" });
  setMergePrForTests(async () => ({ ok: false, reason: NOT_MERGEABLE }));
  const prevTimeout = process.env.CHECKS_POLL_TIMEOUT_MS;
  const prevInterval = process.env.CHECKS_POLL_INTERVAL_MS;
  process.env.CHECKS_POLL_TIMEOUT_MS = "60";
  process.env.CHECKS_POLL_INTERVAL_MS = "10";
  try {
    const issueId = newIssue({ autoMerge: true, repo: local });
    startWorkflow(issueId);
    await complete(issueId, handoff);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.equal(getIssue(issueId)!.ciAttempts, 0, "pending spent no CI repair attempt");
    assert.equal(
      listWorkItemsForIssue(issueId).filter((i) => i.status === "pending" && i.kind === "developer").length,
      0,
      "no repair queued for pending checks"
    );
    assert.equal(getIssue(issueId)!.status, "needs_human");
    assert.match(getIssue(issueId)!.currentIntent ?? "", /timed out waiting for PR checks/);
  } finally {
    if (prevTimeout === undefined) delete process.env.CHECKS_POLL_TIMEOUT_MS;
    else process.env.CHECKS_POLL_TIMEOUT_MS = prevTimeout;
    if (prevInterval === undefined) delete process.env.CHECKS_POLL_INTERVAL_MS;
    else process.env.CHECKS_POLL_INTERVAL_MS = prevInterval;
  }
});

test("conflict sync refuses a PR head that moves while checks are polled", async () => {
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  setConflictSyncGithubForTests({
    checksSnapshot: async () => {
      execFileSync("git", ["update-ref", "refs/heads/issue-1", baseMovedSha], { cwd: origin });
      return "success";
    },
  });
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: false, reason: NOT_MERGEABLE };
  });

  const issueId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(issueId);
  await complete(issueId, handoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(merges, 1, "only the initial merge attempt may run");
  assert.equal(getIssue(issueId)!.status, "needs_human");
});

test("NOT-310/NOT-747: retry_merge runs the same conflict sync and never carries the approval onto the synced head", async () => {
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  const { cancelWorkItem } = await import("../repository/work-items.js");
  const { createHumanAction } = await import("../repository/human-actions.js");
  const { transitionIssue } = await import("../repository/issues.js");
  const { recordMergeApproval, readMergeApproval } = await import("./auto-merge.js");
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return merges === 1 ? { ok: false, reason: NOT_MERGEABLE } : { ok: true };
  });

  const issueId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(issueId);
  await complete(issueId, handoff);
  // Park like a merge failure did: drop the pending reviewer round, go
  // needs_human with a merge-failure action offering retry_merge.
  for (const item of listWorkItemsForIssue(issueId)) {
    if (item.status === "pending" || item.status === "leased") cancelWorkItem(item.id);
  }
  const instanceId = getActiveWorkflowInstance(issueId)!.id;
  // The earlier approved park recorded the reviewed head.
  recordMergeApproval({
    issueId,
    workflowInstanceId: instanceId,
    headSha: handoff.headSha,
    source: "reviewer",
    stage: "final_review",
    round: 1,
  });
  transitionIssue(issueId, "needs_human", {
    currentOwner: "human",
    currentIntent: `Auto-merge failed: ${NOT_MERGEABLE}`,
  });
  const action = createHumanAction({
    issueId,
    workflowInstanceId: getActiveWorkflowInstance(issueId)!.id,
    actionType: "policy_escalation",
    reason: `Auto-merge failed: ${NOT_MERGEABLE}`,
    question: `Auto-merge failed: ${NOT_MERGEABLE} Retry the merge, queue another repair round, or close the issue?`,
    evidence: { mergeFailure: true },
    responseOptions: [
      { choice: "retry_merge", label: "Retry merge" },
      { choice: "repair", label: "Another repair round" },
      { choice: "close", label: "Close" },
    ],
  });

  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "retry_merge");
  assert.equal(resolved.ok, true);
  assert.equal(branchContains(origin, baseMovedSha, "issue-1"), true, "retry_merge must sync, not just re-run gh");
  const syncedSha = execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
  assert.equal(merges, 1, "the synced head is never merged on the pre-sync approval");
  assert.equal(getIssue(issueId)!.status, "reviewing");
  // retry_merge approved nothing new — the recorded approval is still the old head.
  assert.deepEqual(readMergeApproval(issueId, instanceId), { headSha: handoff.headSha });
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.kind, "reviewer");
  assert.equal((JSON.parse(pending[0]!.payloadJson!) as { inputSha: string }).inputSha, syncedSha);
  assert.equal(listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length, 0);
});

test("NOT-310: up-to-date branch that stays not mergeable escalates directly, no repair round", async () => {
  const { local, baseMovedSha, handoff } = initNot310Repos({ conflict: false, upToDate: true });
  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  const policyReason = "Pull request #42 is not mergeable: base branch policy prohibits the merge";
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: false, reason: policyReason };
  });

  const issueId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(issueId);
  await complete(issueId, handoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(merges, 2, "failing merge plus one post-sync retry");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(
    listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length,
    0,
    "a policy block must not spend a conflict-repair round"
  );
  const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1);
  assert.equal(open[0]!.actionType, "policy_escalation");
  assert.match(open[0]!.reason, /base branch policy prohibits the merge/);
  assert.match(open[0]!.reason, /already contains main .* — not a staleness conflict/);
  const evidence = JSON.parse(open[0]!.evidenceJson!) as Record<string, unknown>;
  assert.equal(evidence.mergeFailure, true);
  assert.ok(!("conflictingFiles" in evidence), "no file list when nothing conflicted");
  assert.equal(branchContains(local, baseMovedSha, "issue-1"), true);
});

test("NOT-310/NOT-747/NOT-1050: base advancing again after the synced head's re-review holds needs_human at 1 of 1 — no second sync, repair round, or push", async () => {
  const { origin, local, handoff } = initNot310Repos({ conflict: false });
  // D lands on origin/main while the sync poll runs — a genuine new conflict.
  let advanced = false;
  setConflictSyncGithubForTests({
    checksSnapshot: async () => {
      if (!advanced) {
        advanced = true;
        fs.writeFileSync(path.join(origin, "shared.txt"), "line1\nbase change\n");
        execFileSync("git", ["add", "."], { cwd: origin });
        execFileSync("git", ["commit", "-m", "D base moved again"], { cwd: origin });
      }
      return "success";
    },
  });
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: false, reason: NOT_MERGEABLE };
  });

  const issueId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(issueId);
  await complete(issueId, handoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });
  // NOT-747: the synced head goes to re-review first, never merged on the old approval.
  assert.equal(merges, 1);
  assert.equal(getIssue(issueId)!.status, "reviewing");
  const syncedSha = execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
  // The re-review approves; the base moved again, so the merge still fails — but
  // the one post-approval sync + re-review is already spent (NOT-1050 repair
  // round 2): hold needs_human before any push, queue no repair round.
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(merges, 2);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /already used 1 of 1 post-approval base sync/);
  assert.match(getIssue(issueId)!.currentIntent ?? "", /no push was made/);
  assert.equal(
    execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim(),
    syncedSha,
    "no second sync push"
  );
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0, "no repair round queued");
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === "auto_merge.conflict_repair_queued").length,
    0
  );
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter(
      (e) =>
        e.type === "auto_merge.conflict_sync" &&
        (JSON.parse(e.payloadJson!) as { outcome?: string }).outcome === "budget_spent"
    ).length,
    1
  );
  const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1);
  assert.equal(open[0]!.actionType, "policy_escalation");
  assert.match(open[0]!.reason, /already used 1 of 1 post-approval base sync/);
});

// NOT-1167: an approved head behind the landing main raises a stale-base
// policy_escalation. With post-approval budget remaining, resolving repair
// runs the coordinator base sync so the PR branch contains the latest base
// tip before re-review (never a code-only developer round that cannot fix
// ancestry). With the budget spent (including legacy holds stored before
// the staleBase evidence key existed), repair is not offered and resolving
// it is refused pointing at the manual sync. NOT-1323 moved the first
// response to a stale base after an operator round into finalize itself
// (automatic sync, covered by the NOT-1323 scenario below); the first block
// here seeds the hold those spent/failed-sync escalations still raise and
// keeps covering its manual resolution.
test("NOT-1167: stale-base hold merges latest base when budget remains and refuses repair when spent", async () => {
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  const { mergeFailureResponseOptionsFor } = await import("./stale-base-merge-hold.js");
  const { cancelWorkItem } = await import("../repository/work-items.js");
  const { transitionIssue } = await import("../repository/issues.js");
  const { createHumanAction } = await import("../repository/human-actions.js");
  const { appendWorkflowEvent } = await import("../repository/workflow-events.js");
  const { recordMergeApproval } = await import("./auto-merge.js");
  const { postApprovalSyncBudget } = await import("./merge-conflict-sync.js");
  const { createOperatorRound, updateOperatorRound } = await import("../repository/operator-rounds.js");

  // Budget available: the stale-base hold offers Sync base (not repair);
  // resolving repair routes to the coordinator sync, merging the latest
  // landing tip into the PR branch before re-review.
  {
    const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
    const B = handoff.headSha;
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    setMergePrForTests(async () => ({ ok: false, reason: NOT_MERGEABLE }));
    const gh = installStubGh(B);
    try {
      const gate = makeGate1050({
        head: B,
        draft: true,
        ancestryByHead: (head) => ({ tip: baseMovedSha, ancestor: head !== B }),
        runsByHead: { [B]: [[run1050(1, "success")]] },
      });
      gate.use();

      const issueId = newIssue({ autoMerge: true, repo: local });
      startWorkflow(issueId);
      await complete(issueId, handoff);
      await parkForAutoMerge(issueId);
      const instanceId = getActiveWorkflowInstance(issueId)!.id;
      createOperatorRound({
        issueId,
        workflowInstanceId: instanceId,
        trigger: "changes_requested",
        findings: [],
        startHeadSha: B,
      });
      updateOperatorRound(issueId, { outcome: "awaiting_merge", validatedHeadSha: B });

      // NOT-1323: finalize auto-syncs a stale base after an operator round
      // instead of raising this hold first (see the NOT-1323 scenario). Seed
      // the hold the spent/failed-sync escalations still raise — operator
      // round recorded needs_human, narrowed sync_base options — so the
      // manual resolution below keeps its coverage.
      const holdReason =
        `Operator round held: the latest main tip ${baseMovedSha.slice(0, 12)} is not an ancestor of approved head ${B.slice(0, 12)} (stale base). ` +
        `A stale green cannot merge and no automatic sync, review, or repair runs after the operator round.`;
      transitionIssue(issueId, "needs_human", { currentOwner: "human", currentIntent: holdReason });
      updateOperatorRound(issueId, { outcome: "needs_human", holdReason });
      const seeded = createHumanAction({
        issueId,
        workflowInstanceId: instanceId,
        actionType: "policy_escalation",
        reason: holdReason,
        question: `${holdReason} Sync the current base into this branch, retry the merge, or close the issue?`,
        evidence: { mergeFailure: true, staleBase: true },
        responseOptions: mergeFailureResponseOptionsFor(issueId, instanceId, holdReason, {
          mergeFailure: true,
          staleBase: true,
        }),
      });
      const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
      assert.equal(open[0]!.id, seeded.id);
      assert.equal(open.length, 1);
      assert.match(open[0]!.reason, /\(stale base\)/);
      const storedOptions = JSON.parse(open[0]!.responseOptionsJson!) as Array<{ choice: string }>;
      assert.ok(storedOptions.some((o) => o.choice === "sync_base"), "budget available: Sync base is offered");
      assert.ok(!storedOptions.some((o) => o.choice === "repair"), "budget available: repair is not offered");
      assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 0, limit: 1, tips: [] });
      assert.equal(branchContains(origin, baseMovedSha, "issue-1"), false, "approved head is behind landing main");

      const repaired = await resolveHumanActionAndAdvanceAsync(open[0]!.id, "op", "repair");
      assert.equal(repaired.ok, true);
      assert.equal(branchContains(origin, baseMovedSha, "issue-1"), true, "repair path merges the latest base");
      const syncedSha = execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
      assert.notEqual(syncedSha, B);
      assert.equal(getIssue(issueId)!.status, "reviewing");
      const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.kind, "reviewer");
      assert.equal((JSON.parse(pending[0]!.payloadJson!) as { inputSha: string }).inputSha, syncedSha);
    } finally {
      gh.restore();
    }
  }

  // Budget spent: a legacy hold (canonical budget-spent reason, only
  // mergeFailure evidence, stored generic options including repair) gets
  // no repair offer from the server, and resolving repair is refused
  // pointing at the manual sync — no developer round, no push.
  {
    const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
    const gh = installStubGh(handoff.headSha);
    try {
      const issueId = newIssue({ autoMerge: true, repo: local });
      startWorkflow(issueId);
      for (const item of listWorkItemsForIssue(issueId)) {
        if (item.status === "pending" || item.status === "leased") cancelWorkItem(item.id);
      }
      const instanceId = getActiveWorkflowInstance(issueId)!.id;
      recordMergeApproval({
        issueId,
        workflowInstanceId: instanceId,
        headSha: handoff.headSha,
        source: "reviewer",
        stage: "final_review",
        round: 1,
      });
      appendWorkflowEvent({
        issueId,
        workflowInstanceId: instanceId,
        workerSessionId: null,
        type: "auto_merge.conflict_sync",
        actorType: "system",
        stage: "final_review",
        payload: { outcome: "rereview_queued", baseSha: "earlier-tip" },
      });
      assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 1, limit: 1, tips: ["earlier-tip"] });
      const legacyReason =
        `Auto-merge failed: ${NOT_MERGEABLE} ` +
        `Dealer already used 1 of 1 post-approval base sync(s) for this PR, ` +
        `so it will not sync, repair, or re-review again. The PR stays unmerged and no push was made.`;
      transitionIssue(issueId, "developing", { currentOwner: "developer", currentIntent: "developing" });
      transitionIssue(issueId, "needs_human", { currentOwner: "human", currentIntent: legacyReason });
      const raised = createHumanAction({
        issueId,
        workflowInstanceId: instanceId,
        actionType: "policy_escalation",
        reason: legacyReason,
        question: `${legacyReason} Merge the latest base manually, then retry the merge, or close the issue?`,
        evidence: { mergeFailure: true },
        responseOptions: [
          { choice: "retry_merge", label: "Retry merge" },
          { choice: "repair", label: "Another repair round" },
          { choice: "close", label: "Close" },
        ],
      });
      assert.deepEqual(
        mergeFailureResponseOptionsFor(issueId, instanceId, legacyReason, { mergeFailure: true }).map((o) => o.choice),
        ["retry_merge", "close"],
        "budget spent: repair (and sync_base) are not offered"
      );
      assert.equal(branchContains(origin, baseMovedSha, "issue-1"), false, "approved head is behind landing main");

      const rejected = await resolveHumanActionAndAdvanceAsync(raised.id, "op", "repair");
      assert.equal(rejected.ok, false);
      if (!rejected.ok) {
        assert.equal(rejected.code, 400);
        assert.match(rejected.error, /merge the latest base manually/, "rejection points at the manual sync");
      }
      assert.equal(getIssue(issueId)!.status, "needs_human");
      assert.equal(
        listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length,
        0,
        "spent budget: repair must not queue a code-only developer round"
      );
      assert.equal(branchContains(origin, baseMovedSha, "issue-1"), false, "spent budget: nothing was synced");
      const stillOpen = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
      assert.equal(stillOpen.length, 1, "the hold stays open for manual sync + retry_merge");
      assert.equal(stillOpen[0]!.id, raised.id);
    } finally {
      gh.restore();
    }
  }
});

test("NOT-310: textual conflict aborts the merge (no marked commit) and queues an unpinned conflict-repair round, no human action yet", async () => {
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: true });
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: false, reason: NOT_MERGEABLE };
  });

  const issueId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(issueId);
  await complete(issueId, handoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(merges, 1);
  assert.equal(getIssue(issueId)!.status, "repairing");
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    0,
    "no human action is opened before the conflict-repair round runs"
  );
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.kind, "developer");
  const payload = JSON.parse(pending[0]!.payloadJson!) as {
    conflictRepair?: { baseBranch: string; branch: string; files: string[] };
  };
  assert.deepEqual(payload.conflictRepair, { baseBranch: "main", branch: "issue-1", files: ["shared.txt"] });
  assert.equal(
    (payload.conflictRepair as Record<string, unknown> | undefined)?.mergeCommitSha,
    undefined,
    "NOT-1889: the repair round is not pinned to a marked merge commit"
  );
  const prompt = buildDeveloperPrompt({
    taskSnapshot: { title: "t", description: "d", acceptanceCriteria: "a", repo: local, baseBranch: "main" },
    round: pending[0]!.round,
    conflictRepair: payload.conflictRepair,
  });
  assert.ok(prompt.includes("main"), "repair prompt names the base branch");
  assert.ok(prompt.includes("shared.txt"), "repair prompt names the conflicting files");
  // NOT-1889: the conflicted merge was aborted, never committed — the local
  // branch still sits at the handed-off tip (no marked merge pinned for the
  // repair round) and origin still lacks the moved base.
  assert.equal(
    execFileSync("git", ["rev-parse", "refs/heads/issue-1"], { cwd: local, encoding: "utf8" }).trim(),
    handoff.headSha,
    "the local branch is untouched by the aborted conflicted merge"
  );
  assert.equal(branchContains(local, baseMovedSha, "issue-1"), false);
  assert.equal(branchContains(origin, baseMovedSha, "issue-1"), false);
  // ... and no merge-sync checkout is left behind.
  const root = path.join(local, ".agent-dealer-worktrees");
  const leftovers = fs.existsSync(root) ? fs.readdirSync(root).filter((e) => e.startsWith("merge-sync-")) : [];
  assert.deepEqual(leftovers, []);
});

test("NOT-310: still conflicting after the conflict-repair round escalates once, listing files", async () => {
  const { local, handoff } = initNot310Repos({ conflict: true });
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: false, reason: NOT_MERGEABLE };
  });

  const issueId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(issueId);
  await complete(issueId, handoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });
  assert.equal(getIssue(issueId)!.status, "repairing");

  // The conflict-repair round runs and hands off; the reviewer approves again.
  await complete(issueId, handoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(merges, 2);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0);
  const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1, "exactly one policy_escalation exists");
  assert.equal(open[0]!.actionType, "policy_escalation");
  assert.match(open[0]!.reason, /shared\.txt/);
  assert.deepEqual(JSON.parse(open[0]!.responseOptionsJson!), [
    { choice: "retry_merge", label: "Retry merge" },
    { choice: "repair", label: "Another repair round" },
    { choice: "close", label: "Close" },
  ]);
  const evidence = JSON.parse(open[0]!.evidenceJson!) as Record<string, unknown>;
  assert.equal(evidence.mergeFailure, true);
  assert.deepEqual(evidence.conflictingFiles, ["shared.txt"]);
});

test("escalate txn no-ops when a racing success already marked the issue done", async () => {
  const { finalizeAutoMerge } = await import("./auto-merge.js");
  const { transitionIssue } = await import("../repository/issues.js");
  const { completeWorkflowInstance } = await import("../repository/workflow-events.js");

  let issueId = "";
  setMergePrForTests(async () => {
    // Simulate a racing success that completed the issue before this failure path escalates.
    const inst = getActiveWorkflowInstance(issueId)!;
    transitionIssue(issueId, "done", {
      currentOwner: "system",
      currentIntent: "Auto-merged after reviewer approval",
    });
    completeWorkflowInstance(inst.id, "done");
    return { ok: false, reason: "transient rate limit" };
  });

  issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  await parkForAutoMerge(issueId);

  const result = await finalizeAutoMerge(issueId);
  assert.equal(result.issueStatus, "done");
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    0,
    "must not open policy_escalation on an already-done issue"
  );
});

// ---------------------------------------------------------------------------
// NOT-356: after Dealer merges a PR, the other open Dealer PRs on the same repo +
// base are probed against the new base tip and the idle conflicting ones synced.

const { settleBaseAdvancedScansForTests, setBaseAdvancedProbeForTests } = await import("./base-advanced-scan.js");
const { probeBaseConflict, observeGitCommands } = await import("../adapters/git-worktree.js");

/** origin + clone with one pushed branch per sibling. A `conflict` sibling edits the
 * line of shared.txt the merged PR also edits; a clean one adds its own file.
 * `landMergedPr` lands that merged PR's change on origin/main. */
function initSiblingRepos(siblings: Array<{ branch: string; conflict: boolean }>): {
  origin: string;
  local: string;
  heads: Record<string, string>;
  landMergedPr: () => string;
} {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not356-origin-"));
  fs.cpSync(siblingOriginTemplate, origin, { recursive: true });

  const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not356-local-"));
  fs.cpSync(siblingLocalTemplate, local, { recursive: true });
  g(local, "remote", "set-url", "origin", origin);
  const heads: Record<string, string> = {};
  for (const s of siblings) {
    g(local, "checkout", "-q", "-b", s.branch, "main");
    if (s.conflict) fs.writeFileSync(path.join(local, "shared.txt"), `line1\n${s.branch} change\n`);
    else fs.writeFileSync(path.join(local, `${s.branch}.txt`), "own file\n");
    g(local, "add", ".");
    g(local, "commit", "-q", "-m", `${s.branch} feature`);
    g(local, "push", "-q", "-u", "origin", s.branch);
    heads[s.branch] = g(local, "rev-parse", "HEAD");
    g(local, "checkout", "-q", "main");
  }
  let landed = 0;
  const landMergedPr = () => {
    landed += 1;
    fs.writeFileSync(path.join(origin, "shared.txt"), `line1\nmerged change ${landed}\n`);
    g(origin, "add", ".");
    g(origin, "commit", "-q", "-m", `merged sibling PR ${landed}`);
    return g(origin, "rev-parse", "HEAD");
  };
  return { origin, local, heads, landMergedPr };
}

function originTip(origin: string, branch: string): string {
  return execFileSync("git", ["rev-parse", branch], { cwd: origin, encoding: "utf8" }).trim();
}

/** The merged issue: handed off and parked for auto-merge. Set up before siblings
 * (parkForAutoMerge clears every work item). */
async function parkedMergeIn(repo: string): Promise<string> {
  const issueId = newIssue({ autoMerge: true, repo });
  startWorkflow(issueId);
  await complete(issueId, { ...cleanHandoff, branch: "merged-pr" });
  await parkForAutoMerge(issueId);
  return issueId;
}

/** The developer effect's durable proof that Dealer pushed `sha` to the branch. */
async function recordDealerPush(issueId: string, branch: string, sha: string): Promise<void> {
  const { appendWorkflowEvent } = await import("../repository/workflow-events.js");
  appendWorkflowEvent({
    issueId,
    workflowInstanceId: getActiveWorkflowInstance(issueId)!.id,
    workerSessionId: null,
    type: "checkpoint.observed",
    actorType: "developer",
    stage: getIssue(issueId)!.status,
    payload: { kind: "branch_pushed", observedSha: sha, branch },
  });
}

/** An idle sibling: Dealer pushed `pushedSha` (default: the handed-off head), then
 * handed off at `headSha`; its reviewer round still queued. */
async function idleSiblingIn(
  repo: string,
  branch: string,
  headSha: string,
  prNumber: number,
  pushedSha: string = headSha
): Promise<string> {
  const issueId = newIssue({ autoMerge: false, repo });
  startWorkflow(issueId);
  await recordDealerPush(issueId, branch, pushedSha);
  // Hold back earlier siblings' queued reviewer rounds so the claim gets this issue's item.
  const held = getDb()
    .prepare("SELECT id, available_at FROM work_items WHERE issue_id != ? AND status = 'pending'")
    .all(issueId) as Array<{ id: string; available_at: string }>;
  const setAvailable = getDb().prepare("UPDATE work_items SET available_at = ? WHERE id = ?");
  for (const h of held) setAvailable.run("9999-01-01T00:00:00.000Z", h.id);
  try {
    await complete(issueId, { ...cleanHandoff, branch, headSha, prNumber, prUrl: `https://gh/pr/${prNumber}` });
  } finally {
    for (const h of held) setAvailable.run(h.available_at, h.id);
  }
  assert.equal(getIssue(issueId)!.status, "reviewing");
  return issueId;
}

function baseAdvancedEvents(issueId: string): Array<Record<string, unknown>> {
  return listWorkflowEventsForIssue(issueId)
    .filter((e) => e.type === "base.advanced")
    .map((e) => JSON.parse(e.payloadJson!) as Record<string, unknown>);
}

function syncEvents(issueId: string): Array<Record<string, unknown>> {
  return listWorkflowEventsForIssue(issueId)
    .filter((e) => e.type === "auto_merge.conflict_sync")
    .map((e) => JSON.parse(e.payloadJson!) as Record<string, unknown>);
}

// NOT-1323: after an operator round validates a head, a later landing on main
// (the 2026-12-20 sequence: a sibling PR merges first) must not park the issue
// on the operator stale-base hold. Finalize runs the same 1-of-1 post-approval
// base sync as the non-operator path: a clean sync is CI-polled, carries the
// operator approval onto the synced head, and merges without a re-review round
// (no code changed beyond the base merge); a conflicting sync queues the
// conflict-repair developer round; needs_human is reached only once the budget
// is spent or the repair round has already run and still conflicts.
test("NOT-1323: operator-validated PR auto-syncs a stale base, merges clean, repairs conflicts, holds only when spent", async () => {
  const { finalizeAutoMerge, readMergeApproval } = await import("./auto-merge.js");
  const { appendWorkflowEvent } = await import("../repository/workflow-events.js");
  const { createOperatorRound, updateOperatorRound, getOperatorRoundForIssue } = await import(
    "../repository/operator-rounds.js"
  );
  const { postApprovalSyncBudget } = await import("./merge-conflict-sync.js");

  async function operatorPark(issueId: string, headSha: string): Promise<string> {
    await parkForAutoMerge(issueId);
    const instanceId = getActiveWorkflowInstance(issueId)!.id;
    createOperatorRound({
      issueId,
      workflowInstanceId: instanceId,
      trigger: "changes_requested",
      findings: [],
      startHeadSha: headSha,
    });
    updateOperatorRound(issueId, { outcome: "awaiting_merge", validatedHeadSha: headSha });
    return instanceId;
  }

  // Clean sync, the real two-PR sequence: both PRs are approved on the old
  // tip (the second operator-validated), the FIRST merges through
  // finalizeAutoMerge (its stubbed merge lands on origin/main, as in the
  // NOT-356 tests) and the base-advanced scan that merge starts settles on
  // the second PR before its finalize. Finalize then auto-syncs the second
  // onto the new tip, passes the post-sync checks poll, and merges the
  // synced head — done with no needs_human hold and no reviewer round.
  {
    const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "pr-two", conflict: false }]);
    const B = heads["pr-two"]!;
    let checksPolls = 0;
    setConflictSyncGithubForTests({
      checksSnapshot: async () => {
        checksPolls += 1;
        return "success";
      },
    });
    const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];

    // Second PR first: handed off at B, Dealer's push on record, then parked
    // and operator-validated on the old tip — before anything merges.
    const issueId = newIssue({ autoMerge: true, repo: local });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, branch: "pr-two", headSha: B, prNumber: 43, prUrl: "https://gh/pr/43" });
    await recordDealerPush(issueId, "pr-two", B);
    const instanceId = await operatorPark(issueId, B);

    // First PR: created and approved (parked for auto-merge) on the same base.
    const firstIssueId = await parkedMergeIn(local);

    // The first merge runs through Dealer's own finalize path; the stubbed
    // merge adapter landing on origin/main is the GitHub-merge stand-in the
    // NOT-356 sibling tests use. No ready-gate override is installed yet: a
    // faked merge skips the gate, so the first finalize pinned-merges its
    // approved head and starts the base-advanced scan for open siblings.
    let landedSha = "";
    setMergePrForTests(async (opts) => {
      mergeCalls.push(opts);
      landedSha = landMergedPr();
      return { ok: true };
    });
    assert.equal((await finalizeAutoMerge(firstIssueId)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();

    assert.equal(getIssue(firstIssueId)!.status, "done");
    assert.equal(getActiveWorkflowInstance(firstIssueId), null);
    const firstMergeCalls: typeof mergeCalls = [{ cwd: local, number: 42, expectedHeadSha: "abc123", repo: local }];
    assert.deepEqual(mergeCalls, firstMergeCalls);
    assert.notEqual(landedSha, "", "the first merge landed a new main tip");
    assert.equal(originTip(origin, "main"), landedSha);
    // The scan the first merge started probed the operator-validated second
    // PR against the new tip and left it exactly as it was: clean probe, no
    // sync, no budget spent — still parked awaiting its own finalize.
    const scanEvents = baseAdvancedEvents(issueId);
    assert.equal(scanEvents.length, 1, "the first merge's scan settled on the second PR");
    assert.equal(scanEvents[0]!.action, "clean");
    assert.equal(scanEvents[0]!.mergedIssueId, firstIssueId);
    assert.equal(getIssue(issueId)!.status, "final_review");
    assert.equal(getIssue(issueId)!.prNumber, 43, "the second PR keeps its distinct identity");
    assert.equal(getIssue(firstIssueId)!.prNumber, 42, "the first PR is PR 42");
    assert.deepEqual(readMergeApproval(issueId, instanceId), { headSha: B });
    assert.equal(getOperatorRoundForIssue(issueId)?.outcome, "awaiting_merge");
    assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 0, limit: 1, tips: [] });
    assert.deepEqual(syncEvents(issueId), [], "a clean scan syncs nothing");
    assert.equal(branchContains(origin, landedSha, "pr-two"), false, "second PR is behind the new main tip");

    // Second finalize: still operator-validated on B, with the gate reporting
    // the stale base against the tip the first merge landed. The automatic
    // post-approval sync must carry it to done.
    setMergePrForTests(async (opts) => {
      mergeCalls.push(opts);
      return { ok: true };
    });
    const gate = makeGate1050({
      head: B,
      draft: true,
      ancestryByHead: (head) => ({ tip: landedSha, ancestor: head !== B }),
      runsByHead: { [B]: [[run1050(1, "success")]] },
    });
    gate.use();

    const result = await finalizeAutoMerge(issueId);
    await settleBaseAdvancedScansForTests();

    const syncedSha = execFileSync("git", ["rev-parse", "pr-two"], { cwd: origin, encoding: "utf8" }).trim();
    assert.notEqual(syncedSha, B);
    assert.equal(result.issueStatus, "done");
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(getActiveWorkflowInstance(issueId), null);
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
      0,
      "no needs_human stale-base hold after the operator round"
    );
    assert.equal(
      listWorkItemsForIssue(issueId).filter((i) => i.status === "pending" || i.status === "leased").length,
      0,
      "a clean base sync does not force a re-review round"
    );
    assert.deepEqual(mergeCalls, [
      { cwd: local, number: 42, expectedHeadSha: "abc123", repo: local },
      { cwd: local, number: 43, expectedHeadSha: syncedSha, repo: local },
    ]);
    assert.equal(
      getIssue(issueId)!.headSha,
      syncedSha,
      "the completed issue reports the synced head Dealer merged, not the pre-sync head"
    );
    assert.ok(checksPolls >= 1, "expected the checks poll to re-run on the synced head");
    assert.equal(branchContains(origin, landedSha, "pr-two"), true, "synced branch contains the new main tip");
    assert.deepEqual(readMergeApproval(issueId, instanceId), { headSha: syncedSha });
    assert.equal(getOperatorRoundForIssue(issueId)?.outcome, "merged");
    assert.equal(postApprovalSyncBudget(issueId, instanceId).used, 1, "the clean sync spends the 1-of-1 budget");
  }

  // Conflicting sync: the automatic sync queues the conflict-repair developer
  // round instead of the operator stale-base hold. Only once that round has
  // run and the re-approved head still conflicts does finalize hold.
  {
    const { local, baseMovedSha, handoff } = initNot310Repos({ conflict: true });
    const B = handoff.headSha;
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    setMergePrForTests(async () => ({ ok: false, reason: NOT_MERGEABLE }));
    const issueId = newIssue({ autoMerge: true, repo: local });
    startWorkflow(issueId);
    await complete(issueId, handoff);
    await operatorPark(issueId, B);
    const gate = makeGate1050({
      head: B,
      draft: true,
      ancestryByHead: (head) => ({ tip: baseMovedSha, ancestor: head !== B }),
      runsByHead: { [B]: [[run1050(1, "success")]] },
    });
    gate.use();

    const parked = await finalizeAutoMerge(issueId);
    assert.equal(parked.issueStatus, "repairing");
    assert.equal(getIssue(issueId)!.status, "repairing");
    assert.equal(listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length, 0);
    const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.kind, "developer");
    const parsedPayload = JSON.parse(pending[0]!.payloadJson!) as {
      conflictRepair?: { baseBranch: string; branch: string; files: string[] };
    };
    assert.deepEqual(parsedPayload.conflictRepair, {
      baseBranch: "main",
      branch: "issue-1",
      files: ["shared.txt"],
    });
    assert.equal(
      (parsedPayload.conflictRepair as Record<string, unknown> | undefined)?.mergeCommitSha,
      undefined,
      "NOT-1889: the repair round is not pinned to a marked merge commit"
    );

    await complete(issueId, handoff);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.equal(getIssue(issueId)!.status, "needs_human", "repair spent and still conflicting holds");
    assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0, "no second repair round");
    const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
    assert.equal(open.length, 1);
    assert.match(open[0]!.reason, /shared\.txt/);
    assert.deepEqual((JSON.parse(open[0]!.evidenceJson!) as { conflictingFiles?: unknown }).conflictingFiles, [
      "shared.txt",
    ]);
  }

  // Budget spent (the one update plus three clean re-syncs): NOT-1534 allows
  // another clean sync onto the new base tip — the operator approval carries
  // onto the cleanly synced head and the pinned merge runs; no hold.
  {
    const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
    const B = handoff.headSha;
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    const mergeCalls1534: Array<{ cwd: string; number: number; expectedHeadSha: string }> = [];
    setMergePrForTests(async (opts) => {
      mergeCalls1534.push(opts);
      return { ok: true };
    });
    const issueId = newIssue({ autoMerge: true, repo: local });
    startWorkflow(issueId);
    await complete(issueId, handoff);
    const instanceId = await operatorPark(issueId, B);
    for (const baseSha of ["earlier-tip-1", "earlier-tip-2", "earlier-tip-3"]) {
      appendWorkflowEvent({
        issueId,
        workflowInstanceId: instanceId,
        workerSessionId: null,
        type: "auto_merge.conflict_sync",
        actorType: "system",
        stage: "final_review",
        payload: { outcome: "rereview_queued", baseSha },
      });
    }
    const gate = makeGate1050({
      head: B,
      draft: true,
      ancestryByHead: (head) => ({ tip: baseMovedSha, ancestor: head !== B }),
      runsByHead: { [B]: [[run1050(1, "success")]] },
    });
    gate.use();

    const parked = await finalizeAutoMerge(issueId);
    assert.equal(parked.issueStatus, "done", getIssue(issueId)!.currentIntent ?? "");
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length, 0, "no stale-base hold past 3 of 3");
    const syncedPastCap = execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
    assert.notEqual(syncedPastCap, B);
    assert.equal(branchContains(origin, baseMovedSha, "issue-1"), true, "the fourth clean sync pushed the new base");
    assert.deepEqual(mergeCalls1534.map((c) => c.expectedHeadSha), [syncedPastCap], "merged pinned to the revalidated synced head");
    assert.equal(postApprovalSyncBudget(issueId, instanceId).used, 4);
    assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0);
  }

  // Crash after the clean sync push, before the synced-head approval is
  // recorded: the sync durably pushed the merged head and wrote its
  // rereview_queued audit (approved -> synced), then the process died in
  // the gap before handleStaleBase recorded the operator approval for the
  // synced head. Recovery re-reads the OLD approval, the gate reports
  // head_moved to the synced head, and finalize must recognize the exact
  // durable audit, carry the operator approval onto the synced head, and
  // merge it pinned — not hold needs_human for a head Dealer itself pushed.
  {
    const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "pr-crash", conflict: false }]);
    const B = heads["pr-crash"]!;
    const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
    setMergePrForTests(async (opts) => {
      mergeCalls.push(opts);
      return { ok: true };
    });
    const issueId = newIssue({ autoMerge: true, repo: local });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, branch: "pr-crash", headSha: B, prNumber: 43, prUrl: "https://gh/pr/43" });
    const instanceId = await operatorPark(issueId, B);
    const landedSha = landMergedPr();
    // The crashed attempt's sync, replayed by hand: merge the landed tip
    // into the PR branch, push it, and write the sync's durable audit.
    const g = (...args: string[]) => execFileSync("git", args, { cwd: local, encoding: "utf8" }).trim();
    g("checkout", "-q", "pr-crash");
    g("fetch", "-q", "origin", "main");
    g("merge", "-q", "--no-edit", "origin/main");
    g("push", "-q", "origin", "pr-crash");
    g("checkout", "-q", "main");
    const syncedSha = g("rev-parse", "pr-crash");
    assert.notEqual(syncedSha, B);
    appendWorkflowEvent({
      issueId,
      workflowInstanceId: instanceId,
      workerSessionId: null,
      type: "auto_merge.conflict_sync",
      actorType: "system",
      stage: "final_review",
      payload: { outcome: "rereview_queued", baseSha: landedSha, approvedHeadSha: B, headSha: syncedSha },
    });
    assert.deepEqual(
      readMergeApproval(issueId, instanceId),
      { headSha: B },
      "interruption point: recovery still reads the pre-sync approval"
    );
    const gate = makeGate1050({
      head: syncedSha,
      draft: true,
      ancestryByHead: (head) => ({ tip: landedSha, ancestor: head !== B }),
      runsByHead: { [syncedSha]: [[run1050(1, "success")]] },
    });
    gate.use();

    const result = await finalizeAutoMerge(issueId);

    assert.equal(result.issueStatus, "done", "recovery resumes the clean sync instead of holding for a human");
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(getActiveWorkflowInstance(issueId), null);
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
      0,
      "no operator head-moved hold after restart"
    );
    assert.equal(
      listWorkItemsForIssue(issueId).filter((i) => i.status === "pending" || i.status === "leased").length,
      0,
      "recovery carries the approval over without a re-review round"
    );
    assert.deepEqual(mergeCalls, [{ cwd: local, number: 43, expectedHeadSha: syncedSha, repo: local }]);
    assert.equal(
      getIssue(issueId)!.headSha,
      syncedSha,
      "crash recovery re-pins the completed issue to the synced head it merged"
    );
    assert.deepEqual(readMergeApproval(issueId, instanceId), { headSha: syncedSha });
    assert.equal(getOperatorRoundForIssue(issueId)?.outcome, "merged");
    assert.equal(originTip(origin, "pr-crash"), syncedSha, "recovery pushes no second sync");
    assert.equal(branchContains(origin, landedSha, "pr-crash"), true, "synced branch contains the new main tip");
  }
});

// ---------------------------------------------------------------------------
// NOT-1800: a restart inside the sync's post-push checks wait leaves only the
// `base_update_pushed` audit (approved A -> synced B) — `rereview_queued` is
// written only after the wait. Recovery, retry_merge and an operator
// sync_base must still recognize B as Dealer's own clean sync, wait for
// checks pinned to B, and merge it on green; a head with no exact audit keeps
// today's head-moved hold.

/** An operator-validated (`operator`) or landing-vouched (`land`) park on A,
 *  then Dealer's sync pushed B and audited only `base_update_pushed`. */
async function restartAfterPush1800(
  vouch: "operator" | "land",
  branch: string,
  prNumber: number,
  auditHead?: string,
  omitBaseSha = false
): Promise<{
  issueId: string;
  instanceId: string;
  A: string;
  syncedSha: string;
  landedSha: string;
  local: string;
  origin: string;
}> {
  const { recordMergeApproval } = await import("./auto-merge.js");
  const { appendWorkflowEvent } = await import("../repository/workflow-events.js");
  const { createOperatorRound, updateOperatorRound } = await import("../repository/operator-rounds.js");
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch, conflict: false }]);
  const A = heads[branch]!;
  const issueId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(issueId);
  await complete(issueId, { ...cleanHandoff, branch, headSha: A, prNumber, prUrl: `https://gh/pr/${prNumber}` });
  await parkForAutoMerge(issueId);
  const instanceId = getActiveWorkflowInstance(issueId)!.id;
  if (vouch === "operator") {
    createOperatorRound({ issueId, workflowInstanceId: instanceId, trigger: "changes_requested", findings: [], startHeadSha: A });
    updateOperatorRound(issueId, { outcome: "awaiting_merge", validatedHeadSha: A });
  } else {
    recordMergeApproval({ issueId, workflowInstanceId: instanceId, headSha: A, source: "land", stage: "final_review", round: 1 });
  }
  const landedSha = landMergedPr();
  const g = (...args: string[]) => execFileSync("git", args, { cwd: local, encoding: "utf8" }).trim();
  g("checkout", "-q", branch);
  g("fetch", "-q", "origin", "main");
  g("merge", "-q", "--no-edit", "origin/main");
  g("push", "-q", "origin", branch);
  g("checkout", "-q", "main");
  const syncedSha = g("rev-parse", branch);
  // The interrupted sync's only durable proof: the push-time audit.
  appendWorkflowEvent({
    issueId,
    workflowInstanceId: instanceId,
    workerSessionId: null,
    type: "auto_merge.conflict_sync",
    actorType: "system",
    stage: "final_review",
    payload: {
      outcome: "base_update_pushed",
      branch,
      baseBranch: "main",
      // The A→B pair is the proof; an audit without a base SHA still counts.
      ...(omitBaseSha ? {} : { baseSha: landedSha }),
      approvedHeadSha: A,
      headSha: auditHead ?? syncedSha,
      mergeChangedHead: true,
    },
  });
  makeGate1050({
    head: syncedSha,
    draft: true,
    ancestryByHead: (head) => ({ tip: landedSha, ancestor: head !== A }),
    runsByHead: { [syncedSha]: [[run1050(1, "success")]] },
  }).use();
  return { issueId, instanceId, A, syncedSha, landedSha, local, origin };
}

test("NOT-1800: restart after base_update_pushed — green checks on the synced head merge it (operator, land); red checks never merge; a foreign head still holds", async () => {
  const { finalizeAutoMerge, readMergeApproval } = await import("./auto-merge.js");
  for (const vouch of ["operator", "land"] as const) {
    // Green: the resumed wait is pinned to the synced head, then it merges.
    {
      const polled: Array<string | undefined> = [];
      setConflictSyncGithubForTests({
        checksSnapshot: async (o: { expectedHeadSha?: string }) => {
          polled.push(o.expectedHeadSha);
          return "success";
        },
      });
      const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
      setMergePrForTests(async (opts) => {
        mergeCalls.push(opts);
        return { ok: true };
      });
      const s = await restartAfterPush1800(vouch, `pr-green-${vouch}`, 51, undefined, vouch === "land");
      const result = await finalizeAutoMerge(s.issueId);
      const holds = listWorkflowEventsForIssue(s.issueId).filter((e) => e.type === "human_action.requested");
      assert.deepEqual(holds.map((e) => e.payloadJson), [], `${vouch}: no human action`);
      assert.equal(result.issueStatus, "done", `${vouch}: ${getIssue(s.issueId)!.currentIntent ?? ""}`);
      assert.deepEqual(polled, [s.syncedSha], `${vouch}: one checks wait pinned to the synced head`);
      assert.deepEqual(mergeCalls, [{ cwd: s.local, number: 51, expectedHeadSha: s.syncedSha, repo: s.local }]);
      assert.deepEqual(readMergeApproval(s.issueId, s.instanceId), { headSha: s.syncedSha });
      const approvals = listWorkflowEventsForIssue(s.issueId)
        .filter((e) => e.type === "auto_merge.approved")
        .map((e) => JSON.parse(e.payloadJson!) as { headSha: string; source: string });
      assert.deepEqual(approvals[approvals.length - 1], { headSha: s.syncedSha, source: vouch });
      assert.equal(originTip(s.origin, `pr-green-${vouch}`), s.syncedSha, "no second sync push");
    }
    // Red: no merge, no approval for the synced head; operator -> CI repair, land -> hold.
    {
      setConflictSyncGithubForTests({ checksSnapshot: async () => "failure" });
      const mergeCalls: string[] = [];
      setMergePrForTests(async (opts) => {
        mergeCalls.push(opts.expectedHeadSha);
        return { ok: true };
      });
      const s = await restartAfterPush1800(vouch, `pr-red-${vouch}`, 52, undefined, vouch === "operator");
      const result = await finalizeAutoMerge(s.issueId);
      assert.deepEqual(mergeCalls, [], `${vouch}: red checks never merge`);
      assert.deepEqual(readMergeApproval(s.issueId, s.instanceId), { headSha: s.A }, `${vouch}: no approval for the synced head`);
      if (vouch === "operator") {
        assert.equal(result.issueStatus, "repairing");
        const pending = listWorkItemsForIssue(s.issueId).filter((i) => i.status === "pending");
        assert.equal(pending.length, 1);
        const marker = (
          JSON.parse(pending[0]!.payloadJson!) as { postSyncCiRepair?: { failedHeadSha: string; baseSha: string } }
        ).postSyncCiRepair;
        assert.equal(marker?.failedHeadSha, s.syncedSha, "today's post-sync CI repair round, pinned to the synced head");
        assert.equal(marker?.baseSha, s.landedSha, "a base-less audit resolves the merged base from the synced head");
        // `claim()` leases the oldest pending item: retire this one so the next
        // sub-case leases its own issue's work item.
        const { cancelWorkItem } = await import("../repository/work-items.js");
        cancelWorkItem(pending[0]!.id);
      } else {
        assert.equal(result.issueStatus, "needs_human");
        const open = listHumanActionsForIssue(s.issueId).filter((a) => a.status === "open");
        assert.equal(open.length, 1);
        assert.match(open[0]!.reason, /PR checks failed on the merged head/);
        assert.match(open[0]!.reason, /No repair round was queued for this landing/);
      }
    }
  }
  // Foreign head: the only audit names a different synced SHA — today's hold, no checks wait.
  {
    let polls = 0;
    setConflictSyncGithubForTests({
      checksSnapshot: async () => {
        polls += 1;
        return "success";
      },
    });
    const mergeCalls: string[] = [];
    setMergePrForTests(async (opts) => {
      mergeCalls.push(opts.expectedHeadSha);
      return { ok: true };
    });
    const s = await restartAfterPush1800("operator", "pr-foreign", 53, "f".repeat(40));
    const result = await finalizeAutoMerge(s.issueId);
    assert.equal(result.issueStatus, "needs_human");
    assert.deepEqual(mergeCalls, []);
    assert.equal(polls, 0, "a foreign head never earns a checks wait");
    const open = listHumanActionsForIssue(s.issueId).filter((a) => a.status === "open");
    assert.equal(open.length, 1);
    assert.match(open[0]!.reason, /^Operator round held: the PR head moved from the validated /);
  }
});

test("NOT-1800: retry_merge on a landing head-moved hold whose head carries only base_update_pushed merges after green checks", async () => {
  const { finalizeAutoMerge } = await import("./auto-merge.js");
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  // The first recovery cannot read checks (the restart window): it holds with today's text.
  let checks: "unreadable" | "success" = "unreadable";
  setConflictSyncGithubForTests({
    checksSnapshot: async () => {
      if (checks === "unreadable") throw new Error("checks API unavailable");
      return "success";
    },
  });
  const mergeCalls: string[] = [];
  setMergePrForTests(async (opts) => {
    mergeCalls.push(opts.expectedHeadSha);
    return { ok: true };
  });
  const s = await restartAfterPush1800("land", "pr-retry", 54);
  const held = await finalizeAutoMerge(s.issueId);
  assert.equal(held.issueStatus, "needs_human");
  assert.deepEqual(mergeCalls, []);
  const open = listHumanActionsForIssue(s.issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1);
  assert.match(open[0]!.reason, /^Landing held: the PR head moved from the vouched /);

  checks = "success";
  const resolved = await resolveHumanActionAndAdvanceAsync(open[0]!.id, "op", "retry_merge");
  assert.equal(resolved.ok, true);
  assert.equal(
    getIssue(s.issueId)!.status,
    "done",
    `retry_merge merges the synced head: ${getIssue(s.issueId)!.currentIntent ?? ""}`
  );
  assert.deepEqual(mergeCalls, [s.syncedSha], "merged pinned to the synced head");
  assert.equal(listHumanActionsForIssue(s.issueId).filter((a) => a.status === "open").length, 0);
});

test("NOT-1800: operator sync_base carries a land/operator vouch onto Dealer's synced head and merges it — no review round", async () => {
  const { runHumanStaleBaseSync, recordMergeApproval, readMergeApproval } = await import("./auto-merge.js");
  const { cancelWorkItem } = await import("../repository/work-items.js");
  const { transitionIssue } = await import("../repository/issues.js");
  const { createOperatorRound, updateOperatorRound } = await import("../repository/operator-rounds.js");
  for (const vouch of ["land", "operator"] as const) {
    const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
    const A = handoff.headSha;
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    const mergeCalls: string[] = [];
    setMergePrForTests(async (opts) => {
      mergeCalls.push(opts.expectedHeadSha);
      return { ok: true };
    });
    const issueId = newIssue({ autoMerge: true, repo: local });
    startWorkflow(issueId);
    await complete(issueId, handoff);
    for (const item of listWorkItemsForIssue(issueId)) {
      if (item.status === "pending" || item.status === "leased") cancelWorkItem(item.id);
    }
    const instanceId = getActiveWorkflowInstance(issueId)!.id;
    recordMergeApproval({ issueId, workflowInstanceId: instanceId, headSha: A, source: vouch, stage: "final_review", round: 1 });
    if (vouch === "operator") {
      createOperatorRound({ issueId, workflowInstanceId: instanceId, trigger: "changes_requested", findings: [], startHeadSha: A });
      updateOperatorRound(issueId, { outcome: "final_review", validatedHeadSha: A });
    }
    transitionIssue(issueId, "needs_human", { currentOwner: "human", currentIntent: "stale base hold" });

    const result = await runHumanStaleBaseSync(issueId);

    const syncedSha = originTip(origin, "issue-1");
    assert.notEqual(syncedSha, A);
    assert.equal(branchContains(origin, baseMovedSha, "issue-1"), true);
    assert.equal(result.issueStatus, "done", `${vouch}: ${getIssue(issueId)!.currentIntent ?? ""}`);
    assert.ok(mergeCalls.length > 0 && mergeCalls.every((sha) => sha === syncedSha), `${vouch}: merged pinned to the synced head`);
    assert.deepEqual(readMergeApproval(issueId, instanceId), { headSha: syncedSha });
    assert.deepEqual(
      listWorkItemsForIssue(issueId).filter((i) => i.status === "pending" || i.status === "leased"),
      [],
      `${vouch}: no review round opened`
    );
    assert.equal(listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length, 0);
  }
});

/** Every git command: the sync's seam plus git-worktree's runner (fetch/probe/worktree). */
function recordAllGit(): { calls: string[][]; stop: () => void } {
  const calls: string[][] = [];
  setConflictSyncGitExecForTests(async (args, opts) => {
    calls.push(args);
    return defaultSyncGitExec(args, opts);
  });
  const stop = observeGitCommands((args) => {
    calls.push([...args]);
  });
  return { calls, stop };
}

function assertNoForceNoRebase(calls: string[][]): void {
  for (const args of calls) {
    assert.ok(!args.includes("rebase"), `never rebase: git ${args.join(" ")}`);
    if (args[0] === "push") {
      assert.ok(
        args.every((a) => !/^(-f|--force)/.test(a) && !a.startsWith("+")),
        `push must never force: git ${args.join(" ")}`
      );
    }
  }
}

const syncMerges = (calls: string[][]) => calls.filter((a) => a.includes("merge") && a.includes("--no-edit"));

afterEach(() => {
  setBaseAdvancedProbeForTests(null);
});

test("NOT-356: an idle sibling that now conflicts is probed, synced, and sent one repair round naming the files", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-a", conflict: true }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-a", heads["sib-a"]!, 43);
  const reviewerItem = listWorkItemsForIssue(siblingId).find((i) => i.status === "pending")!;
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const { calls, stop } = recordAllGit();
  try {
    const { finalizeAutoMerge } = await import("./auto-merge.js");
    const result = await finalizeAutoMerge(mergedId);
    assert.equal(result.issueStatus, "done");
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }

  const events = baseAdvancedEvents(siblingId);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.action, "repair_queued");
  assert.equal(events[0]!.probe, "conflict");
  assert.deepEqual(events[0]!.files, ["shared.txt"]);
  assert.equal(events[0]!.mergedIssueId, mergedId);
  // The local merge-tree probe ran against the fetched base, not GitHub's mergeable state.
  assert.ok(calls.some((a) => a[0] === "merge-tree" && a.includes("--write-tree") && a.includes(heads["sib-a"]!)));
  // runMergeConflictSync ran through its base_advanced entry.
  assert.deepEqual(
    syncEvents(siblingId).map((e) => [e.entry, e.outcome]),
    [["base_advanced", "repair_needed"]]
  );
  assert.equal(syncMerges(calls).length, 1);
  assert.equal(calls.filter((a) => a[0] === "push").length, 0, "a conflicted sync pushes nothing");
  assertNoForceNoRebase(calls);
  assert.equal(originTip(origin, "sib-a"), heads["sib-a"]);

  const sibling = getIssue(siblingId)!;
  assert.equal(sibling.status, "repairing");
  assert.equal(
    listWorkItemsForIssue(siblingId).find((i) => i.id === reviewerItem.id)!.status,
    "cancelled",
    "the stale reviewer round is superseded"
  );
  const pending = listWorkItemsForIssue(siblingId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.kind, "developer");
  const parsedSiblingPayload = JSON.parse(pending[0]!.payloadJson!) as {
    conflictRepair?: { baseBranch: string; branch: string; files: string[] };
  };
  assert.deepEqual(parsedSiblingPayload.conflictRepair, {
    baseBranch: "main",
    branch: "sib-a",
    files: ["shared.txt"],
  });
  assert.equal(
    (parsedSiblingPayload.conflictRepair as Record<string, unknown> | undefined)?.mergeCommitSha,
    undefined,
    "NOT-1889: the repair round is not pinned to a marked merge commit"
  );
  assert.equal(listHumanActionsForIssue(siblingId).filter((a) => a.status === "open").length, 0);
});

test("NOT-356: a sibling that does not conflict gets only a base.advanced event", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-clean", conflict: false }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-clean", heads["sib-clean"]!, 44);
  const before = listWorkflowEventsForIssue(siblingId).length;
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const { calls, stop } = recordAllGit();
  try {
    const { finalizeAutoMerge } = await import("./auto-merge.js");
    assert.equal((await finalizeAutoMerge(mergedId)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }

  const after = listWorkflowEventsForIssue(siblingId).slice(before);
  assert.deepEqual(after.map((e) => e.type), ["base.advanced"], "nothing but the event");
  assert.equal(JSON.parse(after[0]!.payloadJson!).action, "clean");
  assert.equal(syncMerges(calls).length, 0, "no sync");
  assert.equal(calls.filter((a) => a[0] === "push").length, 0);
  assert.equal(getIssue(siblingId)!.status, "reviewing");
  assert.equal(listWorkItemsForIssue(siblingId).filter((i) => i.status === "pending").length, 1);
  assert.equal(originTip(origin, "sib-clean"), heads["sib-clean"]);
});

test("NOT-356: a sibling with an active worker session is left alone with a base.advanced event", async () => {
  const { createWorkerSession, startSession } = await import("../repository/worker-sessions.js");
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-busy", conflict: true }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-busy", heads["sib-busy"]!, 45);
  const session = createWorkerSession({
    issueId: siblingId,
    role: "reviewer",
    round: 1,
    agentId: null,
    runtime: null,
  });
  assert.ok(startSession(session.id));
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const { calls, stop } = recordAllGit();
  try {
    const { finalizeAutoMerge } = await import("./auto-merge.js");
    assert.equal((await finalizeAutoMerge(mergedId)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }

  assert.deepEqual(baseAdvancedEvents(siblingId).map((e) => e.action), ["active_worker"]);
  assert.deepEqual(syncEvents(siblingId), []);
  assert.equal(syncMerges(calls).length, 0);
  assert.equal(getIssue(siblingId)!.status, "reviewing");
  assert.equal(originTip(origin, "sib-busy"), heads["sib-busy"]);
});

test("NOT-356: a sibling whose remote tip is not Dealer's last push is skipped and nothing is pushed", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-hand", conflict: true }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-hand", heads["sib-hand"]!, 46);
  // A human pushes onto the PR branch by hand.
  const g = (...args: string[]) => execFileSync("git", args, { cwd: local, encoding: "utf8" }).trim();
  g("checkout", "-q", "sib-hand");
  fs.writeFileSync(path.join(local, "hand.txt"), "by hand\n");
  g("add", ".");
  g("commit", "-q", "-m", "hand edit");
  g("push", "-q", "origin", "sib-hand");
  const handTip = g("rev-parse", "HEAD");
  g("checkout", "-q", "main");
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const { calls, stop } = recordAllGit();
  try {
    const { finalizeAutoMerge } = await import("./auto-merge.js");
    assert.equal((await finalizeAutoMerge(mergedId)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }

  const events = baseAdvancedEvents(siblingId);
  assert.deepEqual(events.map((e) => e.action), ["hand_edited"]);
  assert.equal(events[0]!.remoteSha, handTip);
  assert.equal(calls.filter((a) => a[0] === "push").length, 0, "nothing pushed");
  assert.equal(calls.filter((a) => a[0] === "merge-tree").length, 0, "not even probed");
  assert.deepEqual(syncEvents(siblingId), []);
  assert.equal(originTip(origin, "sib-hand"), handTip);
  assert.equal(getIssue(siblingId)!.status, "reviewing");
});

test("NOT-356: a sibling whose probe throws never changes the merge result, and the rest are still processed", async () => {
  const { local, heads, landMergedPr } = initSiblingRepos([
    { branch: "sib-throw", conflict: true },
    { branch: "sib-next", conflict: true },
  ]);
  const mergedId = await parkedMergeIn(local);
  const throwingId = await idleSiblingIn(local, "sib-throw", heads["sib-throw"]!, 47);
  const nextId = await idleSiblingIn(local, "sib-next", heads["sib-next"]!, 48);
  setBaseAdvancedProbeForTests(async (opts) => {
    if (opts.headRef === heads["sib-throw"]) throw new Error("probe exploded");
    return probeBaseConflict(opts);
  });
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const { finalizeAutoMerge } = await import("./auto-merge.js");
  const result = await finalizeAutoMerge(mergedId);
  assert.deepEqual(result, {
    applied: true,
    issueStatus: "done",
    nextWorkItemId: null,
    humanActionId: null,
    instanceCompleted: true,
    triggerReflect: true,
  });
  await settleBaseAdvancedScansForTests();

  assert.equal(getIssue(mergedId)!.status, "done");
  const thrown = baseAdvancedEvents(throwingId);
  assert.deepEqual(thrown.map((e) => e.action), ["failed"]);
  assert.match(String(thrown[0]!.reason), /probe exploded/);
  assert.equal(getIssue(throwingId)!.status, "reviewing", "the failing sibling is left as it was");
  assert.deepEqual(baseAdvancedEvents(nextId).map((e) => e.action), ["repair_queued"]);
  assert.equal(getIssue(nextId)!.status, "repairing");
});

test("NOT-356: a second Dealer merge in the same episode never syncs or repairs the sibling again", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-twice", conflict: true }]);
  const firstMerge = await parkedMergeIn(local);
  const secondMerge = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-twice", heads["sib-twice"]!, 49);
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const { calls, stop } = recordAllGit();
  try {
    const { finalizeAutoMerge } = await import("./auto-merge.js");
    assert.equal((await finalizeAutoMerge(firstMerge)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();
    assert.equal(getIssue(siblingId)!.status, "repairing");
    assert.equal(getIssue(siblingId)!.currentRound, 2);
    assert.equal((await finalizeAutoMerge(secondMerge)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }

  assert.deepEqual(baseAdvancedEvents(siblingId).map((e) => e.action), ["repair_queued", "repair_spent"]);
  assert.equal(syncMerges(calls).length, 1, "one sync per issue per episode");
  assert.equal(syncEvents(siblingId).length, 1);
  assert.equal(
    listWorkflowEventsForIssue(siblingId).filter((e) => e.type === "auto_merge.conflict_repair_queued").length,
    1,
    "one repair round per episode"
  );
  assert.equal(getIssue(siblingId)!.currentRound, 2);
  assertNoForceNoRebase(calls);
  assert.equal(originTip(origin, "sib-twice"), heads["sib-twice"]);
});

/** Run one Dealer merge of `mergedId` (landing its change on origin/main) and wait
 * for the sibling scan it starts, recording every git command. */
async function mergeAndScan(mergedId: string, landMergedPr: () => string): Promise<string[][]> {
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const { calls, stop } = recordAllGit();
  try {
    const { finalizeAutoMerge } = await import("./auto-merge.js");
    assert.equal((await finalizeAutoMerge(mergedId)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }
  return calls;
}

test("NOT-356: a clean sync re-enters the checks wait on the pushed head, superseding the stale reviewer", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-sync", conflict: false }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-sync", heads["sib-sync"]!, 50);
  const reviewerItem = listWorkItemsForIssue(siblingId).find((i) => i.status === "pending")!;
  const roundBefore = getIssue(siblingId)!.currentRound;
  // The probe reports a conflict GitHub could not see yet; the sync then merges cleanly.
  setBaseAdvancedProbeForTests(async () => ({ state: "conflict", files: ["shared.txt"] }) as never);
  const calls = await mergeAndScan(mergedId, landMergedPr);

  const events = baseAdvancedEvents(siblingId);
  assert.deepEqual(events.map((e) => e.action), ["synced"]);
  const synced = originTip(origin, "sib-sync");
  assert.notEqual(synced, heads["sib-sync"]);
  assert.equal(events[0]!.syncedHeadSha, synced);
  const pushes = calls.filter((a) => a[0] === "push");
  assert.deepEqual(pushes, [["push", "-u", "origin", "HEAD:refs/heads/sib-sync"]]);
  assertNoForceNoRebase(calls);

  const sibling = getIssue(siblingId)!;
  assert.equal(sibling.status, "repairing");
  assert.equal(sibling.currentOwner, "developer");
  assert.equal(sibling.currentRound, roundBefore, "re-entering the checks wait spends no round");
  assert.match(sibling.currentIntent ?? "", /waiting for CI on/);
  const items = listWorkItemsForIssue(siblingId);
  assert.equal(items.find((i) => i.id === reviewerItem.id)!.status, "cancelled", "no review of the stale head");
  const pending = items.filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.kind, "developer");
  assert.equal(pending[0]!.id, events[0]!.workItemId);
  const payload = JSON.parse(pending[0]!.payloadJson!);
  assert.equal(payload.publishOnly, true, "a no-agent CI wait on the pushed head");
  assert.equal(payload.branch, "sib-sync");
  assert.equal(payload.conflictRepair, undefined);
});

test("NOT-356: an origin reset to an older Dealer head is a hand edit, not Dealer's last push", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-old", conflict: true }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-old", heads["sib-old"]!, 51);
  // Dealer later pushed a newer head (a base sync) onto the branch ...
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  g(local, "checkout", "-q", "sib-old");
  fs.writeFileSync(path.join(local, "later.txt"), "dealer sync\n");
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "dealer sync");
  g(local, "push", "-q", "origin", "sib-old");
  const newer = g(local, "rev-parse", "HEAD");
  g(local, "checkout", "-q", "main");
  const { appendWorkflowEvent } = await import("../repository/workflow-events.js");
  appendWorkflowEvent({
    issueId: siblingId,
    workflowInstanceId: getActiveWorkflowInstance(siblingId)!.id,
    workerSessionId: null,
    type: "auto_merge.conflict_sync",
    actorType: "system",
    stage: "reviewing",
    payload: { outcome: "synced", entry: "base_advanced", branch: "sib-old", baseBranch: "main", headSha: newer },
  });
  // ... and a human reset origin back to the older Dealer handoff head.
  g(origin, "update-ref", "refs/heads/sib-old", heads["sib-old"]!);

  const calls = await mergeAndScan(mergedId, landMergedPr);

  const events = baseAdvancedEvents(siblingId);
  assert.deepEqual(events.map((e) => e.action), ["hand_edited"]);
  assert.equal(events[0]!.remoteSha, heads["sib-old"]);
  assert.equal(events[0]!.lastPushedSha, newer);
  assert.equal(calls.filter((a) => a[0] === "push").length, 0);
  assert.equal(calls.filter((a) => a[0] === "merge-tree").length, 0);
  assert.equal(originTip(origin, "sib-old"), heads["sib-old"]);
  assert.equal(getIssue(siblingId)!.status, "reviewing");
});

test("NOT-356: an external push accepted by a publish-only clean handoff is still a hand edit", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-ext", conflict: true }]);
  const mergedId = await parkedMergeIn(local);
  // Dealer pushed its head; then someone pushed outside the coordinator, and the
  // publish-only retry accepted origin and handed off at that observed head.
  const g = (...args: string[]) => execFileSync("git", args, { cwd: local, encoding: "utf8" }).trim();
  g("checkout", "-q", "sib-ext");
  fs.writeFileSync(path.join(local, "hand.txt"), "by hand\n");
  g("add", ".");
  g("commit", "-q", "-m", "hand edit");
  g("push", "-q", "origin", "sib-ext");
  const handTip = g("rev-parse", "HEAD");
  g("checkout", "-q", "main");
  const siblingId = await idleSiblingIn(local, "sib-ext", handTip, 54, heads["sib-ext"]!);
  assert.equal(getIssue(siblingId)!.headSha, handTip, "the handoff recorded the observed head");
  assert.equal(
    JSON.parse(listWorkflowEventsForIssue(siblingId).find((e) => e.type === "pull_request.opened")!.payloadJson!).headSha,
    handTip
  );

  const calls = await mergeAndScan(mergedId, landMergedPr);

  const events = baseAdvancedEvents(siblingId);
  assert.deepEqual(events.map((e) => e.action), ["hand_edited"]);
  assert.equal(events[0]!.remoteSha, handTip);
  assert.equal(events[0]!.lastPushedSha, heads["sib-ext"]);
  assert.equal(calls.filter((a) => a[0] === "push").length, 0, "nothing pushed");
  assert.equal(calls.filter((a) => a[0] === "merge-tree").length, 0, "not even probed");
  assert.deepEqual(syncEvents(siblingId), []);
  assert.equal(originTip(origin, "sib-ext"), handTip);
  assert.equal(getIssue(siblingId)!.status, "reviewing");
});

test("NOT-356: a hand push after the ownership check is never synced or pushed over", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-race", conflict: true }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-race", heads["sib-race"]!, 52);
  const g = (...args: string[]) => execFileSync("git", args, { cwd: local, encoding: "utf8" }).trim();
  let handTip = "";
  // The human push lands between the validated fetch and the sync's own fetch.
  setBaseAdvancedProbeForTests(async (opts) => {
    const result = await probeBaseConflict(opts);
    g("checkout", "-q", "-B", "hand", heads["sib-race"]!);
    fs.writeFileSync(path.join(local, "hand.txt"), "by hand\n");
    g("add", ".");
    g("commit", "-q", "-m", "hand edit");
    g("push", "-q", "origin", "HEAD:refs/heads/sib-race");
    handTip = g("rev-parse", "HEAD");
    g("checkout", "-q", "main");
    return result;
  });
  const calls = await mergeAndScan(mergedId, landMergedPr);

  const events = baseAdvancedEvents(siblingId);
  assert.deepEqual(events.map((e) => e.action), ["hand_edited"]);
  assert.deepEqual(
    syncEvents(siblingId).map((e) => [e.outcome, e.code]),
    [["skipped", "tip_moved"]]
  );
  assert.equal(syncMerges(calls).length, 0, "the moved tip is never merged");
  assert.equal(calls.filter((a) => a[0] === "push").length, 0);
  assert.equal(originTip(origin, "sib-race"), handTip);
  assert.equal(getIssue(siblingId)!.status, "reviewing");
});

test("NOT-356: a hand push during a conflicted sync merge never queues the repair round", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-textual", conflict: true }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-textual", heads["sib-textual"]!, 59);
  const reviewerItem = listWorkItemsForIssue(siblingId).find((i) => i.status === "pending")!;
  const g = (...args: string[]) => execFileSync("git", args, { cwd: local, encoding: "utf8" }).trim();
  let handTip = "";
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const calls: string[][] = [];
  // The human push lands while the sync's merge reports the textual conflict.
  setConflictSyncGitExecForTests(async (args, opts) => {
    calls.push(args);
    try {
      return await defaultSyncGitExec(args, opts);
    } finally {
      if (args.includes("merge") && args.includes("--no-edit")) {
        g("checkout", "-q", "-B", "hand", heads["sib-textual"]!);
        fs.writeFileSync(path.join(local, "hand.txt"), "by hand\n");
        g("add", ".");
        g("commit", "-q", "-m", "hand edit");
        g("push", "-q", "origin", "HEAD:refs/heads/sib-textual");
        handTip = g("rev-parse", "HEAD");
        g("checkout", "-q", "main");
      }
    }
  });
  const { finalizeAutoMerge } = await import("./auto-merge.js");
  assert.equal((await finalizeAutoMerge(mergedId)).issueStatus, "done");
  await settleBaseAdvancedScansForTests();

  assert.deepEqual(
    syncEvents(siblingId).map((e) => [e.entry, e.outcome]),
    [["base_advanced", "repair_needed"]]
  );
  const events = baseAdvancedEvents(siblingId);
  assert.deepEqual(events.map((e) => e.action), ["hand_edited"]);
  assert.equal(events[0]!.remoteSha, handTip);
  assert.equal(calls.filter((a) => a[0] === "push").length, 0);
  assert.equal(originTip(origin, "sib-textual"), handTip);
  assert.equal(
    listWorkflowEventsForIssue(siblingId).filter((e) => e.type === "auto_merge.conflict_repair_queued").length,
    0,
    "no repair round was queued"
  );
  assert.equal(listWorkItemsForIssue(siblingId).find((i) => i.id === reviewerItem.id)!.status, "pending");
  assert.equal(getIssue(siblingId)!.status, "reviewing");
});

test("NOT-356: a hand reset to an older tip after the sync fetch is never fast-forwarded over", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-reset", conflict: false }]);
  const g = (...args: string[]) => execFileSync("git", args, { cwd: local, encoding: "utf8" }).trim();
  // A second Dealer commit, so the human has an ancestor to reset back to.
  g("checkout", "-q", "sib-reset");
  fs.writeFileSync(path.join(local, "second.txt"), "second\n");
  g("add", ".");
  g("commit", "-q", "-m", "second commit");
  g("push", "-q", "origin", "sib-reset");
  const dealerTip = g("rev-parse", "HEAD");
  g("checkout", "-q", "main");
  const olderTip = heads["sib-reset"]!;
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-reset", dealerTip, 55);
  setBaseAdvancedProbeForTests(async () => ({ state: "conflict", files: ["shared.txt"] }) as never);
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const calls: string[][] = [];
  // The human resets origin back to the ancestor after the sync fetched and
  // merged: Dealer's merge commit would now be a valid fast-forward.
  setConflictSyncGitExecForTests(async (args, opts) => {
    calls.push(args);
    const out = await defaultSyncGitExec(args, opts);
    if (args.includes("merge") && args.includes("--no-edit")) {
      execFileSync("git", ["update-ref", "refs/heads/sib-reset", olderTip], { cwd: origin });
    }
    return out;
  });
  const stop = observeGitCommands((args) => {
    calls.push([...args]);
  });
  try {
    const { finalizeAutoMerge } = await import("./auto-merge.js");
    assert.equal((await finalizeAutoMerge(mergedId)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }

  assert.equal(syncMerges(calls).length, 1, "the sync merged onto the validated tip");
  assert.equal(calls.filter((a) => a[0] === "push").length, 0, "no branch-changing push");
  assert.equal(originTip(origin, "sib-reset"), olderTip, "the hand reset stands");
  assert.deepEqual(baseAdvancedEvents(siblingId).map((e) => e.action), ["hand_edited"]);
  assert.deepEqual(
    syncEvents(siblingId).map((e) => [e.outcome, e.code]),
    [["skipped", "tip_moved"]]
  );
  assertNoForceNoRebase(calls);
  assert.equal(getIssue(siblingId)!.status, "reviewing");
});

/** Installs `body` as the repository's pre-push hook, via `core.hooksPath`
 * when given. */
function installRepoPrePushHook(local: string, body: string, hooksPath?: string): void {
  let dir: string;
  if (hooksPath) {
    execFileSync("git", ["config", "core.hooksPath", hooksPath], { cwd: local });
    dir = hooksPath;
  } else {
    dir = path.resolve(
      local,
      execFileSync("git", ["rev-parse", "--git-path", "hooks"], { cwd: local, encoding: "utf8" }).trim()
    );
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "pre-push"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

test("NOT-356: the sync push still runs the repository's pre-push hook", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-hook", conflict: false }]);
  const hookLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-hook-log-")), "log");
  installRepoPrePushHook(
    local,
    `echo "args $1" >> "${hookLog}"\ncat >> "${hookLog}"\nexit 0`,
    fs.mkdtempSync(path.join(os.tmpdir(), "dealer-repo-hooks-"))
  );
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-hook", heads["sib-hook"]!, 57);
  setBaseAdvancedProbeForTests(async () => ({ state: "conflict", files: ["shared.txt"] }) as never);
  const calls = await mergeAndScan(mergedId, landMergedPr);

  assert.deepEqual(baseAdvancedEvents(siblingId).map((e) => e.action), ["synced"]);
  const synced = originTip(origin, "sib-hook");
  assert.notEqual(synced, heads["sib-hook"]);
  const log = fs.readFileSync(hookLog, "utf8");
  assert.match(log, /^args origin$/m, "the repository hook got git's arguments");
  assert.match(
    log,
    new RegExp(`^HEAD ${synced} refs/heads/sib-hook ${heads["sib-hook"]}$`, "m"),
    "the repository hook got git's ref lines on stdin"
  );
  assertNoForceNoRebase(calls);
});

test("NOT-356: a repository pre-push hook that rejects still stops the sync push", async () => {
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-veto", conflict: false }]);
  installRepoPrePushHook(local, `echo "repo policy: no pushes" >&2\nexit 1`);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-veto", heads["sib-veto"]!, 58);
  setBaseAdvancedProbeForTests(async () => ({ state: "conflict", files: ["shared.txt"] }) as never);
  const calls = await mergeAndScan(mergedId, landMergedPr);

  assert.equal(syncMerges(calls).length, 1);
  assert.deepEqual(
    calls.filter((a) => a[0] === "push"),
    [["push", "-u", "origin", "HEAD:refs/heads/sib-veto"]],
    "one plain push attempt, vetoed by the repository hook"
  );
  assert.equal(originTip(origin, "sib-veto"), heads["sib-veto"], "nothing was published");
  const events = baseAdvancedEvents(siblingId);
  assert.deepEqual(events.map((e) => e.action), ["failed"]);
  assert.match(String(events[0]!.reason), /repo policy: no pushes/);
  assertNoForceNoRebase(calls);
});

test("NOT-356: a worker that starts during the sync blocks the push and leaves the branch as it was", async () => {
  const { createWorkerSession, startSession } = await import("../repository/worker-sessions.js");
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-late", conflict: false }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-late", heads["sib-late"]!, 53);
  setBaseAdvancedProbeForTests(async () => {
    const session = createWorkerSession({ issueId: siblingId, role: "reviewer", round: 1, agentId: null, runtime: null });
    assert.ok(startSession(session.id));
    return { state: "conflict", files: ["shared.txt"] } as never;
  });
  const calls = await mergeAndScan(mergedId, landMergedPr);

  const events = baseAdvancedEvents(siblingId);
  assert.deepEqual(events.map((e) => e.action), ["active_worker"]);
  assert.deepEqual(
    syncEvents(siblingId).map((e) => [e.outcome, e.code]),
    [["skipped", "refused"]]
  );
  assert.equal(calls.filter((a) => a[0] === "push").length, 0, "nothing pushed under a live worker");
  assert.equal(originTip(origin, "sib-late"), heads["sib-late"]);
  assert.equal(
    execFileSync("git", ["rev-parse", "refs/heads/sib-late"], { cwd: local, encoding: "utf8" }).trim(),
    heads["sib-late"],
    "the unpushed base merge is dropped from the local branch"
  );
  assert.equal(getIssue(siblingId)!.status, "reviewing");
  assert.equal(listWorkItemsForIssue(siblingId).filter((i) => i.status === "pending").length, 1);
});

test("NOT-356: a sibling aborted after the sync merge but before the push is never pushed", async () => {
  const { abortIssue } = await import("./commands.js");
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-abort", conflict: false }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-abort", heads["sib-abort"]!, 56);
  setBaseAdvancedProbeForTests(async () => ({ state: "conflict", files: ["shared.txt"] }) as never);
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const calls: string[][] = [];
  // The operator aborts the sibling while the sync's base merge runs: work and
  // sessions are cancelled and the workflow completes, so no worker is active.
  setConflictSyncGitExecForTests(async (args, opts) => {
    calls.push(args);
    const out = await defaultSyncGitExec(args, opts);
    if (args.includes("merge") && args.includes("--no-edit")) {
      const aborted = abortIssue(siblingId, "operator", { killProcess: () => true });
      assert.ok(aborted.ok);
    }
    return out;
  });
  const stop = observeGitCommands((args) => {
    calls.push([...args]);
  });
  try {
    const { finalizeAutoMerge } = await import("./auto-merge.js");
    assert.equal((await finalizeAutoMerge(mergedId)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }

  assert.equal(syncMerges(calls).length, 1, "the abort landed after the sync merge");
  assert.equal(calls.filter((a) => a[0] === "push").length, 0, "nothing pushed to the closed issue");
  assert.equal(originTip(origin, "sib-abort"), heads["sib-abort"]);
  assert.equal(getIssue(siblingId)!.status, "closed");
  const events = baseAdvancedEvents(siblingId);
  assert.deepEqual(events.map((e) => e.action), ["skipped"]);
  assert.match(String(events[0]!.reason), /left its open stage|workflow instance/);
  assert.deepEqual(
    syncEvents(siblingId).map((e) => [e.outcome, e.code]),
    [["skipped", "refused"]]
  );
  assertNoForceNoRebase(calls);
});

test("NOT-356: a sibling aborted while the pre-push tip re-read runs is never pushed", async () => {
  const { abortIssue } = await import("./commands.js");
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-late-abort", conflict: false }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-late-abort", heads["sib-late-abort"]!, 57);
  setBaseAdvancedProbeForTests(async () => ({ state: "conflict", files: ["shared.txt"] }) as never);
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const calls: string[][] = [];
  // The abort lands during the last await before the push: the ls-remote that
  // re-pins origin's tip after the base merge, which itself still succeeds.
  let merged = false;
  setConflictSyncGitExecForTests(async (args, opts) => {
    calls.push(args);
    const out = await defaultSyncGitExec(args, opts);
    if (args.includes("merge") && args.includes("--no-edit")) merged = true;
    if (merged && args[0] === "ls-remote") {
      const aborted = abortIssue(siblingId, "operator", { killProcess: () => true });
      assert.ok(aborted.ok);
    }
    return out;
  });
  const stop = observeGitCommands((args) => {
    calls.push([...args]);
  });
  try {
    const { finalizeAutoMerge } = await import("./auto-merge.js");
    assert.equal((await finalizeAutoMerge(mergedId)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }

  assert.equal(syncMerges(calls).length, 1);
  assert.ok(calls.some((a) => a[0] === "ls-remote"), "the abort landed in the pre-push tip re-read");
  assert.equal(calls.filter((a) => a[0] === "push").length, 0, "nothing pushed to the closed issue");
  assert.equal(originTip(origin, "sib-late-abort"), heads["sib-late-abort"]);
  assert.equal(getIssue(siblingId)!.status, "closed");
  assert.deepEqual(
    syncEvents(siblingId).map((e) => [e.outcome, e.code]),
    [["skipped", "refused"]]
  );
  assertNoForceNoRebase(calls);
});

test("NOT-356: a worker that starts during the pre-push tip re-read blocks the push", async () => {
  const { createWorkerSession, startSession } = await import("../repository/worker-sessions.js");
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-late-worker", conflict: false }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-late-worker", heads["sib-late-worker"]!, 58);
  setBaseAdvancedProbeForTests(async () => ({ state: "conflict", files: ["shared.txt"] }) as never);
  setMergePrForTests(async () => {
    landMergedPr();
    return { ok: true };
  });
  const calls: string[][] = [];
  let merged = false;
  setConflictSyncGitExecForTests(async (args, opts) => {
    calls.push(args);
    const out = await defaultSyncGitExec(args, opts);
    if (args.includes("merge") && args.includes("--no-edit")) merged = true;
    if (merged && args[0] === "ls-remote") {
      const session = createWorkerSession({ issueId: siblingId, role: "reviewer", round: 1, agentId: null, runtime: null });
      assert.ok(startSession(session.id));
    }
    return out;
  });
  const stop = observeGitCommands((args) => {
    calls.push([...args]);
  });
  try {
    const { finalizeAutoMerge } = await import("./auto-merge.js");
    assert.equal((await finalizeAutoMerge(mergedId)).issueStatus, "done");
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }

  assert.equal(syncMerges(calls).length, 1);
  assert.equal(calls.filter((a) => a[0] === "push").length, 0, "nothing pushed under a live worker");
  assert.equal(originTip(origin, "sib-late-worker"), heads["sib-late-worker"]);
  assert.deepEqual(
    syncEvents(siblingId).map((e) => [e.outcome, e.code]),
    [["skipped", "refused"]]
  );
  assertNoForceNoRebase(calls);
});

test("NOT-356: a PR GitHub already reports merged (a hand merge found by recovery) starts no sibling scan", async () => {
  const { local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-ext", conflict: true }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-ext", heads["sib-ext"]!, 61);
  const before = listWorkflowEventsForIssue(siblingId).length;
  // A human merged the parked PR by hand; the recovery finalize finds it merged.
  landMergedPr();
  setMergePrForTests(async () => ({ ok: true, alreadyMerged: true }));
  const { calls, stop } = recordAllGit();
  try {
    const { recoverStrandedAutoMerges } = await import("./auto-merge.js");
    await recoverStrandedAutoMerges();
    await settleBaseAdvancedScansForTests();
  } finally {
    stop();
  }

  assert.equal(getIssue(mergedId)!.status, "done", "recovery still completes the issue");
  assert.deepEqual(listWorkflowEventsForIssue(siblingId).slice(before), [], "the sibling is untouched");
  assert.deepEqual(calls, [], "no probe, sync or push");
  assert.equal(getIssue(siblingId)!.status, "reviewing");
});

test("NOT-356: idle siblings parked on a needs_human gate or a stranded auto-merge are probed and repaired", async () => {
  const { transitionIssue } = await import("../repository/issues.js");
  const { createHumanAction } = await import("../repository/human-actions.js");
  const { cancelWorkItem } = await import("../repository/work-items.js");
  const { AUTO_MERGE_INTENT } = await import("./auto-merge.js");
  const { local, heads, landMergedPr } = initSiblingRepos([
    { branch: "sib-human", conflict: true },
    { branch: "sib-park", conflict: true },
  ]);
  const mergedId = await parkedMergeIn(local);
  const humanId = await idleSiblingIn(local, "sib-human", heads["sib-human"]!, 54);
  const parkId = await idleSiblingIn(local, "sib-park", heads["sib-park"]!, 55);
  for (const id of [humanId, parkId]) {
    for (const w of listWorkItemsForIssue(id)) if (w.status === "pending") cancelWorkItem(w.id);
  }
  transitionIssue(humanId, "needs_human", { currentOwner: "human", currentIntent: "waiting on a human" });
  createHumanAction({
    issueId: humanId,
    workflowInstanceId: getActiveWorkflowInstance(humanId)!.id,
    actionType: "policy_escalation",
    reason: "waiting on a human",
    question: "?",
  });
  transitionIssue(parkId, "final_review", { currentOwner: "system", currentIntent: AUTO_MERGE_INTENT });

  await mergeAndScan(mergedId, landMergedPr);

  for (const id of [humanId, parkId]) {
    assert.deepEqual(baseAdvancedEvents(id).map((e) => e.action), ["repair_queued"]);
    assert.equal(getIssue(id)!.status, "repairing");
    assert.equal(listHumanActionsForIssue(id).filter((a) => a.status === "open").length, 0);
    const pending = listWorkItemsForIssue(id).filter((i) => i.status === "pending");
    assert.equal(pending.length, 1);
    assert.ok(JSON.parse(pending[0]!.payloadJson!).conflictRepair);
  }
});

// ---------------------------------------------------------------------------
// NOT-747: the production merge adapter (realMergePr) against a stub `gh` that
// models GitHub's `--match-head-commit` guard. The stub keeps the PR's head and
// state in files; `pr merge` refuses when the supplied expected head is not the
// current head, exactly like the remote's atomic precondition. Finalize runs the
// real ready-CI gate first (NOT-1050: injected over a file-backed fake — the
// stub PR is not a draft, its required CI run reads green, and its base tip
// reads contained). `move-after-view` / `move-on-merge` simulate a push landing
// between the gate's head read and the merge (the original race: approved A,
// moved to B before `gh pr merge`). No network: everything runs against
// PATH-shimmed `gh`.
// ---------------------------------------------------------------------------

type StubGh = {
  dir: string;
  /** Every `gh` argv, one joined line per call. */
  calls: () => string[];
  mergeCalls: () => string[];
  setHead: (sha: string) => void;
  /** Move the PR head to `sha` right after the next `gh pr view` answers. */
  moveAfterView: (sha: string) => void;
  /** Move the PR head to `sha` the instant `gh pr merge` is invoked. */
  moveOnMerge: (sha: string) => void;
  /** Mark the PR merged (by someone else) right after the next `gh pr view` answers. */
  mergeAfterView: () => void;
  setState: (state: "OPEN" | "MERGED") => void;
  state: () => string;
  restore: () => void;
};

function installStubGh(headSha: string): StubGh {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not747-gh-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(dir, "head"), headSha);
  fs.writeFileSync(path.join(dir, "state"), "OPEN");
  fs.writeFileSync(path.join(dir, "log"), "");
  const d = JSON.stringify(dir);
  fs.writeFileSync(
    path.join(bin, "gh"),
    [
      "#!/bin/sh",
      `D=${d}`,
      'echo "$*" >> "$D/log"',
      'if [ "$1" != "pr" ]; then exit 0; fi',
      'case "$2" in',
      "  view)",
      '    printf \'{"headRefOid":"%s","state":"%s","baseRefName":"main"}\' "$(cat "$D/head")" "$(cat "$D/state")"',
      '    if [ -f "$D/move-after-view" ]; then mv "$D/move-after-view" "$D/head"; fi',
      '    if [ -f "$D/merge-after-view" ]; then rm "$D/merge-after-view"; printf MERGED > "$D/state"; fi',
      "    exit 0 ;;",
      "  merge)",
      '    if [ -f "$D/move-on-merge" ]; then mv "$D/move-on-merge" "$D/head"; fi',
      '    if [ "$(cat "$D/state")" = "MERGED" ]; then',
      '      echo "GraphQL: Pull request #$3 was already merged (mergePullRequest)" >&2; exit 1',
      "    fi",
      '    expected=""',
      '    prev=""',
      '    for a in "$@"; do',
      '      if [ "$prev" = "--match-head-commit" ]; then expected="$a"; fi',
      '      prev="$a"',
      "    done",
      '    if [ -n "$expected" ] && [ "$expected" != "$(cat "$D/head")" ]; then',
      '      echo "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)" >&2; exit 1',
      "    fi",
      '    printf MERGED > "$D/state"',
      "    exit 0 ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 }
  );
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;
  // Route finalize through the production adapter, not a test fake.
  setMergePrForTests(null);
  // NOT-1050: the production ready gate now waits for exact-head green CI and
  // latest-base ancestry even on this already-ready stub PR (the gate stub
  // controls head movements and CI timing). Inject the
  // production gate with a fake whose viewPr mirrors the stub files above
  // (including move/merge-after-view landing right after the read answers),
  // whose required CI run is already green, and whose base tip is contained.
  // The merge itself still goes through realMergePr against the PATH stub.
  const stubGateGh = {
    async viewPr() {
      const headSha = fs.readFileSync(path.join(dir, "head"), "utf8");
      if (!headSha) throw new Error("gh pr view returned no headRefOid");
      const state = fs.readFileSync(path.join(dir, "state"), "utf8");
      const result = { isDraft: false, headSha, state };
      if (fs.existsSync(path.join(dir, "move-after-view"))) {
        fs.renameSync(path.join(dir, "move-after-view"), path.join(dir, "head"));
      }
      if (fs.existsSync(path.join(dir, "merge-after-view"))) {
        fs.rmSync(path.join(dir, "merge-after-view"));
        fs.writeFileSync(path.join(dir, "state"), "MERGED");
      }
      return result;
    },
    async markReady() {},
    async listRunsForHead() {
      return [{ id: 99, status: "completed", conclusion: "success", event: "pull_request", name: "CI" }];
    },
    async listJobsForRun() {
      return [];
    },
    async readyWorkflows() {
      return [{ name: "CI", pathFiltered: false }];
    },
    async latestBaseTip() {
      return "base-tip";
    },
    async isAncestor() {
      return true;
    },
  };
  setReadyCiGateForTests((o) =>
    promoteAndAwaitReadyCi967({
      ...o,
      timeoutMs: 60_000,
      intervalMs: 1_000,
      gh: stubGateGh,
      sleep: async () => {},
      now: () => Date.now(),
    })
  );
  const calls = () =>
    fs
      .readFileSync(path.join(dir, "log"), "utf8")
      .split("\n")
      .filter(Boolean);
  return {
    dir,
    calls,
    mergeCalls: () => calls().filter((c) => c.startsWith("pr merge")),
    setHead: (sha) => fs.writeFileSync(path.join(dir, "head"), sha),
    moveAfterView: (sha) => fs.writeFileSync(path.join(dir, "move-after-view"), sha),
    moveOnMerge: (sha) => fs.writeFileSync(path.join(dir, "move-on-merge"), sha),
    mergeAfterView: () => fs.writeFileSync(path.join(dir, "merge-after-view"), ""),
    setState: (state) => fs.writeFileSync(path.join(dir, "state"), state),
    state: () => fs.readFileSync(path.join(dir, "state"), "utf8"),
    restore: () => {
      process.env.PATH = savedPath;
      setReadyCiGateForTests(null);
    },
  };
}

// SHA_A / SHA_B are real fixtureRepo commits assigned in before() — the head
// the reviewer approves and a later push on top of it. Stub tests hand off
// { ...cleanHandoff, headSha: SHA_A } so the production merge-site ancestry
// re-check can resolve the approved head with real git.

function eventsOfType(issueId: string, type: string) {
  return listWorkflowEventsForIssue(issueId).filter((e) => e.type === type);
}

/** Exactly one pending reviewer, pinned to `sha`, and nothing else pending. */
function assertOneReviewerPinnedTo(issueId: string, sha: string): void {
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending" || i.status === "leased");
  assert.equal(pending.length, 1, "exactly one re-review queued");
  assert.equal(pending[0]!.kind, "reviewer");
  assert.equal((JSON.parse(pending[0]!.payloadJson!) as { inputSha: string }).inputSha, sha);
  assert.equal(getIssue(issueId)!.headSha, sha, "issue re-pinned to the new head");
}

test("NOT-747: approved unchanged head merges through the production adapter with --match-head-commit", async () => {
  const gh = installStubGh(SHA_A);
  try {
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha: SHA_A });
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    assert.deepEqual(gh.mergeCalls(), [`pr merge 42 --squash --match-head-commit ${SHA_A}`]);
    assert.equal(gh.state(), "MERGED");
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(getActiveWorkflowInstance(issueId), null);
    assert.equal(eventsOfType(issueId, "issue.completed").length, 1);
    const approvals = eventsOfType(issueId, "auto_merge.approved");
    assert.equal(approvals.length, 1);
    assert.equal(JSON.parse(approvals[0]!.payloadJson!).headSha, SHA_A);
    assert.equal(eventsOfType(issueId, "auto_merge.head_moved").length, 0);
  } finally {
    gh.restore();
  }
});

test("NOT-747: head moved before finalization — no merge, no success, one re-review pinned to B; replay/recovery adds none", async () => {
  const { finalizeAutoMerge, recoverStrandedAutoMerges } = await import("./auto-merge.js");
  const gh = installStubGh(SHA_A);
  try {
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha: SHA_A });
    // A push lands after the review approved A but before finalize runs.
    gh.setHead(SHA_B);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    assert.deepEqual(gh.mergeCalls(), [], "the gate's head read sees B and never calls merge");
    assert.equal(gh.state(), "OPEN");
    assert.equal(getIssue(issueId)!.status, "reviewing");
    assert.equal(eventsOfType(issueId, "issue.completed").length, 0);
    assertOneReviewerPinnedTo(issueId, SHA_B);
    assert.equal(eventsOfType(issueId, "auto_merge.head_moved").length, 1);

    // Replay / crash recovery: a second finalize and the recovery sweep are no-ops.
    await finalizeAutoMerge(issueId).catch(() => undefined);
    const recovered = await recoverStrandedAutoMerges();
    assert.equal(recovered.finalized.includes(issueId), false);
    assert.deepEqual(gh.mergeCalls(), []);
    assertOneReviewerPinnedTo(issueId, SHA_B);
    assert.equal(eventsOfType(issueId, "auto_merge.head_moved").length, 1);

    // The re-review of B approves B; only now does B merge, pinned to B.
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.deepEqual(gh.mergeCalls(), [`pr merge 42 --squash --match-head-commit ${SHA_B}`]);
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(eventsOfType(issueId, "issue.completed").length, 1);
  } finally {
    gh.restore();
  }
});

test("NOT-747: head moved during the merge call — the atomic guard refuses B and routes one re-review", async () => {
  const gh = installStubGh(SHA_A);
  try {
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha: SHA_A });
    // The original reproduction: the gate's head read sees A, B lands before `gh pr merge`.
    // NOT-1050: the gate's post-wait head re-read now catches B before the merge
    // call is ever made (zero merges); the atomic guard itself is covered by the
    // move-on-merge test below.
    gh.moveAfterView(SHA_B);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    assert.deepEqual(gh.mergeCalls(), []);
    assert.equal(gh.state(), "OPEN", "B must not merge on A's approval");
    assert.equal(getIssue(issueId)!.status, "reviewing");
    assert.equal(eventsOfType(issueId, "issue.completed").length, 0);
    assert.equal(listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length, 0);
    assertOneReviewerPinnedTo(issueId, SHA_B);
  } finally {
    gh.restore();
  }
});

test("NOT-747: head moved at the instant of the merge call — guard refuses, one re-review pinned to B", async () => {
  const gh = installStubGh(SHA_A);
  try {
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha: SHA_A });
    gh.moveOnMerge(SHA_B);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.equal(gh.state(), "OPEN");
    assert.equal(getIssue(issueId)!.status, "reviewing");
    assertOneReviewerPinnedTo(issueId, SHA_B);
  } finally {
    gh.restore();
  }
});

test("NOT-747: crash-recovered park whose PR moved re-reviews once, even across repeated recovery sweeps", async () => {
  const { recoverStrandedAutoMerges } = await import("./auto-merge.js");
  const gh = installStubGh(SHA_A);
  try {
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha: SHA_A });
    await parkForAutoMerge(issueId); // approval for A recorded with the park
    gh.setHead(SHA_B); // moved while Dealer was down

    await recoverStrandedAutoMerges();
    await recoverStrandedAutoMerges();

    assert.deepEqual(gh.mergeCalls(), []);
    assert.equal(gh.state(), "OPEN");
    assert.equal(getIssue(issueId)!.status, "reviewing");
    assert.equal(eventsOfType(issueId, "issue.completed").length, 0);
    assert.equal(eventsOfType(issueId, "auto_merge.head_moved").length, 1);
    assertOneReviewerPinnedTo(issueId, SHA_B);
  } finally {
    gh.restore();
  }
});

test("NOT-747: a park with no recorded approval fails closed — gh is never asked to merge", async () => {
  const { finalizeAutoMerge } = await import("./auto-merge.js");
  const gh = installStubGh(SHA_A);
  try {
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha: SHA_A });
    await parkForAutoMerge(issueId, { approve: false });

    const result = await finalizeAutoMerge(issueId);
    assert.equal(result.issueStatus, "needs_human");
    assert.deepEqual(gh.calls(), [], "no gh call at all without approval proof");
    assert.equal(gh.state(), "OPEN");
    assert.match(getIssue(issueId)!.currentIntent ?? "", /no approved head SHA/);
    assert.equal(eventsOfType(issueId, "issue.completed").length, 0);
  } finally {
    gh.restore();
  }
});

test("NOT-747: realMergePr fails closed on a missing expected head or an unreadable PR head", async () => {
  const { realMergePr } = await import("./auto-merge.js");
  const gh = installStubGh(SHA_A);
  try {
    const missing = await realMergePr({ cwd: fixtureRepo, number: 42, expectedHeadSha: "" });
    assert.equal(missing.ok, false);
    assert.deepEqual(gh.calls(), [], "no gh call at all without an expected head");
    // The guard refuses and the re-read cannot verify the head (`gh pr view`
    // returns no head SHA): a plain failure, not a confirmed move.
    gh.moveOnMerge("");
    const unreadable = await realMergePr({ cwd: fixtureRepo, number: 42, expectedHeadSha: SHA_A });
    assert.equal(unreadable.ok, false);
    assert.equal(unreadable.ok === false && unreadable.headMoved, undefined, "unverified is not a confirmed move");
    assert.equal(gh.state(), "OPEN");
  } finally {
    gh.restore();
  }
});

test("NOT-747: finalize with an unreadable PR head fails closed — no merge, no re-review", async () => {
  const gh = installStubGh(SHA_A);
  try {
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha: SHA_A });
    fs.writeFileSync(path.join(gh.dir, "head"), ""); // `gh pr view` returns no head SHA
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    assert.deepEqual(gh.mergeCalls(), []);
    assert.equal(gh.state(), "OPEN");
    assert.equal(getIssue(issueId)!.status, "needs_human");
    assert.equal(eventsOfType(issueId, "issue.completed").length, 0);
    assert.equal(eventsOfType(issueId, "auto_merge.head_moved").length, 0);
  } finally {
    gh.restore();
  }
});

test("NOT-747: retry_merge after a moved head re-uses only the recorded approval — B never merges on A", async () => {
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  const { createHumanAction } = await import("../repository/human-actions.js");
  const { transitionIssue } = await import("../repository/issues.js");
  const { recordMergeApproval, readMergeApproval } = await import("./auto-merge.js");
  const gh = installStubGh(SHA_A);
  try {
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha: SHA_A });
    for (const item of listWorkItemsForIssue(issueId)) {
      if (item.status === "pending") getDb().prepare("DELETE FROM work_items WHERE id = ?").run(item.id);
    }
    const instanceId = getActiveWorkflowInstance(issueId)!.id;
    recordMergeApproval({
      issueId,
      workflowInstanceId: instanceId,
      headSha: SHA_A,
      source: "reviewer",
      stage: "final_review",
      round: 1,
    });
    // An earlier merge failed transiently and escalated; B was pushed meanwhile.
    transitionIssue(issueId, "needs_human", {
      currentOwner: "human",
      currentIntent: "Auto-merge failed: transient",
    });
    const action = createHumanAction({
      issueId,
      workflowInstanceId: instanceId,
      actionType: "policy_escalation",
      reason: "Auto-merge failed: transient",
      question: "Retry?",
      evidence: { mergeFailure: true },
      responseOptions: [
        { choice: "retry_merge", label: "Retry merge" },
        { choice: "close", label: "Close" },
      ],
    });
    gh.setHead(SHA_B);

    const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "retry_merge");
    assert.equal(resolved.ok, true);
    assert.deepEqual(gh.mergeCalls(), [], "retry never merges the moved head");
    assert.equal(gh.state(), "OPEN");
    assert.deepEqual(readMergeApproval(issueId, instanceId), { headSha: SHA_A }, "retry approved nothing new");
    assert.equal(getIssue(issueId)!.status, "reviewing");
    assertOneReviewerPinnedTo(issueId, SHA_B);
  } finally {
    gh.restore();
  }
});

test("NOT-747: already-merged reconciliation stays idempotent through the production adapter", async () => {
  const { finalizeAutoMerge, recoverStrandedAutoMerges } = await import("./auto-merge.js");
  const gh = installStubGh(SHA_A);
  try {
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha: SHA_A });
    await parkForAutoMerge(issueId);
    // Crash after GitHub merged A but before the done-transition.
    gh.setState("MERGED");

    const recovered = await recoverStrandedAutoMerges();
    assert.ok(recovered.finalized.includes(issueId));
    // The pinned merge call reports "already merged" and reconciles — nothing new merges.
    assert.deepEqual(gh.mergeCalls(), [`pr merge 42 --squash --match-head-commit ${SHA_A}`]);
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(eventsOfType(issueId, "issue.completed").length, 1);

    // Replays after done change nothing.
    await recoverStrandedAutoMerges();
    await finalizeAutoMerge(issueId).catch(() => undefined);
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(eventsOfType(issueId, "issue.completed").length, 1);
    assert.equal(eventsOfType(issueId, "auto_merge.head_moved").length, 0);
  } finally {
    gh.restore();
  }
});

test("NOT-747: a PR merged between the gate's head read and the merge call reconciles as already merged, idempotently", async () => {
  const { finalizeAutoMerge, recoverStrandedAutoMerges } = await import("./auto-merge.js");
  const gh = installStubGh(SHA_A);
  try {
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha: SHA_A });
    gh.mergeAfterView(); // someone merges A right after the gate reads the head
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(eventsOfType(issueId, "issue.completed").length, 1);

    await recoverStrandedAutoMerges();
    await finalizeAutoMerge(issueId).catch(() => undefined);
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(eventsOfType(issueId, "issue.completed").length, 1);
    assert.equal(gh.mergeCalls().length, 1, "replays after done never call merge again");
  } finally {
    gh.restore();
  }
});

// NOT-967: an approved UI draft with missing visual evidence promotes first
// through the normal ready gate, refreshes its evidence, and sends the
// refreshed screenshots for one same-head review — instead of asking the
// operator to replace screenshots CI has yet to capture (#286).
const { finalizeAutoMerge: finalizeAutoMerge967, VISUAL_REFRESH_REVIEW_EVENT: VISUAL_REFRESH_REVIEW_EVENT967 } =
  await import("./auto-merge.js");
const { createIssueArtifact: createIssueArtifact967 } = await import("../repository/artifacts.js");
const { createWorkerSession: createWorkerSession967 } = await import("../repository/worker-sessions.js");
const { listArtifactsForIssueByKind: listArtifactsForIssueByKind967 } = await import(
  "../repository/artifacts-for-issue.js"
);
const {
  VISUAL_EVIDENCE_ARTIFACT_KIND: VISUAL_EVIDENCE_ARTIFACT_KIND967,
  reviewerVisualStagingDir: reviewerVisualStagingDir967,
} = await import("./reviewer-visual-evidence.js");

type ReadyCiGh967 = import("./ready-ci-gate.js").ReadyCiGh;
type ReadyCiRun967 = import("./ready-ci-gate.js").ReadyCiRun;
type VisualFetcher967 = import("./reviewer-visual-evidence.js").VisualEvidenceFetcher;

const HEAD967 = "abc123";
const STALE967 = "f".repeat(40);
const skippedDraft967: ReadyCiRun967 = {
  id: 1,
  status: "completed",
  conclusion: "skipped",
  event: "pull_request",
  name: "CI",
};
const freshRunning967: ReadyCiRun967 = {
  id: 2,
  status: "in_progress",
  conclusion: null,
  event: "pull_request",
  name: "CI",
};
const freshGreen967: ReadyCiRun967 = {
  id: 2,
  status: "completed",
  conclusion: "success",
  event: "pull_request",
  name: "CI",
};
const freshRed967: ReadyCiRun967 = {
  id: 2,
  status: "completed",
  conclusion: "failure",
  event: "pull_request",
  name: "CI",
};

/** Scripted GitHub for the ready gate: the pre-promotion draft runs plus the per-listing ready sequence. */
function fakeGateGh967(opts: {
  log: string[];
  head?: string | string[];
  preRuns?: ReadyCiRun967[];
  runsAfterReady?: ReadyCiRun967[][];
}): ReadyCiGh967 & { state: { draft: boolean } } {
  const state = { draft: true };
  const heads = Array.isArray(opts.head) ? [...opts.head] : [opts.head ?? HEAD967];
  let afterIdx = 0;
  return {
    state,
    async viewPr() {
      opts.log.push("viewPr");
      const head = heads.length > 1 ? heads.shift()! : heads[0]!;
      return { isDraft: state.draft, headSha: head, state: "OPEN" };
    },
    async markReady() {
      opts.log.push("markReady");
      state.draft = false;
    },
    async listRunsForHead({ headSha }) {
      opts.log.push(`listRuns ${headSha}`);
      if (state.draft) return opts.preRuns ?? [];
      const seq = opts.runsAfterReady ?? [opts.preRuns ?? []];
      const runs = seq[Math.min(afterIdx, seq.length - 1)]!;
      afterIdx++;
      return runs;
    },
    async readyWorkflows() {
      return [
        { name: "CI", pathFiltered: false },
        { name: "Visual", pathFiltered: true },
      ];
    },
  };
}

/** Injects the real gate with a fake GitHub and a virtual clock (no real sleeping). */
function useGate967(gh: ReadyCiGh967, log: string[], timeoutMs = 60_000): void {
  let clock = 0;
  setReadyCiGateForTests((o) =>
    promoteAndAwaitReadyCi967({
      ...o,
      timeoutMs,
      intervalMs: 15_000,
      gh,
      now: () => clock,
      sleep: async (ms) => {
        log.push(`sleep ${ms}`);
        clock += ms;
      },
    })
  );
}

const SUMMARY967 = "## UI diff (base vs head, report-only)\n\nhead: `abc123`\n\nbase: `base1`\n";

/** Fake Visual run lookup + artifact downloads writing fixture captures. */
function fakeVisualFetcher967(opts: {
  calls: { finds: number; downloads: string[] };
  run?: { databaseId: number; headSha: string; conclusion: string | null; status: string | null } | null;
  failDownload?: string[];
}): VisualFetcher967 {
  return {
    async findRunForHead() {
      opts.calls.finds += 1;
      return opts.run === undefined
        ? { databaseId: 42, headSha: HEAD967, conclusion: "success", status: "completed" }
        : opts.run;
    },
    async downloadArtifact({ name, destDir }) {
      opts.calls.downloads.push(name);
      if (opts.failDownload?.includes(name)) throw new Error(`no such artifact ${name}`);
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, "issues-home-1440x900.png"), `fake-png-${name}`);
      fs.writeFileSync(path.join(destDir, "issues-home-390x800.png"), `fake-png-${name}`);
      if (name === "ui-diff") fs.writeFileSync(path.join(destDir, "SUMMARY.md"), SUMMARY967);
    },
  };
}

/** Records one draft-time visual-evidence row, as the approving review left it. */
function recordVisual967(
  issueId: string,
  opts: {
    headSha: string;
    state: "available" | "missing" | "failed" | "not_applicable";
    workerSessionId?: string | null;
  }
): void {
  createIssueArtifact967({
    issueId,
    workerSessionId: opts.workerSessionId ?? null,
    kind: VISUAL_EVIDENCE_ARTIFACT_KIND967,
    content: {
      headSha: opts.headSha,
      baseSha: "base1",
      uiAffecting: true,
      state: opts.state,
      runId: opts.state === "available" || opts.state === "failed" ? 42 : null,
      artifactNames: opts.state === "available" ? ["ui-screenshots", "ui-baseline", "ui-diff"] : [],
      reason:
        opts.state === "available"
          ? null
          : opts.state === "failed"
            ? "Visual run 42 for this head concluded failure — its captures are unusable"
            : opts.state === "not_applicable"
              ? "repository has no Visual workflow (workflow visual.yml not found on the default branch) — nothing to capture"
              : "no Visual workflow run found for head abc123",
    },
    author: "system",
  });
}

function openOperatorVerification967(issueId: string) {
  const action = listHumanActionsForIssue(issueId).find(
    (a) => a.actionType === "operator_verification" && a.status === "open"
  );
  assert.ok(action, "expected an open operator_verification action");
  return action!;
}

test("NOT-967: approved UI draft with missing evidence promotes, refreshes, and earns one same-head review before merging", async () => {
  const log: string[] = [];
  const visualCalls = { finds: 0, downloads: [] as string[] };
  const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
  setMergePrForTests(async (opts) => {
    mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha });
    return { ok: true };
  });
  const repo = initFixtureRepo();
  try {
    useGate967(
      fakeGateGh967({
        log,
        preRuns: [skippedDraft967],
        runsAfterReady: [
          [skippedDraft967],
          [skippedDraft967, freshRunning967],
          [skippedDraft967, freshGreen967],
        ],
      }),
      log
    );
    setVisualEvidenceFetcherForTests(fakeVisualFetcher967({ calls: visualCalls }));

    const issueId = newIssue({ autoMerge: true, repo });
    startWorkflow(issueId);
    recordVisual967(issueId, { headSha: HEAD967, state: "missing" });
    await complete(issueId, cleanHandoff);
    const parked = await complete(issueId, { kind: "verdict", result: okReview("approved") });

    // Promoted once, waited within the bound, refreshed — then parked for the
    // one same-head review instead of asking the operator.
    assert.equal(parked.applied, true);
    if (parked.applied) assert.equal(parked.issueStatus, "reviewing");
    assert.equal(getIssue(issueId)!.status, "reviewing");
    assert.equal(log.filter((l) => l === "markReady").length, 1, "promotes once");
    assert.equal(log.filter((l) => l.startsWith("sleep")).length, 2, "waits while the ready run is pending");
    assert.equal(mergeCalls.length, 0, "no merge before the refreshed evidence is judged");
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
      0,
      "no spurious operator action"
    );
    // The skipped draft run shares the SHA but never authorizes: the merge
    // waits for the fresh ready-head green above. No dispatch, push, or rerun.
    for (const entry of log) {
      assert.doesNotMatch(entry, /rerun|dispatch|workflow run|push|git /);
    }

    // The refresh persisted one system-recorded available for the approved SHA.
    const records = listArtifactsForIssueByKind967(issueId, VISUAL_EVIDENCE_ARTIFACT_KIND967);
    assert.equal(records.length, 2, "draft-time missing plus the refresh");
    const refreshed = JSON.parse(records[0]!.contentJson!) as { state: string; headSha: string; runId: number };
    assert.equal(refreshed.state, "available");
    assert.equal(refreshed.headSha, HEAD967);
    assert.equal(refreshed.runId, 42);
    assert.equal(records[0]!.workerSessionId, null, "system refresh, not a reviewer judgment");
    assert.equal(visualCalls.finds, 1, "one lookup for the approved head");
    assert.deepEqual(visualCalls.downloads, ["ui-screenshots", "ui-baseline", "ui-diff"]);

    // Staged read-only with a matching SUMMARY.md.
    const stagedDir = reviewerVisualStagingDir967(repo);
    for (const name of ["ui-screenshots", "ui-baseline", "ui-diff"]) {
      assert.ok(fs.existsSync(path.join(stagedDir, name, "issues-home-1440x900.png")), name);
      const mode = fs.statSync(path.join(stagedDir, name, "issues-home-1440x900.png")).mode;
      assert.equal(mode & 0o222, 0, `${name} staged read-only`);
    }
    assert.equal(fs.readFileSync(path.join(stagedDir, "ui-diff", "SUMMARY.md"), "utf8"), SUMMARY967);

    // Exactly one same-head reviewer, pinned to the approved head.
    const pending = listWorkItemsForIssue(issueId).filter((w) => w.status === "pending");
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.kind, "reviewer");
    const payload = JSON.parse(pending[0]!.payloadJson!) as { inputSha: string; visualRefresh: boolean };
    assert.equal(payload.inputSha, HEAD967);
    assert.equal(payload.visualRefresh, true);
    assert.equal(getIssue(issueId)!.headSha, HEAD967, "same head, re-pinned");
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === VISUAL_REFRESH_REVIEW_EVENT967).length,
      1
    );
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === READY_PROMOTED_EVENT967).length,
      1,
      "one promotion record"
    );

    // A racing finalize while the review is pending parks as a no-op.
    const raced = await finalizeAutoMerge967(issueId);
    assert.equal(raced.issueStatus, "reviewing");
    assert.equal(raced.nextWorkItemId, null);
    assert.equal(mergeCalls.length, 0);
    assert.equal(
      listWorkItemsForIssue(issueId).filter((w) => w.status === "pending").length,
      1,
      "no second review queued"
    );
    assert.equal(log.filter((l) => l === "markReady").length, 1, "no duplicate promotion");

    // The same-head reviewer judges the screenshots and approves: the next
    // finalize merges without refreshing again or promoting again.
    const r2session = createWorkerSession967({
      issueId,
      role: "reviewer",
      round: getIssue(issueId)!.currentRound,
      agentId: BUILTIN_AGENT_CURSOR_ID,
      runtime: "claude_code",
      inputSha: HEAD967,
    });
    recordVisual967(issueId, { headSha: HEAD967, state: "available", workerSessionId: r2session.id });
    const r2 = claim(issueId);
    assert.equal(r2.kind, "reviewer");
    const merged = await applyCompletion(r2.id, r2.leaseToken!, {
      kind: "verdict",
      result: okReview("approved"),
    });
    assert.equal(merged.applied, true);
    if (merged.applied) assert.equal(merged.issueStatus, "done");
    assert.equal(getIssue(issueId)!.status, "done");
    assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD967 }]);
    assert.equal(log.filter((l) => l === "markReady").length, 1, "recovery reuses the promotion");
    assert.equal(visualCalls.finds, 1, "reviewer-judged available needs no second refresh");
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === VISUAL_REFRESH_REVIEW_EVENT967).length,
      1,
      "one same-head review total"
    );
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
      0,
      "reviewed merge eligibility without a missing-artifacts hold"
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("NOT-967: genuinely unavailable capture still blocks with an actionable reason, then merges after verify", async () => {
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  const log: string[] = [];
  const visualCalls = { finds: 0, downloads: [] as string[] };
  const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
  setMergePrForTests(async (opts) => {
    mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha });
    return { ok: true };
  });
  const repo = initFixtureRepo();
  try {
    useGate967(
      fakeGateGh967({ log, preRuns: [skippedDraft967], runsAfterReady: [[skippedDraft967, freshGreen967]] }),
      log
    );
    setVisualEvidenceFetcherForTests(fakeVisualFetcher967({ calls: visualCalls, run: null }));

    const issueId = newIssue({ autoMerge: true, repo });
    startWorkflow(issueId);
    recordVisual967(issueId, { headSha: HEAD967, state: "missing" });
    await complete(issueId, cleanHandoff);
    const parked = await complete(issueId, { kind: "verdict", result: okReview("approved") });

    assert.equal(parked.applied, true);
    if (parked.applied) assert.equal(parked.issueStatus, "needs_human");
    assert.equal(mergeCalls.length, 0);
    assert.equal(log.filter((l) => l === "markReady").length, 1, "promoted once before deciding the hold");
    assert.equal(visualCalls.finds, 1, "the wait is followed by exactly one refresh");
    // Missing evidence never queues a review round.
    assert.equal(listWorkItemsForIssue(issueId).filter((w) => w.status === "pending").length, 0);
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === VISUAL_REFRESH_REVIEW_EVENT967).length,
      0
    );

    const action = openOperatorVerification967(issueId);
    assert.match(action.question, /abc123/, "names the head");
    assert.match(action.question, /ui-screenshots/, "names the missing artifacts");
    assert.match(action.question, /missing/, "names the evidence state");
    assert.match(action.question, /no Visual workflow run found/, "actionable reason");
    const evidence = JSON.parse(action.evidenceJson!) as {
      operatorVerification: { visualEvidence: { runId: number | null } };
    };
    assert.equal(evidence.operatorVerification.visualEvidence.runId, null);

    // The recorded result releases the hold: verify merges without refreshing
    // again or promoting again.
    const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "verified", {
      note: "Checked the ready CI run by hand — screenshots match the AC.",
    });
    assert.equal(resolved.ok, true);
    if (resolved.ok) assert.equal(resolved.issueStatus, "done");
    assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD967 }]);
    assert.equal(log.filter((l) => l === "markReady").length, 1, "no duplicate promotion");
    assert.equal(visualCalls.finds, 1, "a recorded result needs no second refresh");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

for (const kind of ["failed", "incomplete", "stale"] as const) {
  test(`NOT-967: ${kind} evidence after the wait still blocks with the run reference`, async () => {
    const log: string[] = [];
    const visualCalls = { finds: 0, downloads: [] as string[] };
    const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
    setMergePrForTests(async (opts) => {
      mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha });
      return { ok: true };
    });
    const repo = initFixtureRepo();
    try {
      useGate967(
        fakeGateGh967({ log, preRuns: [skippedDraft967], runsAfterReady: [[skippedDraft967, freshGreen967]] }),
        log
      );
      if (kind === "failed") {
        setVisualEvidenceFetcherForTests(
          fakeVisualFetcher967({
            calls: visualCalls,
            run: { databaseId: 42, headSha: HEAD967, conclusion: "failure", status: "completed" },
          })
        );
      } else if (kind === "incomplete") {
        setVisualEvidenceFetcherForTests(
          fakeVisualFetcher967({ calls: visualCalls, failDownload: ["ui-diff"] })
        );
      } else {
        setVisualEvidenceFetcherForTests(
          fakeVisualFetcher967({
            calls: visualCalls,
            run: { databaseId: 43, headSha: STALE967, conclusion: "success", status: "completed" },
          })
        );
      }

      const issueId = newIssue({ autoMerge: true, repo });
      startWorkflow(issueId);
      recordVisual967(issueId, { headSha: HEAD967, state: "missing" });
      await complete(issueId, cleanHandoff);
      const parked = await complete(issueId, { kind: "verdict", result: okReview("approved") });

      assert.equal(parked.applied, true);
      if (parked.applied) assert.equal(parked.issueStatus, "needs_human");
      assert.equal(mergeCalls.length, 0, "unusable evidence never merges");
      assert.equal(listWorkItemsForIssue(issueId).filter((w) => w.status === "pending").length, 0);
      assert.equal(
        listWorkflowEventsForIssue(issueId).filter((e) => e.type === VISUAL_REFRESH_REVIEW_EVENT967).length,
        0,
        "no same-head review for unusable evidence"
      );

      const action = openOperatorVerification967(issueId);
      assert.match(action.question, /abc123/);
      if (kind === "failed") {
        assert.match(action.question, /failed/);
        assert.match(action.question, /Visual run 42/, "run reference");
      } else if (kind === "incomplete") {
        assert.match(action.question, /missing/);
        assert.match(action.question, /ui-diff/, "names the absent artifact");
        assert.match(action.question, /Visual run 42/, "run reference");
      } else {
        assert.match(action.question, /missing/);
        assert.match(action.question, /instead of this head/, "stale-SHA reason");
      }
      const evidence = JSON.parse(action.evidenceJson!) as {
        operatorVerification: { visualEvidence: { runId: number | null } };
      };
      assert.equal(evidence.operatorVerification.visualEvidence.runId, kind === "stale" ? 43 : 42);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
}

test("NOT-967: genuine [operator] criteria gate before promotion — no refresh, no ready run", async () => {
  const log: string[] = [];
  const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
  setMergePrForTests(async (opts) => {
    mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha });
    return { ok: true };
  });
  setReadyCiGateForTests(async () => {
    log.push("gate-called");
    return { kind: "proceed", headSha: HEAD967, waited: false };
  });
  setVisualEvidenceFetcherForTests({
    async findRunForHead() {
      throw new Error("refresh must not run behind genuine operator criteria");
    },
    async downloadArtifact() {
      throw new Error("refresh must not run behind genuine operator criteria");
    },
  });

  const issueId = newIssue({
    autoMerge: true,
    acceptanceCriteria: "- [ ] Operator signs in with SSO [operator]\n  Evidence: operator run | paste the output | dashboard shown",
  });
  startWorkflow(issueId);
  recordVisual967(issueId, { headSha: HEAD967, state: "missing" });
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(mergeCalls.length, 0);
  assert.deepEqual(log, [], "no promotion before the operator gate");
  const action = openOperatorVerification967(issueId);
  assert.match(action.question, /SSO/, "genuine criteria still gate");
  assert.match(action.question, /ui-screenshots/, "combined action keeps today's shape");
});

test("NOT-967: a head that moved before finalization still re-reviews — no visual refresh", async () => {
  const log: string[] = [];
  const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
  setMergePrForTests(async (opts) => {
    mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha });
    return { ok: true };
  });
  useGate967(fakeGateGh967({ log, head: "def456", preRuns: [skippedDraft967] }), log);
  setVisualEvidenceFetcherForTests({
    async findRunForHead() {
      throw new Error("no refresh on a moved head");
    },
    async downloadArtifact() {
      throw new Error("no refresh on a moved head");
    },
  });

  const issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  recordVisual967(issueId, { headSha: HEAD967, state: "missing" });
  await complete(issueId, cleanHandoff);
  await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(getIssue(issueId)!.status, "reviewing");
  assert.equal(getIssue(issueId)!.headSha, "def456");
  const pending = listWorkItemsForIssue(issueId).filter((w) => w.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.kind, "reviewer");
  assert.equal((JSON.parse(pending[0]!.payloadJson!) as { inputSha: string }).inputSha, "def456");
  assert.equal(mergeCalls.length, 0);
  assert.equal(log.filter((l) => l === "markReady").length, 0, "never promote a moved head");
});

test("NOT-967: failed ready-head CI escalates without refreshing visual evidence", async () => {
  const log: string[] = [];
  const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
  setMergePrForTests(async (opts) => {
    mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha });
    return { ok: true };
  });
  useGate967(
    fakeGateGh967({ log, preRuns: [skippedDraft967], runsAfterReady: [[skippedDraft967, freshRed967]] }),
    log
  );
  setVisualEvidenceFetcherForTests({
    async findRunForHead() {
      throw new Error("no refresh when ready-head CI failed");
    },
    async downloadArtifact() {
      throw new Error("no refresh when ready-head CI failed");
    },
  });

  const issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  recordVisual967(issueId, { headSha: HEAD967, state: "missing" });
  await complete(issueId, cleanHandoff);
  const parked = await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(parked.applied, true);
  if (parked.applied) assert.equal(parked.issueStatus, "needs_human");
  assert.equal(mergeCalls.length, 0);
  assert.equal(log.filter((l) => l === "markReady").length, 1, "promoted, then CI failed");
  const escalation = listHumanActionsForIssue(issueId).find(
    (a) => a.actionType === "policy_escalation" && a.status === "open"
  );
  assert.ok(escalation, "CI failure keeps the bounded operator handoff");
  assert.equal(
    (JSON.parse(escalation!.evidenceJson!) as { readyCi: { kind: string } }).readyCi.kind,
    "ci_failed"
  );
  assert.equal(listWorkItemsForIssue(issueId).filter((w) => w.status === "pending").length, 0);
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === VISUAL_REFRESH_REVIEW_EVENT967).length,
    0
  );
});

test("NOT-967: absent Visual workflow still merges without a refresh", async () => {
  const log: string[] = [];
  const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
  setMergePrForTests(async (opts) => {
    mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha });
    return { ok: true };
  });
  useGate967(
    fakeGateGh967({ log, preRuns: [skippedDraft967], runsAfterReady: [[skippedDraft967, freshGreen967]] }),
    log
  );
  setVisualEvidenceFetcherForTests({
    async findRunForHead() {
      throw new Error("absent workflow needs no refresh");
    },
    async downloadArtifact() {
      throw new Error("absent workflow needs no refresh");
    },
  });

  const issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  recordVisual967(issueId, { headSha: HEAD967, state: "not_applicable" });
  await complete(issueId, cleanHandoff);
  const parked = await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(parked.applied, true);
  if (parked.applied) assert.equal(parked.issueStatus, "done");
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD967 }]);
});

test("NOT-967: non-UI head with no visual record merges without a refresh", async () => {
  const log: string[] = [];
  const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
  setMergePrForTests(async (opts) => {
    mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha });
    return { ok: true };
  });
  useGate967(
    fakeGateGh967({ log, preRuns: [skippedDraft967], runsAfterReady: [[skippedDraft967, freshGreen967]] }),
    log
  );
  setVisualEvidenceFetcherForTests({
    async findRunForHead() {
      throw new Error("non-UI head needs no refresh");
    },
    async downloadArtifact() {
      throw new Error("non-UI head needs no refresh");
    },
  });

  const issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  await complete(issueId, cleanHandoff);
  const parked = await complete(issueId, { kind: "verdict", result: okReview("approved") });

  assert.equal(parked.applied, true);
  if (parked.applied) assert.equal(parked.issueStatus, "done");
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD967 }]);
});

test("NOT-967: already-merged recovery with a visual hold reconciles to done without refresh, hold, or re-review", async () => {
  const { recoverStrandedAutoMerges } = await import("./auto-merge.js");
  const log: string[] = [];
  const mergeCalls: Array<{ number: number; expectedHeadSha: string; alreadyMerged?: boolean }> = [];
  setMergePrForTests(async (opts) => {
    mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha, alreadyMerged: true });
    return { ok: true, alreadyMerged: true };
  });
  // Crash after GitHub merged but before the done-write (or a human merge
  // before recovery): the gate sees MERGED and reports proceed with a null
  // head so recovery reconciles via the merge adapter.
  const mergedGh: ReadyCiGh967 = {
    async viewPr() {
      log.push("viewPr");
      return { isDraft: false, headSha: HEAD967, state: "MERGED" };
    },
    async markReady() {
      log.push("markReady");
      throw new Error("already-merged recovery must not promote");
    },
    async listRunsForHead({ headSha }) {
      log.push(`listRuns ${headSha}`);
      return [];
    },
    async readyWorkflows() {
      return [
        { name: "CI", pathFiltered: false },
        { name: "Visual", pathFiltered: true },
      ];
    },
  };
  useGate967(mergedGh, log);
  setVisualEvidenceFetcherForTests({
    async findRunForHead() {
      throw new Error("already-merged recovery must not refresh visual evidence");
    },
    async downloadArtifact() {
      throw new Error("already-merged recovery must not refresh visual evidence");
    },
  });

  const issueId = newIssue({ autoMerge: true });
  startWorkflow(issueId);
  recordVisual967(issueId, { headSha: HEAD967, state: "missing" });
  await complete(issueId, cleanHandoff);
  // Simulate the crash: approve routing parked for auto-merge with its
  // approval, then GitHub merged before recovery ran.
  await parkForAutoMerge(issueId);

  const recovered = await recoverStrandedAutoMerges();
  assert.deepEqual(recovered.errors, []);
  assert.ok(recovered.finalized.includes(issueId));
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD967, alreadyMerged: true }]);
  assert.equal(log.filter((l) => l === "viewPr").length, 1, "gate runs once; the second gate is skipped");
  assert.equal(log.filter((l) => l === "markReady").length, 0, "no promotion on already-merged recovery");
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    0,
    "no operator hold on the merged PR"
  );
  assert.equal(listWorkItemsForIssue(issueId).filter((w) => w.status === "pending").length, 0, "no re-review queued");
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === VISUAL_REFRESH_REVIEW_EVENT967).length,
    0,
    "merged PR never reopens review"
  );
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === READY_PROMOTED_EVENT967).length,
    0,
    "no promotion record for an already-merged PR"
  );
  // The refresh never ran, so only the draft-time missing row exists — and the
  // stale hold does not block reconciliation of the merged PR.
  assert.equal(listArtifactsForIssueByKind967(issueId, VISUAL_EVIDENCE_ARTIFACT_KIND967).length, 1);
});

test("NOT-967: crash after the refresh persisted but before the review was queued still earns one same-head review", async () => {
  const { recoverStrandedAutoMerges } = await import("./auto-merge.js");
  const { appendWorkflowEvent } = await import("../repository/workflow-events.js");
  const log: string[] = [];
  const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
  setMergePrForTests(async (opts) => {
    mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha });
    return { ok: true };
  });
  // The first attempt already promoted (non-draft persists on GitHub) and
  // recorded its pre-promotion snapshot; the ready run is green. Recovery
  // must neither promote again nor re-resolve the persisted refresh.
  const gateGh = fakeGateGh967({
    log,
    preRuns: [skippedDraft967],
    runsAfterReady: [[skippedDraft967, freshGreen967]],
  });
  gateGh.state.draft = false;
  useGate967(gateGh, log);
  setVisualEvidenceFetcherForTests({
    async findRunForHead() {
      throw new Error("recovery must reuse the persisted refresh, not re-resolve it");
    },
    async downloadArtifact() {
      throw new Error("recovery must reuse the persisted refresh, not re-resolve it");
    },
  });

  const repo = initFixtureRepo();
  try {
    const issueId = newIssue({ autoMerge: true, repo });
    startWorkflow(issueId);
    await complete(issueId, cleanHandoff);
    // Crash state: the refresh persisted a system `available` for the
    // approved head, but the process died before routeVisualRefreshToReview
    // recorded the review — no review event, no work item, still parked.
    // (Without the recovery head, `available` reads as no hold and recovery
    // would merge screenshots no reviewer judged.)
    recordVisual967(issueId, { headSha: HEAD967, state: "available", workerSessionId: null });
    appendWorkflowEvent({
      issueId,
      workflowInstanceId: getActiveWorkflowInstance(issueId)!.id,
      workerSessionId: null,
      type: READY_PROMOTED_EVENT967,
      actorType: "system",
      stage: "final_review",
      round: getIssue(issueId)!.currentRound,
      payload: { headSha: HEAD967, prNumber: 42, preRunIds: [skippedDraft967.id] },
    });
    await parkForAutoMerge(issueId);

    const recovered = await recoverStrandedAutoMerges();
    assert.deepEqual(recovered.errors, []);
    assert.ok(recovered.finalized.includes(issueId));
    assert.equal(getIssue(issueId)!.status, "reviewing");
    assert.equal(mergeCalls.length, 0, "no merge before the refreshed evidence is judged");
    assert.equal(log.filter((l) => l === "markReady").length, 0, "no duplicate promotion on recovery");
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === READY_PROMOTED_EVENT967).length,
      1,
      "recovery records no second promotion"
    );
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
      0,
      "no spurious operator action"
    );
    assert.equal(
      listArtifactsForIssueByKind967(issueId, VISUAL_EVIDENCE_ARTIFACT_KIND967).length,
      1,
      "the persisted refresh is reused, not re-resolved"
    );

    // Exactly one same-head reviewer, pinned to the approved head.
    const pending = listWorkItemsForIssue(issueId).filter((w) => w.status === "pending");
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.kind, "reviewer");
    const payload = JSON.parse(pending[0]!.payloadJson!) as { inputSha: string; visualRefresh: boolean };
    assert.equal(payload.inputSha, HEAD967);
    assert.equal(payload.visualRefresh, true);
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === VISUAL_REFRESH_REVIEW_EVENT967).length,
      1
    );

    // A racing finalize while the review is pending parks as a no-op — no
    // second review, no merge, no promotion.
    const raced = await finalizeAutoMerge967(issueId);
    assert.equal(raced.issueStatus, "reviewing");
    assert.equal(raced.nextWorkItemId, null);
    assert.equal(mergeCalls.length, 0);
    assert.equal(
      listWorkItemsForIssue(issueId).filter((w) => w.status === "pending").length,
      1,
      "no second review queued"
    );
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === VISUAL_REFRESH_REVIEW_EVENT967).length,
      1,
      "one same-head review total"
    );
    assert.equal(log.filter((l) => l === "markReady").length, 0, "still no promotion");

    // The same-head reviewer judges the screenshots and approves: the next
    // finalize merges without refreshing or promoting again.
    const r2session = createWorkerSession967({
      issueId,
      role: "reviewer",
      round: getIssue(issueId)!.currentRound,
      agentId: BUILTIN_AGENT_CURSOR_ID,
      runtime: "claude_code",
      inputSha: HEAD967,
    });
    recordVisual967(issueId, { headSha: HEAD967, state: "available", workerSessionId: r2session.id });
    const r2 = claim(issueId);
    assert.equal(r2.kind, "reviewer");
    const merged = await applyCompletion(r2.id, r2.leaseToken!, {
      kind: "verdict",
      result: okReview("approved"),
    });
    assert.equal(merged.applied, true);
    if (merged.applied) assert.equal(merged.issueStatus, "done");
    assert.equal(getIssue(issueId)!.status, "done");
    assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD967 }]);
    assert.equal(log.filter((l) => l === "markReady").length, 0, "recovery reuses the promotion");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// NOT-1050: one CI per PR. Finalize runs through the production ready gate
// (promoteAndAwaitReadyCi over a scripted fake GitHub) and the production
// merge adapter (realMergePr against the PATH-stubbed `gh` above, so merge
// argv is really captured). `setMergePrForTests` alone would bypass the
// gate and prove nothing here.
// ---------------------------------------------------------------------------

// Run1050/run1050/makeGate1050 live above the NOT-1167 tests (after
// NOT_MERGEABLE) so name-filtered runs never hit their TDZ; see there.

function handoff1050(headSha: string) {
  return { ...cleanHandoff, headSha };
}

test("NOT-1050: a different contained base at the merge site requires another CI check", async () => {
  const head = realFixtureHead("NOT-1050 merge site");
  const gh = installStubGh(head);
  try {
    const gate = makeGate1050({
      head,
      draft: false,
      ancestryByHead: () => ({ tip: "earlier-base", ancestor: true }),
      runsByHead: { [head]: [[run1050(1, "success")], [run1050(2, "failure")]] },
    });
    gate.use();
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, handoff1050(head));
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.deepEqual(gh.mergeCalls(), []);
    assert.equal(gate.script.log.filter((line) => line.startsWith("listRuns")).length, 2);
    assert.match(getIssue(issueId)!.currentIntent ?? "", /CI failed/);
  } finally {
    gh.restore();
  }
});

test("one CI per PR: pending B never merges on green A, then exactly one pinned merge of B after B passes", async () => {
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  const A = "aaaa1111aaaa1111";
  const B = realFixtureHead("NOT-1050 pending B");
  const gh = installStubGh(B);
  try {
    const runsByHead: Record<string, Run1050[][]> = {
      [A]: [[run1050(10, "success")]],
      [B]: [[run1050(20, null, "CI", "in_progress")]],
    };
    const gate = makeGate1050({ head: B, draft: false, runsByHead });
    gate.use();

    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, handoff1050(B));
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    // Green A exists in GitHub's history, but the approved head is B and B's
    // run is still pending: zero merges, and the gate only ever listed B.
    assert.deepEqual(gh.mergeCalls(), []);
    assert.ok(gate.script.log.filter((l) => l.startsWith("listRuns")).every((l) => l === `listRuns ${B}`));
    assert.equal(getIssue(issueId)!.status, "needs_human");
    // NOT-1044: the tracked pending run is followed past the window until its
    // inactivity stall bound — either way it never merges while pending.
    assert.match(getIssue(issueId)!.currentIntent ?? "", /stalled|did not finish green/);
    assert.equal(gate.script.log.filter((l) => l === "markReady").length, 0);

    // B's run completes green; retry_merge re-enters the same production
    // gate + adapter and merges exactly once, pinned to B.
    runsByHead[B] = [[run1050(20, "success")]];
    const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation" && a.status === "open")!;
    const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "retry_merge");
    assert.equal(resolved.ok, true);
    assert.deepEqual(gh.mergeCalls(), [`pr merge 42 --squash --match-head-commit ${B}`]);
    assert.equal(gh.state(), "MERGED");
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(gate.script.log.filter((l) => l === "markReady").length, 0, "no promotion for an already-ready repair head");
    assert.ok(!gate.script.log.some((l) => /rerun|dispatch|undo/.test(l)), "never rerun, dispatch, or undo");
  } finally {
    gh.restore();
  }
});

test("one CI per PR: green run completed before finalize on already-ready B merges with no promotion; skipped draft run never qualifies", async () => {
  const B = realFixtureHead("NOT-1050 pre-entry green B");
  const gh = installStubGh(B);
  try {
    const gate = makeGate1050({
      head: B,
      draft: false,
      runsByHead: { [B]: [[run1050(30, "success")]] },
    });
    gate.use();
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, handoff1050(B));
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    assert.equal(getIssue(issueId)!.status, "done", "the pre-entry green push run counts — no second run is needed");
    assert.deepEqual(gh.mergeCalls(), [`pr merge 42 --squash --match-head-commit ${B}`]);
    assert.equal(gate.script.log.filter((l) => l === "markReady").length, 0, "no promotion for an already-ready head");
    assert.equal(gate.script.log.filter((l) => l.startsWith("listRuns")).length, 1, "one listing observes the completed run");
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === "auto_merge.ready_promoted").length,
      0,
      "no snapshot is taken when nothing was promoted"
    );
  } finally {
    gh.restore();
  }

  // A skipped pre-promotion draft run cannot qualify the promoted head.
  const C = "cccc4444cccc4444";
  const gh2 = installStubGh(C);
  try {
    const skipped40 = run1050(40, "skipped");
    const gate2 = makeGate1050({
      head: C,
      draft: true,
      preRunsByHead: { [C]: [skipped40] },
      runsByHead: { [C]: [[skipped40, run1050(41, "skipped")]] },
    });
    gate2.use();
    const issueId2 = newIssue({ autoMerge: true });
    startWorkflow(issueId2);
    await complete(issueId2, handoff1050(C));
    await complete(issueId2, { kind: "verdict", result: okReview("approved") });

    assert.deepEqual(gh2.mergeCalls(), []);
    assert.equal(getIssue(issueId2)!.status, "needs_human");
    assert.equal(gate2.script.log.filter((l) => l === "markReady").length, 1);
    const promoted = listWorkflowEventsForIssue(issueId2).filter((e) => e.type === "auto_merge.ready_promoted");
    assert.equal(promoted.length, 1);
    assert.deepEqual(JSON.parse(promoted[0]!.payloadJson!), { headSha: C, prNumber: 42, preRunIds: [40] });
  } finally {
    gh2.restore();
  }
});

test("one CI per PR: stale draft A syncs before promotion with no wait on A; cancellation during a later wait is head_moved", async () => {
  // Phase 1: real-git stale draft. The base tip C is not an ancestor of the
  // approved draft head B (yet the merge is conflict-free), so finalize
  // syncs once, re-reviews the synced head, and only then promotes+merges.
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  const B = handoff.headSha;
  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  const gh = installStubGh(B);
  try {
    const preRunsByHead: Record<string, Run1050[]> = {};
    const runsByHead: Record<string, Run1050[][]> = {};
    const gate = makeGate1050({
      head: B,
      draft: true,
      preRunsByHead,
      runsByHead,
      ancestryByHead: (head) => ({ tip: baseMovedSha, ancestor: head !== B }),
    });
    gate.use();
    const issueId = newIssue({ autoMerge: true, repo: local });
    startWorkflow(issueId);
    await complete(issueId, handoff);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    const syncedSha = execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
    assert.notEqual(syncedSha, B, "the stale head was synced onto the new base");
    assert.equal(branchContains(origin, baseMovedSha, "issue-1"), true);
    assert.deepEqual(gh.mergeCalls(), [], "the synced head never merges on the pre-sync approval");
    assert.equal(gate.script.log.filter((l) => l === "markReady").length, 0, "no promotion of the stale head");
    assert.equal(gate.script.log.filter((l) => l.startsWith("listRuns")).length, 0, "no CI wait on the stale head");
    assert.equal(getIssue(issueId)!.status, "reviewing");
    assertOneReviewerPinnedTo(issueId, syncedSha);
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter(
        (e) => e.type === "auto_merge.conflict_sync" && (JSON.parse(e.payloadJson!) as { outcome?: string }).outcome === "rereview_queued"
      ).length,
      1,
      "exactly one budget-spending sync"
    );

    // The re-review approves the synced head: now it promotes and merges,
    // pinned to the synced SHA, on its natural ready-head green run.
    gate.script.head = syncedSha;
    gh.setHead(syncedSha);
    preRunsByHead[syncedSha] = [run1050(501, "skipped")];
    runsByHead[syncedSha] = [[run1050(501, "skipped"), run1050(502, "success")]];
    setConflictSyncGithubForTests(null);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.deepEqual(gh.mergeCalls(), [`pr merge 42 --squash --match-head-commit ${syncedSha}`]);
    assert.equal(getIssue(issueId)!.status, "done");
  } finally {
    gh.restore();
  }

  // Phase 2 (separate fixture): concurrency cancellation during a later
  // ready-head wait. A base push replaces the tracked head X with Y and
  // cancels X's run; the outcome is head_moved (one re-review pinned to Y),
  // never ci_failed, with no stale merge and no spurious repair.
  const X = realFixtureHead("NOT-1050 cancelled X");
  const Y = realFixtureHead("NOT-1050 replacement Y", X);
  const gh2 = installStubGh(X);
  try {
    const gate2 = makeGate1050({
      head: X,
      draft: true,
      preRunsByHead: { [X]: [run1050(601, "skipped")] },
      runsByHead: {
        [X]: [
          [run1050(601, "skipped"), run1050(602, null, "CI", "in_progress")],
          [run1050(601, "skipped"), run1050(602, "cancelled")],
        ],
        [Y]: [[run1050(701, "success")]],
      },
      onListRuns: (headSha, callIndex, script) => {
        if (headSha === X && callIndex === 1) script.head = Y;
      },
    });
    gate2.use();
    const issueId2 = newIssue({ autoMerge: true });
    startWorkflow(issueId2);
    await complete(issueId2, handoff1050(X));
    await complete(issueId2, { kind: "verdict", result: okReview("approved") });

    assert.deepEqual(gh2.mergeCalls(), []);
    assert.equal(getIssue(issueId2)!.status, "reviewing");
    assert.equal(getIssue(issueId2)!.headSha, Y);
    assert.equal(listHumanActionsForIssue(issueId2).filter((a) => a.status === "open").length, 0, "no ci_failed escalation");
    const pending = listWorkItemsForIssue(issueId2).filter((i) => i.status === "pending");
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.kind, "reviewer", "no spurious repair queued");
    gh2.setHead(Y);
    await complete(issueId2, { kind: "verdict", result: okReview("approved") });
    assert.deepEqual(gh2.mergeCalls(), [`pr merge 42 --squash --match-head-commit ${Y}`]);
    assert.equal(gate2.script.log.filter((l) => l === "markReady").length, 1, "exactly one promotion total");
  } finally {
    gh2.restore();
  }
});

// Clean stale-base re-sync: sibling PRs landing one after another in the same
// repo leave an approved head stale again after its one post-approval sync.
// When the new base merges cleanly, Dealer re-syncs and re-reviews it itself
// (no needs_human) — at any count (NOT-1534: no total cap on clean re-syncs
// onto a new base tip); a conflicting resync still holds with no push.
function cleanLandingScenario() {
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  const B = handoff.headSha;
  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  const gh = installStubGh(B);
  const landing = { tip: baseMovedSha };
  // Ready-head CI runs by head; a test marks a head green before it may merge.
  const runsByHead: Record<string, Run1050[][]> = {};
  const green = (sha: string) => {
    runsByHead[sha] = [[run1050(Object.keys(runsByHead).length + 1, "success")]];
  };
  // Real ancestry against origin: a head is fresh only when it contains main's tip.
  const gate = makeGate1050({
    head: B,
    draft: true,
    runsByHead,
    ancestryByHead: (head) => ({ tip: landing.tip, ancestor: branchContains(origin, landing.tip, head) }),
  });
  gate.use();
  const tip = () => execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
  const land = (name: string) => {
    // Each landing touches a file the PR never edits, so it merges cleanly.
    fs.writeFileSync(path.join(origin, "other.txt"), `${name}\n`);
    execFileSync("git", ["add", "."], { cwd: origin });
    execFileSync("git", ["commit", "-m", `${name} sibling landing`], { cwd: origin });
    landing.tip = execFileSync("git", ["rev-parse", "HEAD"], { cwd: origin, encoding: "utf8" }).trim();
  };
  const headIs = (sha: string) => {
    gate.script.head = sha;
    gh.setHead(sha);
  };
  return { origin, local, handoff, B, gh, landing, tip, land, headIs, green };
}

test("clean stale-base re-sync: a second clean landing after the one post-approval sync re-syncs and re-reviews without needs_human, then merges", async () => {
  const { postApprovalSyncBudget } = await import("./merge-conflict-sync.js");
  const sc = cleanLandingScenario();
  try {
    // First landing (C): the one post-approval sync + pinned re-review.
    const issueId = newIssue({ autoMerge: true, repo: sc.local });
    startWorkflow(issueId);
    await complete(issueId, sc.handoff);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    const synced1 = sc.tip();
    assert.notEqual(synced1, sc.B);
    assertOneReviewerPinnedTo(issueId, synced1);
    const instanceId = getActiveWorkflowInstance(issueId)!.id;
    assert.equal(postApprovalSyncBudget(issueId, instanceId).used, 1);

    // Second landing (D) before the re-review merges: the head is stale again,
    // the one-update budget is spent, but D merges cleanly — re-sync, no hold.
    sc.land("D");
    sc.headIs(synced1);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    assert.equal(getIssue(issueId)!.status, "reviewing", getIssue(issueId)!.currentIntent ?? "");
    const synced2 = sc.tip();
    assert.notEqual(synced2, synced1, "the clean re-sync pushed a new head");
    assert.equal(branchContains(sc.origin, sc.landing.tip, synced2), true, "the re-synced head contains D");
    assertOneReviewerPinnedTo(issueId, synced2);
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
      0,
      "a clean stale base never parks needs_human"
    );
    assert.deepEqual(sc.gh.mergeCalls(), [], "the re-synced head is never merged on the old approval");
    assert.equal(postApprovalSyncBudget(issueId, instanceId).used, 2);

    // The re-review approves the fresh head with green CI: it merges, pinned to that head.
    sc.headIs(synced2);
    sc.green(synced2);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.deepEqual(
      sc.gh.mergeCalls(),
      [`pr merge 42 --squash --match-head-commit ${synced2}`],
      `${getIssue(issueId)!.status}: ${getIssue(issueId)!.currentIntent ?? ""}`
    );
    assert.equal(getIssue(issueId)!.status, "done");
  } finally {
    sc.gh.restore();
  }
});

test("clean stale-base re-sync: past 3 of 3 a further clean landing re-syncs, re-reviews, and merges the revalidated head (NOT-1534)", async () => {
  const { postApprovalSyncBudget } = await import("./merge-conflict-sync.js");
  const sc = cleanLandingScenario();
  try {
    const issueId = newIssue({ autoMerge: true, repo: sc.local });
    startWorkflow(issueId);
    await complete(issueId, sc.handoff);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    let synced = sc.tip();
    const instanceId = getActiveWorkflowInstance(issueId)!.id;
    // Landings D and E each re-sync cleanly (updates 2 and 3 of 3).
    for (const name of ["D", "E"]) {
      sc.land(name);
      sc.headIs(synced);
      await complete(issueId, { kind: "verdict", result: okReview("approved") });
      assert.equal(getIssue(issueId)!.status, "reviewing", `${name}: ${getIssue(issueId)!.currentIntent ?? ""}`);
      assert.notEqual(sc.tip(), synced);
      synced = sc.tip();
      assertOneReviewerPinnedTo(issueId, synced);
    }
    assert.equal(postApprovalSyncBudget(issueId, instanceId).used, 3, "3 of 3 syncs spent before landing F");

    // Landing F advances main again at merge time: no park for the count —
    // the clean re-sync pushes a fourth update, the re-review approves the
    // revalidated head, and the merge is pinned to that exact SHA.
    sc.land("F");
    sc.headIs(synced);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.equal(getIssue(issueId)!.status, "reviewing", getIssue(issueId)!.currentIntent ?? "");
    const syncedF = sc.tip();
    assert.notEqual(syncedF, synced, "landing F pushed a fourth clean sync past 3 of 3");
    assert.equal(branchContains(sc.origin, sc.landing.tip, syncedF), true, "the fourth synced head contains F");
    assertOneReviewerPinnedTo(issueId, syncedF);
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
      0,
      "never parked solely for the sync count"
    );
    assert.deepEqual(sc.gh.mergeCalls(), [], "the re-synced head is never merged on the old approval");
    assert.equal(postApprovalSyncBudget(issueId, instanceId).used, 4);

    sc.headIs(syncedF);
    sc.green(syncedF);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.deepEqual(
      sc.gh.mergeCalls(),
      [`pr merge 42 --squash --match-head-commit ${syncedF}`],
      `${getIssue(issueId)!.status}: ${getIssue(issueId)!.currentIntent ?? ""}`
    );
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(getIssue(issueId)!.headSha, syncedF, "merged SHA is the revalidated fourth synced head");
  } finally {
    sc.gh.restore();
  }
});

test("one CI per PR: draft H1 to changes requested to draft H2 to approval to ready H2 to retry red to one repair push H3 merges only on approved green H3", async () => {
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  const H1 = "1111aaaa1111aaaa";
  const H2 = "2222bbbb2222bbbb";
  const H3 = realFixtureHead("NOT-1050 repair H3");
  const gh = installStubGh(H1);
  try {
    const runsByHead: Record<string, Run1050[][]> = {
      [H2]: [[run1050(201, null, "CI", "in_progress")]],
      [H3]: [[run1050(301, "success")]],
    };
    const gate = makeGate1050({
      head: H1,
      draft: true,
      preRunsByHead: { [H1]: [run1050(101, "skipped")], [H2]: [run1050(102, "skipped")] },
      runsByHead,
    });
    gate.use();
    const markReadyCount = () => gate.script.log.filter((l) => l === "markReady").length;
    const openEscalation1050 = (id: string) =>
      listHumanActionsForIssue(id).find((a) => a.actionType === "policy_escalation" && a.status === "open")!;

    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, handoff1050(H1));
    await complete(issueId, { kind: "verdict", result: okReview("changes_requested") });
    assert.equal(markReadyCount(), 0, "still draft through review and pre-approval repair");
    assert.equal(gate.script.draft, true);
    assert.deepEqual(gh.mergeCalls(), []);

    // One consolidated repair push H2 (still draft), reviewed and approved.
    gate.script.head = H2;
    gh.setHead(H2);
    await complete(issueId, handoff1050(H2));
    const reviewerH2 = listWorkItemsForIssue(issueId).find((i) => i.status === "pending" && i.kind === "reviewer")!;
    assert.equal((JSON.parse(reviewerH2.payloadJson!) as { inputSha: string }).inputSha, H2);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    // Promotion happens exactly once, at H2; its run never finishes in the
    // first window, so the hold is a timeout — still no merge.
    assert.equal(markReadyCount(), 1);
    assert.equal(gate.script.draft, false);
    assert.deepEqual(gh.mergeCalls(), []);
    assert.equal(getIssue(issueId)!.status, "needs_human");
    assert.equal(JSON.parse(openEscalation1050(issueId).evidenceJson!).readyCi.kind, "ci_unavailable");

    // retry_merge resumes the same head's wait (same exclusion set, no
    // second promotion) and the run is red: ci_failed, still no merge.
    runsByHead[H2] = [[run1050(201, "failure")]];
    let resolved = await resolveHumanActionAndAdvanceAsync(openEscalation1050(issueId).id, "op", "retry_merge");
    assert.equal(resolved.ok, true);
    assert.equal(markReadyCount(), 1, "recovery never promotes twice");
    assert.deepEqual(gh.mergeCalls(), []);
    assert.equal(JSON.parse(openEscalation1050(issueId).evidenceJson!).readyCi.kind, "ci_failed");

    // One consolidated repair push H3 onto the ready PR; renewed approval
    // and exact-head green CI are required before H3 may merge.
    resolved = await resolveHumanActionAndAdvanceAsync(openEscalation1050(issueId).id, "op", "repair");
    assert.equal(resolved.ok, true);
    gate.script.head = H3;
    gh.setHead(H3);
    await complete(issueId, handoff1050(H3));
    assert.deepEqual(gh.mergeCalls(), [], "no merge before approved green H3");
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    assert.deepEqual(gh.mergeCalls(), [`pr merge 42 --squash --match-head-commit ${H3}`]);
    assert.equal(getIssue(issueId)!.status, "done");
    assert.equal(markReadyCount(), 1, "one promotion total across the whole sequence");
    assert.ok(!gh.calls().some((c) => c.includes("undo")), "never gh pr ready --undo");
    const promoted = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "auto_merge.ready_promoted");
    assert.equal(promoted.length, 1);
    assert.deepEqual(JSON.parse(promoted[0]!.payloadJson!), { headSha: H2, prNumber: 42, preRunIds: [102] });
  } finally {
    gh.restore();
  }
});

test("one CI per PR: unreadable approved head fails closed at the merge site — zero merges despite a green gate", async () => {
  // Repair round 2, finding 1: the scripted gate proves green CI + ancestry,
  // but the approved head SHA does not resolve in the real clone, so the
  // merge-site re-check cannot prove latest-base ancestry and must hold.
  const FAKE = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
  const gh = installStubGh(FAKE);
  try {
    const gate = makeGate1050({
      head: FAKE,
      draft: false,
      runsByHead: { [FAKE]: [[run1050(80, "success")]] },
    });
    gate.use();
    const issueId = newIssue({ autoMerge: true });
    startWorkflow(issueId);
    await complete(issueId, handoff1050(FAKE));
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    assert.deepEqual(gh.mergeCalls(), [], "unknown ancestry never reaches the merge adapter");
    assert.equal(gh.state(), "OPEN");
    assert.equal(getIssue(issueId)!.status, "needs_human");
    assert.match(getIssue(issueId)!.currentIntent ?? "", /cannot verify/);
    assert.match(getIssue(issueId)!.currentIntent ?? "", /ancestor of approved head/);
    assert.match(getIssue(issueId)!.currentIntent ?? "", /unreadable in this clone/);
    assert.equal(eventsOfType(issueId, "issue.completed").length, 0);
  } finally {
    gh.restore();
  }
});

test("one CI per PR: spent sync budget survives retry_merge resolution; a later merge conflict holds needs_human with no repair queue or push", async () => {
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  const B = handoff.headSha;
  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  const gh = installStubGh(B);
  try {
    const landing = { tip: baseMovedSha, second: false };
    const runsByHead: Record<string, Run1050[][]> = {};
    const gate = makeGate1050({
      head: B,
      draft: true,
      runsByHead,
      ancestryByHead: (head) => ({
        tip: landing.tip,
        ancestor: head === B ? false : !landing.second,
      }),
    });
    gate.use();
    const tip1050 = () => execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
    const openEscalation1050 = (id: string) =>
      listHumanActionsForIssue(id).find((a) => a.actionType === "policy_escalation" && a.status === "open")!;
    const rereviewSyncs1050 = (id: string) =>
      listWorkflowEventsForIssue(id).filter(
        (e) =>
          e.type === "auto_merge.conflict_sync" &&
          (JSON.parse(e.payloadJson!) as { outcome?: string }).outcome === "rereview_queued"
      ).length;

    // First landing: one sync + one pinned re-review (budget spent 1 of 1).
    const issueId = newIssue({ autoMerge: true, repo: local });
    startWorkflow(issueId);
    await complete(issueId, handoff);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    const syncedSha = tip1050();
    assert.notEqual(syncedSha, B);
    assert.equal(rereviewSyncs1050(issueId), 1);

    // Second landing: approving the synced head hits the spent budget.
    // D edits the PR's own file, so it conflicts: past the one update only a
    // clean landing re-syncs, and a conflicting one still holds with no push.
    fs.writeFileSync(path.join(origin, "shared.txt"), "line1\nbase change\n");
    execFileSync("git", ["add", "."], { cwd: origin });
    execFileSync("git", ["commit", "-m", "D second landing (conflicts)"], { cwd: origin });
    landing.tip = execFileSync("git", ["rev-parse", "HEAD"], { cwd: origin, encoding: "utf8" }).trim();
    landing.second = true;
    gate.script.head = syncedSha;
    gh.setHead(syncedSha);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });
    assert.equal(getIssue(issueId)!.status, "needs_human");
    assert.match(getIssue(issueId)!.currentIntent ?? "", /already used 1 of 1/);

    // Finding 2: resolving the hold (retry_merge writes human_action.resolved)
    // must NOT refund the budget — re-entry holds again at 1 of 1, no push.
    let resolved = await resolveHumanActionAndAdvanceAsync(openEscalation1050(issueId).id, "op", "retry_merge");
    assert.equal(resolved.ok, true);
    assert.equal(getIssue(issueId)!.status, "needs_human");
    assert.match(getIssue(issueId)!.currentIntent ?? "", /already used 1 of 1 post-approval base sync/);
    assert.equal(tip1050(), syncedSha, "the resolution did not refund the budget into a second sync");
    assert.equal(rereviewSyncs1050(issueId), 1);
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
      1,
      "one stable hold, no duplicate escalation"
    );

    // Finding 3: with ancestry green again, a not-mergeable failure reaches the
    // merge-conflict sync — the spent budget holds needs_human instead of
    // queueing a conflict-repair round or pushing a second update.
    landing.second = false;
    runsByHead[syncedSha] = [[run1050(901, "success")]];
    setMergePrForTests(async () => ({ ok: false, reason: "Pull request is not mergeable: conflicts with base" }));
    resolved = await resolveHumanActionAndAdvanceAsync(openEscalation1050(issueId).id, "op", "retry_merge");
    assert.equal(resolved.ok, true);
    assert.equal(getIssue(issueId)!.status, "needs_human");
    assert.match(getIssue(issueId)!.currentIntent ?? "", /already used 1 of 1 post-approval base sync/);
    assert.equal(tip1050(), syncedSha, "no push from the spent-budget conflict path");
    assert.equal(rereviewSyncs1050(issueId), 1);
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === "auto_merge.conflict_repair_queued").length,
      0,
      "no conflict-repair round queued past the spent budget"
    );
    assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0);
    assert.deepEqual(gh.mergeCalls(), [], "the stub gh never merged");
  } finally {
    gh.restore();
  }
});

test("one CI per PR: failed post-push checks charge the sync budget at push and queue a CI repair; a later conflicting landing still holds 1 of 1 with no second push", async () => {
  const { postApprovalSyncBudget } = await import("./merge-conflict-sync.js");
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  const B = handoff.headSha;
  // Post-push checks on the synced head FAIL: the sync pushes first, then
  // queues the developer CI repair (NOT-1534) — the pushed base update must
  // already be charged by then.
  let checksResult: "success" | "failure" = "failure";
  setConflictSyncGithubForTests({ checksSnapshot: async () => checksResult });
  const gh = installStubGh(B);
  try {
    const landing = { tip: baseMovedSha, second: false };
    const gate = makeGate1050({
      head: B,
      draft: true,
      ancestryByHead: (head) => ({
        tip: landing.tip,
        ancestor: head === B ? false : !landing.second,
      }),
    });
    gate.use();
    const tip1050 = () => execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
    const syncPayloads1050 = (id: string) =>
      listWorkflowEventsForIssue(id)
        .filter((e) => e.type === "auto_merge.conflict_sync")
        .map((e) => JSON.parse(e.payloadJson!) as Record<string, unknown>);

    // First landing (C): the sync pushes the merged head, checks fail, and
    // one developer CI repair is queued (charged) — no human park, and the
    // budget is spent at the push.
    const issueId = newIssue({ autoMerge: true, repo: local });
    startWorkflow(issueId);
    await complete(issueId, handoff);
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    const syncedSha = tip1050();
    assert.notEqual(syncedSha, B, "the base update was pushed before checks failed");
    assert.equal(branchContains(origin, baseMovedSha, "issue-1"), true);
    assert.equal(getIssue(issueId)!.status, "repairing", "failed synced CI goes to the developer, not a human park");
    assert.equal(getIssue(issueId)!.ciAttempts, 1, "the CI repair charged one normal attempt");
    assert.equal(listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length, 0);
    assert.deepEqual(gh.mergeCalls(), []);
    const instanceId = getActiveWorkflowInstance(issueId)!.id;
    assert.deepEqual(
      postApprovalSyncBudget(issueId, instanceId),
      { used: 1, limit: 1, tips: [baseMovedSha] },
      "a pushed base update counts even though post-push checks failed"
    );
    const firstSyncs = syncPayloads1050(issueId);
    assert.equal(firstSyncs.filter((p) => p.outcome === "base_update_pushed").length, 1);
    assert.equal(firstSyncs.filter((p) => p.outcome === "rereview_queued").length, 0, "no re-review was queued yet");
    const pushed = firstSyncs.find((p) => p.outcome === "base_update_pushed")!;
    assert.equal(pushed.baseSha, baseMovedSha);
    assert.equal(pushed.headSha, syncedSha);
    assert.equal(pushed.approvedHeadSha, B);

    // The repair commits a fix beyond the base merge and hands off; the
    // repaired head routes through exactly one re-review — no second sync push.
    checksResult = "success";
    const g1050 = (...args: string[]) => execFileSync("git", args, { cwd: local, encoding: "utf8" }).trim();
    g1050("fetch", "-q", "origin", "issue-1");
    g1050("checkout", "-q", "issue-1");
    g1050("reset", "--hard", "-q", "origin/issue-1");
    fs.writeFileSync(path.join(local, "ci-fix.txt"), "fix\n");
    g1050("add", ".");
    g1050("commit", "-q", "-m", "fix synced CI checks");
    g1050("push", "-q", "origin", "issue-1");
    const repairedSha = g1050("rev-parse", "HEAD");
    g1050("checkout", "-q", "main");
    gate.script.head = repairedSha;
    gh.setHead(repairedSha);
    await complete(issueId, { ...handoff, headSha: repairedSha });
    assert.equal(getIssue(issueId)!.status, "reviewing");
    assertOneReviewerPinnedTo(issueId, repairedSha);
    assert.equal(tip1050(), repairedSha, "the repair push is the only new push");

    // Second landing (D): approving the repaired head must hold at the spent
    // budget BEFORE any push — the failed-checks push already spent it.
    // D edits the PR's own file, so it conflicts: past the one update only a
    // clean landing re-syncs, and a conflicting one still holds with no push.
    fs.writeFileSync(path.join(origin, "shared.txt"), "line1\nbase change\n");
    execFileSync("git", ["add", "."], { cwd: origin });
    execFileSync("git", ["commit", "-m", "D second landing (conflicts)"], { cwd: origin });
    landing.tip = execFileSync("git", ["rev-parse", "HEAD"], { cwd: origin, encoding: "utf8" }).trim();
    landing.second = true;
    await complete(issueId, { kind: "verdict", result: okReview("approved") });

    assert.equal(getIssue(issueId)!.status, "needs_human");
    assert.match(getIssue(issueId)!.currentIntent ?? "", /already used 1 of 1 post-approval base sync/);
    assert.match(getIssue(issueId)!.currentIntent ?? "", /no push was made/);
    assert.equal(tip1050(), repairedSha, "no second automatic base-update push");
    assert.deepEqual(gh.mergeCalls(), []);
    assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, 0, "no duplicate review");
    assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 1, limit: 1, tips: [baseMovedSha] });
    assert.equal(syncPayloads1050(issueId).filter((p) => p.outcome === "base_update_pushed").length, 1);
    assert.equal(syncPayloads1050(issueId).filter((p) => p.outcome === "rereview_queued").length, 0);
  } finally {
    gh.restore();
  }
});

test("one CI per PR: a spent post-approval sync budget binds the base-advanced scan — no sync, no repair, stable sibling", async () => {
  const { scanSiblingsAfterMerge } = await import("./base-advanced-scan.js");
  const { appendWorkflowEvent } = await import("../repository/workflow-events.js");
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-budget", conflict: true }]);
  const mergedId = await parkedMergeIn(local);
  const siblingId = await idleSiblingIn(local, "sib-budget", heads["sib-budget"]!, 99);
  const pendingBefore = listWorkItemsForIssue(siblingId).filter((i) => i.status === "pending").length;

  // The sibling already spent its one post-approval update in this instance
  // (a merge-entry sync pushed a base merge and sent it to re-review).
  const spentTip = landMergedPr();
  appendWorkflowEvent({
    issueId: siblingId,
    workflowInstanceId: getActiveWorkflowInstance(siblingId)!.id,
    workerSessionId: null,
    type: "auto_merge.conflict_sync",
    actorType: "system",
    stage: "final_review",
    round: 1,
    payload: { outcome: "rereview_queued", branch: "sib-budget", baseBranch: "main", baseSha: spentTip },
  });

  const results = await scanSiblingsAfterMerge(getIssue(mergedId)!);
  assert.deepEqual(results, [{ issueId: siblingId, action: "skipped" }]);
  const events = baseAdvancedEvents(siblingId);
  assert.deepEqual(events.map((e) => e.action), ["skipped"]);
  assert.match(String(events[0]!.reason), /post-approval base-sync budget already used 1 of 1/);
  assert.equal(events[0]!.used, 1);
  assert.equal(events[0]!.limit, 1);
  assert.equal(originTip(origin, "sib-budget"), heads["sib-budget"], "the scan pushed nothing");
  assert.equal(getIssue(siblingId)!.status, "reviewing", "the scan changed no stage");
  assert.equal(
    listWorkItemsForIssue(siblingId).filter((i) => i.status === "pending").length,
    pendingBefore,
    "no checks wait or repair round was queued"
  );
  assert.equal(
    syncEvents(siblingId).filter((p) => p.outcome === "synced" || p.outcome === "base_update_pushed").length,
    0,
    "no scan sync ran"
  );
});

test("one CI per PR: scan-first post-approval sync charges the shared budget; a second clean landing is skipped by the scan and re-synced once by finalize", async () => {
  const { scanSiblingsAfterMerge } = await import("./base-advanced-scan.js");
  const { postApprovalSyncBudget } = await import("./merge-conflict-sync.js");
  const { readMergeApproval } = await import("./auto-merge.js");
  const { origin, local, heads, landMergedPr } = initSiblingRepos([{ branch: "sib-first", conflict: false }]);
  const mergedId = await parkedMergeIn(local);
  const siblingHead = heads["sib-first"]!;

  // An auto-merge sibling handed off at its head; the reviewer approves it
  // (approval recorded, auto-merge parked) but the ready gate holds with no
  // fresh run yet — needs_human, approval pinned to the sibling head.
  const siblingId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(siblingId);
  await recordDealerPush(siblingId, "sib-first", siblingHead);
  await complete(siblingId, { ...cleanHandoff, branch: "sib-first", headSha: siblingHead, prNumber: 98, prUrl: "https://gh/pr/98" });
  const instanceId = getActiveWorkflowInstance(siblingId)!.id;
  const gh = installStubGh(siblingHead);
  try {
    const landing = { tip: "base-tip", ancestor: true };
    const gate = makeGate1050({
      head: siblingHead,
      draft: false,
      runsByHead: { [siblingHead]: [[]] },
      ancestryByHead: () => landing,
    });
    gate.use();
    await complete(siblingId, { kind: "verdict", result: okReview("approved") });
    assert.equal(getIssue(siblingId)!.status, "needs_human", "gate held: no fresh CI run");
    assert.equal(readMergeApproval(siblingId, instanceId)?.headSha, siblingHead);
    assert.deepEqual(gh.mergeCalls(), []);

    // First landing: the scan (fake conflict probe, clean merge) pushes the
    // base update onto the approved sibling — and that push spends the one
    // post-approval update, exactly like a merge-entry push would.
    setBaseAdvancedProbeForTests(async () => ({ state: "conflict", files: ["shared.txt"] }) as never);
    const tip1 = landMergedPr();
    const first = await scanSiblingsAfterMerge(getIssue(mergedId)!);
    assert.deepEqual(first, [{ issueId: siblingId, action: "synced" }]);
    const syncedSha = originTip(origin, "sib-first");
    assert.notEqual(syncedSha, siblingHead);
    assert.deepEqual(postApprovalSyncBudget(siblingId, instanceId), { used: 1, limit: 1, tips: [tip1] });
    const syncedEvents = syncEvents(siblingId).filter((p) => p.outcome === "synced");
    assert.equal(syncedEvents.length, 1);
    assert.equal(syncedEvents[0]!.postApproval, true);
    assert.equal(syncedEvents[0]!.approvedHeadSha, siblingHead);
    assert.equal(syncedEvents[0]!.baseSha, tip1);

    // The pushed head goes through the checks wait + re-review.
    await complete(siblingId, { ...cleanHandoff, branch: "sib-first", headSha: syncedSha, prNumber: 98, prUrl: "https://gh/pr/98" });
    assert.equal(getIssue(siblingId)!.status, "reviewing");

    // Second landing: the scan holds at the spent budget — no sync, no repair.
    // The re-review's own finalize meets base_stale with the one update spent
    // by the scan; the landing merges cleanly, so it takes one clean re-sync
    // (charged on the same shared budget) and a pinned re-review — no hold.
    const tip2 = landMergedPr();
    const second = await scanSiblingsAfterMerge(getIssue(mergedId)!);
    assert.deepEqual(second, [{ issueId: siblingId, action: "skipped" }]);
    assert.equal(originTip(origin, "sib-first"), syncedSha, "the scan pushed nothing past the spent budget");

    gh.setHead(syncedSha);
    gate.script.head = syncedSha;
    landing.tip = tip2;
    landing.ancestor = false;
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    await complete(siblingId, { kind: "verdict", result: okReview("approved") });
    assert.equal(getIssue(siblingId)!.status, "reviewing", getIssue(siblingId)!.currentIntent ?? "");
    const resynced = originTip(origin, "sib-first");
    assert.notEqual(resynced, syncedSha, "finalize re-synced the clean landing");
    assertOneReviewerPinnedTo(siblingId, resynced);
    assert.equal(listHumanActionsForIssue(siblingId).filter((a) => a.status === "open").length, 0);
    assert.deepEqual(gh.mergeCalls(), []);
    assert.deepEqual(postApprovalSyncBudget(siblingId, instanceId), { used: 2, limit: 1, tips: [tip1, tip2] });
    assert.equal(
      syncEvents(siblingId).filter((p) => p.outcome === "base_update_pushed").length,
      1,
      "exactly one merge-entry update ran"
    );
  } finally {
    gh.restore();
  }
});

// ---------------------------------------------------------------------------
// NOT-1422: finalizeAutoMerge admits distinct issues FIFO per canonical
// repository. Helpers are function declarations (hoisted): a
// name-filtered run can start these tests while later top-level code is
// still initializing, ahead of any const arrow defined here.
// ---------------------------------------------------------------------------

function deferred1422<T = void>(): { promise: Promise<T>; resolve: (v: T | PromiseLike<T>) => void } {
  let resolve!: (v: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Drain queued microtasks/immediates without a wall-clock sleep: every
 * already-scheduled finalize step (all simulated, no real IO waits in
 * these gates) settles, while a gate held on a deferred stays held. */
async function flushTurns1422(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

/** Two sibling branches off one main tip editing distant lines of the
 * same file (compatible): pr-a changes line 1, pr-b changes line 5. */
function initCompat1422Repos(): { origin: string; local: string; headA: string; headB: string; baseTip: string } {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1422-origin-"));
  fs.cpSync(siblingOriginTemplate, origin, { recursive: true });
  const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1422-local-"));
  fs.cpSync(siblingLocalTemplate, local, { recursive: true });
  g(local, "remote", "set-url", "origin", origin);
  // Widen the shared file first so the two edits are far-apart hunks
  // (adjacent-line edits would textually conflict, which is not the
  // compatible-sibling scenario this ticket is about).
  fs.writeFileSync(path.join(origin, "shared.txt"), "line1\nline2\nline3\nline4\nline5\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "widen shared");
  g(local, "fetch", "-q", "origin", "main");
  g(local, "reset", "-q", "--hard", "origin/main");
  const baseTip = g(origin, "rev-parse", "main");

  g(local, "checkout", "-q", "-b", "pr-a", "main");
  fs.writeFileSync(path.join(local, "shared.txt"), "line1-A\nline2\nline3\nline4\nline5\n");
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "pr-a feature");
  g(local, "push", "-q", "-u", "origin", "pr-a");
  const headA = g(local, "rev-parse", "HEAD");
  g(local, "checkout", "-q", "main");

  g(local, "checkout", "-q", "-b", "pr-b", "main");
  fs.writeFileSync(path.join(local, "shared.txt"), "line1\nline2\nline3\nline4\nline5-B\n");
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "pr-b feature");
  g(local, "push", "-q", "-u", "origin", "pr-b");
  const headB = g(local, "rev-parse", "HEAD");
  g(local, "checkout", "-q", "main");

  return { origin, local, headA, headB, baseTip };
}

test("NOT-1422: same-repo siblings finalize FIFO one at a time (A held in CI, B then C wait, unrelated repo proceeds, queue releases on error)", async () => {
  const { finalizeAutoMerge, isAutoMergeInFlight } = await import("./auto-merge.js");
  const repo2 = initFixtureRepo();
  const calls: string[] = [];
  const labelByNumber = new Map([
    [101, "A"],
    [102, "B"],
    [103, "C"],
    [201, "D"],
  ]);
  const aEntered = deferred1422();
  const releaseA = deferred1422();

  async function parkOne(repo: string, prNumber: number, headSha: string): Promise<string> {
    const issueId = newIssue({ autoMerge: true, repo });
    startWorkflow(issueId);
    await complete(issueId, { ...cleanHandoff, headSha, prNumber, prUrl: `https://gh/pr/${prNumber}` });
    await parkForAutoMerge(issueId);
    assert.equal(getIssue(issueId)!.prNumber, prNumber);
    return issueId;
  }
  const idA = await parkOne(fixtureRepo, 101, "head-a");
  const idB = await parkOne(fixtureRepo, 102, "head-b");
  const idC = await parkOne(fixtureRepo, 103, "head-c");
  const idD = await parkOne(repo2, 201, "head-d");

  setReadyCiGateForTests(async (opts) => {
    const label = labelByNumber.get(opts.number!)!;
    calls.push(`gate:${label}`);
    if (label === "A") {
      aEntered.resolve();
      await releaseA.promise;
    }
    return { kind: "proceed", headSha: opts.expectedHeadSha, waited: false, baseSha: null };
  });
  setMergePrForTests(async (opts) => {
    const label = labelByNumber.get(opts.number)!;
    calls.push(`merge:${label}`);
    if (label === "B") throw new Error("boom B merge");
    return { ok: true };
  });

  const pA = finalizeAutoMerge(idA);
  await aEntered.promise;
  const pB = finalizeAutoMerge(idB);
  const pC = finalizeAutoMerge(idC);
  const pD = finalizeAutoMerge(idD);
  const bRejected = assert.rejects(pB, /boom B merge/);
  await flushTurns1422();

  // Capture the held-window state, then release A before asserting — a
  // failed assertion must never strand A's held finalize (and its
  // host-awake hold) with the process waiting on it.
  const bAgain = finalizeAutoMerge(idB);
  const bInflightWhileHeld = isAutoMergeInFlight(idB);
  const cInflightWhileHeld = isAutoMergeInFlight(idC);
  const dResult = await pD;
  const callsWhileHeld = [...calls];
  releaseA.resolve();

  assert.equal(bAgain, pB, "same-issue promise reuse while queued");
  assert.equal(bInflightWhileHeld, true, "queued B reports in-flight");
  assert.equal(cInflightWhileHeld, true, "queued C reports in-flight");
  assert.equal(dResult.issueStatus, "done", "unrelated repo proceeds while A is held");
  assert.deepEqual(
    callsWhileHeld,
    ["gate:A", "gate:D", "merge:D"],
    "no sibling gate/merge may start before the previous same-repo merge finishes"
  );

  assert.equal((await pA).issueStatus, "done");
  await bRejected;
  assert.equal((await pC).issueStatus, "done", "C is admitted after B's error exit releases the queue");
  assert.equal(isAutoMergeInFlight(idB), false, "B's in-flight entry releases on error");
  assert.deepEqual(
    calls,
    ["gate:A", "gate:D", "merge:D", "merge:A", "gate:B", "merge:B", "gate:C", "merge:C"],
    "same-repo gate→merge work runs strictly A, then B, then C; D overlapped independently"
  );
  assert.equal(getIssue(idA)!.status, "done");
  assert.equal(getIssue(idC)!.status, "done");
  assert.equal(getIssue(idD)!.status, "done");
});

test("NOT-1422: two approved siblings on one file from one main tip land in order — B syncs to A's tip, CI checks the synced head, both edits on main", async () => {
  const { finalizeAutoMerge, isAutoMergeInFlight } = await import("./auto-merge.js");
  const { createOperatorRound, updateOperatorRound } = await import("../repository/operator-rounds.js");
  const { postApprovalSyncBudget } = await import("./merge-conflict-sync.js");
  const { origin, local, headA, headB, baseTip } = initCompat1422Repos();
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  // B first (operator-validated on the old tip, as in NOT-1323), then A.
  const idB = newIssue({ autoMerge: true, repo: local });
  startWorkflow(idB);
  await complete(idB, { ...cleanHandoff, branch: "pr-b", headSha: headB, prNumber: 43, prUrl: "https://gh/pr/43" });
  await recordDealerPush(idB, "pr-b", headB);
  await parkForAutoMerge(idB);
  const instanceB = getActiveWorkflowInstance(idB)!.id;
  createOperatorRound({
    issueId: idB,
    workflowInstanceId: instanceB,
    trigger: "changes_requested",
    findings: [],
    startHeadSha: headB,
  });
  updateOperatorRound(idB, { outcome: "awaiting_merge", validatedHeadSha: headB });

  const idA = newIssue({ autoMerge: true, repo: local });
  startWorkflow(idA);
  await complete(idA, { ...cleanHandoff, branch: "pr-a", headSha: headA, prNumber: 42, prUrl: "https://gh/pr/42" });
  await parkForAutoMerge(idA);
  const instanceA = getActiveWorkflowInstance(idA)!.id;

  const calls: string[] = [];
  const checksHeads: Array<string | undefined> = [];
  let landedTip = "";
  const aEntered = deferred1422();
  const releaseA = deferred1422();
  setReadyCiGateForTests(async (opts) => {
    if (opts.number === 42) {
      calls.push("gate:A");
      aEntered.resolve();
      await releaseA.promise;
      return { kind: "proceed", headSha: opts.expectedHeadSha, waited: false, baseSha: baseTip };
    }
    calls.push("gate:B");
    const tip = originTip(origin, "main");
    if (opts.expectedHeadSha === headB && tip !== baseTip) {
      return {
        kind: "base_stale",
        reason: `Latest main tip ${tip} is not an ancestor of approved head ${headB} (stale base)`,
        headSha: headB,
        baseSha: tip,
      };
    }
    return { kind: "proceed", headSha: opts.expectedHeadSha, waited: false, baseSha: tip };
  });
  setConflictSyncGithubForTests({
    checksSnapshot: async (opts) => {
      checksHeads.push(opts.expectedHeadSha);
      return "success";
    },
  });
  // Simulated GitHub merge: land the PR branch on origin/main in the
  // origin clone, exactly once per call, pinned to the expected head.
  setMergePrForTests(async (opts) => {
    if (opts.number === 42) {
      calls.push("merge:A");
      assert.equal(opts.expectedHeadSha, headA);
      g(origin, "merge", "-q", "--no-edit", "pr-a");
      landedTip = g(origin, "rev-parse", "main");
      return { ok: true };
    }
    calls.push("merge:B");
    assert.equal(opts.expectedHeadSha, originTip(origin, "pr-b"), "B merges its synced head");
    g(origin, "merge", "-q", "--no-edit", "pr-b");
    return { ok: true };
  });

  const pA = finalizeAutoMerge(idA);
  await aEntered.promise;
  const pB = finalizeAutoMerge(idB);
  await flushTurns1422();

  // Capture held-window state, then release before asserting (see the
  // FIFO test above: never strand A's held finalize on a failed assert).
  const callsWhileHeld = [...calls];
  const bInflightWhileHeld = isAutoMergeInFlight(idB);
  const budgetBWhileHeld = postApprovalSyncBudget(idB, instanceB);
  const mainWhileHeld = originTip(origin, "main");
  releaseA.resolve();

  assert.deepEqual(callsWhileHeld, ["gate:A"], "B must not reach its gate (base work) while A is held");
  assert.equal(bInflightWhileHeld, true);
  assert.deepEqual(budgetBWhileHeld, { used: 0, limit: 1, tips: [] });
  assert.equal(mainWhileHeld, baseTip, "nothing landed while A is held");

  const [rA, rB] = await Promise.all([pA, pB]);
  await settleBaseAdvancedScansForTests();

  const syncedSha = originTip(origin, "pr-b");
  assert.equal(rA.issueStatus, "done");
  assert.equal(rB.issueStatus, "done", "both siblings land without a stale-base hold");
  assert.equal(getIssue(idA)!.status, "done");
  assert.equal(getIssue(idB)!.status, "done");
  assert.equal(listHumanActionsForIssue(idA).filter((a) => a.status === "open").length, 0);
  assert.equal(
    listHumanActionsForIssue(idB).filter((a) => a.status === "open").length,
    0,
    "no needs_human stale-base hold for B"
  );
  assert.deepEqual(
    calls,
    ["gate:A", "merge:A", "gate:B", "merge:B"],
    "B's base work starts only after A's merge finishes"
  );
  assert.notEqual(landedTip, baseTip);
  assert.equal(branchContains(origin, landedTip, "pr-b"), true, "B synced onto A's merged tip");
  assert.notEqual(syncedSha, headB);
  assert.deepEqual(checksHeads, [syncedSha], "post-sync CI checks ran on B's synced head");
  assert.deepEqual(
    syncEvents(idB).map((e) => [e.outcome, e.baseSha]),
    [
      ["base_update_pushed", landedTip],
      ["rereview_queued", landedTip],
    ],
    "B's one sync targeted A's tip"
  );
  assert.deepEqual(postApprovalSyncBudget(idB, instanceB), { used: 1, limit: 1, tips: [landedTip] });
  assert.deepEqual(postApprovalSyncBudget(idA, instanceA), { used: 0, limit: 1, tips: [] }, "A spent no sync");
  const finalMain = originTip(origin, "main");
  assert.notEqual(finalMain, landedTip, "B landed on a successive main tip");
  assert.equal(branchContains(origin, landedTip, "main"), true, "final main descends from A's tip");
  assert.equal(branchContains(origin, syncedSha, "main"), true, "final main contains B's synced head");
  assert.equal(
    fs.readFileSync(path.join(origin, "shared.txt"), "utf8"),
    "line1-A\nline2\nline3\nline4\nline5-B\n",
    "final main contains both edits to the same file"
  );
});

test("NOT-1422: queue waiting spends zero sync budget; B's actual sync charges once (independent of A) and exhaustion still holds at the cap", async () => {
  const { finalizeAutoMerge, isAutoMergeInFlight } = await import("./auto-merge.js");
  const { postApprovalSyncBudget } = await import("./merge-conflict-sync.js");
  const { origin, local, headA, headB, baseTip } = initCompat1422Repos();
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  // B first (plain reviewer path: its sync will route to re-review), then A.
  const idB = newIssue({ autoMerge: true, repo: local });
  startWorkflow(idB);
  await complete(idB, { ...cleanHandoff, branch: "pr-b", headSha: headB, prNumber: 43, prUrl: "https://gh/pr/43" });
  await recordDealerPush(idB, "pr-b", headB);
  await parkForAutoMerge(idB);
  const instanceB = getActiveWorkflowInstance(idB)!.id;

  const idA = newIssue({ autoMerge: true, repo: local });
  startWorkflow(idA);
  await complete(idA, { ...cleanHandoff, branch: "pr-a", headSha: headA, prNumber: 42, prUrl: "https://gh/pr/42" });
  await parkForAutoMerge(idA);
  const instanceA = getActiveWorkflowInstance(idA)!.id;

  const calls: string[] = [];
  const checksHeads: Array<string | undefined> = [];
  let landedTip = "";
  const aEntered = deferred1422();
  const releaseA = deferred1422();
  setReadyCiGateForTests(async (opts) => {
    if (opts.number === 42) {
      calls.push("gate:A");
      aEntered.resolve();
      await releaseA.promise;
      return { kind: "proceed", headSha: opts.expectedHeadSha, waited: false, baseSha: baseTip };
    }
    calls.push("gate:B");
    const tip = originTip(origin, "main");
    if (opts.expectedHeadSha === headB) {
      // Against the pre-A tip B is current; against A's landed tip it is stale.
      return tip === baseTip
        ? { kind: "proceed", headSha: headB, waited: false, baseSha: tip }
        : {
            kind: "base_stale",
            reason: `Latest main tip ${tip} is not an ancestor of approved head ${headB} (stale base)`,
            headSha: headB,
            baseSha: tip,
          };
    }
    // The re-approved synced head against the second landing (tip2 below).
    return {
      kind: "base_stale",
      reason: `Latest main tip ${tip} is not an ancestor of approved head ${opts.expectedHeadSha} (stale base)`,
      headSha: opts.expectedHeadSha!,
      baseSha: tip,
    };
  });
  setConflictSyncGithubForTests({
    checksSnapshot: async (opts) => {
      checksHeads.push(opts.expectedHeadSha);
      return "success";
    },
  });
  const mergeNumbers: number[] = [];
  setMergePrForTests(async (opts) => {
    mergeNumbers.push(opts.number);
    if (opts.number === 42) {
      g(origin, "merge", "-q", "--no-edit", "pr-a");
      landedTip = g(origin, "rev-parse", "main");
    }
    return { ok: true };
  });

  const pA = finalizeAutoMerge(idA);
  await aEntered.promise;
  const pB = finalizeAutoMerge(idB);
  await flushTurns1422();

  // Capture held-window state, then release before asserting (see the
  // FIFO test above: never strand A's held finalize on a failed assert).
  const callsWhileHeld = [...calls];
  const bInflightWhileHeld = isAutoMergeInFlight(idB);
  const budgetBWhileHeld = postApprovalSyncBudget(idB, instanceB);
  const budgetAWhileHeld = postApprovalSyncBudget(idA, instanceA);
  const syncEventsBWhileHeld = syncEvents(idB);
  releaseA.resolve();

  assert.deepEqual(callsWhileHeld, ["gate:A"], "B starts no base work while queued");
  assert.equal(bInflightWhileHeld, true);
  assert.deepEqual(
    budgetBWhileHeld,
    { used: 0, limit: 1, tips: [] },
    "waiting behind A spends none of B's sync budget"
  );
  assert.deepEqual(budgetAWhileHeld, { used: 0, limit: 1, tips: [] });
  assert.deepEqual(syncEventsBWhileHeld, [], "no sync ran for B while queued");

  assert.equal((await pA).issueStatus, "done");
  const bResult = await pB;
  await settleBaseAdvancedScansForTests();

  // B's one actual sync (onto A's tip) charged its budget exactly once;
  // A's budget is untouched — the budgets are per-issue independent.
  const syncedSha = originTip(origin, "pr-b");
  assert.notEqual(syncedSha, headB);
  assert.equal(bResult.issueStatus, "reviewing", "non-operator sync routes the synced head to re-review");
  assert.equal(getIssue(idB)!.status, "reviewing");
  assert.equal(getIssue(idB)!.headSha, syncedSha);
  assert.deepEqual(checksHeads, [syncedSha], "post-sync CI checks ran on B's synced head");
  assert.deepEqual(postApprovalSyncBudget(idB, instanceB), { used: 1, limit: 1, tips: [landedTip] });
  assert.deepEqual(postApprovalSyncBudget(idA, instanceA), { used: 0, limit: 1, tips: [] });
  assert.equal(branchContains(origin, landedTip, "pr-b"), true);

  // Exhaustion at the existing cap: a second landing that conflicts with B
  // (it edits B's line) while the synced head awaits its merge holds
  // needs_human BEFORE any second push — past the one update only a clean
  // landing may re-sync.
  const sharedNow = fs.readFileSync(path.join(origin, "shared.txt"), "utf8");
  fs.writeFileSync(path.join(origin, "shared.txt"), sharedNow.replace("line5\n", "line5-landed\n"));
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "second landing (conflicts with B)");
  const tip2 = g(origin, "rev-parse", "main");
  await complete(idB, { kind: "verdict", result: okReview("approved") });

  assert.equal(getIssue(idB)!.status, "needs_human");
  assert.match(getIssue(idB)!.currentIntent ?? "", /already used 1 of 1 post-approval base sync/);
  assert.match(getIssue(idB)!.currentIntent ?? "", /no push was made/);
  assert.equal(originTip(origin, "pr-b"), syncedSha, "exhaustion: no second sync push");
  assert.deepEqual(postApprovalSyncBudget(idB, instanceB), { used: 1, limit: 1, tips: [landedTip] });
  assert.notEqual(tip2, landedTip);
  assert.equal(
    syncEvents(idB).filter((p) => p.outcome === "base_update_pushed").length,
    1,
    "exactly one charged sync push ever ran for B"
  );
  assert.equal(listWorkItemsForIssue(idB).filter((i) => i.status === "pending").length, 0, "no repair/re-review queued past the cap");
  assert.deepEqual(mergeNumbers, [42], "only A's merge adapter call ran; B never merged on a stale approval");
});

// ---------------------------------------------------------------------------
// NOT-1543: speculative merge batches through the production per-repo
// finalize queue. Real git integration builds (merge-tree/commit-tree in
// the fixture clone), the real ready gate (fake gh boundary only: PR
// views/runs; ancestry and tree equivalence computed by real git), the
// real finalize + landing-tree checks, and a fake merge adapter that
// lands on the fixture origin exactly like GitHub would. The only
// replaced remote step is the scratch stack CI run itself (the seam
// receives the real scratch head the production build produced).
//
//   Phase 1 (throughput): three disjoint approved PRs submitted
//     back-to-back land with ONE stack CI evaluation, no sync push to
//     any member branch, and no post-sync checks polls — versus the
//     serial baseline where each successor pays a base sync + CI cycle.
//   Phase 2 (overlap): two PRs rewriting the same line conflict in the
//     integration build; the conflicting member is isolated to its own
//     serial repair path, never merges on the failed stack, and merges
//     only after a fresh repair + approval pass.
//   Phase 3 (red): a disjoint-files member whose stack checks fail is
//     isolated by bisect; the rebuilt stack without it lands, its own
//     serial sync queues its own CI repair (charged to it alone), and
//     it merges only after a fresh green pass.
test("NOT-1543: speculative batch — one stack CI for disjoint PRs; overlapping and red PRs isolated to their own repair, merging only after a fresh pass", async () => {
  const { finalizeAutoMerge, recordMergeApproval } = await import("./auto-merge.js");
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  let nextPr = 900;

  async function reset1543(): Promise<void> {
    await settleBaseAdvancedScansForTests();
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
    clearFinalizeInflightForTests();
    setMergePrForTests(null);
    setReadyCiGateForTests(null);
    setSpeculativeStackCiForTests1543?.(null);
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }

  async function parkPr(
    local: string,
    branch: string,
    headSha: string
  ): Promise<{ issueId: string; prNumber: number }> {
    const prNumber = ++nextPr;
    const issueId = newIssue({ autoMerge: true, repo: local });
    startWorkflow(issueId);
    // Hold back other issues' queued items so the handoff claim leases
    // this issue's item (the idleSiblingIn pattern above).
    const held = getDb()
      .prepare("SELECT id, available_at FROM work_items WHERE issue_id != ? AND status = 'pending'")
      .all(issueId) as Array<{ id: string; available_at: string }>;
    const setAvailable = getDb().prepare("UPDATE work_items SET available_at = ? WHERE id = ?");
    for (const h of held) setAvailable.run("9999-01-01T00:00:00.000Z", h.id);
    try {
      await complete(issueId, { ...cleanHandoff, branch, headSha, prNumber, prUrl: `https://gh/pr/${prNumber}` });
    } finally {
      for (const h of held) setAvailable.run(h.available_at, h.id);
    }
    await parkForAutoMerge(issueId);
    assert.equal(getIssue(issueId)!.status, "final_review");
    return { issueId, prNumber };
  }

  /** Real ready gate over a fake gh boundary: ancestry and tree
   * equivalence are computed by real git in the fixture clone; the
   * live base tip is the fixture origin's main. */
  function installGate1543(origin: string, headByNumber: Map<number, string>): void {
    let clock = 0;
    const draftsByHead = new Set<string>(headByNumber.values());
    const gh: ReadyCiGh967 = {
      async viewPr({ number }) {
        const headSha = headByNumber.get(number)!;
        return { isDraft: draftsByHead.has(headSha), headSha, state: "OPEN", baseRefName: "main" };
      },
      async markReady({ number }) {
        draftsByHead.delete(headByNumber.get(number)!);
      },
      async listRunsForHead({ headSha }) {
        if (draftsByHead.has(headSha)) return [];
        return [run1050(1, "success")];
      },
      async listJobsForRun() {
        return [];
      },
      async readyWorkflows() {
        return [{ name: "CI", pathFiltered: false }];
      },
      async latestBaseTip({ cwd }) {
        void cwd;
        return g(origin, "rev-parse", "main");
      },
      async isAncestor({ cwd, ancestor, descendant }) {
        try {
          execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd, encoding: "utf8" });
          return true;
        } catch (err) {
          return (err as { status?: unknown }).status === 1 ? false : null;
        }
      },
      async mergeResultTreeMatchesHead({ cwd, baseSha, headSha }) {
        return mergeTreeMatchesHeadTree1543({ cwd, baseSha, headSha });
      },
    };
    setReadyCiGateForTests((o) =>
      promoteAndAwaitReadyCi967({
        ...o,
        timeoutMs: 60_000,
        intervalMs: 15_000,
        gh,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      })
    );
  }

  /** Fake GitHub merge: lands the branch on origin/main by a real merge
   * commit in the fixture origin, then fetches into the local clone. */
  function installMerge1543(
    origin: string,
    branchByNumber: Map<number, string>,
    mergeCalls: Array<{ number: number; expectedHeadSha: string }>
  ): void {
    setMergePrForTests(async ({ cwd, number, expectedHeadSha }) => {
      mergeCalls.push({ number, expectedHeadSha });
      const branch = branchByNumber.get(number)!;
      g(origin, "checkout", "-q", "main");
      g(origin, "merge", "-q", "--no-ff", "-m", `Merge pull request #${number}`, branch);
      g(cwd, "fetch", "-q", "origin");
      return { ok: true };
    });
  }

  /** Re-approve the issue's current branch tip after a repair round:
   * park it again and record a fresh approval for the repaired head. */
  async function freshApprove1543(issueId: string, headSha: string): Promise<void> {
    await parkForAutoMerge(issueId);
    recordMergeApproval({
      issueId,
      workflowInstanceId: getActiveWorkflowInstance(issueId)!.id,
      headSha,
      source: "reviewer",
      stage: "final_review",
      round: getIssue(issueId)!.currentRound,
    });
  }

  // ---- Phase 1: disjoint PRs land on one stack CI cycle ---------------
  {
    const { origin, local, heads } = initSiblingRepos([
      { branch: "pr-a", conflict: false },
      { branch: "pr-b", conflict: false },
      { branch: "pr-c", conflict: false },
    ]);
    const a = await parkPr(local, "pr-a", heads["pr-a"]!);
    const b = await parkPr(local, "pr-b", heads["pr-b"]!);
    const c = await parkPr(local, "pr-c", heads["pr-c"]!);
    const headByNumber = new Map([
      [a.prNumber, heads["pr-a"]!],
      [b.prNumber, heads["pr-b"]!],
      [c.prNumber, heads["pr-c"]!],
    ]);
    const branchByNumber = new Map([
      [a.prNumber, "pr-a"],
      [b.prNumber, "pr-b"],
      [c.prNumber, "pr-c"],
    ]);
    installGate1543(origin, headByNumber);
    const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
    installMerge1543(origin, branchByNumber, mergeCalls);

    const syncPushes: string[][] = [];
    setConflictSyncGitExecForTests(async (args, opts) => {
      if (args[0] === "push") syncPushes.push(args);
      return defaultSyncGitExec(args, opts);
    });
    let syncPolls = 0;
    setConflictSyncGithubForTests({
      checksSnapshot: async () => {
        syncPolls += 1;
        return "success";
      },
    });

    const stackCalls: Array<{ members: string[]; files: string[] }> = [];
    setSpeculativeStackCiForTests1543?.(async ({ cwd, scratchSha, memberIssueIds }) => {
      const files = g(cwd, "ls-tree", "--name-only", scratchSha).split("\n");
      stackCalls.push({ members: [...memberIssueIds], files });
      return { verdict: "pass" };
    });

    const results = await Promise.all([
      finalizeAutoMerge(a.issueId),
      finalizeAutoMerge(b.issueId),
      finalizeAutoMerge(c.issueId),
    ]);
    await settleBaseAdvancedScansForTests();

    assert.deepEqual(
      results.map((r) => r.issueStatus),
      ["done", "done", "done"],
      "all three disjoint approved PRs merged in one batch"
    );
    assert.equal(stackCalls.length, 1, "exactly ONE stack CI evaluation ran for three PRs (serial baseline: three cycles)");
    assert.deepEqual(stackCalls[0]!.members, [a.issueId, b.issueId, c.issueId], "the one evaluation stacked all three in order");
    assert.deepEqual(
      stackCalls[0]!.files.filter((f) => f.startsWith("pr-")),
      ["pr-a.txt", "pr-b.txt", "pr-c.txt"],
      "the scratch head CI ran on really contained all three members' changes"
    );
    assert.deepEqual(
      mergeCalls,
      [
        { number: a.prNumber, expectedHeadSha: heads["pr-a"]! },
        { number: b.prNumber, expectedHeadSha: heads["pr-b"]! },
        { number: c.prNumber, expectedHeadSha: heads["pr-c"]! },
      ],
      "members landed in merge order, each pinned to its original approved head (no branch was ever rewritten)"
    );
    assert.equal(syncPushes.length, 0, "no base-sync push to any member branch during batch landing");
    assert.equal(syncPolls, 0, "no per-member post-sync CI cycle ran");
    for (const branch of ["pr-a", "pr-b", "pr-c"]) {
      assert.equal(originTip(origin, branch), heads[branch]!, `${branch} remote tip is still its approved head`);
    }
    assert.deepEqual(
      g(origin, "ls-tree", "--name-only", "main").split("\n").filter((f) => f.startsWith("pr-")),
      ["pr-a.txt", "pr-b.txt", "pr-c.txt"],
      "origin main carries all three changes"
    );
    await reset1543();
  }

  // ---- Phase 2: textual overlap isolated to its own repair ------------
  {
    const { origin, local, heads } = initSiblingRepos([
      { branch: "pr-a", conflict: false },
      { branch: "pr-b", conflict: true },
      { branch: "pr-c", conflict: true },
    ]);
    const a = await parkPr(local, "pr-a", heads["pr-a"]!);
    const b = await parkPr(local, "pr-b", heads["pr-b"]!);
    const c = await parkPr(local, "pr-c", heads["pr-c"]!);
    const headByNumber = new Map([
      [a.prNumber, heads["pr-a"]!],
      [b.prNumber, heads["pr-b"]!],
      [c.prNumber, heads["pr-c"]!],
    ]);
    const branchByNumber = new Map([
      [a.prNumber, "pr-a"],
      [b.prNumber, "pr-b"],
      [c.prNumber, "pr-c"],
    ]);
    installGate1543(origin, headByNumber);
    const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
    installMerge1543(origin, branchByNumber, mergeCalls);
    setConflictSyncGithubForTests({
      checksSnapshot: async () => "success",
    });

    const stackCalls: string[][] = [];
    setSpeculativeStackCiForTests1543?.(async ({ memberIssueIds }) => {
      stackCalls.push([...memberIssueIds]);
      return { verdict: "pass" };
    });

    const results = await Promise.all([
      finalizeAutoMerge(a.issueId),
      finalizeAutoMerge(b.issueId),
      finalizeAutoMerge(c.issueId),
    ]);
    await settleBaseAdvancedScansForTests();

    assert.deepEqual(
      results.map((r) => r.issueStatus),
      ["done", "done", getIssue(c.issueId)!.status],
      "the two buildable PRs merged on the rebuilt stack"
    );
    assert.notEqual(getIssue(c.issueId)!.status, "done", "conflicting member did not merge on the failed stack");
    assert.deepEqual(
      mergeCalls.map((m) => m.number),
      [a.prNumber, b.prNumber],
      "only the rebuilt stack landed; the conflicting PR was never pinned-merged"
    );
    assert.equal(
      stackCalls.some((s) => s.includes(b.issueId) && s.includes(c.issueId)),
      false,
      "no scratch CI ran on a stack containing both conflicting members (their integration does not build)"
    );
    assert.equal(originTip(origin, "pr-c"), heads["pr-c"]!, "conflicting PR branch was never pushed by the batch");

    // Fresh pass: a developer repair lands on pr-c based on current
    // main, gets a fresh approval, and only then merges (serially).
    const repairDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1543-repair-"));
    execFileSync("git", ["clone", "-q", origin, repairDir]);
    g(repairDir, "config", "user.email", "test@example.com");
    g(repairDir, "config", "user.name", "Test");
    g(repairDir, "checkout", "-q", "main");
    fs.writeFileSync(path.join(repairDir, "shared.txt"), "line1\nresolved change\n");
    g(repairDir, "add", ".");
    g(repairDir, "commit", "-q", "-m", "repair pr-c on current main");
    g(repairDir, "push", "-q", "--force", "origin", "HEAD:pr-c");
    const repairedHead = g(repairDir, "rev-parse", "HEAD");
    g(local, "fetch", "-q", "origin");
    headByNumber.set(c.prNumber, repairedHead);
    await freshApprove1543(c.issueId, repairedHead);

    const fresh = await finalizeAutoMerge(c.issueId);
    assert.equal(fresh.issueStatus, "done", "conflicting member merges after a fresh repair + approval pass");
    assert.deepEqual(
      mergeCalls.map((m) => m.number),
      [a.prNumber, b.prNumber, c.prNumber],
      "fresh landing happened last, in merge order"
    );
    assert.equal(mergeCalls[2]!.expectedHeadSha, repairedHead, "fresh landing pinned to the repaired head");
    await reset1543();
  }

  // ---- Phase 3: red stack checks isolate the failing member ----------
  {
    const { origin, local, heads } = initSiblingRepos([
      { branch: "pr-d", conflict: false },
      { branch: "pr-e", conflict: false },
      { branch: "pr-f", conflict: false },
    ]);
    const d = await parkPr(local, "pr-d", heads["pr-d"]!);
    const e = await parkPr(local, "pr-e", heads["pr-e"]!);
    const f = await parkPr(local, "pr-f", heads["pr-f"]!);
    const headByNumber = new Map([
      [d.prNumber, heads["pr-d"]!],
      [e.prNumber, heads["pr-e"]!],
      [f.prNumber, heads["pr-f"]!],
    ]);
    const branchByNumber = new Map([
      [d.prNumber, "pr-d"],
      [e.prNumber, "pr-e"],
      [f.prNumber, "pr-f"],
    ]);
    installGate1543(origin, headByNumber);
    const mergeCalls: Array<{ number: number; expectedHeadSha: string }> = [];
    installMerge1543(origin, branchByNumber, mergeCalls);

    // The serial sync's own checks poll is the fresh-pass oracle for
    // the isolated member: red while eGreen is false, green after.
    let eGreen = false;
    setConflictSyncGithubForTests({
      checksSnapshot: async (o) => (o.number === e.prNumber && !eGreen ? "failure" : "success"),
    });

    const stackCalls: string[][] = [];
    setSpeculativeStackCiForTests1543?.(async ({ memberIssueIds }) => {
      stackCalls.push([...memberIssueIds]);
      return memberIssueIds.includes(e.issueId) && !eGreen
        ? { verdict: "fail" as const, reason: "stack checks failed" }
        : { verdict: "pass" as const };
    });

    const results = await Promise.all([
      finalizeAutoMerge(d.issueId),
      finalizeAutoMerge(e.issueId),
      finalizeAutoMerge(f.issueId),
    ]);
    await settleBaseAdvancedScansForTests();

    assert.equal(results[0]!.issueStatus, "done", "green prefix landed");
    assert.equal(results[2]!.issueStatus, "done", "dependent landed on the rebuilt e-free stack");
    assert.notEqual(results[1]!.issueStatus, "done", "red member did not merge while red (disjoint files did not prove compatibility)");
    assert.deepEqual(
      mergeCalls.map((m) => m.number),
      [d.prNumber, f.prNumber],
      "the red member was never pinned-merged; blame stayed with the isolated member"
    );
    assert.ok(
      stackCalls.some((s) => s.includes(d.issueId) && s.includes(e.issueId) && s.includes(f.issueId)),
      "the full stack was evaluated first"
    );
    assert.ok(
      stackCalls.some((s) => s.length === 2 && s.includes(d.issueId) && s.includes(f.issueId) && !s.includes(e.issueId)),
      "the rebuilt stack without the red member was evaluated before landing the rest"
    );
    const eSyncEvents = syncEvents(e.issueId);
    assert.ok(
      eSyncEvents.some((ev) => ev.outcome === "post_sync_ci_repair_queued"),
      "the isolated member's own serial sync queued its own CI repair round"
    );
    assert.equal(
      syncEvents(d.issueId).length + syncEvents(f.issueId).length,
      0,
      "no repair was charged to the healthy members"
    );

    // Fresh pass: checks go green, the synced head gets a fresh
    // approval, and the member merges through the normal finalize.
    eGreen = true;
    const syncedHead = originTip(origin, "pr-e");
    assert.notEqual(syncedHead, heads["pr-e"]!, "serial sync pushed e's own synced head (its own path, not the batch)");
    headByNumber.set(e.prNumber, syncedHead);
    await freshApprove1543(e.issueId, syncedHead);
    // The gate's fake draft set still holds the original head; the
    // repaired head is already ready, so listRuns answers success.
    const fresh = await finalizeAutoMerge(e.issueId);
    assert.equal(fresh.issueStatus, "done", "red member merges after a fresh green pass");
    assert.deepEqual(
      mergeCalls.map((m) => m.number),
      [d.prNumber, f.prNumber, e.prNumber],
      "fresh landing pinned to the synced head after the rest"
    );
    await reset1543();
  }
});

// ---------------------------------------------------------------------------
// NOT-1739: one landing lane per repository. Land requests (and operator-
// approved heads) keep their turn when the base advances again after a
// clean sync, bounded by AUTO_MERGE_LANE_RESYNC_LIMIT.

async function poll1739Status(issueId: string, status: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (getIssue(issueId)?.status !== status) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for issue ${issueId} to reach ${status} (now ${getIssue(issueId)?.status})`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** POST one land request through the real route (repair round 3): the
 *  acceptance assertion lives here so a missing route fails on the HTTP
 *  behavior (404 + body), not on a missing module. */
async function postLanding1739(input: {
  repo: string;
  prNumber: number;
  expectedHeadSha: string;
  requestedBy?: string;
}): Promise<{ issueId: string; created: boolean }> {
  const app = Fastify();
  await registerRoutes(app);
  try {
    const res = await app.inject({
      method: "POST",
      url: "/api/landings",
      payload: { ...input, requestedBy: input.requestedBy ?? "op" },
    });
    assert.ok(
      res.statusCode === 200 || res.statusCode === 201,
      `POST /api/landings for PR #${input.prNumber} must be accepted (got ${res.statusCode}: ${res.body})`
    );
    return res.json() as { issueId: string; created: boolean };
  } finally {
    await app.close();
  }
}

/** Poll a real condition (~10ms) with a loud deadline — never a fixed sleep. */
async function poll1739Condition(label: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function git1739(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Commit a disjoint file onto origin/main and return its SHA (a base advance). */
function advanceOrigin1739(origin: string, file: string): string {
  fs.writeFileSync(path.join(origin, file), `${file}\n`);
  execFileSync("git", ["add", "."], { cwd: origin });
  execFileSync("git", ["commit", "-q", "-m", `advance ${file}`], { cwd: origin });
  return git1739(origin, "rev-parse", "HEAD");
}

/**
 * A GitHub-faithful merge fake: refuses (not-mergeable) any head that does
 * not contain the latest origin/main tip, merges pinned otherwise.
 */
function ancestryMerge1739(calls: Array<{ cwd: string; number: number; expectedHeadSha: string }>) {
  return async (opts: { cwd: string; number: number; expectedHeadSha: string }) => {
    calls.push({ ...opts });
    execFileSync("git", ["fetch", "-q", "origin", "main"], { cwd: opts.cwd });
    const tip = git1739(opts.cwd, "rev-parse", "origin/main");
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", tip, opts.expectedHeadSha], { cwd: opts.cwd });
      return { ok: true as const };
    } catch {
      return { ok: false as const, reason: NOT_MERGEABLE };
    }
  };
}

test("NOT-1739: land request syncs a stale base, re-syncs when main advances during the check wait, and merges pinned — no dev/reviewer items", async () => {
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  let advancedSha = "";
  let polls = 0;
  setConflictSyncGithubForTests({
    checksSnapshot: async () => {
      polls++;
      if (!advancedSha) advancedSha = advanceOrigin1739(origin, "advanced.txt");
      return "success";
    },
  });
  const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(ancestryMerge1739(mergeCalls));
  setLandingPrLookupForTests?.(async () => ({
    state: "OPEN",
    headSha: handoff.headSha,
    headRefName: "issue-1",
    baseRefName: "main",
    url: "https://gh/pr/42",
  }));

  const res = await postLanding1739({
    repo: local,
    prNumber: 42,
    expectedHeadSha: handoff.headSha,
    requestedBy: "op",
  });
  assert.equal(res.created, true);
  await poll1739Status(res.issueId, "done");
  await settleBaseAdvancedScansForTests();

  const finalTip = git1739(origin, "rev-parse", "issue-1");
  assert.equal(branchContains(origin, baseMovedSha, "issue-1"), true, "synced head contains the first base move");
  assert.equal(branchContains(origin, advancedSha, "issue-1"), true, "re-synced head contains the base that landed during the wait");
  assert.equal(mergeCalls[0]!.expectedHeadSha, handoff.headSha, "first merge attempt pinned to the vouched head");
  assert.equal(mergeCalls[mergeCalls.length - 1]!.expectedHeadSha, finalTip, "merged pinned to the final re-synced head");
  assert.ok(polls >= 2, `expected a checks wait per sync, saw ${polls} poll(s)`);
  assert.deepEqual(listWorkItemsForIssue(res.issueId), [], "no developer or reviewer work item exists for a landing");
  assert.equal(
    listHumanActionsForIssue(res.issueId).filter((a) => a.status === "open").length,
    0,
    "no human action for a cleanly re-synced landing"
  );
});

test("NOT-1739: operator-approved head re-syncs in the same turn when main advances during the post-sync wait — no human action, no review queued", async () => {
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  const B = handoff.headSha;
  let advancedSha = "";
  setConflictSyncGithubForTests({
    checksSnapshot: async () => {
      if (!advancedSha) advancedSha = advanceOrigin1739(origin, "advanced.txt");
      return "success";
    },
  });
  const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(ancestryMerge1739(mergeCalls));
  const gate = makeGate1050({
    head: B,
    draft: true,
    ancestryByHead: (head) => ({ tip: baseMovedSha, ancestor: head !== B }),
    runsByHead: { [B]: [[run1050(1, "success")]] },
  });
  gate.use();

  const { createOperatorRound, updateOperatorRound } = await import("../repository/operator-rounds.js");
  const { finalizeAutoMerge } = await import("./auto-merge.js");
  const issueId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(issueId);
  await complete(issueId, handoff);
  await parkForAutoMerge(issueId);
  const instanceId = getActiveWorkflowInstance(issueId)!.id;
  const headSha = getIssue(issueId)!.headSha!;
  assert.equal(headSha, B);
  createOperatorRound({ issueId, workflowInstanceId: instanceId, trigger: "changes_requested", findings: [], startHeadSha: B });
  updateOperatorRound(issueId, { outcome: "awaiting_merge", validatedHeadSha: B });

  const result = await finalizeAutoMerge(issueId);
  await settleBaseAdvancedScansForTests();

  assert.equal(result.issueStatus, "done");
  const finalTip = git1739(origin, "rev-parse", "issue-1");
  assert.equal(branchContains(origin, advancedSha, "issue-1"), true, "merged head contains the base that landed during the wait");
  assert.equal(mergeCalls[mergeCalls.length - 1]!.expectedHeadSha, finalTip, "merged pinned to the re-synced head");
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    0,
    "no human action requested"
  );
  assert.equal(
    listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer").length,
    0,
    "no review queued for the clean re-sync"
  );
});

test("NOT-1739: conflicting sync on a land request holds on needs_human naming the files and pushes nothing", async () => {
  const { origin, local, handoff } = initNot310Repos({ conflict: true });
  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(ancestryMerge1739(mergeCalls));
  setLandingPrLookupForTests?.(async () => ({
    state: "OPEN",
    headSha: handoff.headSha,
    headRefName: "issue-1",
    baseRefName: "main",
    url: "https://gh/pr/42",
  }));

  const res = await postLanding1739({
    repo: local,
    prNumber: 42,
    expectedHeadSha: handoff.headSha,
    requestedBy: "op",
  });
  await poll1739Status(res.issueId, "needs_human");

  assert.equal(
    git1739(origin, "rev-parse", "issue-1"),
    handoff.headSha,
    "a conflicting landing sync pushes nothing (origin branch tip unchanged)"
  );
  assert.deepEqual(listWorkItemsForIssue(res.issueId), [], "no repair round queued for a landing");
  const open = listHumanActionsForIssue(res.issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1);
  assert.match(open[0]!.reason, /shared\.txt/);
  const evidence = JSON.parse(open[0]!.evidenceJson!) as Record<string, unknown>;
  assert.deepEqual(evidence.conflictingFiles, ["shared.txt"]);
});

test("NOT-1739: one lane per repository — a landing does no base work behind a waiting finalize on the same repo and lands containing it; another repo proceeds in parallel", async () => {
  const repo1 = initNot310Repos({ conflict: false });
  const { origin: origin1, local: local1, handoff: handoff1 } = repo1;
  // A second PR branch on repo1, cut from the current main tip.
  git1739(local1, "fetch", "-q", "origin", "main");
  git1739(local1, "checkout", "-q", "-b", "land-43", "origin/main");
  fs.writeFileSync(path.join(local1, "land43.txt"), "land43\n");
  git1739(local1, "add", ".");
  git1739(local1, "commit", "-q", "-m", "land-43 feature");
  git1739(local1, "push", "-q", "-u", "origin", "land-43");
  const head43 = git1739(local1, "rev-parse", "HEAD");
  git1739(local1, "checkout", "-q", "main");

  const repo2 = initNot310Repos({ conflict: false });
  const { local: local2, handoff: handoff2 } = repo2;

  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  let release!: () => void;
  const blocked = new Promise<void>((r) => {
    release = r;
  });
  let landedSha1 = "";
  setMergePrForTests(async (opts) => {
    mergeCalls.push({ ...opts });
    if (opts.number === 42) {
      await blocked;
      landedSha1 = advanceOrigin1739(origin1, "merged42.txt");
      return { ok: true as const };
    }
    execFileSync("git", ["fetch", "-q", "origin", "main"], { cwd: opts.cwd });
    const tip = git1739(opts.cwd, "rev-parse", "origin/main");
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", tip, opts.expectedHeadSha], { cwd: opts.cwd });
      return { ok: true as const };
    } catch {
      return { ok: false as const, reason: NOT_MERGEABLE };
    }
  });
  setLandingPrLookupForTests?.(async ({ cwd, prNumber }) => {
    if (cwd === local2) {
      return { state: "OPEN", headSha: handoff2.headSha, headRefName: "issue-1", baseRefName: "main", url: "https://gh/pr/44" };
    }
    assert.equal(prNumber, 43);
    return { state: "OPEN", headSha: head43, headRefName: "land-43", baseRefName: "main", url: "https://gh/pr/43" };
  });

  const { finalizeAutoMerge } = await import("./auto-merge.js");

  const firstId = newIssue({ autoMerge: true, repo: local1 });
  startWorkflow(firstId);
  await complete(firstId, handoff1);
  await parkForAutoMerge(firstId);
  const firstPromise = finalizeAutoMerge(firstId);
  const enteredDeadline = Date.now() + 10_000;
  while (!mergeCalls.some((m) => m.number === 42)) {
    if (Date.now() > enteredDeadline) assert.fail("first finalize never reached its merge attempt");
    await new Promise((r) => setTimeout(r, 10));
  }

  try {
    // A different repository lands in parallel while repo1's lane is busy.
    const land2 = await postLanding1739({
      repo: local2,
      prNumber: 44,
      expectedHeadSha: handoff2.headSha,
      requestedBy: "op",
    });
    await poll1739Status(land2.issueId, "done");
    assert.equal(getIssue(firstId)!.status, "final_review", "repo1 finalize still waiting while repo2 landed");

    // Same-repo landing: registered behind the first finalize, no base work yet.
    const tip43Before = git1739(origin1, "rev-parse", "land-43");
    const land43 = await postLanding1739({
      repo: local1,
      prNumber: 43,
      expectedHeadSha: head43,
      requestedBy: "op",
    });
    assert.equal(land43.created, true);
    // Condition-based negative proof (no fixed window): poll until the
    // landing's finalize is observably registered and WAITING behind the
    // first finalize on repo1's queue — registration is the real condition
    // that gives its finalize every chance short of the first releasing.
    // While it waits there, it must have done no base work at all.
    await poll1739Condition("landing finalize queued behind the first", () =>
      waitingFinalizeIssueIdsForTests().includes(land43.issueId)
    );
    assert.equal(git1739(origin1, "rev-parse", "land-43"), tip43Before, "landing did base work behind the waiting finalize");
    assert.equal(getIssue(land43.issueId)!.status, "final_review");
    assert.ok(!mergeCalls.some((m) => m.number === 43), "landing attempted a merge behind the waiting finalize");

    release();
    const first = await firstPromise;
    assert.equal(first.issueStatus, "done");
    await poll1739Status(land43.issueId, "done");
    assert.equal(branchContains(origin1, landedSha1, "land-43"), true, "landing head contains the first merge");
    await settleBaseAdvancedScansForTests();
  } finally {
    release();
  }
});

test("NOT-1739: bound — stops after the AUTO_MERGE_LANE_RESYNC_LIMIT syncs (3 unset/invalid, 1 when set to 1), holds listing every landed base SHA, pushes nothing more", async () => {
  async function scenario(envValue: string | undefined, expectedSyncs: number) {
    const { origin, local, handoff } = initNot310Repos({ conflict: false });
    const advShas: string[] = [];
    let polls = 0;
    setConflictSyncGithubForTests({
      checksSnapshot: async () => {
        polls++;
        advShas.push(advanceOrigin1739(origin, `adv-${polls}.txt`));
        return "success";
      },
    });
    const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
    setMergePrForTests(ancestryMerge1739(mergeCalls));
    setLandingPrLookupForTests?.(async () => ({
      state: "OPEN",
      headSha: handoff.headSha,
      headRefName: "issue-1",
      baseRefName: "main",
      url: "https://gh/pr/42",
    }));
    const prev = process.env.AUTO_MERGE_LANE_RESYNC_LIMIT;
    if (envValue === undefined) delete process.env.AUTO_MERGE_LANE_RESYNC_LIMIT;
    else process.env.AUTO_MERGE_LANE_RESYNC_LIMIT = envValue;
    try {
      const res = await postLanding1739({
        repo: local,
        prNumber: 42,
        expectedHeadSha: handoff.headSha,
        requestedBy: "op",
      });
      await poll1739Status(res.issueId, "needs_human");
      await settleBaseAdvancedScansForTests();
      assert.equal(polls, expectedSyncs, `env=${envValue ?? "unset"}: one checks wait per pushed sync`);
      assert.equal(advShas.length, expectedSyncs);
      const intent = getIssue(res.issueId)!.currentIntent ?? "";
      for (const sha of advShas) {
        assert.ok(intent.includes(sha), `hold reason lists landed base commit ${sha}: ${intent}`);
      }
      const tipAtHold = git1739(origin, "rev-parse", "issue-1");
      // Nothing more is pushed or polled after the hold — condition-based,
      // not a sleep: once the turn's finalize has fully settled (no longer
      // in flight), no actor remains that could push or poll again.
      await poll1739Condition("bound-hold finalize settled", () => !isAutoMergeInFlight(res.issueId));
      assert.equal(polls, expectedSyncs, "no further checks wait after the bound hold");
      assert.equal(git1739(origin, "rev-parse", "issue-1"), tipAtHold, "no further push after the bound hold");
      const open = listHumanActionsForIssue(res.issueId).filter((a) => a.status === "open");
      assert.equal(open.length, 1);
      assert.equal(open[0]!.actionType, "policy_escalation");
    } finally {
      if (prev === undefined) delete process.env.AUTO_MERGE_LANE_RESYNC_LIMIT;
      else process.env.AUTO_MERGE_LANE_RESYNC_LIMIT = prev;
      setConflictSyncGithubForTests(null);
      setMergePrForTests(async () => ({ ok: true }));
      setLandingPrLookupForTests?.(null);
      getDb().exec(`
        DELETE FROM work_items; DELETE FROM human_actions; DELETE FROM workflow_events;
        DELETE FROM findings; DELETE FROM review_publications; DELETE FROM artifacts;
        DELETE FROM usage_events; DELETE FROM worker_sessions; DELETE FROM workflow_instances;
        DELETE FROM issues;
      `);
      clearFinalizeInflightForTests();
    }
  }

  await scenario(undefined, 3);
  await scenario("banana", 3);
  await scenario("1", 1);
});

test("NOT-1739 (repair round 2): fork PR land request resolves the head repository — syncs and pushes the fork branch, never the same-named base branch", async () => {
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  // The fork: its own bare repository holding `fork-feature` at the PR head B.
  const forkBare = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1739-fork-"));
  git1739(forkBare, "init", "--bare", "-q");
  const forkWork = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1739-forkwork-"));
  execFileSync("git", ["clone", "-q", origin, forkWork]);
  git1739(forkWork, "config", "user.email", "test@example.com");
  git1739(forkWork, "config", "user.name", "Test");
  git1739(forkWork, "checkout", "-q", "-b", "fork-feature", handoff.headSha);
  git1739(forkWork, "remote", "add", "fork", forkBare);
  git1739(forkWork, "push", "-q", "fork", "fork-feature");
  // Decoy: the base repository has an UNRELATED same-named branch at A (B's parent).
  const decoyTip = git1739(origin, "rev-parse", `${handoff.headSha}^`);
  git1739(origin, "branch", "fork-feature", decoyTip);

  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(ancestryMerge1739(mergeCalls));
  setLandingPrLookupForTests?.(async () => ({
    state: "OPEN",
    headSha: handoff.headSha,
    headRefName: "fork-feature",
    baseRefName: "main",
    url: "https://gh/pr/55",
    isCrossRepository: true,
    headRepositoryUrl: forkBare,
    headRepositoryNameWithOwner: "fork-owner/box",
    maintainerCanModify: true,
  }));

  const res = await postLanding1739({
    repo: local,
    prNumber: 55,
    expectedHeadSha: handoff.headSha,
    requestedBy: "op",
  });
  assert.equal(res.created, true);
  await poll1739Status(res.issueId, "done");
  await settleBaseAdvancedScansForTests();

  const forkTip = git1739(forkBare, "rev-parse", "fork-feature");
  assert.notEqual(forkTip, handoff.headSha, "the fork branch was synced");
  assert.equal(branchContains(forkBare, baseMovedSha, "fork-feature"), true, "fork synced head contains the moved base");
  assert.equal(branchContains(forkBare, handoff.headSha, "fork-feature"), true, "fork synced head descends from the vouched head");
  assert.equal(mergeCalls[mergeCalls.length - 1]!.expectedHeadSha, forkTip, "merged pinned to the fork's synced head");
  assert.equal(
    git1739(origin, "rev-parse", "fork-feature"),
    decoyTip,
    "the same-named base-repository branch was never read as the PR head or pushed to"
  );
  assert.deepEqual(listWorkItemsForIssue(res.issueId), [], "no developer or reviewer work item exists for a fork landing");
  const landingEvent = listWorkflowEventsForIssue(res.issueId).find((e) => e.type === "landing.requested")!;
  const payload = JSON.parse(landingEvent.payloadJson!) as Record<string, unknown>;
  assert.equal(payload.headRemoteUrl, forkBare, "the resolved head repository is recorded durably on the landing");
  assert.equal(payload.isCrossRepository, true);
});

test("NOT-1739 (repair round 2): bound hold lists EVERY base commit that landed during one wait (A → B → C), not only the fetched tip", async () => {
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  const B = handoff.headSha;
  const advShas: string[] = [];
  let polls = 0;
  setConflictSyncGithubForTests({
    checksSnapshot: async () => {
      polls++;
      if (polls === 1) {
        // The base lands TWICE during this single post-sync check wait.
        advShas.push(advanceOrigin1739(origin, "adv-b.txt"));
        advShas.push(advanceOrigin1739(origin, "adv-c.txt"));
      }
      return "success";
    },
  });
  const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(ancestryMerge1739(mergeCalls));
  const gate = makeGate1050({
    head: B,
    draft: true,
    ancestryByHead: (head) => ({ tip: baseMovedSha, ancestor: head !== B }),
    runsByHead: { [B]: [[run1050(1, "success")]] },
  });
  gate.use();

  const { createOperatorRound, updateOperatorRound } = await import("../repository/operator-rounds.js");
  const { finalizeAutoMerge } = await import("./auto-merge.js");
  const issueId = newIssue({ autoMerge: true, repo: local });
  startWorkflow(issueId);
  await complete(issueId, handoff);
  await parkForAutoMerge(issueId);
  const instanceId = getActiveWorkflowInstance(issueId)!.id;
  createOperatorRound({ issueId, workflowInstanceId: instanceId, trigger: "changes_requested", findings: [], startHeadSha: B });
  updateOperatorRound(issueId, { outcome: "awaiting_merge", validatedHeadSha: B });

  const prevEnv = process.env.AUTO_MERGE_LANE_RESYNC_LIMIT;
  process.env.AUTO_MERGE_LANE_RESYNC_LIMIT = "1";
  try {
    const result = await finalizeAutoMerge(issueId);
    await settleBaseAdvancedScansForTests();
    await poll1739Condition("multi-advance finalize settled", () => !isAutoMergeInFlight(issueId));

    assert.equal(result.issueStatus, "needs_human", "past the bound of 1 the turn holds");
    assert.equal(advShas.length, 2, "the base landed twice during the one wait");
    const intent = getIssue(issueId)!.currentIntent ?? "";
    for (const sha of advShas) {
      assert.ok(intent.includes(sha), `bound hold lists every landed base commit ${sha}, not only the tip: ${intent}`);
    }
    assert.equal(polls, 1, "no further sync/check-wait after the bound hold");
  } finally {
    if (prevEnv === undefined) delete process.env.AUTO_MERGE_LANE_RESYNC_LIMIT;
    else process.env.AUTO_MERGE_LANE_RESYNC_LIMIT = prevEnv;
  }
});

// NOT-1739 (repair round 3): a second fork landing registered while the first
// fork finalize is mid-turn must not disturb the first turn's head remote.
// The pre-lane fork fetch is URL-only and the sync's head remote is
// per-issue, so fork A's remote keeps pointing at fork A and fork B does no
// remote setup until its own lane turn.
test("NOT-1739 (repair round 3): a concurrent fork landing never repoints the first fork turn's head remote", async () => {
  const { origin, local, baseMovedSha, handoff } = initNot310Repos({ conflict: false });
  const makeFork = (branch: string, file: string) => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1739-forkiso-"));
    git1739(bare, "init", "--bare", "-q");
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1739-forkiso-work-"));
    execFileSync("git", ["clone", "-q", origin, work]);
    git1739(work, "config", "user.email", "test@example.com");
    git1739(work, "config", "user.name", "Test");
    git1739(work, "checkout", "-q", "-b", branch, handoff.headSha);
    fs.writeFileSync(path.join(work, file), `${file}\n`);
    git1739(work, "add", ".");
    git1739(work, "commit", "-q", "-m", `${branch} feature`);
    git1739(work, "remote", "add", "fork", bare);
    git1739(work, "push", "-q", "fork", branch);
    return { bare, tip: git1739(work, "rev-parse", "HEAD") };
  };
  const forkA = makeFork("fork-a", "fork-a.txt");
  const forkB = makeFork("fork-b", "fork-b.txt");
  const decoyTip = git1739(origin, "rev-parse", `${handoff.headSha}^`);
  git1739(origin, "branch", "fork-a", decoyTip);
  git1739(origin, "branch", "fork-b", decoyTip);

  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  const mergeCalls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  let release!: () => void;
  const blocked = new Promise<void>((r) => {
    release = r;
  });
  let mergedSha = "";
  const ancestry = ancestryMerge1739(mergeCalls);
  setMergePrForTests(async (opts) => {
    if (opts.number === 55) {
      mergeCalls.push({ ...opts });
      // Block only the pinned merge of the SYNCED head — the first attempt
      // on the stale vouched head must fail not-mergeable so the turn syncs
      // (configuring its per-issue head remote) before blocking.
      execFileSync("git", ["fetch", "-q", "origin", "main"], { cwd: opts.cwd });
      const tip = git1739(opts.cwd, "rev-parse", "origin/main");
      try {
        execFileSync("git", ["merge-base", "--is-ancestor", tip, opts.expectedHeadSha], { cwd: opts.cwd });
      } catch {
        return { ok: false as const, reason: NOT_MERGEABLE };
      }
      await blocked;
      mergedSha = advanceOrigin1739(origin, "merged55.txt");
      return { ok: true as const };
    }
    return ancestry(opts);
  });
  setLandingPrLookupForTests?.(async ({ prNumber }) =>
    prNumber === 55
      ? {
          state: "OPEN",
          headSha: forkA.tip,
          headRefName: "fork-a",
          baseRefName: "main",
          url: "https://gh/pr/55",
          isCrossRepository: true,
          headRepositoryUrl: forkA.bare,
          headRepositoryNameWithOwner: "fork-owner/a-box",
          maintainerCanModify: true,
        }
      : {
          state: "OPEN",
          headSha: forkB.tip,
          headRefName: "fork-b",
          baseRefName: "main",
          url: "https://gh/pr/56",
          isCrossRepository: true,
          headRepositoryUrl: forkB.bare,
          headRepositoryNameWithOwner: "fork-owner/b-box",
          maintainerCanModify: true,
        }
  );

  const remoteUrl = (name: string): string | null => {
    try {
      return git1739(local, "remote", "get-url", name);
    } catch {
      return null;
    }
  };

  try {
    const first = await postLanding1739({ repo: local, prNumber: 55, expectedHeadSha: forkA.tip });
    const firstRemote = `dealer-head-${first.issueId}`;
    // The stale first attempt fails not-mergeable, the turn syncs through
    // its per-issue remote, and only the pinned retry merge blocks.
    await poll1739Condition("first fork finalize reached its blocked merge", () =>
      mergeCalls.filter((m) => m.number === 55).length >= 2
    );
    assert.equal(remoteUrl(firstRemote), forkA.bare, "first turn's sync configured its per-issue head remote at fork A");

    // Register fork B while fork A's turn is still running.
    const second = await postLanding1739({ repo: local, prNumber: 56, expectedHeadSha: forkB.tip });
    assert.equal(remoteUrl(firstRemote), forkA.bare, "fork B registration must not repoint fork A's head remote");
    assert.equal(
      remoteUrl(`dealer-head-${second.issueId}`),
      null,
      "fork B does no head-remote setup before its lane turn"
    );

    release();
    await poll1739Status(first.issueId, "done");
    await poll1739Status(second.issueId, "done");
    await settleBaseAdvancedScansForTests();

    const tipA = git1739(forkA.bare, "rev-parse", "fork-a");
    assert.equal(branchContains(forkA.bare, baseMovedSha, "fork-a"), true, "fork A synced head contains the moved base");
    assert.equal(branchContains(forkA.bare, forkA.tip, "fork-a"), true, "fork A synced head descends from its vouched head");
    const tipB = git1739(forkB.bare, "rev-parse", "fork-b");
    assert.equal(branchContains(forkB.bare, mergedSha, "fork-b"), true, "fork B lands containing fork A's merge");
    assert.equal(branchContains(forkB.bare, forkB.tip, "fork-b"), true, "fork B synced head descends from its vouched head");
    assert.equal(git1739(origin, "rev-parse", "fork-a"), decoyTip, "base repo fork-a decoy untouched");
    assert.equal(git1739(origin, "rev-parse", "fork-b"), decoyTip, "base repo fork-b decoy untouched");
  } finally {
    release();
  }
});
