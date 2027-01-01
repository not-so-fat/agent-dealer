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
  realReadyCiGh,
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
type ReadyCiJob = import("./ready-ci-gate.js").ReadyCiJob;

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
  /** NOT-1050: when set, the fake answers ancestry reads (tip null = unknown tip, ancestor null = unknown ancestry). */
  ancestry?: { tip?: string | null; ancestor?: boolean | null };
  /** Ancestry answers once the PR is no longer draft (promotion landed a base). */
  ancestryAfterReady?: { tip?: string | null; ancestor?: boolean | null };
  /** NOT-1543: tree-equivalence answer for an ancestry miss; null (default when the ancestry seam is present) = undeterminable. */
  treeMatches?: boolean | null;
  /** Throw once this many post-ready reads have succeeded (unreadable API after promotion). */
  listThrowsAfterReady?: number;
  /** Required (non-path-filtered) ready workflows by name; defaults to CI only. */
  requiredNames?: string[];
  /** Per `listJobsForRun` call (the last entry repeats); defaults to no jobs. */
  jobsAfterReady?: ReadyCiJob[][];
  /** NOT-1060: live PR base target per `viewPr` call (the last entry repeats); null = missing identity. Defaults to "main". */
  baseRefName?: string | null | string[];
}): ReadyCiGh & { state: { draft: boolean } } {
  const state = { draft: opts.draft ?? true };
  const heads = Array.isArray(opts.head) ? [...opts.head] : [opts.head ?? HEAD];
  const bases =
    opts.baseRefName === undefined ? ["main"] : Array.isArray(opts.baseRefName) ? [...opts.baseRefName] : [opts.baseRefName];
  let afterIdx = 0;
  let jobsIdx = 0;
  return {
    state,
    async viewPr() {
      log.push("viewPr");
      const head = heads.length > 1 ? heads.shift()! : heads[0]!;
      const baseRefName = bases.length > 1 ? bases.shift()! : bases[0]!;
      return { isDraft: state.draft, headSha: head, state: "OPEN", baseRefName };
    },
    async markReady() {
      log.push("markReady");
      state.draft = false;
    },
    async listRunsForHead({ headSha }) {
      log.push(`listRuns ${headSha}`);
      if (opts.listThrows) throw Object.assign(new Error(opts.listThrows), { stderr: opts.listThrows });
      if (state.draft) return opts.preRuns ?? [];
      if (opts.listThrowsAfterReady != null && afterIdx >= opts.listThrowsAfterReady) {
        throw Object.assign(new Error("HTTP 503: Actions unavailable"), { stderr: "HTTP 503: Actions unavailable" });
      }
      const seq = opts.runsAfterReady ?? [opts.preRuns ?? []];
      const runs = seq[Math.min(afterIdx, seq.length - 1)]!;
      afterIdx++;
      return runs;
    },
    async listJobsForRun({ runId }) {
      log.push(`listJobs ${runId}`);
      const seq = opts.jobsAfterReady ?? [[]];
      const jobs = seq[Math.min(jobsIdx, seq.length - 1)]!;
      jobsIdx++;
      return jobs;
    },
    async readyWorkflows() {
      const gated = opts.gated === undefined ? true : opts.gated;
      if (gated == null) return null;
      if (!gated) return [];
      // Mirrors this repo: `CI` always runs on ready; `Visual` is path-filtered.
      const requiredNames = opts.requiredNames ?? ["CI"];
      return [
        ...requiredNames.map((name) => ({ name, pathFiltered: false })),
        { name: "Visual", pathFiltered: true },
      ];
    },
    ...(opts.ancestry || opts.ancestryAfterReady
      ? {
          async latestBaseTip() {
            log.push("latestBaseTip");
            const now = !state.draft && opts.ancestryAfterReady ? opts.ancestryAfterReady : opts.ancestry;
            return now?.tip === undefined ? "base-tip" : now!.tip;
          },
          async isAncestor({ ancestor, descendant }: { ancestor: string; descendant: string }) {
            log.push(`isAncestor ${ancestor} in ${descendant}`);
            const now = !state.draft && opts.ancestryAfterReady ? opts.ancestryAfterReady : opts.ancestry;
            return now?.ancestor === undefined ? true : now!.ancestor;
          },
          async mergeResultTreeMatchesHead({ baseSha, headSha }: { baseSha: string; headSha: string }) {
            log.push(`mergeResultTreeMatchesHead ${baseSha} in ${headSha}`);
            return opts.treeMatches ?? null;
          },
        }
      : {}),
  };
}

/** Inject the real gate with a fake GitHub and a virtual clock (no real sleeping). */
function useGate(gh: ReadyCiGh, timeoutMs = 60_000, intervalMs = 15_000, stallTimeoutMs?: number) {
  let clock = 0;
  setReadyCiGateForTests((o) =>
    promoteAndAwaitReadyCi({
      ...o,
      timeoutMs,
      ...(stallTimeoutMs !== undefined ? { stallTimeoutMs } : {}),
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
  const keys = ["READY_CI_TIMEOUT_MS", "READY_CI_STALL_TIMEOUT_MS", "CHECKS_POLL_TIMEOUT_MS", "CHECKS_POLL_INTERVAL_MS"] as const;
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
  const keys = ["READY_CI_TIMEOUT_MS", "READY_CI_STALL_TIMEOUT_MS", "CHECKS_POLL_TIMEOUT_MS", "CHECKS_POLL_INTERVAL_MS"] as const;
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

function newIssue(repo = fixtureRepo, baseBranch = "main"): string {
  return createIssue({
    title: "Ready CI",
    description: "d",
    acceptanceCriteria: "It works",
    repo,
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch,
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

async function approveIssue(repo = fixtureRepo, head = HEAD, baseBranch = "main"): Promise<string> {
  const issueId = newIssue(repo, baseBranch);
  startWorkflow(issueId);
  await complete(issueId, {
    kind: "clean_handoff",
    branch: "issue-1",
    headSha: head,
    baseSha: "base1",
    prNumber: 42,
    prUrl: "https://gh/pr/42",
  });
  await complete(issueId, { kind: "verdict", result: { ...approve(), headSha: head } });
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

// NOT-1044: a fresh required run still queued/in-progress when the normal
// window (60s here) expires is tracked by id/head and keeps polling at the
// normal positive cadence past the window — no early hold at the deadline
// and no merge before its verdict. This replaces the NOT-1025
// pending-at-ceiling expectation (a timeout hold at 60s).
test("ready-head past window: green after the window merges once on the tracked run with no early hold or merge", async () => {
  const clockOf = useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      // Polls at t=0/15/30/45/60s (60s = deadline) still running; green at 75s.
      runsAfterReady: [
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshGreen],
      ],
    }),
    60_000,
    15_000,
    600_000
  );
  const issueId = await approveIssue();

  assert.equal(getIssue(issueId)!.status, "done", "crossing the deadline must not hold a tracked pending run");
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD }], "exactly one merge, pinned to the head");
  assert.equal(openEscalation(issueId), undefined, "no premature needs_human hold at the deadline");
  assert.equal(clockOf(), 75_000, "the wait crossed the 60s window and merged on the 75s verdict poll");
  const sleeps = log.filter((l) => l.startsWith("sleep ")).map((l) => Number(l.slice("sleep ".length)));
  assert.equal(sleeps.length, 5);
  assert.ok(sleeps.every((ms) => ms > 0), `past-window polls keep a positive interval, got ${sleeps.join(",")}`);
  assertNoRerunDispatchOrPush();
});

// NOT-1044: if the tracked run finishes red after the window, the verdict
// poll uses the existing ci_failed handling immediately, unmerged.
test("ready-head past window: red after the window holds as ci_failed on the verdict poll without merging", async () => {
  const clockOf = useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      // Polls at t=0/15/30/45/60s (60s = deadline) still running; red at 75s.
      runsAfterReady: [
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRed],
      ],
    }),
    60_000,
    15_000,
    600_000
  );
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(intent, /Ready-head CI failed for abc123: CI #2 \(failure\)/);
  assert.match(intent, /after waiting 1m 15s \(red CI\)/);
  assert.doesNotMatch(intent, /timed out/);
  assert.doesNotMatch(intent, /stalled/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_failed");
  assert.equal(clockOf(), 75_000, "ci_failed lands on the 75s verdict poll, past the 60s window");
  const sleeps = log.filter((l) => l.startsWith("sleep ")).map((l) => Number(l.slice("sleep ".length)));
  assert.equal(sleeps.length, 5);
  assert.ok(sleeps.every((ms) => ms > 0), `past-window polls keep a positive interval, got ${sleeps.join(",")}`);
  assertNoRerunDispatchOrPush();
});

