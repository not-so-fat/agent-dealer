// packages/server/src/coordinator/external-merge-close.test.ts
//
// NOT-196: closing an issue whose PR already merged outside Dealer must land it as
// `done` (releasing dependents), not `closed`. Every other close — open PR,
// closed-unmerged PR, no PR, or an unreadable PR state — keeps today's `closed`, and
// an unreadable state must never guess `done`.
//
// NOT-734: the upgrade holds from every active status, including reviewing — a PR
// merged by hand mid-flight lands as done through the same close/abort paths, with
// outstanding work resolved and late worker results fenced.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { IssueStatus } from "@agent-dealer/shared";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-extmerge-"));

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue, getIssue, transitionIssue } = await import("../repository/issues.js");
const {
  listWorkflowEventsForIssue,
  getActiveWorkflowInstance,
  listWorkflowInstancesForIssue,
} = await import("../repository/workflow-events.js");
const { createHumanAction } = await import("../repository/human-actions.js");
const {
  startWorkflow,
  resolveHumanActionAndAdvance,
  resolveHumanActionAndAdvanceAsync,
  abortIssue,
  abortIssueAsync,
  applyCompletion,
} = await import("./commands.js");
const { claimWorkItem, getWorkItem } = await import("../repository/work-items.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const {
  setPrStateReaderForTests,
  resetExternalMergeForTests,
  parsePrState,
} = await import("./external-merge.js");
const { blockerVerdict, unsatisfiedBlockerReason } = await import("./dependencies.js");
const { stubManagedCloneForTests } = await import("../adapters/managed-repo.js");

before(() => migrate());
const { setRecoveryRemoteForTests } = await import("./remote-pr.js");
beforeEach(() => {
  setRecoveryRemoteForTests({
    async viewPr() { throw new Error("unexpected numbered lookup"); },
    async listBranchPrs() { return []; },
  });
  getDb().exec("DELETE FROM work_items");
  resetExternalMergeForTests();
  stubManagedCloneForTests("acme/app");
});

function newIssue(opts: { source?: "manual" | "linear"; externalId?: string } = {}): string {
  return createIssue({
    title: "Close me",
    description: "d",
    acceptanceCriteria: "It works",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: opts.source ?? "manual",
    externalId: opts.externalId,
  }).id;
}

/**
 * An issue parked the way a real close-offering action leaves it: the workflow is
 * mid-flight at needs_human (the only statuses close actions resolve from all carry
 * a →done edge) with an open attempts_exhausted action offering retry/close.
 */
function parkedIssueWithPr(prNumber: number | null, branch?: string): { issueId: string; actionId: string } {
  const issueId = newIssue();
  const started = startWorkflow(issueId);
  assert.equal(started.ok, true);
  // PR fields are coordinator-owned: stamped via the parking transition itself.
  transitionIssue(issueId, "needs_human", {
    currentOwner: "human",
    currentIntent: "Awaiting operator",
    branch,
    ...(prNumber != null ? { prNumber } : {}),
  });
  const instance = getActiveWorkflowInstance(issueId)!;
  const action = createHumanAction({
    issueId,
    workflowInstanceId: instance.id,
    actionType: "attempts_exhausted",
    reason: "rounds exhausted",
    question: "Retry or close?",
    responseOptions: [
      { choice: "retry", label: "Retry" },
      { choice: "close", label: "Close" },
    ],
  });
  return { issueId, actionId: action.id };
}

function payloadOf(issueId: string, type: string): Record<string, unknown> | null {
  const event = [...listWorkflowEventsForIssue(issueId)].reverse().find((e) => e.type === type);
  assert.ok(event, `expected an ${type} event`);
  return event!.payloadJson ? (JSON.parse(event!.payloadJson) as Record<string, unknown>) : null;
}

