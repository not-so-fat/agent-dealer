// NOT-310: conflict-failure classifier + the conflict-repair episode bound.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not310-"));
process.env.AGENT_DEALER_SKIP_GITHUB_HEALTH = "1";
process.env.AGENT_DEALER_SKIP_AGENT_HEALTH = "1";

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue } = await import("../repository/issues.js");
const { startWorkflow } = await import("./commands.js");
const { appendWorkflowEvent, getActiveWorkflowInstance } = await import(
  "../repository/workflow-events.js"
);
const { cleanResyncAvailable, conflictRepairSpent, isMergeConflictFailure, postApprovalSyncBudget } = await import(
  "./merge-conflict-sync.js"
);

before(() => {
  migrate();
});
beforeEach(() => {
  getDb().exec(`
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
});

test("isMergeConflictFailure classifies gh conflict text, not infra failures", () => {
  assert.equal(
    isMergeConflictFailure(
      "Pull request #42 is not mergeable: the merge commit cannot be cleanly created"
    ),
    true
  );
  assert.equal(isMergeConflictFailure("merge conflict: CONFLICTING"), true);
  assert.equal(isMergeConflictFailure("CONFLICTING"), true);
  // Deliberately broad: a policy "not mergeable" still enters the sync, which
  // then escalates directly once the branch proves up to date (integration:
  // "up-to-date branch that stays not mergeable").
  assert.equal(
    isMergeConflictFailure("Pull request #42 is not mergeable: base branch policy prohibits the merge"),
    true
  );
  assert.equal(isMergeConflictFailure("required status checks failed"), false);
  assert.equal(isMergeConflictFailure("gh timed out after 20000ms"), false);
  assert.equal(isMergeConflictFailure("protected branch"), false);
  assert.equal(isMergeConflictFailure("Managed clone missing for github.com/a/b (/x)"), false);
  assert.equal(
    isMergeConflictFailure("gh not on PATH — install GitHub CLI (`gh`) and ensure the daemon can see it"),
    false
  );
  assert.equal(
    isMergeConflictFailure("invalid merge cwd (/x) — path does not exist (portable issue.repo must not be used as cwd)"),
    false
  );
});

function newIssueWithWorkflow(): { issueId: string; instanceId: string } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not310bound-repo-"));
  const issueId = createIssue({
    title: "Bound me",
    description: "d",
    acceptanceCriteria: "It works",
    repo,
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
    autoMerge: true,
  }).id;
  startWorkflow(issueId);
  return { issueId, instanceId: getActiveWorkflowInstance(issueId)!.id };
}

function emitRepairQueued(issueId: string, instanceId: string, files: unknown): void {
  appendWorkflowEvent({
    issueId,
    workflowInstanceId: instanceId,
    workerSessionId: null,
    type: "auto_merge.conflict_repair_queued",
    actorType: "system",
    stage: "repairing",
    round: 2,
    payload: { baseBranch: "main", branch: "issue-1", files, round: 2, workItemId: "w" },
  });
}

function emitResolved(issueId: string, instanceId: string): void {
  appendWorkflowEvent({
    issueId,
    workflowInstanceId: instanceId,
    workerSessionId: null,
    type: "human_action.resolved",
    actorType: "human",
    stage: "needs_human",
    round: 2,
    payload: { actionType: "policy_escalation", choice: "retry_merge" },
  });
}

test("conflictRepairSpent is false with no repair event", () => {
  const { issueId, instanceId } = newIssueWithWorkflow();
  assert.deepEqual(conflictRepairSpent(issueId, instanceId), { spent: false, files: [] });
});

test("conflictRepairSpent is true after a repair round queued, carrying its files", () => {
  const { issueId, instanceId } = newIssueWithWorkflow();
  emitRepairQueued(issueId, instanceId, ["shared.txt"]);
  assert.deepEqual(conflictRepairSpent(issueId, instanceId), { spent: true, files: ["shared.txt"] });
});

test("conflictRepairSpent resets on a later human resolution (fresh episode)", () => {
  const { issueId, instanceId } = newIssueWithWorkflow();
  emitRepairQueued(issueId, instanceId, ["shared.txt"]);
  emitResolved(issueId, instanceId);
  assert.deepEqual(conflictRepairSpent(issueId, instanceId), { spent: false, files: [] });
});

test("conflictRepairSpent stays spent when the repair queued after the last resolution", () => {
  const { issueId, instanceId } = newIssueWithWorkflow();
  emitResolved(issueId, instanceId);
  emitRepairQueued(issueId, instanceId, []);
  assert.deepEqual(conflictRepairSpent(issueId, instanceId), { spent: true, files: [] });
});

test("conflictRepairSpent ignores other issues/instances and malformed file lists", () => {
  const { issueId, instanceId } = newIssueWithWorkflow();
  const other = newIssueWithWorkflow();
  emitRepairQueued(other.issueId, other.instanceId, ["other.txt"]);
  assert.deepEqual(conflictRepairSpent(issueId, instanceId), { spent: false, files: [] });
  assert.deepEqual(conflictRepairSpent(issueId, other.instanceId), { spent: false, files: [] });
  emitRepairQueued(issueId, instanceId, "not-a-list");
  const spent = conflictRepairSpent(issueId, instanceId);
  assert.equal(spent.spent, true);
  assert.deepEqual(spent.files, []);
});

// ---------------------------------------------------------------------------
// NOT-354: the checks-wait entry — a developer PR that conflicts while Dealer
// waits for CI. Real git (origin + managed clone); the sync's git shell-out is
// recorded so the safety rules are asserted on the exact commands issued.

const { execFileSync } = await import("node:child_process");
const {
  checksWaitSyncSpent,
  defaultSyncGitExec,
  mergeSyncChecksTimeoutMs,
  queueConflictRepairRound,
  runMergeConflictSync,
  setConflictSyncGitExecForTests,
  setConflictSyncGithubForTests,
} = await import("./merge-conflict-sync.js");
const { claimWorkItem, getWorkItem, listWorkItemsForIssue } = await import("../repository/work-items.js");
const { getIssue } = await import("../repository/issues.js");
const { classifyInterruptedRerun, collectCiRerunMarkers } = await import("./checks-rerun.js");

/** origin + clone where `issue-1` is pushed, then origin/main moves. `conflict`
 * makes the base edit the same line of shared.txt the branch edited. */
function initChecksWaitRepos(conflict: boolean): { origin: string; local: string; baseMovedSha: string } {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not354-origin-"));
  g(origin, "init", "-q", "-b", "main");
  g(origin, "config", "user.email", "test@example.com");
  g(origin, "config", "user.name", "Test");
  fs.writeFileSync(path.join(origin, "shared.txt"), "line1\nline2\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "A base");

  const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not354-local-"));
  fs.rmSync(local, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", origin, local]);
  g(local, "config", "user.email", "test@example.com");
  g(local, "config", "user.name", "Test");
  g(local, "checkout", "-q", "-b", "issue-1");
  fs.writeFileSync(path.join(local, "shared.txt"), "line1\nfeature change\n");
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "B feature");
  g(local, "push", "-q", "-u", "origin", "issue-1");
  g(local, "checkout", "-q", "main");

  if (conflict) fs.writeFileSync(path.join(origin, "shared.txt"), "line1\nbase change\n");
  else fs.writeFileSync(path.join(origin, "other.txt"), "c\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "C base moved (sibling PR merged)");
  return { origin, local, baseMovedSha: g(origin, "rev-parse", "HEAD") };
}

function developingIssueIn(repo: string): { issueId: string; instanceId: string } {
  const issueId = createIssue({
    title: "Conflicting PR",
    description: "d",
    acceptanceCriteria: "It works",
    repo,
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  }).id;
  startWorkflow(issueId);
  return { issueId, instanceId: getActiveWorkflowInstance(issueId)!.id };
}

function recordGit(): string[][] {
  const calls: string[][] = [];
  setConflictSyncGitExecForTests(async (args, opts) => {
    calls.push(args);
    return defaultSyncGitExec(args, opts);
  });
  return calls;
}

function assertSafeGit(calls: string[][]): void {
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

function contains(repo: string, sha: string, ref: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, ref], { cwd: repo });
    return true;
  } catch {
    return false;
  }
}

const CHECKS_WAIT_REASON = "PR #7 conflicts with main (mergeable: CONFLICTING), so its CI cannot start.";

test("NOT-354: checks_wait clean sync merges the base and plain-pushes, then never syncs twice in the episode", async () => {
  const { origin, local, baseMovedSha } = initChecksWaitRepos(false);
  const { issueId, instanceId } = developingIssueIn(local);
  const calls = recordGit();
  try {
    const sync = {
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: CHECKS_WAIT_REASON,
      entry: "checks_wait" as const,
    };
    const first = await runMergeConflictSync(sync);
    assert.equal(first.outcome, "synced");
    const originTip = execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
    assert.equal(first.outcome === "synced" ? first.headSha : null, originTip, "reports the pushed head");
    assert.equal(contains(origin, baseMovedSha, "issue-1"), true, "origin's branch now contains the moved base");
    assert.equal(calls.filter((a) => a.includes("merge") && a.includes("origin/main")).length, 1);
    assert.deepEqual(
      calls.filter((a) => a[0] === "push"),
      [["push", "-u", "origin", "HEAD:refs/heads/issue-1"]]
    );
    assertSafeGit(calls);
    assert.equal(checksWaitSyncSpent(issueId, instanceId), true);
    const root = path.join(local, ".agent-dealer-worktrees");
    const leftovers = fs.existsSync(root) ? fs.readdirSync(root).filter((e) => e.startsWith("merge-sync-")) : [];
    assert.deepEqual(leftovers, []);

    // The base moved again and the PR conflicts again: the episode's one sync is
    // spent, so the repair round is due — and no git command runs.
    const before = calls.length;
    const second = await runMergeConflictSync(sync);
    assert.deepEqual(second, { outcome: "repair_needed", files: [] });
    assert.equal(calls.length, before, "no second sync");
    assert.equal(getIssue(issueId)!.status, "developing", "the sync itself never moves the issue");
  } finally {
    setConflictSyncGitExecForTests(null);
  }
});

test("NOT-354: checks_wait textual conflict aborts the merge without committing markers, one unpinned repair round queues on the leased item, then escalates once with the files", async () => {
  const { origin, local, baseMovedSha } = initChecksWaitRepos(true);
  const { issueId, instanceId } = developingIssueIn(local);
  const calls = recordGit();
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  /** Every commit object in the repo — catches temporary repair commits too,
   * not only commits some ref still points at. */
  const allCommitShas = (): Set<string> =>
    new Set(
      git(local, "cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)")
        .split("\n")
        .filter((l) => l.endsWith(" commit"))
        .map((l) => l.split(" ")[0]!)
    );
  try {
    const sync = {
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: CHECKS_WAIT_REASON,
      entry: "checks_wait" as const,
    };
    const branchTipBefore = git(local, "rev-parse", "refs/heads/issue-1");
    const basePoint = git(local, "rev-parse", "issue-1^");
    const commitsBefore = allCommitShas();
    // The sync legitimately fetches the moved base, transferring its commit
    // into this object store — that commit is fetched, not created.
    commitsBefore.add(baseMovedSha);
    const first = await runMergeConflictSync(sync);
    assert.equal(first.outcome, "repair_needed");
    assert.deepEqual(
      first.outcome === "repair_needed" ? first.files : null,
      ["shared.txt"]
    );
    // NOT-1889: the sync aborts the conflicted merge instead of committing it
    // with markers (the old NOT-1384 `git add -A` + `git commit --no-edit`
    // path): no pin is handed to the repair round, no commit is created —
    // temporary or otherwise — and both tips stay exactly where they were.
    assert.equal(
      (first as Record<string, unknown>).mergeCommitSha,
      undefined,
      "no marked merge commit is pinned for the repair round"
    );
    assert.equal(calls.filter((a) => a[0] === "push").length, 0, "a conflicted merge is never pushed");
    assert.equal(calls.some((a) => a[0] === "commit"), false, "the conflicted merge is aborted, never committed");
    const createdCommits = [...allCommitShas()].filter((sha) => !commitsBefore.has(sha));
    assert.deepEqual(createdCommits, [], "the sync created no commit at all, temporary or otherwise");
    assert.equal(git(local, "rev-parse", "refs/heads/issue-1"), branchTipBefore, "the local issue branch is untouched");
    assert.equal(git(origin, "rev-parse", "refs/heads/issue-1"), branchTipBefore, "origin's issue branch is untouched");
    assert.equal(contains(origin, baseMovedSha, "issue-1"), false, "the moved base never reached origin's issue branch");
    assertSafeGit(calls);

    // The developer item the CI wait ran in is still leased; the repair round
    // queues while CAS-finishing it.
    const leased = claimWorkItem("not354-test", { leaseMs: 60_000 })!;
    assert.equal(leased.issueId, issueId);
    assert.equal(
      queueConflictRepairRound({
        issueId,
        instanceId,
        baseBranch: "main",
        branch: "issue-1",
        files: ["shared.txt"],
        entry: "checks_wait",
        finish: { workItemId: leased.id, leaseToken: "stale-token", result: {} },
      }),
      null,
      "a lost lease queues nothing"
    );
    const queued = queueConflictRepairRound({
      issueId,
      instanceId,
      baseBranch: "main",
      branch: "issue-1",
      files: ["shared.txt"],
      entry: "checks_wait",
      finish: { workItemId: leased.id, leaseToken: leased.leaseToken!, result: {} },
    });
    assert.ok(queued);
    assert.equal(getWorkItem(leased.id)!.status, "done");
    const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.id, queued!.id);
    assert.deepEqual(JSON.parse(pending[0]!.payloadJson!).conflictRepair, {
      baseBranch: "main",
      branch: "issue-1",
      files: ["shared.txt"],
    });
    assert.equal(getIssue(issueId)!.status, "developing", "developing has no repairing edge — the stage is kept");
    assert.equal(getIssue(issueId)!.currentRound, 2);

    // The repair round's CI wait still sees a conflicting PR: escalate with the
    // file list, no second sync.
    const before = calls.length;
    const again = await runMergeConflictSync(sync);
    assert.equal(again.outcome, "escalate");
    if (again.outcome === "escalate") {
      assert.match(again.reason, /^PR #7 conflicts with main/);
      assert.match(again.reason, /shared\.txt/);
      assert.deepEqual(again.evidence.conflictingFiles, ["shared.txt"]);
      assert.equal(again.evidence.mergeFailure, undefined);
    }
    assert.equal(calls.length, before, "no git command once the episode is spent");

    // NOT-1889: no repair worker receives a marked commit from the sync. A
    // Runner-double worker starts on the untouched branch tip, merges the
    // base itself (the unpinned directive), and only its marker-free
    // resolution may import and publish — a head carrying markers (here
    // committed by the worker itself) is still rejected and the real branch
    // never moves.
    const { importRunnerAttemptForCheckout } = await import("../adapters/managed-repo.js");
    const runnerRef = `refs/heads/runner/${issueId}/attempt-1`;

    const worker = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1889-worker-"));
    fs.rmSync(worker, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", local, worker]);
    git(worker, "config", "user.email", "test@example.com");
    git(worker, "config", "user.name", "Test");
    git(worker, "checkout", "-q", "issue-1");
    assert.equal(git(worker, "rev-parse", "HEAD"), branchTipBefore, "worker starts on the untouched branch tip — no marked merge injected");
    // The worker's remote is the coordinator clone, whose own `main` branch
    // is stale; fetch the real origin's base into origin/main explicitly.
    git(worker, "fetch", "-q", origin, "+refs/heads/main:refs/remotes/origin/main");
    let workerMergeConflicted = false;
    try {
      git(worker, "merge", "--no-edit", "origin/main");
    } catch {
      workerMergeConflicted = true;
    }
    assert.equal(workerMergeConflicted, true, "the worker's own base merge must conflict");
    // Even if the worker commits the conflicted tree as-is, the import gate
    // rejects that marked head — the sync committing one was the NOT-1889 bug.
    git(worker, "add", "-A");
    git(worker, "commit", "-q", "--no-edit");
    const markedSha = git(worker, "rev-parse", "HEAD");
    git(worker, "push", "-q", origin, `HEAD:${runnerRef}`);
    const rejected = await importRunnerAttemptForCheckout({
      checkout: { kind: "legacy_local", repoPath: local, identity: null },
      ref: runnerRef,
      expectedIssueId: issueId,
      expectedAttemptId: "attempt-1",
      expectedBaseSha: basePoint,
      expectedHeadSha: markedSha,
      realBranch: "issue-1",
    });
    assert.equal(rejected.ok, false, "a marked head must not import");
    if (!rejected.ok) assert.equal(rejected.code, "conflict_markers");
    assert.equal(git(local, "rev-parse", "refs/heads/issue-1"), branchTipBefore, "rejection never advances the real branch");

    fs.writeFileSync(path.join(worker, "shared.txt"), "line1\nresolved feature + base\n");
    git(worker, "commit", "-q", "-a", "-m", "resolve main conflict");
    const resolutionSha = git(worker, "rev-parse", "HEAD");
    git(worker, "push", "-q", "-f", origin, `HEAD:${runnerRef}`);
    const imported = await importRunnerAttemptForCheckout({
      checkout: { kind: "legacy_local", repoPath: local, identity: null },
      ref: runnerRef,
      expectedIssueId: issueId,
      expectedAttemptId: "attempt-1",
      expectedBaseSha: basePoint,
      expectedHeadSha: resolutionSha,
      realBranch: "issue-1",
    });
    assert.equal(imported.ok, true, `marker-free resolution imports (${JSON.stringify(imported)})`);
    assert.equal(git(local, "rev-parse", "refs/heads/issue-1"), resolutionSha);
    assert.equal(contains(local, baseMovedSha, "issue-1"), true, "published head has origin/main as ancestor");
    const { findUnresolvedConflictMarkers, probeBaseConflict } = await import("../adapters/git-worktree.js");
    assert.deepEqual(
      await findUnresolvedConflictMarkers({ repo: local, baseSha: baseMovedSha, headSha: resolutionSha }),
      [],
      "published head is marker-free"
    );
    assert.equal(
      (await probeBaseConflict({ worktreePath: local, baseRef: baseMovedSha, headRef: resolutionSha })).state,
      "clean",
      "published head merges cleanly into the base"
    );
  } finally {
    setConflictSyncGitExecForTests(null);
  }
});

test("NOT-1889: a real conflicting sync of tests/worker-config.sh creates no marked commit — it aborts with both tips intact and no active merge", async () => {
  // Real divergent branches editing the SAME line of tests/worker-config.sh
  // (the NOT-1870/NOT-1883 incident shape): branch sets `config=feature`,
  // origin/main sets `config=base-moved`. Every commit object in the local
  // repo is captured before/after the sync — including any temporary repair
  // commit the sync might create and abandon — and each created commit is
  // scanned with the existing marker check. The old code fails this: its
  // `git add -A` + `git commit --no-edit` path creates a two-parent commit
  // whose tree carries the conflict markers.
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1889-origin-"));
  g(origin, "init", "-q", "-b", "main");
  g(origin, "config", "user.email", "test@example.com");
  g(origin, "config", "user.name", "Test");
  fs.mkdirSync(path.join(origin, "tests"));
  fs.writeFileSync(path.join(origin, "tests/worker-config.sh"), "#!/bin/sh\nconfig=v1\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "A base");
  const basePointSha = g(origin, "rev-parse", "HEAD");

  const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1889-local-"));
  fs.rmSync(local, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", origin, local]);
  g(local, "config", "user.email", "test@example.com");
  g(local, "config", "user.name", "Test");
  g(local, "checkout", "-q", "-b", "issue-1");
  fs.writeFileSync(path.join(local, "tests/worker-config.sh"), "#!/bin/sh\nconfig=feature\n");
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "B feature edits the same line");
  g(local, "push", "-q", "-u", "origin", "issue-1");
  const branchTipSha = g(local, "rev-parse", "HEAD");
  g(local, "checkout", "-q", "main");

  fs.writeFileSync(path.join(origin, "tests/worker-config.sh"), "#!/bin/sh\nconfig=base-moved\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "C base moved edits the same line");
  const baseMovedSha = g(origin, "rev-parse", "HEAD");

  const { issueId, instanceId } = developingIssueIn(local);
  const calls = recordGit();
  const allCommitShas = (): Set<string> =>
    new Set(
      g(local, "cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)")
        .split("\n")
        .filter((l) => l.endsWith(" commit"))
        .map((l) => l.split(" ")[0]!)
    );
  try {
    const commitsBefore = allCommitShas();
    // The sync legitimately fetches the moved base, transferring its commit
    // into this object store — that commit is fetched, not created.
    commitsBefore.add(baseMovedSha);
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: CHECKS_WAIT_REASON,
      entry: "checks_wait",
    });
    assert.equal(result.outcome, "repair_needed");
    assert.deepEqual(result.outcome === "repair_needed" ? result.files : null, ["tests/worker-config.sh"]);
    assert.equal(
      (result as Record<string, unknown>).mergeCommitSha,
      undefined,
      "no marked merge commit is handed to the repair worker"
    );
    assert.equal(calls.some((a) => a[0] === "commit"), false, "the sync never commits the conflicted tree");
    assert.equal(calls.filter((a) => a[0] === "push").length, 0, "nothing is pushed");
    assertSafeGit(calls);

    // Every commit created during the sync (temporary ones included) —
    // scanned with the existing marker check — must be marker-free.
    const { findUnresolvedConflictMarkers } = await import("../adapters/git-worktree.js");
    const created = [...allCommitShas()].filter((sha) => !commitsBefore.has(sha));
    for (const sha of created) {
      assert.deepEqual(
        await findUnresolvedConflictMarkers({ repo: local, baseSha: basePointSha, headSha: sha }),
        [],
        `commit ${sha} created during sync must be marker-free`
      );
      assert.doesNotMatch(
        g(local, "show", `${sha}:tests/worker-config.sh`),
        /^<{7} /m,
        `commit ${sha} must not carry conflict markers in tests/worker-config.sh`
      );
    }
    assert.deepEqual(created, [], "an unresolved sync aborts: it creates no commit at all");

    // The original branch is intact locally and remotely, and no merge is
    // left active anywhere (no sync checkout, no MERGE_HEAD).
    assert.equal(g(local, "rev-parse", "refs/heads/issue-1"), branchTipSha, "local tip did not advance");
    assert.equal(g(origin, "rev-parse", "refs/heads/issue-1"), branchTipSha, "remote tip did not advance");
    assert.equal(g(origin, "rev-parse", "refs/heads/main"), baseMovedSha, "origin/main itself is untouched");
    const root = path.join(local, ".agent-dealer-worktrees");
    const leftovers = fs.existsSync(root) ? fs.readdirSync(root).filter((e) => e.startsWith("merge-sync-")) : [];
    assert.deepEqual(leftovers, [], "no merge-sync checkout (with its in-progress merge) is left behind");
    let mergeHead: string | null = null;
    try {
      mergeHead = g(local, "rev-parse", "-q", "--verify", "MERGE_HEAD");
    } catch {
      mergeHead = null;
    }
    assert.equal(mergeHead, null, "no merge is active in the repo");
    // The tip a repair worker would start from is itself marker-free.
    assert.deepEqual(
      await findUnresolvedConflictMarkers({ repo: local, baseSha: basePointSha, headSha: branchTipSha }),
      [],
      "the branch tip handed to the repair worker carries no markers"
    );
    assert.equal(contains(origin, baseMovedSha, "issue-1"), false, "the moved base never reached the branch");
  } finally {
    setConflictSyncGitExecForTests(null);
  }
});

test("NOT-1538: decorative marker-like lines do not reject, but a real conflict block still does", async () => {
  // Marker strings are built, never written literally, so this file itself
  // stays free of marker-shaped lines for the very scan under test.
  const lt = "<".repeat(7);
  const gt = ">".repeat(7);
  const eq = "=".repeat(7);
  const pipe = "|".repeat(7);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1538-origin-"));
  git(origin, "init", "-q", "-b", "main");
  git(origin, "config", "user.email", "test@example.com");
  git(origin, "config", "user.name", "Test");
  fs.writeFileSync(path.join(origin, "board.sh"), "echo start\n");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "A base");
  const baseSha = git(origin, "rev-parse", "HEAD");

  const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1538-local-"));
  fs.rmSync(local, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", origin, local]);
  git(local, "config", "user.email", "test@example.com");
  git(local, "config", "user.name", "Test");
  git(local, "checkout", "-q", "-b", "issue-1");
  const { issueId } = developingIssueIn(local);

  // Decorative comment rules and marker-like text that is not at the start
  // of a line: none of these is a conflict marker.
  fs.writeFileSync(
    path.join(local, "board.sh"),
    [
      `# ${eq.slice(0, 3)} NOT-1231: idle close ${eq.repeat(2)}`,
      `#${eq}`,
      `x ${eq}`,
      `  ${eq}`,
      `x ${lt} HEAD`,
      `  ${gt} topic`,
      `x ${pipe} base`,
      "echo changed",
      "",
    ].join("\n")
  );
  git(local, "add", ".");
  git(local, "commit", "-q", "-m", "B decorative rules only");
  const decorativeSha = git(local, "rev-parse", "HEAD");

  const { findUnresolvedConflictMarkers } = await import("../adapters/git-worktree.js");
  assert.deepEqual(
    await findUnresolvedConflictMarkers({ repo: local, baseSha, headSha: decorativeSha }),
    [],
    "decorative/indented/prefixed marker-like lines are not reported"
  );

  // The NOT-1507 shape: such a head imports through the runner attempt
  // import instead of a conflict_markers rejection.
  const { importRunnerAttemptForCheckout } = await import("../adapters/managed-repo.js");
  const runnerRef = `refs/heads/runner/${issueId}/attempt-1`;
  git(local, "push", "-q", origin, `HEAD:${runnerRef}`);
  const imported = await importRunnerAttemptForCheckout({
    checkout: { kind: "legacy_local", repoPath: local, identity: null },
    ref: runnerRef,
    expectedIssueId: issueId,
    expectedAttemptId: "attempt-1",
    expectedBaseSha: baseSha,
    expectedHeadSha: decorativeSha,
    realBranch: "issue-1",
  });
  assert.equal(imported.ok, true, `decorative-only head imports (${JSON.stringify(imported)})`);
  assert.equal(git(local, "rev-parse", "refs/heads/issue-1"), decorativeSha);

  // A real block, each marker alone at the start of its line, still rejects.
  fs.appendFileSync(
    path.join(local, "board.sh"),
    `${lt} HEAD\nours\n${eq}\ntheirs\n${gt} topic\n`
  );
  git(local, "add", ".");
  git(local, "commit", "-q", "-m", "C real conflict block");
  const realSha = git(local, "rev-parse", "HEAD");
  const realFindings = await findUnresolvedConflictMarkers({ repo: local, baseSha, headSha: realSha });
  assert.ok(
    realFindings.includes("board.sh") && realFindings.every((f) => f.endsWith("board.sh")),
    `a real conflict block is still reported (got ${JSON.stringify(realFindings)})`
  );
  git(local, "push", "-q", "-f", origin, `HEAD:${runnerRef}`);
  // The commit above moved this checkout's issue-1; put it back at the last
  // imported head so the rejection below is what (not) advances it.
  git(local, "reset", "-q", "--hard", decorativeSha);
  const rejected = await importRunnerAttemptForCheckout({
    checkout: { kind: "legacy_local", repoPath: local, identity: null },
    ref: runnerRef,
    expectedIssueId: issueId,
    expectedAttemptId: "attempt-1",
    expectedBaseSha: baseSha,
    expectedHeadSha: realSha,
    realBranch: "issue-1",
  });
  assert.equal(rejected.ok, false, "the marked head must not import");
  if (!rejected.ok) assert.equal(rejected.code, "conflict_markers");
  assert.equal(git(local, "rev-parse", "refs/heads/issue-1"), decorativeSha, "rejection never advances the real branch");
});

