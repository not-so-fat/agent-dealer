// 2026-12-03-gha-budget: promotion is split from merge. After reviewer approve,
// the draft PR is marked ready and the merge waits for a ready-head Actions run
// on the exact unchanged head. A skipped draft snapshot never authorizes the
// merge; hosted-CI failure / unavailability is a bounded operator handoff with
// no rerun, dispatch, or push.
import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-ready-ci-"));

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
const { claimWorkItem, listWorkItemsForIssue } = await import("../repository/work-items.js");
const { startWorkflow, applyCompletion, resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const { setMergePrForTests, setReadyCiGateForTests, clearFinalizeInflightForTests, readyCiConfig } = await import(
  "./auto-merge.js"
);
const {
  promoteAndAwaitReadyCi,
  formatReadyCiElapsed,
  workflowRunsOnReadyForReview,
  workflowName,
  workflowPullRequestPathFiltered,
  READY_PROMOTED_EVENT,
} = await import(
  "./ready-ci-gate.js"
);
const { setConflictSyncGitExecForTests, setConflictSyncGithubForTests } = await import("./merge-conflict-sync.js");
type ReadyCiGh = import("./ready-ci-gate.js").ReadyCiGh;
type ReadyCiRun = import("./ready-ci-gate.js").ReadyCiRun;

const HEAD = "abc123";
let fixtureRepo = "";

before(() => {
  migrate();
  fixtureRepo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-ready-ci-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: fixtureRepo });
});

/** Every call the gate or merge makes, in order — proves what never happened (rerun/dispatch/push). */
let log: string[] = [];
let mergeCalls: Array<{ number: number; expectedHeadSha?: string }> = [];

beforeEach(() => {
  getDb().exec(`
    DELETE FROM work_items; DELETE FROM human_actions; DELETE FROM workflow_events;
    DELETE FROM findings; DELETE FROM review_publications; DELETE FROM worker_sessions;
    DELETE FROM artifacts; DELETE FROM usage_events; DELETE FROM workflow_instances; DELETE FROM issues;
  `);
  clearFinalizeInflightForTests();
  log = [];
  mergeCalls = [];
  setMergePrForTests(async (opts) => {
    log.push("merge");
    mergeCalls.push({ number: opts.number, expectedHeadSha: opts.expectedHeadSha });
    return { ok: true };
  });
  // A push or base sync would go through these — record any use as a violation.
  setConflictSyncGitExecForTests(async (args: string[]) => {
    log.push(`git ${args.join(" ")}`);
    throw new Error("unexpected git in ready-CI test");
  });
  setConflictSyncGithubForTests({
    checksSnapshot: async () => {
      log.push("checksSnapshot");
      return "success";
    },
  });
});
afterEach(() => {
  setMergePrForTests(null);
  setReadyCiGateForTests(null);
  setConflictSyncGitExecForTests(null);
  setConflictSyncGithubForTests(null);
  clearFinalizeInflightForTests();
});

/**
 * Scripted GitHub: `runsAfterReady` is consulted per `listRunsForHead` call
 * once the PR is ready (the last entry repeats).
 */
function fakeGh(opts: {
  draft?: boolean;
  gated?: boolean | null;
  head?: string | string[];
  preRuns?: ReadyCiRun[];
  runsAfterReady?: ReadyCiRun[][];
  listThrows?: string;
}): ReadyCiGh & { state: { draft: boolean } } {
  const state = { draft: opts.draft ?? true };
  const heads = Array.isArray(opts.head) ? [...opts.head] : [opts.head ?? HEAD];
  let afterIdx = 0;
  return {
    state,
    async viewPr() {
      log.push("viewPr");
      const head = heads.length > 1 ? heads.shift()! : heads[0]!;
      return { isDraft: state.draft, headSha: head, state: "OPEN" };
    },
    async markReady() {
      log.push("markReady");
      state.draft = false;
    },
    async listRunsForHead({ headSha }) {
      log.push(`listRuns ${headSha}`);
      if (opts.listThrows) throw Object.assign(new Error(opts.listThrows), { stderr: opts.listThrows });
      if (state.draft) return opts.preRuns ?? [];
      const seq = opts.runsAfterReady ?? [opts.preRuns ?? []];
      const runs = seq[Math.min(afterIdx, seq.length - 1)]!;
      afterIdx++;
      return runs;
    },
    async readyWorkflows() {
      const gated = opts.gated === undefined ? true : opts.gated;
      if (gated == null) return null;
      // Mirrors this repo: `CI` always runs on ready; `Visual` is path-filtered.
      return gated
        ? [
            { name: "CI", pathFiltered: false },
            { name: "Visual", pathFiltered: true },
          ]
        : [];
    },
  };
}