test("close with a MERGED PR finishes as done, with the instance completed and an external-merge event", async () => {
  const seen: number[] = [];
  setPrStateReaderForTests(async ({ number }) => (seen.push(number), "MERGED"));
  const { issueId, actionId } = parkedIssueWithPr(42);

  const result = await resolveHumanActionAndAdvanceAsync(actionId, "yusuke", "close");

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.issueStatus, "done");
  assert.equal(getIssue(issueId)!.status, "done");
  assert.deepEqual(seen, [42], "the PR state must be read for the issue's own PR number");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  const instances = listWorkflowInstancesForIssue(issueId);
  assert.equal(instances[instances.length - 1].outcome, "done");
  assert.deepEqual(payloadOf(issueId, "issue.completed"), {
    externalMerge: true,
    prNumber: 42,
    prState: "MERGED",
  });
  assert.equal(payloadOf(issueId, "human_action.resolved")?.externalMerge, true);
  assert.ok(
    !listWorkflowEventsForIssue(issueId).some((e) => e.type === "issue.closed"),
    "no issue.closed may be emitted on the merged path"
  );
});

test("sync close with an explicit merged pre-read lands as done without any gh call", () => {
  let calls = 0;
  setPrStateReaderForTests(async () => (calls++, "MERGED"));
  const { issueId, actionId } = parkedIssueWithPr(7);

  const result = resolveHumanActionAndAdvance(actionId, "yusuke", "close", {
    externalMergeState: "merged",
    externalMergePrNumber: 7,
  });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.issueStatus, "done");
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(calls, 0, "the sync core consumes the pre-read state; it never shells out");
});

test("close with an OPEN PR stays closed, exactly as before", async () => {
  setPrStateReaderForTests(async () => "OPEN");
  const { issueId, actionId } = parkedIssueWithPr(42);

  const result = await resolveHumanActionAndAdvanceAsync(actionId, "yusuke", "close");

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.issueStatus, "closed");
  assert.equal(getIssue(issueId)!.status, "closed");
  const instances = listWorkflowInstancesForIssue(issueId);
  assert.equal(instances[instances.length - 1].outcome, "closed");
  assert.ok(listWorkflowEventsForIssue(issueId).some((e) => e.type === "issue.closed"));
  assert.ok(!listWorkflowEventsForIssue(issueId).some((e) => e.type === "issue.completed"));
});

test("close with a closed-unmerged PR stays closed", async () => {
  setPrStateReaderForTests(async () => "CLOSED");
  const { issueId, actionId } = parkedIssueWithPr(42);

  const result = await resolveHumanActionAndAdvanceAsync(actionId, "yusuke", "close");

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.issueStatus, "closed");
  assert.equal(getIssue(issueId)!.status, "closed");
});

test("close with empty branch history stays closed and skips numbered PR lookup", async () => {
  let calls = 0;
  setPrStateReaderForTests(async () => (calls++, "MERGED"));
  const { issueId, actionId } = parkedIssueWithPr(null);

  const result = await resolveHumanActionAndAdvanceAsync(actionId, "yusuke", "close");

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.issueStatus, "closed");
  assert.equal(getIssue(issueId)!.prNumber, null);
  assert.equal(calls, 0, "no numbered PR lookup");
});

test("close when the PR state cannot be read stays closed and records merge state unknown — never done", async () => {
  setPrStateReaderForTests(async () => {
    throw new Error("gh pr view failed: network down");
  });
  const { issueId, actionId } = parkedIssueWithPr(42);

  const result = await resolveHumanActionAndAdvanceAsync(actionId, "yusuke", "close");

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.issueStatus, "closed");
  assert.equal(getIssue(issueId)!.status, "closed");
  assert.deepEqual(payloadOf(issueId, "issue.closed"), {
    prNumber: 42,
    prMergeStateUnknown: true,
  });
  assert.equal(payloadOf(issueId, "human_action.resolved")?.prMergeStateUnknown, true);
});

test("parsePrState maps every non-merged gh state away from done", () => {
  assert.equal(parsePrState("MERGED"), "merged");
  assert.equal(parsePrState("OPEN"), "open");
  assert.equal(parsePrState("CLOSED"), "closed-unmerged");
  assert.equal(parsePrState("WEIRD"), "unknown");
  assert.equal(parsePrState(null), "unknown");
  assert.equal(parsePrState(undefined), "unknown");
});

