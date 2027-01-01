// packages/server/src/adapters/github.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatGithubRepoCredentialHealthLines } from "@agent-dealer/shared";
import {
  ChecksPermissionError,
  ChecksUnreadableError,
  GithubCredentialError,
  isChecksPermissionMessage,
  parsePrView,
  summarizeChecks,
  pollPrChecks,
  pollPrChecksDetailed,
  baseRefHasPullRequestWorkflow,
  baseWorkflowScan,
  workflowHasPullRequestTrigger,
  createGithubAdapter,
  fetchChecksFailureEvidence,
  sanitizeCiText,
  sanitizeUrl,
  extractActionsRunId,
  classifyChecksFailure,
  classifyPendingChecks,
  compareChecksWithBase,
  extractFailureDiagnosticEvidence,
  normalizeCiFailureEvidence,
  isInterruptedCheckConclusion,
  buildFailureExcerpt,
  formatChecksFailureDetails,
  CHECKS_EVIDENCE_MAX_EXCERPT_CHARS,
  CHECKS_EVIDENCE_MAX_EXCERPT_LINES,
  CHECKS_EVIDENCE_MAX_RAW_LOG_CHARS_PER_RUN,
  CHECKS_EVIDENCE_GH_LOG_MAX_BUFFER,
  CHECKS_FAILURE_GENERIC_REASON,
  PR_VIEW_FIELDS,
  parseWorkflowRunInfo,
  type GithubAdapter,
  type ChecksSnapshot,
  type GhExec,
} from "./github.js";

test("parsePrView extracts the ground-truth handoff fields, including draft status", () => {
  const view = parsePrView(
    JSON.stringify({
      number: 7,
      url: "https://github.com/o/r/pull/7",
      baseRefName: "main",
      headRefName: "issue-1",
      headRefOid: "abc123",
      isDraft: true,
    })
  );
  assert.deepEqual(view, {
    number: 7,
    url: "https://github.com/o/r/pull/7",
    baseRefName: "main",
    headRefName: "issue-1",
    headRefOid: "abc123",
    isDraft: true,
  });
});

test("summarizeChecks: empty rollup is none, any failure wins over pending, pending beats success", () => {
  assert.equal(summarizeChecks([]), "none");
  assert.equal(summarizeChecks([{ state: "success" }, { state: "success" }]), "success");
  assert.equal(summarizeChecks([{ state: "success" }, { status: "in_progress" }]), "pending");
  assert.equal(summarizeChecks([{ conclusion: "failure" }, { status: "in_progress" }]), "failure");
  assert.equal(summarizeChecks([{ conclusion: "cancelled" }]), "interrupted");
});

test("NOT-1890: classifyPendingChecks separates queued-for-a-runner from started", () => {
  // The NOT-1870 shape: one required job queued behind a busy self-hosted
  // runner — status queued, no runner, no started time.
  assert.deepEqual(classifyPendingChecks([{ name: "real-launchd", status: "queued" }]), {
    phase: "queued_for_runner",
    startedAt: null,
  });
  assert.deepEqual(
    classifyPendingChecks([
      { name: "a", status: "queued" },
      { name: "b", status: "waiting" },
      { name: "c", conclusion: "success" },
    ]),
    { phase: "queued_for_runner", startedAt: null }
  );
  // Started: in_progress carries its start time (earliest wins).
  assert.deepEqual(
    classifyPendingChecks([
      { name: "a", status: "in_progress", startedAt: "2026-12-31T16:41:48Z" },
      { name: "b", status: "in_progress", startedAt: "2026-12-31T16:30:00Z" },
    ]),
    { phase: "running", startedAt: "2026-12-31T16:30:00Z" }
  );
  // Mixed queued + running is running — some CI has started.
  assert.deepEqual(
    classifyPendingChecks([
      { name: "a", status: "queued" },
      { name: "b", status: "in_progress", startedAt: "2026-12-31T16:30:00Z" },
    ]),
    { phase: "running", startedAt: "2026-12-31T16:30:00Z" }
  );
  // Generic pending stays unclassified-running with no reported start.
  assert.deepEqual(classifyPendingChecks([{ name: "a", state: "pending" }]), { phase: "running", startedAt: null });
  // Nothing pending, nothing to classify.
  assert.equal(classifyPendingChecks([]), null);
  assert.equal(classifyPendingChecks([{ name: "a", conclusion: "success" }]), null);
});

test("NOT-1845: cancelled/timed_out read as interrupted, never as a code failure", () => {
  assert.equal(isInterruptedCheckConclusion("cancelled"), true);
  assert.equal(isInterruptedCheckConclusion("TIMED_OUT"), true);
  assert.equal(isInterruptedCheckConclusion("failure"), false);
  // Both interrupted conclusions, alone or beside green checks, are interrupted.
  assert.equal(summarizeChecks([{ conclusion: "timed_out" }]), "interrupted");
  assert.equal(summarizeChecks([{ conclusion: "success" }, { conclusion: "cancelled" }]), "interrupted");
  assert.equal(
    summarizeChecks([{ conclusion: "cancelled" }, { conclusion: "timed_out" }]),
    "interrupted"
  );
  // A genuine failure anywhere still wins; still-running checks still win over interrupted.
  assert.equal(summarizeChecks([{ conclusion: "cancelled" }, { conclusion: "failure" }]), "failure");
  assert.equal(summarizeChecks([{ conclusion: "cancelled" }, { status: "in_progress" }]), "pending");
});

test("NOT-1845: classifyChecksFailure splits interrupted-only failures from genuine ones", () => {
  assert.equal(classifyChecksFailure([{ conclusion: "cancelled" }]), "interrupted");
  assert.equal(classifyChecksFailure([{ conclusion: "cancelled" }, { conclusion: "timed_out" }]), "interrupted");
  assert.equal(classifyChecksFailure([{ conclusion: "failure" }]), "genuine");
  assert.equal(classifyChecksFailure([{ conclusion: "cancelled" }, { conclusion: "failure" }]), "genuine");
  assert.equal(classifyChecksFailure([]), null);
});

test("NOT-1106: summarizeChecks never calls an all-skipped/neutral rollup success, and fails closed on an unrecognized conclusion", () => {
  // Draft PRs whose CI skips drafts report every check as skipped — nothing ran.
  assert.equal(summarizeChecks([{ conclusion: "skipped" }, { conclusion: "skipped" }]), "skipped");
  assert.equal(summarizeChecks([{ conclusion: "neutral" }, { conclusion: "skipped" }]), "skipped");
  assert.equal(summarizeChecks([{ conclusion: "neutral" }]), "skipped");
  // One real success among skipped/neutral checks is still a success.
  assert.equal(summarizeChecks([{ conclusion: "success" }, { conclusion: "skipped" }]), "success");
  assert.equal(summarizeChecks([{ conclusion: "success" }, { conclusion: "neutral" }]), "success");
  // Failure still wins and pending still beats the terminal labels.
  assert.equal(summarizeChecks([{ conclusion: "skipped" }, { conclusion: "failure" }]), "failure");
  assert.equal(summarizeChecks([{ conclusion: "skipped" }, { status: "in_progress" }]), "pending");
  assert.equal(summarizeChecks([{ conclusion: "some_new_gh_conclusion_this_code_does_not_know" }]), "failure");
});

test("summarizeChecks uses the newest run of the same workflow check", () => {
  const failedRun = {
    name: "PR body",
    workflowName: "CI",
    status: "COMPLETED",
    conclusion: "FAILURE",
    startedAt: "2026-11-15T18:00:00Z",
    completedAt: "2026-11-15T18:01:00Z",
  };
  const successfulRerun = {
    name: "PR body",
    workflowName: "CI",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    startedAt: "2026-11-15T18:02:00Z",
    completedAt: "2026-11-15T18:03:00Z",
  };

  assert.equal(summarizeChecks([failedRun, successfulRerun]), "success");
  assert.equal(summarizeChecks([successfulRerun, { ...failedRun, startedAt: "2026-11-15T18:04:00Z" }]), "failure");
});

test("summarizeChecks keeps checks from different workflows and jobs separate", () => {
  assert.equal(
    summarizeChecks([
      {
        name: "build",
        workflowName: "CI",
        status: "COMPLETED",
        conclusion: "FAILURE",
        startedAt: "2026-11-15T18:00:00Z",
        completedAt: "2026-11-15T18:01:00Z",
      },
      {
        name: "build",
        workflowName: "Release",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        startedAt: "2026-11-15T18:02:00Z",
        completedAt: "2026-11-15T18:03:00Z",
      },
      {
        name: "lint",
        workflowName: "CI",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        startedAt: "2026-11-15T18:02:00Z",
        completedAt: "2026-11-15T18:03:00Z",
      },
    ]),
    "failure"
  );
});

test("summarizeChecks uses the newest status context", () => {
  assert.equal(
    summarizeChecks([
      { context: "ci/external", state: "FAILURE", startedAt: "2026-11-15T18:00:00Z" },
      { context: "ci/external", state: "SUCCESS", createdAt: "2026-11-15T18:02:00Z" },
    ]),
    "success"
  );
});