// NOT-1044 repair: the run first observed pending for a required workflow is
// the tracked run — a later same-workflow run cannot substitute for its
// verdict, even when the tracked run completes skipped and the later run
// completes green with every fresh run completed.
test("ready-head past window: a later same-workflow green run cannot substitute for the tracked run", async () => {
  const ci2Skipped: ReadyCiRun = { id: 2, status: "completed", conclusion: "skipped", event: "pull_request", name: "CI" };
  const ci3Pending: ReadyCiRun = { id: 3, status: "in_progress", conclusion: null, event: "pull_request", name: "CI" };
  const ci3Green: ReadyCiRun = { id: 3, status: "completed", conclusion: "success", event: "pull_request", name: "CI" };
  const clockOf = useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      // t=0: #2 pending (tracked/pinned). t=15: #3 also pending. t=30: #2
      // completed skipped, #3 completed green — all completed, but #3's green
      // must not satisfy the tracked #2. Repeats to the 60s deadline.
      runsAfterReady: [
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning, ci3Pending],
        [skippedDraftRun, ci2Skipped, ci3Green],
      ],
    }),
    60_000,
    15_000,
    600_000
  );
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0, "a substitute run's green must never authorize the merge");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(intent, /did not finish green within 1 min/);
  assert.doesNotMatch(intent, /stalled/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
  assert.equal(clockOf(), 60_000, "holds on the original window once every run has completed");
  assertNoRerunDispatchOrPush();
});

// NOT-1044 repair: unavailable evidence keeps the original window. A pending
// run observed before the deadline does not extend the wait when the
// deadline poll cannot read Actions — the original timeout verdict stands
// instead of polling on to the stall bound.
test("ready-head past window: an unreadable Actions read at the deadline keeps the original window verdict", async () => {
  const clockOf = useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      runsAfterReady: [[skippedDraftRun, freshRunning]],
      // Polls at t=0/15/30/45s read the pending run; the t=60s deadline poll throws.
      listThrowsAfterReady: 4,
    }),
    60_000,
    15_000,
    600_000
  );
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(intent, /timed out after waiting 1m 0s/);
  assert.match(intent, /last Actions read failed: HTTP 503: Actions unavailable/);
  assert.doesNotMatch(intent, /stalled/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
  assert.equal(clockOf(), 60_000, "the original window verdict lands at the deadline, not the stall bound");
  const sleeps = log.filter((l) => l.startsWith("sleep ")).map((l) => Number(l.slice("sleep ".length)));
  assert.equal(sleeps.length, 4);
  assert.ok(sleeps.every((ms) => ms > 0));
  assertNoRerunDispatchOrPush();
});

// NOT-1044 stall branch: identical polls never reset the inactivity clock,
// a queued→in-progress transition (genuine progress) does, and past the
// window only inactivity beyond the stall bound holds — naming the stuck
// reason, run id, head, and inactive duration, without merging.
test("ready-head past window: stall expiry holds with run id, head and inactive duration; progress resets the clock", async () => {
  const freshQueued: ReadyCiRun = { id: 2, status: "queued", conclusion: null, event: "pull_request", name: "CI" };
  const clockOf = useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      // t=0/15/30/45 queued (identical: no resets), t=60 in_progress at the
      // deadline (progress: clock resets), t=75/90 in_progress identical
      // (inactive reaches the 30s stall bound at t=90).
      runsAfterReady: [
        [skippedDraftRun, freshQueued],
        [skippedDraftRun, freshQueued],
        [skippedDraftRun, freshQueued],
        [skippedDraftRun, freshQueued],
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, freshRunning],
      ],
    }),
    60_000,
    15_000,
    30_000
  );
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(intent, /stalled/);
  assert.match(intent, /CI run #2/);
  assert.match(intent, /abc123/);
  assert.match(intent, /no progress for 30s/);
  assert.match(intent, /inactive 30s/);
  assert.doesNotMatch(intent, /red CI/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
  // 90s (60s progress + 30s inactivity) proves the transition reset the
  // clock and the identical t=75 poll did not.
  assert.equal(clockOf(), 90_000);
  const sleeps = log.filter((l) => l.startsWith("sleep ")).map((l) => Number(l.slice("sleep ".length)));
  assert.equal(sleeps.length, 6);
  assert.ok(sleeps.every((ms) => ms === 15_000));
  assertNoRerunDispatchOrPush();
});

// NOT-1044 repair (round 3): a pending tracked run must not extend the wait
// when another required workflow has no fresh run at all — missing runs keep
// the original window even while a sibling required run is still pending.
test("ready-head past window: pending CI plus a missing required Lint run keeps the original window", async () => {
  const clockOf = useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      requiredNames: ["CI", "Lint"],
      // CI fresh-pending on every poll; Lint never starts a ready-head run.
      runsAfterReady: [[skippedDraftRun, freshRunning]],
    }),
    60_000,
    15_000,
    600_000
  );
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(intent, /did not start a ready-head run of Lint for abc123/);
  assert.match(intent, /timed out after waiting 1m 0s/);
  assert.doesNotMatch(intent, /stalled/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
  assert.equal(clockOf(), 60_000, "the missing Lint run holds at the original window despite pending CI");
  const sleeps = log.filter((l) => l.startsWith("sleep ")).map((l) => Number(l.slice("sleep ".length)));
  assert.equal(sleeps.length, 4);
  assert.ok(sleeps.every((ms) => ms > 0));
  assertNoRerunDispatchOrPush();
});

// NOT-1044 repair: a pending tracked run must not extend the wait when
// another required workflow's only fresh evidence is a completed skipped
// run — skipped cannot authorize a merge, so it is unavailable evidence
// and keeps the original window (presence in the poll is not coverage).
test("ready-head past window: pending CI plus a skipped required Lint run keeps the original window", async () => {
  const lintSkipped: ReadyCiRun = { id: 4, status: "completed", conclusion: "skipped", event: "pull_request", name: "Lint" };
  const clockOf = useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      requiredNames: ["CI", "Lint"],
      // CI fresh-pending on every poll; Lint's only fresh run completed skipped.
      runsAfterReady: [[skippedDraftRun, freshRunning, lintSkipped]],
    }),
    60_000,
    15_000,
    600_000
  );
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(intent, /did not finish green within 1 min/);
  assert.match(intent, /timed out after waiting 1m 0s/);
  assert.doesNotMatch(intent, /stalled/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
  assert.equal(clockOf(), 60_000, "the skipped Lint run holds at the original window despite pending CI");
  const sleeps = log.filter((l) => l.startsWith("sleep ")).map((l) => Number(l.slice("sleep ".length)));
  assert.equal(sleeps.length, 4);
  assert.ok(sleeps.every((ms) => ms > 0));
  assertNoRerunDispatchOrPush();
});

