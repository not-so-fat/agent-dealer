// NOT-802 R3 acceptance: worker tests stay off shared tmux sockets.
//
// Unit half (no tmux needed): suite-owned sockets are required, shared paths
// are refused, and inherited selection is cleared.
//
// Integration half (tmux + /proc, skipped otherwise): with an inherited socket
// belonging to a sentinel tmux server, abort a fixture worker after it
// daemonizes. The fixture process tree and socket disappear while the sentinel
// session survives.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assertTmuxSocketAllowed,
  canStartTmuxServer,
  clearTmuxEnvForFixture,
  createSuiteTmuxSocket,
  isTmuxServerAlive,
  killTmuxFixture,
  tmuxArgs,
} from "./tmux-fixture.js";

test("R3: tmux fixtures require suite-owned sockets", () => {
  const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT;
  assert.ok(scratch, "suite scratch is set under the test runner");
  const { socket, dir } = createSuiteTmuxSocket();
  try {
    assertTmuxSocketAllowed(socket);
    assert.deepEqual(tmuxArgs(socket, "has-session"), ["-S", socket, "has-session"]);
    assert.equal(path.relative(scratch!, socket).startsWith(".."), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Shared and absolute-outside paths are refused.
  for (const bad of ["/tmp/tmux-1001/default", "/tmp/tmux-0/default", "/tmp/evil-sock", "/var/tmux/s"]) {
    assert.throws(() => assertTmuxSocketAllowed(bad), /suite scratch root/, bad);
    assert.throws(() => tmuxArgs(bad, "has-session"), /suite scratch root/, bad);
  }
});

test("R3: inherited tmux selection is cleared for fixtures", () => {
  const cleared = clearTmuxEnvForFixture({
    ...process.env,
    TMUX: "/tmp/tmux-1001/default,12345,0",
    TMUX_PANE: "%0",
    TMUX_TMPDIR: "/tmp/tmux-1001",
  });
  assert.equal(cleared.TMUX, undefined);
  assert.equal(cleared.TMUX_PANE, undefined);
  assert.equal(cleared.TMUX_TMPDIR, process.env.AGENT_DEALER_TEST_SCRATCH_ROOT);
});

const onLinux = fs.existsSync("/proc/self/environ");
const skipIntegration = !onLinux
  ? "needs /proc (Linux)"
  : !canStartTmuxServer()
    ? "tmux servers cannot start here (sandbox EPERM) — CI runs this"
    : false;

test(
  "R3 [integration]: abort kills the fixture tree and socket while the sentinel session survives",
  { skip: skipIntegration, timeout: 90_000 },
  async (t) => {
    process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-tmux-r3-"));
    process.env.SPAWN_ABORT_KILL_GRACE_MS = "1000";
    const { migrate } = await import("../db/index.js");
    const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
    const { createIssue } = await import("../repository/issues.js");
    const { createWorkerSession, startSession, completeSession } = await import(
      "../repository/worker-sessions.js"
    );
    const { spawnCli } = await import("../runners/spawn-cli.js");
    const { sessionScratchDir, drainSessionScratchRetirements } = await import("../session-scratch.js");
    const { listSessionProcesses } = await import("../session-processes.js");

    migrate();
    const issueId = createIssue({
      title: "R3 tmux sentinel",
      repo: "acme/app",
      developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
      reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
      baseBranch: "main",
      maxReviewRounds: 3,
      maxInfraAttempts: 3,
      source: "manual",
    }).id;

    // Sentinel server standing in for the operators' shared tmux: its own
    // socket (never the real default) with one long-lived session. Kept short
    // for sun_path (~108 bytes).
    const sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), "sen-"));
    const sentinelSock = path.join(sentinelDir, "s");
    t.after(() => {
      spawnSync("tmux", ["-S", sentinelSock, "kill-server"], { stdio: "ignore" });
      fs.rmSync(sentinelDir, { recursive: true, force: true });
    });
    assert.equal(
      spawnSync("tmux", ["-S", sentinelSock, "new", "-d", "-s", "sentinel", "sleep 600"], {
        stdio: "ignore",
      }).status,
      0,
      "sentinel server starts",
    );
    const sentinelAlive = () =>
      spawnSync("tmux", ["-S", sentinelSock, "has-session", "-t", "sentinel"], { stdio: "ignore" })
        .status === 0;
    assert.ok(sentinelAlive(), "sentinel session runs before the fixture");

    // Isolated environment with an inherited socket belonging to the sentinel.
    const savedTmux = process.env.TMUX;
    const savedPane = process.env.TMUX_PANE;
    const savedTmpdir = process.env.TMUX_TMPDIR;
    process.env.TMUX = `${sentinelSock},999999,0`;
    process.env.TMUX_PANE = "%99";
    process.env.TMUX_TMPDIR = sentinelDir;
    t.after(() => {
      if (savedTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = savedTmux;
      if (savedPane === undefined) delete process.env.TMUX_PANE;
      else process.env.TMUX_PANE = savedPane;
      if (savedTmpdir === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = savedTmpdir;
    });

    // Fixture worker on a suite-owned socket, with cleared selection.
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-r3-root-"));
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = tmpRoot;
    const { socket: sock, dir: sockDir } = createSuiteTmuxSocket();
    t.after(() => {
      killTmuxFixture(sock);
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(sockDir, { recursive: true, force: true });
    });

    const session = createWorkerSession({
      issueId,
      role: "developer",
      round: 1,
      agentId: BUILTIN_AGENT_CLAUDE_ID,
      runtime: "claude_code",
    });
    startSession(session.id);
    const scratch = sessionScratchDir(session.id);
    t.after(() => {
      for (const pid of listSessionProcesses(scratch)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone
        }
      }
    });

    const fixtureEnv = clearTmuxEnvForFixture();
    assert.equal(fixtureEnv.TMUX, undefined, "cleared env drops inherited TMUX");
    assert.equal(fixtureEnv.TMUX_PANE, undefined, "cleared env drops inherited TMUX_PANE");
    const script = [
      "set -e",
      `tmux -S ${JSON.stringify(sock)} new -d -s fixture 'sleep 600'`,
      "( while :; do sleep 1; done ) </dev/null >/dev/null 2>&1 &",
      "echo \"tmux-env:TMUX=${TMUX-unset}:PANE=${TMUX_PANE-unset}\"",
      "echo ready",
      "sleep 600 </dev/null >/dev/null 2>&1",
    ].join("\n");
    const controller = new AbortController();
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => (markReady = resolve));
    let childTmuxEnv = "";
    const run = spawnCli(session.id, "bash", ["-c", script], process.cwd(), {
      logPath: path.join(tmpRoot, "r3-worker.ndjson"),
      timeoutMs: 30_000,
      signal: controller.signal,
      sessionId: session.id,
      // Pass the cleared selection through: explicit `undefined` deletes the
      // inherited sentinel TMUX/TMUX_PANE instead of merging them back.
      env: {
        TMUX: undefined,
        TMUX_PANE: undefined,
        TMUX_TMPDIR: fixtureEnv.TMUX_TMPDIR!,
      },
      onStdoutLine: (line) => {
        if (line.startsWith("tmux-env:")) childTmuxEnv = line.trim();
        if (line.trim() === "ready") markReady();
      },
    });
    await ready;
    // The worker child sees no inherited tmux selection — the fixture proves
    // clearing, not merely that an explicit -S wins over a leak.
    assert.equal(childTmuxEnv, "tmux-env:TMUX=unset:PANE=unset", "child sees no TMUX/TMUX_PANE");

    const fixtureAlive = () =>
      spawnSync("tmux", ["-S", sock, "has-session", "-t", "fixture"], { stdio: "ignore" }).status ===
      0;
    assert.ok(fixtureAlive(), "fixture tmux session runs before the abort");
    assert.ok(sentinelAlive(), "sentinel still runs before the abort");
    assert.ok(listSessionProcesses(scratch).length >= 3, "fixture tree is visible by scratch TMPDIR");

    // Abort after the fixture daemonizes: SIGTERM the CLI, then the terminal
    // transition stops the tree and removes the scratch dir.
    controller.abort();
    await run;
    completeSession(session.id, { status: "cancelled", errorJson: JSON.stringify({ reason: "aborted" }) });
    await drainSessionScratchRetirements();
    killTmuxFixture(sock);

    assert.deepEqual(listSessionProcesses(scratch), [], "fixture process tree is gone");
    assert.equal(fs.existsSync(scratch), false, "fixture scratch is removed");
    assert.equal(isTmuxServerAlive(sock), false, "fixture tmux server is gone");
    assert.equal(fs.existsSync(sock), false, "fixture socket is cleaned up");
    assert.ok(sentinelAlive(), "sentinel session survives the abort");
  },
);