test("abort with a MERGED PR finishes as done with an external-merge event", async () => {
  setPrStateReaderForTests(async () => "MERGED");
  const issueId = newIssue();
  assert.equal(startWorkflow(issueId).ok, true);
  // The NOT-186 shape: parked at needs_human (which carries a →done edge) when the
  // operator aborts instead of choosing Close.
  transitionIssue(issueId, "needs_human", {
    currentOwner: "human",
    currentIntent: "Awaiting operator",
    prNumber: 11,
  });

  const result = await abortIssueAsync(issueId, "yusuke");

  assert.deepEqual(result, { ok: true, issueStatus: "done", alreadyClosed: false });
  assert.equal(getIssue(issueId)!.status, "done");
  assert.deepEqual(payloadOf(issueId, "issue.completed"), {
    reason: "aborted_by_user",
    externalMerge: true,
    prNumber: 11,
    prState: "MERGED",
  });
});

test("abort when the PR state cannot be read stays closed and records merge state unknown", async () => {
  setPrStateReaderForTests(async () => {
    throw new Error("gh timed out");
  });
  const issueId = newIssue();
  assert.equal(startWorkflow(issueId).ok, true);
  transitionIssue(issueId, "developing", { prNumber: 11 });

  const result = await abortIssueAsync(issueId, "yusuke");

  assert.deepEqual(result, { ok: true, issueStatus: "closed", alreadyClosed: false });
  assert.deepEqual(payloadOf(issueId, "issue.closed"), {
    reason: "aborted_by_user",
    prNumber: 11,
    prMergeStateUnknown: true,
  });
});

test("sync abort without a pre-read keeps today's closed behavior and exact payload", () => {
  const issueId = newIssue();
  assert.equal(startWorkflow(issueId).ok, true);
  transitionIssue(issueId, "developing", { prNumber: 11 });

  const result = abortIssue(issueId, "yusuke");

  assert.deepEqual(result, { ok: true, issueStatus: "closed", alreadyClosed: false });
  const events = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.closed");
  assert.equal(events.length, 1);
  assert.equal(events[0].payloadJson, JSON.stringify({ reason: "aborted_by_user" }));
});

test("a dependent of an externally-merged issue is released without dropping the Linear relation", async () => {
  setPrStateReaderForTests(async () => "MERGED");
  const blockerExternalId = "linear-blocker-external-merge";
  const blockerId = newIssue({ source: "linear", externalId: blockerExternalId });
  assert.equal(startWorkflow(blockerId).ok, true);
  transitionIssue(blockerId, "needs_human", {
    currentOwner: "human",
    currentIntent: "Awaiting operator",
    prNumber: 99,
  });
  const blockerInstance = getActiveWorkflowInstance(blockerId)!;
  const blockerAction = createHumanAction({
    issueId: blockerId,
    workflowInstanceId: blockerInstance.id,
    actionType: "attempts_exhausted",
    reason: "rounds exhausted",
    question: "Retry or close?",
    responseOptions: [
      { choice: "retry", label: "Retry" },
      { choice: "close", label: "Close" },
    ],
  });
  const closed = await resolveHumanActionAndAdvanceAsync(blockerAction.id, "yusuke", "close");
  assert.equal(closed.ok, true);
  if (!closed.ok) return;
  assert.equal(closed.issueStatus, "done");

  // The Linear `blocks` edge is untouched — the release comes from the dealer `done`
  // alone, via the existing rule.
  const blocker = {
    id: blockerExternalId,
    identifier: "NOT-186",
    stateName: "In Progress",
    stateType: "started",
  };
  assert.deepEqual(blockerVerdict(blocker), { satisfied: true, state: "done" });
  assert.equal(unsatisfiedBlockerReason([blocker]), null);
});

/**
 * NOT-734: park an issue at any active status with the PR number stamped, the way
 * the live workflow would have left it. `ready` has no self-loop to stamp through,
 * so it writes the column directly — the abort path only reads it.
 */
