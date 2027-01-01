// packages/server/src/adapters/git-worktree.test.ts
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Worktrees live under `<repo>/.agent-dealer-worktrees/` so deck grants on the issue
// repo cover the worker cwd. realpathSync: macOS's /tmp is a symlink to /private/tmp,
// and `git worktree list` reports the resolved path — without this, path comparisons
// against findWorktreeForBranch/resolveDeveloperWorktree would fail.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-home-")));
process.env.AGENT_DEALER_HOME = home;

const {
  branchExists,
  createRoleWorktree,
  safeRemoveWorktree,
  fetchFreshBase,
  readRemoteTip,
  inspectLeftoverWorktree,
  isWorktreeClean,
  withRepoLock,
  pushBranch,
  pushCommitToRef,
  extractPushHookRefusal,
  pushWithLease,
  commitsAhead,
  diffShortstat,
  listChangedFiles,
  findWorktreeForBranch,
  resolveDeveloperWorktree,
  resyncCleanWorktreeToRemoteHead,
  worktreesRoot,
  WORKTREES_DIR_NAME,
} = await import("./git-worktree.js");

let repo: string;
let remote: string;
/** NOT-1117: immutable per-file templates, built once in before() and copied
 * per test (freshOtherClone / makeIsoRepoPair) instead of re-cloning or
 * re-initializing a repo+remote pair in every test. */
let otherTemplate: string;
let isoTemplateRepo: string;
let isoTemplateRemote: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** `git` with extra env — used to pin commit dates apart so rebuilt/cherry-picked
 * equivalents never collide with the original SHAs within the same second. */
function gitEnv(cwd: string, env: Record<string, string>, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...env } }).trim();
}

/** Fixed past identity dates: commits made "then" always differ in SHA from an
 * equivalent patch committed "now", however fast the test runs. */
const PAST_DATES = {
  GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
};

function commitFileAs(
  cwd: string,
  name: string,
  content: string,
  message: string,
  env?: Record<string, string>
): string {
  fs.writeFileSync(path.join(cwd, name), content);
  const run = env ? (args: string[]) => gitEnv(cwd, env, ...args) : (args: string[]) => git(cwd, ...args);
  run(["add", "."]);
  run(["commit", "-m", message]);
  return git(cwd, "rev-parse", "HEAD");
}

/**
 * NOT-1117: a fresh copy of the once-built clone template (origin = the shared
 * bare remote, test user config already set) — a filesystem copy instead of a
 * per-test `git clone` plus two config spawns. A branch pushed to the remote
 * during the test is not in the copy yet, so callers fetch it before checkout;
 * every subject operation (checkout, commit, push) still runs for real.
 */
function freshOtherClone(prefix: string): string {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.cpSync(otherTemplate, other, { recursive: true });
  return other;
}

/** Copy of the iso template repo re-pointed at one test's own bare remote. */
function freshIsoOther(isoRemote: string, prefix: string): string {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.cpSync(isoTemplateRepo, other, { recursive: true });
  git(other, "remote", "set-url", "origin", isoRemote);
  return other;
}

before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-repo-"));
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  git(repo, "branch", "issue-1");

  // A real `origin` so push-block tests exercise the pushurl override, not just a
  // missing-remote error, while fetch/read stays meaningful.
  remote = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-remote-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main", "issue-1");

  // NOT-1117: immutable templates, built once and copied per test. No worktree
  // is ever added to a template itself, so copies carry no stale worktree
  // registrations (absolute paths) from earlier tests.
  otherTemplate = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-other-template-"));
  execFileSync("git", ["clone", "-q", remote, otherTemplate]);
  git(otherTemplate, "config", "user.email", "test@example.com");
  git(otherTemplate, "config", "user.name", "Test");

  isoTemplateRepo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-iso-template-repo-"));
  git(isoTemplateRepo, "init", "-b", "main");
  git(isoTemplateRepo, "config", "user.email", "test@example.com");
  git(isoTemplateRepo, "config", "user.name", "Test");
  fs.writeFileSync(path.join(isoTemplateRepo, "README.md"), "hello\n");
  git(isoTemplateRepo, "add", ".");
  git(isoTemplateRepo, "commit", "-m", "init");
  isoTemplateRemote = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-iso-template-remote-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", isoTemplateRemote]);
  git(isoTemplateRepo, "remote", "add", "origin", isoTemplateRemote);
  git(isoTemplateRepo, "push", "-q", "origin", "main");
});

after(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(remote, { recursive: true, force: true });
  fs.rmSync(otherTemplate, { recursive: true, force: true });
  fs.rmSync(isoTemplateRepo, { recursive: true, force: true });
  fs.rmSync(isoTemplateRemote, { recursive: true, force: true });
});

test("diffShortstat summarizes a reviewer patch beyond execFile's 1 MiB default", async (t) => {
  const worktreePath = freshOtherClone("dealer-large-diff-");
  t.after(() => fs.rmSync(worktreePath, { recursive: true, force: true }));
  const baseSha = git(worktreePath, "rev-parse", "HEAD");
  const content = "a".repeat(1024 * 1024) + "\nlast line\n";
  const headSha = commitFileAs(worktreePath, "large.txt", content, "large change");

  const stat = await diffShortstat({ worktreePath, baseSha, headSha });
  assert.equal(stat, "1 file changed, 2 insertions(+)");
});

test("createRoleWorktree gives the developer a branch checkout and the reviewer a detached one", async () => {
  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-dev", ref: "issue-1" });
  assert.ok(dev.path.startsWith(fs.realpathSync(worktreesRoot(repo)) + path.sep));
  assert.ok(dev.path.includes(WORKTREES_DIR_NAME));
  const head = git(repo, "rev-parse", "HEAD");
  const rev = await createRoleWorktree({ repo, role: "reviewer", sessionId: "s-rev", ref: head });

  assert.ok(fs.existsSync(dev.path));
  assert.equal(dev.detached, false);
  assert.equal(git(dev.path, "rev-parse", "--abbrev-ref", "HEAD"), "issue-1");

  assert.ok(fs.existsSync(rev.path));
  assert.equal(rev.detached, true);
  assert.equal(git(rev.path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");

  await safeRemoveWorktree({ repo, path: dev.path, role: "developer", branchPushed: true });
  await safeRemoveWorktree({ repo, path: rev.path, role: "reviewer" });
});

test("NOT-145: salvageDirtyWorktree auto-commits dirty WIP as a marked tip", async () => {
  const { salvageDirtyWorktree, SALVAGE_TIMEOUT_MESSAGE, SALVAGE_CRASH_MESSAGE } = await import(
    "./git-worktree.js"
  );
  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-salvage", ref: "issue-1" });
  fs.writeFileSync(path.join(dev.path, "half-done.txt"), "wip\n");
  assert.equal(await isWorktreeClean(dev.path), false);

  const before = git(dev.path, "rev-parse", "HEAD");
  const result = await salvageDirtyWorktree(dev.path, "timeout");
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.message, SALVAGE_TIMEOUT_MESSAGE);
    assert.notEqual(result.commitSha, before);
    assert.equal(git(dev.path, "rev-parse", "HEAD"), result.commitSha);
    assert.equal(git(dev.path, "log", "-1", "--pretty=%s"), SALVAGE_TIMEOUT_MESSAGE);
  }
  assert.equal(await isWorktreeClean(dev.path), true);

  fs.writeFileSync(path.join(dev.path, "more.txt"), "again\n");
  const crash = await salvageDirtyWorktree(dev.path, "crash");
  assert.equal(crash.ok, true);
  if (crash.ok) assert.equal(crash.message, SALVAGE_CRASH_MESSAGE);

  await safeRemoveWorktree({ repo, path: dev.path, role: "developer", branchPushed: true });
});

test("NOT-145: salvageDirtyWorktree reports failure without mutating when there is nothing to commit", async () => {
  const { salvageDirtyWorktree } = await import("./git-worktree.js");
  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-salvage-empty", ref: "issue-1" });
  assert.equal(await isWorktreeClean(dev.path), true);
  const before = git(dev.path, "rev-parse", "HEAD");
  const result = await salvageDirtyWorktree(dev.path, "timeout");
  assert.equal(result.ok, false);
  assert.equal(git(dev.path, "rev-parse", "HEAD"), before);
  await safeRemoveWorktree({ repo, path: dev.path, role: "developer", branchPushed: true });
});

test("safeRemoveWorktree removes a clean reviewer checkout but preserves a dirty developer one", async () => {
  const rev = await createRoleWorktree({ repo, role: "reviewer", sessionId: "s-rev2", ref: "HEAD" });
  const removed = await safeRemoveWorktree({ repo, path: rev.path, role: "reviewer" });
  assert.deepEqual(removed, { removed: true });
  assert.ok(!fs.existsSync(rev.path));

  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-dev2", ref: "issue-1" });
  fs.writeFileSync(path.join(dev.path, "scratch.txt"), "uncommitted work\n");
  assert.equal(await isWorktreeClean(dev.path), false);

  const result = await safeRemoveWorktree({ repo, path: dev.path, role: "developer", branchPushed: true });
  assert.equal(result.removed, false);
  assert.ok(fs.existsSync(dev.path), "dirty developer worktree must be preserved");
  if (result.removed === false) {
    assert.match(result.reason, /uncommitted/);
    assert.ok(result.recoveryCommands.some((c) => c.includes(dev.path)));
  }

  // clean it up for real
  fs.rmSync(dev.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => {
    execFileSync("git", ["worktree", "prune"], { cwd: repo });
  });
});

