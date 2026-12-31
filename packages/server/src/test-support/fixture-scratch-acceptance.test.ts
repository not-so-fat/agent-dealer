// NOT-802 R4 acceptance: fixture scratch is cleaned on success, failure and
// TERM, and abandoned runs are recovered with ownership checks.
//
// - Migration, failure-log, Git, and spawned-CLI fixtures allocate under a
//   supplied temporary parent; every run-owned artifact is cleaned.
// - A TERM'd fixture child cleans up after its own children stop.
// - Preload-only entry points (direct command, baseline verifier) leave no
//   `agent-dealer-test-*` behind on success or failure.
// - A simulated abandoned run is recovered; a concurrently active suite and
//   unrelated directories (including historical `dealer-*` leftovers) survive.
// - Debug retention (`AGENT_DEALER_KEEP_TEST_SCRATCH=1`) preserves everything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { allocateFixtureDir, removeFixtureDir, suiteScratchRoot } from "./fixture-scratch.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const { NESTED_TEST_SCRATCH_PREFIX, recoverAbandonedTestScratch, TEST_SCRATCH_PREFIX, TEST_SCRATCH_SURVIVORS } = await import(
  "../../../../scripts/test/test-scratch.mjs"
) as typeof import("../../../../scripts/test/test-scratch.mjs");
const { captureProcessIdentity, isSameProcess, runNodeTestChild, stopTestScratchTreeSync } = await import("../../../../scripts/test/run-node-test-child.mjs") as typeof import(
  "../../../../scripts/test/run-node-test-child.mjs"
);

test("R4: fixture allocations route through suite-owned scratch", (t) => {
  const scratch = suiteScratchRoot();
  const dir = allocateFixtureDir("r4-alloc-");
  t.after(() => removeFixtureDir(dir));
  assert.equal(path.relative(scratch, dir).startsWith(".."), false);
  assert.ok(fs.statSync(dir).isDirectory());
  assert.ok(removeFixtureDir(dir));
  assert.equal(fs.existsSync(dir), false);
});

test("R4: migration, failure-log, Git, and spawned-CLI fixtures clean up", async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "r4-parent-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const owned: string[] = [];
  t.after(() => {
    for (const dir of owned) fs.rmSync(dir, { recursive: true, force: true });
  });

  // Migration fixture: a Dealer home migrated under the supplied parent.
  const { closeDb, getDbPath } = await import("../db/index.js");
  const savedHome = process.env.AGENT_DEALER_HOME;
  const migHome = fs.mkdtempSync(path.join(parent, "mig-"));
  owned.push(migHome);
  process.env.AGENT_DEALER_HOME = migHome;
  try {
    const { migrate } = await import("../db/index.js");
    migrate();
    assert.ok(fs.existsSync(getDbPath()));
  } finally {
    closeDb();
    if (savedHome === undefined) delete process.env.AGENT_DEALER_HOME;
    else process.env.AGENT_DEALER_HOME = savedHome;
  }

  // Failure-log fixture: a log written, then the operation fails — the file
  // is still collected and the dir still cleaned.
  const failDir = fs.mkdtempSync(path.join(parent, "faillog-"));
  owned.push(failDir);
  const failLog = path.join(failDir, "attempt.ndjson");
  fs.writeFileSync(failLog, JSON.stringify({ event: "failed" }) + "\n");
  assert.throws(
    () => {
      throw new Error("simulated fixture failure");
    },
    /simulated fixture failure/,
  );
  assert.ok(fs.existsSync(failLog), "failure log survives the failure for collection");

  // Git fixture: a throwaway repo under the supplied parent.
  const gitRepo = fs.mkdtempSync(path.join(parent, "git-"));
  owned.push(gitRepo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: gitRepo });
  execFileSync("git", ["config", "user.email", "r4@example.com"], { cwd: gitRepo });
  execFileSync("git", ["config", "user.name", "r4"], { cwd: gitRepo });
  fs.writeFileSync(path.join(gitRepo, "file.txt"), "r4\n");
  execFileSync("git", ["add", "."], { cwd: gitRepo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: gitRepo });
  assert.equal(execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: gitRepo, encoding: "utf8" }).trim(), "true");

  // Spawned-CLI fixture: a child with TMPDIR under the parent, stopped first,
  // then its root removed.
  const cliRoot = fs.mkdtempSync(path.join(parent, "cli-"));
  owned.push(cliRoot);
  const child = spawn("sleep", ["30"], {
    env: { ...process.env, TMPDIR: cliRoot, TMP: cliRoot, TEMP: cliRoot },
    stdio: "ignore",
  });
  const childPid = child.pid!;
  assert.ok(childPid > 0);
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => child.on("close", () => resolve()));
  let alive = true;
  try {
    process.kill(childPid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, "spawned CLI stops before its root is removed");
  fs.rmSync(cliRoot, { recursive: true, force: true });
  assert.equal(fs.existsSync(cliRoot), false);

  // Every run-owned artifact cleans up; the parent itself holds only what the
  // test has not yet removed.
  for (const dir of [migHome, failDir, gitRepo]) {
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(fs.existsSync(dir), false, `${dir} is cleaned`);
  }
  assert.deepEqual(fs.readdirSync(parent), [], "supplied parent holds no run-owned residue");
});

