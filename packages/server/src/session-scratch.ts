// packages/server/src/session-scratch.ts
//
// NOT-728: per-session scratch roots for worker CLIs. Every developer/reviewer worker
// session gets `<os.tmpdir()>/agent-dealer-session-<sessionId>` (mode 0700), and every
// CLI spawned for that session — claude, codex, cursor, muse exec (via spawnCli's
// `sessionId` option) and a worker-session-bound `muse serve` host — runs with
// TMPDIR/TMP/TEMP pointing at it. Test suites and builds inside workers then leave
// their debris inside one directory Dealer owns, instead of scattering `dealer-*` /
// `botmancers-*-ci-test-*` entries across the shared /tmp (NOT-717: the agent box
// root disk filled to 100%).
//
// Lifecycle:
// - created by `startSession` and re-ensured by every `spawnCli` call for the session
//   (a server restart may have swept it while the session stayed `running`),
//   and by a worker-session-bound `muse serve` host before it spawns;
//   creation throws on failure and the spawn path fails before spawning rather
//   than silently running a worker with inherited temp variables;
// - retired by `completeSession` on every terminal transition (NOT-787): every
//   process still running with the session's TMPDIR — the CLI, a `tmux new -d`
//   server it started, a background loop — is stopped first (SIGTERM, grace,
//   SIGKILL), and the dir is removed only once none is left. With no live process
//   the removal is immediate; otherwise it runs after the caller's transaction,
//   and a survivor of SIGKILL leaves the dir for the startup sweep;
// - orphans (terminal or unknown session, older than 1 hour, no live recorded pid)
//   are swept at server startup (index.ts) — crash recovery for unclean exits.
//   A session lookup that throws fails closed (the dir is kept): only a
//   successful unknown-record result counts as unknown;
// - `AGENT_DEALER_KEEP_SESSION_SCRATCH=1` keeps everything for debugging.
//
// The Muse sandbox already leaves the server's os.tmpdir() writable and TMPDIR is on
// its env allowlist, so no sandbox or permission widening is needed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPidAlive as defaultIsPidAlive } from "./direct-start-temp-home-cleanup.js";
import {
  listSessionProcesses,
  readProcessStartTime,
  terminateSessionProcesses,
  type ProcessIdentity,
} from "./session-processes.js";

export const SESSION_SCRATCH_PREFIX = "agent-dealer-session-";

/** Setting this to "1" keeps scratch dirs on completion and in the startup sweep. */
export const SESSION_SCRATCH_KEEP_ENV = "AGENT_DEALER_KEEP_SESSION_SCRATCH";

/** Sweep spares anything modified more recently than this (an hour). */
export const SESSION_SCRATCH_SWEEP_RECENT_MS = 60 * 60 * 1000;

/** Worker-session statuses after which the scratch dir is garbage. Single source of
 * truth — repository/worker-sessions.ts builds its terminal guard from this set. */
export const TERMINAL_WORKER_SESSION_STATUSES: ReadonlySet<string> = new Set([
  "done",
  "failed",
  "timed_out",
  "cancelled",
]);

export function isSessionScratchKept(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[SESSION_SCRATCH_KEEP_ENV] === "1";
}

/** Rejects anything that could escape `<tmpRoot>/<prefix><id>` (separators, `..`). */
export function assertSafeScratchId(id: string): void {
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id.includes("/") ||
    id.includes("\\") ||
    id.includes("\0") ||
    id === "." ||
    id === ".." ||
    path.basename(id) !== id
  ) {
    throw new Error(`Refusing unsafe session scratch id: ${JSON.stringify(id)}`);
  }
}

export function sessionScratchDir(sessionId: string, tmpRoot: string = os.tmpdir()): string {
  assertSafeScratchId(sessionId);
  return path.join(tmpRoot, `${SESSION_SCRATCH_PREFIX}${sessionId}`);
}