// NOT-1044 repair (round 3): job advancement inside a run that stays
// in_progress is genuine progress and resets the inactivity clock; identical
// job reads do not. Without job awareness the clock starts at t=0 and the
// 30s stall bound fires at the 60s deadline; with it, the t=60 job
// advancement resets the clock and identical polls at t=75/90 stall at 90s.
test("ready-head past window: job advancement resets the stall clock while identical job polls do not", async () => {
  const job = (id: number, name: string, status: string, conclusion: string | null = null): ReadyCiJob => ({
    id,
    name,
    status,
    conclusion,
  });
  const buildQueued = [job(11, "build", "queued")];
  const buildRunning = [job(11, "build", "in_progress")];
  const buildRunningTestQueued = [job(11, "build", "in_progress"), job(12, "test", "queued")];
  const clockOf = useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      // The run itself stays in_progress on every poll; only its jobs move.
      runsAfterReady: [[skippedDraftRun, freshRunning]],
      // One jobs read per poll: t=0 queued, t=15 identical, t=30 build starts
      // (progress), t=45 identical, t=60 test job appears (progress at the
      // deadline), t=75/90 identical (inactive reaches the 30s bound at 90s).
      jobsAfterReady: [
        buildQueued,
        buildQueued,
        buildRunning,
        buildRunning,
        buildRunningTestQueued,
        buildRunningTestQueued,
        buildRunningTestQueued,
      ],
    }),
    60_000,
    15_000,
    30_000
  );
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.match(intent, /stalled/);
  assert.match(intent, /CI run #2/);
  assert.match(intent, /abc123/);
  assert.match(intent, /no progress for 30s/);
  assert.match(intent, /inactive 30s/);
  assert.doesNotMatch(intent, /red CI/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
  // 90s proves both halves: job advancement at t=30/t=60 reset the clock
  // (else a stall at the 60s deadline), and the identical t=75 read did not
  // (else the stall would land at 105s).
  assert.equal(clockOf(), 90_000);
  const sleeps = log.filter((l) => l.startsWith("sleep ")).map((l) => Number(l.slice("sleep ".length)));
  assert.equal(sleeps.length, 6);
  assert.ok(sleeps.every((ms) => ms === 15_000));
  assertNoRerunDispatchOrPush();
});

// NOT-1025 (a): the ready-head ceiling defaults to at least 45 minutes and
// explicit overrides (dedicated or legacy shared knob) still win.
test("NOT-1025: readyCiConfig defaults to at least 45 minutes and preserves explicit overrides", () => {
  withReadyCiEnvCleared(() => {
    assert.ok(readyCiConfig.timeoutMs >= 45 * 60_000, `default ${readyCiConfig.timeoutMs}ms is under 45m`);
    assert.equal(readyCiConfig.timeoutMs, 45 * 60_000);
    // NOT-1044: stall bound defaults to 5_400_000ms (90m) when unset.
    assert.equal(readyCiConfig.stallTimeoutMs, 5_400_000);
  });
  const saved = process.env.CHECKS_POLL_TIMEOUT_MS;
  const savedReady = process.env.READY_CI_TIMEOUT_MS;
  const savedStall = process.env.READY_CI_STALL_TIMEOUT_MS;
  try {
    delete process.env.READY_CI_TIMEOUT_MS;
    process.env.CHECKS_POLL_TIMEOUT_MS = "12345";
    assert.equal(readyCiConfig.timeoutMs, 12_345, "legacy CHECKS_POLL_TIMEOUT_MS override preserved");
    process.env.READY_CI_TIMEOUT_MS = "6789";
    assert.equal(readyCiConfig.timeoutMs, 6_789, "dedicated READY_CI_TIMEOUT_MS override wins");
    // NOT-1044: a positive integer override wins; invalid values fall back.
    process.env.READY_CI_STALL_TIMEOUT_MS = "45000";
    assert.equal(readyCiConfig.stallTimeoutMs, 45_000, "READY_CI_STALL_TIMEOUT_MS override wins");
    for (const bad of ["0", "-1", "abc", "1.5", ""]) {
      process.env.READY_CI_STALL_TIMEOUT_MS = bad;
      assert.equal(readyCiConfig.stallTimeoutMs, 5_400_000, `invalid stall bound ${JSON.stringify(bad)} falls back`);
    }
    delete process.env.READY_CI_STALL_TIMEOUT_MS;
    assert.equal(readyCiConfig.stallTimeoutMs, 5_400_000, "unset stall bound falls back to the default");
  } finally {
    if (saved === undefined) delete process.env.CHECKS_POLL_TIMEOUT_MS;
    else process.env.CHECKS_POLL_TIMEOUT_MS = saved;
    if (savedReady === undefined) delete process.env.READY_CI_TIMEOUT_MS;
    else process.env.READY_CI_TIMEOUT_MS = savedReady;
    if (savedStall === undefined) delete process.env.READY_CI_STALL_TIMEOUT_MS;
    else process.env.READY_CI_STALL_TIMEOUT_MS = savedStall;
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

// NOT-1050: a stale draft is synced (or held) BEFORE promotion — the gate
// never marks it ready and never starts a wait on the stale head.
test("NOT-1050: stale base ancestry blocks promotion and any wait on the stale head", async () => {
  const gh = fakeGh({
    preRuns: [skippedDraftRun],
    runsAfterReady: [[skippedDraftRun, freshGreen]],
    ancestry: { tip: "base-tip-2", ancestor: false },
  });
  useGate(gh);
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(log.filter((l) => l === "markReady").length, 0, "stale head is never promoted");
  assert.equal(log.filter((l) => l.startsWith("listRuns")).length, 0, "no CI wait starts on the stale head");
  assert.equal(log.filter((l) => l.startsWith("sleep")).length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  // The shared sync refuses here (the fixture branch was never pushed to a
  // real origin), so the hold says so instead of promoting.
  assert.match(getIssue(issueId)!.currentIntent ?? "", /could not sync/);
  assert.ok(log.some((l) => l.startsWith("isAncestor base-tip-2 in abc123")));
});

// NOT-1050 (repair round 5): the base advances while promotion is in
// flight. The pre-promotion check passed on the old tip, so the gate must
// re-read ancestry after `gh pr ready` and return `base_stale` without ever
// listing or sleeping on the now-stale head.
test("NOT-1050: base advancing during promotion returns base_stale before any wait on the stale head", async () => {
  const gh = fakeGh({
    preRuns: [skippedDraftRun],
    runsAfterReady: [[skippedDraftRun, freshGreen]],
    ancestry: { tip: "base-tip", ancestor: true },
    ancestryAfterReady: { tip: "base-tip-2", ancestor: false },
  });
  useGate(gh);
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(log.filter((l) => l === "markReady").length, 1, "the draft was promoted once");
  assert.equal(
    log.filter((l) => l.startsWith("listRuns")).length,
    1,
    "only the pre-promotion snapshot listed runs; the polling wait never started"
  );
  assert.equal(log.filter((l) => l.startsWith("sleep")).length, 0, "no wait slept on the stale head");
  assert.ok(log.some((l) => l.startsWith("isAncestor base-tip-2 in abc123")), "post-promotion ancestry was re-read");
  // NOT-1543: an undeterminable tree equivalence (null) keeps the
  // NOT-1050 stale verdict — it must not degrade into an unknown hold.
  assert.ok(
    log.some((l) => l.startsWith("mergeResultTreeMatchesHead base-tip-2 in abc123")),
    "tree equivalence was consulted on the ancestry miss"
  );
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /could not sync/);
});

test("NOT-1050: unknown base ancestry fails closed before promotion", async () => {
  const gh = fakeGh({ preRuns: [skippedDraftRun], ancestry: { tip: "base-tip", ancestor: null } });
  useGate(gh);
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(log.filter((l) => l === "markReady").length, 0, "unknown ancestry never promotes");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /Cannot verify that the latest main tip is an ancestor/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
});

// NOT-1060 direction 1: the PR was published against main and its run went
// green there; a maintainer then retargets it to release. The saved-branch
// ancestry check cannot see that, so the earlier green run must not merge.
test("NOT-1060: PR retargeted from main to release after publication holds despite the earlier green run", async () => {
  useGate(fakeGh({ draft: false, baseRefName: "release", runsAfterReady: [[freshGreen]] }));
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0, "a retargeted PR never merges on the old target's green run");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /PR base target changed from the approved main to release/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "base_mismatch");
  assert.equal(log.filter((l) => l.startsWith("listRuns")).length, 0, "the first guard holds before any run is read");
  assert.equal(log.filter((l) => l === "markReady").length, 0, "no promotion on a retargeted PR");
  assertNoRerunDispatchOrPush();
});

// NOT-1060 direction 2 (reverse): the saved branch is a workflow-less
// integration branch, but the live target is main — which added CI (already
// in the head) with a failing run available. Reading the saved branch's
// workflows alone would proceed without ever looking at that red run.
test("NOT-1060: live target main under a workflow-less saved release branch holds without reading runs", async () => {
  useGate(fakeGh({ gated: false, baseRefName: "main", runsAfterReady: [[freshRed]] }));
  const issueId = await approveIssue(fixtureRepo, HEAD, "release");

  assert.equal(mergeCalls.length, 0, "the workflow-less saved branch must not authorize the merge");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /PR base target changed from the approved release to main/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "base_mismatch");
  assert.equal(log.filter((l) => l.startsWith("listRuns")).length, 0, "no runs are read once identity mismatches");
  assert.equal(log.filter((l) => l === "markReady").length, 0, "no promotion on a retargeted PR");
  assertNoRerunDispatchOrPush();
});

