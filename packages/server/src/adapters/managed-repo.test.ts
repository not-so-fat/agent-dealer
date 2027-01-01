import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-managed-repo-"));

const { migrate } = await import("../db/index.js");
migrate();

const {
  applyManagedCloneGcSafety,
  classifyIssueRepo,
  ensureIssueRepoCheckout,
  maintainManagedClone,
  managedRepoPath,
  managedWorktreePath,
  resolveRemoteDefaultBranch,
  tryResolveOriginGitHubIdentity,
} = await import("./managed-repo.js");
const { getExecutionRoot } = await import("../paths.js");

function initFixtureRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "hi\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

test("resolveCheckoutBaseBranch: managed uses remote default; legacy keeps issue base", async () => {
  const { resolveCheckoutBaseBranch } = await import("./managed-repo.js");
  assert.equal(
    resolveCheckoutBaseBranch("develop", { kind: "managed", defaultBranch: "main" }),
    "main"
  );
  assert.equal(
    resolveCheckoutBaseBranch("develop", { kind: "legacy_local" }),
    "develop"
  );
  assert.equal(
    resolveCheckoutBaseBranch("main", { kind: "managed" }),
    "main"
  );
});

test("classifyIssueRepo: GitHub identity maps to managed path under execution root", () => {
  const r = classifyIssueRepo("acme/app");
  assert.equal(r.kind, "managed");
  if (r.kind === "managed") {
    assert.equal(r.identity, "github.com/acme/app");
    assert.equal(r.repoPath, path.join(getExecutionRoot(), "repos", "github.com/acme/app"));
    assert.equal(managedRepoPath(r.identity), r.repoPath);
    assert.equal(
      managedWorktreePath(r.identity, "sess-1", "developer"),
      path.join(getExecutionRoot(), "worktrees", "github.com/acme/app", "sess-1-developer")
    );
  }
});

test("classifyIssueRepo: legacy local path is recoverable when present, errors when missing", () => {
  const fixture = initFixtureRepo();
  const ok = classifyIssueRepo(fixture);
  assert.equal(ok.kind, "legacy_local");
  if (ok.kind === "legacy_local") assert.equal(ok.repoPath, fixture);

  assert.throws(
    () => classifyIssueRepo(path.join(os.tmpdir(), "missing-dealer-repo-xyz")),
    /Legacy issue repo path is missing/
  );
});

test("ensureIssueRepoCheckout clones from override into managed layout and reads default branch", async () => {
  const fixture = initFixtureRepo();
  const resolved = await ensureIssueRepoCheckout("test-org/fixture-app", {
    cloneUrlOverride: fixture,
  });
  assert.equal(resolved.kind, "managed");
  assert.ok(fs.existsSync(path.join(resolved.repoPath, ".git")));
  assert.equal(resolved.defaultBranch, "main");
  assert.equal(await resolveRemoteDefaultBranch(resolved.repoPath), "main");
});

test("tryResolveOriginGitHubIdentity returns null when origin is not GitHub", async () => {
  const fixture = initFixtureRepo();
  assert.equal(await tryResolveOriginGitHubIdentity(fixture), null);
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/from-origin.git"], {
    cwd: fixture,
  });
  assert.equal(await tryResolveOriginGitHubIdentity(fixture), "github.com/acme/from-origin");
});

/// Bare origin for the partial-clone gc tests: `file://` so `--filter=blob:none` applies.
function initBareOriginWithMain(): string {
  const seed = initFixtureRepo();
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-bare-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  // A local bare origin must opt in or upload-pack ignores the clone filter.
  execFileSync("git", ["config", "uploadpack.allowFilter", "true"], { cwd: bare });
  execFileSync("git", ["push", "-q", bare, "main"], { cwd: seed });
  return bare;
}

function gitOut(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Like gitOut but with lazy promisor fetching off, so a missing local object cannot be silently restored from origin and mask maintenance loss. */
function gitOutNoLazy(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  }).trim();
}