/**
 * Creates (or reuses) the session's scratch dir with mode 0700. Throws on failure —
 * callers on the spawn path fail before spawning rather than running a worker with
 * inherited temp variables.
 *
 * The path is predictable (`<tmpRoot>/agent-dealer-session-<sessionId>`), so every
 * safety decision here is made on a file descriptor, never on the path: the dir is
 * opened with O_NOFOLLOW|O_DIRECTORY (a symlink swapped in at the last moment fails
 * the open instead of redirecting us), ownership and privateness are read with
 * fstat, and the path is re-lstat'd afterwards to prove it still names the
 * validated directory. A symlink already sitting at the path is unlinked and
 * creation retried (bounded); anything else occupying the path fails closed.
 *
 * A directory this call created is normalized to 0700 with descriptor-based fchmod
 * (mkdir's mode is masked by the umask; a path-based chmod would follow a swapped
 * symlink and change an outside target). A preexisting directory is never chmodded:
 * it is reused only when it is already server-owned and already mode 0700 —
 * anything another user planted while it was lax must never be laundered into a
 * trusted scratch root by chmodding it private after the fact.
 */
export function ensureSessionScratchDir(sessionId: string, tmpRoot: string = os.tmpdir()): string {
  const dir = sessionScratchDir(sessionId, tmpRoot);
  const openFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  for (let attempt = 0; attempt < 5; attempt++) {
    let created = false;
    try {
      // Non-recursive: tmpRoot must already exist; never mkdir -p under /tmp.
      fs.mkdirSync(dir, { mode: 0o700 });
      created = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      created = false;
    }
    let fd: number;
    try {
      fd = fs.openSync(dir, openFlags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP" || code === "ENOTDIR") {
        let st: fs.Stats;
        try {
          st = fs.lstatSync(dir);
        } catch {
          continue; // Vanished under us — retry the mkdir.
        }
        if (st.isSymbolicLink()) {
          try {
            fs.unlinkSync(dir);
          } catch (unlinkErr) {
            if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") throw unlinkErr;
          }
          continue;
        }
        throw new Error(`Refusing session scratch path occupied by a non-directory: ${dir}`);
      }
      throw err;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isDirectory()) {
        throw new Error(`Refusing session scratch path that is not a directory: ${dir}`);
      }
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
        throw new Error(
          `Refusing to reuse session scratch dir owned by uid ${st.uid} (expected ${process.getuid()}): ${dir}`
        );
      }
      if (created) {
        // Descriptor-based: even if the path is swapped after the open, this
        // chmod lands on the validated directory, never on an outside target.
        // Only a directory created by this invocation is normalized (mkdir's
        // mode is masked by the umask).
        fs.fchmodSync(fd, 0o700);
      } else {
        // Preexisting: reuse only when already private. Never chmod-and-trust —
        // a server-owned lax dir may hold entries another user planted while it
        // was writable, and fchmod would launder them into a trusted root.
        if ((st.mode & 0o777) !== 0o700) {
          throw new Error(
            `Refusing to reuse non-private session scratch dir (mode ${(st.mode & 0o777).toString(8)}): ${dir}`
          );
        }
      }
      // The path must still name the validated directory — a post-open swap (the
      // dir replaced by a symlink) fails closed instead of returning a redirect.
      const lst = fs.lstatSync(dir);
      const rst = fs.fstatSync(fd);
      if (lst.isSymbolicLink() || lst.dev !== rst.dev || lst.ino !== rst.ino) {
        throw new Error(`Refusing session scratch path that changed during setup: ${dir}`);
      }
      if (created) {
        if ((rst.mode & 0o077) !== 0) {
          throw new Error(`Refusing session scratch dir that is not private: ${dir}`);
        }
      } else if ((rst.mode & 0o777) !== 0o700) {
        throw new Error(
          `Refusing to reuse non-private session scratch dir (mode ${(rst.mode & 0o777).toString(8)}): ${dir}`
        );
      }
      return dir;
    } finally {
      fs.closeSync(fd);
    }
  }
  throw new Error(`Could not establish session scratch dir (contended path): ${dir}`);
}