test("summarizeChecks preserves same-identity entries when their run times are unavailable", () => {
  assert.equal(
    summarizeChecks([
      { name: "build", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE" },
      { name: "build", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
    ]),
    "failure"
  );
});

/** Records every `gh` invocation and returns responses off a queue — never calls real `gh`. */
function queuedExec(responses: Array<{ stdout?: string; error?: string }>): {
  exec: GhExec;
  calls: string[][];
  execOpts: Array<{ cwd: string; maxBuffer?: number; env?: Record<string, string> }>;
} {
  const calls: string[][] = [];
  const execOpts: Array<{ cwd: string; maxBuffer?: number; env?: Record<string, string> }> = [];
  const queue = [...responses];
  const exec: GhExec = async (args, opts) => {
    calls.push(args);
    execOpts.push(opts);
    const next = queue.shift() ?? { stdout: "" };
    if (next.error != null) throw Object.assign(new Error(next.error), { stderr: next.error });
    return { stdout: next.stdout ?? "" };
  };
  return { exec, calls, execOpts };
}

test("viewPr looks up the PR explicitly by branch, never a bare `gh pr view`", async () => {
  const { exec, calls } = queuedExec([
    { stdout: JSON.stringify({ number: 5, url: "u", baseRefName: "main", headRefName: "issue-x", headRefOid: "abc", isDraft: true }) },
  ]);
  const view = await createGithubAdapter(exec).viewPr({ cwd: "/repo", branch: "issue-x" });
  assert.deepEqual(calls[0], ["pr", "view", "issue-x", "--json", PR_VIEW_FIELDS]);
  assert.equal(view?.number, 5);
});

test("viewPr prefers an explicit PR number over branch when both are given", async () => {
  const { exec, calls } = queuedExec([
    { stdout: JSON.stringify({ number: 5, url: "u", baseRefName: "main", headRefName: "issue-x", headRefOid: "abc", isDraft: true }) },
  ]);
  await createGithubAdapter(exec).viewPr({ cwd: "/repo", number: 5, branch: "issue-x" });
  assert.deepEqual(calls[0], ["pr", "view", "5", "--json", PR_VIEW_FIELDS]);
});

test("createDraftPr passes --head explicitly and re-verifies by that same branch, not a bare `gh pr view`", async () => {
  const { exec, calls } = queuedExec([
    { stdout: "https://github.com/o/r/pull/9\n" },
    { stdout: JSON.stringify({ number: 9, url: "https://github.com/o/r/pull/9" }) },
  ]);
  const result = await createGithubAdapter(exec).createDraftPr({
    cwd: "/repo",
    base: "main",
    head: "issue-x",
    title: "Add widget",
    bodyFilePath: "/tmp/body.md",
  });
  assert.deepEqual(calls[0], ["pr", "create", "--draft", "--base", "main", "--head", "issue-x", "--title", "Add widget", "--body-file", "/tmp/body.md"]);
  assert.deepEqual(calls[1], ["pr", "view", "issue-x", "--json", "number,url"]);
  assert.deepEqual(result, { ok: true, number: 9, url: "https://github.com/o/r/pull/9" });
});

test("updatePrBody replaces the PR body from the provided file", async () => {
  const { exec, calls } = queuedExec([{ stdout: "" }]);
  await createGithubAdapter(exec).updatePrBody!({ cwd: "/repo", number: 17, bodyFilePath: "/tmp/body.md" });
  assert.deepEqual(calls[0], ["pr", "edit", "17", "--body-file", "/tmp/body.md"]);
});

// NOT-1403 (superseding the NOT-1401 conditional variant this branch first
// carried — same intent, now fail-closed in the coordinator): markPrReady is
// the adapter half of draft promotion before the checks poll, so draft-
// skipping CI runs at the published head instead of recording an
// all-skipped rollup the reviewer cannot judge [ci] criteria from.
test("markPrReady runs gh pr ready for the PR number", async () => {
  const { exec, calls } = queuedExec([{ stdout: "" }]);
  await createGithubAdapter(exec).markPrReady!({ cwd: "/repo", number: 42 });
  assert.deepEqual(calls[0], ["pr", "ready", "42"]);
});

// NOT-82 dogfood repro: a real Dev-review run pushed its generated branch to origin, but
// the local worktree had no configured upstream — `gh pr create` (bare, no `--head`)
// refused with exactly this error, and the coordinator must never hit it.
const NO_UPSTREAM_ERROR = "aborted: you must first push the current branch to a remote, or use the --head flag";

test("createDraftPr: a branch pushed to origin with no local upstream still opens a draft PR when --head is explicit", async () => {
  const exec: GhExec = async (args) => {
    if (args[0] === "pr" && args[1] === "create") {
      if (!args.includes("--head")) throw Object.assign(new Error(NO_UPSTREAM_ERROR), { stderr: NO_UPSTREAM_ERROR });
      return { stdout: "https://github.com/o/r/pull/42\n" };
    }
    if (args[0] === "pr" && args[1] === "view" && args[2] === "issue-4e5eb611") {
      return { stdout: JSON.stringify({ number: 42, url: "https://github.com/o/r/pull/42" }) };
    }
    throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
  };
  const result = await createGithubAdapter(exec).createDraftPr({
    cwd: "/repo",
    base: "main",
    head: "issue-4e5eb611",
    title: "Complete CLI surface",
    bodyFilePath: "/tmp/body.md",
  });
  assert.deepEqual(result, { ok: true, number: 42, url: "https://github.com/o/r/pull/42" });
});

test("viewPr: a retry can find the already-created PR by explicit branch even with no local upstream", async () => {
  const exec: GhExec = async (args) => {
    // Bare `gh pr view` (no selector) can't resolve the current branch without upstream
    // tracking — simulates the real failure mode this adapter must never hit.
    if (args[1] === "view" && args[2] === "--json") {
      throw Object.assign(new Error(), { stderr: 'no pull requests found for branch "HEAD"' });
    }
    return { stdout: JSON.stringify({ number: 42, url: "u", baseRefName: "main", headRefName: args[2], headRefOid: "abc", isDraft: true }) };
  };
  const view = await createGithubAdapter(exec).viewPr({ cwd: "/repo", branch: "issue-4e5eb611" });
  assert.equal(view?.number, 42);
});

test("NOT-354: prMergeableState reads `mergeable` by PR number; unknown values and failures are UNKNOWN", async () => {
  const conflicting = queuedExec([{ stdout: JSON.stringify({ mergeable: "CONFLICTING" }) }]);
  assert.equal(await createGithubAdapter(conflicting.exec).prMergeableState!({ cwd: "/repo", number: 42 }), "CONFLICTING");
  assert.deepEqual(conflicting.calls[0], ["pr", "view", "42", "--json", "mergeable"]);

  const mergeable = queuedExec([{ stdout: JSON.stringify({ mergeable: "MERGEABLE" }) }]);
  assert.equal(await createGithubAdapter(mergeable.exec).prMergeableState!({ cwd: "/repo", number: 42 }), "MERGEABLE");

  const unknown = queuedExec([{ stdout: JSON.stringify({ mergeable: "UNKNOWN" }) }]);
  assert.equal(await createGithubAdapter(unknown.exec).prMergeableState!({ cwd: "/repo", number: 42 }), "UNKNOWN");

  const odd = queuedExec([{ stdout: JSON.stringify({ mergeable: "something-new" }) }]);
  assert.equal(await createGithubAdapter(odd.exec).prMergeableState!({ cwd: "/repo", number: 42 }), "UNKNOWN");

  const failing = queuedExec([{ error: "HTTP 502" }]);
  assert.equal(await createGithubAdapter(failing.exec).prMergeableState!({ cwd: "/repo", number: 42 }), "UNKNOWN");
});

test("checksSnapshot looks up the PR's check rollup by explicit selector (number preferred), never a bare `gh pr view`", async () => {
  const success = { stdout: JSON.stringify({ statusCheckRollup: [{ conclusion: "success" }] }) };

  const byNumber = queuedExec([success]);
  await createGithubAdapter(byNumber.exec).checksSnapshot({ cwd: "/repo", number: 42 });
  assert.deepEqual(byNumber.calls[0], ["pr", "view", "42", "--json", "statusCheckRollup"]);

  const byBranch = queuedExec([success]);
  await createGithubAdapter(byBranch.exec).checksSnapshot({ cwd: "/repo", branch: "issue-x" });
  assert.deepEqual(byBranch.calls[0], ["pr", "view", "issue-x", "--json", "statusCheckRollup"]);

  const preferNumber = queuedExec([success]);
  await createGithubAdapter(preferNumber.exec).checksSnapshot({ cwd: "/repo", number: 42, branch: "issue-x" });
  assert.deepEqual(preferNumber.calls[0], ["pr", "view", "42", "--json", "statusCheckRollup"]);

  // Bare, unselected lookup — the shape NOT-82's checks-poll stage must never fall back
  // to now that pollPrChecks always forwards the identity-validated PR number.
  const bare = queuedExec([success]);
  await createGithubAdapter(bare.exec).checksSnapshot({ cwd: "/repo" });
  assert.deepEqual(bare.calls[0], ["pr", "view", "--json", "statusCheckRollup"]);
});

test("NOT-1890: checksPendingDetail reads the rollup phase by explicit selector and pins the head", async () => {
  const queued = queuedExec([
    {
      stdout: JSON.stringify({
        statusCheckRollup: [
          { name: "real-launchd", status: "queued" },
          { name: "ci", conclusion: "success" },
        ],
      }),
    },
  ]);
  assert.deepEqual(await createGithubAdapter(queued.exec).checksPendingDetail!({ cwd: "/repo", number: 42 }), {
    phase: "queued_for_runner",
    startedAt: null,
  });
  assert.deepEqual(queued.calls[0], ["pr", "view", "42", "--json", "statusCheckRollup"]);

  // A read still reporting the previous head is not this head's pending detail.
  const stale = queuedExec([
    {
      stdout: JSON.stringify({
        headRefOid: "old-head",
        statusCheckRollup: [{ name: "a", status: "in_progress", startedAt: "2026-12-31T16:30:00Z" }],
      }),
    },
  ]);
  assert.equal(
    await createGithubAdapter(stale.exec).checksPendingDetail!({ cwd: "/repo", number: 42, expectedHeadSha: "new-head" }),
    null
  );
  assert.deepEqual(stale.calls[0], ["pr", "view", "42", "--json", "headRefOid,statusCheckRollup"]);
});

test("pollPrChecks forwards its selector to checksSnapshot on every poll iteration", async () => {
  const seen: Array<{ number?: number; branch?: string }> = [];
  const adapter: GithubAdapter = {
    viewPr: async () => null,
    createDraftPr: async () => ({ ok: false, reason: "unused", noCommits: false }),
    checksSnapshot: async ({ number, branch }) => {
      seen.push({ number, branch });
      return "success";
    },
    publishReview: async () => ({ ok: false, reason: "unused" }),
  };
  await pollPrChecks(adapter, { cwd: "/repo", timeoutMs: 1000, intervalMs: 5, number: 42 });
  assert.deepEqual(seen, [{ number: 42, branch: undefined }]);
});

function fakeAdapter(sequence: ChecksSnapshot[]): GithubAdapter {
  const queue = [...sequence];
  let last: ChecksSnapshot = "pending";
  return {
    viewPr: async () => null,
    createDraftPr: async () => ({ ok: false, reason: "unused", noCommits: false }),
    checksSnapshot: async () => {
      if (queue.length) last = queue.shift()!;
      return last;
    },
    publishReview: async () => ({ ok: false, reason: "unused" }),
  };
}

test("pollPrChecks returns immediately on success/failure without polling again", async () => {
  assert.equal(await pollPrChecks(fakeAdapter(["success"]), { cwd: "/x", timeoutMs: 1000, intervalMs: 5 }), "success");
  assert.equal(await pollPrChecks(fakeAdapter(["failure"]), { cwd: "/x", timeoutMs: 1000, intervalMs: 5 }), "failure");
  assert.equal(await pollPrChecks(fakeAdapter(["skipped"]), { cwd: "/x", timeoutMs: 1000, intervalMs: 5 }), "skipped");
});

test("NOT-1106: pollPrChecksDetailed returns skipped terminally on the first all-skipped read", async () => {
  let reads = 0;
  const adapter: GithubAdapter = {
    viewPr: async () => null,
    createDraftPr: async () => ({ ok: false, reason: "unused", noCommits: false }),
    checksSnapshot: async () => {
      reads++;
      return "skipped";
    },
    publishReview: async () => ({ ok: false, reason: "unused" }),
  };
  // A long interval: a second read would have to sleep first, so reads === 1 also
  // proves the poll returned without sleeping instead of spinning to the timeout.
  const detail = await pollPrChecksDetailed(adapter, { cwd: "/x", timeoutMs: 1000, intervalMs: 5000 });
  assert.deepEqual(detail, { result: "skipped", lastSnapshot: "skipped", aborted: false });
  assert.equal(reads, 1);
});

test("NOT-1845: pollPrChecksDetailed stops terminally on an interrupted snapshot but still reports failure", async () => {
  let reads = 0;
  const adapter: GithubAdapter = {
    viewPr: async () => null,
    createDraftPr: async () => ({ ok: false, reason: "unused", noCommits: false }),
    checksSnapshot: async () => {
      reads++;
      return "interrupted";
    },
    publishReview: async () => ({ ok: false, reason: "unused" }),
  };
  const detail = await pollPrChecksDetailed(adapter, { cwd: "/x", timeoutMs: 1000, intervalMs: 5000 });
  // Existing poll callers keep their collapsed contract (`failure`); the detail
  // carries the interrupted distinction for the rerun routing above the poll.
  assert.deepEqual(detail, { result: "failure", lastSnapshot: "interrupted", aborted: false });
  assert.equal(reads, 1);
  assert.equal(await pollPrChecks(fakeAdapter(["interrupted"]), { cwd: "/x", timeoutMs: 1000, intervalMs: 5 }), "failure");
});

test("NOT-1845: rerunWorkflowRun shells out to `gh run rerun <id>`", async () => {
  const rerun = queuedExec([{ stdout: "" }]);
  await createGithubAdapter(rerun.exec).rerunWorkflowRun!({ cwd: "/repo", runId: "424242" });
  assert.deepEqual(rerun.calls[0], ["run", "rerun", "424242"]);
});

test("pollPrChecks requires none to be read twice in a row before concluding no checks are configured", async () => {
  // A single "none" read (Actions hasn't created its check runs yet) must NOT resolve.
  const result = await pollPrChecks(fakeAdapter(["none", "pending", "none", "none"]), {
    cwd: "/x",
    timeoutMs: 1000,
    intervalMs: 5,
  });
  assert.equal(result, "none");
});

test("pollPrChecks fails closed as timeout if the none-streak never completes in time", async () => {
  // timeoutMs: 0 — the deadline is already passed after the very first read, before a
  // second "none" can confirm the streak, so this must NOT resolve as "none".
  const result = await pollPrChecks(fakeAdapter(["none"]), { cwd: "/x", timeoutMs: 0, intervalMs: 10 });
  assert.equal(result, "timeout");
});

test("pollPrChecks keeps polling through pending until a terminal state resolves", async () => {
  const result = await pollPrChecks(fakeAdapter(["pending", "pending", "success"]), {
    cwd: "/x",
    timeoutMs: 1000,
    intervalMs: 5,
  });
  assert.equal(result, "success");
});

test("pollPrChecks gives up as timeout when checks stay pending past the deadline", async () => {
  const result = await pollPrChecks(fakeAdapter(["pending", "pending", "pending", "pending"]), {
    cwd: "/x",
    timeoutMs: 20,
    intervalMs: 10,
  });
  assert.equal(result, "timeout");
});

test("pollPrChecks bails out as timeout immediately when the lease signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await pollPrChecks(fakeAdapter(["pending"]), {
    cwd: "/x",
    timeoutMs: 1000,
    intervalMs: 5,
    signal: controller.signal,
  });
  assert.equal(result, "timeout");
});

test("NOT-311: pollPrChecksDetailed reports the last snapshot so a timeout can tell pending from abort", async () => {
  const pending = await pollPrChecksDetailed(fakeAdapter(["pending", "pending", "pending", "pending"]), {
    cwd: "/x",
    timeoutMs: 20,
    intervalMs: 10,
  });
  assert.deepEqual(pending, { result: "timeout", lastSnapshot: "pending", aborted: false });

  const controller = new AbortController();
  controller.abort();
  const aborted = await pollPrChecksDetailed(fakeAdapter(["pending"]), {
    cwd: "/x",
    timeoutMs: 1000,
    intervalMs: 5,
    signal: controller.signal,
  });
  assert.deepEqual(aborted, { result: "timeout", lastSnapshot: null, aborted: true });

  const none = await pollPrChecksDetailed(fakeAdapter(["none", "none"]), { cwd: "/x", timeoutMs: 1000, intervalMs: 5 });
  assert.deepEqual(none, { result: "none", lastSnapshot: "none", aborted: false });

  const incompleteNoneStreak = await pollPrChecksDetailed(fakeAdapter(["none"]), {
    cwd: "/x",
    timeoutMs: 0,
    intervalMs: 10,
  });
  assert.deepEqual(incompleteNoneStreak, { result: "timeout", lastSnapshot: "none", aborted: false });
});

test("NOT-311: workflowHasPullRequestTrigger matches inline, list, and block on: forms", () => {
  assert.equal(workflowHasPullRequestTrigger("on: pull_request\njobs:\n  x:\n    runs-on: ubuntu-latest\n"), true);
  assert.equal(workflowHasPullRequestTrigger("on: [push, pull_request]\n"), true);
  assert.equal(workflowHasPullRequestTrigger("on:\n  push:\n    branches: [main]\n  pull_request:\n    branches: [main]\n"), true);
  assert.equal(workflowHasPullRequestTrigger("on:\n  push:\n    branches: [main]\n"), false);
  assert.equal(workflowHasPullRequestTrigger("on: push\n"), false);
  assert.equal(workflowHasPullRequestTrigger("on:\n  schedule:\n    - cron: '0 0 * * *'\n"), false);
  assert.equal(workflowHasPullRequestTrigger("jobs:\n  x:\n    runs-on: ubuntu-latest\n"), false);
  // A pull_request mention outside `on:` (job name) must not qualify.
  assert.equal(
    workflowHasPullRequestTrigger("on: push\njobs:\n  pull_request_preview:\n    runs-on: ubuntu-latest\n"),
    false
  );
});

test("NOT-311: baseRefHasPullRequestWorkflow reads the base ref tree, false without workflows, null on unknown ref", async () => {
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const setup = (files: Record<string, string>): { repo: string; remote: string } => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-gh-wf-repo-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.join(repo, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), content);
    }
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-gh-wf-remote-"));
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    git("remote", "add", "origin", remote);
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
    return { repo, remote };
  };

  const withCi = setup({
    "README.md": "hi\n",
    ".github/workflows/ci.yml": "name: ci\non:\n  pull_request:\n    branches: [main]\njobs:\n  x:\n    runs-on: ubuntu-latest\n",
  });
  const pushOnly = setup({
    "README.md": "hi\n",
    ".github/workflows/nightly.yml": "name: nightly\non:\n  schedule:\n    - cron: '0 0 * * *'\njobs:\n  x:\n    runs-on: ubuntu-latest\n",
  });
  const bare = setup({ "README.md": "hi\n" });
  try {
    assert.equal(await baseRefHasPullRequestWorkflow(withCi.repo, "main"), true);
    assert.equal(await baseRefHasPullRequestWorkflow(pushOnly.repo, "main"), false);
    assert.equal(await baseRefHasPullRequestWorkflow(bare.repo, "main"), false);
    assert.equal(await baseRefHasPullRequestWorkflow(bare.repo, "no-such-branch"), null);
    // NOT-1825: the scan distinguishes zero workflows from workflows that
    // exist but never trigger on pull_request (both read false above).
    assert.deepEqual(await baseWorkflowScan(withCi.repo, "main"), { workflowCount: 1, hasPullRequestWorkflow: true });
    assert.deepEqual(await baseWorkflowScan(pushOnly.repo, "main"), { workflowCount: 1, hasPullRequestWorkflow: false });
    assert.deepEqual(await baseWorkflowScan(bare.repo, "main"), { workflowCount: 0, hasPullRequestWorkflow: false });
    assert.equal(await baseWorkflowScan(bare.repo, "no-such-branch"), null);
  } finally {
    for (const { repo, remote } of [withCi, pushOnly, bare]) {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(remote, { recursive: true, force: true });
    }
  }
});

// --- NOT-252: terminal checks_failed enrichment ---

const HEAD_SHA = "abc123def456abc123def456abc123def456abcd";

function prViewWithRollup(rollup: unknown[], headSha: string = HEAD_SHA): string {
  return JSON.stringify({ headRefOid: headSha, statusCheckRollup: rollup });
}

function actionsCheck(name: string, conclusion: string, runId: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    status: "COMPLETED",
    conclusion,
    workflowName: "CI",
    detailsUrl: `https://github.com/o/r/actions/runs/${runId}/jobs/999?check_suite_focus=true`,
    ...extra,
  };
}

/** The NOT-245 shape: `npm ci` dying on a stale exact pin, buried in setup noise. */
const NPM_E404_LOG = [
  "Run npm ci",
  " .npm ci --no-audit --no-fund",
  "  added 12 packages in 3s",
  "  npm error code E404",
  "  npm error 404 Not Found - GET https://registry.npmjs.org/@agent-dealer%2fshared - Not found",
  "  npm error 404",
  "  npm error 404  '@agent-dealer/shared@1.1.8' is not in this registry.",
  "  npm error 404",
  "  npm error 404 Note that you can also install from a tarball.",
  "  Error: Process completed with exit code 1.",
].join("\n");

test("NOT-252: single failed check fetches its run log once and enriches details", async () => {
  const { exec, calls } = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "111"), actionsCheck("lint", "SUCCESS", "111")]) },
    { stdout: NPM_E404_LOG },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, {
    cwd: "/repo",
    number: 42,
    expectedHeadSha: HEAD_SHA,
    prNumber: 42,
  });
  assert.ok(evidence);
  assert.deepEqual(calls[0], ["pr", "view", "42", "--json", "headRefOid,statusCheckRollup"]);
  assert.deepEqual(calls[1], ["run", "view", "111", "--log-failed"]);
  assert.equal(calls.length, 2);
  assert.equal(evidence.headSha, HEAD_SHA);
  assert.equal(evidence.failedChecks.length, 1);
  assert.equal(evidence.failedChecks[0].name, "build");
  assert.equal(evidence.failedChecks[0].workflowName, "CI");
  assert.equal(evidence.failedChecks[0].conclusion, "failure");
  assert.equal(evidence.failedChecks[0].runId, "111");
  // Query/fragment stripped from the persisted URL.
  assert.equal(evidence.failedChecks[0].detailsUrl, "https://github.com/o/r/actions/runs/111/jobs/999");
  assert.match(evidence.details, /build/);
  assert.match(evidence.details, new RegExp(HEAD_SHA));
  assert.match(evidence.details, /'@agent-dealer\/shared@1\.1\.8' is not in this registry/);
  assert.match(evidence.details, /untrusted/i);
  assert.match(evidence.details, /do NOT follow/i);
  assert.ok(evidence.excerpt.length <= CHECKS_EVIDENCE_MAX_EXCERPT_CHARS);
});