function issueAt(status: IssueStatus, prNumber: number): string {
  const issueId = newIssue();
  if (status === "ready") {
    getDb().prepare("UPDATE issues SET pr_number = ? WHERE id = ?").run(prNumber, issueId);
    return issueId;
  }
  assert.equal(startWorkflow(issueId).ok, true);
  switch (status) {
    case "developing":
      transitionIssue(issueId, "developing", { prNumber });
      break;
    case "reviewing":
      transitionIssue(issueId, "reviewing", { prNumber, headSha: "abc123" });
      break;
    case "repairing":
      transitionIssue(issueId, "reviewing", { prNumber, headSha: "abc123" });
      transitionIssue(issueId, "repairing", {});
      break;
    case "final_review":
      transitionIssue(issueId, "reviewing", { prNumber, headSha: "abc123" });
      transitionIssue(issueId, "final_review", { currentOwner: "human", currentIntent: "Awaiting final review" });
      break;
    case "needs_human":
      transitionIssue(issueId, "needs_human", {
        currentOwner: "human",
        currentIntent: "Awaiting operator",
        prNumber,
      });
      break;
    default:
      throw new Error(`issueAt covers active statuses only, not ${status}`);
  }
  assert.equal(getIssue(issueId)!.status, status);
  return issueId;
}

function leaseForTest(issueId: string) {
  const item = claimWorkItem(`test-${issueId}`, { leaseMs: 60_000 })!;
  assert.equal(item.issueId, issueId, "expected to lease this issue's own work item");
  return item;
}

test("NOT-734: abort with a MERGED PR lands as done from every active status", async () => {
  setPrStateReaderForTests(async () => "MERGED");
  const statuses: IssueStatus[] = ["ready", "developing", "reviewing", "repairing", "final_review", "needs_human"];
  for (const status of statuses) {
    const issueId = issueAt(status, 11);

    const result = await abortIssueAsync(issueId, "yusuke");

    assert.deepEqual(result, { ok: true, issueStatus: "done", alreadyClosed: false }, `from ${status}`);
    assert.equal(getIssue(issueId)!.status, "done", `from ${status}`);
    assert.equal(getActiveWorkflowInstance(issueId), null, `from ${status}`);
    const instances = listWorkflowInstancesForIssue(issueId);
    if (status === "ready") {
      assert.equal(instances.length, 0, "a ready issue never opened a workflow instance");
    } else {
      assert.equal(instances[instances.length - 1].outcome, "done", `from ${status}`);
    }
    assert.deepEqual(
      payloadOf(issueId, "issue.completed"),
      { reason: "aborted_by_user", externalMerge: true, prNumber: 11, prState: "MERGED" },
      `from ${status}`
    );
    assert.ok(
      !listWorkflowEventsForIssue(issueId).some((e) => e.type === "issue.closed"),
      `no issue.closed may be emitted on the merged path from ${status}`
    );
  }
});

test("NOT-734: close with a MERGED PR from final_review lands as done", async () => {
  setPrStateReaderForTests(async () => "MERGED");
  const issueId = newIssue();
  assert.equal(startWorkflow(issueId).ok, true);
  transitionIssue(issueId, "reviewing", { prNumber: 52, headSha: "abc123" });
  transitionIssue(issueId, "final_review", { currentOwner: "human", currentIntent: "Awaiting final review" });
  const instance = getActiveWorkflowInstance(issueId)!;
  const action = createHumanAction({
    issueId,
    workflowInstanceId: instance.id,
    actionType: "final_review",
    reason: "approve or close?",
    question: "Merge or close?",
    responseOptions: [
      { choice: "merge", label: "Merge" },
      { choice: "close", label: "Close" },
    ],
  });

  const result = await resolveHumanActionAndAdvanceAsync(action.id, "yusuke", "close");

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.issueStatus, "done");
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  const instances = listWorkflowInstancesForIssue(issueId);
  assert.equal(instances[instances.length - 1].outcome, "done");
  assert.deepEqual(payloadOf(issueId, "issue.completed"), {
    externalMerge: true,
    prNumber: 52,
    prState: "MERGED",
  });
});