/** The three vars every worker child receives (all three: tools read different ones). */
export function sessionScratchEnvVars(scratchDir: string): { TMPDIR: string; TMP: string; TEMP: string } {
  return { TMPDIR: scratchDir, TMP: scratchDir, TEMP: scratchDir };
}

/**
 * Removes exactly `<tmpRoot>/agent-dealer-session-<sessionId>` — nothing else.
 * Never follows symlinks (the root must lstat as a real directory; entries inside
 * are unlinked, never traversed into — rmSync unlinks inner symlinks without
 * following them), never touches the worktree (the path is pinned under tmpRoot by
 * construction), and never throws. Returns true when the dir was removed.
 */
export function removeSessionScratchDir(sessionId: string, tmpRoot: string = os.tmpdir()): boolean {
  if (isSessionScratchKept()) return false;
  let dir: string;
  try {
    dir = sessionScratchDir(sessionId, tmpRoot);
  } catch {
    return false;
  }
  // Belt-and-suspenders: only the exact prefixed path directly under tmpRoot.
  const root = path.resolve(tmpRoot);
  if (path.dirname(path.resolve(dir)) !== root) return false;
  if (!path.basename(dir).startsWith(SESSION_SCRATCH_PREFIX)) return false;
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export interface RetireSessionScratchOpts {
  tmpRoot?: string;
  /** Re-checked before any signal is sent: the deferred teardown only runs for a
   * session whose terminal transition actually committed. Defaults to always true. */
  isTerminal?: () => boolean;
  list?: (dir: string) => number[];
  terminate?: typeof terminateSessionProcesses;
}

const pendingRetirements = new Map<string, Promise<void>>();

/** Resolves once every deferred scratch retirement started so far has finished. */
export async function drainSessionScratchRetirements(): Promise<void> {
  while (pendingRetirements.size > 0) {
    await Promise.allSettled([...pendingRetirements.values()]);
  }
}

/**
 * NOT-787: stop the session's process tree, then remove its scratch dir — never the
 * other way round. Synchronous fast path when no process holds the session TMPDIR
 * (the common case, and the pre-NOT-787 contract that the dir is gone on return);
 * otherwise the teardown is deferred to the next macrotask so a caller inside a DB
 * transaction (abortIssue) signals nothing until its terminal write has committed.
 * Never throws. The keep-flag spares the dir but not the processes.
 */
export function retireSessionScratch(sessionId: string, opts: RetireSessionScratchOpts = {}): void {
  const tmpRoot = opts.tmpRoot ?? os.tmpdir();
  let dir: string;
  try {
    dir = sessionScratchDir(sessionId, tmpRoot);
  } catch {
    return;
  }
  const key = dir;
  if (pendingRetirements.has(key)) return; // A teardown is already in flight.
  const list = opts.list ?? ((d: string) => listSessionProcesses(d));
  let live: number[];
  try {
    live = list(dir);
  } catch {
    live = [];
  }
  if (live.length === 0) {
    removeSessionScratchDir(sessionId, tmpRoot);
    return;
  }
  // Pin the identities found now: by the time the deferred teardown runs, a matching
  // ancestor may have exited and orphaned a descendant that overrode its TMPDIR.
  const known: ProcessIdentity[] = live.map((pid) => ({ pid, startTime: readProcessStartTime(pid) }));
  const terminate = opts.terminate ?? terminateSessionProcesses;
  const isTerminal = opts.isTerminal ?? (() => true);
  const job = (async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    let terminal = false;
    try {
      terminal = isTerminal();
    } catch {
      terminal = false;
    }
    if (!terminal) return; // Rolled back — the session is still live; touch nothing.
    try {
      const { remaining } = await terminate(dir, { list, known });
      if (remaining.length > 0) {
        console.error(
          `[session-scratch] ${remaining.length} process(es) survived SIGKILL for ${sessionId} (${remaining.join(", ")}); keeping ${dir} for the startup sweep`
        );
        return;
      }
      removeSessionScratchDir(sessionId, tmpRoot);
    } catch (err) {
      console.error(`[session-scratch] retiring ${sessionId}`, err);
    }
  })().finally(() => pendingRetirements.delete(key));
  pendingRetirements.set(key, job);
}