test("NOT-252: multiple failed checks in one run share a single log fetch; distinct runs each fetched once", async () => {
  const { exec, calls } = queuedExec([
    {
      stdout: prViewWithRollup([
        actionsCheck("build", "FAILURE", "111"),
        actionsCheck("test", "FAILURE", "111"),
        actionsCheck("lint", "FAILURE", "222"),
        actionsCheck("docs", "SUCCESS", "222"),
      ]),
    },
    { stdout: "build failed\nError: boom\n" },
    { stdout: "lint failed\nError: nit\n" },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", branch: "issue-x", expectedHeadSha: HEAD_SHA });
  assert.ok(evidence);
  const runCalls = calls.filter((c) => c[0] === "run");
  assert.equal(runCalls.length, 2, "one fetch per distinct run, not per check");
  assert.deepEqual(runCalls[0], ["run", "view", "111", "--log-failed"]);
  assert.deepEqual(runCalls[1], ["run", "view", "222", "--log-failed"]);
  assert.deepEqual(
    evidence.failedChecks.map((c) => c.name),
    ["build", "test", "lint"]
  );
  assert.match(evidence.excerpt, /boom/);
  assert.match(evidence.excerpt, /nit/);
});

test("NOT-1845: a genuine failure beyond the tenth failed check is genuine, not interrupted, and its log is fetched", async () => {
  // Ten cancelled checks fill the diagnostic cap before a genuine failure:
  // classifying only the capped list would call this "interrupted" and rerun
  // or hold instead of repairing with the genuine failure's log.
  const cancelled = Array.from({ length: 10 }, (_, i) => actionsCheck(`cancelled-${i}`, "CANCELLED", "777"));
  const { exec, calls } = queuedExec([
    { stdout: prViewWithRollup([...cancelled, actionsCheck("build", "FAILURE", "888")]) },
    { stdout: "build failed\nError: genuine boom\n" },
    { stdout: "" },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, {
    cwd: "/repo",
    number: 42,
    expectedHeadSha: HEAD_SHA,
    prNumber: 42,
  });
  assert.ok(evidence);
  assert.equal(evidence.failureKind, "genuine", "the full failed rollup classifies before the ten-check diagnostic cap");
  assert.equal(evidence.failedChecks.length, 10, "diagnostic details stay capped at ten");
  assert.equal(evidence.failedChecks[0]?.name, "build", "the genuine failure survives the cap");
  assert.equal(evidence.failedChecks[0]?.conclusion, "failure");
  assert.deepEqual(calls.filter((c) => c[0] === "run")[0], ["run", "view", "888", "--log-failed"]);
  assert.match(evidence.excerpt, /genuine boom/);
  assert.match(evidence.details, /genuine boom/);
});

test("NOT-1845: interrupted runs beyond the ten-check diagnostic cap still surface as rerun targets with their attempt", async () => {
  // Eleven cancelled checks across two Actions runs: the eleventh (run 888,
  // attempt 3, completed at a known time) falls outside the ten-check
  // diagnostic cap, but it is still a rerun target — capping the targets
  // with the diagnostics left run 888 cancelled forever while the marker
  // for run 777 held the observation as CI infrastructure.
  const cancelled = Array.from({ length: 10 }, (_, i) =>
    actionsCheck(`cancelled-${i}`, "CANCELLED", "777", { completedAt: "2026-11-15T18:01:00Z" })
  );
  const late = actionsCheck("late-jobs", "CANCELLED", "888", {
    detailsUrl: "https://github.com/o/r/actions/runs/888/attempts/3/job/4242",
    completedAt: "2026-11-15T18:05:00Z",
  });
  const { exec } = queuedExec([{ stdout: prViewWithRollup([...cancelled, late]) }, { stdout: "" }]);
  const evidence = await fetchChecksFailureEvidence(exec, {
    cwd: "/repo",
    number: 42,
    expectedHeadSha: HEAD_SHA,
    prNumber: 42,
  });
  assert.ok(evidence);
  assert.equal(evidence.failureKind, "interrupted");
  assert.equal(evidence.failedChecks.length, 10, "diagnostic details stay capped at ten");
  assert.deepEqual(
    evidence.interruptedRuns,
    [
      { runId: "777", attempt: 1, completedAt: "2026-11-15T18:01:00Z" },
      { runId: "888", attempt: 3, completedAt: "2026-11-15T18:05:00Z" },
    ],
    "rerun targets come from the full rollup: both runs, with the attempt each was cancelled on"
  );
  const lateCheck = evidence.failedChecks.find((c) => c.runId === "888");
  assert.equal(lateCheck, undefined, "the eleventh check is diagnostic-capped out of failedChecks");
});

test("NOT-1902: base comparison matches identical normalized evidence and rejects different, stale, or incomplete evidence", () => {
  const BASE_SHA = "1111111111111111111111111111111111111111";
  const HEAD = "2222222222222222222222222222222222222222";
  const prBuild = {
    name: "build",
    workflowName: "CI",
    conclusion: "failure",
    runId: "777",
    runAttempt: 1,
    failureEvidence: "2026-12-31T10:00:00.000Z not ok 3 - build widget (run 77777777)\nError: expected 1 got 2 at 10:11:12",
  };
  const baseBuild = {
    name: "build",
    workflowName: "CI",
    conclusion: "failure",
    runId: "555",
    failureEvidence: "2026-12-30T09:00:00.000Z not ok 3 - build widget (run 55555555)\nError: expected 1 got 2 at 23:59:59",
  };
  // Identical diagnostic modulo timestamps and run IDs matches, with both
  // SHAs, both run IDs, and the match reason recorded.
  const matched = compareChecksWithBase({ headSha: HEAD, baseSha: BASE_SHA, prChecks: [prBuild], baseChecks: [baseBuild] });
  assert.equal(matched.status, "all_matched");
  assert.equal(matched.matchedChecks.length, 1);
  assert.equal(matched.matchedChecks[0]!.baseSha, BASE_SHA);
  assert.equal(matched.matchedChecks[0]!.headSha, HEAD);
  assert.equal(matched.matchedChecks[0]!.prRunId, "777");
  assert.equal(matched.matchedChecks[0]!.baseRunId, "555");
  assert.match(matched.matchedChecks[0]!.reason, /identical normalized failure evidence/);
  assert.deepEqual(matched.prOnlyChecks, []);
  assert.equal(normalizeCiFailureEvidence(prBuild.failureEvidence), normalizeCiFailureEvidence(baseBuild.failureEvidence));

  // A different diagnostic under the same job name never matches.
  const different = compareChecksWithBase({
    headSha: HEAD,
    baseSha: BASE_SHA,
    prChecks: [prBuild],
    baseChecks: [{ ...baseBuild, failureEvidence: "not ok 3 - build widget\nError: expected 1 got 3" }],
  });
  assert.equal(different.status, "no_match");
  assert.deepEqual(different.prOnlyChecks.map((c) => c.name), ["build"]);

  // Stale base results (checks not from the exact expected tip) never match.
  const stale = compareChecksWithBase({
    headSha: HEAD,
    baseSha: BASE_SHA,
    expectedBaseSha: "3333333333333333333333333333333333333333",
    prChecks: [prBuild],
    baseChecks: [baseBuild],
  });
  assert.equal(stale.status, "stale");
  assert.deepEqual(stale.matchedChecks, []);

  // Missing base tip is unavailable, never a match.
  assert.equal(compareChecksWithBase({ headSha: HEAD, prChecks: [prBuild], baseChecks: [baseBuild] }).status, "unavailable");

  // Incomplete evidence on either side cannot establish a match — job name
  // alone is not enough.
  const noPrEvidence = compareChecksWithBase({
    headSha: HEAD,
    baseSha: BASE_SHA,
    prChecks: [{ ...prBuild, failureEvidence: undefined, logUnavailable: true }],
    baseChecks: [baseBuild],
  });
  assert.equal(noPrEvidence.status, "no_match");
  const noBaseEvidence = compareChecksWithBase({
    headSha: HEAD,
    baseSha: BASE_SHA,
    prChecks: [prBuild],
    baseChecks: [{ ...baseBuild, failureEvidence: undefined, logUnavailable: true }],
  });
  assert.equal(noBaseEvidence.status, "no_match");

  // Incomplete workflow identity can never establish a match: when both
  // sides lack a workflow name that is not "the same workflow" — and a
  // one-sided workflow name is a mismatch, not a wildcard.
  const noWorkflowIdentity = compareChecksWithBase({
    headSha: HEAD,
    baseSha: BASE_SHA,
    prChecks: [{ ...prBuild, workflowName: undefined }],
    baseChecks: [{ ...baseBuild, workflowName: undefined }],
  });
  assert.equal(noWorkflowIdentity.status, "no_match", "both workflows missing cannot match");
  assert.deepEqual(noWorkflowIdentity.prOnlyChecks.map((c) => c.name), ["build"]);
  const oneSidedWorkflow = compareChecksWithBase({
    headSha: HEAD,
    baseSha: BASE_SHA,
    prChecks: [{ ...prBuild, workflowName: undefined }],
    baseChecks: [baseBuild],
  });
  assert.equal(oneSidedWorkflow.status, "no_match", "a one-sided workflow name cannot match");

  // A structured multi-job log with no lines for the named job yields no
  // evidence for that job — another job's diagnostic must never be borrowed.
  const multiJobLog = [
    "other-job\tTests\t2026-12-30T09:00:00.000Z not ok 3 - build widget (run 55555555)",
    "other-job\tTests\t2026-12-30T09:00:01.000Z Error: expected 1 got 2",
  ].join("\n");
  assert.equal(extractFailureDiagnosticEvidence(multiJobLog, "build"), "", "no lines for the named job means no evidence");
  assert.match(extractFailureDiagnosticEvidence(multiJobLog, "other-job"), /expected 1 got 2/);

  // Mixed rollup: the matched failure is identified, the PR-only failure is retained.
  const prTest = {
    name: "test",
    workflowName: "CI",
    conclusion: "failure",
    runId: "888",
    failureEvidence: "not ok 9 - pr only test\nError: pr-only boom",
  };
  const mixed = compareChecksWithBase({
    headSha: HEAD,
    baseSha: BASE_SHA,
    prChecks: [prBuild, prTest],
    baseChecks: [baseBuild, { name: "test", workflowName: "CI", conclusion: "failure", runId: "555", failureEvidence: "not ok 9 - pr only test\nError: different base boom" }],
  });
  assert.equal(mixed.status, "mixed");
  assert.deepEqual(mixed.matchedChecks.map((c) => c.name), ["build"]);
  assert.deepEqual(mixed.prOnlyChecks.map((c) => c.name), ["test"]);

  // Truncated evidence can never establish a match: two logs whose first
  // 4,000 fingerprint characters are identical but whose later diagnostics
  // differ are different failures, not inherited ones.
  const longPadding = Array.from(
    { length: 120 },
    (_, i) => `build\tTests\t2026-12-31T10:00:00.000Z Error: padding filler line ${i} ${"x".repeat(40)}`
  ).join("\n");
  const longPrLog = `build\tTests\t2026-12-31T10:00:00.000Z not ok 3 - build widget\n${longPadding}\nbuild\tTests\t2026-12-31T10:00:02.000Z Error: pr-only late diagnostic`;
  const longBaseLog = `build\tTests\t2026-12-30T09:00:00.000Z not ok 3 - build widget\n${longPadding}\nbuild\tTests\t2026-12-30T09:00:02.000Z Error: different base late diagnostic`;
  const longPrEvidence = extractFailureDiagnosticEvidence(longPrLog, "build");
  const longBaseEvidence = extractFailureDiagnosticEvidence(longBaseLog, "build");
  assert.equal(longPrEvidence, "", "over-cap fingerprint evidence is incomplete, not truncated-and-compared");
  assert.equal(longBaseEvidence, "", "over-cap fingerprint evidence is incomplete, not truncated-and-compared");
  const truncatedMatch = compareChecksWithBase({
    headSha: HEAD,
    baseSha: BASE_SHA,
    prChecks: [{ ...prBuild, failureEvidence: longPrEvidence }],
    baseChecks: [{ ...baseBuild, failureEvidence: longBaseEvidence }],
  });
  assert.equal(truncatedMatch.status, "no_match", "a truncated fingerprint hiding a different later diagnostic cannot match");
  assert.deepEqual(truncatedMatch.prOnlyChecks.map((c) => c.name), ["build"]);

  // Evidence already at the cap (e.g. persisted by an older build) cannot be
  // proven complete either, even when both sides are byte-identical.
  const cappedEvidence = `Error:${"x".repeat(3994)}`;
  assert.equal(cappedEvidence.length, 4000);
  const cappedMatch = compareChecksWithBase({
    headSha: HEAD,
    baseSha: BASE_SHA,
    prChecks: [{ ...prBuild, failureEvidence: cappedEvidence }],
    baseChecks: [{ ...baseBuild, failureEvidence: cappedEvidence }],
  });
  assert.equal(cappedMatch.status, "no_match", "evidence at the truncation cap is treated as incomplete");
});

test("NOT-1902: fetchChecksFailureEvidence compares the full rollup with the exact base tip and keeps only the PR-only failure in a mixed repair", async () => {
  const BASE_SHA = "1111111111111111111111111111111111111111";
  const prBuildLog = [
    "build\tUnit tests\t2026-12-31T10:00:00.000Z not ok 3 - build widget (run 77777777)",
    "build\tUnit tests\t2026-12-31T10:00:01.000Z Error: expected 1 got 2",
  ].join("\n");
  const prTestLog = [
    "test\tUnit tests\t2026-12-31T10:00:00.000Z not ok 9 - pr only test (run 88888888)",
    "test\tUnit tests\t2026-12-31T10:00:01.000Z Error: pr-only boom",
  ].join("\n");
  const baseLog = [
    "build\tUnit tests\t2026-12-30T09:00:00.000Z not ok 3 - build widget (run 55555555)",
    "build\tUnit tests\t2026-12-30T09:00:01.000Z Error: expected 1 got 2",
    "test\tUnit tests\t2026-12-30T09:00:00.000Z not ok 9 - pr only test (run 55555555)",
    "test\tUnit tests\t2026-12-30T09:00:01.000Z Error: different base boom",
  ].join("\n");
  const { exec, calls } = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "777"), actionsCheck("test", "FAILURE", "888")]) },
    { stdout: prBuildLog },
    { stdout: prTestLog },
    {
      stdout: JSON.stringify({
        workflow_runs: [
          { id: 555, name: "CI", status: "completed", conclusion: "failure", head_sha: BASE_SHA, run_attempt: 1, html_url: "https://github.com/o/r/actions/runs/555" },
        ],
      }),
    },
    {
      stdout: JSON.stringify({
        jobs: [
          { name: "build", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/555/job/1" },
          { name: "test", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/555/job/2" },
        ],
      }),
    },
    { stdout: baseLog },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, {
    cwd: "/repo",
    number: 42,
    expectedHeadSha: HEAD_SHA,
    prNumber: 42,
    baseSha: BASE_SHA,
  });
  assert.ok(evidence);
  assert.ok(calls.some((c) => c.join(" ").includes(`actions/runs?head_sha=${BASE_SHA}`)), "base runs are read for the exact base SHA");
  assert.ok(calls.some((c) => c.join(" ").includes("actions/runs/555/jobs")), "base jobs are read for the base run");
  assert.equal(evidence.baseComparison?.status, "mixed");
  assert.equal(evidence.baseComparison?.baseSha, BASE_SHA);
  assert.equal(evidence.baseComparison?.headSha, HEAD_SHA);
  assert.deepEqual(evidence.baseComparison?.matchedChecks.map((c) => [c.name, c.prRunId, c.baseRunId]), [["build", "777", "555"]]);
  assert.match(evidence.baseComparison?.matchedChecks[0]?.reason ?? "", /identical normalized failure evidence/);
  assert.deepEqual(evidence.baseComparison?.prOnlyChecks.map((c) => c.name), ["test"], "the PR-only failure is retained for repair");
  assert.match(evidence.details, /pr-only boom/, "the repair details carry the PR-only diagnostic");
  assert.doesNotMatch(evidence.details, /expected 1 got 2/, "the inherited diagnostic is not sent to repair");
  const buildCheck = evidence.failedChecks.find((c) => c.name === "build");
  assert.ok(buildCheck?.failureEvidence, "per-check normalized evidence is recorded");
  assert.doesNotMatch(buildCheck!.failureEvidence!, /77777777|2026-12-31T/, "timestamps and run IDs are stripped from the recorded evidence");

  // Full-rollup comparison: six failures in six distinct PR runs must all
  // be compared — a failure past the five-run diagnostic fetch cap still
  // matches its identical base failure instead of entering repair.
  const sixJobs = ["job-a", "job-b", "job-c", "job-d", "job-e", "job-f"];
  const sixRunIds = sixJobs.map((_, i) => String(101 + i));
  const sixPrLogs = new Map(
    sixJobs.map((name, i) => [
      sixRunIds[i]!,
      [
        `${name}\tTests\t2026-12-31T10:00:00.000Z not ok 1 - ${name} boom (run 77777777)`,
        `${name}\tTests\t2026-12-31T10:00:01.000Z Error: ${name} diagnostic`,
      ].join("\n"),
    ])
  );
  const sixBaseLog = sixJobs
    .map((name) =>
      [
        `${name}\tTests\t2026-12-30T09:00:00.000Z not ok 1 - ${name} boom (run 55555555)`,
        `${name}\tTests\t2026-12-30T09:00:01.000Z Error: ${name} diagnostic`,
      ].join("\n")
    )
    .join("\n");
  const sixCalls: string[][] = [];
  const sixExec: GhExec = async (args) => {
    sixCalls.push(args);
    const joined = args.join(" ");
    if (args[0] === "pr") {
      return { stdout: prViewWithRollup(sixJobs.map((name, i) => actionsCheck(name, "FAILURE", sixRunIds[i]!))) };
    }
    if (args[0] === "run" && args[1] === "view") {
      const runId = args[2]!;
      return { stdout: runId === "555" ? sixBaseLog : (sixPrLogs.get(runId) ?? "") };
    }
    if (joined.includes(`actions/runs?head_sha=${BASE_SHA}`)) {
      return {
        stdout: JSON.stringify({
          workflow_runs: [
            { id: 555, name: "CI", status: "completed", conclusion: "failure", head_sha: BASE_SHA, run_attempt: 1, html_url: "https://github.com/o/r/actions/runs/555" },
          ],
        }),
      };
    }
    if (joined.includes("actions/runs/555/jobs")) {
      return {
        stdout: JSON.stringify({
          jobs: sixJobs.map((name, i) => ({
            name,
            status: "completed",
            conclusion: "failure",
            html_url: `https://github.com/o/r/actions/runs/555/job/${i + 1}`,
          })),
        }),
      };
    }
    return { stdout: "" };
  };
  const sixEvidence = await fetchChecksFailureEvidence(sixExec, {
    cwd: "/repo",
    number: 42,
    expectedHeadSha: HEAD_SHA,
    prNumber: 42,
    baseSha: BASE_SHA,
  });
  assert.ok(sixEvidence);
  assert.equal(sixEvidence.baseComparison?.status, "all_matched", "all six distinct-run failures match the base");
  assert.deepEqual(sixEvidence.baseComparison?.prOnlyChecks, [], "no sixth-run failure is left for repair");
  assert.equal(
    sixCalls.filter((c) => c[0] === "run" && c[1] === "view" && c[2] !== "555").length,
    6,
    "every distinct PR run log is fetched for the comparison"
  );

  // A base run that reports no head SHA is not an exact-tip run: its
  // failures can never establish a match.
  const noShaExec = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "777")]) },
    { stdout: prBuildLog },
    {
      stdout: JSON.stringify({
        workflow_runs: [
          { id: 555, name: "CI", status: "completed", conclusion: "failure", run_attempt: 1, html_url: "https://github.com/o/r/actions/runs/555" },
        ],
      }),
    },
    {
      stdout: JSON.stringify({
        jobs: [{ name: "build", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/555/job/1" }],
      }),
    },
    { stdout: baseLog },
  ]);
  const noShaEvidence = await fetchChecksFailureEvidence(noShaExec.exec, {
    cwd: "/repo",
    number: 42,
    expectedHeadSha: HEAD_SHA,
    prNumber: 42,
    baseSha: BASE_SHA,
  });
  assert.ok(noShaEvidence);
  assert.equal(noShaEvidence.baseComparison?.status, "unavailable", "a base run without head_sha proves nothing about the tip");
  assert.deepEqual(noShaEvidence.baseComparison?.prOnlyChecks.map((c) => c.name), ["build"]);

  // A base log whose failure lines belong only to another job in the run
  // cannot substantiate this job's match.
  const otherJobExec = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "777")]) },
    { stdout: prBuildLog },
    {
      stdout: JSON.stringify({
        workflow_runs: [
          { id: 555, name: "CI", status: "completed", conclusion: "failure", head_sha: BASE_SHA, run_attempt: 1, html_url: "https://github.com/o/r/actions/runs/555" },
        ],
      }),
    },
    {
      stdout: JSON.stringify({
        jobs: [{ name: "build", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/555/job/1" }],
      }),
    },
    {
      stdout: [
        "other-job\tTests\t2026-12-30T09:00:00.000Z not ok 3 - build widget (run 55555555)",
        "other-job\tTests\t2026-12-30T09:00:01.000Z Error: expected 1 got 2",
      ].join("\n"),
    },
  ]);
  const otherJobEvidence = await fetchChecksFailureEvidence(otherJobExec.exec, {
    cwd: "/repo",
    number: 42,
    expectedHeadSha: HEAD_SHA,
    prNumber: 42,
    baseSha: BASE_SHA,
  });
  assert.ok(otherJobEvidence);
  assert.equal(otherJobEvidence.baseComparison?.status, "no_match", "another job's diagnostic cannot match this job");
  assert.deepEqual(otherJobEvidence.baseComparison?.prOnlyChecks.map((c) => c.name), ["build"]);

  // NOT-1902 repair round 3: the base tip is fetched fresh at comparison
  // time. A long CI poll can outlive the last fetch, so a stale local
  // origin/main must never establish a match for a failure the current tip
  // no longer (or never did) reproduce — and the advanced tip must match.
  {
    const { execFileSync } = await import("node:child_process");
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-gh-fresh-base-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
    const remote = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-gh-fresh-remote-"));
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
      git("add", ".");
      git("commit", "-q", "-m", "a");
      const staleSha = git("rev-parse", "HEAD").trim();
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
      git("remote", "add", "origin", remote);
      git("push", "-q", "origin", "main");
      git("fetch", "-q", "origin");
      // The base advances during the poll; the local remote-tracking ref
      // stays at the stale tip (no fetch since CI started).
      fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
      git("add", ".");
      git("commit", "-q", "-m", "b");
      git("push", "-q", "origin", "main");
      const freshSha = git("rev-parse", "HEAD").trim();
      git("update-ref", "refs/remotes/origin/main", staleSha);
      assert.equal(git("rev-parse", "origin/main").trim(), staleSha, "the local base ref is stale before the comparison");

      const freshCalls: string[][] = [];
      const freshExec: GhExec = async (args) => {
        freshCalls.push(args);
        const joined = args.join(" ");
        if (args[0] === "pr") return { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "777")]) };
        if (args[0] === "run" && args[1] === "view") return { stdout: args[2] === "555" ? baseLog : prBuildLog };
        if (joined.includes("actions/runs?head_sha=")) {
          return joined.includes(`head_sha=${freshSha}`)
            ? {
                stdout: JSON.stringify({
                  workflow_runs: [
                    { id: 555, name: "CI", status: "completed", conclusion: "failure", head_sha: freshSha, run_attempt: 1, html_url: "https://github.com/o/r/actions/runs/555" },
                  ],
                }),
              }
            : { stdout: JSON.stringify({ workflow_runs: [] }) };
        }
        if (joined.includes("actions/runs/555/jobs")) {
          return {
            stdout: JSON.stringify({
              jobs: [{ name: "build", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/555/job/1" }],
            }),
          };
        }
        return { stdout: "" };
      };
      const freshEvidence = await fetchChecksFailureEvidence(freshExec, {
        cwd: repo,
        number: 42,
        expectedHeadSha: HEAD_SHA,
        prNumber: 42,
        baseRef: "main",
      });
      assert.ok(freshEvidence);
      assert.ok(
        freshCalls.some((c) => c.join(" ").includes(`actions/runs?head_sha=${freshSha}`)),
        "the base comparison reads the freshly fetched tip, not the stale local ref"
      );
      assert.equal(freshEvidence.baseComparison?.baseSha, freshSha, "the recorded base SHA is the current tip");
      assert.equal(freshEvidence.baseComparison?.status, "all_matched", "the identical failure matches the current tip");
      assert.equal(git("rev-parse", "origin/main").trim(), freshSha, "the comparison fetched origin/main first");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(remote, { recursive: true, force: true });
    }
  }

  // NOT-1902 repair round 3: matched and PR-only checks sharing one run —
  // when the PR-only check yielded no extracted fingerprint, the repair
  // excerpt/details must still not carry the matched check's diagnostic
  // from the shared run log.
  {
    const sameRunPrLog = [
      "build\tUnit tests\t2026-12-31T10:00:00.000Z not ok 3 - build widget (run 77777777)",
      "build\tUnit tests\t2026-12-31T10:00:01.000Z Error: expected 1 got 2",
      "test\tUnit tests\t2026-12-31T10:00:00.000Z plain step output recorded during the run",
    ].join("\n");
    const sameRunExec = queuedExec([
      { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "777"), actionsCheck("test", "FAILURE", "777")]) },
      { stdout: sameRunPrLog },
      {
        stdout: JSON.stringify({
          workflow_runs: [
            { id: 555, name: "CI", status: "completed", conclusion: "failure", head_sha: BASE_SHA, run_attempt: 1, html_url: "https://github.com/o/r/actions/runs/555" },
          ],
        }),
      },
      {
        stdout: JSON.stringify({
          jobs: [{ name: "build", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/555/job/1" }],
        }),
      },
      { stdout: baseLog },
    ]);
    const sameRunEvidence = await fetchChecksFailureEvidence(sameRunExec.exec, {
      cwd: "/repo",
      number: 42,
      expectedHeadSha: HEAD_SHA,
      prNumber: 42,
      baseSha: BASE_SHA,
    });
    assert.ok(sameRunEvidence);
    assert.equal(sameRunEvidence.baseComparison?.status, "mixed");
    assert.deepEqual(sameRunEvidence.baseComparison?.prOnlyChecks.map((c) => c.name), ["test"]);
    const testCheck = sameRunEvidence.failedChecks.find((c) => c.name === "test");
    assert.ok(testCheck, "the PR-only check is retained");
    assert.ok(!testCheck.failureEvidence, "the PR-only check in this fixture has no extracted fingerprint");
    assert.doesNotMatch(sameRunEvidence.excerpt, /expected 1 got 2/, "the shared run log must not leak the inherited diagnostic into the excerpt");
    assert.doesNotMatch(sameRunEvidence.details, /expected 1 got 2/, "the shared run log must not leak the inherited diagnostic into the repair details");
    assert.match(sameRunEvidence.details, /test/, "the repair details still name the PR-only check");
  }

  // NOT-1902 repair round 3: eleven matched failures in eleven distinct
  // runs — the eleventh is past the ten-check diagnostic cap on
  // failedChecks, so its rerun target (with attempt/completion evidence)
  // must ride the full-rollup baseMatchedRuns, like interruptedRuns.
  {
    const elevenJobs = ["job-a", "job-b", "job-c", "job-d", "job-e", "job-f", "job-g", "job-h", "job-i", "job-j", "job-k"];
    const elevenRunIds = elevenJobs.map((_, i) => String(101 + i));
    const elevenPrLogs = new Map(
      elevenJobs.map((name, i) => [
        elevenRunIds[i]!,
        [
          `${name}\tTests\t2026-12-31T10:00:00.000Z not ok 1 - ${name} boom (run 77777777)`,
          `${name}\tTests\t2026-12-31T10:00:01.000Z Error: ${name} diagnostic`,
        ].join("\n"),
      ])
    );
    const elevenBaseLog = elevenJobs
      .map((name) =>
        [
          `${name}\tTests\t2026-12-30T09:00:00.000Z not ok 1 - ${name} boom (run 55555555)`,
          `${name}\tTests\t2026-12-30T09:00:01.000Z Error: ${name} diagnostic`,
        ].join("\n")
      )
      .join("\n");
    const elevenExec: GhExec = async (args) => {
      const joined = args.join(" ");
      if (args[0] === "pr") {
        return {
          stdout: prViewWithRollup(
            elevenJobs.map((name, i) =>
              actionsCheck(name, "FAILURE", elevenRunIds[i]!, i === 10 ? { completedAt: "2026-12-31T10:05:00Z" } : {})
            )
          ),
        };
      }
      if (args[0] === "run" && args[1] === "view") {
        const runId = args[2]!;
        return { stdout: runId === "555" ? elevenBaseLog : (elevenPrLogs.get(runId) ?? "") };
      }
      if (joined.includes(`actions/runs?head_sha=${BASE_SHA}`)) {
        return {
          stdout: JSON.stringify({
            workflow_runs: [
              { id: 555, name: "CI", status: "completed", conclusion: "failure", head_sha: BASE_SHA, run_attempt: 1, html_url: "https://github.com/o/r/actions/runs/555" },
            ],
          }),
        };
      }
      if (joined.includes("actions/runs/555/jobs")) {
        return {
          stdout: JSON.stringify({
            jobs: elevenJobs.map((name, i) => ({
              name,
              status: "completed",
              conclusion: "failure",
              html_url: `https://github.com/o/r/actions/runs/555/job/${i + 1}`,
            })),
          }),
        };
      }
      return { stdout: "" };
    };
    const elevenEvidence = await fetchChecksFailureEvidence(elevenExec, {
      cwd: "/repo",
      number: 42,
      expectedHeadSha: HEAD_SHA,
      prNumber: 42,
      baseSha: BASE_SHA,
    });
    assert.ok(elevenEvidence);
    assert.equal(elevenEvidence.failedChecks.length, 10, "the diagnostic sample stays capped at ten");
    assert.equal(elevenEvidence.baseComparison?.status, "all_matched", "all eleven distinct-run failures match the base");
    assert.deepEqual(
      elevenEvidence.baseMatchedRuns?.map((r) => r.runId),
      elevenRunIds,
      "every matched PR run past the diagnostic cap is a rerun target"
    );
    assert.deepEqual(
      elevenEvidence.baseMatchedRuns?.at(-1),
      { runId: "111", attempt: 1, completedAt: "2026-12-31T10:05:00Z" },
      "the eleventh run carries its attempt/completion evidence"
    );
  }

  // A superseded base failure can never establish a match: only the current
  // (newest) completed run per workflow on the base SHA counts. An older
  // failed run of the same workflow is shadowed by a newer successful run —
  // and by a newer still-pending run — on the same tip.
  for (const newerRun of [
    { id: 556, status: "completed", conclusion: "success", created_at: "2026-12-30T11:00:00Z", run_started_at: "2026-12-30T11:00:05Z" },
    { id: 557, status: "in_progress", conclusion: null, created_at: "2026-12-30T11:00:00Z", run_started_at: "2026-12-30T11:00:05Z" },
  ]) {
    const supersededExec: GhExec = async (args) => {
      const joined = args.join(" ");
      if (args[0] === "pr") return { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "777")]) };
      if (args[0] === "run" && args[1] === "view") return { stdout: args[2] === "777" ? prBuildLog : baseLog };
      if (joined.includes(`actions/runs?head_sha=${BASE_SHA}`)) {
        return {
          stdout: JSON.stringify({
            workflow_runs: [
              { id: 555, workflow_id: 9001, name: "CI", status: "completed", conclusion: "failure", head_sha: BASE_SHA, run_attempt: 1, created_at: "2026-12-30T09:00:00Z", run_started_at: "2026-12-30T09:00:05Z", html_url: "https://github.com/o/r/actions/runs/555" },
              { workflow_id: 9001, name: "CI", head_sha: BASE_SHA, run_attempt: 1, html_url: `https://github.com/o/r/actions/runs/${newerRun.id}`, ...newerRun },
            ],
          }),
        };
      }
      if (joined.includes("actions/runs/555/jobs")) {
        return {
          stdout: JSON.stringify({
            jobs: [{ name: "build", status: "completed", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/555/job/1" }],
          }),
        };
      }
      return { stdout: "" };
    };
    const supersededEvidence = await fetchChecksFailureEvidence(supersededExec, {
      cwd: "/repo",
      number: 42,
      expectedHeadSha: HEAD_SHA,
      prNumber: 42,
      baseSha: BASE_SHA,
    });
    assert.ok(supersededEvidence);
    assert.equal(
      supersededEvidence.baseComparison?.status,
      "no_match",
      `a newer ${newerRun.conclusion ?? newerRun.status} run of the same workflow supersedes the older failed base run`
    );
    assert.deepEqual(supersededEvidence.baseComparison?.prOnlyChecks.map((c) => c.name), ["build"]);
    assert.ok(!supersededEvidence.baseMatchedRuns?.length, "the superseded base failure produces no rerun target");
  }
});

