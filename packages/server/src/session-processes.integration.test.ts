// packages/server/src/session-processes.integration.test.ts
//
// NOT-787 [ci]: abort an isolated fake worker that starts `tmux new -d` (on an explicit
// test socket — never the default socket the live leaders use) and a background loop,
// then prove no process remains with that session's TMPDIR and the scratch dir is gone.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-tree-"));
process.env.SPAWN_ABORT_KILL_GRACE_MS = "1000";

const { migrate } = await import("./db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue } = await import("./repository/issues.js");
const { createWorkerSession, startSession, completeSession } = await import("./repository/worker-sessions.js");
const { spawnCli } = await import("./runners/spawn-cli.js");
const { sessionScratchDir, drainSessionScratchRetirements } = await import("./session-scratch.js");
const { listSessionProcesses, terminateSessionProcesses } = await import("./session-processes.js");

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const probe = path.join(repoRoot, "scripts", "check-session-processes.sh");
const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
const onLinux = fs.existsSync("/proc/self/environ");
const { canStartTmuxServer } = await import("./test-support/tmux-fixture.js");
const tmuxServersWork = hasTmux && canStartTmuxServer();

let issueId: string;
before(() => {
  migrate();
  issueId = createIssue({
    title: "Process tree issue",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  }).id;
});

// CI must exercise the tmux path; a local box without tmux skips loudly instead.
// NOT-802 R3: sandboxes where the binary exists but servers cannot start (EPERM)
// skip as well — CI runs the full path.
const skip = !onLinux
  ? "needs /proc (Linux)"
  : !tmuxServersWork && !process.env.CI
    ? "tmux servers cannot start here"
    : false;

test("aborting a fake worker stops its tmux server and background loop before its TMPDIR is deleted", { skip, timeout: 60_000 }, async (t) => {
  assert.ok(tmuxServersWork, "tmux servers must start on CI for the NOT-787 [ci] criterion");

  // Session scratch under an isolated tmp root (os.tmpdir() follows TMPDIR).
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-tree-root-"));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = tmpRoot;
  // NOT-802 R3: explicit suite-owned tmux socket (sun_path is ~108 bytes) —
  // never the default socket the live leaders use. Under the suite runner the
  // parent is the suite scratch root; standalone runs still use an explicit
  // -S socket and never the shared default.
  const sockParent = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim() || previousTmpdir || "/tmp";
  const sockDir = fs.mkdtempSync(path.join(sockParent, "dt-"));
  const sock = path.join(sockDir, "s");
  // No inherited server selection: the fixture must not attach to any ambient tmux.
  const savedTmux = process.env.TMUX;
  const savedTmuxPane = process.env.TMUX_PANE;
  delete process.env.TMUX;
  delete process.env.TMUX_PANE;
  t.after(() => {
    spawnSync("tmux", ["-S", sock, "kill-server"], { stdio: "ignore" });
    try {
      fs.rmSync(sock, { force: true });
    } catch {
      // Already gone with the server.
    }
    if (savedTmux === undefined) delete process.env.TMUX;
    else process.env.TMUX = savedTmux;
    if (savedTmuxPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = savedTmuxPane;
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(sockDir, { recursive: true, force: true });
  });

  const session = createWorkerSession({ issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
  startSession(session.id);
  const scratch = sessionScratchDir(session.id);
  assert.ok(fs.statSync(scratch).isDirectory());
  t.after(() => {
    // Belt-and-suspenders: never leave a test process behind even if assertions fail.
    for (const pid of listSessionProcesses(scratch)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  });

  // The fake worker: a tmux server (daemonizes out of the worker's process group), a
  // background loop, then a long foreground wait. Children's stdio goes to /dev/null
  // so the CLI's pipe closes when the CLI itself dies.
  const script = [
    "set -e",
    `export TMUX_TMPDIR=${JSON.stringify(sockDir)}`,
    `tmux -S ${JSON.stringify(sock)} new -d -s fake 'sleep 600'`,
    "( while :; do sleep 1; done ) </dev/null >/dev/null 2>&1 &",
    "echo ready",
    "sleep 600 </dev/null >/dev/null 2>&1",
  ].join("\n");

  const controller = new AbortController();
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => (markReady = resolve));
  const logPath = path.join(tmpRoot, "fake-worker.ndjson");
  const run = spawnCli(session.id, "bash", ["-c", script], repoRoot, {
    logPath,
    timeoutMs: 30_000,
    signal: controller.signal,
    sessionId: session.id,
    onStdoutLine: (line) => {
      if (line.trim() === "ready") markReady();
    },
  });
  await ready;

  const before = listSessionProcesses(scratch);
  // bash, the tmux server, its pane, the loop subshell (+ its sleep), the foreground sleep.
  assert.ok(before.length >= 4, `expected the fake worker tree, saw ${before.join(",")}`);
  const tmuxAlive = spawnSync("tmux", ["-S", sock, "has-session", "-t", "fake"], { stdio: "ignore" }).status === 0;
  assert.ok(tmuxAlive, "fake tmux session should be running before the abort");

  // Abort exactly as a lost lease / operator abort does: SIGTERM the CLI.
  controller.abort();
  const result = await run;
  assert.notEqual(result.exitCode, 0);

  // Killing only the CLI leaves the daemonized tmux server and the loop behind (the bug).
  const leftover = listSessionProcesses(scratch);
  assert.ok(leftover.length > 0, "the CLI signal alone must not be what this test relies on");

  // The terminal transition: stop the tree, then delete the scratch dir.
  completeSession(session.id, { status: "cancelled", errorJson: JSON.stringify({ reason: "aborted" }) });
  assert.ok(fs.existsSync(scratch), "scratch must outlive the processes still using it");
  await drainSessionScratchRetirements();

  assert.deepEqual(listSessionProcesses(scratch), []);
  assert.equal(fs.existsSync(scratch), false, "scratch is removed once the tree is gone");
  for (const pid of leftover) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, `pid ${pid} must be gone`);
  }
  assert.notEqual(
    spawnSync("tmux", ["-S", sock, "has-session", "-t", "fake"], { stdio: "ignore" }).status,
    0,
    "the fake tmux server must be gone"
  );

  // The operator probe agrees, independently of the TypeScript scan.
  const out = execFileSync("bash", [probe, scratch], { encoding: "utf8" });
  assert.match(out, /^OK: no process has TMPDIR/m);
});

test(
  "a SIGTERM-ignoring descendant that overrode TMPDIR is still SIGKILLed after its matching parent exits",
  { skip: onLinux ? false : "needs /proc (Linux)", timeout: 30_000 },
  async (t) => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-reparent-"));
    const pidFile = path.join(scratch, "child.pid");
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

    // Parent: TMPDIR = scratch, dies on SIGTERM. Child: TMPDIR/TMP/TEMP overridden,
    // ignores SIGTERM — found only through its parent, orphaned once the parent exits.
    // The child script lives in a file so `$$` is expanded by the child, not the parent.
    const childPath = path.join(scratch, "child.sh");
    fs.writeFileSync(childPath, `trap "" TERM\necho $$ > ${JSON.stringify(pidFile)}\nwhile :; do sleep 0.2; done\n`);
    const parentScript = `TMPDIR=/elsewhere TMP=/elsewhere TEMP=/elsewhere bash ${JSON.stringify(childPath)} </dev/null >/dev/null 2>&1 & wait`;
    const parent = spawn("bash", ["-c", parentScript], {
      env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
      detached: true,
      stdio: "ignore",
    });
    parent.unref();
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, "utf8").trim() === "") {
      assert.ok(Date.now() < deadline, "fake worker child never started");
      await new Promise((r) => setTimeout(r, 20));
    }
    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        // A zombie still answers signal 0; treat it as gone.
        return !/^\d+ \(.*\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
      } catch {
        return false;
      }
    };
    t.after(() => {
      for (const pid of [childPid, parent.pid!]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone
        }
      }
    });

    assert.notEqual(childPid, parent.pid, "the pid file must name the child, not the parent");
    const before = listSessionProcesses(scratch);
    assert.ok(before.includes(parent.pid!) && before.includes(childPid), `scan saw ${before.join(",")}`);

    const result = await terminateSessionProcesses(scratch, { graceMs: 500, killWaitMs: 5_000, pollMs: 50 });
    assert.deepEqual(result.remaining, []);
    assert.ok(result.signalled.includes(childPid));
    assert.equal(isAlive(childPid), false, "the orphaned descendant must have been SIGKILLed");
  }
);