/** Inject the real gate with a fake GitHub and a virtual clock (no real sleeping). */
function useGate(gh: ReadyCiGh, timeoutMs = 60_000, intervalMs = 15_000) {
  let clock = 0;
  setReadyCiGateForTests((o) =>
    promoteAndAwaitReadyCi({
      ...o,
      timeoutMs,
      intervalMs,
      gh,
      now: () => clock,
      sleep: async (ms) => {
        log.push(`sleep ${ms}`);
        clock += ms;
      },
    })
  );
  return () => clock;
}

/**
 * NOT-1025: inject the real gate but keep the production `timeoutMs` that
 * finalize passes from `readyCiConfig` — only the poll interval is shrunk
 * (9s divides 12m 27s exactly) so the fake clock can land on 747s.
 */
function useGateWithProductionTimeout(ghForClock: (now: () => number) => ReadyCiGh) {
  let clock = 0;
  const now = () => clock;
  const gh = ghForClock(now);
  setReadyCiGateForTests((o) =>
    promoteAndAwaitReadyCi({
      ...o,
      intervalMs: 9_000,
      gh,
      now,
      sleep: async (ms) => {
        log.push(`sleep ${ms}`);
        clock += ms;
      },
    })
  );
  return () => clock;
}

/** Async variant — env stays cleared until the awaited work settles. */
async function withReadyCiEnvClearedAsync<T>(fn: () => Promise<T>): Promise<T> {
  const keys = ["READY_CI_TIMEOUT_MS", "CHECKS_POLL_TIMEOUT_MS", "CHECKS_POLL_INTERVAL_MS"] as const;
  const saved = keys.map((k) => [k, process.env[k]] as const);
  for (const k of keys) delete process.env[k];
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Run `fn` with the ready-CI env knobs cleared, restoring them afterwards. */
function withReadyCiEnvCleared<T>(fn: () => T): T {
  const keys = ["READY_CI_TIMEOUT_MS", "CHECKS_POLL_TIMEOUT_MS", "CHECKS_POLL_INTERVAL_MS"] as const;
  const saved = keys.map((k) => [k, process.env[k]] as const);
  for (const k of keys) delete process.env[k];
  try {
    return fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const skippedDraftRun: ReadyCiRun = { id: 1, status: "completed", conclusion: "skipped", event: "pull_request", name: "CI" };
const freshRunning: ReadyCiRun = { id: 2, status: "in_progress", conclusion: null, event: "pull_request", name: "CI" };
const freshGreen: ReadyCiRun = { id: 2, status: "completed", conclusion: "success", event: "pull_request", name: "CI" };
const freshRed: ReadyCiRun = { id: 2, status: "completed", conclusion: "failure", event: "pull_request", name: "CI" };
const visualGreen: ReadyCiRun = { id: 3, status: "completed", conclusion: "success", event: "pull_request", name: "Visual" };
const visualRunning: ReadyCiRun = { id: 3, status: "in_progress", conclusion: null, event: "pull_request", name: "Visual" };

function newIssue(): string {
  return createIssue({
    title: "Ready CI",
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
  }).id;
}

async function complete(issueId: string, outcome: Parameters<typeof applyCompletion>[2]) {
  const item = claimWorkItem(`test-${issueId}`, { leaseMs: 60_000 });
  assert.ok(item && item.issueId === issueId);
  return applyCompletion(item!.id, item!.leaseToken!, outcome);
}

const approve = () =>
  ReviewerResult.parse({
    verdict: "approved",
    baseSha: "b",
    headSha: HEAD,
    acceptanceCriteriaAssessment: "ok",
    evidenceAssessment: "ok",
    findings: [],
    risks: [],
  });

async function approveIssue(): Promise<string> {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, {
    kind: "clean_handoff",
    branch: "issue-1",
    headSha: HEAD,
    baseSha: "base1",
    prNumber: 42,
    prUrl: "https://gh/pr/42",
  });
  await complete(issueId, { kind: "verdict", result: approve() });
  return issueId;
}

function openEscalation(issueId: string) {
  return listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation" && a.status === "open");
}

function assertNoRerunDispatchOrPush() {
  for (const entry of log) {
    assert.doesNotMatch(entry, /rerun|dispatch|workflow run|push|git /, `unexpected call: ${entry}`);
  }
}

test("a skipped draft snapshot never authorizes the merge; no fresh run → bounded operator handoff", async () => {
  // The draft run is all-skipped (reads as success to summarizeChecks). Actions
  // never starts a ready-head run.
  useGate(fakeGh({ preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun]] }));
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0, "the skipped draft snapshot must not authorize the merge");
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  assert.match(issue.currentIntent ?? "", /did not start a ready-head run/);
  assert.match(issue.currentIntent ?? "", /did not rerun or dispatch Actions and did not push/);
  const action = openEscalation(issueId)!;
  assert.ok(action);
  const evidence = JSON.parse(action.evidenceJson!);
  assert.equal(evidence.mergeFailure, true);
  assert.deepEqual(evidence.readyCi, { kind: "ci_unavailable", headSha: HEAD, prNumber: 42 });
  // Bounded: 60s / 15s → exactly four sleeps, then the handoff.
  assert.equal(log.filter((l) => l.startsWith("sleep")).length, 4);
  assert.equal(log.filter((l) => l === "markReady").length, 1);
  assertNoRerunDispatchOrPush();
  const promoted = listWorkflowEventsForIssue(issueId).filter((e) => e.type === READY_PROMOTED_EVENT);
  assert.equal(promoted.length, 1);
  assert.deepEqual(JSON.parse(promoted[0]!.payloadJson!), { headSha: HEAD, prNumber: 42, preRunIds: [1] });
});