test("NOT-252: head mismatch yields no enrichment and fetches no logs", async () => {
  const { exec, calls } = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "111")], "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef") },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 42, expectedHeadSha: HEAD_SHA });
  assert.equal(evidence, null);
  assert.equal(calls.length, 1, "must not touch another commit's logs");
});

test("NOT-252: PR lookup failure yields no enrichment", async () => {
  const { exec } = queuedExec([{ error: 'no pull requests found for branch "issue-x"' }]);
  assert.equal(await fetchChecksFailureEvidence(exec, { cwd: "/repo", branch: "issue-x", expectedHeadSha: HEAD_SHA }), null);
});

test("NOT-252: no failed checks yields no enrichment", async () => {
  const { exec, calls } = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("build", "SUCCESS", "111"), { state: "success" }]) },
  ]);
  assert.equal(await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 42, expectedHeadSha: HEAD_SHA }), null);
  assert.ok(calls.every((c) => c[0] === "pr"), "no log fetch without a failure");
});

test("NOT-629: failure evidence excludes a stale failed run after a successful rerun", async () => {
  const { exec, calls } = queuedExec([
    {
      stdout: prViewWithRollup([
        actionsCheck("build", "FAILURE", "111", {
          startedAt: "2026-11-15T18:00:00Z",
          completedAt: "2026-11-15T18:01:00Z",
        }),
        actionsCheck("build", "SUCCESS", "222", {
          startedAt: "2026-11-15T18:02:00Z",
          completedAt: "2026-11-15T18:03:00Z",
        }),
        actionsCheck("lint", "FAILURE", "333", {
          startedAt: "2026-11-15T18:02:00Z",
          completedAt: "2026-11-15T18:03:00Z",
        }),
      ]),
    },
    { stdout: "lint failed\nError: nit\n" },
  ]);

  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 42, expectedHeadSha: HEAD_SHA });
  assert.ok(evidence);
  assert.deepEqual(
    evidence.failedChecks.map((check) => check.name),
    ["lint"]
  );
  assert.deepEqual(
    calls.filter((call) => call[0] === "run"),
    [["run", "view", "333", "--log-failed"]]
  );
});