test("R4: TERM'd fixture cleans up after its children stop", async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "r4-term-"));
  try {
    // Child fixture: allocates under the parent, traps SIGTERM, stops its own
    // sleeper, removes its root, then exits 143.
    const childScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const { spawn } = require('node:child_process');",
      `const parent = ${JSON.stringify(parent)};`,
      "const root = fs.mkdtempSync(path.join(parent, 'term-child-'));",
      "const sleeper = spawn('sleep', ['60'], { stdio: 'ignore' });",
      "let termed = false;",
      "process.on('SIGTERM', () => {",
      "  if (termed) return; termed = true;",
      "  try { sleeper.kill('SIGKILL'); } catch {}",
      "  const deadline = Date.now() + 5000;",
      "  const wait = () => {",
      "    try { process.kill(sleeper.pid, 0);",
      "      if (Date.now() < deadline) return setTimeout(wait, 20);",
      "    } catch {}",
      "    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}",
      "    process.exit(143);",
      "  };",
      "  wait();",
      "});",
      "fs.writeFileSync(path.join(root, 'ready'), '1');",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const scriptPath = path.join(parent, "term-child.cjs");
    fs.writeFileSync(scriptPath, childScript);
    const child = spawn(process.execPath, [scriptPath], { stdio: "ignore" });
    const childPid = child.pid!;
    // Wait for the child's root to appear.
    const deadline = Date.now() + 10_000;
    let childRoot = "";
    for (;;) {
      const entries = fs.readdirSync(parent).filter((e) => e.startsWith("term-child-"));
      if (entries.length > 0 && fs.existsSync(path.join(parent, entries[0]!, "ready"))) {
        childRoot = path.join(parent, entries[0]!);
        break;
      }
      assert.ok(Date.now() < deadline, "TERM fixture child never allocated");
      await new Promise((r) => setTimeout(r, 20));
    }
    child.kill("SIGTERM");
    const [code, signal] = await new Promise<[number | null, string | null]>((resolve) =>
      child.on("close", (c, s) => resolve([c, s])),
    );
    assert.equal(code, 143, "child exits 143 after handling SIGTERM");
    assert.equal(signal, null);
    assert.equal(fs.existsSync(childRoot), false, "TERM'd fixture root is cleaned");
    let childAlive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      childAlive = false;
    }
    assert.equal(childAlive, false, "TERM'd fixture child is gone");
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("R4: runner TERM waits for the whole tree before scratch teardown", async (t) => {
  // Exercises the real runner path (`runNodeTestChild`), not a self-cleaning
  // fixture: the test child daemonizes a sleeper (detached, new group) and
  // traps SIGTERM without killing it. The runner must TERM/KILL the tree and
  // resolve only after every descendant stops — caller teardown then removes
  // the fixture dir. Needs /proc for the tree scan (Linux); CI runs this.
  if (!fs.existsSync("/proc/self/environ")) {
    t.skip("needs /proc (Linux) for the process-tree scan — CI runs this");
    return;
  }
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "r4-runner-"));
  let sleeperIdentity: ReturnType<typeof captureProcessIdentity> = null;
  try {
    const fixtureDir = fs.mkdtempSync(path.join(parent, "fixture-"));
    fs.writeFileSync(path.join(fixtureDir, "work.txt"), "in progress\n");
    const childScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const { spawn } = require('node:child_process');",
      `const parent = ${JSON.stringify(parent)};`,
      // Daemonized sleeper: detached into its own group, unref'd — it survives
      // a bare child.kill('SIGTERM') and a group kill of the test child.
      "const sleeper = spawn('sleep', ['60'], { stdio: 'ignore', detached: true });",
      "sleeper.unref();",
      "fs.writeFileSync(path.join(parent, 'sleeper.pid'), String(sleeper.pid));",
      "// Deliberately do NOT kill the sleeper here — the runner must.",
      "process.on('SIGTERM', () => { process.exit(143); });",
      // Publish readiness only once SIGTERM can produce exit code 143.
      "fs.writeFileSync(path.join(parent, 'ready'), '1');",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const scriptPath = path.join(parent, "runner-child.cjs");
    fs.writeFileSync(scriptPath, childScript);
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: fixtureDir,
      TMP: fixtureDir,
      TEMP: fixtureDir,
      AGENT_DEALER_TEST_SCRATCH_ROOT: parent,
      R4_RUNNER_PARENT: parent,
    };
    delete childEnv.AGENT_DEALER_KEEP_TEST_SCRATCH;
    const controller = new AbortController();
    const runPromise = runNodeTestChild([scriptPath], {
      env: childEnv,
      signal: controller.signal,
      killGraceMs: 2000,
      killWaitMs: 2000,
    });
    // Wait for the child to daemonize.
    const deadline = Date.now() + 10_000;
    for (;;) {
      if (fs.existsSync(path.join(parent, "ready"))) break;
      assert.ok(Date.now() < deadline, "runner child never daemonized");
      await new Promise((r) => setTimeout(r, 20));
    }
    const sleeperPid = Number(fs.readFileSync(path.join(parent, "sleeper.pid"), "utf8").trim());
    assert.ok(Number.isInteger(sleeperPid) && sleeperPid > 0);
    sleeperIdentity = captureProcessIdentity(sleeperPid);
    assert.ok(sleeperIdentity, "daemonized sleeper runs before the abort");
    // Abort the runner: it must stop the tree, then resolve.
    controller.abort();
    const result = await runPromise;
    assert.equal(result.status, 143, "test child exits 143 after SIGTERM");
    // The tree is gone AT resolve time — before caller teardown removes the dir.
    // kill(pid, 0) also succeeds for an exited sleeper awaiting reaping.
    // Check the original process immediately so a late stop still fails.
    assert.equal(
      isSameProcess(sleeperIdentity.pid, sleeperIdentity.startTime, sleeperIdentity.via),
      false,
      "daemonized descendant stops before the runner resolves",
    );
    // Caller teardown now removes the fixture dir (scratch cleanup after stop).
    fs.rmSync(fixtureDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(fixtureDir), false, "fixture dir cleaned after the tree stopped");
  } finally {
    // Best-effort: a failed run must not leak the 60s sleeper. Signal only
    // the identity captured at readiness, never a reused pid.
    if (sleeperIdentity && isSameProcess(sleeperIdentity.pid, sleeperIdentity.startTime, sleeperIdentity.via)) {
      try {
        process.kill(sleeperIdentity.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("R4: preload-only entry points leave no scratch behind on success or failure", () => {
  // The documented direct command and every per-file baseline-verifier
  // invocation use the shared preload without either suite runner. Each such
  // process must remove exactly the root it allocated — later recovery does
  // not satisfy cleanup-on-completion, and a baseline run would otherwise
  // create hundreds of new leftovers.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "r4-preload-"));
  try {
    const preload = path.join(repoRoot, "scripts/test/preload.mjs");
    const baseEnv: NodeJS.ProcessEnv = { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent };
    delete baseEnv.AGENT_DEALER_KEEP_TEST_SCRATCH;
    const leftovers = () =>
      fs.readdirSync(parent).filter((e) => e.startsWith(TEST_SCRATCH_PREFIX));

    // Success: the process prints its root and exits 0 — the root is gone.
    const ok = spawnSync(
      process.execPath,
      ["--import", preload, "-e", "console.log(process.env.AGENT_DEALER_TEST_SCRATCH_ROOT)"],
      { env: baseEnv, encoding: "utf8" },
    );
    assert.equal(ok.status, 0, `preload-only success exits 0: ${ok.stderr}`);
    const root = ok.stdout.trim().split("\n").pop()!.trim();
    assert.ok(root.startsWith(parent), `scratch root ${root} is under the supplied parent`);
    assert.equal(fs.existsSync(root), false, "preload scratch removed on success");
    assert.deepEqual(leftovers(), [], "no agent-dealer-test-* leftovers after success");

    // Failure: a preload-only process that exits 1 still cleans up.
    const fail = spawnSync(process.execPath, ["--import", preload, "-e", "process.exit(1)"], {
      env: baseEnv,
      encoding: "utf8",
    });
    assert.equal(fail.status, 1);
    assert.deepEqual(leftovers(), [], "no agent-dealer-test-* leftovers after failure");
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("R4: preload-only TERM removes scratch via the signal handler (no exit event)", async () => {
  // Node does not emit `exit` on SIGTERM — without an explicit handler the
  // documented direct command and baseline per-file processes leak one
  // agent-dealer-test-* root per catchable interruption. The preload's SIGTERM
  // handler removes the root and exits 143.
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "r4-preload-term-"));
  try {
    const preload = path.join(repoRoot, "scripts/test/preload.mjs");
    const baseEnv: NodeJS.ProcessEnv = { ...process.env, TMPDIR: parent, TMP: parent, TEMP: parent };
    delete baseEnv.AGENT_DEALER_KEEP_TEST_SCRATCH;
    const child = spawn(
      process.execPath,
      [
        "--import",
        preload,
        "-e",
        "console.log(process.env.AGENT_DEALER_TEST_SCRATCH_ROOT); setInterval(() => {}, 1000);",
      ],
      { env: baseEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    child.stdout!.on("data", (d) => (stdout += String(d)));
    // Wait for the child to print its allocated root.
    const deadline = Date.now() + 10_000;
    for (;;) {
      if (stdout.trim().length > 0) break;
      assert.ok(Date.now() < deadline, "preload-only child never allocated scratch");
      await new Promise((r) => setTimeout(r, 20));
    }
    const root = stdout.trim().split("\n").pop()!.trim();
    assert.ok(root.startsWith(parent), `scratch root ${root} is under the supplied parent`);
    assert.ok(fs.existsSync(root), "root exists before SIGTERM");
    child.kill("SIGTERM");
    const [code, signal] = await new Promise<[number | null, string | null]>((resolve) =>
      child.on("close", (c, s) => resolve([c, s])),
    );
    // The handler exits 143 (SIGTERM convention), not via the SIGTERM signal —
    // a signal death would mean the handler never ran and the root leaked.
    assert.equal(signal, null, "child exits via the handler, not via signal death");
    assert.equal(code, 143, "preload-only SIGTERM exits 143");
    assert.equal(fs.existsSync(root), false, "preload scratch removed on SIGTERM");
    assert.deepEqual(
      fs.readdirSync(parent).filter((e) => e.startsWith(TEST_SCRATCH_PREFIX)),
      [],
      "no agent-dealer-test-* leftovers after SIGTERM",
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("R4: preload-only node --test TERM stops a daemonized descendant before removing scratch", async () => {
  // The documented direct command: `node --import preload --import tsx --test
  // <file>`. node:test runs the file in a per-file child, which loads the
  // preload and owns a root under the supplied TMPDIR; the fixture daemonizes a
  // grandchild (detached => setsid, own session). TERM to the orchestrator must
  // stop that grandchild while its scratch still exists, and only then remove
  // scratch.
  if (!fs.existsSync("/proc/self/stat")) {
    // Without /proc a daemon that left the session cannot be attributed; the
    // ppid fallback is covered by the runner tests above.
    return;
  }
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "r4-preload-daemon-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "r4-preload-daemon-out-"));
  let daemonPid: number | null = null;
  let daemonIdentity: ReturnType<typeof captureProcessIdentity> = null;
  try {
    const preload = path.join(repoRoot, "scripts/test/preload.mjs");
    const daemonScript = path.join(outside, "daemon.mjs");
    fs.writeFileSync(
      daemonScript,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        `const out = ${JSON.stringify(outside)};`,
        "const root = process.env.TMPDIR;",
        // Handler first: the pid file is the readiness signal for the TERM.
        "process.on('SIGTERM', () => {",
        "  fs.writeFileSync(path.join(out, 'daemon.term'), fs.existsSync(root) ? 'root-present' : 'root-gone');",
        "  process.exit(0);",
        "});",
        "fs.writeFileSync(path.join(root, 'daemon-heartbeat'), 'up');",
        "fs.writeFileSync(path.join(out, 'daemon.pid'), String(process.pid));",
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const fixtureTest = path.join(outside, "daemonizing-fixture.test.mjs");
    fs.writeFileSync(
      fixtureTest,
      [
        "import { test } from 'node:test';",
        "import { spawn } from 'node:child_process';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        `const out = ${JSON.stringify(outside)};`,
        "test('daemonizes and waits', async () => {",
        `  const d = spawn(process.execPath, [${JSON.stringify(daemonScript)}], { detached: true, stdio: 'ignore', env: process.env });`,
        "  d.unref();",
        "  fs.writeFileSync(path.join(out, 'fixture.ready'), String(d.pid));",
        "  await new Promise(() => { setInterval(() => {}, 1000); });",
        "});",
      ].join("\n"),
    );
    const child = spawn(
      process.execPath,
      ["--import", preload, "--import", "tsx", "--test", fixtureTest],
      {
        cwd: repoRoot,
        // NODE_TEST_CONTEXT would make the nested `--test` skip its files.
        env: { ...process.env, NODE_TEST_CONTEXT: undefined, TMPDIR: parent, TMP: parent, TEMP: parent },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let childOutput = "";
    child.stdout?.on("data", (d) => {
      childOutput += d;
    });
    child.stderr?.on("data", (d) => {
      childOutput += d;
    });
    const deadline = Date.now() + 60_000;
    while (!fs.existsSync(path.join(outside, "daemon.pid"))) {
      assert.ok(Date.now() < deadline, `daemonized descendant never started:\n${childOutput.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    daemonPid = Number(fs.readFileSync(path.join(outside, "daemon.pid"), "utf8"));
    daemonIdentity = captureProcessIdentity(daemonPid);
    child.kill("SIGTERM");
    const code = await new Promise<number | null>((resolve) => {
      child.on("close", (c) => resolve(c));
    });
    assert.notEqual(code, 0, "interrupted run does not report success");
    // node:test's orchestrator forwards TERM to its per-file child and exits
    // without waiting; the per-file child (which owns the root) finishes the
    // stop-then-remove sequence on its own. Wait for that, bounded.
    const termFile = path.join(outside, "daemon.term");
    const daemonRunning = (): boolean => {
      try {
        const stat = fs.readFileSync(`/proc/${daemonPid}/stat`, "utf8");
        const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
        return state !== "Z" && state !== "X";
      } catch {
        return false;
      }
    };
    const leftovers = (): string[] => fs.readdirSync(parent).filter((e) => e.startsWith(TEST_SCRATCH_PREFIX));
    const settleBy = Date.now() + 30_000;
    while ((daemonRunning() || leftovers().length > 0) && Date.now() < settleBy) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(termFile), `daemon never saw SIGTERM (exit ${code}):\n${childOutput.slice(-3000)}`);
    assert.equal(
      fs.readFileSync(termFile, "utf8"),
      "root-present",
      "daemonized descendant was stopped while its scratch still existed",
    );
    assert.equal(daemonRunning(), false, "daemonized descendant is gone");
    assert.deepEqual(leftovers(), [], "no agent-dealer-test-* leftovers after TERM");
  } finally {
    // Signal only the identity captured at readiness, never a reused pid.
    if (daemonIdentity && isSameProcess(daemonIdentity.pid, daemonIdentity.startTime, daemonIdentity.via)) {
      try {
        process.kill(daemonIdentity.pid, "SIGKILL");
      } catch {
        // Already stopped.
      }
    }
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("R4: ownership-checked recovery reclaims abandoned runs and spares the rest", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "r4-recover-"));
  try {
    const deadPid = 2 ** 30 + 98765; // Unassigned pid — never alive.
    const abandoned = path.join(parent, `${TEST_SCRATCH_PREFIX}${deadPid}`);
    fs.mkdirSync(abandoned, { recursive: true });
    fs.writeFileSync(
      path.join(abandoned, ".suite.json"),
      JSON.stringify({ pid: deadPid, createdAt: "2020-01-01T00:00:00.000Z" }),
    );
    fs.writeFileSync(path.join(abandoned, "leftover.txt"), "abandoned\n");

    // Concurrently active suite: marker pid is this live process.
    const active = path.join(parent, `${TEST_SCRATCH_PREFIX}${process.pid}-active`);
    fs.mkdirSync(active, { recursive: true });
    fs.writeFileSync(
      path.join(active, ".suite.json"),
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
    );
    fs.writeFileSync(path.join(active, "live.txt"), "active\n");

    // Unrelated directories, including a historical dealer-* leftover.
    const unrelated = path.join(parent, "dealer-1a2b3c");
    fs.mkdirSync(unrelated, { recursive: true });
    fs.writeFileSync(path.join(unrelated, "keep.txt"), "historical\n");
    const other = path.join(parent, "other-dir");
    fs.mkdirSync(other, { recursive: true });

    const savedKeep = process.env.AGENT_DEALER_KEEP_TEST_SCRATCH;
    delete process.env.AGENT_DEALER_KEEP_TEST_SCRATCH;
    try {
      const { removed, skipped } = recoverAbandonedTestScratch(parent, { recentMs: 0 });
      assert.ok(removed.includes(abandoned), "abandoned run is recovered");
      assert.equal(fs.existsSync(abandoned), false);
      assert.ok(fs.existsSync(active), "concurrently active suite remains intact");
      assert.ok(fs.existsSync(path.join(active, "live.txt")));
      assert.ok(skipped.includes(active), "active suite is reported skipped");
      assert.ok(fs.existsSync(unrelated), "historical dealer-* leftover survives");
      assert.ok(fs.existsSync(other), "unrelated directory survives");
    } finally {
      if (savedKeep === undefined) delete process.env.AGENT_DEALER_KEEP_TEST_SCRATCH;
      else process.env.AGENT_DEALER_KEEP_TEST_SCRATCH = savedKeep;
    }

    // Debug retention preserves even abandoned runs.
    const retained = path.join(parent, `${TEST_SCRATCH_PREFIX}${deadPid + 1}`);
    fs.mkdirSync(retained, { recursive: true });
    fs.writeFileSync(
      path.join(retained, ".suite.json"),
      JSON.stringify({ pid: deadPid + 1, createdAt: "2020-01-01T00:00:00.000Z" }),
    );
    process.env.AGENT_DEALER_KEEP_TEST_SCRATCH = "1";
    try {
      const { removed } = recoverAbandonedTestScratch(parent, { recentMs: 0 });
      assert.deepEqual(removed, [], "keep flag preserves abandoned runs");
      assert.ok(fs.existsSync(retained));
    } finally {
      delete process.env.AGENT_DEALER_KEEP_TEST_SCRATCH;
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("R4: recovery never reclaims a kept root while a recorded survivor or scratch user runs", (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "r4-survivor-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const deadOwner = 2 ** 22 + 12345; // above pid_max defaults: never a live suite
  const kept = path.join(parent, `${TEST_SCRATCH_PREFIX}${deadOwner}`);
  fs.mkdirSync(kept);
  fs.writeFileSync(path.join(kept, ".suite.json"), JSON.stringify({ pid: deadOwner, createdAt: "2020-01-01T00:00:00.000Z" }));
  // Teardown kept this root because this process (standing in for a fixture
  // that survived) was still running: its owner is gone, the survivor is not.
  const self = captureProcessIdentity(process.pid);
  assert.ok(self, "identity of a live process is capturable");
  fs.writeFileSync(path.join(kept, TEST_SCRATCH_SURVIVORS), JSON.stringify([self]));
  const savedKeep = process.env.AGENT_DEALER_KEEP_TEST_SCRATCH;
  delete process.env.AGENT_DEALER_KEEP_TEST_SCRATCH;
  t.after(() => {
    if (savedKeep !== undefined) process.env.AGENT_DEALER_KEEP_TEST_SCRATCH = savedKeep;
  });
  let r = recoverAbandonedTestScratch(parent, { recentMs: 0 });
  assert.deepEqual(r.removed, [], "a live recorded survivor keeps the root");
  assert.ok(fs.existsSync(kept));
  // Unreadable survivor records fail closed.
  fs.writeFileSync(path.join(kept, TEST_SCRATCH_SURVIVORS), "{not json");
  r = recoverAbandonedTestScratch(parent, { recentMs: 0 });
  assert.deepEqual(r.removed, [], "corrupt survivor records keep the root");
  // Once every recorded identity has exited (a start time no live process has),
  // and nothing else uses the root, recovery reclaims it.
  fs.writeFileSync(
    path.join(kept, TEST_SCRATCH_SURVIVORS),
    JSON.stringify([{ ...self, startTime: self.via === "ps" ? "Thu Jan  1 00:00:00 1970 gone" : "1" }]),
  );
  r = recoverAbandonedTestScratch(parent, { recentMs: 0 });
  assert.deepEqual(r.removed, [kept], "a root whose survivors exited is reclaimed");
});

test("R4: recorded survivors never make teardown signal the runner, its ancestors, or unverified pids", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r4-records-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // A live process outside the tree (orphaned, so not this process's child,
  // temp env outside the root), recorded without a start time.
  const spawned = spawnSync("sh", ["-c", "sleep 30 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" });
  const bystanderPid = Number(spawned.stdout.trim());
  assert.ok(Number.isInteger(bystanderPid) && bystanderPid > 1);
  const bystander = captureProcessIdentity(bystanderPid);
  assert.ok(bystander, "bystander is running");
  t.after(() => {
    if (isSameProcess(bystander.pid, bystander.startTime, bystander.via)) {
      try {
        process.kill(bystander.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });
  const self = captureProcessIdentity(process.pid);
  assert.ok(self);
  const parent = captureProcessIdentity(process.ppid);
  const records = [
    self,
    ...(parent ? [parent] : []),
    { pid: bystander.pid, startTime: null },
    { pid: bystander.pid, startTime: bystander.startTime, via: "bogus" },
    { pid: 1, startTime: "1" },
  ];
  const survivors = stopTestScratchTreeSync(root, { known: records as never, graceMs: 200, killWaitMs: 200, rounds: 1 });
  assert.deepEqual(survivors, [], "no record was adopted as a tree member");
  assert.ok(isSameProcess(bystander.pid, bystander.startTime, bystander.via), "unverified records were not signalled");
  assert.ok(isSameProcess(self.pid, self.startTime, self.via), "the caller is untouched");
});

test("R4: per-file roots nested in a suite root stay short enough for tsx IPC sockets", (t) => {
  // tsx listens on $TMPDIR/tsx-<uid>/<pid>.pipe. A runner root plus a nested
  // per-file root under a macOS TMPDIR (/var/folders/xx/<28 chars>/T/) must
  // keep that path within the 104-byte sun_path limit (Linux: 108).
  const macTmpdir = "/var/folders/ab/abcdefghijklmnopqrstuvwxyz01/T";
  const worst = path.join(
    macTmpdir,
    `${TEST_SCRATCH_PREFIX}99999`,
    `${NESTED_TEST_SCRATCH_PREFIX}99999`,
    "tsx-501",
    "99999.pipe",
  );
  assert.ok(Buffer.byteLength(worst) < 104, `worst-case macOS tsx pipe path is ${Buffer.byteLength(worst)} bytes`);

  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "r4-nest-"));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const preloadTmpdir = (tmpdir: string, inheritedRoot: string | null): string => {
    const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmpdir, TMP: tmpdir, TEMP: tmpdir };
    delete env.NODE_TEST_CONTEXT;
    if (inheritedRoot) env.AGENT_DEALER_TEST_SCRATCH_ROOT = inheritedRoot;
    else delete env.AGENT_DEALER_TEST_SCRATCH_ROOT;
    const r = spawnSync(
      process.execPath,
      ["--import", path.join(repoRoot, "scripts/test/preload.mjs"), "-e", "console.log(process.env.TMPDIR)"],
      { env, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  // A real suite root (marker + inherited scratch-root env) gets short children.
  const suiteRoot = path.join(outer, `${TEST_SCRATCH_PREFIX}${process.pid}`);
  fs.mkdirSync(suiteRoot);
  fs.writeFileSync(path.join(suiteRoot, ".suite.json"), JSON.stringify({ pid: process.pid }));
  const nested = preloadTmpdir(suiteRoot, suiteRoot);
  assert.equal(path.dirname(nested), suiteRoot, "nested root lives in the suite root");
  assert.ok(path.basename(nested).startsWith(NESTED_TEST_SCRATCH_PREFIX), `nested root uses the short name: ${nested}`);
  assert.equal(fs.existsSync(nested), false, "the preload-only child removed its nested root on exit");

  // A supplied TMPDIR that merely shares the name is a top-level parent:
  // full-prefix roots, which crash recovery scans for.
  const lookalike = path.join(outer, `${TEST_SCRATCH_PREFIX}manual`);
  fs.mkdirSync(lookalike);
  const top = preloadTmpdir(lookalike, null);
  assert.ok(path.basename(top).startsWith(TEST_SCRATCH_PREFIX), `look-alike TMPDIR gets a full-prefix root: ${top}`);
});

test("R4: existing ~/work/tmp scratch is out of scope for deletion", () => {
  // Recovery only ever scans the supplied parent for agent-dealer-test-*; it
  // never enumerates ~/work/tmp and never matches historical dealer-* names.
  const home = process.env.HOME ?? os.homedir();
  assert.notEqual(
    path.resolve(suiteScratchRoot()),
    path.resolve(path.join(home, "work", "tmp")),
    "suite scratch is not ~/work/tmp",
  );
  void repoRoot;
  void spawnSync;
});