/** Minimal session shape the sweep needs — satisfied by `getWorkerSession`. */
export interface ScratchSessionRecord {
  status: string;
  processPid: number | null;
}

export interface SweepSessionScratchOpts {
  tmpDir?: string;
  now?: number;
  /** Spare dirs modified within this window (default: an hour). */
  recentMs?: number;
  isPidAlive?: (pid: number) => boolean;
  /**
   * Session lookup by id parsed from the dir name. Defaults to unknown for every
   * dir; production passes `getWorkerSession` (injected rather than imported so
   * this module never depends on the repository layer).
   */
  getSession?: (sessionId: string) => ScratchSessionRecord | null;
  /** NOT-787: a dir any live process still has as TMPDIR is never swept. */
  hasLiveProcesses?: (dir: string) => boolean;
}

/**
 * Startup sweep for crash orphans: removes `agent-dealer-session-*` dirs whose
 * session is terminal or unknown, which are older than `recentMs`, and which no
 * live recorded pid owns. A `running`/`queued` session, a recent mtime, a live
 * recorded pid, the keep-flag, or a session lookup that throws each independently
 * spare a dir (a failed lookup is not an unknown session — it fails closed).
 * Entries that are not real directories (files, symlinks) are never touched.
 */
export function sweepSessionScratchDirs(opts: SweepSessionScratchOpts = {}): {
  removed: string[];
  skipped: string[];
} {
  const tmpDir = opts.tmpDir ?? os.tmpdir();
  const now = opts.now ?? Date.now();
  const recentMs = opts.recentMs ?? SESSION_SCRATCH_SWEEP_RECENT_MS;
  const alive = opts.isPidAlive ?? defaultIsPidAlive;
  const getSession = opts.getSession ?? (() => null);
  const hasLive = opts.hasLiveProcesses ?? ((d: string) => listSessionProcesses(d).length > 0);
  const removed: string[] = [];
  const skipped: string[] = [];

  let entries: string[];
  try {
    entries = fs.readdirSync(tmpDir);
  } catch {
    return { removed, skipped };
  }

  for (const name of entries) {
    if (!name.startsWith(SESSION_SCRATCH_PREFIX)) continue;
    const dir = path.join(tmpDir, name);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(dir).mtimeMs;
    } catch {
      continue;
    }
    if (now - mtimeMs < recentMs) {
      skipped.push(dir);
      continue;
    }
    const sessionId = name.slice(SESSION_SCRATCH_PREFIX.length);
    let session: ScratchSessionRecord | null;
    try {
      session = sessionId ? getSession(sessionId) : null;
    } catch {
      // A lookup failure (a down database) is not an unknown session — fail
      // closed and keep the dir for the next startup.
      skipped.push(dir);
      continue;
    }
    if (session && !TERMINAL_WORKER_SESSION_STATUSES.has(session.status)) {
      skipped.push(dir);
      continue;
    }
    const pid = session?.processPid;
    if (typeof pid === "number" && Number.isFinite(pid) && alive(pid)) {
      skipped.push(dir);
      continue;
    }
    if (isSessionScratchKept()) {
      skipped.push(dir);
      continue;
    }
    if (hasLive(dir)) {
      skipped.push(dir);
      continue;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch {
      skipped.push(dir);
    }
  }
  return { removed, skipped };
}