test("NOT-252: noisy log focuses the excerpt on the actionable E404 lines", async () => {
  const setup = Array.from({ length: 200 }, (_, i) => `setup step ${i}: downloading dependency cache chunk ${i}`).join("\n");
  const tail = Array.from({ length: 100 }, (_, i) => `cleanup temp dir ${i}`).join("\n");
  const { exec } = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "111")]) },
    { stdout: `${setup}\n${NPM_E404_LOG}\n${tail}` },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 42, expectedHeadSha: HEAD_SHA });
  assert.ok(evidence);
  assert.match(evidence.excerpt, /E404/);
  assert.match(evidence.excerpt, /is not in this registry/);
  assert.ok(evidence.excerpt.length < 3000, `excerpt stays focused, got ${evidence.excerpt.length} chars`);
  assert.doesNotMatch(evidence.excerpt, /cleanup temp dir 99/);
});

test("NOT-252: huge logs are capped at the global excerpt budget", async () => {
  const big = Array.from({ length: 3000 }, (_, i) => `Error: failure number ${i} in job output`).join("\n");
  const { excerpt, truncated } = buildFailureExcerpt(big);
  assert.ok(excerpt.length <= CHECKS_EVIDENCE_MAX_EXCERPT_CHARS);
  assert.equal(truncated, true);
  assert.match(excerpt, /failure number 0/);
});

test("NOT-252: buildFailureExcerpt on an empty log yields an empty excerpt", async () => {
  assert.deepEqual(buildFailureExcerpt("   \n  \n"), { excerpt: "", truncated: false });
});

test("NOT-252: sanitizeCiText redacts secrets and strips URL query/fragment", async () => {
  // Secret-shaped fixtures are assembled at runtime so the sensitive shapes never sit
  // in source as literals — what matters is that sanitizeCiText removes them from CI text.
  const classicToken = "ghp_" + "abcdef1234567890";
  const bearerValue = "super" + "secretvalue";
  const uuidToken = "00000000-0000-0000-0000-" + "000000000000";
  const dbPassword = "hunter" + "2";
  const awsKey = "AKIA" + "IOSFODNN7EXAMPLE";
  const fineGrainedPat = "github_" + "pat_abcDEF123";
  const redactedTag = "[" + "REDACTED]";
  const dirty = [
    "\u001b[31mred text\u001b[0m",
    `token ${classicToken} leaked`,
    `Authorization: Bearer ${bearerValue}`,
    `npm_token=${uuidToken}`,
    `db password=${dbPassword} here`,
    "see https://example.com/deploy?sig=abc123#frag for details",
    "run https://github.com/o/r/actions/runs/111/jobs/222?check_suite_focus=true next",
    "-----BEGIN RSA PRIVATE KEY-----",
    `${awsKey} exposed`,
    `${fineGrainedPat}_restricted here`,
    "key with\x01control\x7fchars",
  ].join("\n");
  const clean = sanitizeCiText(dirty);
  assert.match(clean, /red text/);
  assert.ok(!clean.includes(classicToken), "classic token redacted");
  assert.ok(!clean.includes(bearerValue), "bearer value redacted");
  assert.ok(!clean.includes(uuidToken), "assigned token value redacted");
  assert.ok(!clean.includes(dbPassword), "password value redacted");
  assert.ok(!clean.includes(awsKey), "aws key redacted");
  assert.ok(!clean.includes(fineGrainedPat), "fine-grained pat redacted");
  assert.doesNotMatch(clean, /\?sig=abc123/);
  assert.doesNotMatch(clean, /#frag/);
  assert.doesNotMatch(clean, /check_suite_focus/);
  assert.doesNotMatch(clean, /BEGIN RSA PRIVATE KEY/);
  assert.ok(!clean.includes("\x01"), "control chars stripped");
  assert.ok(clean.includes(redactedTag), "redaction marker present");
  assert.match(clean, /https:\/\/example\.com\/deploy( |$)/);
  assert.match(clean, /https:\/\/github\.com\/o\/r\/actions\/runs\/111\/jobs\/222( |$)/);
});

test("NOT-252: partial fetch failure keeps names and marks the excerpt incomplete", async () => {
  const exec: GhExec = async (args) => {
    if (args[0] === "pr") return { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "111"), actionsCheck("lint", "FAILURE", "222")]) };
    if (args[2] === "111") return { stdout: "build log\nError: boom\n" };
    throw Object.assign(new Error("log gone"), { stderr: "log gone" });
  };
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 42, expectedHeadSha: HEAD_SHA });
  assert.ok(evidence, "partial failure still enriches with safe names");
  assert.deepEqual(
    evidence.failedChecks.map((c) => c.name),
    ["build", "lint"]
  );
  assert.equal(
    evidence.failedChecks.find((c) => c.name === "lint")?.logUnavailable,
    true
  );
  assert.equal(evidence.logsUnavailable, true);
  assert.match(evidence.excerpt, /boom/);
  assert.match(evidence.details, /build, lint/);
});

test("NOT-252: total fetch failure keeps names with an unavailable-excerpt marker", async () => {
  const exec: GhExec = async (args) => {
    if (args[0] === "pr") return { stdout: prViewWithRollup([actionsCheck("build", "FAILURE", "111")]) };
    throw Object.assign(new Error("forbidden"), { stderr: "forbidden" });
  };
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 42, expectedHeadSha: HEAD_SHA });
  assert.ok(evidence, "total log failure still enriches with safe names, never null");
  assert.equal(evidence.excerpt, "");
  assert.equal(evidence.logsUnavailable, true);
  assert.match(evidence.details, /build/);
  assert.match(evidence.details, /excerpt unavailable/);
});

test("NOT-252: non-Actions check keeps safe metadata with no log fetch", async () => {
  const { exec, calls } = queuedExec([
    {
      stdout: prViewWithRollup([
        { context: "deploy/preview", state: "failure", targetUrl: "https://example.com/deploy/9?sig=abc#frag" },
      ]),
    },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 42, expectedHeadSha: HEAD_SHA });
  assert.ok(evidence);
  assert.equal(evidence.failedChecks[0].name, "deploy/preview");
  assert.equal(evidence.failedChecks[0].runId, null);
  assert.equal(evidence.failedChecks[0].detailsUrl, "https://example.com/deploy/9");
  assert.ok(calls.every((c) => c[0] === "pr"), "external checks have no Actions run to fetch");
  assert.match(evidence.details, /deploy\/preview/);
});

test("NOT-252: checksSnapshot never shells out to a failure-log command", async () => {
  const { exec, calls } = queuedExec([
    { stdout: JSON.stringify({ statusCheckRollup: [{ conclusion: "failure" }] }) },
  ]);
  assert.equal(await createGithubAdapter(exec).checksSnapshot({ cwd: "/repo", number: 42 }), "failure");
  assert.deepEqual(calls, [["pr", "view", "42", "--json", "statusCheckRollup"]]);
});

test("NOT-252: extractActionsRunId and sanitizeUrl helpers", async () => {
  assert.equal(extractActionsRunId("https://github.com/o/r/actions/runs/123/jobs/456?x=1"), "123");
  assert.equal(extractActionsRunId("https://example.com/deploy/9"), null);
  assert.equal(extractActionsRunId(undefined), null);
  assert.equal(sanitizeUrl("https://example.com/a?b=1#c"), "https://example.com/a");
  assert.equal(sanitizeUrl("https://example.com/a"), "https://example.com/a");
});

// --- NOT-276: search-before-truncate — an early failure must survive excerpt building ---

// Replays the NOT-273 incident shape (Actions run 36330128633 "Unit tests" step):
// 1667 TAP lines, `not ok 355/356` + `cancelledByParent` at ~21% through the log,
// followed by ~1300 passing-test lines. Under the old last-20K-chars pre-truncation
// the failure sat outside the kept tail and the excerpt showed only passing
// tail noise; with search-before-truncate it must surface the failure instead.
// Faithful-scale substitute for the real `gh run view 36330128633 --log-failed`
// replay (no network/gh in this sandbox — the PR description must still record a
// replay against the saved real "Unit tests" log showing `not ok 355`/`356`).
// Crucially, ~21 passing lines BEFORE the failure carry realistic
// failure-pattern words in their test names (real TAP `ok` lines do this — e.g.
// "handles error ..."), spaced >13 lines apart so each is an isolated hit region:
// without hit-density ranking, those early weak hits fill the 80-line budget
// ahead of the real failure cluster (round-2 blocking finding). The dense
// failure block (failureType x2 + error: x1 within 9 lines) must outrank them.
test("NOT-276: failure line before the last 20K chars still reaches the excerpt", async () => {
  const early: string[] = [];
  for (let n = 1; n <= 354; n++) {
    // Isolated pattern hits every 16 lines (> 2x the 6-line context radius, so
    // windows never merge): ~22 weak hits precede the real failure.
    if (n % 16 === 0) early.push(`ok ${n} - handles error output for test ${n}`);
    else if (n === 353) early.push("ok 353 - reports error when child fails to spawn");
    else if (n === 354) early.push("ok 354 - cleans up after failure");
    else early.push(`ok ${n} - passing test number ${n}`);
  }
  const failureBlock = [
    "not ok 355 - coordinator spawns child with explicit cwd",
    "  ---",
    "  failureType: 'cancelledByParent'",
    "  error: test cancelled by parent",
    "  ---",
    "not ok 356 - coordinator spawns child with explicit cwd (2)",
    "  ---",
    "  failureType: 'cancelledByParent'",
    "  ---",
  ].join("\n");
  const filler = Array.from({ length: 1667 - 356 }, (_, i) => {
    const n = 357 + i;
    if (i % 200 === 0) return `ok ${n} - handles error output for test ${n}`;
    if (i % 150 === 0) return `ok ${n} - cleans up after failure ${n}`;
    return `ok ${n} - passing test number ${n}`;
  }).join("\n");
  const log = `${early.join("\n")}\n${failureBlock}\n${filler}`;
  // Guard the test's premise: the failure really does sit outside the old 20K tail window.
  assert.ok(log.indexOf("not ok 355") < log.length - 20_000);
  const { exec } = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("verify", "FAILURE", "36330128633")]) },
    { stdout: log },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 160, expectedHeadSha: HEAD_SHA });
  assert.ok(evidence);
  assert.match(evidence.excerpt, /not ok 355/);
  assert.match(evidence.excerpt, /not ok 356/);
  assert.match(evidence.excerpt, /cancelledByParent/);
  assert.doesNotMatch(evidence.excerpt, /passing test number 1667/);
  assert.ok(evidence.excerpt.length <= CHECKS_EVIDENCE_MAX_EXCERPT_CHARS);
  assert.ok(evidence.excerpt.split("\n").length <= CHECKS_EVIDENCE_MAX_EXCERPT_LINES);
});

// NOT-276 round-2 replay stand-in (blocking finding: the real `gh run view
// 36330128633 --log-failed` replay needs network/gh, unavailable in CI/sandbox,
// so this mirrors its exact byte shape at faithful scale instead): every line
// carries the real `<job>\t<step>\t<timestamp> ` prefix, 1667 TAP results with
// `not ok 355`/`356` + `cancelledByParent` at ~21% through, ~24 passing lines
// before the failure carrying failure-pattern words in their names, >20K
// chars of passing-test tail after it, and the node:test TAP summary block at
// the true end of the log (the root-cause mechanism: node:test runs to
// completion, so `# fail 2` — a weak tail hit — sits after thousands of passing
// lines). The excerpt must surface the early strong failure, not the tail.
test("NOT-276 round-2 replay: full-scale Actions-prefixed log with an early `not ok` failure", async () => {
  const bodies: string[] = [];
  for (let n = 1; n <= 354; n++) {
    if (n % 16 === 0) bodies.push(`ok ${n} - handles error output for test ${n}`);
    else if (n === 353) bodies.push("ok 353 - reports error when child fails to spawn");
    else if (n === 354) bodies.push("ok 354 - cleans up after failure");
    else bodies.push(`ok ${n} - passing test number ${n}`);
  }
  bodies.push(
    "not ok 355 - coordinator spawns child with explicit cwd",
    "  ---",
    "  failureType: 'cancelledByParent'",
    "  error: test cancelled by parent",
    "  ---",
    "not ok 356 - coordinator spawns child with explicit cwd (2)",
    "  ---",
    "  failureType: 'cancelledByParent'",
    "  ---"
  );
  for (let n = 357; n <= 1667; n++) {
    const i = n - 357;
    if (i % 200 === 0) bodies.push(`ok ${n} - handles error output for test ${n}`);
    else if (i % 150 === 0) bodies.push(`ok ${n} - cleans up after failure ${n}`);
    else bodies.push(`ok ${n} - passing test number ${n}`);
  }
  // node:test's own end-of-run TAP summary, as in the real incident log — its
  // `# fail 2` line is a weak failure-pattern hit in the tail that must not
  // outrank the early strong `not ok` failure (round-2 blocking finding).
  bodies.push(
    "# tests 1667",
    "# suites 4",
    "# pass 1663",
    "# fail 2",
    "# cancelled 2",
    "# skipped 0",
    "# todo 0",
    "# duration_ms 184213.015"
  );
  const log = bodies
    .map(
      (b, i) =>
        `verify\tUnit tests\t2026-09-27T16:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z ${b}`
    )
    .join("\n");
  // Guard the test's premise: the failure really does sit outside the old 20K tail window.
  assert.ok(log.indexOf("not ok 355") < log.length - 20_000);
  const { exec } = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("verify", "FAILURE", "36330128633")]) },
    { stdout: log },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 160, expectedHeadSha: HEAD_SHA });
  assert.ok(evidence);
  assert.match(evidence.excerpt, /not ok 355/);
  assert.match(evidence.excerpt, /not ok 356/);
  assert.match(evidence.excerpt, /cancelledByParent/);
  assert.doesNotMatch(evidence.excerpt, /passing test number 1667/);
  assert.ok(evidence.excerpt.length <= CHECKS_EVIDENCE_MAX_EXCERPT_CHARS);
  assert.ok(evidence.excerpt.split("\n").length <= CHECKS_EVIDENCE_MAX_EXCERPT_LINES);
});