// NOT-1060: a view with no base identity at all (missing baseRefName) fails
// closed at the first guard — before the promotion snapshot lands.
test("NOT-1060: missing baseRefName identity holds before promotion with no merge", async () => {
  const gh = fakeGh({ baseRefName: null, preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun, freshGreen]] });
  useGate(gh);
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /baseRefName is missing/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "base_mismatch");
  assert.equal(gh.state.draft, true, "never promoted when the base identity is missing");
  assert.equal(log.filter((l) => l.startsWith("listRuns")).length, 0, "no snapshot or wait starts");
  assert.equal(listWorkflowEventsForIssue(issueId).filter((e) => e.type === READY_PROMOTED_EVENT).length, 0, "no promotion snapshot is recorded");
  assertNoRerunDispatchOrPush();
});

// NOT-1060: the retarget lands while CI runs. The green wait completes, but
// the post-wait view shows the new target — the merge must still hold.
test("NOT-1060: retarget during the CI wait holds after green instead of merging", async () => {
  useGate(fakeGh({ draft: false, baseRefName: ["main", "release"], runsAfterReady: [[freshGreen]] }));
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0, "green on the old target cannot merge onto the new one");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /PR base target changed from the approved main to release/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "base_mismatch");
  assert.equal(log.filter((l) => l.startsWith("listRuns")).length, 1, "the green run was read before the post-wait guard held");
  assertNoRerunDispatchOrPush();
});

// NOT-1050: concurrency cancellation during the wait — a base push replaces
// the tracked head and cancels its run. The gate re-reads the head before
// classifying and routes one re-review pinned to the new head: no merge, no
// ci_failed escalation, and no repair work item.
test("NOT-1050: a cancelled run on a replaced head routes to re-review as head_moved, never ci_failed", async () => {
  const cancelled: ReadyCiRun = { id: 2, status: "completed", conclusion: "cancelled", event: "pull_request", name: "CI" };
  useGate(
    fakeGh({
      head: [HEAD, "def456"],
      preRuns: [skippedDraftRun],
      runsAfterReady: [
        [skippedDraftRun, freshRunning],
        [skippedDraftRun, cancelled],
      ],
    })
  );
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0, "the cancelled stale head never merges");
  assertReReviewPinnedTo(issueId, "def456");
  assert.equal(openEscalation(issueId), undefined, "no ci_failed escalation for a superseded head");
  const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
  assert.ok(pending.every((i) => i.kind === "reviewer"), "no spurious repair round queued");
  assertNoRerunDispatchOrPush();
});

// NOT-1406: a cancelled run on the same head with no successful duplicate is
// never red CI. The gate waits the full window for a fresh run, then holds
// reporting the run as cancelled (ci_unavailable), not "Ready-head CI failed".
test("NOT-1406: a cancelled run on the same head with no duplicate waits and reports cancelled, never red CI", async () => {
  const cancelled: ReadyCiRun = { id: 2, status: "completed", conclusion: "cancelled", event: "pull_request", name: "CI" };
  useGate(fakeGh({ preRuns: [skippedDraftRun], runsAfterReady: [[skippedDraftRun, cancelled]] }));
  const issueId = await approveIssue();

  assert.equal(mergeCalls.length, 0);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const intent = getIssue(issueId)!.currentIntent ?? "";
  assert.doesNotMatch(intent, /Ready-head CI failed/);
  assert.doesNotMatch(intent, /red CI/);
  assert.match(intent, /CI #2 \(cancelled\)/);
  assert.match(intent, /cancelled, not( a)? failed|reported as cancelled/);
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, "ci_unavailable");
  // It waited out the 60s window for a fresh run instead of holding at once.
  assert.equal(log.filter((l) => l.startsWith("sleep")).length, 4);
  assertNoRerunDispatchOrPush();
});

// NOT-1406: the incident shape — two pull_request events at the same head,
// the workflow's concurrency group cancels the first run, and the duplicate
// run of the same workflow at the same head passes. The cancelled run does
// not count as red and the successful duplicate counts for the workflow,
// even though the cancelled run was the first one observed pending (pinned).
test("NOT-1406: a concurrency-cancelled run does not mask a duplicate green run at the same head", async () => {
  const firstPending: ReadyCiRun = { id: 5, status: "in_progress", conclusion: null, event: "pull_request", name: "CI" };
  const firstCancelled: ReadyCiRun = { ...firstPending, status: "completed", conclusion: "cancelled" };
  const duplicatePending: ReadyCiRun = { id: 6, status: "in_progress", conclusion: null, event: "pull_request", name: "CI" };
  const duplicateGreen: ReadyCiRun = { ...duplicatePending, status: "completed", conclusion: "success" };
  useGate(
    fakeGh({
      preRuns: [skippedDraftRun],
      // The duplicate appears (listed first) before the first run's
      // cancellation is observed, so the cancelled run is the pinned one
      // when the duplicate starts; its green must still count.
      runsAfterReady: [
        [skippedDraftRun, firstPending],
        [skippedDraftRun, duplicatePending, firstCancelled],
        [skippedDraftRun, duplicateGreen, firstCancelled],
      ],
    })
  );
  const issueId = await approveIssue();

  assert.equal(getIssue(issueId)!.status, "done", "cancelled duplicate must not hold a green head");
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD }]);
  assert.equal(openEscalation(issueId), undefined, "no ci_failed hold for a concurrency-cancelled run");
  assertNoRerunDispatchOrPush();
});