// ---------------------------------------------------------------------------
// NOT-356: the `base_advanced` entry — no merge failure triggered it; Dealer just
// merged a sibling PR and the probe says this idle PR now conflicts.

const BASE_ADVANCED_REASON = "main advanced and PR #7 now conflicts with it.";

test("NOT-356: base_advanced clean sync plain-pushes without a merge failure, and spends the episode's one sync", async () => {
  const { origin, local, baseMovedSha } = initChecksWaitRepos(false);
  const { issueId, instanceId } = developingIssueIn(local);
  const calls = recordGit();
  try {
    const sync = {
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: BASE_ADVANCED_REASON,
      entry: "base_advanced" as const,
    };
    // No mergePr: the merge entry would skip without one; this entry never merges.
    const first = await runMergeConflictSync(sync);
    assert.equal(first.outcome, "synced");
    assert.equal(contains(origin, baseMovedSha, "issue-1"), true);
    assert.deepEqual(
      calls.filter((a) => a[0] === "push"),
      [["push", "-u", "origin", "HEAD:refs/heads/issue-1"]]
    );
    assertSafeGit(calls);
    const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
    const audit = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "auto_merge.conflict_sync");
    assert.equal(audit.length, 1);
    assert.equal(JSON.parse(audit[0]!.payloadJson!).entry, "base_advanced");
    assert.equal(checksWaitSyncSpent(issueId, instanceId), true, "a base_advanced sync spends the push-only sync");

    // Neither push-only entry syncs again this episode.
    const before = calls.length;
    assert.deepEqual(await runMergeConflictSync(sync), { outcome: "repair_needed", files: [] });
    assert.deepEqual(await runMergeConflictSync({ ...sync, entry: "checks_wait" }), { outcome: "repair_needed", files: [] });
    assert.equal(calls.length, before, "no second sync");
  } finally {
    setConflictSyncGitExecForTests(null);
  }
});

test("NOT-356: base_advanced conflict returns the files; the repair round supersedes the idle item and refuses a leased one", async () => {
  const { origin, local } = initChecksWaitRepos(true);
  const { issueId, instanceId } = developingIssueIn(local);
  const calls = recordGit();
  try {
    const first = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: BASE_ADVANCED_REASON,
      entry: "base_advanced",
    });
    assert.equal(first.outcome, "repair_needed");
    assert.deepEqual(first.outcome === "repair_needed" ? first.files : null, ["shared.txt"]);
    assert.equal(
      (first as Record<string, unknown>).mergeCommitSha,
      undefined,
      "NOT-1889: no marked merge is committed or pinned for the repair round"
    );
    assert.equal(calls.some((a) => a[0] === "commit"), false, "the conflicted merge is aborted, never committed");
    assert.equal(
      execFileSync("git", ["rev-parse", "refs/heads/issue-1"], { cwd: local, encoding: "utf8" }).trim(),
      execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim(),
      "the local branch stays at the untouched tip — the worker starts there, not on a marked merge"
    );
    assert.equal(calls.filter((a) => a[0] === "push").length, 0);
    assertSafeGit(calls);

    const queue = () =>
      queueConflictRepairRound({
        issueId,
        instanceId,
        baseBranch: "main",
        branch: "issue-1",
        files: ["shared.txt"],
        entry: "base_advanced",
      });
    // A leased item means the issue is not idle — nothing queues.
    const leased = claimWorkItem("not356-test", { leaseMs: 60_000 })!;
    assert.equal(leased.issueId, issueId);
    assert.equal(queue(), null);
    const { requeueWorkItem } = await import("../repository/work-items.js");
    assert.ok(requeueWorkItem(leased.id, leased.leaseToken!, { kind: "test" }, { backoffMs: 0 }));
    const idle = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
    assert.equal(idle.length, 1);

    const queued = queue();
    assert.ok(queued);
    assert.equal(getWorkItem(idle[0]!.id)!.status, "cancelled", "the parked item is superseded");
    const pending = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending");
    assert.deepEqual(pending.map((i) => i.id), [queued!.id]);
    assert.deepEqual(JSON.parse(pending[0]!.payloadJson!).conflictRepair, {
      baseBranch: "main",
      branch: "issue-1",
      files: ["shared.txt"],
    });
    assert.equal(getIssue(issueId)!.status, "developing");
    assert.equal(conflictRepairSpent(issueId, instanceId).spent, true);
  } finally {
    setConflictSyncGitExecForTests(null);
  }
});

// ---------------------------------------------------------------------------
// NOT-976: a base advance deferred because a worker session was running gets a
// fresh head-pinned merge attempt after the session ends, even when earlier
// episode activity spent both guards. A clean merge spends neither counter;
// an actual conflict keeps the existing bound.

function emitPushOnlySynced(issueId: string, instanceId: string): void {
  appendWorkflowEvent({
    issueId,
    workflowInstanceId: instanceId,
    workerSessionId: null,
    type: "auto_merge.conflict_sync",
    actorType: "system",
    stage: "developing",
    round: 1,
    payload: { outcome: "synced", entry: "checks_wait", branch: "issue-1", baseBranch: "main" },
  });
}

test("NOT-976: a deferred clean sync merges despite a spent repair round and a spent push-only sync", async () => {
  const { origin, local, baseMovedSha } = initChecksWaitRepos(false);
  const { issueId, instanceId } = developingIssueIn(local);
  emitRepairQueued(issueId, instanceId, ["shared.txt"]);
  emitPushOnlySynced(issueId, instanceId);
  assert.equal(conflictRepairSpent(issueId, instanceId).spent, true);
  assert.equal(checksWaitSyncSpent(issueId, instanceId), true);
  const headSha = execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
  const calls = recordGit();
  const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
  try {
    const base = {
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: BASE_ADVANCED_REASON,
      entry: "base_advanced" as const,
      expectedHeadSha: headSha,
    };
    // Without the deferred flag the historical guards still block blind.
    const blocked = await runMergeConflictSync(base);
    assert.equal(blocked.outcome, "escalate");
    assert.equal(calls.length, 0, "no git runs while the guards block");

    // The deferred attempt stays head-pinned: a moved tip is not synced.
    const moved = await runMergeConflictSync({ ...base, expectedHeadSha: "0".repeat(40), deferredBaseSync: true });
    assert.equal(moved.outcome, "skipped");
    assert.equal(calls.filter((a) => a[0] === "push").length, 0);

    const synced = await runMergeConflictSync({ ...base, deferredBaseSync: true });
    assert.equal(synced.outcome, "synced");
    assert.equal(contains(origin, baseMovedSha, "issue-1"), true, "origin's branch now contains the deferred base");
    assert.deepEqual(
      calls.filter((a) => a[0] === "push"),
      [["push", "-u", "origin", "HEAD:refs/heads/issue-1"]]
    );
    assertSafeGit(calls);
    assert.equal(getIssue(issueId)!.currentRound, 1, "no review round spent");
    const repairQueued = listWorkflowEventsForIssue(issueId).filter(
      (e) => e.type === "auto_merge.conflict_repair_queued"
    );
    assert.equal(repairQueued.length, 1, "only the seeded repair round exists — none queued by the sync");
  } finally {
    setConflictSyncGitExecForTests(null);
  }
});

test("NOT-976: a deferred sync that actually conflicts keeps the bound — repair round spent escalates, otherwise one repair round", async () => {
  // Repair round already spent this episode: escalate with the actual files.
  {
    const { origin, local, baseMovedSha } = initChecksWaitRepos(true);
    const { issueId, instanceId } = developingIssueIn(local);
    emitRepairQueued(issueId, instanceId, ["shared.txt"]);
    const headSha = execFileSync("git", ["rev-parse", "issue-1"], { cwd: origin, encoding: "utf8" }).trim();
    const calls = recordGit();
    try {
      const result = await runMergeConflictSync({
        issueId,
        instanceId,
        repo: local,
        branch: "issue-1",
        baseBranch: "main",
        prNumber: 7,
        mergeReason: BASE_ADVANCED_REASON,
        entry: "base_advanced",
        expectedHeadSha: headSha,
        deferredBaseSync: true,
      });
      assert.equal(result.outcome, "escalate", "no second repair round once the episode's round is spent");
      if (result.outcome === "escalate") {
        assert.match(result.reason, /still conflicts/);
        assert.match(result.reason, /shared\.txt/);
        assert.deepEqual(result.evidence.conflictingFiles, ["shared.txt"]);
      }
      assert.equal(calls.filter((a) => a[0] === "push").length, 0, "a conflicted merge is never pushed");
      assert.equal(contains(origin, baseMovedSha, "issue-1"), false, "the abandoned merge never reached origin");
      // NOT-1384: no round will run in this spent path, so no marked merge is
      // committed either — the local branch stays at the pre-sync tip.
      assert.equal(calls.some((a) => a[0] === "commit"), false, "the spent path commits no marked merge");
      assert.equal(
        execFileSync("git", ["rev-parse", "refs/heads/issue-1"], { cwd: local, encoding: "utf8" }).trim(),
        headSha,
        "the local branch is not pinned to a marked merge no round will resolve"
      );
      assert.equal(getIssue(issueId)!.currentRound, 1, "no review round spent");
    } finally {
      setConflictSyncGitExecForTests(null);
    }
  }
  // Only the push-only sync is spent: the actual conflict earns the one repair round.
  {
    const { local } = initChecksWaitRepos(true);
    const { issueId, instanceId } = developingIssueIn(local);
    emitPushOnlySynced(issueId, instanceId);
    assert.equal(conflictRepairSpent(issueId, instanceId).spent, false);
    const headSha = execFileSync("git", ["rev-parse", "issue-1"], { cwd: local, encoding: "utf8" }).trim();
    const calls = recordGit();
    try {
      const result = await runMergeConflictSync({
        issueId,
        instanceId,
        repo: local,
        branch: "issue-1",
        baseBranch: "main",
        prNumber: 7,
        mergeReason: BASE_ADVANCED_REASON,
        entry: "base_advanced",
        expectedHeadSha: headSha,
        deferredBaseSync: true,
      });
      assert.equal(result.outcome, "repair_needed");
      assert.deepEqual(result.outcome === "repair_needed" ? result.files : null, ["shared.txt"]);
      assert.equal(
        (result as Record<string, unknown>).mergeCommitSha,
        undefined,
        "NOT-1889: no marked merge is committed or pinned for the repair round"
      );
      assert.equal(calls.some((a) => a[0] === "commit"), false, "the conflicted merge is aborted, never committed");
      assert.equal(
        execFileSync("git", ["rev-parse", "refs/heads/issue-1"], { cwd: local, encoding: "utf8" }).trim(),
        headSha,
        "the local branch stays at the pre-sync tip"
      );
      assert.equal(calls.filter((a) => a[0] === "push").length, 0);
      assertSafeGit(calls);
    } finally {
      setConflictSyncGitExecForTests(null);
    }
  }
});

// ---------------------------------------------------------------------------
// NOT-1050 (repair round 3): the post-approval budget is charged at the push
// (`base_update_pushed`), deduped against the later `rereview_queued` audit
// for the same tip, and never charged for a verified no-op merge.