test("promotion then merge only after the fresh ready-head run completes green, pinned to the head", async () => {
  useGate(fakeGh({ preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun], [skippedDraftRun, freshRunning], [skippedDraftRun, freshGreen]] }));
  const issueId = await approveIssue();

  assert.equal(getIssue(issueId)!.status, "done");
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD }]);
  const readyAt = log.indexOf("markReady");
  const mergeAt = log.indexOf("merge");
  assert.ok(readyAt >= 0 && mergeAt > readyAt, "promotion is a separate step before the merge");
  // Two waits (nothing fresh, then fresh still running) before the merge.
  assert.equal(log.slice(readyAt, mergeAt).filter((l) => l.startsWith("sleep")).length, 2);
  assertNoRerunDispatchOrPush();
});

test("a failed ready-head run escalates immediately without merging, rerunning, or pushing", async () => {
  useGate(fakeGh({ preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun, freshRed]] }));
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /Ready-head CI failed for abc123: CI #2 \(failure\)/);
  // NOT-1025 (c): a red hold is identified as red and reports the elapsed wait.
  assert.match(getIssue(issueId)!.currentIntent ?? "", /red CI/);
  assert.match(getIssue(issueId)!.currentIntent ?? "", /after waiting 0s/);
  assert.doesNotMatch(getIssue(issueId)!.currentIntent ?? "", /timed out/);
  const evidence = JSON.parse(openEscalation(issueId)!.evidenceJson!);
  assert.equal(evidence.readyCi.kind, "ci_failed");
  assert.equal(log.filter((l) => l.startsWith("sleep")).length, 0);
  assertNoRerunDispatchOrPush();
});

// NOT-1025 repair: a completed red CI run holds promptly on the poll that
// observes it, even while another fresh run (path-filtered Visual) is still
// in-progress. Previously failure detection waited for every fresh run to
// complete, so this shape polled to the ceiling and misreported as a timeout.
test("NOT-1025 repair: red CI plus a still-pending Visual run holds promptly as red, not timeout", async () => {
  useGate(fakeGh({ preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun, freshRed, visualRunning]] }));
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(intent, /Ready-head CI failed for abc123: CI #2 \(failure\)/);
  assert.match(intent, /after waiting 0s \(red CI\)/);
  assert.doesNotMatch(intent, /timed out/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_failed");
  assert.equal(log.filter((l) => l.startsWith("sleep")).length, 0, "holds on the first poll, no waiting for Visual");
  assertNoRerunDispatchOrPush();
});