test("safeRemoveWorktree preserves a clean developer worktree whose branch is not pushed", async () => {
  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-dev3", ref: "issue-1" });
  const result = await safeRemoveWorktree({ repo, path: dev.path, role: "developer", branchPushed: false });
  assert.equal(result.removed, false);
  if (result.removed === false) assert.match(result.reason, /not pushed/);
  fs.rmSync(dev.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("withRepoLock serializes concurrent worktree operations on one repo", async () => {
  const order: string[] = [];
  const slow = withRepoLock(repo, async () => {
    order.push("a:start");
    await new Promise((r) => setTimeout(r, 30));
    order.push("a:end");
  });
  const fast = withRepoLock(repo, async () => {
    order.push("b:start");
    order.push("b:end");
  });
  await Promise.all([slow, fast]);
  assert.deepEqual(order, ["a:start", "a:end", "b:start", "b:end"]);
});

test("reviewer worktrees redirect origin's pushurl as hygiene — an ordinary push fails, reads are unaffected", async () => {
  const rev = await createRoleWorktree({ repo, role: "reviewer", sessionId: "s-rev-pushblock", ref: "HEAD" });
  try {
    assert.throws(() => git(rev.path, "push", "origin", "HEAD:refs/heads/reviewer-accident"));
    assert.doesNotThrow(() => git(rev.path, "fetch", "origin"));
    // Scoped to this worktree — the original checkout's own pushurl is untouched.
    assert.equal(git(repo, "remote", "get-url", "--push", "origin"), remote);
  } finally {
    await safeRemoveWorktree({ repo, path: rev.path, role: "reviewer" });
  }
});

test("the pushurl redirect is NOT a security boundary — it does not survive a targeted bypass", async () => {
  // Documents the exact bypasses a PR review round found, so this limitation can't
  // silently regress into being treated as enforcement again: reviewer worktrees get no
  // Bash/write tool grant at all (args.ts), which is the actual reason a reviewer can't
  // push — this git-config redirect alone would not stop a session that could edit files.
  const rev = await createRoleWorktree({ repo, role: "reviewer", sessionId: "s-rev-bypass", ref: "HEAD" });
  try {
    // Bypass 1: push straight to the remote URL instead of the configured name.
    assert.doesNotThrow(() => git(rev.path, "push", remote, "HEAD:refs/heads/bypass-1"));
    // Bypass 2: the config lives inside the worktree the same process can already write.
    git(rev.path, "config", "--worktree", "--unset-all", "remote.origin.pushurl");
    assert.doesNotThrow(() => git(rev.path, "push", "origin", "HEAD:refs/heads/bypass-2"));
  } finally {
    // Throwaway bare remote is removed wholesale in after() — no branch cleanup needed.
    await safeRemoveWorktree({ repo, path: rev.path, role: "reviewer" });
  }
});

test("createRoleWorktree with newBranch creates a fresh branch off the given base ref (round 1)", async () => {
  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-dev-new", ref: "main", newBranch: "issue-new-1" });
  assert.equal(git(dev.path, "rev-parse", "--abbrev-ref", "HEAD"), "issue-new-1");
  assert.equal(dev.ref, "issue-new-1");
  fs.rmSync(dev.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", "issue-new-1"], { cwd: repo });
});

test("commitsAhead counts commits on HEAD not on the base ref, zero when there are none", async () => {
  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-dev-ahead", ref: "main", newBranch: "issue-ahead" });
  assert.equal(await commitsAhead({ worktreePath: dev.path, baseRef: "origin/main" }), 0);
  fs.writeFileSync(path.join(dev.path, "feature.txt"), "work\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "feature");
  assert.equal(await commitsAhead({ worktreePath: dev.path, baseRef: "origin/main" }), 1);
  fs.rmSync(dev.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", "issue-ahead"], { cwd: repo });
});

test("pushBranch pushes a clean commit and reports a real rejection distinctly from a tooling failure", async () => {
  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-dev-push", ref: "main", newBranch: "issue-push" });
  fs.writeFileSync(path.join(dev.path, "feature.txt"), "work\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "feature");

  const ok = await pushBranch({ worktreePath: dev.path, branch: "issue-push" });
  assert.deepEqual(ok, { ok: true });
  assert.equal(git(repo, "ls-remote", "origin", "refs/heads/issue-push").length > 0, true);

  // Diverge the remote branch, then try to push again — a real rejection, not a crash.
  const other = freshOtherClone("dealer-wt-other-");
  git(other, "fetch", "-q", "origin", "issue-push");
  git(other, "checkout", "issue-push");
  fs.writeFileSync(path.join(other, "elsewhere.txt"), "y");
  git(other, "add", ".");
  git(other, "commit", "-m", "elsewhere");
  git(other, "push", "origin", "issue-push");
  const remoteSha = git(other, "rev-parse", "HEAD");

  fs.writeFileSync(path.join(dev.path, "feature2.txt"), "more\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "feature2");
  const localSha = git(dev.path, "rev-parse", "HEAD");
  const rejected = await pushBranch({ worktreePath: dev.path, branch: "issue-push" });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.rejected, true);
    // NOT-137: rejection carries divergence facts — not opaque git stderr alone.
    assert.ok(rejected.facts, "rejected push must attach divergence facts");
    assert.equal(rejected.facts.localSha, localSha);
    assert.equal(rejected.facts.remoteSha, remoteSha);
    assert.equal(rejected.facts.ahead, 1);
    assert.equal(rejected.facts.behind, 1);
    assert.equal(rejected.facts.relationship, "diverged");
    assert.match(rejected.reason, /diverged/i);
    assert.doesNotMatch(rejected.reason, /use 'git pull'/i);
    assert.ok(rejected.facts.recoveryCommands.some((c) => c.includes("force-with-lease")));
    assert.ok(rejected.facts.recoveryCommands.some((c) => c.includes(remoteSha)));
  }

  const infra = await pushBranch({ worktreePath: "/no/such/worktree", branch: "issue-push" });
  assert.equal(infra.ok, false);
  if (!infra.ok) assert.equal(infra.rejected, false);

  fs.rmSync(dev.path, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", "issue-push"], { cwd: repo });
});

test("push refused by a pre-push hook while strictly ahead reports the redacted hook line, never divergence", async () => {
  const branch = "issue-push-hook";
  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-dev-push-hook", ref: "main", newBranch: branch });
  fs.writeFileSync(path.join(dev.path, "feature.txt"), "work\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "feature");
  assert.deepEqual(await pushBranch({ worktreePath: dev.path, branch }), { ok: true });

  // One more local commit: local is now strictly ahead (a pure fast-forward).
  fs.writeFileSync(path.join(dev.path, "feature2.txt"), "more\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "feature2");
  const localSha = git(dev.path, "rev-parse", "HEAD");

  const hookPath = path.join(repo, ".git", "hooks", "pre-push");
  fs.writeFileSync(
    hookPath,
    [
      "#!/bin/sh",
      'echo "push-guard: secret detected in HEAD; push rejected."',
      'echo "Authorization: Bearer hook-test-token-value" >&2',
      "exit 1",
      "",
    ].join("\n")
  );
  fs.chmodSync(hookPath, 0o755);
  try {
    const refused = await pushBranch({ worktreePath: dev.path, branch });
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.equal(refused.hookRefused, true);
      assert.equal(refused.facts, undefined, "a hook refusal must not carry divergence facts");
      assert.match(refused.reason, /push-guard: secret detected in HEAD; push rejected\./);
      assert.doesNotMatch(refused.reason, /hook-test-token-value/, "hook output is redacted before it surfaces");
      assert.doesNotMatch(refused.reason, /behind|diverged/i);
      assert.match(refused.hookReason ?? "", /push-guard/);
    }

    // The base-pin push path sees the same refusal, redacted the same way.
    const pin = await pushCommitToRef({ cwd: dev.path, sha: localSha, ref: "refs/heads/runner/hook-test/x" });
    assert.equal(pin.ok, false);
    if (!pin.ok) {
      assert.equal(pin.hookRefused, true);
      assert.match(pin.hookReason ?? "", /push-guard: secret detected/);
      assert.doesNotMatch(pin.hookReason ?? "", /hook-test-token-value/);
    }
  } finally {
    fs.rmSync(hookPath, { force: true });
  }

  // A plain transport failure is never dressed up as a hook refusal.
  assert.equal(extractPushHookRefusal("git push origin main failed: fatal: unable to access 'https://example.invalid/repo.git/': Could not resolve host"), null);
  assert.equal(extractPushHookRefusal("error: failed to push some refs to 'origin'"), null);

  // Earlier diagnostics must not crowd out the hook verdict: three object-read
  // lines from the hook's own git walk precede the push-guard line.
  const noisyHook = extractPushHookRefusal(
    [
      "error: Could not read 1111111111111111111111111111111111111111",
      "error: Could not read 2222222222222222222222222222222222222222",
      "error: Could not read 3333333333333333333333333333333333333333",
      "push-guard: secret detected in HEAD; push rejected.",
      "error: failed to push some refs to 'origin'",
    ].join("\n")
  );
  assert.match(noisyHook ?? "", /push-guard: secret detected in HEAD; push rejected\./);
  assert.doesNotMatch(noisyHook ?? "", /Could not read/);

  fs.rmSync(dev.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", branch], { cwd: repo });
});

test("NOT-137: pushBranch rejection when local is strictly behind reports behind + rebase recovery, not force-with-lease", async () => {
  // Local tip equals the last successful push; remote alone advanced. Resetting local to that
  // tip after a remote-only commit yields ahead=0, behind=1 — the "behind" relationship.
  const branch = "issue-push-behind";
  const dev = await createRoleWorktree({
    repo,
    role: "developer",
    sessionId: "s-dev-push-behind",
    ref: "main",
    newBranch: branch,
  });
  fs.writeFileSync(path.join(dev.path, "feature.txt"), "work\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "feature");
  assert.deepEqual(await pushBranch({ worktreePath: dev.path, branch }), { ok: true });
  const pushedSha = git(dev.path, "rev-parse", "HEAD");

  const other = freshOtherClone("dealer-wt-behind-");
  git(other, "fetch", "-q", "origin", branch);
  git(other, "checkout", branch);
  fs.writeFileSync(path.join(other, "remote-only.txt"), "r");
  git(other, "add", ".");
  git(other, "commit", "-m", "remote-only");
  git(other, "push", "origin", branch);
  const remoteSha = git(other, "rev-parse", "HEAD");

  // Local has no unique commits — reset to the previously pushed tip.
  git(dev.path, "reset", "--hard", pushedSha);
  // pushBranch always pushes HEAD; force a rejection by advancing... wait, ahead=0 means
  // HEAD is an ancestor of remote, so push is a no-op / rejected as non-FF depending on git.
  // `git push` of an ancestor tip is rejected as non-fast-forward when remote moved.
  const rejected = await pushBranch({ worktreePath: dev.path, branch });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.rejected, true);
    assert.ok(rejected.facts);
    assert.equal(rejected.facts.relationship, "behind");
    assert.equal(rejected.facts.ahead, 0);
    assert.equal(rejected.facts.behind, 1);
    assert.equal(rejected.facts.localSha, pushedSha);
    assert.equal(rejected.facts.remoteSha, remoteSha);
    assert.match(rejected.reason, /behind/i);
    assert.doesNotMatch(rejected.reason, /diverged/i);
    assert.ok(rejected.facts.recoveryCommands.some((c) => /rebase/i.test(c)));
    assert.ok(!rejected.facts.recoveryCommands.some((c) => c.includes("force-with-lease")));
  }

  fs.rmSync(dev.path, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", branch], { cwd: repo });
});

test("NOT-220: diverged push with remote tip == last known head and patch-equivalent remote commits recovers via the lease pin", async () => {
  const branch = "issue-push-lease";
  const dev = await createRoleWorktree({
    repo,
    role: "developer",
    sessionId: "s-dev-push-lease",
    ref: "main",
    newBranch: branch,
  });
  const commitFile = (cwd: string, name: string, content: string, message: string) => {
    fs.writeFileSync(path.join(cwd, name), content);
    git(cwd, "add", ".");
    git(cwd, "commit", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  const base = commitFile(dev.path, "base.txt", "base\n", "base");
  assert.deepEqual(await pushBranch({ worktreePath: dev.path, branch }), { ok: true });

  // The reviewed remote head: two commits Dealer recorded as its last known head.
  const other = freshOtherClone("dealer-wt-lease-other-");
  git(other, "fetch", "-q", "origin", branch);
  git(other, "checkout", branch);
  // Past dates: the local cherry-picks below (made "now") can never collide with
  // these SHAs, however fast the test runs.
  const r1 = commitFileAs(other, "r1.txt", "r1\n", "remote1", PAST_DATES);
  const remoteSha = commitFileAs(other, "r2.txt", "r2\n", "remote2", PAST_DATES);
  git(other, "push", "origin", branch);

  // Local rebuild: the same patches (cherry-picked, so new SHAs) plus one new commit.
  git(dev.path, "fetch", "origin", branch);
  git(dev.path, "reset", "--hard", base);
  git(dev.path, "cherry-pick", r1);
  git(dev.path, "cherry-pick", remoteSha);
  const localSha = commitFile(dev.path, "new.txt", "new\n", "new work");
  assert.notEqual(localSha, remoteSha);
  // Drop upstream tracking so the test proves the LEASE push sets it like the plain push.
  git(dev.path, "branch", "--unset-upstream");

  const result = await pushBranch({ worktreePath: dev.path, branch, lastKnownHeadSha: remoteSha });
  assert.equal(result.ok, true);
  if (result.ok) {
    // Audit facts: the rewrite pins old -> new SHA.
    assert.deepEqual(result.leasePush, { oldSha: remoteSha, newSha: localSha });
  }
  assert.equal(git(remote, "rev-parse", branch), localSha, "the lease push must publish the local tip");
  assert.equal(
    git(dev.path, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"),
    `origin/${branch}`,
    "the lease retry must set upstream tracking like the plain push"
  );

  fs.rmSync(dev.path, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", branch], { cwd: repo });
});

test("NOT-220: remote tip past the last known head keeps today's escalation — no force push attempted", async () => {
  const branch = "issue-push-lease-moved";
  const dev = await createRoleWorktree({
    repo,
    role: "developer",
    sessionId: "s-dev-push-lease-moved",
    ref: "main",
    newBranch: branch,
  });
  fs.writeFileSync(path.join(dev.path, "base.txt"), "base\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "base");
  const base = git(dev.path, "rev-parse", "HEAD");
  assert.deepEqual(await pushBranch({ worktreePath: dev.path, branch }), { ok: true });

  const other = freshOtherClone("dealer-wt-lease-moved-");
  git(other, "fetch", "-q", "origin", branch);
  git(other, "checkout", branch);
  fs.writeFileSync(path.join(other, "r1.txt"), "r1\n");
  git(other, "add", ".");
  git(other, "commit", "-m", "remote1");
  git(other, "push", "origin", branch);
  const knownHead = git(other, "rev-parse", "HEAD");
  // Someone else pushes after Dealer's last known head.
  fs.writeFileSync(path.join(other, "r2.txt"), "r2\n");
  git(other, "add", ".");
  git(other, "commit", "-m", "remote2");
  git(other, "push", "origin", branch);
  const movedSha = git(other, "rev-parse", "HEAD");

  // Local diverges with genuinely different content.
  git(dev.path, "fetch", "origin", branch);
  git(dev.path, "reset", "--hard", base);
  fs.writeFileSync(path.join(dev.path, "local.txt"), "local\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "local");

  const result = await pushBranch({ worktreePath: dev.path, branch, lastKnownHeadSha: knownHead });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.rejected, true);
    assert.ok(result.facts);
    assert.equal(result.facts.relationship, "diverged");
    assert.equal(result.facts.remoteSha, movedSha);
  }
  assert.equal(
    git(remote, "rev-parse", branch),
    movedSha,
    "no force push may run once the remote moved past the known head"
  );

  fs.rmSync(dev.path, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", branch], { cwd: repo });
});

test("NOT-220: a remote-only commit with different content escalates — no force push attempted", async () => {
  const branch = "issue-push-lease-content";
  const dev = await createRoleWorktree({
    repo,
    role: "developer",
    sessionId: "s-dev-push-lease-content",
    ref: "main",
    newBranch: branch,
  });
  fs.writeFileSync(path.join(dev.path, "base.txt"), "base\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "base");
  const base = git(dev.path, "rev-parse", "HEAD");
  assert.deepEqual(await pushBranch({ worktreePath: dev.path, branch }), { ok: true });

  const other = freshOtherClone("dealer-wt-lease-content-");
  git(other, "fetch", "-q", "origin", branch);
  git(other, "checkout", branch);
  fs.writeFileSync(path.join(other, "remote.txt"), "remote work\n");
  git(other, "add", ".");
  git(other, "commit", "-m", "remote-only");
  git(other, "push", "origin", branch);
  const remoteSha = git(other, "rev-parse", "HEAD");

  // Local diverges with content that matches nothing on the remote.
  git(dev.path, "fetch", "origin", branch);
  git(dev.path, "reset", "--hard", base);
  fs.writeFileSync(path.join(dev.path, "local.txt"), "local work\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "local-only");

  const result = await pushBranch({ worktreePath: dev.path, branch, lastKnownHeadSha: remoteSha });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.rejected, true);
    assert.ok(result.facts);
    assert.equal(result.facts.relationship, "diverged");
    assert.equal(result.facts.remoteSha, remoteSha);
  }
  assert.equal(
    git(remote, "rev-parse", branch),
    remoteSha,
    "a remote-only commit without a local equivalent must never be overwritten"
  );

  fs.rmSync(dev.path, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", branch], { cwd: repo });
});

test("NOT-220: a lease pin for a SHA origin has left behind fails instead of overwriting — the race escalates", async () => {
  const branch = "issue-push-lease-race";
  const dev = await createRoleWorktree({
    repo,
    role: "developer",
    sessionId: "s-dev-push-lease-race",
    ref: "main",
    newBranch: branch,
  });
  fs.writeFileSync(path.join(dev.path, "base.txt"), "base\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "base");
  const base = git(dev.path, "rev-parse", "HEAD");
  assert.deepEqual(await pushBranch({ worktreePath: dev.path, branch }), { ok: true });

  const other = freshOtherClone("dealer-wt-lease-race-");
  git(other, "fetch", "-q", "origin", branch);
  git(other, "checkout", branch);
  commitFileAs(other, "r1.txt", "r1\n", "remote1", PAST_DATES);
  git(other, "push", "origin", branch);
  const knownHead = git(other, "rev-parse", "HEAD");

  // Local rebuild, patch-equivalent to the remote tip plus new work — eligible for now.
  git(dev.path, "fetch", "origin", branch);
  git(dev.path, "reset", "--hard", base);
  git(dev.path, "cherry-pick", knownHead);
  fs.writeFileSync(path.join(dev.path, "new.txt"), "new\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "new work");

  // Capture the fetched tip via a plain rejection (no known head, so no retry) …
  const stale = await pushBranch({ worktreePath: dev.path, branch });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.facts?.remoteSha, knownHead);

  // … then origin moves before the lease push runs: the stale pin must fail.
  fs.writeFileSync(path.join(other, "r2.txt"), "r2\n");
  git(other, "add", ".");
  git(other, "commit", "-m", "remote2");
  git(other, "push", "origin", branch);
  const movedSha = git(other, "rev-parse", "HEAD");

  const raced = await pushWithLease({
    cwd: dev.path,
    branch,
    localRef: "HEAD",
    expectedRemoteSha: knownHead,
  });
  assert.equal(raced.ok, false, "a lease pinned to a superseded SHA must fail");
  assert.equal(
    git(remote, "rev-parse", branch),
    movedSha,
    "the stale lease must not overwrite the new tip"
  );

  // And the full path now escalates against the fresh tip instead of force-pushing.
  const escalated = await pushBranch({ worktreePath: dev.path, branch, lastKnownHeadSha: knownHead });
  assert.equal(escalated.ok, false);
  if (!escalated.ok) {
    assert.equal(escalated.rejected, true);
    assert.equal(escalated.facts?.remoteSha, movedSha);
  }
  assert.equal(git(remote, "rev-parse", branch), movedSha);

  fs.rmSync(dev.path, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", branch], { cwd: repo });
});

test("NOT-220: a remote-only merge commit is never lease-pushed even when cherry proves its side equivalent", async () => {
  // `git cherry` never lists merge commits, so cherry alone would approve this range
  // (the side commit is patch-equivalent locally) while saying nothing about the merge
  // itself — a GitHub-style 'Update branch' merge must keep today's escalation.
  const branch = "issue-push-lease-merge";
  const dev = await createRoleWorktree({
    repo,
    role: "developer",
    sessionId: "s-dev-push-lease-merge",
    ref: "main",
    newBranch: branch,
  });
  fs.writeFileSync(path.join(dev.path, "app.txt"), "v1\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "base");
  const base = git(dev.path, "rev-parse", "HEAD");
  assert.deepEqual(await pushBranch({ worktreePath: dev.path, branch }), { ok: true });

  // Local rebuilds the same change directly on the branch.
  git(dev.path, "reset", "--hard", base);
  fs.writeFileSync(path.join(dev.path, "app.txt"), "v1\npatched\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "patch app");

  // Remote carries the identical patch on a side branch, merged with --no-ff.
  const other = freshOtherClone("dealer-wt-lease-merge-");
  git(other, "fetch", "-q", "origin", branch);
  git(other, "checkout", branch);
  git(other, "checkout", "-b", "side");
  fs.writeFileSync(path.join(other, "app.txt"), "v1\npatched\n");
  git(other, "add", ".");
  git(other, "commit", "-m", "patch app on side");
  git(other, "checkout", branch);
  git(other, "merge", "--no-ff", "-m", "merge side", "side");
  git(other, "push", "origin", branch);
  const mergeSha = git(other, "rev-parse", "HEAD");

  const result = await pushBranch({ worktreePath: dev.path, branch, lastKnownHeadSha: mergeSha });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.rejected, true);
    assert.ok(result.facts);
    assert.equal(result.facts.relationship, "diverged");
    assert.equal(result.facts.remoteSha, mergeSha);
  }
  assert.equal(
    git(remote, "rev-parse", branch),
    mergeSha,
    "a remote-only merge commit must never be lease-overwritten"
  );

  fs.rmSync(dev.path, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", branch], { cwd: repo });
});

test("NOT-220: a remote-only range of pure merges (empty cherry output) proves nothing and escalates", async () => {
  // Both sides merged the same upstream tip and got different merge SHAs: the only
  // remote-only commit is the remote merge itself, so `git cherry` prints nothing —
  // an empty output must not count as "all equivalent".
  const branch = "issue-push-lease-merges";
  const dev = await createRoleWorktree({
    repo,
    role: "developer",
    sessionId: "s-dev-push-lease-merges",
    ref: "main",
    newBranch: branch,
  });
  fs.writeFileSync(path.join(dev.path, "base.txt"), "base\n");
  git(dev.path, "add", ".");
  git(dev.path, "commit", "-m", "base");
  assert.deepEqual(await pushBranch({ worktreePath: dev.path, branch }), { ok: true });

  // A shared upstream commit both sides will merge.
  git(repo, "checkout", "-q", "main");
  fs.writeFileSync(path.join(repo, "upstream.txt"), "upstream\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "upstream");
  git(repo, "push", "-q", "origin", "main");

  const other = freshOtherClone("dealer-wt-lease-merges-");
  git(other, "fetch", "-q", "origin", branch);
  git(other, "checkout", branch);
  git(other, "fetch", "origin", "main");
  // Past dates: the local merge below (made "now") must get a different merge SHA.
  gitEnv(other, PAST_DATES, "merge", "--no-ff", "-m", "merge main", "origin/main");
  git(other, "push", "origin", branch);
  const mergeSha = git(other, "rev-parse", "HEAD");

  // Local merges the same upstream tip — same content, different merge SHA.
  git(dev.path, "fetch", "origin", "main");
  git(dev.path, "fetch", "origin", branch);
  git(dev.path, "merge", "--no-ff", "-m", "merge main", "origin/main");

  const result = await pushBranch({ worktreePath: dev.path, branch, lastKnownHeadSha: mergeSha });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.rejected, true);
    assert.ok(result.facts);
    assert.equal(result.facts.relationship, "diverged");
    assert.equal(result.facts.remoteSha, mergeSha);
  }
  assert.equal(
    git(remote, "rev-parse", branch),
    mergeSha,
    "an unproven merge-only range must never be lease-overwritten"
  );

  fs.rmSync(dev.path, { recursive: true, force: true });
  fs.rmSync(other, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", branch], { cwd: repo });
  // This test advanced origin/main. Keep the shared `issue-1` fixture (which carries
  // its own salvage commits) based on it, so later reuse tests exercise a branch that
  // already contains its base (a divergent one merges the base before launch, NOT-987).
  const sync = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-sync-issue1-"));
  fs.rmSync(sync, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "add", "-q", sync, "issue-1"], { cwd: repo }));
  git(sync, "merge", "-q", "--no-edit", "main");
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "remove", sync], { cwd: repo }));
});

test("inspectLeftoverWorktree classifies missing / clean / dirty", async () => {
  assert.equal(await inspectLeftoverWorktree("/no/such/path"), "missing");
  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-dev4", ref: "issue-1" });
  assert.equal(await inspectLeftoverWorktree(dev.path), "clean");
  fs.writeFileSync(path.join(dev.path, "x.txt"), "y");
  assert.equal(await inspectLeftoverWorktree(dev.path), "dirty_or_unpushed");
  fs.rmSync(dev.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("findWorktreeForBranch finds the checkout holding a branch and returns null for an untouched one", async () => {
  assert.equal(await findWorktreeForBranch(repo, "issue-1"), null);
  const dev = await createRoleWorktree({ repo, role: "developer", sessionId: "s-find1", ref: "issue-1" });
  assert.equal(await findWorktreeForBranch(repo, "issue-1"), dev.path);
  // A detached (reviewer) checkout carries no `branch` line and must never match.
  const rev = await createRoleWorktree({ repo, role: "reviewer", sessionId: "s-find2", ref: "HEAD" });
  assert.equal(await findWorktreeForBranch(repo, "issue-1"), dev.path);
  await safeRemoveWorktree({ repo, path: rev.path, role: "reviewer" });
  fs.rmSync(dev.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("resolveDeveloperWorktree creates a fresh worktree when the branch isn't checked out anywhere", async () => {
  const resolved = await resolveDeveloperWorktree({
    repo,
    sessionId: "s-resolve-new",
    branchName: "issue-resolve-new",
    baseBranch: "main",
    reuseBranch: false,
  });
  assert.equal(resolved.kind, "created");
  assert.ok(fs.existsSync(resolved.path));
  fs.rmSync(resolved.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
  execFileSync("git", ["branch", "-D", "issue-resolve-new"], { cwd: repo });
});

test("resolveDeveloperWorktree reuses a clean leftover worktree from an earlier session on the same branch", async () => {
  // Simulates the exact NOT-88 repro: an earlier round's `createRoleWorktree` (keyed by its
  // OLD sessionId) is still on disk, clean, holding the branch — a plain `git worktree add`
  // for a NEW session id would collide with it ("already used by worktree").
  const leftover = await createRoleWorktree({ repo, role: "developer", sessionId: "s-leftover-clean", ref: "issue-1" });
  const resolved = await resolveDeveloperWorktree({
    repo,
    sessionId: "s-new-session",
    branchName: "issue-1",
    baseBranch: "main",
    reuseBranch: true,
  });
  assert.equal(resolved.kind, "reused");
  assert.equal(resolved.path, leftover.path);
  fs.rmSync(leftover.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("resolveDeveloperWorktree reports a conflict — with recovery commands — for a dirty leftover, never force-removing it", async () => {
  const leftover = await createRoleWorktree({ repo, role: "developer", sessionId: "s-leftover-dirty", ref: "issue-1" });
  fs.writeFileSync(path.join(leftover.path, "uncommitted.txt"), "still here\n");

  const resolved = await resolveDeveloperWorktree({
    repo,
    sessionId: "s-new-session-2",
    branchName: "issue-1",
    baseBranch: "main",
    reuseBranch: true,
  });
  assert.equal(resolved.kind, "conflict");
  if (resolved.kind === "conflict") {
    assert.equal(resolved.path, leftover.path);
    assert.match(resolved.reason, /uncommitted changes/);
    assert.ok(resolved.recoveryCommands.some((c) => c.includes(leftover.path)));
  }
  assert.ok(fs.existsSync(leftover.path), "a dirty leftover must never be force-removed by resolution");

  // Calling it again with nothing changed must report the SAME conflict, not loop into a
  // different failure mode or silently clear it — this is what breaks the "Resume loops"
  // bug into an actionable, stable escalation instead of a fresh crash each time.
  const resolvedAgain = await resolveDeveloperWorktree({
    repo,
    sessionId: "s-new-session-3",
    branchName: "issue-1",
    baseBranch: "main",
    reuseBranch: true,
  });
  assert.equal(resolvedAgain.kind, "conflict");
  if (resolvedAgain.kind === "conflict") assert.equal(resolvedAgain.path, leftover.path);

  fs.rmSync(leftover.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("resolveDeveloperWorktree prunes a stale (directory-deleted) leftover and creates a fresh worktree", async () => {
  const leftover = await createRoleWorktree({ repo, role: "developer", sessionId: "s-leftover-stale", ref: "issue-1" });
  // Delete the directory directly, bypassing `git worktree remove` — leaves a stale
  // administrative entry in `.git/worktrees` that `git worktree list` still reports.
  fs.rmSync(leftover.path, { recursive: true, force: true });

  const resolved = await resolveDeveloperWorktree({
    repo,
    sessionId: "s-new-session-4",
    branchName: "issue-1",
    baseBranch: "main",
    reuseBranch: true,
  });
  assert.equal(resolved.kind, "created");
  assert.ok(fs.existsSync(resolved.path));
  fs.rmSync(resolved.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("resolveDeveloperWorktree treats an on-disk leftover whose git status can't be read as a conflict, never as a safe-to-recreate stale entry", async () => {
  // A review round found: inspectLeftoverWorktree maps ANY `git status` failure to
  // "missing" — including a leftover that is very much still on disk but whose checkout is
  // corrupt/unreadable for some other reason. Treating that as a harmless stale entry would
  // prune (a no-op, since the directory IS there) and fall through to `addWorktree`, which
  // collides identically with the still-registered worktree — a narrower repeat of the exact
  // loop this function exists to close.
  const leftover = await createRoleWorktree({ repo, role: "developer", sessionId: "s-leftover-corrupt", ref: "issue-1" });
  // Overwriting (not deleting) the worktree's `.git` file pointer keeps `git worktree
  // prune` from reclaiming the entry (its own liveness check passes — the file exists) while
  // `git status` inside the worktree now fails outright, reproducing "still registered and
  // on disk, but status unreadable" without deleting anything prune itself would notice.
  fs.writeFileSync(path.join(leftover.path, ".git"), "gitdir: /nonexistent/path/that/does/not/exist\n");
  assert.equal(await inspectLeftoverWorktree(leftover.path), "missing", "sanity: a broken .git link reports as 'missing' too, not just a deleted directory");

  const resolved = await resolveDeveloperWorktree({
    repo,
    sessionId: "s-new-session-5",
    branchName: "issue-1",
    baseBranch: "main",
    reuseBranch: true,
  });
  assert.equal(resolved.kind, "conflict");
  if (resolved.kind === "conflict") {
    assert.equal(resolved.path, leftover.path);
    assert.match(resolved.reason, /could not be determined/);
  }
  assert.ok(fs.existsSync(leftover.path), "never removed out from under an undetermined leftover");

  fs.rmSync(leftover.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("resolveDeveloperWorktree reports a conflict for a branch checked out outside the coordinator's managed worktrees, without touching it", async () => {
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-external-"));
  execFileSync("git", ["worktree", "add", external, "issue-1"], { cwd: repo });
  try {
    const resolved = await resolveDeveloperWorktree({
      repo,
      sessionId: "s-new-session-external",
      branchName: "issue-1",
      baseBranch: "main",
      reuseBranch: true,
    });
    assert.equal(resolved.kind, "conflict");
    if (resolved.kind === "conflict") {
      assert.equal(fs.realpathSync(resolved.path), fs.realpathSync(external));
      assert.match(resolved.reason, /outside the coordinator/);
    }
    assert.ok(fs.existsSync(external), "an externally managed worktree must never be touched or removed");
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", external], { cwd: repo });
  }
});

// ---------------------------------------------------------------- NOT-127: owner liveness

test("NOT-127: resolveDeveloperWorktree never adopts a leftover whose owning session is still live (clean or dirty)", async () => {
  const leftover = await createRoleWorktree({ repo, role: "developer", sessionId: "s-live-owner", ref: "issue-1" });
  // Clean leftover — pre-NOT-127 this would have been silently reused.
  const clean = await resolveDeveloperWorktree({
    repo,
    sessionId: "s-new-live-clean",
    branchName: "issue-1",
    baseBranch: "main",
    reuseBranch: true,
    ownerLiveness: () => ({ state: "alive", sessionId: "s-live-owner" }),
  });
  assert.equal(clean.kind, "live_owner");
  if (clean.kind === "live_owner") {
    assert.equal(clean.path, leftover.path);
    assert.equal(clean.ownerSessionId, "s-live-owner");
    assert.match(clean.reason, /live process/);
  }

  // Dirty leftover — pre-NOT-127 this would have escalated as worktree_conflict.
  fs.writeFileSync(path.join(leftover.path, "wip.txt"), "owner still typing\n");
  const dirty = await resolveDeveloperWorktree({
    repo,
    sessionId: "s-new-live-dirty",
    branchName: "issue-1",
    baseBranch: "main",
    reuseBranch: true,
    ownerLiveness: () => ({ state: "alive", sessionId: "s-live-owner" }),
  });
  assert.equal(dirty.kind, "live_owner");
  if (dirty.kind === "live_owner") assert.equal(dirty.path, leftover.path);
  assert.ok(fs.existsSync(leftover.path), "live owner's worktree must never be removed");

  fs.rmSync(leftover.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("NOT-127: resolveDeveloperWorktree still reuses a clean leftover when the owning session is dead", async () => {
  const leftover = await createRoleWorktree({ repo, role: "developer", sessionId: "s-dead-clean", ref: "issue-1" });
  const resolved = await resolveDeveloperWorktree({
    repo,
    sessionId: "s-new-dead-clean",
    branchName: "issue-1",
    baseBranch: "main",
    reuseBranch: true,
    ownerLiveness: () => ({ state: "dead" }),
  });
  assert.equal(resolved.kind, "reused");
  assert.equal(resolved.path, leftover.path);
  fs.rmSync(leftover.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("NOT-127: resolveDeveloperWorktree still escalates a dirty leftover when the owning session is dead", async () => {
  const leftover = await createRoleWorktree({ repo, role: "developer", sessionId: "s-dead-dirty", ref: "issue-1" });
  fs.writeFileSync(path.join(leftover.path, "abandoned.txt"), "orphan dirt\n");
  const resolved = await resolveDeveloperWorktree({
    repo,
    sessionId: "s-new-dead-dirty",
    branchName: "issue-1",
    baseBranch: "main",
    reuseBranch: true,
    ownerLiveness: () => ({ state: "dead" }),
  });
  assert.equal(resolved.kind, "conflict");
  if (resolved.kind === "conflict") {
    assert.equal(resolved.path, leftover.path);
    assert.match(resolved.reason, /uncommitted changes/);
  }
  assert.ok(fs.existsSync(leftover.path), "dead-and-dirty leftover must still never be force-removed");
  fs.rmSync(leftover.path, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

// ---------------------------------------------------------------- NOT-280: dead-predecessor salvage

async function dropWorktree(p: string): Promise<void> {
  fs.rmSync(p, { recursive: true, force: true });
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
}

/** A dirty managed leftover on its own branch: one tracked edit + one untracked file. */
async function dirtyLeftover(branch: string, sessionId: string) {
  git(repo, "branch", branch, "main");
  const leftover = await createRoleWorktree({ repo, role: "developer", sessionId, ref: branch });
  fs.writeFileSync(path.join(leftover.path, "README.md"), "hello\nedited by dead worker\n");
  fs.writeFileSync(path.join(leftover.path, "new-file.txt"), "untracked ticket work\n");
  return leftover;
}

function resolveFor(branch: string, sessionId: string, liveness: { state: "dead"; sessionId?: string } | { state: "alive"; sessionId: string }) {
  return resolveDeveloperWorktree({
    repo,
    sessionId,
    branchName: branch,
    baseBranch: "main",
    reuseBranch: true,
    ownerLiveness: () => liveness,
  });
}

test("NOT-280: a proven-dead predecessor's dirty checkout is salvaged once and reused from the saved tip", async () => {
  const { SALVAGE_RESUME_MESSAGE } = await import("./git-worktree.js");
  const leftover = await dirtyLeftover("issue-280-salvage", "s-280-dead");
  const before = git(leftover.path, "rev-parse", "HEAD");

  const resolved = await resolveFor("issue-280-salvage", "s-280-next", { state: "dead", sessionId: "s-280-dead" });
  assert.equal(resolved.kind, "reused");
  if (resolved.kind !== "reused") return;
  assert.equal(resolved.path, leftover.path);
  assert.ok(resolved.salvage, "salvage evidence is reported");
  assert.equal(resolved.salvage!.predecessorSessionId, "s-280-dead");
  assert.equal(resolved.salvage!.recovered, false);
  assert.equal(resolved.salvage!.message, SALVAGE_RESUME_MESSAGE);

  const head = git(leftover.path, "rev-parse", "HEAD");
  assert.equal(head, resolved.salvage!.commitSha);
  assert.equal(git(leftover.path, "rev-parse", "refs/heads/issue-280-salvage"), head, "the tip is on the issue branch");
  assert.equal(git(repo, "rev-list", "--count", `${before}..${head}`), "1", "exactly one salvage commit");
  const files = git(leftover.path, "show", "--name-only", "--format=", head).split("\n").sort();
  assert.deepEqual(files, ["README.md", "new-file.txt"], "tracked and untracked work both land");
  assert.equal(await isWorktreeClean(leftover.path), true);

  // Restart after the commit landed, before the attempt continued: the saved tip is
  // detected and never re-committed.
  const again = await resolveFor("issue-280-salvage", "s-280-next-2", { state: "dead", sessionId: "s-280-dead" });
  assert.equal(again.kind, "reused");
  if (again.kind === "reused") {
    assert.equal(again.salvage?.commitSha, head);
    assert.equal(again.salvage?.recovered, true);
  }
  assert.equal(git(leftover.path, "rev-parse", "HEAD"), head, "no duplicate commit");
  await dropWorktree(leftover.path);
});

/**
 * Publish `branch` to origin with one extra commit the managed clone has never seen, so any
 * `git fetch` during a refused resolution would leave a remote-tracking ref, a new object, and
 * a rewritten FETCH_HEAD behind in the shared repository.
 */
function publishRemoteOnlyCommit(branch: string): string {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-280-remote-"));
  try {
    execFileSync("git", ["clone", "-q", remote, other]);
    git(other, "config", "user.email", "t@example.com");
    git(other, "config", "user.name", "t");
    git(other, "checkout", "-q", "-b", branch, git(repo, "rev-parse", "main"));
    fs.writeFileSync(path.join(other, "remote-only.txt"), branch);
    git(other, "add", "remote-only.txt");
    git(other, "commit", "-q", "-m", "remote-only");
    git(other, "push", "-q", "origin", `${branch}:refs/heads/${branch}`);
    return git(other, "rev-parse", "HEAD");
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
}

/**
 * Shared-repository state a refused resolution must not change: tracking ref, object store,
 * FETCH_HEAD (a fetch), and the `.git/worktrees` administrative entries (a prune).
 */
function sharedRepoSnapshot(branch: string, remoteSha: string) {
  const gitDir = git(repo, "rev-parse", "--absolute-git-dir");
  const fetchHead = path.join(gitDir, "FETCH_HEAD");
  const adminDir = path.join(gitDir, "worktrees");
  let trackingRef: string | null = null;
  try {
    trackingRef = git(repo, "rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`);
  } catch {
    trackingRef = null;
  }
  let hasRemoteObject = true;
  try {
    git(repo, "cat-file", "-e", remoteSha);
  } catch {
    hasRemoteObject = false;
  }
  return {
    trackingRef,
    hasRemoteObject,
    fetchHead: fs.existsSync(fetchHead) ? fs.readFileSync(fetchHead, "utf8") : null,
    localRef: git(repo, "rev-parse", `refs/heads/${branch}`),
    worktreeAdmin: fs.existsSync(adminDir) ? fs.readdirSync(adminDir).sort() : [],
  };
}

/** A registered worktree whose directory is gone — exactly what `git worktree prune` deletes. */
function staleAdminEntry(branch: string): string {
  const stale = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-280-stale-")), "gone");
  execFileSync("git", ["worktree", "add", "-q", "-b", branch, stale, "main"], { cwd: repo });
  fs.rmSync(path.dirname(stale), { recursive: true, force: true });
  return path.basename(stale);
}

test("NOT-280: live owner, unknown owner, and outside-root checkouts are never mutated", async () => {
  const leftover = await dirtyLeftover("issue-280-live", "s-280-live");
  const staleEntry = staleAdminEntry("issue-280-stale-admin");
  const remoteSha = publishRemoteOnlyCommit("issue-280-live");
  const head = git(leftover.path, "rev-parse", "HEAD");
  const status = git(leftover.path, "status", "--porcelain");
  const shared = sharedRepoSnapshot("issue-280-live", remoteSha);
  assert.equal(shared.trackingRef, null, "precondition: the remote tip has never been fetched");
  assert.equal(shared.hasRemoteObject, false, "precondition: the remote-only object is absent");
  assert.ok(shared.worktreeAdmin.includes(staleEntry), "precondition: a prunable admin entry exists");

  const live = await resolveFor("issue-280-live", "s-280-live-next", { state: "alive", sessionId: "s-280-live" });
  assert.equal(live.kind, "live_owner");
  const unknown = await resolveFor("issue-280-live", "s-280-live-next", { state: "dead" });
  assert.equal(unknown.kind, "conflict");
  assert.equal(git(leftover.path, "rev-parse", "HEAD"), head);
  assert.equal(git(leftover.path, "status", "--porcelain"), status);
  assert.deepEqual(
    sharedRepoSnapshot("issue-280-live", remoteSha),
    shared,
    "no fetch or prune: refs, objects, FETCH_HEAD, .git/worktrees untouched"
  );
  fs.rmSync(leftover.path, { recursive: true, force: true });

  const external = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-280-external-"));
  git(repo, "branch", "issue-280-external", "main");
  const extRemoteSha = publishRemoteOnlyCommit("issue-280-external");
  execFileSync("git", ["worktree", "add", external, "issue-280-external"], { cwd: repo });
  try {
    fs.writeFileSync(path.join(external, "outside.txt"), "not ours\n");
    const extHead = git(external, "rev-parse", "HEAD");
    const extShared = sharedRepoSnapshot("issue-280-external", extRemoteSha);
    const resolved = await resolveFor("issue-280-external", "s-280-ext", { state: "dead", sessionId: "s-280-ext-owner" });
    assert.equal(resolved.kind, "conflict");
    assert.equal(git(external, "rev-parse", "HEAD"), extHead);
    assert.equal(git(external, "status", "--porcelain"), "?? outside.txt");
    assert.deepEqual(sharedRepoSnapshot("issue-280-external", extRemoteSha), extShared);
    assert.ok(extShared.worktreeAdmin.includes(staleEntry), "stale admin entry survives the outside-root refusal");
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", external], { cwd: repo });
  }
  await withRepoLock(repo, async () => execFileSync("git", ["worktree", "prune"], { cwd: repo }));
});

test("NOT-280: salvagePredecessorWorktree refuses a checkout whose branch identity does not match, without mutating it", async () => {
  const { salvagePredecessorWorktree } = await import("./git-worktree.js");
  const leftover = await dirtyLeftover("issue-280-identity", "s-280-identity");
  const head = git(leftover.path, "rev-parse", "HEAD");
  const status = git(leftover.path, "status", "--porcelain");

  const result = await salvagePredecessorWorktree(leftover.path, "issue-280-some-other-issue");
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /not refs\/heads\/issue-280-some-other-issue/);
  assert.equal(git(leftover.path, "rev-parse", "HEAD"), head);
  assert.equal(git(leftover.path, "status", "--porcelain"), status);
  await dropWorktree(leftover.path);
});

/**
 * Commit a tracked `stat.txt` in `worktree`, refresh the index, then bump the file's mtime
 * without changing its content: the index entry is now stat-stale, so a plain `git status`
 * would rewrite the index. Returns a reader of the linked worktree's raw index bytes.
 */
function staleStatIndex(worktree: string): () => Buffer {
  const file = path.join(worktree, "stat.txt");
  fs.writeFileSync(file, "unchanged content\n");
  git(worktree, "add", "stat.txt");
  git(worktree, "commit", "-q", "-m", "stat fixture", "--", "stat.txt");
  fs.utimesSync(file, new Date("2021-01-01T00:00:00Z"), new Date("2021-01-01T00:00:00Z"));
  git(worktree, "update-index", "-q", "--refresh");
  fs.utimesSync(file, new Date("2022-01-01T00:00:00Z"), new Date("2022-01-01T00:00:00Z"));
  const indexPath = path.resolve(worktree, git(worktree, "rev-parse", "--git-path", "index"));
  return () => fs.readFileSync(indexPath);
}

/** Proves the fixture is meaningful: an ordinary `git status` does rewrite this index. */
function assertPlainStatusRewrites(worktree: string, readIndex: () => Buffer, untouched: Buffer): void {
  git(worktree, "status", "--porcelain");
  assert.notDeepEqual(readIndex(), untouched, "fixture: plain git status refreshes the stale stat entry");
}

test("NOT-280: refusals never refresh a stale-stat index (outside root, wrong branch, unknown owner)", async () => {
  const { salvagePredecessorWorktree } = await import("./git-worktree.js");

  // Wrong branch identity: refused before any status read.
  const wrong = await dirtyLeftover("issue-280-stat-identity", "s-280-stat-identity");
  const wrongIndex = staleStatIndex(wrong.path);
  const wrongBefore = wrongIndex();
  const refused = await salvagePredecessorWorktree(wrong.path, "issue-280-stat-other");
  assert.equal(refused.ok, false);
  assert.deepEqual(wrongIndex(), wrongBefore, "wrong-branch refusal left the index byte-identical");
  assertPlainStatusRewrites(wrong.path, wrongIndex, wrongBefore);
  await dropWorktree(wrong.path);

  // Dirty leftover with no known owner: conflict + fingerprint, no index write.
  const unknown = await dirtyLeftover("issue-280-stat-unknown", "s-280-stat-unknown");
  const unknownIndex = staleStatIndex(unknown.path);
  const unknownBefore = unknownIndex();
  const unknownResolved = await resolveFor("issue-280-stat-unknown", "s-280-stat-unknown-next", { state: "dead" });
  assert.equal(unknownResolved.kind, "conflict");
  assert.deepEqual(unknownIndex(), unknownBefore, "unknown-owner refusal left the index byte-identical");
  assertPlainStatusRewrites(unknown.path, unknownIndex, unknownBefore);
  await dropWorktree(unknown.path);

  // Outside the managed root: conflict + fingerprint, no index write.
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-280-stat-external-"));
  git(repo, "branch", "issue-280-stat-external", "main");
  execFileSync("git", ["worktree", "add", "-q", external, "issue-280-stat-external"], { cwd: repo });
  try {
    git(external, "config", "user.email", "t@example.com");
    git(external, "config", "user.name", "t");
    const extIndex = staleStatIndex(external);
    const extBefore = extIndex();
    const resolved = await resolveFor("issue-280-stat-external", "s-280-stat-ext", { state: "dead", sessionId: "s-280-stat-ext-owner" });
    assert.equal(resolved.kind, "conflict");
    if (resolved.kind === "conflict") assert.match(resolved.reason, /outside the coordinator/);
    assert.deepEqual(extIndex(), extBefore, "outside-root refusal left the index byte-identical");
    assertPlainStatusRewrites(external, extIndex, extBefore);
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", external], { cwd: repo });
  }
});

test("NOT-280: a rejecting commit hook leaves the checkout intact and names the git failure; the blocker fingerprint is stable", async () => {
  const leftover = await dirtyLeftover("issue-280-hook", "s-280-hook");
  // Partially staged state must survive the failed attempt exactly.
  git(leftover.path, "add", "README.md");
  const head = git(leftover.path, "rev-parse", "HEAD");
  const status = git(leftover.path, "status", "--porcelain");
  const hooksDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-280-hooks-"));
  fs.writeFileSync(path.join(hooksDir, "pre-commit"), "#!/bin/sh\necho 'policy hook rejects this commit' >&2\nexit 1\n", { mode: 0o755 });
  git(repo, "config", "core.hooksPath", hooksDir);
  try {
    const first = await resolveFor("issue-280-hook", "s-280-hook-next", { state: "dead", sessionId: "s-280-hook" });
    assert.equal(first.kind, "conflict");
    if (first.kind !== "conflict") return;
    assert.match(first.reason, /policy hook rejects this commit/);
    assert.match(first.reason, /git .*commit/);
    assert.ok(first.reason.includes(leftover.path));
    assert.ok(first.fingerprint);
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), head);
    assert.equal(git(leftover.path, "status", "--porcelain"), status, "files and index left exactly as found");

    const second = await resolveFor("issue-280-hook", "s-280-hook-next-2", { state: "dead", sessionId: "s-280-hook" });
    assert.equal(second.kind, "conflict");
    if (second.kind === "conflict") assert.equal(second.fingerprint, first.fingerprint, "unchanged blocker → same fingerprint");

    fs.writeFileSync(path.join(leftover.path, "operator-touch.txt"), "changed\n");
    const third = await resolveFor("issue-280-hook", "s-280-hook-next-3", { state: "dead", sessionId: "s-280-hook" });
    if (third.kind === "conflict") assert.notEqual(third.fingerprint, first.fingerprint, "changed state → new fingerprint");
  } finally {
    git(repo, "config", "--unset", "core.hooksPath");
    fs.rmSync(hooksDir, { recursive: true, force: true });
  }
  await dropWorktree(leftover.path);
});

test("NOT-280: a failed index rollback after a rejected salvage commit is reported, and the checkout is preserved", async () => {
  const leftover = await dirtyLeftover("issue-280-rollback", "s-280-rollback");
  const head = git(leftover.path, "rev-parse", "HEAD");
  const worktreeGitDir = git(leftover.path, "rev-parse", "--absolute-git-dir");
  const hooksDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-280-rollback-hooks-"));
  // The hook rejects the commit AND leaves the worktree's git dir unwritable, so the
  // salvage's `git read-tree` cannot take index.lock to restore the pre-salvage index.
  fs.writeFileSync(
    path.join(hooksDir, "pre-commit"),
    `#!/bin/sh\nchmod a-w '${worktreeGitDir}'\necho 'hook rejects and locks the index' >&2\nexit 1\n`,
    { mode: 0o755 }
  );
  git(repo, "config", "core.hooksPath", hooksDir);
  try {
    const resolved = await resolveFor("issue-280-rollback", "s-280-rollback-next", { state: "dead", sessionId: "s-280-rollback" });
    assert.equal(resolved.kind, "conflict");
    if (resolved.kind !== "conflict") return;
    assert.match(resolved.reason, /hook rejects and locks the index/, "names the commit failure");
    assert.match(resolved.reason, /restoring the index afterwards also failed \(git read-tree [0-9a-f]{40}\)/, "names the failing cleanup step");
    assert.match(resolved.reason, /index\.lock/, "carries the read-tree stderr");
    assert.match(resolved.reason, /staging remains/);
    assert.ok(resolved.reason.includes(leftover.path));
    assert.doesNotMatch(resolved.reason, /left intact/);
    assert.ok(fs.existsSync(leftover.path), "checkout preserved, not removed");
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), head, "no commit landed");
    assert.equal(fs.readFileSync(path.join(leftover.path, "README.md"), "utf8"), "hello\nedited by dead worker\n");
    assert.equal(fs.readFileSync(path.join(leftover.path, "new-file.txt"), "utf8"), "untracked ticket work\n");
  } finally {
    fs.chmodSync(worktreeGitDir, 0o755);
    fs.rmSync(path.join(worktreeGitDir, "index.lock"), { force: true });
    git(repo, "config", "--unset", "core.hooksPath");
    fs.rmSync(hooksDir, { recursive: true, force: true });
  }
  await dropWorktree(leftover.path);
});

// ---------------------------------------------------------------- NOT-197: fresh base

/** An isolated repo + file remote pair, so tests can move or break origin without
 * touching the module-level fixture every other test shares. NOT-1117: both
 * halves are copies of the once-built templates (one set-url spawn) instead of
 * a fresh init/commit/bare/push sequence per call. */
function makeIsoRepoPair(tag: string): { isoRepo: string; isoRemote: string } {
  const isoRepo = fs.mkdtempSync(path.join(os.tmpdir(), `dealer-wt197-repo-${tag}-`));
  fs.cpSync(isoTemplateRepo, isoRepo, { recursive: true });
  const isoRemote = fs.mkdtempSync(path.join(os.tmpdir(), `dealer-wt197-remote-${tag}-`));
  fs.cpSync(isoTemplateRemote, isoRemote, { recursive: true });
  git(isoRepo, "remote", "set-url", "origin", isoRemote);
  return { isoRepo, isoRemote };
}

/** Advance origin/main from a separate clone so the repo's own local main stays stale. */
function advanceOriginMain(isoRemote: string, file: string): string {
  const other = freshIsoOther(isoRemote, "dealer-wt197-other-");
  try {
    fs.writeFileSync(path.join(other, file), "upstream\n");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "upstream change");
    git(other, "push", "-q", "origin", "main");
    return git(other, "rev-parse", "HEAD");
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
}

async function removeIsoWorktree(isoRepo: string, worktreePath: string, branch: string): Promise<void> {
  fs.rmSync(worktreePath, { recursive: true, force: true });
  await withRepoLock(isoRepo, async () => execFileSync("git", ["worktree", "prune"], { cwd: isoRepo }));
  execFileSync("git", ["branch", "-D", branch], { cwd: isoRepo });
}

test("NOT-197: a fresh developer branch starts from the fetched origin/<base>, not the stale local base", async () => {
  const { isoRepo, isoRemote } = makeIsoRepoPair("fresh");
  try {
    const staleLocalMain = git(isoRepo, "rev-parse", "main");
    const originTip = advanceOriginMain(isoRemote, "upstream-change.txt");
    assert.notEqual(staleLocalMain, originTip, "the local main must lag origin/main for this test to mean anything");
    assert.equal(git(isoRepo, "rev-parse", "main"), staleLocalMain, "advancing origin must not move the local main");

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-fresh-base",
      branchName: "issue-fresh-base",
      baseBranch: "main",
      reuseBranch: false,
    });
    assert.equal(resolved.kind, "created");
    if (resolved.kind !== "created") return;
    assert.equal(resolved.baseSha, originTip, "the recorded base must be the fetched origin/main tip");
    assert.equal(resolved.baseRef, "origin/main");
    assert.equal(
      git(isoRepo, "rev-parse", "issue-fresh-base"),
      originTip,
      "the new branch must start exactly at the origin/main tip, not the stale local main"
    );
    assert.equal(git(isoRepo, "rev-parse", "main"), staleLocalMain, "the stale local base itself is left untouched");
    await removeIsoWorktree(isoRepo, resolved.path, "issue-fresh-base");
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("NOT-362: a seeded Linear branch name that exists nowhere starts round 1 from a fresh base cut", async () => {
  // Round-1 shape after intake seeding: developer-effect computes
  // reuseBranch = true from the seeded issue.branch, but the branch has no
  // local ref and the remote never saw it. Pre-fix this reached
  // `git worktree add <path> <branch>` with no newBranch and git rejected the
  // unknown ref; now it cuts the seeded name fresh from the fetched base.
  const { isoRepo, isoRemote } = makeIsoRepoPair("362seed");
  const branch = "yusukemuraoka/ate-4-some-work";
  try {
    assert.equal(await branchExists(isoRepo, branch), false);
    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-362-seed",
      branchName: branch,
      baseBranch: "main",
      reuseBranch: true,
    });
    assert.equal(resolved.kind, "created");
    if (resolved.kind !== "created") return;
    const originTip = git(isoRepo, "rev-parse", "origin/main");
    assert.equal(git(resolved.path, "rev-parse", "HEAD"), originTip);
    assert.equal(git(isoRepo, "rev-parse", branch), originTip);
    await removeIsoWorktree(isoRepo, resolved.path, branch);
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("NOT-197: a failed pre-branch fetch returns base_unavailable and creates no branch", async () => {
  const { isoRepo, isoRemote } = makeIsoRepoPair("fail");
  try {
    git(isoRepo, "remote", "set-url", "origin", path.join(isoRemote, "does-not-exist.git"));

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-fetch-fail",
      branchName: "issue-no-base",
      baseBranch: "main",
      reuseBranch: false,
    });
    assert.equal(resolved.kind, "base_unavailable");
    if (resolved.kind === "base_unavailable") assert.match(resolved.reason, /fetch/i);
    assert.equal(
      await branchExists(isoRepo, "issue-no-base"),
      false,
      "a failed fetch must never fall back to cutting the branch from the stale local base"
    );
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("NOT-219: the reuse path fetches origin/<branch> first — a failed fetch defers instead of checking out the stale local branch", async () => {
  // Supersedes the NOT-197 expectation that reuse never fetches: starting a repair
  // round from the stale local ref is exactly the false-divergence bug (NOT-219), so
  // a failed fetch returns base_unavailable like the fresh-branch path does.
  const { isoRepo, isoRemote } = makeIsoRepoPair("reuse");
  try {
    git(isoRepo, "branch", "issue-reuse-219");
    // Break origin so thoroughly that any fetch attempt would fail.
    git(isoRepo, "remote", "set-url", "origin", path.join(isoRemote, "does-not-exist.git"));
    const broken = await fetchFreshBase(isoRepo, "main");
    assert.equal(broken.ok, false, "sanity: a fetch against this origin really does fail");

    const before = git(isoRepo, "rev-parse", "issue-reuse-219");
    const leftover = await createRoleWorktree({ repo: isoRepo, role: "developer", sessionId: "s-reuse-left", ref: "issue-reuse-219" });
    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-reuse-new",
      branchName: "issue-reuse-219",
      baseBranch: "main",
      reuseBranch: true,
    });
    assert.equal(resolved.kind, "base_unavailable");
    if (resolved.kind === "base_unavailable") assert.match(resolved.reason, /fetch/i);
    assert.equal(git(isoRepo, "rev-parse", "issue-reuse-219"), before, "a deferred start must not move the local branch");
    assert.ok(fs.existsSync(leftover.path), "a deferred start must not touch the leftover worktree");
    assert.ok(!fs.existsSync(path.join(worktreesRoot(isoRepo), "s-reuse-new-developer")), "no worktree may be created for a deferred start");
    fs.rmSync(leftover.path, { recursive: true, force: true });
    await withRepoLock(isoRepo, async () => execFileSync("git", ["worktree", "prune"], { cwd: isoRepo }));
    execFileSync("git", ["branch", "-D", "issue-reuse-219"], { cwd: isoRepo });
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("NOT-197: fetchFreshBase bounds a hanging fetch with a timeout instead of hanging", async () => {
  const { isoRepo, isoRemote } = makeIsoRepoPair("timeout");
  try {
    // An ssh remote whose "ssh" is a script that sleeps: the fetch can only end when our
    // timeout kills it, so this deterministically exercises the timeout classification.
    const sleeper = path.join(isoRepo, "fake-ssh.sh");
    fs.writeFileSync(sleeper, "#!/bin/sh\nsleep 30\n");
    fs.chmodSync(sleeper, 0o755);
    git(isoRepo, "remote", "set-url", "origin", "ssh://git@example.invalid/repo.git");
    git(isoRepo, "config", "core.sshCommand", sleeper);

    const startedAt = Date.now();
    const result = await fetchFreshBase(isoRepo, "main", 1000);
    const elapsedMs = Date.now() - startedAt;
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /timed out/);
    assert.ok(elapsedMs < 20_000, `the fetch must be bounded (took ${elapsedMs}ms)`);
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- NOT-219: repair from the pushed tip

/** Push commit(s) to origin/<branch> from a separate clone, leaving the repo's own
 * local branch ref stale — the NOT-219 round-1 shape (Dealer pushed HEAD to
 * origin/<branch> while the clone's local ref stayed at its creation point). */
function advanceOriginBranch(isoRemote: string, branch: string, files: string[]): string {
  const other = freshIsoOther(isoRemote, "dealer-wt219-other-");
  try {
    git(other, "fetch", "-q", "origin", branch);
    git(other, "checkout", "-q", branch);
    for (const file of files) {
      fs.writeFileSync(path.join(other, file), "remote work\n");
    }
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "round-1 work");
    git(other, "push", "-q", "origin", branch);
    return git(other, "rev-parse", "HEAD");
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
}

/** Commit on the repo's own local branch without pushing — a local-only tip. */
function commitLocally(isoRepo: string, branch: string, file: string): string {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt219-local-"));
  try {
    execFileSync("git", ["worktree", "add", "-q", wt, branch], { cwd: isoRepo });
    fs.writeFileSync(path.join(wt, file), "local work\n");
    git(wt, "add", ".");
    git(wt, "-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "-m", "local work");
    return git(wt, "rev-parse", "HEAD");
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: isoRepo });
  }
}

test("NOT-219: a repair round starts at the pushed origin/<branch> tip, not the stale local branch", async () => {
  const { isoRepo, isoRemote } = makeIsoRepoPair("219repair");
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", "issue-219-repair", base);
    git(isoRepo, "push", "-q", "origin", "issue-219-repair");
    // Round 1's commits land on the remote while the clone's local ref stays at base.
    const pushedTip = advanceOriginBranch(isoRemote, "issue-219-repair", ["round1-a.txt", "round1-b.txt"]);
    assert.equal(git(isoRepo, "rev-parse", "issue-219-repair"), base, "the local ref must stay stale for this test to mean anything");

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-219-repair",
      branchName: "issue-219-repair",
      baseBranch: "main",
      reuseBranch: true,
    });
    assert.equal(resolved.kind, "created");
    if (resolved.kind !== "created") return;
    const head = git(resolved.path, "rev-parse", "HEAD");
    assert.equal(head, pushedTip, "the repair worktree must start at the pushed tip, not the stale base");
    assert.equal(
      git(resolved.path, "rev-list", "--count", "origin/issue-219-repair..HEAD"),
      "0"
    );
    assert.equal(
      git(isoRepo, "rev-parse", "issue-219-repair"),
      pushedTip,
      "the stale local ref is advanced to the pushed tip"
    );
    await removeIsoWorktree(isoRepo, resolved.path, "issue-219-repair");
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("NOT-219: a repair round cuts the local branch at the pushed tip when the clone has no local ref for it", async () => {
  // The exact incident shape: round 1 committed on a side branch, so the local
  // issue branch was never even created — only origin/<branch> (what Dealer pushed)
  // knows the tip.
  const { isoRepo, isoRemote } = makeIsoRepoPair("219nolocal");
  try {
    const base = git(isoRepo, "rev-parse", "main");
    const seeder = freshIsoOther(isoRemote, "dealer-wt219-seed-");
    let pushedTip: string;
    try {
      git(seeder, "checkout", "-q", "-b", "issue-219-nolocal", base);
      fs.writeFileSync(path.join(seeder, "round1.txt"), "round-1 work\n");
      git(seeder, "add", ".");
      git(seeder, "commit", "-q", "-m", "round-1 work");
      git(seeder, "push", "-q", "origin", "issue-219-nolocal");
      pushedTip = git(seeder, "rev-parse", "HEAD");
    } finally {
      fs.rmSync(seeder, { recursive: true, force: true });
    }
    await withRepoLock(isoRepo, async () => execFileSync("git", ["fetch", "-q", "origin"], { cwd: isoRepo }));
    assert.equal(await branchExists(isoRepo, "issue-219-nolocal"), false);

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-219-nolocal",
      branchName: "issue-219-nolocal",
      baseBranch: "main",
      reuseBranch: true,
    });
    assert.equal(resolved.kind, "created");
    if (resolved.kind !== "created") return;
    assert.equal(git(resolved.path, "rev-parse", "HEAD"), pushedTip);
    assert.equal(git(resolved.path, "rev-list", "--count", "origin/issue-219-nolocal..HEAD"), "0");
    assert.equal(git(isoRepo, "rev-parse", "issue-219-nolocal"), pushedTip);
    await removeIsoWorktree(isoRepo, resolved.path, "issue-219-nolocal");
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("NOT-219: local commits the remote lacks are preserved, never reset away", async () => {
  const { isoRepo, isoRemote } = makeIsoRepoPair("219diverged");
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", "issue-219-diverged", base);
    git(isoRepo, "push", "-q", "origin", "issue-219-diverged");
    // Diverge: the remote advances (round-1 push) AND the local ref carries a commit
    // the remote lacks.
    const remoteTip = advanceOriginBranch(isoRemote, "issue-219-diverged", ["remote-only.txt"]);
    const localTip = commitLocally(isoRepo, "issue-219-diverged", "local-only.txt");
    assert.notEqual(localTip, remoteTip);

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-219-diverged",
      branchName: "issue-219-diverged",
      baseBranch: "main",
      reuseBranch: true,
    });
    assert.equal(resolved.kind, "created");
    if (resolved.kind !== "created") return;
    assert.equal(
      git(resolved.path, "rev-parse", "HEAD"),
      localTip,
      "the worktree must keep the local tip — its unique commits are never discarded"
    );
    assert.equal(git(isoRepo, "rev-parse", "issue-219-diverged"), localTip, "the local ref itself is untouched");
    await removeIsoWorktree(isoRepo, resolved.path, "issue-219-diverged");
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("NOT-219: reuse with no remote branch yet checks out the local branch without deferring", async () => {
  // A same-round retry whose branch was never pushed: `git fetch origin <branch>`
  // reports "couldn't find remote ref" — that is not a network failure, so the local
  // branch is used as-is instead of deferring.
  const { isoRepo, isoRemote } = makeIsoRepoPair("219unpushed");
  try {
    git(isoRepo, "branch", "issue-219-unpushed");
    const localTip = commitLocally(isoRepo, "issue-219-unpushed", "retry-work.txt");

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-219-unpushed",
      branchName: "issue-219-unpushed",
      baseBranch: "main",
      reuseBranch: true,
    });
    assert.equal(resolved.kind, "created");
    if (resolved.kind !== "created") return;
    assert.equal(git(resolved.path, "rev-parse", "HEAD"), localTip);
    await removeIsoWorktree(isoRepo, resolved.path, "issue-219-unpushed");
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("NOT-219: a clean leftover holding the stale local branch is reused at the pushed tip", async () => {
  const { isoRepo, isoRemote } = makeIsoRepoPair("219leftover");
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", "issue-219-leftover", base);
    git(isoRepo, "push", "-q", "origin", "issue-219-leftover");
    const leftover = await createRoleWorktree({ repo: isoRepo, role: "developer", sessionId: "s-219-left", ref: "issue-219-leftover" });
    const pushedTip = advanceOriginBranch(isoRemote, "issue-219-leftover", ["round1.txt"]);
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), base);

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-219-left-new",
      branchName: "issue-219-leftover",
      baseBranch: "main",
      reuseBranch: true,
    });
    assert.equal(resolved.kind, "reused");
    if (resolved.kind !== "reused") return;
    assert.equal(resolved.path, leftover.path);
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), pushedTip, "the reused leftover advances to the pushed tip");
    fs.rmSync(leftover.path, { recursive: true, force: true });
    await withRepoLock(isoRepo, async () => execFileSync("git", ["worktree", "prune"], { cwd: isoRepo }));
    execFileSync("git", ["branch", "-D", "issue-219-leftover"], { cwd: isoRepo });
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("developer worktree resync: a rewritten remote branch resets a clean leftover with no unpushed commits", async () => {
  // The NOT-1754 incident shape: the developer worktree sits at the head Dealer
  // pushed, the operator rebases (cherry-picks) that work onto the remote with
  // new SHAs and force-pushes while the issue is held, then Resume reuses the
  // leftover. The round must start at the rewritten remote head so the next
  // push descends from the operator's head instead of diverging again.
  const { isoRepo, isoRemote } = makeIsoRepoPair("resyncRewrite");
  const branch = "issue-resync-rewrite";
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", branch, base);
    git(isoRepo, "push", "-q", "origin", branch);
    const leftover = await createRoleWorktree({ repo: isoRepo, role: "developer", sessionId: "s-resync-left", ref: branch });
    // The developer's round-1 work, committed in the leftover and pushed by Dealer.
    fs.writeFileSync(path.join(leftover.path, "work.txt"), "developer work\n");
    git(leftover.path, "add", ".");
    git(leftover.path, "commit", "-q", "-m", "developer work");
    const oldHead = git(leftover.path, "rev-parse", "HEAD");
    git(leftover.path, "push", "-q", "origin", branch);

    // The operator rewrites the branch: same patch, new committer date => new SHA.
    const other = freshIsoOther(isoRemote, "dealer-wt-resync-other-");
    let rewritten: string;
    try {
      git(other, "fetch", "-q", "origin", branch);
      git(other, "checkout", "-q", branch);
      git(other, "reset", "-q", "--hard", base);
      gitEnv(other, { GIT_COMMITTER_DATE: "2021-01-01T00:00:00Z" }, "cherry-pick", oldHead);
      rewritten = git(other, "rev-parse", "HEAD");
      assert.notEqual(rewritten, oldHead, "the rewrite must mint a new SHA for the same patch");
      git(other, "push", "-q", "--force", "origin", branch);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), oldHead, "the held worktree still sits at the pre-rewrite head");

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-resync-new",
      branchName: branch,
      baseBranch: "main",
      reuseBranch: true,
      // The previously pushed PR head Dealer knows about; the worktree HEAD is
      // one rebased commit past it, so the reset must be proven by patch
      // equivalence, not by known-head equality.
      lastKnownHeadSha: base,
    });
    assert.equal(resolved.kind, "reused");
    if (resolved.kind !== "reused") return;
    assert.equal(resolved.path, leftover.path);
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), rewritten, "the reused worktree is reset to the rewritten remote head");
    assert.equal(fs.readFileSync(path.join(leftover.path, "work.txt"), "utf8"), "developer work\n");
    assert.equal(await isWorktreeClean(leftover.path), true);
    fs.rmSync(leftover.path, { recursive: true, force: true });
    await withRepoLock(isoRepo, async () => execFileSync("git", ["worktree", "prune"], { cwd: isoRepo }));
    execFileSync("git", ["branch", "-D", branch], { cwd: isoRepo });
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("developer worktree resync: unpushed local commits refuse the reset and stay held, untouched", async () => {
  // Same rewrite setting, but the leftover carries a commit that was never
  // pushed: resetting to the rewritten remote head would silently destroy it,
  // so resolution must refuse with the named reason, leave HEAD and tree
  // exactly as found, and surface as a conflict (held/needs-human upstream).
  const { isoRepo, isoRemote } = makeIsoRepoPair("resyncUnpushed");
  const branch = "issue-resync-unpushed";
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", branch, base);
    git(isoRepo, "push", "-q", "origin", branch);
    const leftover = await createRoleWorktree({ repo: isoRepo, role: "developer", sessionId: "s-resync-unpushed-left", ref: branch });
    fs.writeFileSync(path.join(leftover.path, "unpushed.txt"), "unpushed work\n");
    git(leftover.path, "add", ".");
    git(leftover.path, "commit", "-q", "-m", "unpushed work");
    const localTip = git(leftover.path, "rev-parse", "HEAD");

    // The remote moves on from the shared base (never containing localTip).
    const remoteTip = advanceOriginBranch(isoRemote, branch, ["remote-only.txt"]);
    assert.notEqual(remoteTip, localTip);

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-resync-unpushed-new",
      branchName: branch,
      baseBranch: "main",
      reuseBranch: true,
      lastKnownHeadSha: base,
    });
    assert.equal(resolved.kind, "conflict");
    if (resolved.kind !== "conflict") return;
    assert.match(resolved.reason, /developer_worktree_unpushed_commits/);
    assert.match(resolved.reason, new RegExp(localTip.slice(0, 12)));
    assert.match(resolved.reason, /unpushed work/);
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), localTip, "the refused resync leaves the worktree HEAD untouched");
    assert.equal(fs.existsSync(path.join(leftover.path, "unpushed.txt")), true);
    assert.equal(await isWorktreeClean(leftover.path), true);
    fs.rmSync(leftover.path, { recursive: true, force: true });
    await withRepoLock(isoRepo, async () => execFileSync("git", ["worktree", "prune"], { cwd: isoRepo }));
    execFileSync("git", ["branch", "-D", branch], { cwd: isoRepo });
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("developer worktree resync: unpushed commits on a local branch ref with no leftover worktree hold as a conflict, no worktree created", async () => {
  // Same operator-rewrite shape as the leftover test above, but the previous
  // round's worktree is gone: only the local `refs/heads/<branch>` ref still
  // carries a commit the (rewritten) remote lacks. Resolution must refuse
  // with the named reason BEFORE creating a worktree from that ref — creating
  // one would silently launch the next round on the unpushed divergent
  // commits. The local ref is preserved untouched for a human.
  const { isoRepo, isoRemote } = makeIsoRepoPair("resyncNoLeftover");
  const branch = "issue-resync-no-leftover";
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", branch, base);
    git(isoRepo, "push", "-q", "origin", branch);
    const localTip = commitLocally(isoRepo, branch, "local-only.txt");
    assert.equal(await findWorktreeForBranch(isoRepo, branch), null, "setup: no leftover worktree holds the branch");

    // The remote moves on from the shared base (never containing localTip).
    const remoteTip = advanceOriginBranch(isoRemote, branch, ["remote-only.txt"]);
    assert.notEqual(remoteTip, localTip);

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-resync-no-leftover-new",
      branchName: branch,
      baseBranch: "main",
      reuseBranch: true,
      lastKnownHeadSha: base,
    });
    assert.equal(resolved.kind, "conflict");
    if (resolved.kind !== "conflict") return;
    assert.match(resolved.reason, /developer_worktree_unpushed_commits/);
    assert.match(resolved.reason, new RegExp(localTip.slice(0, 12)));
    assert.match(resolved.reason, /local work/);
    assert.equal(git(isoRepo, "rev-parse", branch), localTip, "the refused resync leaves the local branch ref untouched");
    assert.equal(
      fs.existsSync(path.join(worktreesRoot(isoRepo), "s-resync-no-leftover-new-developer")),
      false,
      "no developer worktree is created from the unpushed divergent ref"
    );
    execFileSync("git", ["branch", "-D", branch], { cwd: isoRepo });
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("developer worktree resync: a local-ahead leftover is pushed, not reported as rewritten", async () => {
  // Local simply ahead of origin: origin/<branch> is a strict ancestor of the
  // leftover HEAD, so there was no remote rewrite. Resolution must push the
  // local commits (fast-forwarding origin) and reuse the worktree at local
  // HEAD instead of holding with developer_worktree_unpushed_commits.
  const { isoRepo, isoRemote } = makeIsoRepoPair("resyncLocalAhead");
  const branch = "issue-resync-local-ahead";
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", branch, base);
    git(isoRepo, "push", "-q", "origin", branch);
    const leftover = await createRoleWorktree({ repo: isoRepo, role: "developer", sessionId: "s-resync-ahead-left", ref: branch });
    // Round-1 work Dealer pushed (origin tip), then one more local commit.
    fs.writeFileSync(path.join(leftover.path, "work.txt"), "developer work\n");
    git(leftover.path, "add", ".");
    git(leftover.path, "commit", "-q", "-m", "developer work");
    const pushedHead = git(leftover.path, "rev-parse", "HEAD");
    git(leftover.path, "push", "-q", "origin", branch);
    fs.writeFileSync(path.join(leftover.path, "ahead.txt"), "ahead work\n");
    git(leftover.path, "add", ".");
    git(leftover.path, "commit", "-q", "-m", "ahead work");
    const localTip = git(leftover.path, "rev-parse", "HEAD");
    assert.notEqual(localTip, pushedHead, "setup: local is strictly ahead of origin");

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-resync-ahead-new",
      branchName: branch,
      baseBranch: "main",
      reuseBranch: true,
      lastKnownHeadSha: pushedHead,
    });
    assert.equal(resolved.kind, "reused");
    if (resolved.kind !== "reused") return;
    assert.equal(resolved.path, leftover.path);
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), localTip, "the round continues from local HEAD");
    assert.equal(git(leftover.path, "ls-remote", "origin", branch).split(/\s+/)[0], localTip, "the local commits are pushed to origin");
    assert.equal(fs.readFileSync(path.join(leftover.path, "ahead.txt"), "utf8"), "ahead work\n");
    assert.equal(await isWorktreeClean(leftover.path), true);
    fs.rmSync(leftover.path, { recursive: true, force: true });
    await withRepoLock(isoRepo, async () => execFileSync("git", ["worktree", "prune"], { cwd: isoRepo }));
    execFileSync("git", ["branch", "-D", branch], { cwd: isoRepo });
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("developer worktree resync: a local-ahead branch ref with no leftover is pushed, not reported as rewritten", async () => {
  // No-checkout path: origin/<branch> is a strict ancestor of the local branch
  // ref, so resolution must push the local ref (fast-forwarding origin) and
  // create the worktree at local HEAD instead of holding with
  // developer_worktree_unpushed_commits.
  const { isoRepo, isoRemote } = makeIsoRepoPair("resyncLocalAheadRef");
  const branch = "issue-resync-local-ahead-ref";
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", branch, base);
    git(isoRepo, "push", "-q", "origin", branch);
    const localTip = commitLocally(isoRepo, branch, "local-ahead.txt");
    assert.equal(await findWorktreeForBranch(isoRepo, branch), null, "setup: no leftover worktree holds the branch");

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-resync-ahead-ref-new",
      branchName: branch,
      baseBranch: "main",
      reuseBranch: true,
      lastKnownHeadSha: base,
    });
    assert.equal(resolved.kind, "created");
    if (resolved.kind !== "created") return;
    assert.equal(git(resolved.path, "rev-parse", "HEAD"), localTip, "the round continues from local HEAD");
    assert.equal(git(isoRepo, "ls-remote", "origin", branch).split(/\s+/)[0], localTip, "the local commits are pushed to origin");
    assert.equal(fs.readFileSync(path.join(resolved.path, "local-ahead.txt"), "utf8"), "local work\n");
    assert.equal(await isWorktreeClean(resolved.path), true);
    await removeIsoWorktree(isoRepo, resolved.path, branch);
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("developer worktree resync: an ignored file under a directory the rewritten tree tracks as a file refuses the reset, untouched", async () => {
  // Ancestor collision (repair round 3 finding): the leftover holds an IGNORED
  // file at `foo/bar`, and the operator's rewritten tree tracks `foo` as a
  // FILE. Checking only the exact path (`ls-tree <tree> -- foo/bar` finds
  // nothing under a blob `foo`) misses it, so the reset would remove the `foo`
  // directory to write the file — silently erasing `foo/bar`. The resync must
  // refuse as a conflict before any reset, leaving HEAD and `foo/bar` intact.
  const { isoRepo, isoRemote } = makeIsoRepoPair("resyncAncestorCollision");
  const branch = "issue-resync-ancestor-collision";
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", branch, base);
    git(isoRepo, "push", "-q", "origin", branch);
    const leftover = await createRoleWorktree({ repo: isoRepo, role: "developer", sessionId: "s-resync-collision-left", ref: branch });
    // The developer's round-1 work, committed in the leftover and pushed by Dealer.
    // `.gitignore` makes the later `foo/bar` ignored (but not untracked-dirty).
    fs.writeFileSync(path.join(leftover.path, ".gitignore"), "/foo/\n");
    fs.writeFileSync(path.join(leftover.path, "work.txt"), "developer work\n");
    git(leftover.path, "add", ".");
    git(leftover.path, "commit", "-q", "-m", "developer work");
    const oldHead = git(leftover.path, "rev-parse", "HEAD");
    git(leftover.path, "push", "-q", "origin", branch);

    // The operator rewrites the branch: same patch, new SHA — plus `foo` newly
    // tracked as a regular file where the leftover can only hold a directory.
    const other = freshIsoOther(isoRemote, "dealer-wt-resync-collision-other-");
    let rewritten: string;
    try {
      git(other, "fetch", "-q", "origin", branch);
      git(other, "checkout", "-q", branch);
      git(other, "reset", "-q", "--hard", base);
      gitEnv(other, { GIT_COMMITTER_DATE: "2021-01-01T00:00:00Z" }, "cherry-pick", oldHead);
      fs.writeFileSync(path.join(other, "foo"), "operator foo file\n");
      git(other, "add", "foo");
      git(other, "commit", "-q", "-m", "track foo as a file");
      rewritten = git(other, "rev-parse", "HEAD");
      assert.notEqual(rewritten, oldHead, "the rewrite must mint a new SHA for the same patch");
      assert.match(git(other, "ls-tree", "HEAD", "--", "foo"), / blob /, "setup: the rewritten tree tracks foo as a file");
      git(other, "push", "-q", "--force", "origin", branch);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }

    // The ignored local file the reset must not erase. Ignored => status stays
    // clean, so the leftover reaches the resync reset proof.
    fs.mkdirSync(path.join(leftover.path, "foo"));
    fs.writeFileSync(path.join(leftover.path, "foo", "bar"), "ignored local file\n");
    assert.equal(git(leftover.path, "status", "--porcelain"), "", "setup: foo/bar is ignored, so the worktree reads clean");
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), oldHead, "the held worktree still sits at the pre-rewrite head");

    const resolved = await resolveDeveloperWorktree({
      repo: isoRepo,
      sessionId: "s-resync-collision-new",
      branchName: branch,
      baseBranch: "main",
      reuseBranch: true,
      // HEAD is exactly the last pushed head Dealer knows, so only the
      // untracked/ignored collision check stands between here and the reset.
      lastKnownHeadSha: oldHead,
    });
    assert.equal(resolved.kind, "conflict");
    if (resolved.kind !== "conflict") return;
    assert.match(resolved.reason, /unsafe update/);
    assert.match(resolved.reason, /untracked or ignored files the rewritten .* tree would overwrite/);
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), oldHead, "the refused resync leaves the worktree HEAD untouched");
    assert.equal(
      fs.readFileSync(path.join(leftover.path, "foo", "bar"), "utf8"),
      "ignored local file\n",
      "the ignored file beneath the newly tracked `foo` file survives untouched"
    );
    fs.rmSync(leftover.path, { recursive: true, force: true });
    await withRepoLock(isoRepo, async () => execFileSync("git", ["worktree", "prune"], { cwd: isoRepo }));
    execFileSync("git", ["branch", "-D", branch], { cwd: isoRepo });
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("developer worktree resync: work landing after the safety proofs refuses the mutation untouched, a clean resync completes", async () => {
  // Operator round (resync-reset-clobbers-concurrent-work): the proofs that a
  // reset loses nothing run BEFORE the mutation, but blob materialization used
  // to run between them and `reset --hard` — an edit, ignored file, or commit
  // landing in that interval was silently erased by the reset. The mutation
  // itself must now reject late work: this test injects exactly that late work
  // (an uncommitted edit, then a commit, both after the expected head was
  // recorded) directly at the mutation helper resolveDeveloperWorktree calls.
  const { isoRepo, isoRemote } = makeIsoRepoPair("resyncRace");
  const branch = "issue-resync-race";
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", branch, base);
    git(isoRepo, "push", "-q", "origin", branch);
    const leftover = await createRoleWorktree({ repo: isoRepo, role: "developer", sessionId: "s-resync-race-left", ref: branch });
    fs.writeFileSync(path.join(leftover.path, "work.txt"), "developer work\n");
    git(leftover.path, "add", ".");
    git(leftover.path, "commit", "-q", "-m", "developer work");
    const oldHead = git(leftover.path, "rev-parse", "HEAD");
    git(leftover.path, "push", "-q", "origin", branch);

    // The operator rewrites the branch: same patch, new SHA, force-pushed.
    const other = freshIsoOther(isoRemote, "dealer-wt-resync-race-other-");
    let rewritten: string;
    try {
      git(other, "fetch", "-q", "origin", branch);
      git(other, "checkout", "-q", branch);
      git(other, "reset", "-q", "--hard", base);
      gitEnv(other, { GIT_COMMITTER_DATE: "2021-01-01T00:00:00Z" }, "cherry-pick", oldHead);
      rewritten = git(other, "rev-parse", "HEAD");
      assert.notEqual(rewritten, oldHead, "the rewrite must mint a new SHA for the same patch");
      git(other, "push", "-q", "--force", "origin", branch);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }

    // The objects must be local for the helper's tree listing — the caller
    // (resolveDeveloperWorktree) fetches the branch before resyncing.
    git(isoRepo, "fetch", "-q", "origin", branch);

    // Late uncommitted edit on a file the rewrite changes: git's own checkout
    // must refuse to overwrite it, leaving HEAD, branch ref, and edit intact.
    fs.writeFileSync(path.join(leftover.path, "work.txt"), "late edit\n");
    const racedEdit = await resyncCleanWorktreeToRemoteHead({
      worktreePath: leftover.path,
      branch,
      expectedSha: oldHead,
      remoteSha: rewritten,
    });
    assert.equal(racedEdit.kind, "refused", "a late edit must refuse the resync instead of being reset away");
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), oldHead, "the refused resync leaves HEAD untouched");
    assert.equal(git(isoRepo, "rev-parse", `refs/heads/${branch}`), oldHead, "the refused resync leaves the branch ref untouched");
    assert.equal(fs.readFileSync(path.join(leftover.path, "work.txt"), "utf8"), "late edit\n", "the late edit survives untouched");

    // Late commit: HEAD/branch moved past the expected head after the proofs.
    // The expected-head revalidation (and the CAS ref update behind it) must
    // refuse, preserving the commit on the branch.
    git(leftover.path, "add", ".");
    git(leftover.path, "commit", "-q", "-m", "late commit");
    const lateSha = git(leftover.path, "rev-parse", "HEAD");
    const racedCommit = await resyncCleanWorktreeToRemoteHead({
      worktreePath: leftover.path,
      branch,
      expectedSha: oldHead,
      remoteSha: rewritten,
    });
    assert.equal(racedCommit.kind, "refused", "a late commit must refuse the resync");
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), lateSha, "the late commit stays checked out");
    assert.equal(git(isoRepo, "rev-parse", `refs/heads/${branch}`), lateSha, "the late commit is preserved on the branch");

    // Clean again (the test itself discards its late commit): the same call
    // completes the resync — branch attached at the rewritten head, clean.
    git(leftover.path, "reset", "-q", "--hard", oldHead);
    const clean = await resyncCleanWorktreeToRemoteHead({
      worktreePath: leftover.path,
      branch,
      expectedSha: oldHead,
      remoteSha: rewritten,
    });
    assert.equal(clean.kind, "resynced", clean.kind === "refused" ? clean.detail : "");
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), rewritten, "the clean resync lands on the rewritten remote head");
    assert.equal(git(isoRepo, "rev-parse", `refs/heads/${branch}`), rewritten, "the local branch ref moves to the rewritten head");
    assert.equal(git(leftover.path, "symbolic-ref", "HEAD"), `refs/heads/${branch}`, "HEAD is reattached to the branch, not left detached");
    assert.equal(fs.readFileSync(path.join(leftover.path, "work.txt"), "utf8"), "developer work\n");
    assert.equal(await isWorktreeClean(leftover.path), true);
    fs.rmSync(leftover.path, { recursive: true, force: true });
    await withRepoLock(isoRepo, async () => execFileSync("git", ["worktree", "prune"], { cwd: isoRepo }));
    execFileSync("git", ["branch", "-D", branch], { cwd: isoRepo });
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("NOT-219: fastForwardLocalBranchToSha advances a stale ref, creates a missing one, and never discards local-only commits", async () => {
  const { fastForwardLocalBranchToSha } = await import("./git-worktree.js");
  const { isoRepo, isoRemote } = makeIsoRepoPair("219ff");
  try {
    const base = git(isoRepo, "rev-parse", "main");
    git(isoRepo, "branch", "issue-219-ff", base);
    git(isoRepo, "push", "-q", "origin", "issue-219-ff");
    const remoteTip = advanceOriginBranch(isoRemote, "issue-219-ff", ["remote.txt"]);
    // The helper classifies ancestry locally, so the pushed objects must be present
    // (in production the reuse-path fetch / the pushing worktree guarantees this).
    git(isoRepo, "fetch", "-q", "origin", "issue-219-ff");

    assert.equal(await fastForwardLocalBranchToSha({ repo: isoRepo, branch: "issue-219-ff", sha: remoteTip, expectedIssueId: "issue-219" }), true);
    assert.equal(git(isoRepo, "rev-parse", "issue-219-ff"), remoteTip);

    // Missing local ref is created at the pushed SHA.
    execFileSync("git", ["branch", "-D", "issue-219-ff"], { cwd: isoRepo });
    assert.equal(await fastForwardLocalBranchToSha({ repo: isoRepo, branch: "issue-219-ff", sha: remoteTip, expectedIssueId: "issue-219" }), true);
    assert.equal(git(isoRepo, "rev-parse", "issue-219-ff"), remoteTip);

    // Diverged: the local ref carries a commit the pushed SHA lacks — preserved.
    const localTip = commitLocally(isoRepo, "issue-219-ff", "local.txt");
    assert.equal(await fastForwardLocalBranchToSha({ repo: isoRepo, branch: "issue-219-ff", sha: remoteTip, expectedIssueId: "issue-219" }), false);
    assert.equal(git(isoRepo, "rev-parse", "issue-219-ff"), localTip);
    execFileSync("git", ["branch", "-D", "issue-219-ff"], { cwd: isoRepo });
  } finally {
    fs.rmSync(isoRepo, { recursive: true, force: true });
    fs.rmSync(isoRemote, { recursive: true, force: true });
  }
});

test("NOT-197: fetchFreshBase uses the local base as-is when the repo has no origin remote", async () => {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt197-noorigin-"));
  try {
    git(bare, "init", "-b", "main");
    git(bare, "config", "user.email", "test@example.com");
    git(bare, "config", "user.name", "Test");
    fs.writeFileSync(path.join(bare, "README.md"), "hello\n");
    git(bare, "add", ".");
    git(bare, "commit", "-m", "init");

    const result = await fetchFreshBase(bare, "main");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.ref, "main");
      assert.equal(result.sha, git(bare, "rev-parse", "main"));
    }
  } finally {
    fs.rmSync(bare, { recursive: true, force: true });
  }
});

test("NOT-356: readRemoteTip honours timeoutMs and returns null for a stalled remote", async () => {
  const repo = fs.mkdtempSync(path.join(home, "stalled-remote-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  // An `ext::` remote whose helper never answers stands in for a hung network read.
  git("config", "protocol.ext.allow", "always");
  git("remote", "add", "origin", "ext::sh -c 'sleep 30'");
  const started = Date.now();
  const tip = await readRemoteTip({ cwd: repo, branch: "any", timeoutMs: 300 });
  assert.equal(tip, null);
  assert.ok(Date.now() - started < 10_000, "the stalled ls-remote was not cut off by the timeout");
});

// ---------------------------------------------------------------- NOT-917: stale retry refresh

/**
 * The NOT-914 incident shape: a blob-less partial clone (Dealer's managed clone) whose
 * linked developer worktree holds an unmodified retry branch, pushed to origin, five
 * commits behind origin/main — one of them the prerequisite the developer must read.
 */
async function makeStalePartialClone(tag: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `dealer-wt917-${tag}-`)));
  const seed = path.join(root, "seed");
  const origin = path.join(root, "origin.git");
  const clone = path.join(root, "clone");
  const branch = `issue-917-${tag}`;
  fs.mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  git(seed, "config", "user.email", "test@example.com");
  git(seed, "config", "user.name", "Test");
  commitFileAs(seed, "README.md", "hello\n", "init");
  execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  // file:// — a plain local path would ignore --filter and copy every object.
  execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${origin}`, clone]);
  git(clone, "config", "user.email", "test@example.com");
  git(clone, "config", "user.name", "Test");
  git(clone, "branch", branch, "origin/main");
  git(clone, "push", "-q", "origin", branch);
  const staleSha = git(clone, "rev-parse", branch);
  const leftover = await createRoleWorktree({ repo: clone, role: "developer", sessionId: `s-917-${tag}-left`, ref: branch });
  // Five base commits land upstream; the prerequisite is the second.
  git(seed, "pull", "-q", `file://${origin}`, "main");
  for (let i = 1; i <= 5; i++) {
    if (i === 2) commitFileAs(seed, "prereq.ts", "export const PREREQ = 'merged prerequisite';\n", "prerequisite (PR #185)");
    else commitFileAs(seed, `base-${i}.txt`, `base ${i}\n`, `base ${i}`);
  }
  git(seed, "push", "-q", origin, "main");
  const baseTip = git(seed, "rev-parse", "HEAD");
  return { root, origin, clone, branch, staleSha, baseTip, leftover: leftover.path };
}

/** Developer-side network denial: origin vanishes, so any lazy fetch would fail. */
function denyNetwork(fx: { origin: string }): () => void {
  const hidden = `${fx.origin}.denied`;
  fs.renameSync(fx.origin, hidden);
  return () => fs.renameSync(hidden, fx.origin);
}

/** Developer-side shared-Git write denial: the clone's `.git` becomes read-only. */
function denySharedGitWrites(fx: { clone: string }): () => void {
  const gitDir = path.join(fx.clone, ".git");
  execFileSync("chmod", ["-R", "a-w", gitDir]);
  return () => execFileSync("chmod", ["-R", "u+w", gitDir]);
}

function missingInTree(repo: string, rev: string): string[] {
  return git(repo, "rev-list", "--objects", "--no-walk", "--missing=print", rev)
    .split("\n")
    .filter((l) => l.startsWith("?"));
}

function resolve917(
  fx: { clone: string; branch: string },
  sessionId: string,
  divergentBase?: "stop" | "integrate"
) {
  return resolveDeveloperWorktree({
    divergentBase,
    repo: fx.clone,
    sessionId,
    branchName: fx.branch,
    baseBranch: "main",
    reuseBranch: true,
    worktreePath: path.join(worktreesRoot(fx.clone), `${sessionId}-developer`),
    ownerLiveness: () => ({ state: "dead" }),
  });
}

/** Throw from inside the adapter's git runner for the first command `matches` accepts. */
function failGitWhen(matches: (args: readonly string[]) => boolean, message: string): () => void {
  const { observeGitCommands } = adapter;
  return observeGitCommands((args) => {
    if (matches(args)) throw Object.assign(new Error(message), { stderr: message });
  });
}

const adapter = await import("./git-worktree.js");

test("NOT-917: a clean linked partial clone five commits behind is fast-forwarded and materialized; the sandboxed developer reads the prerequisite and diffs", async () => {
  const fx = await makeStalePartialClone("main");
  const restores: Array<() => void> = [];
  try {
    assert.equal(fs.existsSync(path.join(fx.leftover, "prereq.ts")), false, "fixture: the retry checkout starts stale");
    const resolved = await resolve917(fx, "s-917-main");
    assert.equal(resolved.kind, "reused");
    if (resolved.kind !== "reused") return;
    assert.equal(resolved.path, fx.leftover);
    assert.deepEqual(resolved.baseRefresh && { from: resolved.baseRefresh.fromSha, to: resolved.baseRefresh.toSha }, {
      from: fx.staleSha,
      to: fx.baseTip,
    });
    assert.equal(git(fx.leftover, "rev-parse", "HEAD"), fx.baseTip, "fast-forwarded to the fetched origin/main");
    assert.equal(git(fx.leftover, "symbolic-ref", "HEAD"), `refs/heads/${fx.branch}`, "still on the issue branch");
    assert.deepEqual(missingInTree(fx.clone, "HEAD"), [], "every blob the checkout needs is local before launch");

    // Developer launch conditions: no network, no writes to the shared .git.
    restores.push(denyNetwork(fx), denySharedGitWrites(fx));
    const devGit = (...args: string[]) =>
      execFileSync("git", ["--no-optional-locks", ...args], {
        cwd: fx.leftover,
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
    assert.match(fs.readFileSync(path.join(fx.leftover, "prereq.ts"), "utf8"), /merged prerequisite/);
    assert.match(devGit("show", "HEAD:prereq.ts"), /merged prerequisite/);
    fs.writeFileSync(path.join(fx.leftover, "prereq.ts"), "export const PREREQ = 'merged prerequisite, extended';\n");
    const diff = devGit("diff");
    assert.match(diff, /^\+export const PREREQ = 'merged prerequisite, extended';$/m, "the developer produces a diff without elevation");
  } finally {
    for (const restore of restores.reverse()) restore();
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("NOT-917: a fresh checkout of the stale retry branch (no leftover) starts on the base with every blob present", async () => {
  const fx = await makeStalePartialClone("created");
  try {
    fs.rmSync(fx.leftover, { recursive: true, force: true });
    await withRepoLock(fx.clone, async () => execFileSync("git", ["worktree", "prune"], { cwd: fx.clone }));
    const resolved = await resolve917(fx, "s-917-created");
    assert.equal(resolved.kind, "created");
    if (resolved.kind !== "created") return;
    assert.equal(resolved.baseRefresh?.toSha, fx.baseTip);
    assert.equal(git(resolved.path, "rev-parse", "HEAD"), fx.baseTip);
    assert.equal(git(fx.clone, "rev-parse", fx.branch), fx.baseTip);
    assert.deepEqual(missingInTree(fx.clone, "HEAD"), []);
    assert.ok(fs.existsSync(path.join(resolved.path, "prereq.ts")));
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test("NOT-917/NOT-987: dirty files and untracked files are preserved; clean divergent retries merge before launch and genuine conflicts preserve the tip; an already-current checkout is left alone", async () => {
  // Dirty + untracked leftover with no proven-dead owner: refused before any fetch.
  const dirty = await makeStalePartialClone("dirty");
  try {
    fs.writeFileSync(path.join(dirty.leftover, "README.md"), "edited\n");
    fs.writeFileSync(path.join(dirty.leftover, "scratch.txt"), "untracked\n");
    const resolved = await resolve917(dirty, "s-917-dirty");
    assert.equal(resolved.kind, "conflict");
    assert.equal(git(dirty.leftover, "rev-parse", "HEAD"), dirty.staleSha);
    assert.equal(fs.readFileSync(path.join(dirty.leftover, "README.md"), "utf8"), "edited\n");
    assert.equal(fs.readFileSync(path.join(dirty.leftover, "scratch.txt"), "utf8"), "untracked\n");
  } finally {
    fs.rmSync(dirty.root, { recursive: true, force: true });
  }

  // NOT-987: a clean divergent retry (its own commit + the advanced base, touching
  // independent files) merges the fetched base before launch in BOTH shapes — both
  // tips stay ancestors of the merged HEAD, both edits survive, the index is clean.
  for (const shape of ["leftover", "created"] as const) {
    const divergent = await makeStalePartialClone(`merge-${shape}`);
    try {
      const own = commitFileAs(divergent.leftover, "own-work.txt", "mine\n", "own work");
      const sessionId = `s-917-merge-${shape}`;
      const target = path.join(worktreesRoot(divergent.clone), `${sessionId}-developer`);
      if (shape === "created") {
        fs.rmSync(divergent.leftover, { recursive: true, force: true });
        await withRepoLock(divergent.clone, async () => execFileSync("git", ["worktree", "prune"], { cwd: divergent.clone }));
      }
      const resolved = await resolve917(divergent, sessionId);
      assert.equal(resolved.kind, shape === "leftover" ? "reused" : "created", shape);
      if (resolved.kind !== "reused" && resolved.kind !== "created") return;
      const head = git(resolved.path, "rev-parse", "HEAD");
      assert.notEqual(head, own, `${shape}: HEAD moved to the merge`);
      assert.notEqual(head, divergent.baseTip, `${shape}: HEAD is not the bare base`);
      assert.equal(await adapter.isAncestor(divergent.clone, own, head), true, `${shape}: own tip is an ancestor of the merged HEAD`);
      assert.equal(await adapter.isAncestor(divergent.clone, divergent.baseTip, head), true, `${shape}: base tip is an ancestor of the merged HEAD`);
      assert.equal(git(divergent.clone, "rev-parse", divergent.branch), head, `${shape}: branch ref at the merged HEAD`);
      assert.equal(fs.readFileSync(path.join(resolved.path, "own-work.txt"), "utf8"), "mine\n", `${shape}: own edit survives`);
      assert.equal(fs.readFileSync(path.join(resolved.path, "prereq.ts"), "utf8"), "export const PREREQ = 'merged prerequisite';\n", `${shape}: base edit survives`);
      assert.equal(git(resolved.path, "status", "--porcelain"), "", `${shape}: index and worktree clean`);
      assert.deepEqual(
        resolved.baseRefresh && { from: resolved.baseRefresh.fromSha, to: resolved.baseRefresh.toSha, baseRef: resolved.baseRefresh.baseRef },
        { from: own, to: head, baseRef: "origin/main" },
        shape
      );
      assert.equal(resolved.path, shape === "leftover" ? divergent.leftover : target, shape);
    } finally {
      fs.rmSync(divergent.root, { recursive: true, force: true });
    }
  }

  // NOT-987: overlapping edits genuinely conflict — the automatic merge aborts back
  // to the original tip clean, the launch holds with the existing recovery commands,
  // and nothing launches (fresh shape: no checkout is left behind at all).
  for (const shape of ["leftover", "created"] as const) {
    const divergent = await makeStalePartialClone(`conflict-${shape}`);
    try {
      const seed = path.join(divergent.root, "seed");
      commitFileAs(seed, "README.md", "base version\n", "base readme");
      git(seed, "push", "-q", divergent.origin, "main");
      const conflictBaseTip = git(seed, "rev-parse", "HEAD");
      assert.notEqual(conflictBaseTip, divergent.baseTip, "fixture: the overlapping base commit really landed");
      const own = commitFileAs(divergent.leftover, "README.md", "mine version\n", "own readme");
      const sessionId = `s-917-conflict-${shape}`;
      const target = path.join(worktreesRoot(divergent.clone), `${sessionId}-developer`);
      if (shape === "created") {
        fs.rmSync(divergent.leftover, { recursive: true, force: true });
        await withRepoLock(divergent.clone, async () => execFileSync("git", ["worktree", "prune"], { cwd: divergent.clone }));
      }
      const resolved = await resolve917(divergent, sessionId);
      assert.equal(resolved.kind, "conflict", shape);
      if (resolved.kind !== "conflict") return;
      assert.match(resolved.reason, /refreshing retry branch .*\(divergent from base\)/, shape);
      assert.match(resolved.reason, /automatic noninteractive merge of origin\/main/, shape);
      assert.match(resolved.reason, /conflicted in README\.md/, shape);
      assert.match(resolved.reason, /branch was preserved unchanged and the developer was not launched/, shape);
      const expectedPath = shape === "leftover" ? divergent.leftover : divergent.clone;
      assert.equal(resolved.path, expectedPath, shape);
      assert.deepEqual(resolved.recoveryCommands, [
        `git -C ${expectedPath} fetch origin main`,
        `# in a checkout of ${divergent.branch}: git merge origin/main, resolve, commit, git push origin ${divergent.branch}`,
        "# then Resume",
      ], shape);
      assert.ok(resolved.fingerprint, shape);
      assert.equal(git(divergent.clone, "rev-parse", divergent.branch), own, `${shape}: original branch tip preserved`);
      if (shape === "leftover") {
        assert.equal(git(divergent.leftover, "rev-parse", "HEAD"), own, "checkout back at the original tip");
        assert.equal(git(divergent.leftover, "status", "--porcelain"), "", "checkout clean after the abort");
        assert.equal(fs.readFileSync(path.join(divergent.leftover, "README.md"), "utf8"), "mine version\n", "own edit intact");
      } else {
        assert.equal(fs.existsSync(target), false, "no checkout left behind for a held launch");
      }
    } finally {
      fs.rmSync(divergent.root, { recursive: true, force: true });
    }
  }

  // NOT-987: a failed base fetch still stops before any merge — tip preserved, clean.
  {
    const divergent = await makeStalePartialClone("merge-fetchfail");
    const stopFetch = failGitWhen((a) => a[0] === "fetch" && a.includes("+refs/heads/main:refs/remotes/origin/main"), "injected fetch failure");
    try {
      const own = commitFileAs(divergent.leftover, "own-work.txt", "mine\n", "own work");
      const resolved = await resolve917(divergent, "s-917-merge-fetchfail");
      assert.equal(resolved.kind, "base_unavailable");
      if (resolved.kind === "base_unavailable") {
        assert.match(resolved.reason, /\(fetch_base\): git fetch origin main failed/);
        assert.match(resolved.reason, /injected fetch failure/);
      }
      assert.equal(git(divergent.leftover, "rev-parse", "HEAD"), own);
      assert.equal(git(divergent.clone, "rev-parse", divergent.branch), own);
      assert.equal(git(divergent.leftover, "status", "--porcelain"), "");
    } finally {
      stopFetch();
      fs.rmSync(divergent.root, { recursive: true, force: true });
    }
  }

  // A round that owns integrating the base (conflict repair / published-PR repair)
  // launches on the preserved divergent branch, with the base's blobs local for the merge.
  for (const shape of ["leftover", "created"] as const) {
    const divergent = await makeStalePartialClone(`integrate-${shape}`);
    try {
      const own = commitFileAs(divergent.leftover, "own-work.txt", "mine\n", "own work");
      if (shape === "created") {
        fs.rmSync(divergent.leftover, { recursive: true, force: true });
        await withRepoLock(divergent.clone, async () => execFileSync("git", ["worktree", "prune"], { cwd: divergent.clone }));
      }
      const resolved = await resolve917(divergent, `s-917-integrate-${shape}`, "integrate");
      assert.equal(resolved.kind, shape === "leftover" ? "reused" : "created", shape);
      if (resolved.kind !== "reused" && resolved.kind !== "created") return;
      assert.equal(resolved.baseRefresh, undefined, shape);
      assert.equal(git(resolved.path, "rev-parse", "HEAD"), own, `${shape}: own commit preserved, not moved`);
      assert.deepEqual(missingInTree(divergent.clone, divergent.baseTip), [], `${shape}: base materialized for the merge`);
    } finally {
      fs.rmSync(divergent.root, { recursive: true, force: true });
    }
  }

  // Already current: no fast-forward, no materialization, nothing touched.
  const current = await makeStalePartialClone("current");
  const seen: string[] = [];
  const stop = adapter.observeGitCommands((args) => seen.push(args.join(" ")));
  try {
    git(current.leftover, "pull", "-q", "--ff-only", "origin", "main");
    git(current.leftover, "push", "-q", "origin", current.branch);
    seen.length = 0;
    const resolved = await resolve917(current, "s-917-current");
    assert.equal(resolved.kind, "reused");
    if (resolved.kind !== "reused") return;
    assert.equal(resolved.baseRefresh, undefined);
    assert.equal(git(current.leftover, "rev-parse", "HEAD"), current.baseTip);
    assert.ok(!seen.some((c) => c.startsWith("merge ") || c.startsWith("update-ref")), `no fast-forward expected: ${seen.join(" | ")}`);
    assert.ok(!seen.some((c) => c.includes("--filter=blob:none")), "no materialization fetch expected");
  } finally {
    stop();
    fs.rmSync(current.root, { recursive: true, force: true });
  }
});

test("NOT-987: rejecting hooks and required signing do not block the clean pre-launch merge, and an operational merge failure (no unmerged paths) defers as base_unavailable instead of a conflict hold", async () => {
  // Policy independence: every commit hook rejects, signing is required and
  // signature verification of the (unsigned) base commit is demanded — the
  // autonomous merge must still land, because none of that is a conflict.
  {
    const fx = await makeStalePartialClone("merge-policy");
    try {
      const own = commitFileAs(fx.leftover, "own-work.txt", "mine\n", "own work");
      const hooksDir = path.join(fx.root, "hooks");
      fs.mkdirSync(hooksDir);
      for (const hook of ["pre-commit", "pre-merge-commit", "commit-msg"]) {
        fs.writeFileSync(path.join(hooksDir, hook), "#!/bin/sh\necho 'policy hook rejects this commit' >&2\nexit 1\n", { mode: 0o755 });
      }
      git(fx.clone, "config", "core.hooksPath", hooksDir);
      git(fx.clone, "config", "commit.gpgsign", "true");
      git(fx.clone, "config", "merge.verifySignatures", "true");
      const resolved = await resolve917(fx, "s-917-merge-policy");
      assert.equal(resolved.kind, "reused");
      if (resolved.kind !== "reused") return;
      const head = git(resolved.path, "rev-parse", "HEAD");
      assert.equal(await adapter.isAncestor(fx.clone, own, head), true, "own tip is an ancestor of the merged HEAD despite rejecting hooks");
      assert.equal(await adapter.isAncestor(fx.clone, fx.baseTip, head), true, "base tip is an ancestor of the merged HEAD despite required signing");
      assert.equal(fs.readFileSync(path.join(resolved.path, "own-work.txt"), "utf8"), "mine\n", "own edit survives");
      assert.equal(fs.readFileSync(path.join(resolved.path, "prereq.ts"), "utf8"), "export const PREREQ = 'merged prerequisite';\n", "base edit survives");
      assert.equal(git(resolved.path, "status", "--porcelain"), "", "index and worktree clean");
      assert.equal(git(resolved.path, "log", "-1", "--format=%G?"), "N", "merge commit is unsigned: repo signing policy was not applied to the autonomous merge");
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  }

  // Operational failure: the merge command fails with NO unmerged paths (here
  // injected at the git runner, as a timeout / missing-object fetch failure /
  // transient Git error would surface). Both shapes must defer as
  // base_unavailable — never a human conflict hold — with the original tip
  // preserved clean, and a later resolution must merge and launch.
  for (const shape of ["leftover", "created"] as const) {
    const fx = await makeStalePartialClone(`merge-opfail-${shape}`);
    try {
      const own = commitFileAs(fx.leftover, "own-work.txt", "mine\n", "own work");
      const sessionId = `s-917-merge-opfail-${shape}`;
      const target = path.join(worktreesRoot(fx.clone), `${sessionId}-developer`);
      if (shape === "created") {
        fs.rmSync(fx.leftover, { recursive: true, force: true });
        await withRepoLock(fx.clone, async () => execFileSync("git", ["worktree", "prune"], { cwd: fx.clone }));
      }
      const stopMerge = failGitWhen((a) => a.includes("merge") && a.includes("--no-edit"), "injected merge failure");
      let resolved: Awaited<ReturnType<typeof resolve917>>;
      try {
        resolved = await resolve917(fx, sessionId);
      } finally {
        stopMerge();
      }
      assert.equal(resolved.kind, "base_unavailable", `${shape}: operational merge failure defers, no conflict hold`);
      if (resolved.kind !== "base_unavailable") return;
      assert.match(resolved.reason, /refreshing retry branch .*\(merge origin\/main\)/, shape);
      assert.match(resolved.reason, /failed without unmerged paths/, shape);
      assert.match(resolved.reason, /injected merge failure/, shape);
      assert.match(resolved.reason, /was aborted, restoring [0-9a-f]{12} clean/, shape);
      assert.equal(git(fx.clone, "rev-parse", fx.branch), own, `${shape}: original branch tip preserved`);
      if (shape === "leftover") {
        assert.equal(git(fx.leftover, "rev-parse", "HEAD"), own, "checkout restored at the original tip");
        assert.equal(git(fx.leftover, "status", "--porcelain"), "", "checkout clean after the abort");
      } else {
        assert.equal(fs.existsSync(target), false, "no checkout left behind for a deferred launch");
      }

      // The deferral spent no hold: the next resolution merges cleanly.
      const retried = await resolve917(fx, `${sessionId}-retry`);
      assert.equal(retried.kind, shape === "leftover" ? "reused" : "created", `${shape}: retry after the deferral launches`);
      if (retried.kind !== "reused" && retried.kind !== "created") return;
      const head = git(retried.path, "rev-parse", "HEAD");
      assert.equal(await adapter.isAncestor(fx.clone, own, head), true, `${shape}: own tip is an ancestor of the merged HEAD on retry`);
      assert.equal(await adapter.isAncestor(fx.clone, fx.baseTip, head), true, `${shape}: base tip is an ancestor of the merged HEAD on retry`);
      assert.equal(git(retried.path, "status", "--porcelain"), "", `${shape}: clean on retry`);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  }
});

test("NOT-917: a failed base fetch, materialization or fast-forward stops before launch with a specific reason and leaves the checkout as found", async () => {
  const cases: Array<{ tag: string; matches: (a: readonly string[]) => boolean; reason: RegExp }> = [
    { tag: "fetch", matches: (a) => a[0] === "fetch" && a.includes("+refs/heads/main:refs/remotes/origin/main"), reason: /refreshing retry branch .*\(fetch_base\): git fetch origin main failed/ },
    { tag: "materialize", matches: (a) => a.includes("--filter=blob:none"), reason: /\(materialize\): fetching \d+ missing object\(s\)/ },
    { tag: "ff", matches: (a) => a[0] === "merge" && a.includes("--ff-only"), reason: /\(fast-forward to main\)/ },
  ];
  for (const c of cases) {
    const fx = await makeStalePartialClone(`fail-${c.tag}`);
    const stop = failGitWhen(c.matches, `injected ${c.tag} failure`);
    try {
      const resolved = await resolve917(fx, `s-917-fail-${c.tag}`);
      assert.equal(resolved.kind, "base_unavailable", c.tag);
      if (resolved.kind === "base_unavailable") {
        assert.match(resolved.reason, c.reason, c.tag);
        assert.match(resolved.reason, new RegExp(`injected ${c.tag} failure`), c.tag);
      }
      assert.equal(git(fx.leftover, "rev-parse", "HEAD"), fx.staleSha, `${c.tag}: checkout untouched`);
      assert.equal(git(fx.clone, "rev-parse", fx.branch), fx.staleSha, `${c.tag}: branch untouched`);
      assert.equal(git(fx.leftover, "status", "--porcelain"), "", `${c.tag}: still clean`);
    } finally {
      stop();
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  }
});

/** NOT-1251 repair: `listChangedFiles` feeds the red-first stale-proof check
 * (reviewer-effect → prompts membership test). With Git rename detection,
 * `diff --name-only` reports only the destination of a rename, so a proof
 * entry naming the old path read as "unchanged" after the file was renamed
 * away. The evidence must include BOTH sides of renames and deletions. */
test("NOT-1251: listChangedFiles includes both sides of a rename and deletions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-changed-"));
  try {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "config", "user.name", "Test");
    fs.writeFileSync(path.join(dir, "old.test.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(dir, "keep.txt"), "keep\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "init");
    const base = git(dir, "rev-parse", "HEAD");

    // Pure rename: BOTH the old and new paths must be reported, or a caller
    // checking membership of the old path falsely concludes it is unchanged.
    git(dir, "mv", "old.test.ts", "new.test.ts");
    git(dir, "commit", "-q", "-m", "rename test file");
    const renamed = git(dir, "rev-parse", "HEAD");
    const afterRename = await listChangedFiles({ worktreePath: dir, baseSha: base, headSha: renamed });
    assert.ok(afterRename.includes("old.test.ts"), `old path of rename must be listed, got: ${afterRename.join(", ")}`);
    assert.ok(afterRename.includes("new.test.ts"), `new path of rename must be listed, got: ${afterRename.join(", ")}`);

    // Deletion: the deleted path must be listed.
    git(dir, "rm", "-q", "keep.txt");
    git(dir, "commit", "-q", "-m", "delete keep");
    const deleted = git(dir, "rev-parse", "HEAD");
    const afterDelete = await listChangedFiles({ worktreePath: dir, baseSha: renamed, headSha: deleted });
    assert.ok(afterDelete.includes("keep.txt"), `deleted path must be listed, got: ${afterDelete.join(", ")}`);

    // Modification and identical SHAs behave as before.
    fs.writeFileSync(path.join(dir, "new.test.ts"), "export const x = 2;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "modify");
    const modified = git(dir, "rev-parse", "HEAD");
    assert.deepEqual(await listChangedFiles({ worktreePath: dir, baseSha: deleted, headSha: modified }), ["new.test.ts"]);
    assert.deepEqual(await listChangedFiles({ worktreePath: dir, baseSha: modified, headSha: modified }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** NOT-1301: a disposable-workspace worker exports only the fenced temporary ref
 * `refs/heads/runner/<issue>/<attempt>` to its per-run bare remote; the
 * coordinator imports that exact descendant SHA into the managed checkout,
 * rejecting a stale fence, a mismatched head and a wrong base before the real
 * branch moves. Cleanup after the durable import is idempotent, and a failed
 * import preserves the temporary ref (diagnostic metadata) untouched. */
test("NOT-1301: coordinator imports a fenced runner attempt ref from a local bare remote, rejects stale fence/head/base without advancing the real branch, and cleanup is idempotent", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-runner-import-"));
  try {
    const bare = path.join(root, "bare.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    const seed = path.join(root, "seed");
    fs.mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    git(seed, "config", "user.email", "test@example.com");
    git(seed, "config", "user.name", "Test");
    fs.writeFileSync(path.join(seed, "README.md"), "base\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "base");
    git(seed, "remote", "add", "origin", bare);
    git(seed, "push", "-q", "origin", "main");
    const baseSha = git(seed, "rev-parse", "HEAD");

    // Managed checkout (coordinator side) holding the real branch at the base.
    const managed = path.join(root, "managed");
    execFileSync("git", ["clone", "-q", bare, managed]);
    git(managed, "config", "user.email", "test@example.com");
    git(managed, "config", "user.name", "Test");
    const realBranch = "dealer/not-1301";
    git(managed, "branch", realBranch, baseSha);

    // Disposable worker workspace: one descendant commit, exported worker-side.
    const worker = path.join(root, "worker");
    execFileSync("git", ["clone", "-q", bare, worker]);
    git(worker, "config", "user.email", "test@example.com");
    git(worker, "config", "user.name", "Test");
    const workerSha = commitFileAs(worker, "work.txt", "attempt work\n", "attempt work");

    const issueId = "not-1301";
    const attemptId = "attempt-1";
    const instructions = adapter.runnerAttemptExportInstructions({ issueId, attemptId });
    assert.equal(instructions.ref, `refs/heads/runner/${issueId}/${attemptId}`);
    assert.ok(
      instructions.commands.some((c) => c.includes(`HEAD:${instructions.ref}`)),
      "worker instructions push HEAD to the temporary ref only"
    );
    assert.ok(
      !instructions.commands.some((c) => c.includes(realBranch)),
      "worker instructions never name the real branch"
    );
    git(worker, "push", "-q", "origin", `HEAD:${instructions.ref}`);

    const importOpts = {
      repo: managed,
      ref: instructions.ref,
      expectedIssueId: issueId,
      expectedAttemptId: attemptId,
      expectedBaseSha: baseSha,
      expectedHeadSha: workerSha,
      realBranch,
    };
    const realSha = () => git(managed, "rev-parse", `refs/heads/${realBranch}`);

    // Mismatched head: rejected before publishing, diagnostics preserved.
    const headMismatch = await adapter.importRunnerAttemptRef({ ...importOpts, expectedHeadSha: baseSha });
    assert.equal(headMismatch.ok, false);
    if (!headMismatch.ok) {
      assert.equal(headMismatch.code, "head_mismatch");
      assert.equal(headMismatch.diagnostics.observedSha, workerSha);
      assert.equal(headMismatch.diagnostics.expectedHeadSha, baseSha);
    }
    assert.equal(realSha(), baseSha);

    // Stale fence: a ref minted for an older attempt never imports.
    const stale = await adapter.importRunnerAttemptRef({
      ...importOpts,
      ref: adapter.runnerAttemptRef(issueId, "attempt-0"),
    });
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.equal(stale.code, "stale_fence");
    assert.equal(realSha(), baseSha);

    // Wrong base: the expected base is not an ancestor of the exported head.
    git(worker, "checkout", "-q", "--orphan", "unrelated");
    git(worker, "rm", "-q", "-rf", ".");
    const unrelatedSha = commitFileAs(worker, "unrelated.txt", "elsewhere\n", "unrelated root");
    const wrongBase = await adapter.importRunnerAttemptRef({ ...importOpts, expectedBaseSha: unrelatedSha });
    assert.equal(wrongBase.ok, false);
    if (!wrongBase.ok) {
      assert.equal(wrongBase.code, "wrong_base");
      assert.equal(wrongBase.diagnostics.observedSha, workerSha);
      assert.equal(wrongBase.diagnostics.expectedBaseSha, unrelatedSha);
    }
    assert.equal(realSha(), baseSha, "failed imports never advance the real branch");
    assert.equal(git(bare, "rev-parse", instructions.ref), workerSha, "failed imports preserve the temporary ref");

    // Missing returned SHA: an import without the worker's exact returned SHA
    // is rejected — it must never accept whichever descendant sits on the ref.
    const missingHead = await adapter.importRunnerAttemptRef({
      ...importOpts,
      expectedHeadSha: undefined as unknown as string,
    });
    assert.equal(missingHead.ok, false);
    if (!missingHead.ok) assert.equal(missingHead.code, "invalid_id");
    assert.equal(realSha(), baseSha, "missing expected head never advances the real branch");

    // Slashed Dealer issue branches (`dealer/<issue>`) are legitimate real
    // branches, but malformed slashed refs and the reserved runner namespace
    // are rejected as invalid_id before any fetch or publish.
    for (const badBranch of [
      "runner/not-1301/attempt-1",
      "runner",
      "/dealer/not-1301",
      "dealer//not-1301",
      "dealer/not-1301/",
      "dealer/.not-1301",
      "dealer/not-1301.lock",
      "dealer.lock/not-1301",
      "dealer/not-1301.",
      "dealer/not..1301",
      "dealer/not@{1301}",
      "dealer/not 1301",
      "-dealer/not-1301",
    ]) {
      const invalidBranch = await adapter.importRunnerAttemptRef({ ...importOpts, realBranch: badBranch });
      assert.equal(invalidBranch.ok, false, badBranch);
      if (!invalidBranch.ok) assert.equal(invalidBranch.code, "invalid_id", badBranch);
      assert.equal(realSha(), baseSha, `${badBranch}: never advances the real branch`);
    }

    // Divergent real branch: the branch already advanced to a commit that is
    // not an ancestor of the exported head, so publishing would discard it.
    // The import must require a fast-forward instead of replacing the tip.
    const divergentTree = git(managed, "write-tree");
    const divergentSha = git(managed, "commit-tree", divergentTree, "-p", baseSha, "-m", "divergent real-branch commit");
    git(managed, "update-ref", `refs/heads/${realBranch}`, divergentSha);
    const divergent = await adapter.importRunnerAttemptRef(importOpts);
    assert.equal(divergent.ok, false);
    if (!divergent.ok) assert.equal(divergent.code, "wrong_base");
    assert.equal(realSha(), divergentSha, "divergent import never discards the already-advanced real branch");
    git(managed, "update-ref", `refs/heads/${realBranch}`, baseSha);

    // Happy path through the managed-repo entry point.
    const { importRunnerAttemptForCheckout } = await import("./managed-repo.js");
    const imported = await importRunnerAttemptForCheckout({
      checkout: { kind: "legacy_local", repoPath: managed, identity: null },
      ref: instructions.ref,
      expectedIssueId: issueId,
      expectedAttemptId: attemptId,
      expectedBaseSha: baseSha,
      expectedHeadSha: workerSha,
      realBranch,
    });
    assert.equal(imported.ok, true);
    if (imported.ok) assert.equal(imported.sha, workerSha);
    assert.equal(realSha(), workerSha);
    assert.equal(git(managed, "cat-file", "-e", `${workerSha}^{commit}`), "", "exact SHA is durable in the managed checkout");

    // Cleanup after the durable import: idempotent, and never moves the import.
    const first = await adapter.cleanupRunnerAttemptRef({ repo: managed, ref: instructions.ref });
    assert.deepEqual(first, { ok: true, deleted: true });
    assert.throws(() => git(bare, "rev-parse", "--verify", instructions.ref));
    const second = await adapter.cleanupRunnerAttemptRef({ repo: managed, ref: instructions.ref });
    assert.deepEqual(second, { ok: true, deleted: false });
    assert.equal(realSha(), workerSha);

    // Remote inspection failure is not an absent ref: cleanup reports the
    // failure instead of claiming the temporary ref is already gone.
    const inspectionFailed = await adapter.cleanupRunnerAttemptRef({
      repo: managed,
      remote: "no-such-remote",
      ref: instructions.ref,
    });
    assert.equal(inspectionFailed.ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// NOT-1882: resume of a stale-index leftover Dealer itself recorded (its own
// branch advance moved HEAD to the new tip while the index/files stayed at
// the old tree) resets the checkout to the tip with NO `wip: resume salvage`
// commit. The identical shape without a Dealer record keeps today's
// behaviour: the dead predecessor's dirt is salvaged as before.

test("NOT-1882: resume resets a Dealer-recorded stale-index leftover to the tip without salvage; the same shape without a record is still salvaged", async () => {
  const { fastForwardLocalBranchToSha, SALVAGE_RESUME_MESSAGE } = await import("./git-worktree.js");

  async function staleShape(branch: string, sessionId: string, viaDealerAdvance: boolean) {
    const oldSha = git(repo, "rev-parse", "main");
    git(repo, "branch", branch, "main");
    git(repo, "push", "-q", "origin", branch);
    const leftover = await createRoleWorktree({ repo, role: "developer", sessionId, ref: branch });
    const other = freshOtherClone("dealer-wt-1882-worker-");
    git(other, "fetch", "-q", "origin", branch);
    git(other, "checkout", "-q", branch);
    const tipSha = commitFileAs(other, `attempt-${branch}.txt`, "attempt work\n", "W attempt work");
    git(other, "push", "-q", "origin", branch);
    fs.rmSync(other, { recursive: true, force: true });
    git(repo, "fetch", "-q", "origin", branch);
    if (viaDealerAdvance) {
      const advanced = await fastForwardLocalBranchToSha({ repo, branch, sha: tipSha, expectedIssueId: "issue-1882" });
      assert.equal(advanced, true, "Dealer branch advance publishes the tip");
    } else {
      // No Dealer advance, hence no Dealer record: plumbing by hand only.
      git(repo, "update-ref", `refs/heads/${branch}`, tipSha);
    }
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), tipSha, "leftover HEAD is at the published tip");
    assert.equal(
      git(leftover.path, "write-tree"),
      git(leftover.path, "rev-parse", `${oldSha}^{tree}`),
      "leftover index still equals the old tree"
    );
    assert.notEqual(git(leftover.path, "status", "--porcelain"), "", "leftover reads dirty (staged inverses)");
    return { leftover, tipSha, oldSha };
  }

  // Recorded: reset to the tip on resume, no salvage commit.
  {
    const { leftover, tipSha } = await staleShape("issue-1882-recorded", "s-1882-recorded", true);
    const resolved = await resolveFor("issue-1882-recorded", "s-1882-next", { state: "dead", sessionId: "s-1882-recorded" });
    assert.equal(resolved.kind, "reused", JSON.stringify(resolved));
    if (resolved.kind !== "reused") return;
    assert.equal(resolved.salvage, undefined, "no resume salvage for a Dealer-recorded leftover");
    assert.equal(git(leftover.path, "rev-parse", "HEAD"), tipSha, "leftover reset to the tip, not to a salvage commit");
    assert.notEqual(git(leftover.path, "log", "-1", "--pretty=%s"), SALVAGE_RESUME_MESSAGE);
    assert.equal(await isWorktreeClean(leftover.path), true);
    assert.equal(fs.readFileSync(path.join(leftover.path, "attempt-issue-1882-recorded.txt"), "utf8"), "attempt work\n", "files match the tip");
    await dropWorktree(leftover.path);
  }

  // Unrecorded: today's behaviour stands — dead predecessor dirt is salvaged.
  {
    const { leftover, oldSha } = await staleShape("issue-1882-manual", "s-1882-manual", false);
    const resolved = await resolveFor("issue-1882-manual", "s-1882-next-2", { state: "dead", sessionId: "s-1882-manual" });
    assert.equal(resolved.kind, "reused", JSON.stringify(resolved));
    if (resolved.kind !== "reused") return;
    assert.ok(resolved.salvage, "unrecorded stale shape is salvaged as before");
    assert.equal(resolved.salvage!.message, SALVAGE_RESUME_MESSAGE);
    assert.equal(git(leftover.path, "log", "-1", "--pretty=%s"), SALVAGE_RESUME_MESSAGE);
    assert.equal(
      git(leftover.path, "rev-parse", "HEAD^{tree}"),
      git(leftover.path, "rev-parse", `${oldSha}^{tree}`),
      "salvage committed the old-tree state exactly as today"
    );
    await dropWorktree(leftover.path);
  }
});

// NOT-1882 (repair round 2): the recorded-leftover reset used to prove the
// exact match, scan collisions, and only then run `git reset --hard HEAD` —
// work an operator staged or wrote into the checkout in that interval was
// silently discarded by the reset. The mutation now holds git's index.lock
// from the final proof through an atomic temp-index install, so concurrent
// work refuses the reset and survives byte-for-byte.
test("NOT-1882: recorded-leftover reset refuses work that lands after the exact-match check", async () => {
  const {
    fastForwardLocalBranchToSha,
    resetRecordedStaleIndexLeftoverToTip,
    readStaleIndexLeftoverRecord,
    observeGitCommands,
  } = await import("./git-worktree.js");

  const branch = "issue-1882-concurrent";
  const oldSha = git(repo, "rev-parse", "main");
  git(repo, "branch", branch, "main");
  git(repo, "push", "-q", "origin", branch);
  const leftover = await createRoleWorktree({ repo, role: "developer", sessionId: "s-1882-concurrent", ref: branch });
  const other = freshOtherClone("dealer-wt-1882-concurrent-");
  git(other, "fetch", "-q", "origin", branch);
  git(other, "checkout", "-q", branch);
  const tipSha = commitFileAs(other, `attempt-${branch}.txt`, "attempt work\n", "W attempt work");
  git(other, "push", "-q", "origin", branch);
  fs.rmSync(other, { recursive: true, force: true });
  git(repo, "fetch", "-q", "origin", branch);
  const advanced = await fastForwardLocalBranchToSha({ repo, branch, sha: tipSha, expectedIssueId: "issue-1882" });
  assert.equal(advanced, true, "Dealer branch advance publishes the tip and records the leftover");
  assert.equal(git(leftover.path, "rev-parse", "HEAD"), tipSha, "leftover HEAD is at the published tip");
  assert.equal(
    git(leftover.path, "write-tree"),
    git(leftover.path, "rev-parse", `${oldSha}^{tree}`),
    "leftover index still equals the old tree"
  );

  // Operator work lands after the exact-match proof, at the last possible
  // moment before the destructive step. Pre-fix that step is `git reset
  // --hard` (the observer fires before it spawns, and reset then discards
  // both edits). Post-fix the mutation runs under index.lock through a
  // temp index, so the first temp-index plumbing (`read-tree`) is the
  // trigger: the staged add refuses on the lock and the unstaged edit is
  // caught by the re-verification before any file is overwritten.
  let landed = false;
  const stop = observeGitCommands((args, cwd) => {
    if (landed || cwd !== leftover.path) return;
    if (!args.includes("reset") && !args.includes("read-tree")) return;
    landed = true;
    fs.writeFileSync(path.join(leftover.path, "concurrent.txt"), "operator staged work\n");
    try {
      execFileSync("git", ["add", "concurrent.txt"], { cwd: leftover.path });
    } catch {
      // Post-fix: git refuses under the held index.lock.
    }
    fs.writeFileSync(path.join(leftover.path, "README.md"), "hello\noperator edit\n");
  });
  let result: Awaited<ReturnType<typeof resetRecordedStaleIndexLeftoverToTip>>;
  try {
    result = await resetRecordedStaleIndexLeftoverToTip({
      repo,
      holderPath: leftover.path,
      branch,
      issueId: "issue-1882",
    });
  } finally {
    stop();
  }
  assert.equal(landed, true, "the concurrent edit landed at the mutation point");
  assert.equal(result.ok, false, `concurrent work must refuse the reset (${JSON.stringify(result)})`);
  assert.equal(
    fs.readFileSync(path.join(leftover.path, "concurrent.txt"), "utf8"),
    "operator staged work\n",
    "staged concurrent work survives"
  );
  assert.equal(
    fs.readFileSync(path.join(leftover.path, "README.md"), "utf8"),
    "hello\noperator edit\n",
    "unstaged concurrent edit survives"
  );
  const record = await readStaleIndexLeftoverRecord({ repo, holderPath: leftover.path });
  assert.ok(record, "the leftover record is kept for a later retry");
  await dropWorktree(leftover.path);
});

// NOT-1882 (repair round 3): a recorded tip that DELETES a tracked path (or
// type-changes one) must release cleanly. The round-2 mutation removed the
// D/T files before its final working-tree==index re-verification, so that
// check failed against the still-old index — the release refused itself,
// and on resume the already-removed file could then fall through to
// salvage. Helpers build the recorded shape via Dealer's own advance, as
// the tests above do.
async function recordedLeftoverShape1882(opts: {
  branch: string;
  sessionId: string;
  mutateTip: (other: string) => void;
}) {
  const { fastForwardLocalBranchToSha } = await import("./git-worktree.js");
  const { branch, sessionId } = opts;
  git(repo, "branch", branch, "main");
  git(repo, "push", "-q", "origin", branch);
  const other = freshOtherClone(`dealer-wt-1882-${branch}-`);
  git(other, "fetch", "-q", "origin", branch);
  git(other, "checkout", "-q", branch);
  // The "old" tip the holder will sit clean on: a file the published tip
  // deletes, plus a symlink it type-changes into a regular file.
  fs.writeFileSync(path.join(other, "doomed.txt"), "deleted by the tip\n");
  fs.symlinkSync("README.md", path.join(other, "typed"));
  git(other, "add", "-A");
  git(other, "commit", "-qm", "old tip files");
  const oldSha = git(other, "rev-parse", "HEAD");
  git(other, "push", "-q", "origin", branch);
  git(repo, "fetch", "-q", "origin", branch);
  git(repo, "update-ref", `refs/heads/${branch}`, oldSha);
  const leftover = await createRoleWorktree({ repo, role: "developer", sessionId, ref: branch });
  // The published tip.
  opts.mutateTip(other);
  git(other, "add", "-A");
  git(other, "commit", "-qm", "W tip");
  const tipSha = git(other, "rev-parse", "HEAD");
  git(other, "push", "-q", "origin", branch);
  fs.rmSync(other, { recursive: true, force: true });
  git(repo, "fetch", "-q", "origin", branch);
  const advanced = await fastForwardLocalBranchToSha({ repo, branch, sha: tipSha, expectedIssueId: "issue-1882" });
  assert.equal(advanced, true, "Dealer branch advance publishes the tip and records the leftover");
  assert.equal(git(leftover.path, "rev-parse", "HEAD"), tipSha, "leftover HEAD is at the published tip");
  assert.equal(
    git(leftover.path, "write-tree"),
    git(leftover.path, "rev-parse", `${oldSha}^{tree}`),
    "leftover index still equals the old tree"
  );
  return { leftover, tipSha, oldSha };
}

test("NOT-1882: recorded-leftover release handles a tip that deletes and type-changes tracked paths", async () => {
  const { resetRecordedStaleIndexLeftoverToTip, readStaleIndexLeftoverRecord } = await import("./git-worktree.js");
  const branch = "issue-1882-deletes";
  const { leftover, tipSha } = await recordedLeftoverShape1882({
    branch,
    sessionId: "s-1882-deletes",
    mutateTip: (other) => {
      fs.rmSync(path.join(other, "doomed.txt"));
      fs.rmSync(path.join(other, "typed"));
      fs.writeFileSync(path.join(other, "typed"), "now a regular file\n");
      fs.writeFileSync(path.join(other, "attempt-deletes.txt"), "attempt work\n");
    },
  });
  const result = await resetRecordedStaleIndexLeftoverToTip({
    repo,
    holderPath: leftover.path,
    branch,
    issueId: "issue-1882",
  });
  assert.equal(result.ok, true, `a recorded leftover whose tip deletes/type-changes paths must release (${JSON.stringify(result)})`);
  assert.equal(fs.existsSync(path.join(leftover.path, "doomed.txt")), false, "the tip-deleted file is gone");
  assert.equal(fs.lstatSync(path.join(leftover.path, "typed")).isSymbolicLink(), false, "the type-changed path is no longer a symlink");
  assert.equal(fs.readFileSync(path.join(leftover.path, "typed"), "utf8"), "now a regular file\n");
  assert.equal(fs.readFileSync(path.join(leftover.path, "attempt-deletes.txt"), "utf8"), "attempt work\n");
  assert.equal(git(leftover.path, "rev-parse", "HEAD"), tipSha);
  assert.equal(await isWorktreeClean(leftover.path), true, "checkout is clean at the tip after release");
  const record = await readStaleIndexLeftoverRecord({ repo, holderPath: leftover.path });
  assert.equal(record, null, "the leftover record is forgotten after release");
  await dropWorktree(leftover.path);
});

// NOT-1882 (repair round 3): an edit landing AFTER the final exact-match
// re-verification but before the tip files are written must not be erased.
// The round-2 test injected at `read-tree`, before that re-verification, so
// it never exercised the interval between the last check and
// `checkout-index -f -a` — which then overwrote the edit unconditionally.
// This test injects exactly at `checkout-index` (the observer fires before
// the command spawns): work written into a tip-modified path and into a
// tip-added path must both survive, and the reset must refuse.
test("NOT-1882: recorded-leftover reset refuses (and preserves) work landing at checkout-index, after the final check", async () => {
  const {
    resetRecordedStaleIndexLeftoverToTip,
    readStaleIndexLeftoverRecord,
    observeGitCommands,
  } = await import("./git-worktree.js");
  const branch = "issue-1882-late-edit";
  const { leftover, oldSha } = await recordedLeftoverShape1882({
    branch,
    sessionId: "s-1882-late-edit",
    mutateTip: (other) => {
      fs.writeFileSync(path.join(other, "README.md"), "hello\ntip change\n");
      fs.writeFileSync(path.join(other, "attempt-late-edit.txt"), "attempt work\n");
    },
  });

  let landed = false;
  const stop = observeGitCommands((args, cwd) => {
    if (landed || cwd !== leftover.path) return;
    if (!args.includes("checkout-index")) return;
    landed = true;
    // A direct filesystem edit to a path the tip modifies...
    fs.writeFileSync(path.join(leftover.path, "README.md"), "hello\noperator late edit\n");
    // ...and new work at a path the tip adds.
    fs.writeFileSync(path.join(leftover.path, "attempt-late-edit.txt"), "operator attempt work\n");
  });
  let result: Awaited<ReturnType<typeof resetRecordedStaleIndexLeftoverToTip>>;
  try {
    result = await resetRecordedStaleIndexLeftoverToTip({
      repo,
      holderPath: leftover.path,
      branch,
      issueId: "issue-1882",
    });
  } finally {
    stop();
  }
  assert.equal(landed, true, "the late edit landed at the checkout-index point, after the final check");
  assert.equal(result.ok, false, `late-arriving work must refuse the reset (${JSON.stringify(result)})`);
  assert.equal(
    fs.readFileSync(path.join(leftover.path, "README.md"), "utf8"),
    "hello\noperator late edit\n",
    "the late edit to a tip-modified path survives byte-for-byte"
  );
  assert.equal(
    fs.readFileSync(path.join(leftover.path, "attempt-late-edit.txt"), "utf8"),
    "operator attempt work\n",
    "late work at a tip-added path survives byte-for-byte"
  );
  assert.equal(
    git(leftover.path, "write-tree"),
    git(leftover.path, "rev-parse", `${oldSha}^{tree}`),
    "the real index was never half-reset: it still equals the old tree"
  );
  const record = await readStaleIndexLeftoverRecord({ repo, holderPath: leftover.path });
  assert.ok(record, "the leftover record is kept for a later retry");
  await dropWorktree(leftover.path);
});

// NOT-1882 (repair round 4): the checkout-index test above writes by PATH,
// so its edit lands at a fresh path/inode the capture never touched. An
// editor that opened a tracked file BEFORE capture instead holds a
// descriptor to the captured inode itself: it can write through that fd
// after the final pre-install staged-copy hash, and unlinking the staging
// copy then erases the edit unseen. The reset must preserve the captured
// copy through the install and re-hash it afterwards — a post-capture fd
// write refuses the reset, restores the recorded index, and the edit
// survives at its path byte-for-byte.
test("NOT-1882: recorded-leftover reset preserves a late write through a pre-capture open descriptor", async () => {
  const {
    resetRecordedStaleIndexLeftoverToTip,
    readStaleIndexLeftoverRecord,
    observeGitCommands,
  } = await import("./git-worktree.js");
  const branch = "issue-1882-late-fd";
  const { leftover, oldSha } = await recordedLeftoverShape1882({
    branch,
    sessionId: "s-1882-late-fd",
    mutateTip: (other) => {
      fs.writeFileSync(path.join(other, "README.md"), "hello\ntip change\n");
    },
  });

  // Open README before the reset: capture renames this inode aside, and
  // this descriptor keeps writing to it wherever it was captured to.
  const fd = fs.openSync(path.join(leftover.path, "README.md"), "r+");
  let landed = false;
  const stop = observeGitCommands((args, cwd) => {
    if (landed || cwd !== leftover.path) return;
    if (!args.includes("hash-object")) return;
    // Fire only at the post-install re-hash of the PRESERVED copies:
    // observer callbacks run before the command spawns, so this write
    // lands after capture + install and before those copies are
    // discarded — the exact interval a staging unlink used to erase.
    if (!args.some((a) => a.includes("dealer-stale-leftover-preserved"))) return;
    landed = true;
    fs.writeSync(fd, "operator fd late edit\n");
  });
  let result: Awaited<ReturnType<typeof resetRecordedStaleIndexLeftoverToTip>>;
  try {
    result = await resetRecordedStaleIndexLeftoverToTip({
      repo,
      holderPath: leftover.path,
      branch,
      issueId: "issue-1882",
    });
  } finally {
    stop();
    fs.closeSync(fd);
  }
  assert.equal(landed, true, "the fd write landed at the preserved-copy re-hash, after capture");
  assert.equal(result.ok, false, `a late fd write must refuse the reset (${JSON.stringify(result)})`);
  assert.equal(
    fs.readFileSync(path.join(leftover.path, "README.md"), "utf8"),
    "operator fd late edit\n",
    "the fd edit survives at its path byte-for-byte"
  );
  assert.equal(
    git(leftover.path, "write-tree"),
    git(leftover.path, "rev-parse", `${oldSha}^{tree}`),
    "the recorded index was restored: it still equals the old tree"
  );
  const record = await readStaleIndexLeftoverRecord({ repo, holderPath: leftover.path });
  assert.ok(record, "the leftover record is kept for a later retry");
  await dropWorktree(leftover.path);
});
