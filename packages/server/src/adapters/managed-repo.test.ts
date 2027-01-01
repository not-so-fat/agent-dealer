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

/**
 * Run the maintenance path Dealer uses on a managed clone. On the pre-fix
 * code there was no Dealer maintenance entry point — automatic gc could
 * repack the clone at any time — so fall back to the raw `git gc` that
 * auto-gc ran. `--prune=now` forces gc's repack/prune walks to run during
 * the test instead of deferring them behind the 2-week grace period.
 */
async function runDealerMaintenance(dest: string): Promise<void> {
  if (typeof maintainManagedClone === "function") {
    await maintainManagedClone(dest);
    return;
  }
  execFileSync("git", ["gc", "--prune=now"], { cwd: dest });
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
  // Pack the local commit (the incident cache clone held thousands of packs;
  // a merely loose commit is not put at risk by repack the same way).
  gitOut(dest, "repack", "-a", "-d", "-q");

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
  // Isolate the incident shape: no other ref, reflog, or FETCH_HEAD may keep
  // the local commit reachable, and origin no longer has it anywhere.
  gitOut(dest, "update-ref", "refs/heads/main", "origin/main");
  gitOut(dest, "update-ref", "-d", "refs/remotes/origin/feature");
  execFileSync("git", ["-C", bare, "update-ref", "-d", "refs/heads/feature"]);
  fs.rmSync(path.join(dest, ".git", "FETCH_HEAD"), { force: true });
  gitOut(dest, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");

  // Run Dealer maintenance, capturing (not hiding) a failure: on git 2.43
  // without the fix, raw gc dies here with `Could not read <localSha>` /
  // `fatal: unable to parse commit <localSha>` — the incident's steady-state
  // symptom — instead of completing.
  //
  // Demonstrated (not just asserted): with non-test code reverted to the
  // pre-fix base and this test run under a locally built git 2.43.0, this
  // test fails at the `rev-list --all --reflog` walk below with
  // `error: Could not read <localSha>` / `fatal: Failed to traverse parents
  // of commit <childSha>`; at the fixed head under the same git 2.43.0 it
  // passes. On git >= 2.48 upstream fixed the bug, so a pre-fix run there
  // instead fails on the gc.auto assertion at the end of this test.
  let maintenanceError: string | null = null;
  try {
    await runDealerMaintenance(dest);
  } catch (err) {
    const e = err as { stderr?: Buffer | string; message?: string };
    maintenanceError = (e.stderr?.toString() ?? e.message ?? String(err)).trim();
  }

  // Both walks the incident broke must exit 0 and still reach the local commit.
  const all = gitOut(dest, "rev-list", "--all", "--reflog");
  assert.ok(all.split("\n").includes(localSha), "local commit must survive maintenance");
  // Exit 0 is the assertion (execFileSync throws otherwise): on git 2.43 this
  // walk is the one that died with `Could not read <localSha>` after repack.
  gitOut(
    dest,
    "rev-list", "--objects", "--all", "--reflog", "--indexed-objects", "--exclude-promisor-objects"
  );
  assert.equal(gitOut(dest, "cat-file", "-t", localSha), "commit");
  assert.equal(
    maintenanceError,
    null,
    `Dealer maintenance must succeed on the parent-of-promisor shape, got: ${maintenanceError}`
  );

  // Auto-gc is off in the managed clone (asserted last so a pre-fix failure
  // above reaches the fixture and the walks first).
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

test("partial-clone detection failure: maintenance runs no gc when clone kind cannot be established", async () => {
  const bare = initBareOriginWithMain();
  const resolved = await ensureIssueRepoCheckout("test-org/unknown-kind-app", {
    cloneUrlOverride: `file://${bare}`,
  });
  assert.equal(resolved.kind, "managed");
  const dest = resolved.repoPath;

  // A fresh loose object: a repacking gc would pack it away (loose file
  // gone); prune-only maintenance leaves fresh loose objects alone.
  gitOut(dest, "config", "user.email", "test@example.com");
  gitOut(dest, "config", "user.name", "Test");
  const tree = gitOut(dest, "rev-parse", "HEAD^{tree}");
  const probe = gitOut(dest, "commit-tree", tree, "-m", "probe");
  const probeFile = path.join(dest, ".git", "objects", probe.slice(0, 2), probe.slice(2));
  assert.ok(fs.existsSync(probeFile), "probe object starts loose");

  // A git shim that delegates everything to the real git except the
  // promisor config query, which fails with a non-(exit 1) error — so clone
  // kind cannot be established (distinct from "no promisor key", exit 1).
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "fixture-git-shim-"));
  const shimPath = path.join(shimDir, "git");
  fs.writeFileSync(
    shimPath,
    [
      "#!/bin/sh",
      'for a in "$@"; do',
      '  if [ "$a" = "--get-regexp" ]; then',
      '    echo "fatal: simulated config query failure" >&2',
      "    exit 128",
      "  fi",
      "done",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n")
  );
  fs.chmodSync(shimPath, 0o755);

  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${savedPath ?? ""}`;
  try {
    await runDealerMaintenance(dest);
  } finally {
    process.env.PATH = savedPath;
  }

  assert.ok(
    fs.existsSync(probeFile),
    "no gc may run when clone kind is unknown — the loose probe would have been packed away"
  );
  assert.equal(gitOut(dest, "cat-file", "-t", probe), "commit");
});