test("NOT-1025 repair: red observed on a later poll while Visual is still pending holds then, with elapsed time", async () => {
  useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      runsAfterReady: [
        [skippedDraftRun, freshRunning, visualRunning],
        [skippedDraftRun, freshRed, visualRunning],
      ],
    })
  );
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(intent, /Ready-head CI failed for abc123: CI #2 \(failure\)/);
  assert.match(intent, /after waiting 15s \(red CI\)/);
  assert.doesNotMatch(intent, /timed out/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_failed");
  // Exactly one poll interval elapsed before the red was observed — not the 60s ceiling.
  assert.equal(log.filter((l) => l.startsWith("sleep")).length, 1);
  assertNoRerunDispatchOrPush();
});

// NOT-1025: a healthy ready-head run slower than the old 10-minute bound
// (12m 27s, the NOT-1015 shape) must merge with no human intervention when
// the wait runs on the production default ceiling.
test("NOT-1025: green at 12m 27s on the production default ceiling merges without intervention", async () => {
  const GREEN_AT_MS = 12 * 60_000 + 27_000;
  let clockNow: () => number = () => 0;
  const clock = withReadyCiEnvCleared(() =>
    useGateWithProductionTimeout((now) => {
      clockNow = now;
      const gh = fakeGh({ preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun, freshRunning]] });
      const baseList = gh.listRunsForHead.bind(gh);
      gh.listRunsForHead = async (opts) => {
        if (gh.state.draft) return baseList(opts);
        return now() >= GREEN_AT_MS ? [skippedDraftRun, freshGreen] : [skippedDraftRun, freshRunning];
      };
      return gh;
    })
  );
  // The env must stay cleared while finalize reads readyCiConfig.
  const issueId = await withReadyCiEnvClearedAsync(() => approveIssue());

  assert.equal(getIssue(issueId)!.status, "done");
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD }]);
  assert.equal(clock(), GREEN_AT_MS, "the wait lasted exactly until the 12m 27s green");
  assert.equal(clockNow(), GREEN_AT_MS);
  const slept = log.filter((l) => l.startsWith("sleep ")).reduce((sum, l) => sum + Number(l.slice("sleep ".length)), 0);
  assert.equal(slept, GREEN_AT_MS);
  assertNoRerunDispatchOrPush();
});

// NOT-1025 (b/c): CI still pending (queued/in-progress) past the configured
// ceiling holds as a timeout — distinct from red — with the actual elapsed.
test("NOT-1025: CI still pending past the configured ceiling holds as a timed-out wait with elapsed time", async () => {
  useGate(fakeGh({ preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun, freshRunning]] }), 60_000);
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(intent, /ready-head run of CI for abc123 did not finish green/);
  assert.match(intent, /timed out after waiting 1m 0s/);
  assert.match(intent, /timeout/);
  assert.doesNotMatch(intent, /red CI/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
  assert.equal(log.filter((l) => l.startsWith("sleep")).length, 4);
  assertNoRerunDispatchOrPush();
});

// NOT-1025 (a): the ready-head ceiling defaults to at least 45 minutes and
// explicit overrides (dedicated or legacy shared knob) still win.
test("NOT-1025: readyCiConfig defaults to at least 45 minutes and preserves explicit overrides", () => {
  withReadyCiEnvCleared(() => {
    assert.ok(readyCiConfig.timeoutMs >= 45 * 60_000, `default ${readyCiConfig.timeoutMs}ms is under 45m`);
    assert.equal(readyCiConfig.timeoutMs, 45 * 60_000);
  });
  const saved = process.env.CHECKS_POLL_TIMEOUT_MS;
  const savedReady = process.env.READY_CI_TIMEOUT_MS;
  try {
    delete process.env.READY_CI_TIMEOUT_MS;
    process.env.CHECKS_POLL_TIMEOUT_MS = "12345";
    assert.equal(readyCiConfig.timeoutMs, 12_345, "legacy CHECKS_POLL_TIMEOUT_MS override preserved");
    process.env.READY_CI_TIMEOUT_MS = "6789";
    assert.equal(readyCiConfig.timeoutMs, 6_789, "dedicated READY_CI_TIMEOUT_MS override wins");
  } finally {
    if (saved === undefined) delete process.env.CHECKS_POLL_TIMEOUT_MS;
    else process.env.CHECKS_POLL_TIMEOUT_MS = saved;
    if (savedReady === undefined) delete process.env.READY_CI_TIMEOUT_MS;
    else process.env.READY_CI_TIMEOUT_MS = savedReady;
  }
});