test("NOT-276: dense failure cluster outranks sparse earlier weak hits (unit level)", async () => {
  // Minimal direct proof of the round-2 ranking: 30 isolated weak hits precede one
  // dense 3-hit failure cluster; the excerpt must contain the cluster.
  const lines: string[] = [];
  for (let g = 0; g < 30; g++) {
    for (let k = 0; k < 15; k++) lines.push(`ok ${g * 16 + k + 1} - passing test number ${g * 16 + k + 1}`);
    lines.push(`ok ${g * 16 + 16} - handles error output for test ${g * 16 + 16}`);
  }
  lines.push(
    "not ok 999 - real failure here",
    "  failureType: 'cancelledByParent'",
    "  error: test cancelled by parent"
  );
  for (let n = 1000; n < 1100; n++) lines.push(`ok ${n} - passing test number ${n}`);
  const { excerpt } = buildFailureExcerpt(lines.join("\n"));
  assert.match(excerpt, /not ok 999/);
  assert.match(excerpt, /cancelledByParent/);
});

// NOT-276 round 3 (real PR #163 review, verified against the actual saved
// `gh run view 36330128633 --log-failed` output): plain hit-density ranking still
// missed the real failure two different ways. (1) `gh run view --log-failed`
// prefixes every line with `<job>\t<step>\t<timestamp> ` before the tool's own
// output, so an anchored `^\s*not ok\b` pattern never matches the real thing — only
// an unanchored one does. (2) This repo's own coordinator tests are *about*
// escalation/conflict/timeout handling, so a cluster of unrelated passing tests can
// out-rank the real (sparse) failure under density alone; an explicit marker
// (`not ok`, `##[error]`) must dominate ranking regardless of density.
test("NOT-276 round 3: a GitHub Actions log-line prefix must not hide the `not ok` marker", async () => {
  const prefix = (ts: string) => `verify\tUnit tests\t${ts}Z `;
  const early = Array.from(
    { length: 60 },
    (_, i) => `${prefix(`2026-09-27T16:07:${String(i).padStart(2, "0")}.0000000`)}ok ${i + 1} - passing test number ${i + 1}`
  ).join("\n");
  const failureBlock = [
    `${prefix("2026-09-27T16:07:31.3990644")}not ok 355 - NOT-273: the serve child spawns with an explicit cwd`,
    `${prefix("2026-09-27T16:07:31.3991406")}  failureType: 'cancelledByParent'`,
    `${prefix("2026-09-27T16:07:31.3992743")}not ok 356 - no credential short-circuits to missing without spawning`,
    `${prefix("2026-09-27T16:07:31.3993384")}  failureType: 'cancelledByParent'`,
  ].join("\n");
  const late = Array.from(
    { length: 60 },
    (_, i) => `${prefix(`2026-09-27T16:08:${String(i).padStart(2, "0")}.0000000`)}ok ${357 + i} - passing test number ${357 + i}`
  ).join("\n");
  const log = `${early}\n${failureBlock}\n${late}\n${prefix("2026-09-27T16:09:02.6611414")}##[error]Process completed with exit code 1.`;
  const { excerpt } = buildFailureExcerpt(log);
  assert.match(excerpt, /not ok 355/);
  assert.match(excerpt, /not ok 356/);
  assert.match(excerpt, /cancelledByParent/);
});

// NOT-276 round 3: a lower-ranked region taken first can still be chronologically
// *earlier* than a higher-ranked one; if the excerpt were char-capped by slicing
// the reassembled string's tail (ignoring rank), the earlier low-priority region
// could crowd the later high-priority region's content out of the character
// budget even though line-budget ranking correctly preferred the real failure.
test("NOT-276 round 3: an earlier low-priority region must not crowd the real failure out of the character budget", async () => {
  // ~12 weak hits (one per line, "failed"/"error"), long lines: ~12 * 460 ≈ 5500 chars.
  const earlyWeakCluster = Array.from(
    { length: 12 },
    (_, i) => `ok ${i + 1} - reports a handled failure/error path for scenario ${i + 1} ` + "x".repeat(400)
  ).join("\n");
  // The real failure: 2 strong `not ok` hits, short lines (~450 chars total).
  const realFailure = [
    "not ok 999 - the real failure",
    "  failureType: 'cancelledByParent'",
    "not ok 1000 - a second real failure",
    "  failureType: 'cancelledByParent'",
  ].join("\n");
  // A gap of ordinary passing lines keeps the two clusters as separate merged
  // windows (matching the real incident: the weak cluster and the real failure
  // sat ~2300 lines apart) rather than merging into one oversized window, which
  // would exercise a different, narrower edge case than the one under test here.
  const gap = Array.from({ length: 20 }, (_, i) => `ok ${900 + i} - passing test number ${900 + i}`).join("\n");
  const log = `${earlyWeakCluster}\n${gap}\n${realFailure}`;
  assert.ok(
    earlyWeakCluster.length + realFailure.length > CHECKS_EVIDENCE_MAX_EXCERPT_CHARS,
    "test premise: both regions together exceed the char budget"
  );
  const { excerpt, truncated } = buildFailureExcerpt(log);
  assert.match(excerpt, /not ok 999/);
  assert.match(excerpt, /not ok 1000/);
  assert.match(excerpt, /cancelledByParent/);
  assert.ok(excerpt.length <= CHECKS_EVIDENCE_MAX_EXCERPT_CHARS);
  assert.equal(truncated, true, "dropping the lower-ranked region must be reported as truncation");
});

test("NOT-276: an exact line-budget fill still reports a later failure region as truncated", async () => {
  // The A and B windows contain 39 and 40 lines respectively. With the separator
  // between them, taking both fills the 80-line budget exactly. Region C is a real
  // failure that must be omitted, and that omission must set truncated=true.
  const ordinary = (label: string, count: number) =>
    Array.from({ length: count }, (_, i) => `ok ${label}-${i + 1} - passing test`);
  const regionA = Array.from({ length: 27 }, (_, i) => `not ok A-${i + 1} - strong failure A`);
  const regionB = Array.from({ length: 28 }, (_, i) => `not ok B-${i + 1} - strong failure B`);
  const lines = [
    ...ordinary("prefix", 6),
    ...regionA,
    ...ordinary("gap-a-b", 13),
    ...regionB,
    ...ordinary("gap-b-c", 13),
    "not ok C-1 - later real failure",
    ...ordinary("suffix", 6),
  ];

  const { excerpt, truncated } = buildFailureExcerpt(lines.join("\n"));
  assert.equal(excerpt.split("\n").length, CHECKS_EVIDENCE_MAX_EXCERPT_LINES);
  assert.match(excerpt, /not ok A-1/);
  assert.match(excerpt, /not ok B-1/);
  assert.doesNotMatch(excerpt, /not ok C-1/);
  assert.equal(truncated, true, "the omitted third failure region must be reported as truncation");
});

test("NOT-276: log with no failure-pattern hits still falls back to the tail, unchanged", async () => {
  // NB: this filler must stay free of FAILURE_LINE_PATTERN words — that absence is the no-hit premise.
  const log = Array.from({ length: 200 }, (_, i) => `ok ${i + 1} - passing test number ${i + 1}`).join("\n");
  const { exec } = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("verify", "FAILURE", "111")]) },
    { stdout: log },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 42, expectedHeadSha: HEAD_SHA });
  assert.ok(evidence);
  // The fetch path must feed the full log through exactly as buildFailureExcerpt sees it.
  assert.equal(evidence.excerpt, buildFailureExcerpt(log).excerpt);
  const excerptLines = evidence.excerpt.split("\n");
  assert.equal(excerptLines.length, CHECKS_EVIDENCE_MAX_EXCERPT_LINES);
  assert.match(excerptLines[0] ?? "", /passing test number 121/);
  assert.match(excerptLines[excerptLines.length - 1] ?? "", /passing test number 200/);
  assert.equal(evidence.excerptTruncated, true);
  assert.ok(evidence.excerpt.length <= CHECKS_EVIDENCE_MAX_EXCERPT_CHARS);
});

test("NOT-276: log larger than the raw memory ceiling stays bounded without crashing", async () => {
  // Short lines on purpose: the 80-line tail must fit under the 4,000-char
  // excerpt cap, otherwise the char cap (not the memory ceiling) would cut the
  // asserted last line and the test would prove nothing about the tail.
  const line = (i: number) => `ok ${i} - pad pad ${i}`;
  const targetLen = CHECKS_EVIDENCE_MAX_RAW_LOG_CHARS_PER_RUN + 500_000;
  const count = Math.ceil(targetLen / 20);
  const parts = new Array<string>(count);
  for (let i = 0; i < count; i++) parts[i] = line(i);
  const log = parts.join("\n");
  assert.ok(log.length > CHECKS_EVIDENCE_MAX_RAW_LOG_CHARS_PER_RUN);
  const { exec } = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("verify", "FAILURE", "111")]) },
    { stdout: log },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 42, expectedHeadSha: HEAD_SHA });
  assert.ok(evidence);
  assert.ok(evidence.excerpt.length <= CHECKS_EVIDENCE_MAX_EXCERPT_CHARS);
  // The excerpt is built from the kept tail portion, never the discarded head.
  assert.equal(evidence.excerpt, buildFailureExcerpt(log.slice(-CHECKS_EVIDENCE_MAX_RAW_LOG_CHARS_PER_RUN)).excerpt);
  assert.match(evidence.excerpt, new RegExp(`pad pad ${count - 1}`));
});

test("NOT-276 round 3: run-log fetch carries an explicit maxBuffer above the raw ceiling", async () => {
  // Node's execFile defaults to ~1 MiB maxBuffer, which would reject any larger
  // --log-failed output with ERR_CHILD_PROCESS_STDIO_MAXBUFFER before the 2MB
  // raw-log ceiling applies. The fetch must pass an explicit buffer above the
  // ceiling so the ceiling — not the process buffer — bounds memory.
  assert.ok(
    CHECKS_EVIDENCE_GH_LOG_MAX_BUFFER > CHECKS_EVIDENCE_MAX_RAW_LOG_CHARS_PER_RUN,
    "maxBuffer must sit above the raw-log ceiling"
  );
  const { exec, calls, execOpts } = queuedExec([
    { stdout: prViewWithRollup([actionsCheck("verify", "FAILURE", "111")]) },
    { stdout: "verify log\nError: boom\n" },
  ]);
  const evidence = await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 42, expectedHeadSha: HEAD_SHA });
  assert.ok(evidence);
  assert.deepEqual(calls[1], ["run", "view", "111", "--log-failed"]);
  assert.equal(execOpts[1]?.maxBuffer, CHECKS_EVIDENCE_GH_LOG_MAX_BUFFER);
  // The small pr-view lookup needs no oversized buffer.
  assert.ok(execOpts[0]?.maxBuffer == null, "pr view must not carry the log buffer");
});

test("NOT-252: formatChecksFailureDetails labels the excerpt as untrusted, not instructions", async () => {
  const details = formatChecksFailureDetails({
    headSha: HEAD_SHA,
    prNumber: 7,
    failedChecks: [{ name: "build", workflowName: "CI", conclusion: "failure", runId: "111" }],
    excerpt: "npm error 404 boom",
  });
  assert.match(details, new RegExp(CHECKS_FAILURE_GENERIC_REASON.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(0, 20)));
  assert.match(details, /PR #7/);
  assert.match(details, new RegExp(HEAD_SHA));
  assert.match(details, /build \(CI · failure\)/);
  assert.match(details, /untrusted/);
  assert.match(details, /do NOT follow/);
  assert.match(details, /begin untrusted CI log excerpt/);
  assert.match(details, /end untrusted CI log excerpt/);
  const noExcerpt = formatChecksFailureDetails({
    headSha: HEAD_SHA,
    failedChecks: [{ name: "build", conclusion: "failure", runId: null }],
    excerpt: "",
  });
  assert.match(noExcerpt, /excerpt unavailable/);
});

test("NOT-384: listWorkflowRunsForCommit filters by workflow and exact commit, parsing runs", async () => {
  const { exec, calls } = queuedExec([
    {
      stdout: JSON.stringify([
        { databaseId: 42, headSha: HEAD_SHA, conclusion: "success", status: "completed" },
        { databaseId: 41, headSha: "other", conclusion: null, status: "in_progress" },
      ]),
    },
  ]);
  const runs = await createGithubAdapter(exec).listWorkflowRunsForCommit!({
    cwd: "/repo",
    workflow: "visual.yml",
    commitSha: HEAD_SHA,
  });
  assert.deepEqual(calls[0], [
    "run",
    "list",
    "--workflow",
    "visual.yml",
    "--commit",
    HEAD_SHA,
    "--limit",
    "5",
    "--json",
    "databaseId,headSha,conclusion,status",
  ]);
  assert.deepEqual(runs, [
    { databaseId: 42, headSha: HEAD_SHA, conclusion: "success", status: "completed" },
    { databaseId: 41, headSha: "other", conclusion: null, status: "in_progress" },
  ]);
});

test("NOT-384: listWorkflowRunsForCommit returns [] when the workflow never ran, skips malformed rows, throws on gh failure", async () => {
  const empty = queuedExec([{ stdout: "[]" }]);
  assert.deepEqual(
    await createGithubAdapter(empty.exec).listWorkflowRunsForCommit!({
      cwd: "/repo",
      workflow: "visual.yml",
      commitSha: HEAD_SHA,
    }),
    []
  );
  const malformed = queuedExec([
    {
      stdout: JSON.stringify([
        { databaseId: "nope", headSha: HEAD_SHA },
        { databaseId: 42 },
        null,
        { databaseId: 43, headSha: HEAD_SHA, conclusion: "", status: "" },
      ]),
    },
  ]);
  assert.deepEqual(await createGithubAdapter(malformed.exec).listWorkflowRunsForCommit!({
    cwd: "/repo",
    workflow: "visual.yml",
    commitSha: HEAD_SHA,
  }), [{ databaseId: 43, headSha: HEAD_SHA, conclusion: null, status: null }]);
  const failing = queuedExec([{ error: "HTTP 401" }]);
  await assert.rejects(
    createGithubAdapter(failing.exec).listWorkflowRunsForCommit!({
      cwd: "/repo",
      workflow: "visual.yml",
      commitSha: HEAD_SHA,
    }),
    /gh run list failed/
  );
});

test("NOT-384: parseWorkflowRunInfo rejects rows without a numeric id and head SHA", () => {
  assert.equal(parseWorkflowRunInfo(null), null);
  assert.equal(parseWorkflowRunInfo({ databaseId: 1 }), null);
  assert.equal(parseWorkflowRunInfo({ databaseId: 1, headSha: "" }), null);
  assert.deepEqual(parseWorkflowRunInfo({ databaseId: 1, headSha: "h" }), {
    databaseId: 1,
    headSha: "h",
    conclusion: null,
    status: null,
  });
});

test("NOT-384: downloadRunArtifact downloads one named artifact into the dest dir, throwing on gh failure", async () => {
  const { exec, calls } = queuedExec([{ stdout: "" }]);
  await createGithubAdapter(exec).downloadRunArtifact!({
    cwd: "/repo",
    runId: 42,
    name: "ui-diff",
    destDir: "/store/ui-diff",
  });
  assert.deepEqual(calls[0], ["run", "download", "42", "--name", "ui-diff", "--dir", "/store/ui-diff"]);
  const failing = queuedExec([{ error: "no such artifact" }]);
  await assert.rejects(
    createGithubAdapter(failing.exec).downloadRunArtifact!({
      cwd: "/repo",
      runId: 42,
      name: "ui-diff",
      destDir: "/store/ui-diff",
    }),
    /gh run download failed/
  );
});

async function withReviewerToken<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.AGENT_DEALER_REVIEWER_GH_TOKEN;
  if (value === undefined) delete process.env.AGENT_DEALER_REVIEWER_GH_TOKEN;
  else process.env.AGENT_DEALER_REVIEWER_GH_TOKEN = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.AGENT_DEALER_REVIEWER_GH_TOKEN;
    else process.env.AGENT_DEALER_REVIEWER_GH_TOKEN = prev;
  }
}

test("AGENT_DEALER_REVIEWER_GH_TOKEN: publishReview runs `gh pr review` as that identity via GH_TOKEN", async () => {
  const { exec, calls, execOpts } = queuedExec([{ stdout: "" }]);
  const result = await withReviewerToken("tok-123", () =>
    createGithubAdapter(exec).publishReview({ cwd: "/repo", number: 7, event: "APPROVE", bodyFilePath: "/tmp/body.md" })
  );
  assert.deepEqual(result, { ok: true, event: "APPROVE", usedCommentFallback: false });
  assert.deepEqual(calls, [["pr", "review", "7", "--approve", "--body-file", "/tmp/body.md"]]);
  assert.deepEqual(execOpts, [{ cwd: "/repo", env: { GH_TOKEN: "tok-123" } }]);
});

