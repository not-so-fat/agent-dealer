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
  classifyPartialCloneConfig,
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

test("partial clone: a local commit parented by a fetched promisor child survives Dealer maintenance, and auto-gc is off", async () => {
  const bare = initBareOriginWithMain();
  const resolved = await ensureIssueRepoCheckout("test-org/partial-app", {
    cloneUrlOverride: `file://${bare}`,
  });
  assert.equal(resolved.kind, "managed");
  const dest = resolved.repoPath;

  // A developer commit made locally in the partial clone, modifying an
  // existing tracked file (the upstream t5616 shape: exactly these are the
  // objects index-pack used to strand in a non-promisor pack).
  gitOut(dest, "config", "user.email", "test@example.com");
  gitOut(dest, "config", "user.name", "Test");
  fs.writeFileSync(path.join(dest, "README.md"), "hi\nlocal work\n");
  gitOut(dest, "add", ".");
  gitOut(dest, "commit", "-m", "local commit");
  const localSha = gitOut(dest, "rev-parse", "HEAD");
  gitOut(dest, "push", "-q", "origin", "main");
  // Pack the local commit the way background auto-gc would before the
  // fetch below (fixture setup, not the maintenance under test): on
  // git < 2.48 the local objects then live only in a non-promisor pack
  // while the fetched child lands in a promisor pack.
  gitOut(dest, "gc", "--prune=now");

  // A fetched child commit of that local commit (made in a second clone, pushed to origin).
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-other-"));
  execFileSync("git", ["clone", "-q", bare, other]);
  gitOut(other, "config", "user.email", "test@example.com");
  gitOut(other, "config", "user.name", "Test");
  fs.writeFileSync(path.join(other, "README.md"), "hi\nlocal work\nchild\n");
  gitOut(other, "add", ".");
  gitOut(other, "commit", "-m", "child of local");
  const childSha = gitOut(other, "rev-parse", "HEAD");
  gitOut(other, "push", "-q", "origin", "main");

  // Move the branch ref in the partial clone to the fetched child (pull
  // fast-forwards main): the local commit is now reachable only as its
  // parent (and via reflog) — the exact shape git 2.43 repack dropped
  // under `--exclude-promisor-objects`.
  gitOut(dest, "pull", "-q");
  assert.equal(gitOut(dest, "rev-parse", "HEAD"), childSha);
  assert.equal(gitOut(dest, "rev-parse", "HEAD^"), localSha);

  // Dealer maintenance. Pre-fix Dealer ran none and background auto-gc was
  // the maintenance that deleted these objects, so the fallback keeps a
  // pre-fix run reaching the walks below on an affected git (2.43 fails
  // here with `Could not read <localSha>`; see PR body).
  if (typeof maintainManagedClone === "function") {
    await maintainManagedClone(dest);
  } else {
    gitOut(dest, "gc", "--prune=now");
  }

  // Both walks the incident broke must exit 0 and still reach the local commit.
  // These come FIRST: a pre-fix failure must surface here, at the object
  // walk, not at a config assertion.
  const all = gitOut(dest, "rev-list", "--all", "--reflog");
  assert.ok(all.split("\n").includes(localSha), "local commit must survive maintenance");
  // Exit 0 is the assertion (execFileSync throws otherwise): on git 2.43 this
  // walk is the one that died with `Could not read <localSha>` after repack.
  gitOut(
    dest,
    "rev-list", "--objects", "--all", "--reflog", "--indexed-objects", "--exclude-promisor-objects"
  );
  assert.equal(gitOut(dest, "cat-file", "-t", localSha), "commit");

  // Auto-gc stays off and the clone really is partial (promisor remote).
  assert.equal(gitOut(dest, "config", "--get", "gc.auto"), "0");
  assert.equal(gitOut(dest, "config", "--get", "maintenance.auto"), "false");
  assert.match(gitOut(dest, "config", "--get", "remote.origin.promisor"), /^true$/);
});

test("classifyPartialCloneConfig: exit 1 is no-match/full, other failures are unknown", () => {
  assert.equal(classifyPartialCloneConfig(1, ""), "full");
  assert.equal(classifyPartialCloneConfig(0, "remote.origin.promisor true\n"), "partial");
  assert.equal(classifyPartialCloneConfig(0, "remote.origin.promisor false\n"), "full");
  assert.equal(classifyPartialCloneConfig(0, ""), "full");
  assert.equal(classifyPartialCloneConfig(128, ""), "unknown");
  assert.equal(classifyPartialCloneConfig(2, "garbage"), "unknown");
});

// A corrupt config fails every git command, so the only way to make the
// promisor query fail while the repo stays usable is to fault-inject that
// one invocation. Everything else delegates to the real git binary.
test(
  "maintainManagedClone fails closed (prune-only, no repacking gc) when partial-clone detection errors",
  { skip: process.platform === "win32" ? "shim needs a POSIX shell git" : false },
  async () => {
    const bare = initBareOriginWithMain();
    const resolved = await ensureIssueRepoCheckout("test-org/unknown-clone-app", {
      cloneUrlOverride: `file://${bare}`,
    });
    assert.equal(resolved.kind, "managed");
    const dest = resolved.repoPath;
    gitOut(dest, "config", "user.email", "test@example.com");
    gitOut(dest, "config", "user.name", "Test");
    fs.writeFileSync(path.join(dest, "README.md"), "hi\nunknown work\n");
    gitOut(dest, "add", ".");
    gitOut(dest, "commit", "-m", "local commit");
    const localSha = gitOut(dest, "rev-parse", "HEAD");
    // The commit (and its tree/blob) start loose; a repacking gc would
    // pack them and delete the loose copies. Prune-only leaves them loose.
    const loosePath = path.join(dest, ".git", "objects", localSha.slice(0, 2), localSha.slice(2));
    assert.ok(fs.existsSync(loosePath), "fixture commit must start loose");

    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-git-shim-"));
    const shimPath = path.join(shimDir, "git");
    fs.writeFileSync(
      shimPath,
      [
        "#!/bin/sh",
        'if [ "$1" = "config" ] && [ "$2" = "--get-regexp" ]; then',
        '  echo "fatal: injected config query failure" >&2; exit 128',
        "fi",
        `exec "${realGit}" "$@"`,
        "",
      ].join("\n")
    );
    fs.chmodSync(shimPath, 0o755);

    const originalPath = process.env.PATH ?? "";
    process.env.PATH = `${shimDir}:${originalPath}`;
    try {
      await maintainManagedClone(dest);
    } finally {
      process.env.PATH = originalPath;
    }

    assert.ok(
      fs.existsSync(loosePath),
      "maintenance must not repack (gc) when clone type cannot be established"
    );
    assert.equal(gitOut(dest, "cat-file", "-t", localSha), "commit");
  }
);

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