test("partial clone: a local commit parented by a fetched promisor child survives Dealer maintenance, and auto-gc is off", async () => {
  const bare = initBareOriginWithMain();
  const resolved = await ensureIssueRepoCheckout("test-org/partial-app", {
    cloneUrlOverride: `file://${bare}`,
  });
  assert.equal(resolved.kind, "managed");
  const dest = resolved.repoPath;
  // The clone really is partial (promisor remote), like the managed cache clone.
  assert.match(gitOut(dest, "config", "--get", "remote.origin.promisor"), /^true$/);

  // A developer commit made locally in the partial clone.
  gitOut(dest, "config", "user.email", "test@example.com");
  gitOut(dest, "config", "user.name", "Test");
  fs.writeFileSync(path.join(dest, "local.txt"), "local work\n");
  gitOut(dest, "add", ".");
  gitOut(dest, "commit", "-m", "local commit");
  const localSha = gitOut(dest, "rev-parse", "HEAD");
  gitOut(dest, "push", "-q", "origin", `HEAD:refs/heads/feature`);
  // Pack the local commit (incident shape: local commits lived in packs, so a
  // repack that excludes it deletes the only copy), then move HEAD back so
  // the local commit is reachable only as the fetched child's parent.
  gitOut(dest, "gc", "-q", "--prune=now");
  gitOut(dest, "checkout", "-q", "-B", "main", "origin/main");

  // A fetched child commit of that local commit (made in a second clone, pushed to origin).
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-other-"));
  execFileSync("git", ["clone", "-q", bare, other]);
  gitOut(other, "config", "user.email", "test@example.com");
  gitOut(other, "config", "user.name", "Test");
  gitOut(other, "fetch", "-q", "origin", "feature");
  gitOut(other, "checkout", "-q", "feature");
  fs.writeFileSync(path.join(other, "child.txt"), "child\n");
  gitOut(other, "add", ".");
  gitOut(other, "commit", "-m", "child of local");
  const childSha = gitOut(other, "rev-parse", "HEAD");
  gitOut(other, "push", "-q", "origin", "feature");

  // Move the branch ref in the partial clone to the fetched child: the local
  // commit is now reachable only as its parent (and via reflog) — the exact
  // shape git 2.43 repack dropped under `--exclude-promisor-objects`.
  gitOut(dest, "fetch", "-q", "origin", "feature");
  gitOut(dest, "update-ref", "refs/heads/feature", childSha);
  assert.equal(gitOut(dest, "rev-parse", "refs/heads/feature^"), localSha);
  gitOut(dest, "reflog", "expire", "--expire=now", "--all");
  // Remove local+child from origin so lazy promisor fetching cannot mask a
  // loss by restoring the local commit from the remote during the walks.
  gitOut(bare, "update-ref", "-d", "refs/heads/feature");
  gitOut(bare, "gc", "-q", "--prune=now");

  // Dealer's maintenance path. Pre-fix Dealer had no such entry point and
  // relied on automatic gc; the fallback reproduces that path (explicit gc
  // with immediate prune expiry, so the exclude-promisor cruft deletion is
  // deterministic instead of depending on object age) so a pre-fix run
  // reaches these walks and fails on the lost object, as on git 2.43.
  if (typeof maintainManagedClone === "function") {
    await maintainManagedClone(dest);
  } else {
    gitOut(dest, "gc", "--prune=now");
  }

  // Both walks the incident broke must exit 0 and still reach the local commit.
  // These run before any gc.auto assertion so a pre-fix failure is the lost
  // object (`Could not read <localSha>`), not a missing config value.
  const all = gitOutNoLazy(dest, "rev-list", "--all", "--reflog");
  assert.ok(all.split("\n").includes(localSha), "local commit must survive maintenance");
  // Exit 0 is the assertion (execFileSync throws otherwise): on git 2.43 this
  // walk is the one that died with `Could not read <localSha>` after repack.
  gitOutNoLazy(
    dest,
    "rev-list", "--objects", "--all", "--reflog", "--indexed-objects", "--exclude-promisor-objects"
  );
  assert.equal(gitOutNoLazy(dest, "cat-file", "-t", localSha), "commit");

  // Auto-gc/maintenance are off in the managed clone (asserted after survival).
  assert.equal(gitOut(dest, "config", "--get", "gc.auto"), "0");
  assert.equal(gitOut(dest, "config", "--get", "maintenance.auto"), "false");
});

test("existing managed clone gets gc.auto=0 / maintenance.auto=false on next use, no manual step", async () => {
  const bare = initBareOriginWithMain();
  const classified = classifyIssueRepo("test-org/existing-app");
  assert.equal(classified.kind, "managed");
  if (classified.kind !== "managed") return;
  // A pre-existing clone created outside Dealer's current path (no safe settings).
  fs.mkdirSync(path.dirname(classified.repoPath), { recursive: true });
  execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${bare}`, classified.repoPath]);
  assert.throws(() => gitOut(classified.repoPath, "config", "--get", "gc.auto"));
  assert.throws(() => gitOut(classified.repoPath, "config", "--get", "maintenance.auto"));

  await ensureIssueRepoCheckout("test-org/existing-app", { cloneUrlOverride: `file://${bare}` });

  assert.equal(gitOut(classified.repoPath, "config", "--get", "gc.auto"), "0");
  assert.equal(gitOut(classified.repoPath, "config", "--get", "maintenance.auto"), "false");
  // The standalone applicator is idempotent on the same clone.
  await applyManagedCloneGcSafety(classified.repoPath);
  assert.equal(gitOut(classified.repoPath, "config", "--get", "gc.auto"), "0");
});

test("maintenance fails closed when clone type cannot be established (unreadable config): no gc repack runs", async () => {
  const repo = initFixtureRepo();
  gitOut(repo, "config", "user.email", "test@example.com");
  // A loose local commit that a gc would pack; pack count must not change.
  fs.writeFileSync(path.join(repo, "local.txt"), "local work\n");
  gitOut(repo, "add", ".");
  gitOut(repo, "commit", "-m", "local commit");
  const localSha = gitOut(repo, "rev-parse", "HEAD");
  const packsBefore = fs.readdirSync(path.join(repo, ".git", "objects", "pack")).filter((f) => f.endsWith(".pack")).length;
  // Break config reads (git config exits 128, not the benign no-match 1):
  // clone type is now unestablishable, so maintenance must not gc.
  fs.appendFileSync(path.join(repo, ".git", "config"), "not valid [[[ config\n");

  await maintainManagedClone(repo);

  const packsAfter = fs.readdirSync(path.join(repo, ".git", "objects", "pack")).filter((f) => f.endsWith(".pack")).length;
  assert.equal(packsAfter, packsBefore, "no gc/repack pack may be created when clone type is unknown");
  assert.ok(fs.existsSync(path.join(repo, ".git", "objects", localSha.slice(0, 2), localSha.slice(2))), "loose local commit untouched");
});