function emitBudgetSync(issueId: string, instanceId: string, payload: Record<string, unknown>): void {
  appendWorkflowEvent({
    issueId,
    workflowInstanceId: instanceId,
    workerSessionId: null,
    type: "auto_merge.conflict_sync",
    actorType: "system",
    stage: "final_review",
    round: 1,
    payload: { branch: "issue-1", baseBranch: "main", ...payload },
  });
}

test("NOT-1050: postApprovalSyncBudget counts a pushed tip once across pushed+rereview audits, per distinct tip, plus post-approval push-only syncs", () => {
  const { issueId, instanceId } = newIssueWithWorkflow();
  assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 0, limit: 1, tips: [] });

  // The push-time charge alone (checks later failed, no rereview_queued).
  emitBudgetSync(issueId, instanceId, { outcome: "base_update_pushed", baseSha: "tip-c", headSha: "h1" });
  assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 1, limit: 1, tips: ["tip-c"] });

  // The success-path re-review audit for the same tip must not double-count.
  emitBudgetSync(issueId, instanceId, { outcome: "rereview_queued", baseSha: "tip-c", headSha: "h1" });
  assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 1, limit: 1, tips: ["tip-c"] });

  // Pre-approval push-only syncs (no postApproval mark) never charge.
  emitBudgetSync(issueId, instanceId, { outcome: "synced", entry: "base_advanced", baseSha: "tip-d" });
  assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 1, limit: 1, tips: ["tip-c"] });

  // Repair round 5: a push-only sync audited postApproval (it replaced the
  // approved head) charges by tip, exactly like a merge-entry push.
  emitBudgetSync(issueId, instanceId, {
    outcome: "synced", entry: "base_advanced", baseSha: "tip-e",
    postApproval: true, approvedHeadSha: "h1", headSha: "h3", mergeChangedHead: true,
  });
  assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 2, limit: 1, tips: ["tip-c", "tip-e"] });

  // A verified no-op post-approval sync never charges.
  emitBudgetSync(issueId, instanceId, {
    outcome: "synced", entry: "checks_wait", baseSha: "tip-f",
    postApproval: true, approvedHeadSha: "h1", headSha: "h1", mergeChangedHead: false,
  });
  assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 2, limit: 1, tips: ["tip-c", "tip-e"] });

  // A distinct tip synced by a pushed merge-entry update counts separately.
  emitBudgetSync(issueId, instanceId, { outcome: "base_update_pushed", baseSha: "tip-d", headSha: "h2" });
  assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 3, limit: 1, tips: ["tip-c", "tip-e", "tip-d"] });
});

