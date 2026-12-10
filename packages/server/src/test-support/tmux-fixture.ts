// NOT-802 R3: suite-owned tmux sockets for worker fixtures.
//
// Worker tests must never touch the shared tmux server (`/tmp/tmux-1001/default`):
// the Dec 8 PT aborted test run killed real leader sessions. Every fixture that
// invokes tmux uses an explicit suite-owned `-S` socket from
// `createSuiteTmuxSocket()` (under `AGENT_DEALER_TEST_SCRATCH_ROOT`), runs with
// `clearTmuxEnvForFixture()` (no inherited `TMUX`/`TMUX_PANE` selection), and
// terminates via `killTmuxFixture()` (kill-server, then the socket file is gone).
//
// Process cleanup stays tied to the fixture session: `retireSessionScratch`
// stops the session's process tree (found by scratch-root TMPDIR, including a
// daemonized tmux server) before the scratch dir is removed; the tmux socket
// itself is removed by `killTmuxFixture` after its server is gone.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

function suiteScratchRoot(): string {
  const root = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim();
  if (!root) {
    throw new Error("AGENT_DEALER_TEST_SCRATCH_ROOT is unset — test isolation did not apply");
  }
  return root;
}

/** Throw unless `socket` is a suite-owned path under the suite scratch root. */
export function assertTmuxSocketAllowed(socket: string): void {
  const scratch = suiteScratchRoot();
  const rel = path.relative(scratch, socket);
  if (rel.startsWith("..") || path.isAbsolute(rel) || rel === "") {
    throw new Error(
      `Refusing tmux socket outside the suite scratch root: ${socket} (suite: ${scratch}). ` +
        "Worker fixtures must use createSuiteTmuxSocket().",
    );
  }
}

/**
 * Allocate a suite-owned tmux socket. Kept short (`<scratch>/tmx-<rand>/s`)
 * because `sun_path` is ~108 bytes. The directory is mode 0700.
 */
export function createSuiteTmuxSocket(): { socket: string; dir: string } {
  const scratch = suiteScratchRoot();
  const dir = path.join(scratch, `tmx-${randomUUID().slice(0, 8)}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
  const socket = path.join(dir, "s");
  assertTmuxSocketAllowed(socket);
  return { socket, dir };
}

/** `["-S", socket, ...args]` after proving the socket is suite-owned. */
export function tmuxArgs(socket: string, ...args: string[]): string[] {
  assertTmuxSocketAllowed(socket);
  return ["-S", socket, ...args];
}

/**
 * Env for a fixture child that may invoke tmux: no inherited server selection
 * (`TMUX`/`TMUX_PANE` deleted), `TMUX_TMPDIR` pinned to the suite so even a
 * bare `tmux` without `-S` stays out of the shared socket dir.
 */
export function clearTmuxEnvForFixture(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  delete next.TMUX;
  delete next.TMUX_PANE;
  next.TMUX_TMPDIR = suiteScratchRoot();
  return next;
}

/**
 * Terminate a fixture tmux server and clean up its socket. Runs
 * `tmux -S <socket> kill-server` (failures ignored — the server may already
 * be gone after an abort), then removes the socket file and its parent dir
 * when empty. Never throws. The sentinel check is the caller's: after this
 * returns, `fs.existsSync(socket)` must be false.
 */
export function killTmuxFixture(socket: string): void {
  assertTmuxSocketAllowed(socket);
  spawnSync("tmux", ["-S", socket, "kill-server"], { stdio: "ignore" });
  try {
    fs.rmSync(socket, { force: true });
  } catch {
    // Already gone.
  }
  try {
    fs.rmdirSync(path.dirname(socket));
  } catch {
    // Not empty or already gone — the suite teardown owns the rest.
  }
}

/** True when the tmux server behind `socket` still answers. */
export function isTmuxServerAlive(socket: string): boolean {
  return spawnSync("tmux", ["-S", socket, "list-sessions"], { stdio: "ignore" }).status === 0;
}

/**
 * True when this host can actually start a tmux server. The binary may exist
 * while server creation is forbidden (sandboxed builders return EPERM on the
 * socket) — integration tests skip on false instead of failing.
 */
export function canStartTmuxServer(): boolean {
  if (spawnSync("tmux", ["-V"], { stdio: "ignore" }).status !== 0) return false;
  const parent = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim() || os.tmpdir();
  let dir: string;
  try {
    dir = fs.mkdtempSync(path.join(parent, "tmx-probe-"));
  } catch {
    return false;
  }
  const socket = path.join(dir, "s");
  try {
    const started =
      spawnSync("tmux", ["-S", socket, "new", "-d", "-s", "probe", "sleep 30"], { stdio: "ignore" })
        .status === 0;
    if (!started) return false;
    return isTmuxServerAlive(socket);
  } finally {
    spawnSync("tmux", ["-S", socket, "kill-server"], { stdio: "ignore" });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