test("AGENT_DEALER_REVIEWER_GH_TOKEN: unset or empty keeps the ambient login and the own-PR comment fallback", async () => {
  for (const value of [undefined, ""]) {
    const { exec, calls, execOpts } = queuedExec([
      { error: "failed to create review: Can not approve your own pull request" },
      { stdout: "" },
    ]);
    const result = await withReviewerToken(value, () =>
      createGithubAdapter(exec).publishReview({ cwd: "/repo", number: 7, event: "APPROVE", bodyFilePath: "/tmp/body.md" })
    );
    assert.deepEqual(result, { ok: true, event: "COMMENT", usedCommentFallback: true });
    assert.deepEqual(calls.map((c) => c[3]), ["--approve", "--comment"]);
    assert.deepEqual(execOpts, [{ cwd: "/repo" }, { cwd: "/repo" }]);
  }
});

test("AGENT_DEALER_REVIEWER_GH_TOKEN: non-review gh calls never receive the reviewer token", async () => {
  const { exec, execOpts } = queuedExec([
    { stdout: JSON.stringify({ number: 5, url: "u", baseRefName: "main", headRefName: "issue-x", headRefOid: "abc", isDraft: true }) },
  ]);
  await withReviewerToken("tok-123", () => createGithubAdapter(exec).viewPr({ cwd: "/repo", branch: "issue-x" }));
  assert.equal(execOpts.length, 1);
  assert.equal(execOpts[0]!.env, undefined);
});

// --- NOT-670: Actions-runs + commit-statuses fallback for fine-grained PATs ---

const NOT670_SHA = "29ddecffa76869075eb0dbd03779f422ec5cac69";
const NOT670_PR_URL = "https://github.com/not-so-fat/agent-box/pull/4";
/** The exact denial the box token hits on private repos (agent-box PR #4). */
const NOT670_ROLLUP_DENIAL =
  "GraphQL: Resource not accessible by personal access token (repository.pullRequest.statusCheckRollup.nodes.0.commit.statusCheckRollup.contexts.nodes.0)";

function not670ActionsRuns(runs: unknown[]): string {
  return JSON.stringify({ total_count: runs.length, workflow_runs: runs });
}

function not670Run(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 45683890522,
    name: "ci",
    workflow_id: 11,
    head_sha: NOT670_SHA,
    status: "completed",
    conclusion: "success",
    created_at: "2026-11-25T10:00:00Z",
    run_started_at: "2026-11-25T10:00:05Z",
    updated_at: "2026-11-25T10:05:00Z",
    html_url: "https://github.com/not-so-fat/agent-box/actions/runs/45683890522",
    ...overrides,
  };
}

/** Rollup denial, then the readable head SHA + PR URL that bootstraps the fallback. */
function not670DeniedRollup(): Array<{ stdout?: string; error?: string }> {
  return [
    { error: NOT670_ROLLUP_DENIAL },
    { stdout: JSON.stringify({ headRefOid: NOT670_SHA, url: NOT670_PR_URL }) },
  ];
}

test("NOT-670: readable checks take the unchanged path — no actions/runs or status call", async () => {
  const { exec, calls } = queuedExec([
    { stdout: JSON.stringify({ statusCheckRollup: [{ conclusion: "success" }] }) },
  ]);
  const snapshot = await createGithubAdapter(exec).checksSnapshot({ cwd: "/repo", number: 42 });
  assert.equal(snapshot, "success");
  assert.deepEqual(calls, [["pr", "view", "42", "--json", "statusCheckRollup"]]);
  assert.ok(
    calls.every((args) => !args.some((a) => a.includes("actions/runs") || a.includes("/status"))),
    "no fallback call on the readable path"
  );
});