test("NOT-734: a late developer result after an external-merge abort is fenced and never overwrites done", async () => {
  setPrStateReaderForTests(async () => "MERGED");
  const issueId = newIssue();
  assert.equal(startWorkflow(issueId).ok, true);
  transitionIssue(issueId, "developing", { prNumber: 11 });
  const item = leaseForTest(issueId);

  const aborted = await abortIssueAsync(issueId, "yusuke");
  assert.deepEqual(aborted, { ok: true, issueStatus: "done", alreadyClosed: false });
  const eventsAfterAbort = listWorkflowEventsForIssue(issueId).length;

  // The zombie developer attempt hands off late, naming a different PR.
  const late = await applyCompletion(item.id, item.leaseToken!, {
    kind: "clean_handoff",
    branch: "issue-1",
    headSha: "deadbeef",
    baseSha: "base1",
    prNumber: 99,
    prUrl: "https://gh/pr/99",
  });

  assert.deepEqual(late, { applied: false, reason: "already_terminal" });
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(getIssue(issueId)!.prNumber, 11, "the late handoff must never be projected onto the issue");
  assert.equal(getWorkItem(item.id)!.status, "cancelled");
  assert.equal(
    listWorkflowEventsForIssue(issueId).length,
    eventsAfterAbort,
    "a late result appends no events after completion"
  );
  assert.equal(getActiveWorkflowInstance(issueId), null);
});

test("NOT-734: a late reviewer verdict after an external-merge abort during review is fenced", async () => {
  setPrStateReaderForTests(async () => "MERGED");
  const issueId = newIssue();
  assert.equal(startWorkflow(issueId).ok, true);
  // Drive the developer handoff realistically so a genuine reviewer item is leased
  // at reviewing — the exit-predicate shape: merged by hand while under review.
  const dev = leaseForTest(issueId);
  const handoff = await applyCompletion(dev.id, dev.leaseToken!, {
    kind: "clean_handoff",
    branch: "issue-1",
    headSha: "abc123",
    baseSha: "base1",
    prNumber: 42,
    prUrl: "https://gh/pr/42",
  });
  assert.equal(handoff.applied, true);
  assert.equal(getIssue(issueId)!.status, "reviewing");
  const reviewer = leaseForTest(issueId);
  assert.equal(reviewer.kind, "reviewer");

  const aborted = await abortIssueAsync(issueId, "yusuke");
  assert.deepEqual(aborted, { ok: true, issueStatus: "done", alreadyClosed: false });
  const eventsAfterAbort = listWorkflowEventsForIssue(issueId).length;

  const late = await applyCompletion(reviewer.id, reviewer.leaseToken!, {
    kind: "verdict",
    result: ReviewerResult.parse({
      verdict: "approved",
      baseSha: "b",
      headSha: "h",
      acceptanceCriteriaAssessment: "ok",
      evidenceAssessment: "ok",
      findings: [],
      risks: [],
    }),
  });

  assert.deepEqual(late, { applied: false, reason: "already_terminal" });
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(
    listWorkflowEventsForIssue(issueId).length,
    eventsAfterAbort,
    "a late verdict appends no events after completion"
  );
  assert.equal(getActiveWorkflowInstance(issueId), null);
});

test("NOT-734: external-merge done is idempotent — a repeat abort returns done with no new event, a repeat close is rejected", async () => {
  setPrStateReaderForTests(async () => "MERGED");
  const issueId = issueAt("reviewing", 11);

  assert.deepEqual(await abortIssueAsync(issueId, "yusuke"), {
    ok: true,
    issueStatus: "done",
    alreadyClosed: false,
  });
  assert.equal(listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.completed").length, 1);

  assert.deepEqual(await abortIssueAsync(issueId, "yusuke"), {
    ok: true,
    issueStatus: "done",
    alreadyClosed: true,
  });
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.completed").length,
    1,
    "the repeat abort must not append a second completion"
  );
  assert.equal(getIssue(issueId)!.status, "done");

  const { actionId } = parkedIssueWithPr(43);
  const first = await resolveHumanActionAndAdvanceAsync(actionId, "yusuke", "close");
  assert.equal(first.ok, true);
  const second = await resolveHumanActionAndAdvanceAsync(actionId, "yusuke", "close");
  assert.equal(second.ok, false);
  if (second.ok) return;
  assert.equal(second.code, 409);
});