test("NOT-1025: formatReadyCiElapsed renders minutes and seconds", () => {
  assert.equal(formatReadyCiElapsed(0), "0s");
  assert.equal(formatReadyCiElapsed(747_000), "12m 27s");
  assert.equal(formatReadyCiElapsed(60_000), "1m 0s");
  assert.equal(formatReadyCiElapsed(45 * 60_000), "45m 0s");
});

test("an unreadable Actions API before promotion is a handoff, and the PR stays draft", async () => {
  const gh = fakeGh({ listThrows: "HTTP 403: Resource not accessible by personal access token" });
  useGate(gh);
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(gh.state.draft, true, "never promote when the ready run cannot be observed");
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
  assertNoRerunDispatchOrPush();
});

test("retry_merge after the handoff resumes the same head's wait: the skipped run still cannot authorize", async () => {
  const gh = fakeGh({ preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun]] });
  useGate(gh);
  const issueId = await approveIssue();
  assert.equal(gh.state.draft, false, "first finalize promoted the PR");

  // Operator retries while Actions still has not run: the recorded pre-promotion
  // ids keep the skipped run out, so it escalates again — no merge.
  let action = openEscalation(issueId)!;
  let resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "retry_merge");
  assert.equal(resolved.ok, true);
  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(log.filter((l) => l === "markReady").length, 1, "already-ready PR is not promoted again");

  // Actions eventually ran green on the same head: the next retry merges.
  useGate(fakeGh({ draft: false, runsAfterReady: [[skippedDraftRun, freshGreen]] }));
  action = openEscalation(issueId)!;
  resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "retry_merge");
  assert.equal(resolved.ok, true);
  assert.equal(getIssue(issueId)!.status, "done");
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD }]);
  assertNoRerunDispatchOrPush();
});

/** NOT-747: a confirmed move is routed to exactly one re-review pinned to the new head. */
function assertReReviewPinnedTo(issueId: string, sha: string) {
  assert.equal(openEscalation(issueId), undefined, "a confirmed move is a re-review, not an operator handoff");
  assert.equal(getIssue(issueId)!.status, "reviewing");
  assert.equal(getIssue(issueId)!.headSha, sha);
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.kind, "reviewer");
  assert.equal((JSON.parse(pending[0]!.payloadJson!) as { inputSha: string }).inputSha, sha);
  const moved = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "auto_merge.head_moved");
  assert.equal(moved.length, 1);
  assert.equal(JSON.parse(moved[0]!.payloadJson!).currentHeadSha, sha);
}

test("a head that moved after review is never merged; NOT-747: it is re-reviewed", async () => {
  useGate(fakeGh({ head: "def456" }));
  const issueId = await approveIssue();
  assert.equal(mergeCalls.length, 0);
  assertReReviewPinnedTo(issueId, "def456");
  assertNoRerunDispatchOrPush();
});

test("a head pushed while ready-head CI ran is never merged; NOT-747: it is re-reviewed", async () => {
  useGate(fakeGh({ head: [HEAD, "def456"], preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun, freshGreen]] }));
  const issueId = await approveIssue();
  assert.equal(mergeCalls.length, 0);
  assertReReviewPinnedTo(issueId, "def456");
  assertNoRerunDispatchOrPush();
});

test("a repo whose CI does not run on ready_for_review keeps promote-then-merge (draft run was real)", async () => {
  useGate(fakeGh({ gated: false, preRuns: [freshGreen] }));
  const issueId = await approveIssue();
  assert.equal(getIssue(issueId)!.status, "done");
  assert.deepEqual(log.filter((l) => l === "markReady" || l === "merge"), ["markReady", "merge"]);
  assert.equal(log.filter((l) => l.startsWith("listRuns")).length, 0);
});