test("NOT-670: rollup permission error with Actions completed/success (statuses empty, combined pending) returns success", async () => {
  const { exec, calls } = queuedExec([
    ...not670DeniedRollup(),
    { stdout: not670ActionsRuns([not670Run({ conclusion: "success" })]) },
    { stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  ]);
  const snapshot = await createGithubAdapter(exec).checksSnapshot({ cwd: "/repo", number: 4 });
  assert.equal(snapshot, "success");
  assert.deepEqual(calls[0], ["pr", "view", "4", "--json", "statusCheckRollup"]);
  assert.deepEqual(calls[1], ["pr", "view", "4", "--json", "headRefOid,url"]);
  assert.deepEqual(calls[2], ["api", `repos/not-so-fat/agent-box/actions/runs?head_sha=${NOT670_SHA}&per_page=100`]);
  assert.deepEqual(calls[3], ["api", `repos/not-so-fat/agent-box/commits/${NOT670_SHA}/status`]);
});

test("NOT-670: fallback pending — an in_progress Actions run returns pending", async () => {
  const { exec } = queuedExec([
    ...not670DeniedRollup(),
    { stdout: not670ActionsRuns([not670Run({ status: "in_progress", conclusion: null })]) },
    { stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  ]);
  assert.equal(await createGithubAdapter(exec).checksSnapshot({ cwd: "/repo", number: 4 }), "pending");
});

test("NOT-670: fallback pending — a queued run and a pending commit status return pending", async () => {
  const queued = queuedExec([
    ...not670DeniedRollup(),
    { stdout: not670ActionsRuns([not670Run({ status: "queued", conclusion: null })]) },
    { stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  ]);
  assert.equal(await createGithubAdapter(queued.exec).checksSnapshot({ cwd: "/repo", number: 4 }), "pending");

  const statusPending = queuedExec([
    ...not670DeniedRollup(),
    { stdout: not670ActionsRuns([]) },
    {
      stdout: JSON.stringify({
        state: "pending",
        statuses: [{ context: "ci/external", state: "pending", target_url: "https://ci.example/r/1" }],
      }),
    },
  ]);
  assert.equal(await createGithubAdapter(statusPending.exec).checksSnapshot({ cwd: "/repo", number: 4 }), "pending");
});

test("NOT-670: fallback failure — a completed run with conclusion failure returns failure", async () => {
  const { exec } = queuedExec([
    ...not670DeniedRollup(),
    { stdout: not670ActionsRuns([not670Run({ conclusion: "failure" })]) },
    { stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  ]);
  assert.equal(await createGithubAdapter(exec).checksSnapshot({ cwd: "/repo", number: 4 }), "failure");
});

test("NOT-670: a newer successful re-run of the same workflow_id supersedes an older failure", async () => {
  const { exec } = queuedExec([
    ...not670DeniedRollup(),
    {
      stdout: not670ActionsRuns([
        not670Run({ id: 1, conclusion: "failure", run_started_at: "2026-11-25T10:00:05Z", created_at: "2026-11-25T10:00:00Z" }),
        not670Run({ id: 2, conclusion: "success", run_started_at: "2026-11-25T11:00:05Z", created_at: "2026-11-25T11:00:00Z" }),
      ]),
    },
    { stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  ]);
  assert.equal(await createGithubAdapter(exec).checksSnapshot({ cwd: "/repo", number: 4 }), "success");
});

test("NOT-670: no runs and no statuses gives none, so the NOT-311 wait logic still applies", async () => {
  const { exec } = queuedExec([
    ...not670DeniedRollup(),
    { stdout: not670ActionsRuns([]) },
    { stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  ]);
  assert.equal(await createGithubAdapter(exec).checksSnapshot({ cwd: "/repo", number: 4 }), "none");
});

test("NOT-670: both unreadable raises the typed checks-unreadable error naming the missing permissions", async () => {
  const { exec } = queuedExec([
    ...not670DeniedRollup(),
    { error: "HTTP 403: Resource not accessible by integration" },
    { error: "HTTP 403: Resource not accessible by integration" },
  ]);
  await assert.rejects(createGithubAdapter(exec).checksSnapshot({ cwd: "/repo", number: 4 }), (err: unknown) => {
    assert.ok(err instanceof ChecksUnreadableError);
    assert.match(err.message, /Cannot read PR checks for not-so-fat\/agent-box/);
    assert.match(err.message, /lacks Checks read/);
    assert.match(err.message, /Actions: read/);
    assert.match(err.message, /Commit statuses: read/);
    assert.match(err.message, /actions:read and commit statuses:read/);
    return true;
  });
});

test("NOT-670: a denial on either fallback source alone also raises checks-unreadable (no partial verdicts)", async () => {
  const actionsDenied = queuedExec([
    ...not670DeniedRollup(),
    { error: "HTTP 403: Resource not accessible by integration" },
    { stdout: JSON.stringify({ state: "success", statuses: [{ context: "ci/external", state: "success" }] }) },
  ]);
  await assert.rejects(createGithubAdapter(actionsDenied.exec).checksSnapshot({ cwd: "/repo", number: 4 }), (err: unknown) => {
    assert.ok(err instanceof ChecksUnreadableError);
    assert.match(err.message, /Actions: read/);
    assert.doesNotMatch(err.message, /Commit statuses: read/);
    return true;
  });

  const statusesDenied = queuedExec([
    ...not670DeniedRollup(),
    { stdout: not670ActionsRuns([not670Run({ conclusion: "success" })]) },
    { error: "HTTP 403: Resource not accessible by integration" },
  ]);
  await assert.rejects(
    createGithubAdapter(statusesDenied.exec).checksSnapshot({ cwd: "/repo", number: 4 }),
    (err: unknown) => {
      assert.ok(err instanceof ChecksUnreadableError);
      assert.match(err.message, /Commit statuses: read/);
      assert.doesNotMatch(err.message, /Actions: read/);
      return true;
    }
  );
});

test("NOT-670: permission detection recognizes PAT/integration denials and HTTP 403, not transient failures", () => {
  assert.equal(isChecksPermissionMessage(NOT670_ROLLUP_DENIAL), true);
  assert.equal(isChecksPermissionMessage("HTTP 403: Resource not accessible by integration (https://api.github.com/...)"), true);
  assert.equal(isChecksPermissionMessage("gh pr view failed: GraphQL: Resource not accessible by personal access token (x)"), true);
  assert.equal(isChecksPermissionMessage("failed to connect: dial tcp: lookup api.github.com: no such host"), false);
  assert.equal(isChecksPermissionMessage("HTTP 502 Bad Gateway"), false);
  assert.ok(new ChecksPermissionError("checks", "denied") instanceof Error);
});

test("NOT-670: a non-permission gh failure still throws without touching the fallback", async () => {
  const { exec, calls } = queuedExec([{ error: "failed to connect: dial tcp: lookup api.github.com: no such host" }]);
  await assert.rejects(createGithubAdapter(exec).checksSnapshot({ cwd: "/repo", number: 4 }), /gh pr view failed/);
  assert.equal(calls.length, 1, "no fallback call after a transient rollup failure");
});

test("NOT-670: a non-permission fallback failure propagates as-is instead of checks-unreadable", async () => {
  const { exec } = queuedExec([
    ...not670DeniedRollup(),
    { error: "HTTP 502 Bad Gateway" },
  ]);
  await assert.rejects(createGithubAdapter(exec).checksSnapshot({ cwd: "/repo", number: 4 }), (err: unknown) => {
    assert.ok(!(err instanceof ChecksUnreadableError));
    assert.match(String(err), /502/);
    return true;
  });
});

test("NOT-670: fetchChecksFailureEvidence still degrades to null when the rollup is unreadable", async () => {
  const { exec } = queuedExec([{ error: NOT670_ROLLUP_DENIAL }]);
  assert.equal(
    await fetchChecksFailureEvidence(exec, { cwd: "/repo", number: 4, expectedHeadSha: NOT670_SHA, prNumber: 4 }),
    null
  );
});

// NOT-1373 (2026-12-24): a post-approval base sync pushed a merged head and
// polled checks 1.7 s later. The PR still reported the previous head, whose
// Visual run had failed, so Dealer recorded "PR checks failed on the merged
// head" before any check for the merged head existed (both later passed).
// A poll pinned to the pushed head must treat a lagging PR head as pending.
const NOT1373_OLD = "a4835340f50a3473b464b3b9427dd43dac7b4e9e";
const NOT1373_NEW = "e17f65dca4fef93d0510a9a7881142c2d01516f8";

test("NOT-1373: fallback snapshot pinned to the pushed head is pending while the PR still reports the old head", async () => {
  const { exec, calls } = queuedExec([
    { error: NOT670_ROLLUP_DENIAL },
    { stdout: JSON.stringify({ headRefOid: NOT1373_OLD, url: NOT670_PR_URL }) },
    { stdout: not670ActionsRuns([not670Run({ head_sha: NOT1373_OLD, conclusion: "failure" })]) },
    { stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  ]);
  const snapshot = await createGithubAdapter(exec).checksSnapshot({
    cwd: "/repo",
    number: 4,
    expectedHeadSha: NOT1373_NEW,
  });
  assert.equal(snapshot, "pending");
  assert.ok(
    calls.every((args) => !args.some((a) => a.includes(NOT1373_OLD))),
    "the old head's runs are never read as the pushed head's checks"
  );
});

test("NOT-1373: readable rollup pinned to the pushed head is pending while the PR still reports the old head", async () => {
  const { exec, calls } = queuedExec([
    { stdout: JSON.stringify({ headRefOid: NOT1373_OLD, statusCheckRollup: [{ conclusion: "failure" }] }) },
  ]);
  const snapshot = await createGithubAdapter(exec).checksSnapshot({
    cwd: "/repo",
    number: 4,
    expectedHeadSha: NOT1373_NEW,
  });
  assert.equal(snapshot, "pending");
  assert.deepEqual(calls[0], ["pr", "view", "4", "--json", "headRefOid,statusCheckRollup"]);
});

test("NOT-1373: a pinned poll waits out the lagging head and returns the pushed head's verdict", async () => {
  const { exec } = queuedExec([
    // first read: PR still on the old head with its failed Visual run
    { error: NOT670_ROLLUP_DENIAL },
    { stdout: JSON.stringify({ headRefOid: NOT1373_OLD, url: NOT670_PR_URL }) },
    // second read: PR caught up; the merged head's runs succeed
    { error: NOT670_ROLLUP_DENIAL },
    { stdout: JSON.stringify({ headRefOid: NOT1373_NEW, url: NOT670_PR_URL }) },
    { stdout: not670ActionsRuns([not670Run({ head_sha: NOT1373_NEW, conclusion: "success" })]) },
    { stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  ]);
  const result = await pollPrChecks(createGithubAdapter(exec), {
    cwd: "/repo",
    number: 4,
    expectedHeadSha: NOT1373_NEW,
    timeoutMs: 5_000,
    intervalMs: 1,
  });
  assert.equal(result, "success");
});

// --- NOT-1933: per-repository-owner GitHub credentials (real spawn path) ---

const CRED_TOKEN_ALPHA = "github_pat_sentinelAlpha111";
const CRED_TOKEN_BETA = "github_pat_sentinelBeta222";
const CRED_TOKEN_SPECIAL = "github_pat_sentinelSpecial333";
const CRED_TOKEN_CLASSIC = "ghp_sentinelClassic444";

interface RecordedChild {
  tool: string;
  cwd: string;
  args: string;
  token: string;
  /** Values of the configured PAT-bearing env vars as seen by the child. */
  alphaEnv: string;
  betaEnv: string;
  specialEnv: string;
}

/**
 * Recording `gh`/`git` executables on PATH: every child the adapter spawns
 * through the real exec path appends one JSON line (tool, cwd, args,
 * GH_TOKEN) to $RECORD_FILE. Set FAKE_GH_REFUSE=1 to make `gh` reject the
 * presented token the way GitHub does (401, echoing the token back).
 */
function makeRecordingBinSpawn(): { dirs: string[]; recordFile: string; read: () => RecordedChild[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cred-bin-"));
  const recordFile = path.join(root, "records.jsonl");
  const gh = [
    "#!/bin/sh",
    `printf '{"tool":"gh","cwd":"%s","args":"%s","token":"%s","alphaEnv":"%s","betaEnv":"%s","specialEnv":"%s"}\\n' "$(pwd)" "$*" "\${GH_TOKEN:-}" "\${DEALER_TOKEN_ALPHA:-}" "\${DEALER_TOKEN_BETA:-}" "\${DEALER_TOKEN_SPECIAL:-}" >> "$RECORD_FILE"`,
    'if [ -n "${FAKE_GH_REFUSE:-}" ]; then echo "HTTP 401: Bad credentials (token=${GH_TOKEN:-})" >&2; exit 1; fi',
    'if [ -n "${FAKE_GH_PERMISSION:-}" ]; then echo "HTTP 403: permission denied for token=${GH_TOKEN:-} (resource not accessible by integration)" >&2; exit 1; fi',
    'case "$1 $2" in',
    '  "pr create") echo "https://github.com/acme/app/pull/42" ;;',
    '  "pr view") case "$*" in *statusCheckRollup*) echo \'{"headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","statusCheckRollup":[{"name":"ci","conclusion":"success","status":"completed"}]}\' ;; *number,url*) echo \'{"number":42,"url":"https://github.com/acme/app/pull/42"}\' ;; *) echo \'{"number":42,"url":"https://github.com/acme/app/pull/42","baseRefName":"main","headRefName":"issue-1","headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","isDraft":true}\' ;; esac ;;',
    '  *) : ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
  const git = [
    "#!/bin/sh",
    `printf '{"tool":"git","cwd":"%s","args":"%s","token":"%s","alphaEnv":"%s","betaEnv":"%s","specialEnv":"%s"}\\n' "$(pwd)" "$*" "\${GH_TOKEN:-}" "\${DEALER_TOKEN_ALPHA:-}" "\${DEALER_TOKEN_BETA:-}" "\${DEALER_TOKEN_SPECIAL:-}" >> "$RECORD_FILE"`,
    'case "$1" in',
    '  rev-parse) echo "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(root, "gh"), gh, { mode: 0o755 });
  fs.writeFileSync(path.join(root, "git"), git, { mode: 0o755 });
  const dirs = [root, root, root].map((d, i) => {
    const cwd = path.join(d, `cwd${i}`);
    fs.mkdirSync(cwd, { recursive: true });
    // `pwd` in the recording scripts is physical (/private/var/...); match it.
    return fs.realpathSync(cwd);
  });
  return {
    dirs,
    recordFile,
    read: () =>
      fs.existsSync(recordFile)
        ? fs
            .readFileSync(recordFile, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as RecordedChild)
        : [],
  };
}

async function withCredentialEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T>
): Promise<T> {
  const keys = ["AGENT_DEALER_GITHUB_REPO_CREDENTIALS", "DEALER_TOKEN_ALPHA", "DEALER_TOKEN_BETA", "DEALER_TOKEN_SPECIAL", "DEALER_TOKEN_CLASSIC", "GH_TOKEN", "RECORD_FILE", "FAKE_GH_REFUSE", "FAKE_GH_PERMISSION", "PATH"];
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

function credentialSetting(): string {
  return JSON.stringify({
    "acme/*": "DEALER_TOKEN_ALPHA",
    "beta/*": "DEALER_TOKEN_BETA",
    "acme/special": "DEALER_TOKEN_SPECIAL",
  });
}

async function ownerWorkflow(repo: string, cwd: string, bodyFilePath: string): Promise<void> {
  const adapter = createGithubAdapter();
  const created = await adapter.createDraftPr({
    cwd,
    repo,
    base: "main",
    head: "issue-1",
    title: "NOT-1933 probe",
    bodyFilePath,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  const poll = await pollPrChecksDetailed(adapter, {
    cwd,
    repo,
    number: 42,
    timeoutMs: 5_000,
    intervalMs: 10,
  });
  assert.equal(poll.result, "success");
  const published = await adapter.publishReview({
    cwd,
    repo,
    number: 42,
    event: "APPROVE",
    bodyFilePath,
  });
  assert.equal(published.ok, true, JSON.stringify(published));
}

test("NOT-1933: two owners interleaved through the real spawn path each child carries only its owner's token (exact repo override wins)", async () => {
  const rec = makeRecordingBinSpawn();
  const bodyFilePath = path.join(rec.dirs[0], "body.md");
  fs.writeFileSync(bodyFilePath, "body");
  await withCredentialEnv(
    {
      AGENT_DEALER_GITHUB_REPO_CREDENTIALS: credentialSetting(),
      DEALER_TOKEN_ALPHA: CRED_TOKEN_ALPHA,
      DEALER_TOKEN_BETA: CRED_TOKEN_BETA,
      DEALER_TOKEN_SPECIAL: CRED_TOKEN_SPECIAL,
      GH_TOKEN: undefined,
      RECORD_FILE: rec.recordFile,
      PATH: `${path.dirname(rec.recordFile)}:${process.env.PATH ?? ""}`,
    },
    async () => {
      // Capture everything the workflows log: no sentinel may reach a log.
      const logged: string[] = [];
      const originals = new Map<string, unknown>();
      for (const level of ["log", "info", "warn", "error"] as const) {
        originals.set(level, console[level]);
        console[level] = (...args: unknown[]) => {
          logged.push(args.map((a) => String(a)).join(" "));
        };
      }
      try {
        // Interleave all three workflows in parallel through the real spawn path.
        await Promise.all([
          ownerWorkflow("github.com/acme/app", rec.dirs[0], bodyFilePath),
          ownerWorkflow("github.com/beta/app", rec.dirs[1], bodyFilePath),
          ownerWorkflow("github.com/acme/special", rec.dirs[2], bodyFilePath),
        ]);
      } finally {
        for (const [level, fn] of originals) console[level as "log"] = fn as typeof console.log;
      }
      const logText = logged.join("\n");
      assert.ok(!logText.includes(CRED_TOKEN_ALPHA) && !logText.includes(CRED_TOKEN_BETA) && !logText.includes(CRED_TOKEN_SPECIAL), "no sentinel in captured logs after success");
    }
  );
  const rows = rec.read();
  const expectOnly = (cwd: string, token: string) => {
    const mine = rows.filter((r) => r.cwd === cwd);
    assert.ok(mine.length >= 4, `expected git+gh children for ${cwd}, got ${mine.length}`);
    assert.ok(mine.some((r) => r.tool === "git" && r.args.startsWith("ls-tree")), "git child recorded");
    assert.ok(mine.some((r) => r.tool === "gh" && r.args.startsWith("pr create")), "gh pr create recorded");
    assert.ok(mine.some((r) => r.tool === "gh" && r.args.includes("statusCheckRollup")), "gh checks read recorded");
    assert.ok(mine.some((r) => r.tool === "gh" && r.args.startsWith("pr review")), "gh review recorded");
    for (const row of mine) {
      assert.equal(row.token, token, `${row.tool} ${row.args} in ${cwd}`);
      // Isolation: no child carries any owner's PAT under its original env
      // var name — the selected token rides GH_TOKEN only, other owners'
      // PAT variables never enter the child environment at all.
      assert.equal(row.alphaEnv, "", `${row.tool} ${row.args} in ${cwd} must not carry DEALER_TOKEN_ALPHA`);
      assert.equal(row.betaEnv, "", `${row.tool} ${row.args} in ${cwd} must not carry DEALER_TOKEN_BETA`);
      assert.equal(row.specialEnv, "", `${row.tool} ${row.args} in ${cwd} must not carry DEALER_TOKEN_SPECIAL`);
    }
  };
  expectOnly(rec.dirs[0], CRED_TOKEN_ALPHA);
  expectOnly(rec.dirs[1], CRED_TOKEN_BETA);
  expectOnly(rec.dirs[2], CRED_TOKEN_SPECIAL);
  // No process-wide state: the parent env never gained a token.
  assert.equal(process.env.GH_TOKEN, undefined);
});

test("NOT-1933: an unmatched owner behaves exactly as with the setting absent", async () => {
  const rec = makeRecordingBinSpawn();
  const cwd = rec.dirs[0];
  const runOnce = async (setting: string | undefined) => {
    const before = rec.read().length;
    await withCredentialEnv(
      {
        AGENT_DEALER_GITHUB_REPO_CREDENTIALS: setting,
        DEALER_TOKEN_ALPHA: CRED_TOKEN_ALPHA,
        GH_TOKEN: undefined,
        RECORD_FILE: rec.recordFile,
        PATH: `${path.dirname(rec.recordFile)}:${process.env.PATH ?? ""}`,
      },
      async () => {
        const view = await createGithubAdapter().viewPr({ cwd, repo: "github.com/other/app", branch: "issue-1" });
        assert.equal(view?.number, 42);
      }
    );
    return rec.read().slice(before);
  };
  const unmatched = await runOnce(credentialSetting());
  const absent = await runOnce(undefined);
  assert.deepEqual(unmatched, absent);
  assert.ok(unmatched.length > 0 && unmatched.every((r) => r.token === ""), "no GH_TOKEN injected for ambient owner");
});

test("NOT-1933: a configured owner with a missing secret spawns nothing and parks naming the owner", async () => {
  const rec = makeRecordingBinSpawn();
  await withCredentialEnv(
    {
      AGENT_DEALER_GITHUB_REPO_CREDENTIALS: JSON.stringify({ "acme/*": "DEALER_TOKEN_ALPHA" }),
      DEALER_TOKEN_ALPHA: undefined,
      GH_TOKEN: undefined,
      RECORD_FILE: rec.recordFile,
      PATH: `${path.dirname(rec.recordFile)}:${process.env.PATH ?? ""}`,
    },
    async () => {
      await assert.rejects(
        createGithubAdapter().viewPr({ cwd: rec.dirs[0], repo: "github.com/acme/app", branch: "issue-1" }),
        (err: unknown) => {
          assert.ok(err instanceof GithubCredentialError);
          assert.equal(err.kind, "missing");
          assert.equal(err.owner, "acme");
          assert.match(err.message, /acme/);
          return true;
        }
      );
    }
  );
  assert.deepEqual(rec.read(), [], "no child spawned, no fallback login attempted");
});

test("NOT-1933: a classic token for a configured owner spawns nothing and parks naming the owner", async () => {
  const rec = makeRecordingBinSpawn();
  await withCredentialEnv(
    {
      AGENT_DEALER_GITHUB_REPO_CREDENTIALS: JSON.stringify({ "acme/*": "DEALER_TOKEN_CLASSIC" }),
      DEALER_TOKEN_CLASSIC: CRED_TOKEN_CLASSIC,
      GH_TOKEN: undefined,
      RECORD_FILE: rec.recordFile,
      PATH: `${path.dirname(rec.recordFile)}:${process.env.PATH ?? ""}`,
    },
    async () => {
      await assert.rejects(
        createGithubAdapter().createDraftPr({
          cwd: rec.dirs[0],
          repo: "github.com/acme/app",
          base: "main",
          head: "issue-1",
          title: "x",
          bodyFilePath: path.join(rec.dirs[0], "body.md"),
        }),
        (err: unknown) => {
          assert.ok(err instanceof GithubCredentialError);
          assert.equal(err.kind, "classic");
          assert.equal(err.owner, "acme");
          assert.ok(!err.message.includes(CRED_TOKEN_CLASSIC));
          return true;
        }
      );
    }
  );
  assert.deepEqual(rec.read(), [], "no child spawned, no fallback login attempted");
});

test("NOT-1933: a refused credential parks once with the owner named, no sentinel in the reason, no alternate login", async () => {
  const rec = makeRecordingBinSpawn();
  const bodyFilePath = path.join(rec.dirs[0], "body.md");
  fs.writeFileSync(bodyFilePath, "body");
  await withCredentialEnv(
    {
      AGENT_DEALER_GITHUB_REPO_CREDENTIALS: JSON.stringify({ "acme/*": "DEALER_TOKEN_ALPHA" }),
      DEALER_TOKEN_ALPHA: CRED_TOKEN_ALPHA,
      GH_TOKEN: undefined,
      RECORD_FILE: rec.recordFile,
      FAKE_GH_REFUSE: "1",
      PATH: `${path.dirname(rec.recordFile)}:${process.env.PATH ?? ""}`,
    },
    async () => {
      await assert.rejects(
        createGithubAdapter().publishReview({
          cwd: rec.dirs[0],
          repo: "github.com/acme/app",
          number: 42,
          event: "APPROVE",
          bodyFilePath,
        }),
        (err: unknown) => {
          assert.ok(err instanceof GithubCredentialError);
          assert.equal(err.kind, "refused");
          assert.equal(err.owner, "acme");
          assert.match(err.message, /acme/);
          assert.ok(!err.message.includes(CRED_TOKEN_ALPHA), "reason must not carry the token");
          return true;
        }
      );
    }
  );
  const rows = rec.read();
  assert.equal(rows.length, 1, "exactly one attempt — no retry, no fallback login");
  assert.equal(rows[0]!.token, CRED_TOKEN_ALPHA);
  assert.ok(rows[0]!.args.startsWith("pr review"));
});

test("NOT-1933: the merge child carries only its repository owner's token", async () => {
  const rec = makeRecordingBinSpawn();
  const { realMergePr } = await import("../coordinator/auto-merge.js");
  await withCredentialEnv(
    {
      AGENT_DEALER_GITHUB_REPO_CREDENTIALS: JSON.stringify({ "beta/*": "DEALER_TOKEN_BETA" }),
      DEALER_TOKEN_BETA: CRED_TOKEN_BETA,
      GH_TOKEN: undefined,
      RECORD_FILE: rec.recordFile,
      PATH: `${path.dirname(rec.recordFile)}:${process.env.PATH ?? ""}`,
    },
    async () => {
      const merged = await realMergePr({
        cwd: rec.dirs[1],
        number: 42,
        expectedHeadSha: "a".repeat(40),
        repo: "github.com/beta/app",
      });
      assert.deepEqual(merged, { ok: true });
    }
  );
  const rows = rec.read();
  assert.equal(rows.length, 1);
  assert.ok(rows[0]!.args.startsWith("pr merge"));
  assert.equal(rows[0]!.token, CRED_TOKEN_BETA);
  assert.equal(rows[0]!.betaEnv, "", "merge child must not carry the PAT under its original env var name");
  assert.equal(rows[0]!.alphaEnv, "", "merge child must not carry another owner's PAT env var");
});

test("NOT-1933: a non-refusal child error echoing the token is redacted before it leaves the adapter", async () => {
  const rec = makeRecordingBinSpawn();
  await withCredentialEnv(
    {
      AGENT_DEALER_GITHUB_REPO_CREDENTIALS: JSON.stringify({ "acme/*": "DEALER_TOKEN_ALPHA" }),
      DEALER_TOKEN_ALPHA: CRED_TOKEN_ALPHA,
      GH_TOKEN: undefined,
      RECORD_FILE: rec.recordFile,
      FAKE_GH_PERMISSION: "1",
      PATH: `${path.dirname(rec.recordFile)}:${process.env.PATH ?? ""}`,
    },
    async () => {
      await assert.rejects(
        createGithubAdapter().viewPr({ cwd: rec.dirs[0], repo: "github.com/acme/app", branch: "issue-1" }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(!(err instanceof GithubCredentialError), "a permission denial is not a credential refusal");
          assert.match(err.message, /403/);
          assert.ok(!err.message.includes(CRED_TOKEN_ALPHA), "the selected token must not reach the error text");
          assert.ok(!String((err as { stderr?: unknown }).stderr ?? "").includes(CRED_TOKEN_ALPHA));
          return true;
        }
      );
    }
  );
  const rows = rec.read();
  assert.equal(rows.length, 1, "exactly one child attempt — no retry on another login");
  assert.equal(rows[0]!.token, CRED_TOKEN_ALPHA);
});

test("NOT-1933: health lines show one row per configured owner with owner and status only", async () => {
  await withCredentialEnv(
    {
      AGENT_DEALER_GITHUB_REPO_CREDENTIALS: JSON.stringify({
        "acme/*": "DEALER_TOKEN_ALPHA",
        "beta/*": "DEALER_TOKEN_BETA",
      }),
      DEALER_TOKEN_ALPHA: CRED_TOKEN_ALPHA,
      DEALER_TOKEN_BETA: undefined,
    },
    async () => {
      const lines = formatGithubRepoCredentialHealthLines();
      assert.equal(lines.length, 2);
      assert.ok(lines.some((l) => l.includes("acme") && l.includes("configured")));
      assert.ok(lines.some((l) => l.includes("beta") && l.includes("missing")));
      for (const line of lines) {
        assert.ok(!line.includes(CRED_TOKEN_ALPHA) && !line.includes(CRED_TOKEN_BETA), "no credential material");
        assert.ok(!line.includes("DEALER_TOKEN"), "no secret env names");
      }
    }
  );
});