test("NOT-734: abort from reviewing preserves close behavior for open, closed-unmerged, missing or unreadable PRs", async () => {
  const cases: Array<{ name: string; prNumber: number | null; read: () => Promise<unknown> }> = [
    { name: "open", prNumber: 11, read: async () => "OPEN" },
    { name: "closed-unmerged", prNumber: 11, read: async () => "CLOSED" },
    {
      name: "missing",
      prNumber: null,
      read: async () => {
        throw new Error("must not be called without a PR number");
      },
    },
    {
      name: "unreadable",
      prNumber: 11,
      read: async () => {
        throw new Error("gh pr view failed: network down");
      },
    },
  ];
  for (const setup of cases) {
    let calls = 0;
    setPrStateReaderForTests(async () => (calls++, setup.read()));
    const issueId = newIssue();
    assert.equal(startWorkflow(issueId).ok, true);
    transitionIssue(issueId, "reviewing", {
      ...(setup.prNumber != null ? { prNumber: setup.prNumber } : {}),
      headSha: "abc123",
    });

    const result = await abortIssueAsync(issueId, "yusuke");

    assert.deepEqual(result, { ok: true, issueStatus: "closed", alreadyClosed: false }, setup.name);
    assert.equal(getIssue(issueId)!.status, "closed", setup.name);
    assert.ok(listWorkflowEventsForIssue(issueId).some((e) => e.type === "issue.closed"), setup.name);
    assert.ok(!listWorkflowEventsForIssue(issueId).some((e) => e.type === "issue.completed"), setup.name);
    if (setup.name === "missing") assert.equal(calls, 0, "without a PR number there is nothing to check");
    if (setup.name === "unreadable") {
      assert.deepEqual(payloadOf(issueId, "issue.closed"), {
        reason: "aborted_by_user",
        prNumber: 11,
        prMergeStateUnknown: true,
      });
    }
  }
});

test("NOT-734 round 2: a worker handoff that swaps the PR number while the merge read is pending keeps the abort at closed", async () => {
  const issueId = newIssue();
  assert.equal(startWorkflow(issueId).ok, true);
  transitionIssue(issueId, "developing", { prNumber: 11 });
  const item = leaseForTest(issueId);

  const seen: number[] = [];
  let resolveGh!: (raw: unknown) => void;
  let readerEntered!: () => void;
  const entered = new Promise<void>((r) => (readerEntered = r));
  setPrStateReaderForTests(async ({ number }) => {
    seen.push(number);
    readerEntered();
    return new Promise<unknown>((r) => (resolveGh = r));
  });

  const abortPromise = abortIssueAsync(issueId, "yusuke");
  await entered;

  // The leased developer hands off cleanly while the `gh` read is still
  // pending, replacing PR 11 with PR 99 and moving the issue to reviewing.
  const handoff = await applyCompletion(item.id, item.leaseToken!, {
    kind: "clean_handoff",
    branch: "issue-1",
    headSha: "abc123",
    baseSha: "base1",
    prNumber: 99,
    prUrl: "https://gh/pr/99",
  });
  assert.equal(handoff.applied, true);
  assert.equal(getIssue(issueId)!.prNumber, 99);
  assert.equal(getIssue(issueId)!.status, "reviewing");

  // GitHub confirms only the old PR — the abort must not launder that into a
  // MERGED verdict for the replacement.
  resolveGh("MERGED");
  const result = await abortPromise;

  assert.deepEqual(seen, [11], "the read must have checked the pre-handoff PR number");
  assert.deepEqual(result, { ok: true, issueStatus: "closed", alreadyClosed: false });
  assert.equal(getIssue(issueId)!.status, "closed");
  assert.equal(getIssue(issueId)!.prNumber, 99, "the handoff's PR number survives the abort");
  assert.deepEqual(payloadOf(issueId, "issue.closed"), {
    reason: "aborted_by_user",
    prNumber: 99,
    checkedPrNumber: 11,
    prState: "MERGED",
    prNumberChanged: true,
  });
  assert.ok(
    !listWorkflowEventsForIssue(issueId).some((e) => e.type === "issue.completed"),
    "no issue.completed may be emitted for an unconfirmed PR"
  );
});