// NOT-1050 criterion 2 at gate level: an already-ready head whose push run
// completed green before finalize entered merges with no promotion and no
// second run; a skipped pre-promotion draft run still cannot qualify.
test("NOT-1050: already-ready green-before-entry run merges without promotion; skipped draft run cannot qualify", async () => {
  const gh = fakeGh({ draft: false, runsAfterReady: [[freshGreen]] });
  useGate(gh);
  const issueId = await approveIssue();

  assert.equal(getIssue(issueId)!.status, "done");
  assert.deepEqual(mergeCalls, [{ number: 42, expectedHeadSha: HEAD }]);
  assert.equal(log.filter((l) => l === "markReady").length, 0, "already-ready PR is never promoted");
  assert.equal(listWorkflowEventsForIssue(issueId).filter((e) => e.type === READY_PROMOTED_EVENT).length, 0, "no snapshot is taken for a non-promotion");
  assertNoRerunDispatchOrPush();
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

// NOT-1059: a column-one comment inside the `on:` block is still inside the
// block — YAML comments carry no indentation. Ending the scan at the comment
// hid the pull_request trigger below it and dropped the workflow entirely.
test("NOT-1059: column-one comments inside the on: block do not hide pull_request", () => {
  const commented =
    "name: CI\non:\n  push:\n    branches: [main]\n# Run full verification when ready\n  pull_request:\n    branches: [main]\n    types: [opened, synchronize, reopened, ready_for_review]\njobs: {}\n";
  assert.equal(workflowRunsOnReadyForReview(commented), true);
  assert.equal(workflowPullRequestPathFiltered(commented), false);
  // Indented comment-only lines inside the block are skipped the same way.
  const indentedComment =
    "on:\n  push:\n    branches: [main]\n  # run on ready too\n  pull_request:\n    types: [ready_for_review]\njobs: {}\n";
  assert.equal(workflowRunsOnReadyForReview(indentedComment), true);
  // A comment mentioning ready_for_review does not count as the trigger (and
  // must not end the scan early either).
  const commentOnlyMention =
    "on:\n# ready_for_review happens below\n  pull_request:\n    branches: [main]\njobs: {}\n";
  assert.equal(workflowRunsOnReadyForReview(commentOnlyMention), false);
  // A commented-out paths filter under pull_request is not a filter.
  const commentedPaths =
    "on:\n  pull_request:\n    types: [ready_for_review]\n# paths: [docs/**]\njobs: {}\n";
  assert.equal(workflowPullRequestPathFiltered(commentedPaths), false);
  assert.equal(workflowRunsOnReadyForReview(commentedPaths), true);
  // Repair: a recognizable ready trigger must not bypass malformed-YAML
  // detection. Returning "ready" on sight of ready_for_review let an
  // unparseable remainder (here an unterminated flow sequence under jobs)
  // join the required list, where a green run could authorize merging.
  // Every malformation below scans as unknown, hence false here.
  const malformedAfterReady =
    "on:\n  pull_request:\n    types: [opened, synchronize, reopened, ready_for_review]\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Broken\n        run: [unterminated, flow\n";
  assert.equal(workflowRunsOnReadyForReview(malformedAfterReady), false);
  assert.equal(
    workflowRunsOnReadyForReview(
      "on:\n  pull_request:\n    types: [ready_for_review]\njobs:\n  verify: {runs-on: ubuntu-latest\n"
    ),
    false
  );
  assert.equal(
    workflowRunsOnReadyForReview("on:\n  pull_request:\n    types: [ready_for_review]]\njobs: {}\n"),
    false
  );
  assert.equal(
    workflowRunsOnReadyForReview("on:\n  pull_request:\n    types: [ready_for_review]\njobs:\n\tverify: {}\n"),
    false
  );
  assert.equal(
    workflowRunsOnReadyForReview("on:\n  pull_request:\n    types: [ready_for_review]\njobs:\n  verify:\n    run: \"echo hi\n"),
    false
  );
  // A bare word where a mapping key belongs is not a workflow shape the
  // gate can trust either — fail closed, never ready.
  assert.equal(
    workflowRunsOnReadyForReview("on:\n  pull_request:\n    types: [ready_for_review]\njobs:\n  verify\n"),
    false
  );
  // A flow sequence legitimately spanning lines is still parseable.
  assert.equal(
    workflowRunsOnReadyForReview(
      "on:\n  pull_request:\n    types: [opened,\n      ready_for_review]\njobs: {}\n"
    ),
    true
  );
  // Repair 3: balanced brackets and well-shaped lines are not enough —
  // flow-collection grammar and block indentation are real YAML validity.
  // `[ready_for_review,, opened]` (empty flow entry) and a `steps:` key
  // outdented to a column between its parent job's levels both passed the
  // shape validator, joined the required list, and let a green run on the
  // approved head authorize the merge. The whole document now also goes
  // through the real `yaml` parser; every malformation scans unknown.
  assert.equal(
    workflowRunsOnReadyForReview(
      "on:\n  pull_request:\n    types: [ready_for_review,, opened]\njobs: {}\n"
    ),
    false
  );
  assert.equal(
    workflowRunsOnReadyForReview(
      "on:\n  pull_request:\n    types: [, ready_for_review]\njobs: {}\n"
    ),
    false
  );
  // A trailing comma is valid flow grammar and stays ready.
  assert.equal(
    workflowRunsOnReadyForReview(
      "on:\n  pull_request:\n    types: [ready_for_review, ]\njobs: {}\n"
    ),
    true
  );
  // `steps:` at column 3 dedents to no ancestor level (0 / 2 / 4).
  assert.equal(
    workflowRunsOnReadyForReview(
      "on:\n  pull_request:\n    types: [ready_for_review]\njobs:\n  verify:\n    runs-on: ubuntu-latest\n   steps:\n      - name: x\n        run: y\n"
    ),
    false
  );
  // A sequence-item key outdented between the dash column and the item's
  // mapping column is likewise unparseable, never ready.
  assert.equal(
    workflowRunsOnReadyForReview(
      "on:\n  pull_request:\n    types: [ready_for_review]\njobs:\n  verify:\n    steps:\n      - name: x\n       run: y\n"
    ),
    false
  );
});

// Repair (round 4): valid shell scalars must not scan as unparseable. The
// handwritten balance lexer only recognized a quote after a small delimiter
// set, so `run: FLAG="[" ./script` pushed `[` from inside the quotes and
// never popped it — every such workflow scanned unknown and Dealer held
// every finalize with ci_unavailable. Validation is the real YAML parser
// plus parsed shape now; shell contents are never lexed.
test("NOT-1059: shell scalars with unmatched brackets inside quotes stay parseable", () => {
  const withStep = (run: string) =>
    "on:\n  pull_request:\n    types: [ready_for_review]\njobs:\n  verify:\n    steps:\n      - run: " + run + "\n";
  // The reviewer's case: the quote follows `=`, the bracket unmatched inside it.
  assert.equal(workflowRunsOnReadyForReview(withStep('FLAG="[" ./script')), true);
  assert.equal(workflowRunsOnReadyForReview(withStep("FLAG='{' ./script")), true);
  assert.equal(workflowRunsOnReadyForReview(withStep('./script --flag="["')), true);
  // An unmatched bracket in a plain (unquoted) block scalar is literal YAML.
  assert.equal(workflowRunsOnReadyForReview(withStep("echo [")), true);
  // An apostrophe mid-scalar is literal, not a quote opener.
  assert.equal(workflowRunsOnReadyForReview(withStep("echo don't panic")), true);
  // Block-scalar script bodies are content, not structure.
  assert.equal(
    workflowRunsOnReadyForReview(
      "on:\n  pull_request:\n    types: [ready_for_review]\njobs:\n  verify:\n    steps:\n      - run: |\n          FLAG=\"[\"\n          echo \"}\"\n"
    ),
    true
  );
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

function baseCiFixture(
  t: import("node:test").TestContext,
  narrow = false,
  // NOT-1059: rewrite the copied ci.yml before commit B (base tip) is made.
  mutateCi?: (content: string) => string
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-base-ci-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  const cwd = path.join(root, "clone");
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args],
      { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(root, "init", "-b", "main", source);
  git(source, "commit", "--allow-empty", "-m", "A");
  const a = git(source, "rev-parse", "HEAD");
  git(root, "clone", source, cwd);
  fs.mkdirSync(path.join(source, ".github/workflows"), { recursive: true });
  fs.copyFileSync(new URL("../../../../.github/workflows/ci.yml", import.meta.url),
    path.join(source, ".github/workflows/ci.yml"));
  if (mutateCi) {
    const ciPath = path.join(source, ".github/workflows/ci.yml");
    fs.writeFileSync(ciPath, mutateCi(fs.readFileSync(ciPath, "utf8")));
  }
  git(source, "add", ".");
  git(source, "commit", "-m", "B");
  const b = git(source, "rev-parse", "HEAD");
  git(source, "checkout", "-b", "candidate");
  git(source, "commit", "--allow-empty", "-m", "H");
  if (narrow) git(cwd, "remote", "set-branches", "origin", "candidate");
  git(cwd, "fetch", "origin", "candidate");
  const head = git(cwd, "rev-parse", "refs/remotes/origin/candidate");
  git(cwd, "merge-base", "--is-ancestor", b, head);

  return { root, cwd, git, a, b, head };
}

test("NOT-1050: first gate reads failing CI added by a base already contained in the approved head", async (t) => {
  const { cwd, git, a, b, head } = baseCiFixture(t);
  const observations = [];
  for (const start of [a, b]) {
    assert.equal(git(cwd, "rev-parse", "origin/main"), start);
    log = [];
    const github = fakeGh({ draft: false, head, runsAfterReady: [[freshRed]] });
    const result = await promoteAndAwaitReadyCi({
      issueId: "fixture", workflowInstanceId: "fixture", round: 1, cwd, number: 1,
      expectedHeadSha: head, baseRef: "main", timeoutMs: 100, intervalMs: 10,
      gh: { ...realReadyCiGh, ...github, readyWorkflows: realReadyCiGh.readyWorkflows },
    });
    assert.equal(git(cwd, "rev-parse", "origin/main"), b);
    observations.push({ reads: log.filter((line) => line === `listRuns ${head}`).length, verdict: result.kind });
  }
  assert.deepEqual(observations, [
    { reads: 1, verdict: "ci_failed" },
    { reads: 1, verdict: "ci_failed" },
  ]);
});

test("NOT-1050: green CI cannot cover a workflow added by a newer ancestor during the wait", async () => {
  const gh = fakeGh({
    draft: false,
    ancestry: { tip: "A" },
    runsAfterReady: [[freshGreen], [freshGreen, { ...freshRed, id: 3, name: "Extra" }]],
  });
  let fetches = 0;
  gh.latestBaseTip = async () => ++fetches <= 2 ? "A" : "B";
  const seen: Array<string | null> = [];
  gh.readyWorkflows = async ({ baseSha }) => {
    seen.push(baseSha);
    return (baseSha === "B" ? ["CI", "Extra"] : ["CI"]).map((name) => ({ name, pathFiltered: false }));
  };
  useGate(gh);
  const issueId = await approveIssue();
  assert.deepEqual(seen, ["A", "B"]);
  assert.equal(log.filter((line) => line.startsWith("listRuns")).length, 2);
  assert.equal(mergeCalls.length, 0);
  assert.match(getIssue(issueId)!.currentIntent ?? "", /CI failed/);
});

test("NOT-1050: narrow refspec cannot bypass failing base CI during finalize", async (t) => {
  const { root, cwd, git, a, head } = baseCiFixture(t, true);
  assert.equal(git(cwd, "rev-parse", "origin/main"), a);
  // Exercise the production gate and merge adapter. Only the gh executable is fake.
  fs.writeFileSync(path.join(root, "gh"), `#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls"
case "$1 $2" in
  "pr view") echo '{"isDraft":false,"headRefOid":"${head}","state":"OPEN","baseRefName":"main"}' ;;
  "run list") echo '[{"databaseId":2,"status":"completed","conclusion":"failure","event":"pull_request","workflowName":"CI"}]' ;;
  "pr merge") exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const oldPath = process.env.PATH!;
  process.env.PATH = root + path.delimiter + oldPath;
  t.after(() => { process.env.PATH = oldPath; });
  setMergePrForTests(null);
  const issueId = await approveIssue(cwd, head);
  const calls = fs.readFileSync(path.join(root, "calls"), "utf8").trim().split("\n");
  assert.deepEqual({
    reads: calls.filter(line => line.startsWith(`run list --commit ${head} `)).length,
    status: getIssue(issueId)!.status,
    merges: calls.filter(line => line.startsWith("pr merge ")).length,
  }, { reads: 1, status: "needs_human", merges: 0 });
  assert.match(getIssue(issueId)!.currentIntent ?? "", /CI failed/);
});

// NOT-1059: run finalize (production gate + merge adapter, fake `gh` only)
// against a base whose single workflow is ci.yml rewritten by `mutateCi`.
// B (the base tip) is contained in H; the stub offers one completed
// pull_request CI run for H with the given conclusion (failing by default).
// The PR view reports the approved target (main) so NOT-1060's live-target
// identity check passes and the gate reaches workflow discovery.
async function finalizeAgainstBaseCi(
  t: import("node:test").TestContext,
  mutateCi?: (content: string) => string,
  conclusion = "failure"
) {
  const { root, cwd, head } = baseCiFixture(t, false, mutateCi);
  fs.writeFileSync(path.join(root, "gh"), `#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls"
case "$1 $2" in
  "pr view") echo '{"isDraft":false,"headRefOid":"${head}","state":"OPEN","baseRefName":"main"}' ;;
  "run list") echo '[{"databaseId":2,"status":"completed","conclusion":"${conclusion}","event":"pull_request","workflowName":"CI"}]' ;;
  "pr merge") exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const oldPath = process.env.PATH!;
  process.env.PATH = root + path.delimiter + oldPath;
  t.after(() => { process.env.PATH = oldPath; });
  setMergePrForTests(null);
  const issueId = await approveIssue(cwd, head);
  const callsPath = path.join(root, "calls");
  const calls = fs.existsSync(callsPath) ? fs.readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean) : [];
  return {
    issueId,
    reads: calls.filter((line) => line.startsWith(`run list --commit ${head} `)).length,
    merges: calls.filter((line) => line.startsWith("pr merge ")).length,
  };
}

function assertFinalizeHeld(issueId: string, actual: { reads: number; merges: number }, expectedReads: number, kind: string) {
  assert.equal(actual.reads, expectedReads);
  assert.equal(actual.merges, 0, "a held head is never merged");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(JSON.parse(openEscalation(issueId)!.evidenceJson!).readyCi.kind, kind);
}

test("NOT-1059: unchanged single required workflow reads failing CI through finalize and holds", async (t) => {
  const actual = await finalizeAgainstBaseCi(t);
  assertFinalizeHeld(actual.issueId, actual, 1, "ci_failed");
  assert.match(getIssue(actual.issueId)!.currentIntent ?? "", /CI failed/);
});

test("NOT-1059: column-one comment before pull_request keeps required CI visible through finalize", async (t) => {
  const actual = await finalizeAgainstBaseCi(t, (content) => {
    const commented = content.replace(
      "\n  pull_request:",
      "\n# Run full verification when ready\n  pull_request:"
    );
    assert.notEqual(commented, content, "fixture must insert the comment before pull_request");
    return commented;
  });
  assertFinalizeHeld(actual.issueId, actual, 1, "ci_failed");
  assert.match(getIssue(actual.issueId)!.currentIntent ?? "", /CI failed/);
});

// Repair (round 4): the reviewer's shell scalar in the single required
// workflow. Before the fix this scanned unknown, so finalize held with
// ci_unavailable and never read the failing CI. Now the workflow stays
// visible: one failing-CI read, needs_human, zero merges — exactly like
// the unchanged-workflow control above.
test("NOT-1059: quoted shell brackets keep required CI visible through finalize", async (t) => {
  const actual = await finalizeAgainstBaseCi(
    t,
    () =>
      "name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n    types: [opened, synchronize, reopened, ready_for_review]\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: FLAG=\"[\" ./script\n"
  );
  assertFinalizeHeld(actual.issueId, actual, 1, "ci_failed");
  assert.match(getIssue(actual.issueId)!.currentIntent ?? "", /CI failed/);
});

test("NOT-1059: malformed workflow holds at needs_human through finalize without reading or merging", async (t) => {
  const actual = await finalizeAgainstBaseCi(
    t,
    () =>
      "name: CI\non\n  pull_request:\n    types: [opened, ready_for_review\njobs:\n  verify:\n    runs-on: ubuntu-latest\n"
  );
  assertFinalizeHeld(actual.issueId, actual, 0, "ci_unavailable");
  assert.match(getIssue(actual.issueId)!.currentIntent ?? "", /Cannot read the main workflows/);
});

// Repair regression: the malformation sits under `jobs:`, after a fully
// recognizable ready trigger. The old scan returned "ready" on sight of
// ready_for_review, so this workflow joined the required list and the
// stub's green run for H authorized the merge. Unparseable must stay
// unknown: hold at needs_human, no run read, no merge — even with green CI.
test("NOT-1059: malformed workflow with ready trigger holds through finalize even with green CI", async (t) => {
  const actual = await finalizeAgainstBaseCi(
    t,
    () =>
      "name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n    types: [opened, synchronize, reopened, ready_for_review]\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Broken\n        run: [unterminated, flow\n",
    "success"
  );
  assertFinalizeHeld(actual.issueId, actual, 0, "ci_unavailable");
  assert.match(getIssue(actual.issueId)!.currentIntent ?? "", /Cannot read the main workflows/);
});

// Repair 3 regression: the malformation is in the trigger itself — an
// empty flow entry in `types`. Brackets balance, so the shape validator
// alone saw a ready workflow; the stub's green run for H then authorized
// the merge. Unparseable must stay unknown: hold at needs_human with
// ci_unavailable, no run read, no merge — even with green CI.
test("NOT-1059: ready trigger with malformed flow types holds through finalize even with green CI", async (t) => {
  const actual = await finalizeAgainstBaseCi(
    t,
    () =>
      "name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n    types: [opened, synchronize,, ready_for_review]\njobs:\n  verify:\n    runs-on: ubuntu-latest\n",
    "success"
  );
  assertFinalizeHeld(actual.issueId, actual, 0, "ci_unavailable");
  assert.match(getIssue(actual.issueId)!.currentIntent ?? "", /Cannot read the main workflows/);
});

// Repair 3 regression, indentation form: `steps:` outdented between its
// parent job's levels (column 3 against 0 / 2 / 4) is rejected by a real
// YAML parser but passed the shape validator. Same required hold even
// though the ready trigger is intact and the stub's run for H is green.
test("NOT-1059: outdented steps under a ready trigger holds through finalize even with green CI", async (t) => {
  const actual = await finalizeAgainstBaseCi(
    t,
    () =>
      "name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n    types: [opened, synchronize, reopened, ready_for_review]\njobs:\n  verify:\n    runs-on: ubuntu-latest\n   steps:\n      - name: Verify\n        run: echo hi\n",
    "success"
  );
  assertFinalizeHeld(actual.issueId, actual, 0, "ci_unavailable");
  assert.match(getIssue(actual.issueId)!.currentIntent ?? "", /Cannot read the main workflows/);
});

test("NOT-1050: a local main cannot authorize finalize without an origin", async (t) => {
  const { cwd, git, head } = baseCiFixture(t);
  git(cwd, "remote", "remove", "origin");
  useGate({
    ...realReadyCiGh,
    ...fakeGh({ draft: false, head }),
    readyWorkflows: realReadyCiGh.readyWorkflows,
  });
  const issueId = await approveIssue(cwd, head);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /latest main tip could not be read/);
  assert.equal(mergeCalls.length, 0);
});

// NOT-1060: the gate's views still show the approved target, but by the
// immediate-before-merge re-read the PR has been retargeted. The production
// merge site (real `readPrHead` against the PATH stub) must hold there —
// the last look before `gh pr merge` — with zero merges.
test("NOT-1060: retarget seen only at the merge site holds immediately before merge", async (t) => {
  const { root, cwd, head } = baseCiFixture(t);
  fs.writeFileSync(path.join(root, "gh"), `#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls"
case "$1 $2" in
  "pr view") echo '{"headRefOid":"${head}","state":"OPEN","baseRefName":"release"}' ;;
  "pr merge") exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const oldPath = process.env.PATH!;
  process.env.PATH = root + path.delimiter + oldPath;
  t.after(() => { process.env.PATH = oldPath; });
  setMergePrForTests(null);
  // The gate (fake GitHub) still sees main with a green run; only the real
  // gh stub at the merge site reports the retarget.
  useGate(fakeGh({ draft: false, head, runsAfterReady: [[freshGreen]] }));
  const issueId = await approveIssue(cwd, head);
  const calls = fs.readFileSync(path.join(root, "calls"), "utf8").trim().split("\n");
  assert.equal(calls.filter(line => line.startsWith("pr merge ")).length, 0, "no merge is issued onto the new target");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(
    getIssue(issueId)!.currentIntent ?? "",
    /PR base target release does not match the approved main immediately before merge/
  );
});

// NOT-1060 repair round 2: the sync-retry path must re-read the live base
// target immediately before its pinned merge. The retry gate proceeds on the
// approved target, but a retarget landing after that gate's final view (the
// PATH `gh` stub below is the only view that sees it) must hold the retry —
// `--match-head-commit` pins only the head SHA, so merging would land the
// approved head on the new, unapproved target. Drives finalize through a
// stale-base sync whose no-op merge retries via `checkedSyncRetry` with the
// production merge adapter; only the gate verdicts and the `gh` executable
// are faked.
async function runSyncRetryScenario(t: import("node:test").TestContext, viewJson: (head: string) => string) {
  const { root, cwd, git, b, head } = baseCiFixture(t);
  const source = path.join(root, "source");
  git(source, "branch", "issue-1", head);
  git(cwd, "fetch", "origin", "issue-1");
  git(cwd, "branch", "issue-1", head);
  fs.writeFileSync(path.join(root, "gh"), `#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls"
case "$1 $2" in
  "pr view") echo '${viewJson(head)}' ;;
  "pr merge") exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const oldPath = process.env.PATH!;
  process.env.PATH = root + path.delimiter + oldPath;
  t.after(() => { process.env.PATH = oldPath; });
  setMergePrForTests(null);
  // The sync's merge/push shell-outs run real git against the fixture clone.
  setConflictSyncGitExecForTests(async (args, opts) => {
    const out = execFileSync("git", args, { cwd: opts.cwd, timeout: opts.timeoutMs, encoding: "utf8" });
    return { stdout: out, stderr: "" };
  });
  let gateCalls = 0;
  setReadyCiGateForTests(async () =>
    ++gateCalls === 1
      ? { kind: "base_stale" as const, reason: `latest main tip ${b} is not an ancestor of approved head ${head} (stale base)`, headSha: head, baseSha: b }
      : { kind: "proceed" as const, headSha: head, waited: false, baseSha: b }
  );
  const issueId = await approveIssue(cwd, head);
  const calls = fs.existsSync(path.join(root, "calls"))
    ? fs.readFileSync(path.join(root, "calls"), "utf8").trim().split("\n").filter(Boolean)
    : [];
  return { issueId, gateCalls, merges: calls.filter((line) => line.startsWith("pr merge ")).length };
}

test("NOT-1060: retarget after the sync-retry gate verdict holds before the pinned merge with zero merges", async (t) => {
  const { issueId, gateCalls, merges } = await runSyncRetryScenario(
    t,
    (head) => `{"headRefOid":"${head}","state":"OPEN","baseRefName":"release"}`
  );

  assert.equal(gateCalls, 2, "the stale-base sync retried through the ready gate, which proceeded");
  assert.equal(merges, 0, "the retargeted retry merge is never issued");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(
    getIssue(issueId)!.currentIntent ?? "",
    /PR base target release does not match the approved main immediately before merge/
  );
});

test("NOT-1060: sync-retry merge proceeds when the live target still matches the approved branch", async (t) => {
  const { issueId, gateCalls, merges } = await runSyncRetryScenario(
    t,
    (head) => `{"headRefOid":"${head}","state":"OPEN","baseRefName":"main"}`
  );

  assert.equal(gateCalls, 2, "the stale-base sync retried through the ready gate, which proceeded");
  assert.equal(merges, 1, "exactly one pinned retry merge");
  assert.equal(getIssue(issueId)!.status, "done");
});

test("NOT-1060: missing base identity at the sync-retry re-read holds with zero merges", async (t) => {
  const { issueId, gateCalls, merges } = await runSyncRetryScenario(
    t,
    (head) => `{"headRefOid":"${head}","state":"OPEN"}`
  );

  assert.equal(gateCalls, 2, "the stale-base sync retried through the ready gate, which proceeded");
  assert.equal(merges, 0, "no merge without a verified live target");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.match(getIssue(issueId)!.currentIntent ?? "", /baseRefName missing/);
});

// NOT-1933 (repair): the ready-to-merge gate must carry the selected
// repository credential on EVERY child it spawns — the `gh` reads/promotion
// and the direct `git` children behind latestBaseTip (fetch), workflow
// discovery (ls-tree/show), ancestry (merge-base) and tree equivalence
// (merge-tree/rev-parse). Recording executables on the real spawn path
// prove each child received only acme's token; a permission error echoing
// the token must be redacted before it becomes the gate's hold reason.
const GATE_TOKEN_ACME = "github_pat_gateSentinelAcme555";

function makeGateRecordingBin(): { dir: string; recordFile: string; read: () => Array<{ tool: string; args: string; token: string }> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-gate-cred-bin-"));
  const recordFile = path.join(dir, "records.jsonl");
  const workflow = [
    "name: CI",
    "on:",
    "  pull_request:",
    "    types:",
    "      - ready_for_review",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    '      - run: "true"',
    "",
  ].join("\n");
  const gh = [
    "#!/bin/sh",
    `printf '{"tool":"gh","args":"%s","token":"%s"}\\n' "$*" "\${GH_TOKEN:-}" >> "$RECORD_FILE"`,
    'if [ -n "${FAKE_GH_PERMISSION:-}" ]; then echo "HTTP 403: permission denied for token=${GH_TOKEN:-}" >&2; exit 1; fi',
    'case "$1 $2" in',
    '  "pr view") echo \'{"isDraft":true,"headRefOid":"' + "a".repeat(40) + '","state":"OPEN","baseRefName":"main"}\' ;;',
    `  "pr ready") touch "$(dirname "$RECORD_FILE")/ready-marker" ;;`,
    '  "run list") if [ -f "$(dirname "$RECORD_FILE")/ready-marker" ]; then echo \'[{"databaseId":99,"status":"completed","conclusion":"success","event":"pull_request","workflowName":"CI"}]\'; else echo \'[]\'; fi ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
  const gitLines = [
    "#!/bin/sh",
    `printf '{"tool":"git","args":"%s","token":"%s"}\\n' "$*" "\${GH_TOKEN:-}" >> "$RECORD_FILE"`,
    'case "$1" in',
    "  fetch) exit 0 ;;",
    `  rev-parse) case "$*" in *'^{tree}'*) echo '${"c".repeat(40)}' ;; *) echo '${"b".repeat(40)}' ;; esac ;;`,
    "  ls-tree) echo '.github/workflows/ci.yml' ;;",
    "  show) cat <<'EOF_WORKFLOW'",
    ...workflow.split("\n"),
    "EOF_WORKFLOW",
    "    ;;",
    "  merge-base) exit 1 ;;",
    `  merge-tree) echo '${"c".repeat(40)}' ;;`,
    "esac",
    "exit 0",
    "",
  ];
  fs.writeFileSync(path.join(dir, "gh"), gh, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "git"), gitLines.join("\n"), { mode: 0o755 });
  return {
    dir,
    recordFile,
    read: () =>
      fs.existsSync(recordFile)
        ? fs.readFileSync(recordFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { tool: string; args: string; token: string })
        : [],
  };
}

async function withGateCredentialEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const keys = ["AGENT_DEALER_GITHUB_REPO_CREDENTIALS", "DEALER_TOKEN_GATE", "GH_TOKEN", "RECORD_FILE", "FAKE_GH_PERMISSION", "PATH"];
  const prev = new Map(keys.map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      const v = prev.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("NOT-1933: every ready-gate child (gh reads, promotion, fetch, ls-tree/show, merge-base, merge-tree) carries only the repo owner's token", async () => {
  const rec = makeGateRecordingBin();
  const issueId = newIssue();
  startWorkflow(issueId);
  const { getActiveWorkflowInstance } = await import("../repository/workflow-events.js");
  const instance = getActiveWorkflowInstance(issueId)!;
  const outcome = await withGateCredentialEnv(
    {
      AGENT_DEALER_GITHUB_REPO_CREDENTIALS: JSON.stringify({ "acme/*": "DEALER_TOKEN_GATE" }),
      DEALER_TOKEN_GATE: GATE_TOKEN_ACME,
      GH_TOKEN: undefined,
      RECORD_FILE: rec.recordFile,
      FAKE_GH_PERMISSION: undefined,
      PATH: `${rec.dir}:${process.env.PATH ?? ""}`,
    },
    () =>
      promoteAndAwaitReadyCi({
        issueId,
        workflowInstanceId: instance.id,
        round: 1,
        cwd: fixtureRepo,
        number: 42,
        expectedHeadSha: "a".repeat(40),
        baseRef: "main",
        repo: "github.com/acme/app",
        timeoutMs: 5_000,
        intervalMs: 10,
      })
  );
  assert.equal(outcome.kind, "proceed", JSON.stringify(outcome));
  const rows = rec.read();
  const seen = rows.map((r) => `${r.tool} ${r.args.split(" ")[0]}`);
  for (const expected of ["gh pr", "gh run", "git fetch", "git ls-tree", "git show", "git merge-base", "git merge-tree", "git rev-parse"]) {
    assert.ok(seen.includes(expected), `expected a ${expected} child, saw: ${seen.join(" | ")}`);
  }
  assert.ok(rows.some((r) => r.tool === "gh" && r.args.startsWith("pr ready")), "promotion child recorded");
  for (const row of rows) {
    assert.equal(row.token, GATE_TOKEN_ACME, `${row.tool} ${row.args} must carry only acme's token`);
  }
});

test("NOT-1933: a non-refusal gate error echoing the selected token is redacted from the hold reason", async () => {
  const rec = makeGateRecordingBin();
  const issueId = newIssue();
  startWorkflow(issueId);
  const { getActiveWorkflowInstance } = await import("../repository/workflow-events.js");
  const instance = getActiveWorkflowInstance(issueId)!;
  const outcome = await withGateCredentialEnv(
    {
      AGENT_DEALER_GITHUB_REPO_CREDENTIALS: JSON.stringify({ "acme/*": "DEALER_TOKEN_GATE" }),
      DEALER_TOKEN_GATE: GATE_TOKEN_ACME,
      GH_TOKEN: undefined,
      RECORD_FILE: rec.recordFile,
      FAKE_GH_PERMISSION: "1",
      PATH: `${rec.dir}:${process.env.PATH ?? ""}`,
    },
    () =>
      promoteAndAwaitReadyCi({
        issueId,
        workflowInstanceId: instance.id,
        round: 1,
        cwd: fixtureRepo,
        number: 42,
        expectedHeadSha: "a".repeat(40),
        baseRef: "main",
        repo: "github.com/acme/app",
        timeoutMs: 5_000,
        intervalMs: 10,
      })
  );
  assert.equal(outcome.kind, "gh_failed", JSON.stringify(outcome));
  if (outcome.kind === "gh_failed") {
    assert.match(outcome.reason, /403/);
    assert.ok(!outcome.reason.includes(GATE_TOKEN_ACME), "gate hold reason must not carry the selected token");
  }
  const rows = rec.read();
  assert.equal(rows.length, 1, "exactly one attempt — no fallback login");
  assert.equal(rows[0]!.token, GATE_TOKEN_ACME);
});
