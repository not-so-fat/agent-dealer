// packages/server/src/adapters/worktree-exclude.test.ts
//
// NOT-975: after developer-worktree preparation adds the sandbox-mountpoint exclude, a
// `.tbh-sandbox-mountpoint.<pid>` marker at any depth neither shows in
// `git status --porcelain` nor is staged by `git add -A` — while real files still are.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SANDBOX_MOUNTPOINT_EXCLUDE_LINE, ensureWorktreeExcluded } from "./worktree-exclude.js";

let dirs: string[] = [];

after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initWorktree(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-wt-exclude-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "test");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}

function writeMarker(worktree: string, relativeDir: string, pid: number): void {
  fs.mkdirSync(path.join(worktree, relativeDir), { recursive: true });
  fs.writeFileSync(path.join(worktree, relativeDir, `.tbh-sandbox-mountpoint.${pid}`), "");
}

test("NOT-975: sandbox mountpoint markers are invisible to status and git add -A at any depth", () => {
  const worktree = initWorktree();

  // Helper-level check of the pattern semantics. That developer-worktree preparation
  // (runDeveloperEffect) adds this exclude before spawn is covered end-to-end by the
  // NOT-975 spawn-spy test in coordinator/developer-effect.test.ts.
  ensureWorktreeExcluded(worktree, SANDBOX_MOUNTPOINT_EXCLUDE_LINE);

  writeMarker(worktree, ".agents", 123);
  writeMarker(worktree, ".muse", 749383);
  writeMarker(worktree, path.join("deep", "nested"), 42);
  writeMarker(worktree, ".", 7);

  assert.equal(git(worktree, "status", "--porcelain"), "");

  git(worktree, "add", "-A");
  assert.equal(git(worktree, "status", "--porcelain"), "");
  assert.equal(git(worktree, "diff", "--cached", "--name-only"), "");

  // Control: the same `git add -A` does stage a real file, so the emptiness above is the
  // exclude at work, not a broken add.
  fs.writeFileSync(path.join(worktree, "real.txt"), "real\n");
  assert.match(git(worktree, "status", "--porcelain"), /\?\? real\.txt/);
  git(worktree, "add", "-A");
  assert.equal(git(worktree, "diff", "--cached", "--name-only"), "real.txt");
});

test("ensureWorktreeExcluded is idempotent and preserves other exclude lines", () => {
  const worktree = initWorktree();

  ensureWorktreeExcluded(worktree, "/.agent-dealer-visual-qa/");
  ensureWorktreeExcluded(worktree, SANDBOX_MOUNTPOINT_EXCLUDE_LINE);
  ensureWorktreeExcluded(worktree, SANDBOX_MOUNTPOINT_EXCLUDE_LINE);

  const excludeOut = git(worktree, "rev-parse", "--git-path", "info/exclude");
  const lines = fs
    .readFileSync(path.resolve(worktree, excludeOut), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#"));
  assert.deepEqual(lines, ["/.agent-dealer-visual-qa/", SANDBOX_MOUNTPOINT_EXCLUDE_LINE]);
});
