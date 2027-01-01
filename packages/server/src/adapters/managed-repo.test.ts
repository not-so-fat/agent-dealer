import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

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

/** Non-throwing git run, for asserting on exit status + stderr of a walk. */
function gitRun(cwd: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function hostGitVersion(): readonly [number, number, number] | null {
  // Parsed locally (not via the module under test) so this test still runs
  // against a tree that predates the gc-safety exports.
  const m = execFileSync("git", ["--version"], { encoding: "utf8" }).match(
    /git version (\d+)\.(\d+)(?:\.(\d+))?/
  );
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

function isAtLeast248(version: readonly [number, number, number] | null): boolean {
  if (!version) return false;
  if (version[0] !== 2) return version[0] > 2;
  if (version[1] !== 48) return version[1] > 48;
  return version[2] >= 0;
}

/**
 * Build the incident shape in a partial clone `dest` of bare origin `bare`
 * (dest on `main`, the local commit not yet made):
 *
 * 1. a developer commit made locally, pushed as `feature`;
 * 2. an explicit `git gc --prune=now` while `main` still points at it — the
 *    box clone held thousands of packs, so by the fatal gc the local commit
 *    was packed, not loose (a loose copy survives the upstream repack bug);
 * 3. a child commit of it, made in a second clone and pushed to `feature`;
 * 4. `feature` moved to that fetched child (now in a `.promisor` pack),
 *    `main` reset back to origin, reflogs expired — the local commit is
 *    reachable only as the promisor child's parent.
 */
function buildPromisorParentShape(dest: string, bare: string): { localSha: string; childSha: string } {
  gitOut(dest, "config", "user.email", "test@example.com");
  gitOut(dest, "config", "user.name", "Test");
  fs.writeFileSync(path.join(dest, "local.txt"), "local work\n");
  gitOut(dest, "add", ".");
  gitOut(dest, "commit", "-m", "local commit");
  const localSha = gitOut(dest, "rev-parse", "HEAD");
  gitOut(dest, "push", "-q", "origin", "HEAD:refs/heads/feature");
  // Pack the local commit while a branch still points straight at it.
  gitOut(dest, "gc", "-q", "--prune=now");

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

  gitOut(dest, "fetch", "-q", "origin", "feature");
  gitOut(dest, "update-ref", "refs/heads/feature", childSha);
  gitOut(dest, "update-ref", "refs/heads/main", "origin/main");
  gitOut(dest, "symbolic-ref", "HEAD", "refs/heads/main");
  gitOut(dest, "reset", "-q", "--hard", "origin/main");
  gitOut(dest, "reflog", "expire", "--expire=now", "--all");
  assert.equal(gitOut(dest, "rev-parse", "refs/heads/feature^"), localSha);
  return { localSha, childSha };
}

/** A fresh `--filter=blob:none` clone of `bare` shaped by {@link buildPromisorParentShape}. */
function partialCloneWithPromisorParent(): { dest: string; localSha: string; childSha: string } {
  const bare = initBareOriginWithMain();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-partial-"));
  execFileSync("git", ["clone", "-q", "--filter=blob:none", `file://${bare}`, dest]);
  const { localSha, childSha } = buildPromisorParentShape(dest, bare);
  return { dest, localSha, childSha };
}

function packNames(dest: string): string[] {
  const packDir = path.join(dest, ".git", "objects", "pack");
  return fs
    .readdirSync(packDir)
    .filter((name) => name.endsWith(".pack"))
    .sort();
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

  const { localSha } = buildPromisorParentShape(dest, bare);

  await maintainManagedClone(dest);

  // Both walks the incident broke must exit 0 and still reach the local commit.
  // These come FIRST, before the config assertions below: before the fix the
  // failure that mattered was the lost object on these walks, not a config
  // value, and asserting config first masked exactly that.
  const all = gitRun(dest, "rev-list", "--all", "--reflog");
  assert.equal(all.status, 0, `rev-list --all --reflog must exit 0, stderr: ${all.stderr}`);
  assert.ok(all.stdout.split("\n").includes(localSha), "local commit must survive maintenance");
  const objects = gitRun(
    dest,
    "rev-list", "--objects", "--all", "--reflog", "--indexed-objects", "--exclude-promisor-objects"
  );
  assert.equal(objects.status, 0, `rev-list --objects ... must exit 0, stderr: ${objects.stderr}`);
  assert.equal(gitOut(dest, "cat-file", "-t", localSha), "commit");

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

test("pre-fix gc loses the local commit on git <2.48; Dealer maintenance preserves it", async (t) => {
  const version = hostGitVersion();
  const fixed = isAtLeast248(version);

  // The pre-fix maintenance path: automatic gc/repack (here forced, as the
  // box's successful auto-gc was). On git <2.48 its
  // `--exclude-promisor-objects` repack walk drops the packed local commit,
  // and the incident walks then fail with `Could not read <sha>`.
  const unsafe = partialCloneWithPromisorParent();
  gitRun(unsafe.dest, "gc", "--prune=now");
  const broken = gitRun(unsafe.dest, "rev-list", "--all", "--reflog");
  t.diagnostic(
    `unsafe gc on git ${version?.join(".") ?? "unknown"}: rev-list --all --reflog exit=${broken.status} ` +
      `stderr=${broken.stderr.trim().split("\n").slice(0, 2).join(" | ")}`
  );
  if (fixed) {
    assert.equal(broken.status, 0, `git >=2.48 repack must keep the local commit, stderr: ${broken.stderr}`);
  } else {
    assert.notEqual(
      broken.status,
      0,
      "on git <2.48 the pre-fix gc must lose the packed local commit (this is the 2.43 incident shape)"
    );
    assert.match(broken.stderr, /Could not read|bad tree object|exists in commit-graph but not in the object database/);
  }

  // The same shape through Dealer's maintenance path must survive on any git.
  const safe = partialCloneWithPromisorParent();
  await maintainManagedClone(safe.dest);
  const all = gitRun(safe.dest, "rev-list", "--all", "--reflog");
  assert.equal(all.status, 0, `rev-list --all --reflog must exit 0 after Dealer maintenance, stderr: ${all.stderr}`);
  assert.ok(all.stdout.split("\n").includes(safe.localSha), "local commit must survive Dealer maintenance");
  const objects = gitRun(
    safe.dest,
    "rev-list", "--objects", "--all", "--reflog", "--indexed-objects", "--exclude-promisor-objects"
  );
  assert.equal(objects.status, 0, `rev-list --objects ... must exit 0 after Dealer maintenance, stderr: ${objects.stderr}`);
});

test("maintainManagedClone fails closed (prune-only, no repack) when partial-clone detection errors", async () => {
  const { dest, localSha } = partialCloneWithPromisorParent();
  const packsBefore = packNames(dest);

  // A `git` shim that delegates everything to the real git except the
  // promisor config query, which fails the way a real query failure does
  // (exit 128, not the exit-1 no-match). Corrupting the config file itself
  // cannot produce this split: git then refuses `rev-parse` too, so
  // maintenance would no-op before detection is even reached.
  const realGit = (process.env.PATH ?? "")
    .split(path.delimiter)
    .map((dir) => path.join(dir, "git"))
    .find((candidate) => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  assert.ok(realGit, "real git must be findable on PATH to build the shim");
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-git-shim-"));
  const shimPath = path.join(shimDir, "git");
  fs.writeFileSync(
    shimPath,
    [
      "#!/bin/sh",
      'for a in "$@"; do case "$a" in *promisor*) echo "fatal: simulated partial-clone query failure" >&2; exit 128;; esac; done',
      `exec ${JSON.stringify(realGit)} "$@"`,
      "",
    ].join("\n")
  );
  fs.chmodSync(shimPath, 0o755);

  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDir}${path.delimiter}${savedPath ?? ""}`;
  try {
    await maintainManagedClone(dest);
  } finally {
    process.env.PATH = savedPath;
  }

  // Fail-closed prune-only maintenance does not repack: the pack set is
  // untouched. (Pre-fix, the swallowed query error read as "full clone" and
  // `git gc` repacked — replacing the packs and, on git <2.48, dropping the
  // local commit.)
  assert.deepEqual(packNames(dest), packsBefore, "unknown clone type must not be repacked");
  const all = gitRun(dest, "rev-list", "--all", "--reflog");
  assert.equal(all.status, 0, `rev-list --all --reflog must exit 0, stderr: ${all.stderr}`);
  assert.ok(all.stdout.split("\n").includes(localSha), "local commit must survive");
});