test("an unrelated fresh green run never authorizes the merge while the CI run is absent", async () => {
  // Listing is eventually consistent: `Visual` registered and finished green,
  // `CI` never shows up inside the bound → handoff, no merge.
  useGate(fakeGh({ preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun, visualGreen]] }));
  const issueId = await approveIssue();
  assert.equal(mergeCalls.length, 0, "a green Visual run must not stand in for CI");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /did not start a ready-head run of CI for abc123/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
  assert.equal(log.filter((l) => l.startsWith("sleep")).length, 4);
  assertNoRerunDispatchOrPush();
});

test("an unrelated green run first, then CI pending, then CI green: merges only after CI", async () => {
  useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      runsAfterReady: [
        [skippedDraftRun, visualGreen],
        [skippedDraftRun, visualGreen, freshRunning],
        [skippedDraftRun, visualGreen, freshGreen],
      ],
    })
  );
  const issueId = await approveIssue();
  assert.equal(getIssue(issueId)!.status, "done");
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD }]);
  const readyAt = log.indexOf("markReady");
  const mergeAt = log.indexOf("merge");
  assert.equal(log.slice(readyAt, mergeAt).filter((l) => l.startsWith("sleep")).length, 2);
  assertNoRerunDispatchOrPush();
});

test("a skipped CI run on the ready head cannot authorize the merge", async () => {
  const freshSkipped: ReadyCiRun = { ...freshGreen, conclusion: "skipped" };
  useGate(fakeGh({ preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun, freshSkipped, visualGreen]] }));
  const issueId = await approveIssue();
  assert.equal(mergeCalls.length, 0);
  assert.match(getIssue(issueId)!.currentIntent ?? "", /ready-head run of CI for abc123 did not finish green/);
});

test("unknown workflow triggers fail closed: promote, then hand off without merging", async () => {
  useGate(fakeGh({ gated: null, preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun]] }));
  const issueId = await approveIssue();
  assert.equal(mergeCalls.length, 0);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
});

test("workflowRunsOnReadyForReview reads the on: block only", () => {
  assert.equal(
    workflowRunsOnReadyForReview(
      "name: CI\non:\n  pull_request:\n    types: [opened, synchronize, reopened, ready_for_review]\njobs: {}\n"
    ),
    true
  );
  assert.equal(workflowRunsOnReadyForReview("on:\n  pull_request:\n    branches: [main]\njobs:\n  ready_for_review: {}\n"), false);
  assert.equal(workflowRunsOnReadyForReview("on:\n  push: # ready_for_review\njobs: {}\n"), false);
  assert.equal(workflowRunsOnReadyForReview("jobs: {}\n"), false);
});

test("workflowName and workflowPullRequestPathFiltered read the trigger shape", () => {
  assert.equal(workflowName("# c\nname: \"My CI\" # x\non: push\n"), "My CI");
  assert.equal(workflowName("on: push\njobs:\n  a:\n    name: job\n"), null);
  const filtered = "on:\n  pull_request:\n    types: [ready_for_review]\n    paths-ignore:\n      - docs/**\n";
  assert.equal(workflowPullRequestPathFiltered(filtered), true);
  // A `paths` filter on push only does not make the pull_request trigger optional.
  const pushOnly =
    "on:\n  push:\n    paths: [src/**]\n  pull_request:\n    types: [ready_for_review]\njobs:\n  a:\n    paths: x\n";
  assert.equal(workflowPullRequestPathFiltered(pushOnly), false);
});

test("this repo: CI is the required ready-head workflow, Visual is path-filtered", () => {
  const root = path.resolve(import.meta.dirname, "../../../..");
  const read = (f: string) => fs.readFileSync(path.join(root, ".github/workflows", f), "utf8");
  assert.equal(workflowName(read("ci.yml")), "CI");
  assert.equal(workflowPullRequestPathFiltered(read("ci.yml")), false);
  assert.equal(workflowName(read("visual.yml")), "Visual");
  assert.equal(workflowPullRequestPathFiltered(read("visual.yml")), true);
});

test("this repo's own ci.yml and visual.yml are draft-gated", () => {
  const root = path.resolve(import.meta.dirname, "../../../..");
  for (const file of ["ci.yml", "visual.yml"]) {
    const content = fs.readFileSync(path.join(root, ".github/workflows", file), "utf8");
    assert.equal(workflowRunsOnReadyForReview(content), true, file);
  }
});