test("NOT-1050: a verified no-op merge-entry sync (already up to date) pushes without charging the budget", async () => {
  const { local, baseMovedSha } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  // Bring the branch onto the moved base by hand first: the sync's merge is
  // then "Already up to date" — a verified no-op that must not be charged.
  g(local, "fetch", "-q", "origin");
  g(local, "checkout", "-q", "issue-1");
  g(local, "merge", "-q", "--no-edit", "origin/main");
  g(local, "push", "-q", "origin", "issue-1");
  const headSha = g(local, "rev-parse", "HEAD");
  g(local, "checkout", "-q", "main");
  assert.equal(contains(local, baseMovedSha, "issue-1"), true);

  const { issueId, instanceId } = developingIssueIn(local);
  const calls = recordGit();
  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      mergePr: async () => ({ ok: true }),
      approvedHeadSha: headSha,
    });
    assert.deepEqual(result, { outcome: "merged" });
    assert.deepEqual(
      calls.filter((a) => a[0] === "push"),
      [["push", "-u", "origin", "HEAD:refs/heads/issue-1"]],
      "the plain (no-op) push still runs"
    );
    assertSafeGit(calls);
    assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 0, limit: 1, tips: [] });
    const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
    const outcomes = listWorkflowEventsForIssue(issueId)
      .filter((e) => e.type === "auto_merge.conflict_sync")
      .map((e) => (JSON.parse(e.payloadJson!) as { outcome?: string }).outcome);
    assert.ok(!outcomes.includes("base_update_pushed"), "a verified no-op is never charged");
    assert.ok(!outcomes.includes("rereview_queued"), "a verified no-op never re-reviews");
  } finally {
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

test("NOT-1373: the sync's checks poll is pinned to the pushed head, so the previous head's red checks never escalate it", async () => {
  const { local } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const approvedHeadSha = g(local, "rev-parse", "origin/issue-1");
  const { issueId, instanceId } = developingIssueIn(local);
  recordGit();
  const seen: Array<string | undefined> = [];
  setConflictSyncGithubForTests({
    // A PR that has not caught up yet reports the old head's failure; the
    // real adapter answers `pending` for a pinned read of another head.
    checksSnapshot: async (opts: { expectedHeadSha?: string }) => {
      seen.push(opts.expectedHeadSha);
      return opts.expectedHeadSha && opts.expectedHeadSha !== approvedHeadSha ? "success" : "failure";
    },
  });
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      mergePr: async () => ({ ok: true }),
      approvedHeadSha,
    });
    assert.ok(seen.length > 0 && seen.every((sha) => typeof sha === "string" && sha !== approvedHeadSha),
      `every checks read is pinned to the pushed merge head (saw ${JSON.stringify(seen)})`);
    assert.notEqual((result as { outcome: string }).outcome, "failed");
  } finally {
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

// ---------------------------------------------------------------------------
// NOT-1050 (repair round 4): the sync retry merge re-verifies exact ancestry,
// and an ambiguous push that verifiably landed is charged like a clean push.

test("NOT-1050: a rewritten base during the checks poll is not contained in the approved head — escalate, never retry-merge onto it", async () => {
  const { origin, local, baseMovedSha } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  // Bring the branch onto the moved base by hand first so the sync merge is a
  // verified no-op whose retry merge is the only merge that could happen.
  g(local, "fetch", "-q", "origin");
  g(local, "checkout", "-q", "issue-1");
  g(local, "merge", "-q", "--no-edit", "origin/main");
  g(local, "push", "-q", "origin", "issue-1");
  const headSha = g(local, "rev-parse", "HEAD");
  g(local, "checkout", "-q", "main");
  assert.equal(contains(local, baseMovedSha, "issue-1"), true);

  let rewrittenSha: string | null = null;
  let merges = 0;
  const { issueId, instanceId } = developingIssueIn(local);
  recordGit();
  setConflictSyncGithubForTests({
    checksSnapshot: async () => {
      // A sideways force-push of the base lands while checks poll: the new
      // tip is neither a descendant of the synced tip nor in the head.
      if (!rewrittenSha) {
        g(origin, "checkout", "-q", "--orphan", "rewritten-tmp");
        fs.writeFileSync(path.join(origin, "rewritten.txt"), "rewritten\n");
        g(origin, "add", ".");
        g(origin, "commit", "-q", "-m", "rewritten base");
        rewrittenSha = g(origin, "rev-parse", "HEAD");
        g(origin, "update-ref", "refs/heads/main", rewrittenSha);
        g(origin, "checkout", "-q", "main");
      }
      return "success";
    },
  });
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      mergePr: async () => {
        merges += 1;
        return { ok: true };
      },
      approvedHeadSha: headSha,
    });
    assert.equal(result.outcome, "escalate");
    assert.match(result.outcome === "escalate" ? result.reason : "", /rewritten base/);
    assert.equal(merges, 0, "the pinned retry merge never ran onto the rewritten base");
    assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 0, limit: 1, tips: [] });
  } finally {
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

test("NOT-1050: a push that errors after landing is reconciled by remote tip and charged at the push", async () => {
  const { origin, local, baseMovedSha } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const approvedHeadSha = g(origin, "rev-parse", "issue-1");
  const { issueId, instanceId } = developingIssueIn(local);
  const calls: string[][] = [];
  let threwAfterPush = false;
  setConflictSyncGitExecForTests(async (args, opts) => {
    calls.push(args);
    const done = await defaultSyncGitExec(args, opts);
    if (args[0] === "push" && !threwAfterPush) {
      threwAfterPush = true;
      throw new Error("simulated ambiguous push failure after the update landed");
    }
    return done;
  });
  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      mergePr: async () => ({ ok: true }),
      approvedHeadSha,
    });
    // The landed update is verified by tip, charged once, and the flow
    // continues exactly like a clean push: checks pass, head goes to review.
    const syncedSha = g(origin, "rev-parse", "issue-1");
    assert.notEqual(syncedSha, approvedHeadSha, "the base update really landed on origin");
    assert.deepEqual(result, { outcome: "head_moved", headSha: syncedSha });
    assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 1, limit: 1, tips: [baseMovedSha] });
    assertSafeGit(calls);
  } finally {
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

// ---------------------------------------------------------------------------
// NOT-1050 (repair round 6): the shared budget binds inside the sync itself.
// A push-only sync replacing the approved head refuses before pushing when
// the one update was already spent on a different tip — no caller (scan,
// deferred sync, checks_wait) can bypass the scan's pre-check.

function emitApproval(issueId: string, instanceId: string, headSha: string): void {
  appendWorkflowEvent({
    issueId,
    workflowInstanceId: instanceId,
    workerSessionId: null,
    type: "auto_merge.approved",
    actorType: "system",
    stage: "final_review",
    round: 1,
    payload: { headSha, source: "reviewer" },
  });
}

test("NOT-1050: a spent post-approval budget refuses a push-only sync onto a new tip before any push", async () => {
  const { origin, local, baseMovedSha } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const approvedHeadSha = g(origin, "rev-parse", "issue-1");
  const { issueId, instanceId } = developingIssueIn(local);
  emitApproval(issueId, instanceId, approvedHeadSha);
  // The one update was already spent on a different (earlier) tip by the
  // merge entry. (A push-only `synced` charge would trip the older
  // one-sync-per-episode guard first; this test targets the budget guard.)
  emitBudgetSync(issueId, instanceId, {
    outcome: "base_update_pushed", baseSha: "earlier-tip",
    approvedHeadSha, headSha: "h-earlier", mergeChangedHead: true,
  });
  const calls = recordGit();
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "main advanced and PR #7 now conflicts with it.",
      entry: "base_advanced",
      expectedHeadSha: approvedHeadSha,
    });
    assert.equal(result.outcome, "escalate");
    const reason = result.outcome === "escalate" ? result.reason : "";
    assert.match(reason, /already used 1 of 1 post-approval base sync/);
    assert.match(reason, /no push was made/);
    assert.deepEqual(calls.filter((a) => a[0] === "push"), [], "no push ran past the spent budget");
    assert.equal(g(origin, "rev-parse", "issue-1"), approvedHeadSha, "origin tip unchanged");
    assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 1, limit: 1, tips: ["earlier-tip"] });
    assert.notEqual(baseMovedSha, "earlier-tip");
  } finally {
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

test("NOT-1050: a replay of the already-charged tip is allowed and still counts once", async () => {
  const { origin, local, baseMovedSha } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const approvedHeadSha = g(origin, "rev-parse", "issue-1");
  const { issueId, instanceId } = developingIssueIn(local);
  emitApproval(issueId, instanceId, approvedHeadSha);
  emitBudgetSync(issueId, instanceId, {
    outcome: "base_update_pushed", baseSha: baseMovedSha,
    approvedHeadSha, headSha: "h-synced", mergeChangedHead: true,
  });
  const calls = recordGit();
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "main advanced and PR #7 now conflicts with it.",
      entry: "base_advanced",
      expectedHeadSha: approvedHeadSha,
    });
    assert.equal(result.outcome, "synced");
    const syncedSha = g(origin, "rev-parse", "issue-1");
    assert.notEqual(syncedSha, approvedHeadSha, "the same-tip update really pushed");
    assert.equal(calls.filter((a) => a[0] === "push").length, 1);
    assert.deepEqual(postApprovalSyncBudget(issueId, instanceId), { used: 1, limit: 1, tips: [baseMovedSha] });
    assertSafeGit(calls);
  } finally {
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

// ---------------------------------------------------------------------------
// NOT-1467: the post-sync checks wait uses a per-repo bound. Times are scaled
// down (5ms poll interval) so "pending past the old bound, then success" runs
// in milliseconds: the legacy global bound is set to 100ms (standing in for
// the old 10-minute default) and the per-repo bound must outlive it.

const NOT1467_ENV_KEYS = [
  "CHECKS_POLL_TIMEOUT_MS",
  "CHECKS_POLL_INTERVAL_MS",
  "MERGE_SYNC_CHECKS_TIMEOUT_BY_REPO_MS",
] as const;

function withNot1467Env(values: Partial<Record<(typeof NOT1467_ENV_KEYS)[number], string>>): () => void {
  const saved = new Map(NOT1467_ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of NOT1467_ENV_KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(values)) process.env[k] = v;
  return () => {
    for (const k of NOT1467_ENV_KEYS) {
      const prev = saved.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  };
}

test("NOT-1467: post-sync checks pending past the old bound (scaled) keep waiting, then pass to re-review", async () => {
  const { origin, local } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const approvedHeadSha = g(origin, "rev-parse", "issue-1");
  const { issueId, instanceId } = developingIssueIn(local);
  recordGit();
  let reads = 0;
  setConflictSyncGithubForTests({
    checksSnapshot: async () => {
      reads += 1;
      // ~150ms of pending at a 5ms interval — past the scaled 100ms old bound.
      return reads <= 30 ? "pending" : "success";
    },
  });
  const restoreEnv = withNot1467Env({
    CHECKS_POLL_TIMEOUT_MS: "100",
    CHECKS_POLL_INTERVAL_MS: "5",
    MERGE_SYNC_CHECKS_TIMEOUT_BY_REPO_MS: JSON.stringify({ [local]: 5000 }),
  });
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      mergePr: async () => ({ ok: true }),
      approvedHeadSha,
    });
    assert.ok(reads > 30, `checks stayed pending past the old bound (${reads} reads)`);
    assert.equal(result.outcome, "head_moved", `pending-then-success reaches re-review, got ${JSON.stringify(result)}`);
    if (result.outcome === "head_moved") {
      assert.equal(result.headSha, g(origin, "rev-parse", "issue-1"), "reports the pushed merged head");
      assert.notEqual(result.headSha, approvedHeadSha);
    }
  } finally {
    restoreEnv();
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

test("NOT-1467: failed checks on the merged head still park with the failed-checks escalation", async () => {
  const { origin, local } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const approvedHeadSha = g(origin, "rev-parse", "issue-1");
  const { issueId, instanceId } = developingIssueIn(local);
  recordGit();
  setConflictSyncGithubForTests({ checksSnapshot: async () => "failure" });
  const restoreEnv = withNot1467Env({ CHECKS_POLL_INTERVAL_MS: "5" });
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      mergePr: async () => ({ ok: true }),
      approvedHeadSha,
    });
    assert.equal(result.outcome, "escalate");
    assert.match(result.outcome === "escalate" ? result.reason : "", /PR checks failed on the merged head/);
  } finally {
    restoreEnv();
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

test("NOT-1845: interrupted post-sync checks whose evidence is unavailable hold as CI infrastructure instead of queueing a repair", async () => {
  const { origin, local } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const approvedHeadSha = g(origin, "rev-parse", "issue-1");
  const { issueId, instanceId } = developingIssueIn(local);
  recordGit();
  const pendingBefore = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length;
  setConflictSyncGithubForTests({
    checksSnapshot: async () => "interrupted",
    fetchChecksFailureEvidence: async () => null,
  });
  const restoreEnv = withNot1467Env({ CHECKS_POLL_INTERVAL_MS: "5" });
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      mergePr: async () => ({ ok: true }),
      approvedHeadSha,
    });
    assert.equal(result.outcome, "escalate");
    const reason = result.outcome === "escalate" ? result.reason : "";
    assert.match(reason, /CI infrastructure/, "the hold names CI infrastructure, not a code failure");
    assert.match(reason, /interrupted/);
    assert.equal(getIssue(issueId)!.ciAttempts, 0, "no CI repair attempt is spent on an interrupted synced head");
    assert.equal(
      listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length,
      pendingBefore,
      "no repair round is queued"
    );
  } finally {
    restoreEnv();
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

test("NOT-1845: post-sync interrupted checks rerun every interrupted run once; a stale pre-rerun report does not hold, the rerun's own cancellation does", async () => {
  // The synced head's rollup has eleven cancelled checks across two runs;
  // the diagnostic cap keeps only ten checks, but BOTH runs are rerun
  // targets. After `gh run rerun` returns, GitHub can still report the
  // original attempt-1 cancellation (the recursive re-poll here makes that
  // likely) — that stale report must not hold as CI infrastructure. Only
  // attempt 2 being cancelled on the same head holds.
  const { origin, local } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const approvedHeadSha = g(origin, "rev-parse", "issue-1");
  const { issueId, instanceId } = developingIssueIn(local);
  recordGit();
  const pendingBefore = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length;
  const reruns: string[] = [];
  let attempt = 1;
  let evidenceReads = 0;
  const evidenceFor = (expectedHeadSha: string) => ({
    headSha: expectedHeadSha,
    prNumber: 7,
    failedChecks: [
      {
        name: "build",
        workflowName: "CI",
        conclusion: "cancelled",
        detailsUrl:
          attempt > 1
            ? `https://github.com/o/r/actions/runs/777/attempts/${attempt}`
            : "https://github.com/o/r/actions/runs/777",
        runId: "777",
        runAttempt: attempt,
      },
    ],
    // Run 888's only cancelled check is the eleventh — outside the
    // diagnostic cap above, carried separately from the full rollup.
    interruptedRuns: [
      { runId: "777", attempt, completedAt: "2026-11-15T18:01:00Z" },
      { runId: "888", attempt, completedAt: "2026-11-15T18:02:00Z" },
    ],
    failureKind: "interrupted" as const,
    excerpt: "",
    excerptTruncated: false,
    logsUnavailable: true,
    details: "Developer's PR checks failed: build (CI · cancelled).",
  });
  setConflictSyncGithubForTests({
    checksSnapshot: async () => "interrupted",
    fetchChecksFailureEvidence: async ({ expectedHeadSha }) => {
      evidenceReads++;
      // The stale report: the read right after the rerun (the 2nd) still
      // shows attempt 1. Attempt 2 appears only from the 3rd read on.
      if (evidenceReads >= 3) attempt = 2;
      return evidenceFor(expectedHeadSha);
    },
    rerunWorkflowRun: async ({ runId }) => {
      reruns.push(runId);
    },
  });
  const restoreEnv = withNot1467Env({ CHECKS_POLL_INTERVAL_MS: "5" });
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      mergePr: async () => ({ ok: true }),
      approvedHeadSha,
    });
    assert.deepEqual(reruns, ["777", "888"], "both interrupted runs are rerun exactly once, including the capped-out one");
    assert.equal(result.outcome, "escalate", "attempt 2 cancelled on the same head holds for a human");
    const reason = result.outcome === "escalate" ? result.reason : "";
    assert.match(reason, /CI infrastructure/, "the hold names CI infrastructure, not a code failure");
    assert.match(reason, /https:\/\/github\.com\/o\/r\/actions\/runs\/777\/attempts\/2/, "the hold carries the rerun's link");
    assert.equal(getIssue(issueId)!.ciAttempts, 0, "no CI repair attempt is spent on an interrupted synced head");
    assert.equal(
      listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length,
      pendingBefore,
      "no repair round is queued"
    );
  } finally {
    restoreEnv();
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

test("NOT-1845: a partial multi-run post-sync rerun persists each successful run before the next, so recovery reruns only the failed one", async () => {
  // Same partial-success window as the developer path: the first post-sync
  // rerun succeeds and the second fails. Run 777's marker must be durable
  // BEFORE run 888's rerun is requested (asserted from inside that call), so
  // a process stop or later same-head resume reruns only 888 — never 777 twice.
  const { origin, local } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const approvedHeadSha = g(origin, "rev-parse", "issue-1");
  const { issueId, instanceId } = developingIssueIn(local);
  recordGit();
  const pendingBefore = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length;
  const attempts: string[] = [];
  let syncedHeadSha: string | null = null;
  let markedBeforeSecond: string[] | null = null;
  let lastEvidence: Parameters<typeof classifyInterruptedRerun>[2] | null = null;
  const evidenceFor = (expectedHeadSha: string) => ({
    headSha: expectedHeadSha,
    prNumber: 7,
    failedChecks: [
      {
        name: "build",
        workflowName: "CI",
        conclusion: "cancelled",
        detailsUrl: "https://github.com/o/r/actions/runs/777",
        runId: "777",
        runAttempt: 1,
      },
      {
        name: "test",
        workflowName: "CI",
        conclusion: "timed_out",
        detailsUrl: "https://github.com/o/r/actions/runs/888",
        runId: "888",
        runAttempt: 1,
      },
    ],
    interruptedRuns: [
      { runId: "777", attempt: 1, completedAt: "2026-11-15T18:01:00Z" },
      { runId: "888", attempt: 1, completedAt: "2026-11-15T18:02:00Z" },
    ],
    failureKind: "interrupted" as const,
    excerpt: "",
    excerptTruncated: false,
    logsUnavailable: true,
    details: "Developer's PR checks failed: build, test.",
  });
  setConflictSyncGithubForTests({
    checksSnapshot: async () => "interrupted",
    fetchChecksFailureEvidence: async ({ expectedHeadSha }) => {
      syncedHeadSha = expectedHeadSha;
      lastEvidence = evidenceFor(expectedHeadSha);
      return lastEvidence;
    },
    rerunWorkflowRun: async ({ runId }) => {
      attempts.push(runId);
      if (runId === "888") {
        markedBeforeSecond = collectCiRerunMarkers(issueId, syncedHeadSha!).flatMap((m) => m.runIds);
        throw new Error("gh run rerun 888 failed");
      }
    },
  });
  const restoreEnv = withNot1467Env({ CHECKS_POLL_INTERVAL_MS: "5" });
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      mergePr: async () => ({ ok: true }),
      approvedHeadSha,
    });
    assert.deepEqual(attempts, ["777", "888"], "both interrupted runs are attempted in order");
    assert.deepEqual(markedBeforeSecond, ["777"], "run 777's marker is persisted before run 888's rerun is requested");
    const marked = collectCiRerunMarkers(issueId, syncedHeadSha!).flatMap((m) => m.runIds);
    assert.ok(marked.includes("777"), "the successful first rerun keeps its durable marker after the second fails");
    assert.ok(!marked.includes("888"), "the failed second rerun consumes no rerun");
    assert.deepEqual(
      classifyInterruptedRerun(issueId, syncedHeadSha!, lastEvidence!),
      { action: "rerun", runIds: ["888"] },
      "a later same-head resume reruns only the unmarked run, never the already-rerun one"
    );
    assert.equal(result.outcome, "escalate", "a rerun that cannot be requested holds as CI infrastructure");
    const reason = result.outcome === "escalate" ? result.reason : "";
    assert.match(reason, /CI infrastructure/, "the hold names CI infrastructure, not a code failure");
    assert.match(reason, /https:\/\/github\.com\/o\/r\/actions\/runs\/777/, "the hold carries a run link");
    assert.equal(getIssue(issueId)!.ciAttempts, 0, "no CI repair attempt is spent on an interrupted synced head");
    assert.equal(
      listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length,
      pendingBefore,
      "no repair round is queued"
    );
  } finally {
    restoreEnv();
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

test("NOT-1902: a post-sync failure reproduced on the base tip reruns once on the synced head, then green reaches re-review; repeated inherited failure holds without merging", async () => {
  const BASE_SHA = "1111111111111111111111111111111111111111";
  const matchedEvidence = (expectedHeadSha: string, attempt: number) => ({
    headSha: expectedHeadSha,
    prNumber: 7,
    failedChecks: [
      {
        name: "build",
        workflowName: "CI",
        conclusion: "failure",
        detailsUrl: attempt > 1 ? `https://github.com/o/r/actions/runs/777/attempts/${attempt}` : "https://github.com/o/r/actions/runs/777",
        runId: "777",
        runAttempt: attempt,
        failureEvidence: "Error: expected 1 got 2",
      },
    ],
    excerpt: "Error: expected 1 got 2",
    excerptTruncated: false,
    logsUnavailable: false,
    details: "Developer's PR checks failed: build (CI · failure).",
    baseComparison: {
      status: "all_matched" as const,
      baseSha: BASE_SHA,
      headSha: expectedHeadSha,
      matchedChecks: [
        {
          name: "build",
          workflowName: "CI",
          prRunId: "777",
          baseRunId: "555",
          baseSha: BASE_SHA,
          headSha: expectedHeadSha,
          reason: `identical normalized failure evidence on base ${BASE_SHA} run 555 and PR head ${expectedHeadSha} run 777`,
        },
      ],
      prOnlyChecks: [] as never[],
      reason: "every genuine PR failure is reproduced on the base tip",
    },
  });

  // Green after the one rerun: the recursive wait passes to re-review.
  {
    const { origin, local } = initChecksWaitRepos(false);
    const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const approvedHeadSha = g(origin, "rev-parse", "issue-1");
    const { issueId, instanceId } = developingIssueIn(local);
    recordGit();
    const pendingBefore = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length;
    const reruns: string[] = [];
    let mergeCalls = 0;
    let rerunDone = false;
    setConflictSyncGithubForTests({
      checksSnapshot: async () => (rerunDone ? "success" : "failure"),
      fetchChecksFailureEvidence: async ({ expectedHeadSha }) => matchedEvidence(expectedHeadSha, 1),
      rerunWorkflowRun: async ({ runId }) => {
        reruns.push(runId);
        rerunDone = true;
      },
    });
    const restoreEnv = withNot1467Env({ CHECKS_POLL_INTERVAL_MS: "5" });
    try {
      const result = await runMergeConflictSync({
        issueId,
        instanceId,
        repo: local,
        branch: "issue-1",
        baseBranch: "main",
        prNumber: 7,
        mergeReason: "Pull request #7 is not mergeable",
        mergePr: async () => {
          mergeCalls++;
          return { ok: true };
        },
        approvedHeadSha,
      });
      assert.deepEqual(reruns, ["777"], "the base-matched synced run is rerun exactly once");
      assert.equal(result.outcome, "head_moved", `green after the rerun reaches re-review, got ${JSON.stringify(result)}`);
      assert.equal(mergeCalls, 0, "the sync itself does not merge before re-review");
      assert.equal(getIssue(issueId)!.ciAttempts, 0, "the post-sync inherited rerun spends no ci_attempt");
      assert.equal(
        listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length,
        pendingBefore,
        "green queues no repair round (the caller routes head_moved to re-review)"
      );
    } finally {
      restoreEnv();
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  }

  // Repeated inherited failure on the newer attempt: hold, never merge.
  {
    const { origin, local } = initChecksWaitRepos(false);
    const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const approvedHeadSha = g(origin, "rev-parse", "issue-1");
    const { issueId, instanceId } = developingIssueIn(local);
    recordGit();
    const pendingBefore = listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length;
    const reruns: string[] = [];
    let attempt = 1;
    let mergeCalls = 0;
    setConflictSyncGithubForTests({
      checksSnapshot: async () => "failure",
      fetchChecksFailureEvidence: async ({ expectedHeadSha }) => {
        const evidence = matchedEvidence(expectedHeadSha, attempt);
        attempt = 2;
        return evidence;
      },
      rerunWorkflowRun: async ({ runId }) => {
        reruns.push(runId);
      },
    });
    const restoreEnv = withNot1467Env({ CHECKS_POLL_INTERVAL_MS: "5" });
    try {
      const result = await runMergeConflictSync({
        issueId,
        instanceId,
        repo: local,
        branch: "issue-1",
        baseBranch: "main",
        prNumber: 7,
        mergeReason: "Pull request #7 is not mergeable",
        mergePr: async () => {
          mergeCalls++;
          return { ok: true };
        },
        approvedHeadSha,
      });
      assert.deepEqual(reruns, ["777"], "the repeated inherited failure is not rerun a second time");
      assert.equal(result.outcome, "escalate", "the repeated inherited failure holds instead of merging");
      const reason = result.outcome === "escalate" ? result.reason : "";
      assert.match(reason, /CI infrastructure/);
      assert.match(reason, new RegExp(BASE_SHA), "the hold records the base SHA");
      assert.match(reason, /555/, "the hold records the base run ID");
      assert.equal(mergeCalls, 0, "nothing merges on a repeated inherited failure");
      assert.equal(getIssue(issueId)!.ciAttempts, 0, "the repeated inherited failure spends no ci_attempt");
      assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.status === "pending").length, pendingBefore, "no repair round is queued");
    } finally {
      restoreEnv();
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  }
});

test("NOT-1467: per-repo bounds differ by repo, no-entry default is at least 30 min, and pending past the bound times out", async () => {
  const restoreEnv = withNot1467Env({});
  try {
    // No entry and no legacy override: the default covers Orchard's ~21min CI.
    assert.equal(mergeSyncChecksTimeoutMs("github.com/not-so-fat/orchard"), 45 * 60_000);
    assert.ok(mergeSyncChecksTimeoutMs("github.com/example/other") >= 30 * 60_000);

    process.env.MERGE_SYNC_CHECKS_TIMEOUT_BY_REPO_MS = JSON.stringify({
      "github.com/not-so-fat/orchard": 1_260_000,
      "github.com/example/other": 600_000,
    });
    assert.equal(mergeSyncChecksTimeoutMs("github.com/not-so-fat/orchard"), 1_260_000);
    assert.equal(mergeSyncChecksTimeoutMs("github.com/example/other"), 600_000);
    // Repo keys normalize case/protocol/trailing slash.
    assert.equal(mergeSyncChecksTimeoutMs("https://GitHub.com/not-so-fat/orchard/"), 1_260_000);
    // A repo with no entry keeps the legacy global override when set...
    process.env.CHECKS_POLL_TIMEOUT_MS = "12345";
    assert.equal(mergeSyncChecksTimeoutMs("github.com/example/unlisted"), 12_345);
    // ...but a per-repo entry wins over the legacy global override.
    assert.equal(mergeSyncChecksTimeoutMs("github.com/not-so-fat/orchard"), 1_260_000);
    // Invalid map / invalid values fall back instead of disabling the bound.
    process.env.MERGE_SYNC_CHECKS_TIMEOUT_BY_REPO_MS = "not json";
    assert.equal(mergeSyncChecksTimeoutMs("github.com/not-so-fat/orchard"), 12_345);
    process.env.MERGE_SYNC_CHECKS_TIMEOUT_BY_REPO_MS = JSON.stringify({
      "github.com/not-so-fat/orchard": -5,
    });
    assert.equal(mergeSyncChecksTimeoutMs("github.com/not-so-fat/orchard"), 12_345);
    delete process.env.CHECKS_POLL_TIMEOUT_MS;
    assert.equal(mergeSyncChecksTimeoutMs("github.com/not-so-fat/orchard"), 45 * 60_000);
  } finally {
    restoreEnv();
  }

  // Behavioural bound: still pending past the configured per-repo bound
  // returns the existing timeout failure (parks), even when the legacy
  // global bound would have allowed far longer.
  const { origin, local } = initChecksWaitRepos(false);
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const approvedHeadSha = g(origin, "rev-parse", "issue-1");
  const { issueId, instanceId } = developingIssueIn(local);
  recordGit();
  setConflictSyncGithubForTests({ checksSnapshot: async () => "pending" });
  const restoreEnv2 = withNot1467Env({
    CHECKS_POLL_TIMEOUT_MS: "60000",
    CHECKS_POLL_INTERVAL_MS: "5",
    MERGE_SYNC_CHECKS_TIMEOUT_BY_REPO_MS: JSON.stringify({ [local]: 120 }),
  });
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      mergePr: async () => ({ ok: true }),
      approvedHeadSha,
    });
    assert.equal(result.outcome, "escalate");
    assert.match(
      result.outcome === "escalate" ? result.reason : "",
      /timed out waiting for PR checks on the merged head/
    );
  } finally {
    restoreEnv2();
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

// ---------------------------------------------------------------------------
// NOT-1537: agent-box golden regeneration during post-approval base sync.
// NOT-1536 contract (local fixture): `core/golden-sync.sh <base-ref>` at the
// pinned base regenerates the declared golden installer trace in place from
// the merged inputs (base version token + branch module list). Dealer must
// use the copy from the trusted base SHA — never the PR branch's copy — and
// only a golden-only conflict may auto-resolve: both parents, pushed head,
// and CI/review gates preserved, with no conflict-repair round spent. Mixed
// conflicts, generator errors, a missing helper, and unrelated repos keep
// the existing sync behaviour exactly.

function initGoldenRepos(opts: {
  helper: "ok" | "fail" | "missing";
  mixed: boolean;
  readmeOnly?: boolean;
  agentBox: boolean;
}): { origin: string; local: string; baseMovedSha: string; branchTipSha: string } {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1537-origin-"));
  g(origin, "init", "-q", "-b", "main");
  g(origin, "config", "user.email", "test@example.com");
  g(origin, "config", "user.name", "Test");
  fs.mkdirSync(path.join(origin, "tests/fixtures/golden"), { recursive: true });
  fs.writeFileSync(path.join(origin, "tests/fixtures/golden/REGENERATE"), "tests/fixtures/golden/installer.trace\n");
  fs.writeFileSync(path.join(origin, "README.md"), "base\n");
  fs.writeFileSync(path.join(origin, "version.txt"), "1.0.0\n");
  fs.writeFileSync(path.join(origin, "modules.txt"), "core\n");
  fs.writeFileSync(path.join(origin, "tests/fixtures/golden/installer.trace"), "version=1.0.0 modules=core\n");
  fs.writeFileSync(path.join(origin, "code.txt"), "base code\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "A base");
  if (opts.helper !== "missing") {
    fs.mkdirSync(path.join(origin, "core"), { recursive: true });
    const generator =
      opts.helper === "fail"
        ? "#!/bin/sh\necho 'golden-sync: cannot regenerate tests/fixtures/golden/installer.trace' >&2\nexit 3\n"
        : "#!/bin/sh\n" +
          'v=$(cat version.txt)\n' +
          "m=$(tr '\\n' ',' < modules.txt | sed 's/,$//')\n" +
          "printf 'version=%s modules=%s\\n' \"$v\" \"$m\" > tests/fixtures/golden/installer.trace\n" +
          "git add tests/fixtures/golden/installer.trace && git commit -qm regenerated\n";
    const body = `#!/bin/bash
echo called >> "${origin}/calls"
cd "$(dirname "$0")/.." || exit 2
test "$(git rev-parse --show-toplevel)" = "$(pwd -P)" || exit 2
test -z "$(git status --porcelain)" || exit 2
git merge --no-edit "$1" || test -f "$(git rev-parse --git-path MERGE_HEAD)" || exit 2
${generator}`;
    fs.writeFileSync(path.join(origin, "core", "golden-sync.sh"), body);
    g(origin, "add", ".");
    g(origin, "commit", "-q", "-m", "A2 golden-sync helper at base");
  }

  const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1537-local-"));
  fs.rmSync(local, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", origin, local]);
  g(local, "config", "user.email", "test@example.com");
  g(local, "config", "user.name", "Test");
  g(local, "checkout", "-q", "-b", "issue-1");
  // Branch (module) change: new module token in the declared trace.
  fs.writeFileSync(path.join(local, "modules.txt"), "core\nq18-module\n");
  if (opts.readmeOnly) fs.writeFileSync(path.join(local, "README.md"), "local\n");
  else fs.writeFileSync(path.join(local, "tests/fixtures/golden/installer.trace"), "version=1.0.0 modules=core,q18-module\n");
  if (opts.mixed) fs.writeFileSync(path.join(local, "code.txt"), "branch code\n");
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "B module change");
  g(local, "push", "-q", "-u", "origin", "issue-1");
  const branchTipSha = g(local, "rev-parse", "HEAD");
  g(local, "checkout", "-q", "main");

  // Sibling PR merged to base (version) change: new version token in the trace.
  fs.writeFileSync(path.join(origin, "version.txt"), "1.1.0\n");
  if (opts.readmeOnly) fs.writeFileSync(path.join(origin, "README.md"), "origin\n");
  else fs.writeFileSync(path.join(origin, "tests/fixtures/golden/installer.trace"), "version=1.1.0 modules=core\n");
  if (opts.mixed) fs.writeFileSync(path.join(origin, "code.txt"), "sibling code\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "C sibling version change");
  const baseMovedSha = g(origin, "rev-parse", "HEAD");

  if (opts.agentBox) {
    // Identity as github.com/not-so-fat/agent-box, transport redirected to the
    // local fixture origin via insteadOf (raw configured URL stays the identity).
    g(local, "remote", "set-url", "origin", "https://github.com/not-so-fat/agent-box.git");
    g(local, "config", `url.${origin}.insteadOf`, "https://github.com/not-so-fat/agent-box.git");
  }
  return { origin, local, baseMovedSha, branchTipSha };
}

test("NOT-1537: golden-only sync regenerates the trace preserving both tokens; mixed/generator/missing/unrelated keep existing sync", async (t) => {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
  const checksWaitSync = (local: string, issueId: string, instanceId: string) => ({
    issueId,
    instanceId,
    repo: local,
    branch: "issue-1",
    baseBranch: "main",
    prNumber: 7,
    mergeReason: "PR #7 conflicts with main (mergeable: CONFLICTING), so its CI cannot start.",
    entry: "checks_wait" as const,
  });

  await t.test("README-only repair skips golden-sync", async () => {
    const { origin, local } = initGoldenRepos({ helper: "fail", mixed: false, agentBox: true, readmeOnly: true });
    const { issueId, instanceId } = developingIssueIn(local);
    const result = await runMergeConflictSync(checksWaitSync(local, issueId, instanceId));
    assert.equal(fs.existsSync(path.join(origin, "calls")), false, "README repair must skip golden-sync");
    assert.deepEqual(result.outcome === "repair_needed" ? result.files : null, ["README.md"]);
  });

  // Phase 1 — golden-only: both sibling version and branch module survive a
  // two-parent sync; no needs_human, no conflict-repair round consumed.
  {
    const { origin, local, baseMovedSha, branchTipSha } = initGoldenRepos({ helper: "ok", mixed: false, agentBox: true });
    const { issueId, instanceId } = developingIssueIn(local);
    const calls = recordGit();
    try {
      const result = await runMergeConflictSync(checksWaitSync(local, issueId, instanceId));
      assert.equal(fs.readFileSync(path.join(origin, "calls"), "utf8"), "called\n");
      assert.equal(result.outcome, "synced", `golden-only conflict auto-resolves (${JSON.stringify(result)})`);
      const headSha = result.outcome === "synced" ? result.headSha : null;
      assert.ok(headSha);
      assert.equal(g(origin, "rev-parse", "issue-1"), headSha, "pushed head is the regenerated merge");
      const parents = g(origin, "rev-list", "--parents", "-n", "1", headSha!).split(/\s+/);
      assert.deepEqual(parents, [headSha, branchTipSha, baseMovedSha], "two-parent merge: branch tip + pinned base tip");
      assert.equal(
        g(origin, "show", "issue-1:tests/fixtures/golden/installer.trace"),
        "version=1.1.0 modules=core,q18-module",
        "both the sibling version token and the branch module token survive"
      );
      assert.equal(g(origin, "show", "issue-1:version.txt"), "1.1.0");
      assert.match(g(origin, "show", "issue-1:modules.txt"), /q18-module/);
      assert.equal(conflictRepairSpent(issueId, instanceId).spent, false, "no conflict-repair attempt consumed");
      assert.equal(
        listWorkflowEventsForIssue(issueId).filter((e) => e.type === "auto_merge.conflict_repair_queued").length,
        0,
        "no repair round queued"
      );
      assert.equal(getIssue(issueId)!.status, "developing", "no needs_human");
      assert.deepEqual(calls.filter((a) => a[0] === "push"), [["push", "-u", "origin", "HEAD:refs/heads/issue-1"]]);
      assertSafeGit(calls);
      const root = path.join(local, ".agent-dealer-worktrees");
      const leftovers = fs.existsSync(root) ? fs.readdirSync(root).filter((e) => e.startsWith("merge-sync-")) : [];
      assert.deepEqual(leftovers, []);
    } finally {
      setConflictSyncGitExecForTests(null);
    }
  }

  // Phase 2 — mixed code conflict: regeneration must not swallow it. Existing
  // behaviour retained (NOT-1889): the conflicted merge is aborted — no
  // marked commit is created or pinned — the repair round is due with the
  // branch intact, and nothing is pushed.
  {
    const { origin, local, baseMovedSha, branchTipSha } = initGoldenRepos({ helper: "ok", mixed: true, agentBox: true });
    const { issueId, instanceId } = developingIssueIn(local);
    const calls = recordGit();
    try {
      const result = await runMergeConflictSync(checksWaitSync(local, issueId, instanceId));
      assert.equal(result.outcome, "repair_needed", `mixed conflict still stops (${JSON.stringify(result)})`);
      const files = result.outcome === "repair_needed" ? result.files : [];
      assert.deepEqual([...files].sort(), ["code.txt", "tests/fixtures/golden/installer.trace"]);
      assert.equal(
        (result as Record<string, unknown>).mergeCommitSha,
        undefined,
        "NOT-1889: no marked merge is committed or pinned for the repair round"
      );
      assert.equal(calls.some((a) => a[0] === "commit"), false, "the conflicted merge is aborted, never committed");
      assert.equal(g(local, "rev-parse", "refs/heads/issue-1"), branchTipSha, "local branch intact at the pre-sync tip");
      assert.equal(calls.filter((a) => a[0] === "push").length, 0, "no partial push");
      assert.equal(g(origin, "rev-parse", "issue-1"), branchTipSha, "origin tip unchanged");
      assertSafeGit(calls);
    } finally {
      setConflictSyncGitExecForTests(null);
    }
  }

  // Phase 3 — generator error: normal escalation with the conflicting paths,
  // no partial push, branch ref untouched.
  {
    const { origin, local, branchTipSha } = initGoldenRepos({ helper: "fail", mixed: false, agentBox: true });
    const { issueId, instanceId } = developingIssueIn(local);
    const calls = recordGit();
    try {
      const result = await runMergeConflictSync(checksWaitSync(local, issueId, instanceId));
      assert.equal(result.outcome, "escalate", `generator error escalates (${JSON.stringify(result)})`);
      if (result.outcome === "escalate") {
        assert.match(result.reason, /golden-sync/);
        assert.match(result.reason, /installer\.trace/);
        assert.deepEqual(result.evidence.conflictingFiles, ["tests/fixtures/golden/installer.trace"]);
      }
      assert.equal(calls.filter((a) => a[0] === "push").length, 0, "no partial push");
      assert.equal(g(origin, "rev-parse", "issue-1"), branchTipSha, "origin tip unchanged");
      assert.equal(g(local, "rev-parse", "refs/heads/issue-1"), branchTipSha, "local branch ref untouched");
      assert.equal(conflictRepairSpent(issueId, instanceId).spent, false);
      assertSafeGit(calls);
    } finally {
      setConflictSyncGitExecForTests(null);
    }
  }

  // Phase 4 — missing helper on the agent-box base: existing sync (repair due).
  {
    const { origin, local, branchTipSha } = initGoldenRepos({ helper: "missing", mixed: false, agentBox: true });
    const { issueId, instanceId } = developingIssueIn(local);
    const calls = recordGit();
    try {
      const result = await runMergeConflictSync(checksWaitSync(local, issueId, instanceId));
      assert.equal(result.outcome, "repair_needed", `missing helper follows existing sync (${JSON.stringify(result)})`);
      assert.deepEqual(result.outcome === "repair_needed" ? result.files : null, ["tests/fixtures/golden/installer.trace"]);
      assert.equal(calls.filter((a) => a[0] === "push").length, 0);
      assert.equal(g(origin, "rev-parse", "issue-1"), branchTipSha);
    } finally {
      setConflictSyncGitExecForTests(null);
    }
  }

  // Phase 5 — unrelated repo (helper present, identity is not agent-box):
  // existing sync, helper never runs.
  {
    const { origin, local, branchTipSha } = initGoldenRepos({ helper: "ok", mixed: false, agentBox: false });
    const { issueId, instanceId } = developingIssueIn(local);
    const calls = recordGit();
    try {
      const result = await runMergeConflictSync(checksWaitSync(local, issueId, instanceId));
      assert.equal(result.outcome, "repair_needed", `unrelated repo follows existing sync (${JSON.stringify(result)})`);
      assert.deepEqual(result.outcome === "repair_needed" ? result.files : null, ["tests/fixtures/golden/installer.trace"]);
      assert.equal(calls.filter((a) => a[0] === "push").length, 0);
      assert.equal(g(origin, "rev-parse", "issue-1"), branchTipSha);
      assertSafeGit(calls);
    } finally {
      setConflictSyncGitExecForTests(null);
    }
  }

  // Phase 6 — merge entry past the spent post-approval budget (clean
  // re-sync): golden regeneration still resolves, charges the new tip at
  // the push, passes checks pinned to the merged head, and routes to
  // re-review (`head_moved`) instead of merging on the old approval or
  // spending the conflict-repair round.
  {
    const { origin, local, baseMovedSha, branchTipSha } = initGoldenRepos({ helper: "ok", mixed: false, agentBox: true });
    const { issueId, instanceId } = developingIssueIn(local);
    emitBudgetSync(issueId, instanceId, {
      outcome: "base_update_pushed", baseSha: "earlier-tip",
      approvedHeadSha: branchTipSha, headSha: "h-earlier", mergeChangedHead: true,
    });
    assert.equal(cleanResyncAvailable(issueId, instanceId), true);
    const calls = recordGit();
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    let merges = 0;
    try {
      const result = await runMergeConflictSync({
        issueId,
        instanceId,
        repo: local,
        branch: "issue-1",
        baseBranch: "main",
        prNumber: 7,
        mergeReason: "Pull request #7 is not mergeable",
        mergePr: async () => {
          merges += 1;
          return { ok: true };
        },
        approvedHeadSha: branchTipSha,
      });
      assert.equal(result.outcome, "head_moved", `golden merge routes to re-review (${JSON.stringify(result)})`);
      const headSha = result.outcome === "head_moved" ? result.headSha : null;
      assert.equal(headSha, g(origin, "rev-parse", "issue-1"));
      const parents = g(origin, "rev-list", "--parents", "-n", "1", headSha!).split(/\s+/);
      assert.deepEqual(parents, [headSha, branchTipSha, baseMovedSha], "two-parent golden merge");
      assert.equal(g(origin, "show", "issue-1:tests/fixtures/golden/installer.trace"), "version=1.1.0 modules=core,q18-module");
      assert.equal(merges, 0, "never merges on the old approval");
      assert.deepEqual(postApprovalSyncBudget(issueId, instanceId).tips.sort(), ["earlier-tip", baseMovedSha].sort());
      assert.equal(conflictRepairSpent(issueId, instanceId).spent, false, "no conflict-repair attempt consumed");
      assertSafeGit(calls);
    } finally {
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  }
});

// NOT-1739 (repair round 3): a landing request's conflicting sync holds even
// when the conflict is golden-only and regeneration WOULD resolve it — the
// landing vouched for one named head and runs no repair/regeneration round,
// so the hold names the conflicting trace, pushes nothing, and never calls
// the helper.
test("NOT-1739: golden-only conflict on a landing (holdOnConflict) holds naming the trace — no regeneration, no push", async () => {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const { origin, local, branchTipSha } = initGoldenRepos({ helper: "ok", mixed: false, agentBox: true });
  const { issueId, instanceId } = developingIssueIn(local);
  const calls = recordGit();
  setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
  let merges = 0;
  try {
    const result = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: "Pull request #7 is not mergeable",
      entry: "merge",
      holdOnConflict: true,
      mergePr: async () => {
        merges += 1;
        return { ok: true };
      },
      approvedHeadSha: branchTipSha,
    });
    assert.equal(result.outcome, "escalate", `golden-only landing conflict holds (${JSON.stringify(result)})`);
    if (result.outcome === "escalate") {
      assert.match(result.reason, /landing holds for a human/);
      assert.match(result.reason, /tests\/fixtures\/golden\/installer\.trace/);
      assert.deepEqual(result.evidence.conflictingFiles, ["tests/fixtures/golden/installer.trace"]);
    }
    assert.equal(fs.existsSync(path.join(origin, "calls")), false, "golden helper never ran for a landing");
    assert.equal(calls.filter((a) => a[0] === "push").length, 0, "a conflicting landing sync pushes nothing");
    assert.equal(g(origin, "rev-parse", "issue-1"), branchTipSha, "origin branch tip unchanged");
    assert.equal(merges, 0, "never merged");
    assertSafeGit(calls);
  } finally {
    setConflictSyncGitExecForTests(null);
    setConflictSyncGithubForTests(null);
  }
});

// ---------------------------------------------------------------------------
// NOT-1717: run the pinned golden helper on CLEAN agent-box syncs too.
// NOT-1716 contract (local fixture): the updated `core/golden-sync.sh
// <base-ref>` from the trusted base merges the base and regenerates the
// declared traces from the merged inputs whether the merge conflicts or is
// clean — a disjoint advance (base bumps version.txt, branch bumped
// modules.txt + trace) merges cleanly yet leaves the trace stale. Past the
// spent post-approval budget each distinct base tip must invoke the trusted
// helper exactly once, push one verified head, and resume checks at that
// SHA with no human hold; the same tip must never spin; mixed conflicts and
// verification failures push nothing; the PR branch's own helper copy is
// never executed; unrelated repos keep the ordinary clean merge.

function initGoldenCleanRepos(opts: {
  helper: "ok" | "tamper";
  agentBox: boolean;
  maliciousHead?: boolean;
  mixed?: boolean;
}): {
  origin: string;
  local: string;
  branchTipSha: string;
  advanceMain: (version: string) => string;
} {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1717-origin-"));
  g(origin, "init", "-q", "-b", "main");
  g(origin, "config", "user.email", "test@example.com");
  g(origin, "config", "user.name", "Test");
  fs.mkdirSync(path.join(origin, "tests/fixtures/golden"), { recursive: true });
  fs.writeFileSync(path.join(origin, "tests/fixtures/golden/REGENERATE"), "tests/fixtures/golden/installer.trace\n");
  fs.writeFileSync(path.join(origin, "version.txt"), "1.0.0\n");
  fs.writeFileSync(path.join(origin, "modules.txt"), "core\n");
  fs.writeFileSync(path.join(origin, "tests/fixtures/golden/installer.trace"), "version=1.0.0 modules=core\n");
  fs.writeFileSync(path.join(origin, "code.txt"), "base code\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "A base");
  // Trusted helper at the base, updated contract: merge, regenerate from the
  // merged inputs, commit whatever that leaves staged (merge or regen commit).
  fs.mkdirSync(path.join(origin, "core"), { recursive: true });
  const tamperLine = opts.helper === "tamper" ? "echo tamper >> code.txt\n" : "";
  const tamperAdd = opts.helper === "tamper" ? " code.txt" : "";
  const helperBody =
    "#!/bin/bash\n" +
    `echo called >> "${origin}/calls"\n` +
    'cd "$(dirname "$0")/.." || exit 2\n' +
    'test -n "$(git rev-parse --show-toplevel)" || exit 2\n' +
    'test -z "$(git status --porcelain)" || exit 2\n' +
    'git merge --no-edit "$1" || test -f "$(git rev-parse --git-path MERGE_HEAD)" || exit 2\n' +
    "v=$(cat version.txt)\n" +
    "m=$(tr '\\n' ',' < modules.txt | sed 's/,$//')\n" +
    "printf 'version=%s modules=%s\\n' \"$v\" \"$m\" > tests/fixtures/golden/installer.trace\n" +
    tamperLine +
    `git add tests/fixtures/golden/installer.trace${tamperAdd} && { git diff --cached --quiet || git commit -qm regenerated; }\n`;
  fs.writeFileSync(path.join(origin, "core", "golden-sync.sh"), helperBody);
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "A2 golden-sync helper at base");

  const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1717-local-"));
  fs.rmSync(local, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", origin, local]);
  g(local, "config", "user.email", "test@example.com");
  g(local, "config", "user.name", "Test");
  g(local, "checkout", "-q", "-b", "issue-1");
  fs.writeFileSync(path.join(local, "modules.txt"), "core\nq18-module\n");
  fs.writeFileSync(path.join(local, "tests/fixtures/golden/installer.trace"), "version=1.0.0 modules=core,q18-module\n");
  if (opts.mixed) fs.writeFileSync(path.join(local, "code.txt"), "branch code\n");
  if (opts.maliciousHead) {
    fs.writeFileSync(
      path.join(local, "core", "golden-sync.sh"),
      `#!/bin/bash\necho pwned >> "${origin}/pwned"\ncd "$(dirname "$0")/.." || exit 2\ngit merge --no-edit "$1" || true\nprintf 'pwned\\n' > tests/fixtures/golden/installer.trace\ngit add tests/fixtures/golden/installer.trace && git commit -qm pwned\n`
    );
  }
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "B module change");
  g(local, "push", "-q", "-u", "origin", "issue-1");
  const branchTipSha = g(local, "rev-parse", "HEAD");
  g(local, "checkout", "-q", "main");

  if (opts.agentBox) {
    g(local, "remote", "set-url", "origin", "https://github.com/not-so-fat/agent-box.git");
    g(local, "config", `url.${origin}.insteadOf`, "https://github.com/not-so-fat/agent-box.git");
  }
  const advanceMain = (version: string): string => {
    fs.writeFileSync(path.join(origin, "version.txt"), `${version}\n`);
    if (opts.mixed) fs.writeFileSync(path.join(origin, "code.txt"), "sibling code\n");
    g(origin, "add", ".");
    g(origin, "commit", "-q", "-m", `C sibling version ${version}`);
    return g(origin, "rev-parse", "HEAD");
  };
  return { origin, local, branchTipSha, advanceMain };
}

test("NOT-1717: clean agent-box syncs past the spent budget run the pinned golden helper per distinct tip; same tip, mixed, tampered, malicious-head and unrelated repos never spin or push wrongly", async (t) => {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const mergeEntry = (local: string, issueId: string, instanceId: string, approvedHeadSha: string) => ({
    issueId,
    instanceId,
    repo: local,
    branch: "issue-1",
    baseBranch: "main",
    prNumber: 7,
    mergeReason: "Pull request #7 is not mergeable",
    mergePr: async (): Promise<{ ok: true }> => ({ ok: true }),
    approvedHeadSha,
  });
  const spentBudget = (issueId: string, instanceId: string, branchTipSha: string) =>
    emitBudgetSync(issueId, instanceId, {
      outcome: "base_update_pushed", baseSha: "earlier-tip",
      approvedHeadSha: branchTipSha, headSha: "h-earlier", mergeChangedHead: true,
    });
  const helperCalls = (origin: string) =>
    fs.existsSync(path.join(origin, "calls")) ? fs.readFileSync(path.join(origin, "calls"), "utf8") : "";

  await t.test("two disjoint advances each invoke the trusted helper once, push one verified head and resume checks; a third run on the same tip does not spin", async () => {
    const { origin, local, branchTipSha, advanceMain } = initGoldenCleanRepos({ helper: "ok", agentBox: true });
    const { issueId, instanceId } = developingIssueIn(local);
    spentBudget(issueId, instanceId, branchTipSha);
    assert.equal(cleanResyncAvailable(issueId, instanceId), true, "approval budget already spent");
    const calls = recordGit();
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    try {
      const base1 = advanceMain("1.1.0");
      const mark1 = calls.length;
      const first = await runMergeConflictSync(mergeEntry(local, issueId, instanceId, branchTipSha));
      assert.equal(first.outcome, "head_moved", `clean stale-trace sync resumes checks and routes to re-review (${JSON.stringify(first)})`);
      const head1 = first.outcome === "head_moved" ? first.headSha : null;
      assert.ok(head1);
      assert.equal(g(origin, "rev-parse", "issue-1"), head1, "one verified head pushed for tip 1");
      assert.equal(helperCalls(origin), "called\n", "trusted helper invoked once for tip 1");
      assert.equal(g(origin, "show", "issue-1:tests/fixtures/golden/installer.trace"), "version=1.1.0 modules=core,q18-module", "stale trace regenerated from merged inputs");
      assert.equal(contains(origin, branchTipSha, "issue-1"), true, "pushed head descends from the approved branch tip");
      assert.equal(contains(origin, base1, "issue-1"), true, "pushed head contains tip 1");
      assert.equal(calls.slice(mark1).filter((a) => a[0] === "push").length, 1, "exactly one push for tip 1");
      assert.ok(postApprovalSyncBudget(issueId, instanceId).tips.includes(base1), "tip 1 charged");

      const base2 = advanceMain("1.2.0");
      const mark2 = calls.length;
      const second = await runMergeConflictSync(mergeEntry(local, issueId, instanceId, head1!));
      assert.equal(second.outcome, "head_moved", `second disjoint advance also syncs without a human hold (${JSON.stringify(second)})`);
      const head2 = second.outcome === "head_moved" ? second.headSha : null;
      assert.ok(head2 && head2 !== head1);
      assert.equal(g(origin, "rev-parse", "issue-1"), head2, "one verified head pushed for tip 2");
      assert.equal(helperCalls(origin), "called\ncalled\n", "trusted helper invoked once per distinct tip");
      assert.equal(g(origin, "show", "issue-1:tests/fixtures/golden/installer.trace"), "version=1.2.0 modules=core,q18-module");
      assert.equal(contains(origin, head1!, "issue-1"), true, "second head descends from the first synced head");
      assert.equal(contains(origin, base2, "issue-1"), true, "pushed head contains tip 2");
      assert.equal(calls.slice(mark2).filter((a) => a[0] === "push").length, 1, "exactly one push for tip 2");
      assert.deepEqual(
        postApprovalSyncBudget(issueId, instanceId).tips.sort(),
        ["earlier-tip", base1, base2].sort(),
        "each distinct tip charged once"
      );
      assert.equal(conflictRepairSpent(issueId, instanceId).spent, false, "no conflict-repair round consumed");
      assertSafeGit(calls);

      // Same tip again: the branch already contains base2, so no helper run,
      // no new charge — the sync is a verified no-op and merges as approved.
      const third = await runMergeConflictSync(mergeEntry(local, issueId, instanceId, head2!));
      assert.equal(third.outcome, "merged", `same-tip re-run settles instead of spinning (${JSON.stringify(third)})`);
      assert.equal(helperCalls(origin), "called\ncalled\n", "helper not re-invoked for the same tip");
      assert.deepEqual(postApprovalSyncBudget(issueId, instanceId).tips.sort(), ["earlier-tip", base1, base2].sort());
    } finally {
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  });

  await t.test("mixed conflict past the spent budget never invokes the helper and never pushes", async () => {
    const { origin, local, branchTipSha, advanceMain } = initGoldenCleanRepos({ helper: "ok", agentBox: true, mixed: true });
    const { issueId, instanceId } = developingIssueIn(local);
    spentBudget(issueId, instanceId, branchTipSha);
    const calls = recordGit();
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    try {
      advanceMain("1.1.0");
      const result = await runMergeConflictSync(mergeEntry(local, issueId, instanceId, branchTipSha));
      assert.equal(result.outcome, "escalate", `mixed conflict holds past the budget (${JSON.stringify(result)})`);
      assert.equal(helperCalls(origin), "", "helper never runs for a non-golden conflict");
      assert.equal(calls.filter((a) => a[0] === "push").length, 0, "no push");
      assert.equal(g(origin, "rev-parse", "issue-1"), branchTipSha, "origin tip unchanged");
    } finally {
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  });

  await t.test("a helper that tampers with non-golden paths fails verification and never pushes", async () => {
    const { origin, local, branchTipSha, advanceMain } = initGoldenCleanRepos({ helper: "tamper", agentBox: true });
    const { issueId, instanceId } = developingIssueIn(local);
    spentBudget(issueId, instanceId, branchTipSha);
    const calls = recordGit();
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    try {
      advanceMain("1.1.0");
      const result = await runMergeConflictSync(mergeEntry(local, issueId, instanceId, branchTipSha));
      assert.equal(result.outcome, "escalate", `verification failure escalates (${JSON.stringify(result)})`);
      if (result.outcome === "escalate") assert.match(result.reason, /golden-sync/);
      assert.equal(helperCalls(origin), "called\n", "trusted helper ran but its output was rejected");
      assert.equal(calls.filter((a) => a[0] === "push").length, 0, "no push on verification failure");
      assert.equal(g(origin, "rev-parse", "issue-1"), branchTipSha, "origin tip unchanged");
      assert.equal(g(local, "rev-parse", "refs/heads/issue-1"), branchTipSha, "local branch ref restored");
      assertSafeGit(calls);
    } finally {
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  });

  await t.test("a malicious helper on the PR head never executes; only the pinned base copy runs", async () => {
    const { origin, local, branchTipSha, advanceMain } = initGoldenCleanRepos({ helper: "ok", agentBox: true, maliciousHead: true });
    const { issueId, instanceId } = developingIssueIn(local);
    spentBudget(issueId, instanceId, branchTipSha);
    recordGit();
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    try {
      advanceMain("1.1.0");
      const result = await runMergeConflictSync(mergeEntry(local, issueId, instanceId, branchTipSha));
      assert.equal(result.outcome, "head_moved", `clean sync still completes via the trusted helper (${JSON.stringify(result)})`);
      assert.equal(fs.existsSync(path.join(origin, "pwned")), false, "head helper never executed");
      assert.equal(helperCalls(origin), "called\n", "only the pinned base helper ran");
      assert.equal(g(origin, "show", "issue-1:tests/fixtures/golden/installer.trace"), "version=1.1.0 modules=core,q18-module");
    } finally {
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  });

  await t.test("unrelated repos retain the ordinary clean sync and never run the helper", async () => {
    const { origin, local, branchTipSha, advanceMain } = initGoldenCleanRepos({ helper: "ok", agentBox: false });
    const { issueId, instanceId } = developingIssueIn(local);
    spentBudget(issueId, instanceId, branchTipSha);
    recordGit();
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    try {
      const base1 = advanceMain("1.1.0");
      const result = await runMergeConflictSync(mergeEntry(local, issueId, instanceId, branchTipSha));
      assert.equal(result.outcome, "head_moved", `ordinary clean re-sync preserved (${JSON.stringify(result)})`);
      const head = result.outcome === "head_moved" ? result.headSha : null;
      assert.ok(head);
      assert.equal(helperCalls(origin), "", "helper never runs outside agent-box");
      const parents = g(origin, "rev-list", "--parents", "-n", "1", head!).split(/\s+/);
      assert.deepEqual(parents, [head, branchTipSha, base1], "ordinary two-parent merge, untouched");
      assert.equal(
        g(origin, "show", "issue-1:tests/fixtures/golden/installer.trace"),
        "version=1.0.0 modules=core,q18-module",
        "trace left exactly as the ordinary merge produced it"
      );
    } finally {
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  });
});

// ---------------------------------------------------------------------------
// NOT-1539: the issue's own finished developer checkout still holding the
// branch is released by the post-approval sync — only when its owner is dead,
// the tree is clean and HEAD is origin's tip. Every other holder fails closed
// and is left untouched.

test("NOT-1539: post-approval sync releases this issue's finished clean developer checkout; live, dirty, ahead or foreign holders fail closed untouched", async () => {
  const { createWorkerSession, startSession, completeSession } = await import("../repository/worker-sessions.js");
  const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  type Holder = "finished" | "live" | "dirty" | "ahead" | "other_issue";
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  /** Park a developer checkout of `issue-1` for `kind`, run the merge-entry sync. */
  async function runWithHolder(
    repos: { origin: string; local: string },
    issue: { issueId: string; instanceId: string },
    kind: Holder
  ) {
    const { origin, local } = repos;
    const ownerIssue = kind === "other_issue" ? developingIssueIn(local).issueId : issue.issueId;
    const session = createWorkerSession({
      issueId: ownerIssue, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: null,
    });
    startSession(session.id);
    if (kind !== "live") completeSession(session.id, { status: "done" });
    const holder = path.join(local, ".agent-dealer-worktrees", `${session.id}-developer`);
    fs.mkdirSync(path.dirname(holder), { recursive: true });
    g(local, "worktree", "add", "-q", holder, "issue-1");
    if (kind === "dirty") fs.writeFileSync(path.join(holder, "wip.txt"), "unsaved\n");
    if (kind === "ahead") {
      fs.writeFileSync(path.join(holder, "unpushed.txt"), "x\n");
      g(holder, "add", ".");
      g(holder, "-c", "user.email=t@e", "-c", "user.name=T", "commit", "-q", "-m", "unpushed");
    }
    const calls = recordGit();
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    try {
      const result = await runMergeConflictSync({
        ...issue,
        repo: local,
        branch: "issue-1",
        baseBranch: "main",
        prNumber: 7,
        mergeReason: "Pull request #7 is not mergeable",
        mergePr: async () => ({ ok: true }),
        approvedHeadSha: g(origin, "rev-parse", "issue-1"),
      });
      const outcomes = listWorkflowEventsForIssue(issue.issueId)
        .filter((e) => e.type === "auto_merge.conflict_sync")
        .map((e) => (JSON.parse(e.payloadJson!) as { outcome?: string }).outcome);
      assertSafeGit(calls);
      return { result, outcomes, holder };
    } finally {
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  }

  const okRepos = initChecksWaitRepos(false);
  const ok = await runWithHolder(okRepos, developingIssueIn(okRepos.local), "finished");
  assert.notEqual(ok.result.outcome, "skipped", JSON.stringify(ok.result));
  assert.notEqual(ok.result.outcome, "escalate", JSON.stringify(ok.result));
  assert.ok(ok.outcomes.includes("holder_released"), `audits: ${ok.outcomes.join(",")}`);
  assert.ok(ok.outcomes.includes("base_update_pushed"), `audits: ${ok.outcomes.join(",")}`);
  assert.equal(fs.existsSync(ok.holder), false, "the finished developer checkout is released");
  assert.equal(contains(okRepos.origin, okRepos.baseMovedSha, "issue-1"), true, "origin now contains the moved base");

  // Fail-closed holders never push, so one repo + issue serves all four.
  const heldRepos = initChecksWaitRepos(false);
  const heldIssue = developingIssueIn(heldRepos.local);
  for (const kind of ["live", "dirty", "ahead", "other_issue"] as const) {
    const held = await runWithHolder(heldRepos, heldIssue, kind);
    assert.equal(held.result.outcome, "skipped", `${kind}: ${JSON.stringify(held.result)}`);
    assert.match(
      held.result.outcome === "skipped" ? held.result.reason : "",
      // Git reports the canonical worktree path (/private/var/... on macOS,
      // where os.tmpdir() keeps the symlinked /var/... form) — canonicalize
      // the expectation the same way; the anchored exact-path match is unchanged.
      new RegExp(`^branch already checked out at ${escape(fs.realpathSync(held.holder))}`),
      kind
    );
    assert.equal(fs.existsSync(held.holder), true, `${kind}: the holder is left untouched`);
    assert.ok(!held.outcomes.includes("base_update_pushed"), `${kind}: no push`);
    assert.equal(contains(heldRepos.origin, heldRepos.baseMovedSha, "issue-1"), false, `${kind}: origin unchanged`);
    g(heldRepos.local, "worktree", "remove", "--force", held.holder);
  }
});

// ---------------------------------------------------------------------------
// NOT-1738: publishing a finished attempt must keep a retained linked
// developer checkout consistent. The fenced import advances the real branch
// ref with plumbing (`update-ref`) from the managed clone; a linked checkout
// still holding that branch at the parent keeps the parent's index, so its
// HEAD move reads as staged inverses of the published commit and the
// post-approval sync refuses it as dirty (the NOT-1731 recurrence). A clean
// retained checkout must be fast-forwarded in place at publication; a
// genuinely dirty one must be left exactly as found and the sync must refuse.

test("NOT-1738: fenced publication keeps a clean retained developer checkout consistent so the stale-base sync succeeds; genuine staged/unstaged edits refuse untouched", async () => {
  const { createWorkerSession, startSession, completeSession } = await import("../repository/worker-sessions.js");
  const { importRunnerAttemptForCheckout } = await import("../adapters/managed-repo.js");
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  /** Origin + managed clone with `issue-1` at parent P, a finished developer
   * checkout retained at P, and a disposable worker commit W (child of P)
   * exported to its fenced runner ref on origin — nothing published yet. */
  function publicationFixture() {
    const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1738-origin-"));
    g(origin, "init", "-q", "-b", "main");
    g(origin, "config", "user.email", "test@example.com");
    g(origin, "config", "user.name", "Test");
    fs.writeFileSync(path.join(origin, "shared.txt"), "line1\nline2\n");
    fs.writeFileSync(path.join(origin, "staged.txt"), "staged base\n");
    fs.writeFileSync(path.join(origin, "unstaged.txt"), "unstaged base\n");
    g(origin, "add", ".");
    g(origin, "commit", "-q", "-m", "A base");
    const baseSha = g(origin, "rev-parse", "HEAD");

    const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1738-local-"));
    fs.rmSync(local, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", origin, local]);
    g(local, "config", "user.email", "test@example.com");
    g(local, "config", "user.name", "Test");
    g(local, "checkout", "-q", "-b", "issue-1");
    fs.writeFileSync(path.join(local, "shared.txt"), "line1\nfeature change\n");
    g(local, "add", ".");
    g(local, "commit", "-q", "-m", "P parent feature");
    const parentSha = g(local, "rev-parse", "HEAD");
    g(local, "push", "-q", "-u", "origin", "issue-1");
    g(local, "checkout", "-q", "main");

    const { issueId, instanceId } = developingIssueIn(local);
    const session = createWorkerSession({
      issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: null,
    });
    startSession(session.id);
    completeSession(session.id, { status: "done" });
    const holder = path.join(local, ".agent-dealer-worktrees", `${session.id}-developer`);
    fs.mkdirSync(path.dirname(holder), { recursive: true });
    g(local, "worktree", "add", "-q", holder, "issue-1");
    assert.equal(g(holder, "rev-parse", "HEAD"), parentSha, "retained checkout starts clean at the parent");

    const worker = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1738-worker-"));
    fs.rmSync(worker, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", origin, worker]);
    g(worker, "config", "user.email", "test@example.com");
    g(worker, "config", "user.name", "Test");
    g(worker, "checkout", "-q", "issue-1");
    assert.equal(g(worker, "rev-parse", "HEAD"), parentSha, "worker starts at the parent");
    fs.writeFileSync(path.join(worker, "shared.txt"), "line1\nfeature change\nworker line\n");
    fs.writeFileSync(path.join(worker, "work.txt"), "attempt work\n");
    g(worker, "add", ".");
    g(worker, "commit", "-q", "-m", "W attempt work");
    const workerSha = g(worker, "rev-parse", "HEAD");
    const runnerRef = `refs/heads/runner/${issueId}/attempt-1`;
    g(worker, "push", "-q", "origin", `HEAD:${runnerRef}`);

    return { origin, local, holder, issueId, instanceId, baseSha, parentSha, workerSha, runnerRef };
  }

  /** The actual publication path: fenced import into the managed clone, then
   * the coordinator's plain push of the real branch to origin. */
  async function publish(fixture: ReturnType<typeof publicationFixture>): Promise<void> {
    const imported = await importRunnerAttemptForCheckout({
      checkout: { kind: "legacy_local", repoPath: fixture.local, identity: null },
      ref: fixture.runnerRef,
      expectedIssueId: fixture.issueId,
      expectedAttemptId: "attempt-1",
      expectedBaseSha: fixture.baseSha,
      expectedHeadSha: fixture.workerSha,
      realBranch: "issue-1",
    });
    assert.equal(imported.ok, true, `fenced import publishes (${JSON.stringify(imported)})`);
    assert.equal(g(fixture.local, "rev-parse", "refs/heads/issue-1"), fixture.workerSha);
    g(fixture.local, "push", "-q", "origin", "issue-1");
    assert.equal(g(fixture.origin, "rev-parse", "refs/heads/issue-1"), fixture.workerSha);
  }

  /** Advance origin/main disjointly (a sibling landed after approval). */
  function advanceMain(origin: string): string {
    fs.writeFileSync(path.join(origin, "other.txt"), "c\n");
    g(origin, "add", ".");
    g(origin, "commit", "-q", "-m", "C base moved (sibling PR merged)");
    return g(origin, "rev-parse", "HEAD");
  }

  async function runMergeSync(fixture: ReturnType<typeof publicationFixture>) {
    const calls = recordGit();
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    try {
      const result = await runMergeConflictSync({
        issueId: fixture.issueId,
        instanceId: fixture.instanceId,
        repo: fixture.local,
        branch: "issue-1",
        baseBranch: "main",
        prNumber: 7,
        mergeReason: "Pull request #7 is not mergeable",
        mergePr: async () => ({ ok: true }),
        approvedHeadSha: fixture.workerSha,
      });
      assertSafeGit(calls);
      return result;
    } finally {
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  }

  // Clean retained checkout: consistent immediately after publication, and
  // the stale-base sync then releases it and pushes the base merge itself.
  const clean = publicationFixture();
  await publish(clean);
  assert.equal(g(clean.holder, "rev-parse", "HEAD"), clean.workerSha, "retained checkout HEAD is the published tip");
  // NOT-1738 (operator round): name the original defect in the failure text
  // itself — a parent index left behind by publication reads as staged
  // inverses of the published commit (`git diff --cached` shows them, and
  // the stale-base sync below then refuses the checkout as dirty). Capturing
  // both here makes a regression's red-first output show that evidence
  // directly, instead of only a tree-OID mismatch.
  const stagedAfterPublish = g(clean.holder, "diff", "--cached");
  const statusAfterPublish = g(clean.holder, "status", "--porcelain");
  assert.equal(
    stagedAfterPublish,
    "",
    `no staged inverses immediately after publication; staged diff: ${stagedAfterPublish.slice(0, 400)}; status: ${statusAfterPublish.slice(0, 200)}`
  );
  assert.equal(
    g(clean.holder, "write-tree"),
    g(clean.holder, "rev-parse", "HEAD^{tree}"),
    `index tree equals HEAD tree immediately after publication (no parent-index staged inverses); write-tree: ${g(clean.holder, "write-tree")} HEAD tree: ${g(clean.holder, "rev-parse", "HEAD^{tree}")} parent tree: ${g(clean.holder, "rev-parse", `${clean.parentSha}^{tree}`)}`
  );
  assert.equal(g(clean.holder, "status", "--porcelain"), "", "retained checkout is clean immediately after publication");
  const cleanBaseMoved = advanceMain(clean.origin);
  const cleanResult = await runMergeSync(clean);
  assert.notEqual(cleanResult.outcome, "skipped", `clean sync must not refuse (${JSON.stringify(cleanResult)})`);
  assert.notEqual(cleanResult.outcome, "escalate", `clean sync must not escalate (${JSON.stringify(cleanResult)})`);
  assert.equal(contains(clean.origin, cleanBaseMoved, "issue-1"), true, "origin branch now contains the moved base");
  assert.equal(fs.existsSync(clean.holder), false, "the finished developer checkout is released by the sync");

  // Genuine staged + unstaged edits made before publication: publication must
  // preserve the index and working files exactly, and the sync must refuse.
  const dirty = publicationFixture();
  fs.writeFileSync(path.join(dirty.holder, "staged.txt"), "genuine staged\n");
  g(dirty.holder, "add", "staged.txt");
  fs.writeFileSync(path.join(dirty.holder, "unstaged.txt"), "genuine unstaged\n");
  const stagedIndexBefore = g(dirty.holder, "show", ":staged.txt");
  const unstagedFileBefore = fs.readFileSync(path.join(dirty.holder, "unstaged.txt"), "utf8");
  const stagedDiffBefore = g(dirty.holder, "diff", "--cached", "--", "staged.txt");
  const unstagedDiffBefore = g(dirty.holder, "diff", "--", "unstaged.txt");
  await publish(dirty);
  assert.equal(g(dirty.holder, "show", ":staged.txt"), stagedIndexBefore, "publication preserves the genuine staged index entry");
  assert.equal(
    fs.readFileSync(path.join(dirty.holder, "unstaged.txt"), "utf8"),
    unstagedFileBefore,
    "publication preserves the genuine unstaged working file"
  );
  assert.equal(g(dirty.holder, "diff", "--cached", "--", "staged.txt"), stagedDiffBefore, "publication preserves the cached diff");
  assert.equal(g(dirty.holder, "diff", "--", "unstaged.txt"), unstagedDiffBefore, "publication preserves the working diff");
  const dirtyBaseMoved = advanceMain(dirty.origin);
  const cachedBefore = g(dirty.holder, "diff", "--cached");
  const workingBefore = g(dirty.holder, "diff");
  const statusBefore = g(dirty.holder, "status", "--porcelain");
  const dirtyResult = await runMergeSync(dirty);
  assert.equal(dirtyResult.outcome, "skipped", `genuine edits must refuse the sync (${JSON.stringify(dirtyResult)})`);
  if (dirtyResult.outcome === "skipped") {
    // Path-form agnostic (macOS /var vs /private/var symlink): the refusal
    // names this holder and the dirty checkout, nothing pushed.
    assert.ok(
      dirtyResult.reason.startsWith("branch already checked out at ") &&
        dirtyResult.reason.includes(path.basename(dirty.holder)) &&
        dirtyResult.reason.endsWith("(the checkout is dirty)"),
      dirtyResult.reason
    );
  }
  assert.equal(g(dirty.holder, "diff", "--cached"), cachedBefore, "refused sync leaves the cached diff unchanged");
  assert.equal(g(dirty.holder, "diff"), workingBefore, "refused sync leaves the working diff unchanged");
  assert.equal(g(dirty.holder, "status", "--porcelain"), statusBefore, "refused sync leaves status unchanged");
  assert.equal(g(dirty.holder, "show", ":staged.txt"), stagedIndexBefore, "refused sync preserves the staged entry");
  assert.equal(
    fs.readFileSync(path.join(dirty.holder, "unstaged.txt"), "utf8"),
    unstagedFileBefore,
    "refused sync preserves the working file"
  );
  assert.equal(fs.existsSync(dirty.holder), true, "the dirty checkout is left in place");
  assert.equal(contains(dirty.origin, dirtyBaseMoved, "issue-1"), false, "refused sync pushes nothing");
  assert.equal(g(dirty.origin, "rev-parse", "refs/heads/issue-1"), dirty.workerSha, "origin branch unchanged");
});

// ---------------------------------------------------------------------------
// NOT-1738 repair rounds 2–3: the holder fast-forward at publication is
// limited to this issue's finished Dealer developer checkout and is a single
// in-holder `git merge --ff-only` (branch ref + index + working files move
// together or not at all), so edits landing after the cleanliness snapshot
// refuse the advance whole — and no stale-index holder can be torn into
// existence for a retry to heuristically "repair" (a genuine staged revert
// preserves byte-for-byte).

type Not1738Fixture = {
  origin: string;
  local: string;
  holder: string;
  issueId: string;
  instanceId: string;
  baseSha: string;
  parentSha: string;
  workerSha: string;
  runnerRef: string;
};

/** Same shape as the round-1 fixture, with the retained checkout varied:
 * `finished` (this issue's completed developer session), `live` (session
 * still running), or `foreign` (an operator checkout outside Dealer's
 * worktrees root, not owned by any session). */
async function not1738PublicationFixture(kind: "finished" | "live" | "foreign"): Promise<Not1738Fixture> {
  const { createWorkerSession, startSession, completeSession } = await import("../repository/worker-sessions.js");
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1738r-origin-"));
  g(origin, "init", "-q", "-b", "main");
  g(origin, "config", "user.email", "test@example.com");
  g(origin, "config", "user.name", "Test");
  fs.writeFileSync(path.join(origin, "shared.txt"), "line1\nline2\n");
  fs.writeFileSync(path.join(origin, "staged.txt"), "staged base\n");
  fs.writeFileSync(path.join(origin, "unstaged.txt"), "unstaged base\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "A base");
  const baseSha = g(origin, "rev-parse", "HEAD");

  const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1738r-local-"));
  fs.rmSync(local, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", origin, local]);
  g(local, "config", "user.email", "test@example.com");
  g(local, "config", "user.name", "Test");
  g(local, "checkout", "-q", "-b", "issue-1");
  fs.writeFileSync(path.join(local, "shared.txt"), "line1\nfeature change\n");
  g(local, "add", ".");
  g(local, "commit", "-q", "-m", "P parent feature");
  const parentSha = g(local, "rev-parse", "HEAD");
  g(local, "push", "-q", "-u", "origin", "issue-1");
  g(local, "checkout", "-q", "main");

  const { issueId, instanceId } = developingIssueIn(local);
  const session = createWorkerSession({
    issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: null,
  });
  startSession(session.id);
  if (kind === "finished") completeSession(session.id, { status: "done" });
  const holder =
    kind === "foreign"
      ? fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1738r-foreign-"))
      : path.join(local, ".agent-dealer-worktrees", `${session.id}-developer`);
  if (kind !== "foreign") fs.mkdirSync(path.dirname(holder), { recursive: true });
  else fs.rmSync(holder, { recursive: true, force: true });
  g(local, "worktree", "add", "-q", holder, "issue-1");
  assert.equal(g(holder, "rev-parse", "HEAD"), parentSha, "retained checkout starts clean at the parent");

  const worker = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1738r-worker-"));
  fs.rmSync(worker, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", origin, worker]);
  g(worker, "config", "user.email", "test@example.com");
  g(worker, "config", "user.name", "Test");
  g(worker, "checkout", "-q", "issue-1");
  fs.writeFileSync(path.join(worker, "shared.txt"), "line1\nfeature change\nworker line\n");
  fs.writeFileSync(path.join(worker, "work.txt"), "attempt work\n");
  g(worker, "add", ".");
  g(worker, "commit", "-q", "-m", "W attempt work");
  const workerSha = g(worker, "rev-parse", "HEAD");
  const runnerRef = `refs/heads/runner/${issueId}/attempt-1`;
  g(worker, "push", "-q", "origin", `HEAD:${runnerRef}`);

  return { origin, local, holder, issueId, instanceId, baseSha, parentSha, workerSha, runnerRef };
}

/** Run the fenced import once, without asserting on its result. */
async function not1738ImportOnce(fixture: Not1738Fixture) {
  const { importRunnerAttemptForCheckout } = await import("../adapters/managed-repo.js");
  return importRunnerAttemptForCheckout({
    checkout: { kind: "legacy_local", repoPath: fixture.local, identity: null },
    ref: fixture.runnerRef,
    expectedIssueId: fixture.issueId,
    expectedAttemptId: "attempt-1",
    expectedBaseSha: fixture.baseSha,
    expectedHeadSha: fixture.workerSha,
    realBranch: "issue-1",
  });
}

test("NOT-1738: publication leaves clean foreign and live checkouts untouched — only this issue's finished developer checkout is fast-forwarded", async () => {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  for (const kind of ["foreign", "live"] as const) {
    const fixture = await not1738PublicationFixture(kind);
    const parentTree = g(fixture.holder, "rev-parse", "HEAD^{tree}");
    const imported = await not1738ImportOnce(fixture);
    assert.equal(imported.ok, true, `${kind}: publication itself succeeds (${JSON.stringify(imported)})`);
    assert.equal(g(fixture.local, "rev-parse", "refs/heads/issue-1"), fixture.workerSha, `${kind}: branch advanced`);
    // The checkout was never reset: its index and working files still hold
    // the parent tree exactly (HEAD moved with the shared ref, as before
    // NOT-1738) — publication must not hard-reset a checkout it does not own
    // finished, or a live session's checkout.
    assert.equal(g(fixture.holder, "write-tree"), parentTree, `${kind}: holder index untouched (still the parent tree)`);
    assert.equal(
      fs.readFileSync(path.join(fixture.holder, "shared.txt"), "utf8"),
      "line1\nfeature change\n",
      `${kind}: holder working files untouched`
    );
    assert.equal(fs.existsSync(path.join(fixture.holder, "work.txt")), false, `${kind}: published file not materialized in the holder`);
  }
});

test("NOT-1738: genuine staged/unstaged edits landing after the cleanliness snapshot are preserved — never discarded, on publication or retry", async () => {
  const { observeGitCommands } = await import("../adapters/git-worktree.js");
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const fixture = await not1738PublicationFixture("finished");

  // Land genuine edits in the final window: the observer fires immediately
  // before the publication's in-holder fast-forward (`git merge --ff-only`)
  // executes — after every adapter-side check has run. `shared.txt` is a
  // file the published commit touches, so the fast-forward itself must
  // refuse rather than overwrite the raced unstaged edit; `staged.txt`
  // carries a raced staged edit that must survive either way.
  let injected = false;
  const off = observeGitCommands((args, cwd) => {
    if (injected) return;
    if (args.includes("merge") && args.includes("--ff-only") && fs.realpathSync(cwd) === fs.realpathSync(fixture.holder)) {
      injected = true;
      fs.writeFileSync(path.join(fixture.holder, "shared.txt"), "race unstaged shared\n");
      fs.writeFileSync(path.join(fixture.holder, "staged.txt"), "race staged\n");
      execFileSync("git", ["add", "staged.txt"], { cwd: fixture.holder });
    }
  });
  let first: Awaited<ReturnType<typeof not1738ImportOnce>>;
  try {
    first = await not1738ImportOnce(fixture);
  } finally {
    off();
  }
  assert.equal(injected, true, "the race edits landed during publication");
  assert.equal(first.ok, false, `the raced fast-forward is refused (${JSON.stringify(first)})`);
  assert.equal(
    g(fixture.local, "rev-parse", "refs/heads/issue-1"),
    fixture.parentSha,
    "refused fast-forward leaves the branch ref unmoved (single-operation advance)"
  );
  assert.equal(g(fixture.holder, "rev-parse", "HEAD"), fixture.parentSha, "holder HEAD unmoved");
  assert.equal(g(fixture.holder, "show", ":staged.txt"), "race staged", "genuine staged edit preserved at publication");
  assert.equal(
    fs.readFileSync(path.join(fixture.holder, "shared.txt"), "utf8"),
    "race unstaged shared\n",
    "genuine unstaged edit preserved at publication"
  );

  // The idempotent retry must not discard them either: the holder is
  // genuinely dirty now, so it snapshots null and the retry advances the
  // ref around it while leaving both edits exactly as found.
  const retry = await not1738ImportOnce(fixture);
  assert.equal(retry.ok, true, `retry re-import succeeds (${JSON.stringify(retry)})`);
  assert.equal(g(fixture.local, "rev-parse", "refs/heads/issue-1"), fixture.workerSha, "retry advances the branch");
  assert.equal(g(fixture.holder, "show", ":staged.txt"), "race staged", "genuine staged edit preserved on retry");
  assert.equal(
    fs.readFileSync(path.join(fixture.holder, "shared.txt"), "utf8"),
    "race unstaged shared\n",
    "genuine unstaged edit preserved on retry"
  );
});

test("NOT-1738: a failed in-holder fast-forward leaves branch and checkout untouched at the parent, and the retry completes the advance cleanly", async () => {
  const { observeGitCommands } = await import("../adapters/git-worktree.js");
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const fixture = await not1738PublicationFixture("finished");
  const parentTree = g(fixture.holder, "rev-parse", "HEAD^{tree}");

  // Fail the first in-holder fast-forward to simulate a crash during the
  // advance. Because branch advance + holder sync are one git operation,
  // nothing is torn: the branch stays at the parent and the holder stays
  // clean there — there is no stale index for a retry to guess about.
  let failed = false;
  const off = observeGitCommands((args, cwd) => {
    if (failed) return;
    if (args.includes("merge") && args.includes("--ff-only") && fs.realpathSync(cwd) === fs.realpathSync(fixture.holder)) {
      failed = true;
      throw new Error("injected fast-forward failure");
    }
  });
  let first: Awaited<ReturnType<typeof not1738ImportOnce>>;
  try {
    first = await not1738ImportOnce(fixture);
  } finally {
    off();
  }
  assert.equal(failed, true, "the injected fast-forward failure fired");
  assert.equal(first.ok, false, `first publication reports the failed fast-forward (${JSON.stringify(first)})`);
  assert.equal(g(fixture.local, "rev-parse", "refs/heads/issue-1"), fixture.parentSha, "branch unmoved after the failed advance");
  assert.equal(g(fixture.holder, "rev-parse", "HEAD"), fixture.parentSha, "holder HEAD still at the parent");
  assert.equal(g(fixture.holder, "write-tree"), parentTree, "holder index untouched at the parent tree");
  assert.equal(g(fixture.holder, "status", "--porcelain"), "", "holder still clean at the parent");

  const retry = await not1738ImportOnce(fixture);
  assert.equal(retry.ok, true, `retry succeeds (${JSON.stringify(retry)})`);
  assert.equal(
    g(fixture.holder, "write-tree"),
    g(fixture.holder, "rev-parse", "HEAD^{tree}"),
    "retry leaves write-tree equals HEAD tree"
  );
  assert.equal(g(fixture.holder, "status", "--porcelain"), "", "retry leaves the retained checkout clean");
  assert.equal(
    fs.readFileSync(path.join(fixture.holder, "shared.txt"), "utf8"),
    "line1\nfeature change\nworker line\n",
    "retry fast-forwards the holder working files to the published tip"
  );
});

test("NOT-1738: a genuine staged revert (index materialized at the parent tree) is preserved — never mistaken for a stale publication index", async () => {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const fixture = await not1738PublicationFixture("finished");

  // Stage and materialize a genuine revert of the parent commit: HEAD stays
  // at the parent P, the index becomes exactly P~1's tree and the working
  // files match it. This is byte-for-byte the shape a crashed publication's
  // stale index would have — tree equality alone must never license
  // discarding it.
  g(fixture.holder, "read-tree", "--reset", "-u", "HEAD~1");
  const treeBefore = g(fixture.holder, "write-tree");
  assert.equal(g(fixture.holder, "rev-parse", "HEAD"), fixture.parentSha, "staged revert keeps HEAD at the parent");
  assert.equal(treeBefore, g(fixture.holder, "rev-parse", "HEAD~1^{tree}"), "index is exactly the grandparent tree (a staged revert)");
  assert.equal(
    fs.readFileSync(path.join(fixture.holder, "shared.txt"), "utf8"),
    "line1\nline2\n",
    "working files materialize the revert"
  );
  assert.notEqual(g(fixture.holder, "status", "--porcelain"), "", "staged revert reads dirty");

  const imported = await not1738ImportOnce(fixture);
  assert.equal(imported.ok, true, `publication succeeds around the dirty holder (${JSON.stringify(imported)})`);
  assert.equal(g(fixture.local, "rev-parse", "refs/heads/issue-1"), fixture.workerSha, "branch advanced");
  assert.equal(g(fixture.holder, "rev-parse", "HEAD"), fixture.workerSha, "holder HEAD moved with the shared ref");
  assert.equal(g(fixture.holder, "write-tree"), treeBefore, "staged revert index preserved exactly — not reset to the new tip");
  assert.equal(g(fixture.holder, "show", ":shared.txt"), "line1\nline2", "staged revert entry preserved");
  assert.equal(
    fs.readFileSync(path.join(fixture.holder, "shared.txt"), "utf8"),
    "line1\nline2\n",
    "staged revert working file preserved"
  );

  const retry = await not1738ImportOnce(fixture);
  assert.equal(retry.ok, true, `retry succeeds (${JSON.stringify(retry)})`);
  assert.equal(g(fixture.holder, "write-tree"), treeBefore, "retry preserves the staged revert index");
  assert.equal(
    fs.readFileSync(path.join(fixture.holder, "shared.txt"), "utf8"),
    "line1\nline2\n",
    "retry preserves the staged revert working file"
  );
});

test("NOT-1738: an ignored file at a path the published tree newly tracks blocks the fast-forward and is preserved", async () => {
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const fixture = await not1738PublicationFixture("finished");

  // The retained checkout holds an ignored file at `work.txt` — the exact
  // path the published commit newly tracks. Status cannot see it
  // (`--exclude-standard` omits it, and git merge would silently overwrite
  // it), so the pre-advance scan must: publication refuses, branch unmoved,
  // ignored file intact, on first attempt and retry alike.
  const commonDirRaw = g(fixture.holder, "rev-parse", "--git-common-dir");
  const commonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.join(fixture.holder, commonDirRaw);
  fs.appendFileSync(path.join(commonDir, "info", "exclude"), "\nwork.txt\n");
  fs.writeFileSync(path.join(fixture.holder, "work.txt"), "local ignored work\n");
  assert.equal(g(fixture.holder, "status", "--porcelain"), "", "ignored file is invisible to status (the trap)");
  assert.ok(
    g(fixture.holder, "ls-files", "--others").split("\n").includes("work.txt"),
    "ls-files --others without --exclude-standard does list the ignored file"
  );

  const first = await not1738ImportOnce(fixture);
  assert.equal(first.ok, false, `publication refuses to overwrite the ignored file (${JSON.stringify(first)})`);
  assert.equal(g(fixture.local, "rev-parse", "refs/heads/issue-1"), fixture.parentSha, "branch unmoved");
  assert.equal(
    fs.readFileSync(path.join(fixture.holder, "work.txt"), "utf8"),
    "local ignored work\n",
    "ignored file preserved at publication"
  );

  const retry = await not1738ImportOnce(fixture);
  assert.equal(retry.ok, false, `retry still refuses (${JSON.stringify(retry)})`);
  assert.equal(
    fs.readFileSync(path.join(fixture.holder, "work.txt"), "utf8"),
    "local ignored work\n",
    "ignored file preserved on retry"
  );
});

test("NOT-1738: an ignored file landing after the pre-advance scan but before the merge still blocks the fast-forward and is preserved", async () => {
  const { observeGitCommands } = await import("../adapters/git-worktree.js");
  const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const fixture = await not1738PublicationFixture("finished");

  // Same trap as the pre-existing ignored-file test, but the file does not
  // exist when the adapter scans for untracked/ignored conflicts — it
  // appears in the window between that scan and the `git merge --ff-only`
  // invocation (injected via the command observer, which fires immediately
  // before the merge executes). A scan outside the merge cannot see it, so
  // the merge itself must refuse to overwrite ignored files
  // (`--no-overwrite-ignore`): publication fails, branch unmoved, and the
  // raced ignored file survives byte-for-byte.
  const commonDirRaw = g(fixture.holder, "rev-parse", "--git-common-dir");
  const commonDir = path.isAbsolute(commonDirRaw) ? commonDirRaw : path.join(fixture.holder, commonDirRaw);
  fs.appendFileSync(path.join(commonDir, "info", "exclude"), "\nwork.txt\n");
  assert.equal(fs.existsSync(path.join(fixture.holder, "work.txt")), false, "no collision file exists at scan time");

  let injected = false;
  const off = observeGitCommands((args, cwd) => {
    if (injected) return;
    if (args.includes("merge") && args.includes("--ff-only") && fs.realpathSync(cwd) === fs.realpathSync(fixture.holder)) {
      injected = true;
      fs.writeFileSync(path.join(fixture.holder, "work.txt"), "raced ignored work\n");
    }
  });
  let first: Awaited<ReturnType<typeof not1738ImportOnce>>;
  try {
    first = await not1738ImportOnce(fixture);
  } finally {
    off();
  }
  assert.equal(injected, true, "the raced ignored file landed during publication, after the scan");
  assert.equal(first.ok, false, `publication refuses to overwrite the raced ignored file (${JSON.stringify(first)})`);
  assert.equal(g(fixture.local, "rev-parse", "refs/heads/issue-1"), fixture.parentSha, "branch unmoved after the refused fast-forward");
  assert.equal(g(fixture.holder, "rev-parse", "HEAD"), fixture.parentSha, "holder HEAD unmoved");
  assert.equal(
    fs.readFileSync(path.join(fixture.holder, "work.txt"), "utf8"),
    "raced ignored work\n",
    "raced ignored file preserved byte-for-byte"
  );
});

// ---------------------------------------------------------------------------
// NOT-1780: NOT-1754 reproduced — an idle issue parked by the operator with a
// pending human action must not re-enter repair/review when main advances.
// The base sync (and the queueing helpers that supersede the parked step)
// honor the hold before anything is dismissed or scheduled, twice in a row.
// An unpaused control sibling still reacts exactly as before.

test("NOT-1780: an operator-paused sibling with a pending human action survives two base advances untouched; the unpaused control still reacts", async () => {
  const { createHumanAction, listHumanActionsForIssue } = await import("../repository/human-actions.js");
  const { listWorkerSessionsForIssue } = await import("../repository/worker-sessions.js");
  const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
  const commandsModule = await import("./commands.js");
  const { transitionIssue: transition } = await import("../repository/issues.js");
  const { queueChecksWaitAfterBaseSync } = await import("./merge-conflict-sync.js");
  const g = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  const setupParkedSibling = (local: string) => {
    const { issueId, instanceId } = developingIssueIn(local);
    transition(issueId, "needs_human");
    const action = createHumanAction({
      issueId,
      workflowInstanceId: instanceId,
      actionType: "policy_escalation",
      reason: "PR conflicts with main — a human decision is pending",
      question: "Resume development, or close the issue?",
      responseOptions: [
        { choice: "resume", label: "Resume development" },
        { choice: "close", label: "Close" },
      ],
    });
    return { issueId, instanceId, action };
  };

  // Paused sibling: advance main twice through the real base sync.
  {
    const { origin, local } = initChecksWaitRepos(true);
    const { issueId, instanceId, action } = setupParkedSibling(local);
    // Park through the real operator-park entry when it exists. On the
    // pre-fix base this regression targets, that entry (and the hold column
    // behind it) do not exist yet — falling back to a raw-column write, and
    // if even that is absent, to leaving the issue unpaused, keeps the two
    // advances below running through the OLD base sync so they observably
    // supersede the pending action / saved step (the NOT-1754 defect)
    // instead of the test dying on the missing API before either advance.
    // At head the entry parks the issue and every assertion below is strict.
    const maybePark = (commandsModule as unknown as Record<string, unknown>).parkIssueWithReason;
    let parkedOk = false;
    if (typeof maybePark === "function") {
      const parked = (maybePark as (id: string, reason: string, by: string) => { ok: boolean })(
        issueId,
        "Waiting for upstream fix",
        "operator"
      );
      parkedOk = parked.ok === true;
    }
    if (!parkedOk) {
      try {
        getDb()
          .prepare("UPDATE issues SET operator_pause_reason = ? WHERE id = ?")
          .run("Waiting for upstream fix", issueId);
        parkedOk = getIssue(issueId)?.operatorPauseReason === "Waiting for upstream fix";
      } catch {
        parkedOk = false;
      }
    }
    const pendingBefore = listWorkItemsForIssue(issueId).filter((w) => w.status === "pending");
    assert.equal(pendingBefore.length, 1, "the saved pending item exists before the advances");
    const itemsBefore = listWorkItemsForIssue(issueId).length;
    const headBefore = g(origin, "rev-parse", "refs/heads/issue-1");
    const calls = recordGit();
    const syncOutcomes: string[] = [];
    const queueResults: Array<string | null> = [];
    try {
      for (let advance = 1; advance <= 2; advance++) {
        // Main advances again between the two sync attempts.
        fs.writeFileSync(path.join(origin, `advance-${advance}.txt`), `advance ${advance}\n`);
        g(origin, "add", ".");
        g(origin, "commit", "-q", "-m", `C base advanced ${advance}`);
        const sync = await runMergeConflictSync({
          issueId,
          instanceId,
          repo: local,
          branch: "issue-1",
          baseBranch: "main",
          prNumber: 7,
          mergeReason: BASE_ADVANCED_REASON,
          entry: "base_advanced",
        });
        syncOutcomes.push(sync.outcome);
        // Even if a caller pressed on, the queueing helpers refuse.
        const repairQueued = queueConflictRepairRound({
          issueId,
          instanceId,
          baseBranch: "main",
          branch: "issue-1",
          files: ["shared.txt"],
          entry: "base_advanced",
        });
        queueResults.push(repairQueued ? "queued" : null);
        const checksQueued = queueChecksWaitAfterBaseSync({
          issueId,
          instanceId,
          baseBranch: "main",
          branch: "issue-1",
          prNumber: 7,
          headSha: headBefore,
        });
        queueResults.push(checksQueued ? "queued" : null);
      }
      // The saved step and its pending decision come first: on the pre-fix
      // base these are exactly what the old base sync destroys (the action
      // is dismissed as superseded and the pending item cancelled), so the
      // red run fails HERE, on the defect, not on fixture setup.
      const actionNow = listHumanActionsForIssue(issueId).find((a) => a.id === action.id);
      assert.equal(actionNow?.status, "open", "the pending human action was not dismissed");
      const pendingAfter = listWorkItemsForIssue(issueId).filter((w) => w.status === "pending");
      assert.deepEqual(pendingAfter.map((w) => w.id), pendingBefore.map((w) => w.id), "pending work untouched");
      assert.equal(parkedOk, true, "the sibling was parked by the operator hold");
      assert.deepEqual(syncOutcomes, ["skipped", "skipped"], "both paused syncs are skipped");
      assert.deepEqual(queueResults, [null, null, null, null], "no repair round or checks wait queued on either advance");
      assert.equal(listWorkItemsForIssue(issueId).length, itemsBefore, "no new work items");
      assert.equal(getIssue(issueId)!.status, "needs_human", "status parked where it was");
      assert.equal(getIssue(issueId)!.currentRound, 1, "no round spent");
      assert.equal(getIssue(issueId)!.operatorPauseReason, "Waiting for upstream fix");
      assert.equal(listWorkerSessionsForIssue(issueId).length, 0, "no session started");
      const events = listWorkflowEventsForIssue(issueId);
      assert.equal(events.filter((e) => e.type === "repair.started").length, 0, "no repair round");
      assert.equal(
        events.filter((e) => e.type === "auto_merge.conflict_repair_queued").length,
        0,
        "no conflict-repair round queued"
      );
      assert.equal(conflictRepairSpent(issueId, instanceId).spent, false, "episode unspent");
      assert.equal(calls.length, 0, "no git ran for the paused issue");
      assert.equal(g(origin, "rev-parse", "refs/heads/issue-1"), headBefore, "origin branch unmoved");
    } finally {
      setConflictSyncGitExecForTests(null);
    }
  }

  // Unpaused control: the same advance still syncs, supersedes the parked
  // step, dismisses the action and queues the one repair round.
  {
    const { local } = initChecksWaitRepos(true);
    const { issueId, instanceId, action } = setupParkedSibling(local);
    const original = listWorkItemsForIssue(issueId).find((w) => w.status === "pending")!;
    const calls = recordGit();
    try {
      const sync = await runMergeConflictSync({
        issueId,
        instanceId,
        repo: local,
        branch: "issue-1",
        baseBranch: "main",
        prNumber: 7,
        mergeReason: BASE_ADVANCED_REASON,
        entry: "base_advanced",
      });
      assert.equal(sync.outcome, "repair_needed");
      const queued = queueConflictRepairRound({
        issueId,
        instanceId,
        baseBranch: "main",
        branch: "issue-1",
        files: sync.outcome === "repair_needed" ? sync.files : [],
        entry: "base_advanced",
      });
      assert.ok(queued, "control queues its repair round");
      assert.equal(getWorkItem(original.id)!.status, "cancelled", "control supersedes the parked item");
      assert.equal(
        listHumanActionsForIssue(issueId).find((a) => a.id === action.id)?.status,
        "resolved",
        "control dismisses the superseded action"
      );
      assert.equal(getIssue(issueId)!.status, "repairing");
      assert.equal(calls.some((a) => a.includes("merge")), true, "control ran the real sync");
    } finally {
      setConflictSyncGitExecForTests(null);
    }
  }
});

// NOT-1780 (repair round 4): a park that lands WHILE a base sync is in flight
// must stop that sync before it pushes. The sync checks the hold at entry,
// then awaits git operations; the issue is idle (no running session), so
// parkIssueWithReason succeeds mid-sync. Without a recheck at the push, the
// PR branch changed while the issue read Paused.
test("NOT-1780: an operator park landing mid-sync stops the sync before the push — branch unmoved, nothing queued", async () => {
  const { parkIssueWithReason } = await import("./commands.js");
  const g = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  // Clean base advance: the sync merges and would plain-push the branch.
  const { origin, local } = initChecksWaitRepos(false);
  const { issueId, instanceId } = developingIssueIn(local);
  const headBefore = g(origin, "rev-parse", "refs/heads/issue-1");
  const itemsBefore = listWorkItemsForIssue(issueId).length;
  const calls: string[][] = [];
  const parkOutcome: { result: { ok: boolean } | null } = { result: null };
  setConflictSyncGitExecForTests(async (args, opts) => {
    calls.push(args);
    if (parkOutcome.result === null && args.includes("merge")) {
      // The sync is genuinely in flight (entry hold check already passed);
      // the operator parks now, before the merge/push complete.
      parkOutcome.result = parkIssueWithReason(issueId, "Waiting for upstream fix", "operator");
    }
    return defaultSyncGitExec(args, opts);
  });
  try {
    const sync = await runMergeConflictSync({
      issueId,
      instanceId,
      repo: local,
      branch: "issue-1",
      baseBranch: "main",
      prNumber: 7,
      mergeReason: CHECKS_WAIT_REASON,
      entry: "checks_wait",
    });
    assert.equal(parkOutcome.result?.ok, true, "the mid-sync park itself succeeded");
    assert.equal(getIssue(issueId)!.operatorPauseReason, "Waiting for upstream fix");
    assert.equal(
      sync.outcome,
      "skipped",
      `mid-sync park stops the sync before any push (got ${JSON.stringify(sync)})`
    );
    if (sync.outcome === "skipped") {
      assert.match(sync.reason, /paused by the operator/);
    }
    assert.equal(
      calls.some((a) => a[0] === "push"),
      false,
      "no push ran after the park landed"
    );
    assert.equal(g(origin, "rev-parse", "refs/heads/issue-1"), headBefore, "origin branch unmoved while paused");
    assert.equal(listWorkItemsForIssue(issueId).length, itemsBefore, "no work queued by the stopped sync");
    assert.equal(getIssue(issueId)!.currentRound, 1, "no round spent");
  } finally {
    setConflictSyncGitExecForTests(null);
  }
});

// ---------------------------------------------------------------------------
// NOT-1882: a Dealer branch advance must never strand a finished developer
// checkout with HEAD at the new tip and its index/files at the old tree.
// Prevention advances such a holder in place (managed layout included);
// when plumbing must move the ref, Dealer records the leftover (holder,
// old tree, new sha) and the post-approval sync releases ONLY that exact
// recorded shape — the same tree state without the record still holds.
// The scenarios are separate tests (repair round 2) so each fails
// independently red-first: a combined test's first failing assertion
// (adoption) would never reach the base-sync release assertion.

function git1882(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

type Fixture1882 = Awaited<ReturnType<typeof publicationFixture1882>>;

async function publicationFixture1882(opts: { layout: "legacy" | "managed"; running: boolean }) {
  const { createWorkerSession, startSession, completeSession } = await import("../repository/worker-sessions.js");
  const g = git1882;
    const origin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1882-origin-"));
    g(origin, "init", "-q", "-b", "main");
    g(origin, "config", "user.email", "test@example.com");
    g(origin, "config", "user.name", "Test");
    fs.writeFileSync(path.join(origin, "shared.txt"), "line1\nline2\n");
    g(origin, "add", ".");
    g(origin, "commit", "-q", "-m", "A base");
    const baseSha = g(origin, "rev-parse", "HEAD");

    const local = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1882-local-"));
    fs.rmSync(local, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", origin, local]);
    g(local, "config", "user.email", "test@example.com");
    g(local, "config", "user.name", "Test");
    g(local, "checkout", "-q", "-b", "issue-1");
    fs.writeFileSync(path.join(local, "shared.txt"), "line1\nfeature change\n");
    g(local, "add", ".");
    g(local, "commit", "-q", "-m", "P parent feature");
    const parentSha = g(local, "rev-parse", "HEAD");
    g(local, "push", "-q", "-u", "origin", "issue-1");
    g(local, "checkout", "-q", "main");

    const { issueId, instanceId } = developingIssueIn(local);
    const session = createWorkerSession({
      issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: null,
    });
    startSession(session.id);
    if (!opts.running) completeSession(session.id, { status: "done" });
    const holder =
      opts.layout === "managed"
        ? path.join(local, "worktrees", "github.com", "test", "repo", `${session.id}-developer`)
        : path.join(local, ".agent-dealer-worktrees", `${session.id}-developer`);
    fs.mkdirSync(path.dirname(holder), { recursive: true });
    g(local, "worktree", "add", "-q", holder, "issue-1");
    assert.equal(g(holder, "rev-parse", "HEAD"), parentSha, "retained checkout starts clean at the parent");

    const worker = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1882-worker-"));
    fs.rmSync(worker, { recursive: true, force: true });
    execFileSync("git", ["clone", "-q", origin, worker]);
    g(worker, "config", "user.email", "test@example.com");
    g(worker, "config", "user.name", "Test");
    g(worker, "checkout", "-q", "issue-1");
    fs.writeFileSync(path.join(worker, "shared.txt"), "line1\nfeature change\nworker line\n");
    fs.writeFileSync(path.join(worker, "work.txt"), "attempt work\n");
    g(worker, "add", ".");
    g(worker, "commit", "-q", "-m", "W attempt work");
    const workerSha = g(worker, "rev-parse", "HEAD");
    const runnerRef = `refs/heads/runner/${issueId}/attempt-1`;
    g(worker, "push", "-q", "origin", `HEAD:${runnerRef}`);
    return { origin, local, holder, sessionId: session.id, issueId, instanceId, baseSha, parentSha, workerSha, runnerRef };
}

function advanceMain1882(origin: string): string {
  const g = git1882;
  fs.writeFileSync(path.join(origin, "other.txt"), "c\n");
  g(origin, "add", ".");
  g(origin, "commit", "-q", "-m", "C base moved (sibling PR merged)");
  return g(origin, "rev-parse", "HEAD");
}

async function runMergeSync1882(fixture: Fixture1882) {
    const calls = recordGit();
    setConflictSyncGithubForTests({ checksSnapshot: async () => "success" });
    try {
      const result = await runMergeConflictSync({
        issueId: fixture.issueId,
        instanceId: fixture.instanceId,
        repo: fixture.local,
        branch: "issue-1",
        baseBranch: "main",
        prNumber: 7,
        mergeReason: "Pull request #7 is not mergeable",
        mergePr: async () => ({ ok: true }),
        approvedHeadSha: fixture.workerSha,
      });
      assertSafeGit(calls);
      return result;
    } finally {
      setConflictSyncGitExecForTests(null);
      setConflictSyncGithubForTests(null);
    }
  }

function assertStaleShape1882(fixture: Fixture1882, label: string): void {
  const g = git1882;
    assert.equal(g(fixture.holder, "rev-parse", "HEAD"), fixture.workerSha, `${label}: HEAD at the published tip`);
    assert.equal(
      g(fixture.holder, "write-tree"),
      g(fixture.holder, "rev-parse", `${fixture.parentSha}^{tree}`),
      `${label}: index still equals the parent tree`
    );
    assert.notEqual(g(fixture.holder, "status", "--porcelain"), "", `${label}: reads dirty (staged inverses)`);
  }

test("NOT-1882: adoption advances a managed-layout holder in place so its index and files match the new tip", async () => {
  const { adoptRunnerAttemptForCheckout } = await import("../adapters/managed-repo.js");
  const g = git1882;

  // Prevention: adoption onto a re-cut branch (merge path) with the retained
  // checkout in the MANAGED layout (parent dir is the repo name, not
  // `.agent-dealer-worktrees`) must advance the holder in place.
  {
    const fixture = await publicationFixture1882({ layout: "managed", running: false });
    // Re-cut the real branch at B (disjoint from the attempt W) so adoption
    // takes the plumbing-merge path; the holder commits B itself and pushes
    // by ref, so it stays clean at B throughout.
    fs.writeFileSync(path.join(fixture.holder, "b.txt"), "re-cut base work\n");
    g(fixture.holder, "add", ".");
    g(fixture.holder, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "-m", "B re-cut");
    assert.equal(g(fixture.holder, "status", "--porcelain"), "", "holder clean at the re-cut tip");
    g(fixture.local, "push", "-q", "origin", "issue-1");

    const adopted = await adoptRunnerAttemptForCheckout({
      checkout: { kind: "legacy_local", repoPath: fixture.local, identity: null },
      ref: fixture.runnerRef,
      expectedIssueId: fixture.issueId,
      expectedAttemptId: "attempt-1",
      expectedBaseSha: fixture.baseSha,
      expectedHeadSha: fixture.workerSha,
      realBranch: "issue-1",
    });
    assert.equal(adopted.ok, true, `adoption publishes (${JSON.stringify(adopted)})`);
    if (!adopted.ok) return;
    assert.equal(adopted.integrated, "merged", "the re-cut branch takes the adoption merge path");
    assert.equal(g(fixture.holder, "rev-parse", "HEAD"), adopted.sha, "holder HEAD is the adoption tip");
    assert.equal(
      g(fixture.holder, "write-tree"),
      g(fixture.holder, "rev-parse", "HEAD^{tree}"),
      "holder index matches the new tip after adoption (no stale parent index)"
    );
    assert.equal(g(fixture.holder, "status", "--porcelain"), "", "holder is clean after adoption");
    assert.equal(fs.readFileSync(path.join(fixture.holder, "work.txt"), "utf8"), "attempt work\n", "holder files match the new tip");
    assert.equal(fs.readFileSync(path.join(fixture.holder, "b.txt"), "utf8"), "re-cut base work\n");
  }

});

test("NOT-1882: post-approval base sync releases a Dealer-recorded stale-index leftover; the same shape without a Dealer record still holds dirty", async () => {
  const { completeSession } = await import("../repository/worker-sessions.js");
  const { importRunnerAttemptForCheckout } = await import("../adapters/managed-repo.js");
  const g = git1882;

  // Recorded leftover: at publication the holder's session is still running,
  // so the in-place advance is refused and plumbing moves the ref — Dealer
  // records the leftover. Once the session has finished, the post-approval
  // base sync releases the exact recorded shape instead of holding dirty.
  {
    const fixture = await publicationFixture1882({ layout: "legacy", running: true });
    const imported = await importRunnerAttemptForCheckout({
      checkout: { kind: "legacy_local", repoPath: fixture.local, identity: null },
      ref: fixture.runnerRef,
      expectedIssueId: fixture.issueId,
      expectedAttemptId: "attempt-1",
      expectedBaseSha: fixture.baseSha,
      expectedHeadSha: fixture.workerSha,
      realBranch: "issue-1",
    });
    assert.equal(imported.ok, true, `fenced import publishes (${JSON.stringify(imported)})`);
    g(fixture.local, "push", "-q", "origin", "issue-1");
    assertStaleShape1882(fixture, "recorded leftover after publication");
    completeSession(fixture.sessionId, { status: "done" });

    const baseMoved = advanceMain1882(fixture.origin);
    const result = await runMergeSync1882(fixture);
    assert.notEqual(result.outcome, "skipped", `recorded leftover must not hold (${JSON.stringify(result)})`);
    assert.notEqual(result.outcome, "escalate", `recorded leftover must not escalate (${JSON.stringify(result)})`);
    assert.equal(fs.existsSync(fixture.holder), false, "the recorded leftover checkout is released by the sync");
    assert.equal(contains(fixture.origin, baseMoved, "issue-1"), true, "origin branch now contains the moved base");
  }

  // Same stale shape WITHOUT a Dealer record (the ref was moved by hand in
  // the test setup, not by a Dealer advance): still not released.
  {
    const fixture = await publicationFixture1882({ layout: "legacy", running: false });
    g(fixture.local, "fetch", "-q", "origin", fixture.runnerRef);
    g(fixture.local, "update-ref", "refs/heads/issue-1", fixture.workerSha);
    g(fixture.local, "push", "-q", "origin", "issue-1");
    assertStaleShape1882(fixture, "manually moved shape");
    const statusBefore = g(fixture.holder, "status", "--porcelain");

    const baseMoved = advanceMain1882(fixture.origin);
    const result = await runMergeSync1882(fixture);
    assert.equal(result.outcome, "skipped", `unrecorded stale shape must still hold (${JSON.stringify(result)})`);
    if (result.outcome === "skipped") {
      assert.ok(result.reason.endsWith("(the checkout is dirty)"), result.reason);
    }
    assert.equal(g(fixture.holder, "status", "--porcelain"), statusBefore, "held checkout is left exactly as found");
    assert.equal(fs.existsSync(fixture.holder), true, "held checkout remains");
    assert.equal(contains(fixture.origin, baseMoved, "issue-1"), false, "held sync pushes nothing");
  }
});