test("NOT-734 round 2: a merged pre-read bound to a stale PR number — or to no number — stays closed", () => {
  const staleAbortId = newIssue();
  assert.equal(startWorkflow(staleAbortId).ok, true);
  transitionIssue(staleAbortId, "reviewing", { prNumber: 99, headSha: "abc123" });
  const staleAborted = abortIssue(staleAbortId, "yusuke", { killProcess: () => true }, {
    externalMergeState: "merged",
    externalMergePrNumber: 11,
  });
  assert.deepEqual(staleAborted, { ok: true, issueStatus: "closed", alreadyClosed: false });
  assert.deepEqual(payloadOf(staleAbortId, "issue.closed"), {
    reason: "aborted_by_user",
    prNumber: 99,
    checkedPrNumber: 11,
    prState: "MERGED",
    prNumberChanged: true,
  });

  // A merged state with no binding fails closed too — the confirmation must
  // name the PR it checked.
  const unboundId = newIssue();
  assert.equal(startWorkflow(unboundId).ok, true);
  transitionIssue(unboundId, "reviewing", { prNumber: 99, headSha: "abc123" });
  const unbound = abortIssue(unboundId, "yusuke", { killProcess: () => true }, {
    externalMergeState: "merged",
  });
  assert.deepEqual(unbound, { ok: true, issueStatus: "closed", alreadyClosed: false });

  const { issueId, actionId } = parkedIssueWithPr(99);
  const closed = resolveHumanActionAndAdvance(actionId, "yusuke", "close", {
    externalMergeState: "merged",
    externalMergePrNumber: 11,
  });
  assert.equal(closed.ok, true);
  if (!closed.ok) return;
  assert.equal(closed.issueStatus, "closed");
  assert.equal(getIssue(issueId)!.status, "closed");
  assert.deepEqual(payloadOf(issueId, "issue.closed"), {
    prNumber: 99,
    checkedPrNumber: 11,
    prState: "MERGED",
    prNumberChanged: true,
  });
  assert.equal(payloadOf(issueId, "human_action.resolved")?.prNumberChanged, true);
  assert.ok(!listWorkflowEventsForIssue(issueId).some((e) => e.type === "issue.completed"));
});

test("blockerVerdict still ignores Linear Done for a Dealer-tracked blocker with live work", () => {
  const blockerExternalId = "linear-blocker-still-live";
  const blockerId = newIssue({ source: "linear", externalId: blockerExternalId });
  assert.equal(startWorkflow(blockerId).ok, true);

  // Linear already shows Done (e.g. marked at PR-approval time) but the code has not
  // landed — the dependent must keep waiting on the dealer issue's live status.
  const blocker = {
    id: blockerExternalId,
    identifier: "NOT-186",
    stateName: "Done",
    stateType: "completed",
  };
  const verdict = blockerVerdict(blocker);
  assert.equal(verdict.satisfied, false);
  assert.equal(verdict.state, getIssue(blockerId)!.status);
  assert.ok(unsatisfiedBlockerReason([blocker])?.includes("NOT-186"));
});

test("abort adopts an operator-merged PR from branch history when Dealer never published", async (t) => {
  t.after(() => setRecoveryRemoteForTests(null));
  const branch = "operator/takeover";
  const { issueId } = parkedIssueWithPr(null, branch);
  const seen: string[] = [];
  setRecoveryRemoteForTests({
    async viewPr() { throw new Error("no recorded number"); },
    async listBranchPrs(issue, head) {
      seen.push(issue.repo, head);
      return [{
        number: 783, state: "MERGED", headRefName: branch, headRefOid: "abc123",
        url: "https://github.com/acme/app/pull/783",
        baseRefName: "main", isCrossRepository: false, mergedAt: new Date().toISOString(),
      }];
    },
  });

  const result = await abortIssueAsync(issueId, "operator");
  assert.deepEqual(result, { ok: true, issueStatus: "done", alreadyClosed: false });
  assert.deepEqual(seen, ["github.com/acme/app", branch]);
  const issue = getIssue(issueId)!;
  assert.equal(issue.currentIntent, "Merged outside Dealer");
  assert.equal(issue.prNumber, 783);
  assert.equal(issue.prUrl, "https://github.com/acme/app/pull/783");
  assert.equal(payloadOf(issueId, "issue.completed")?.prNumber, 783);
  assert.equal(getActiveWorkflowInstance(issueId), null);
});
