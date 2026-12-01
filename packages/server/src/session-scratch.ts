// packages/server/src/session-scratch.ts
//
// NOT-728: per-session scratch roots for worker CLIs. Every developer/reviewer worker
// session gets `<os.tmpdir()>/agent-dealer-session-<sessionId>` (mode 0700), and every
// CLI spawned for that session — claude, codex, cursor, muse exec (via spawnCli's
// `sessionId` option) and the `muse serve` host — runs with TMPDIR/TMP/TEMP pointing
// at it. Test suites and builds inside workers then leave their debris inside one
// directory Dealer owns, instead of scattering `dealer-*` / `botmancers-*-ci-test-*`
// entries across the shared /tmp (NOT-717: the agent box root disk filled to 100%).
//
// Lifecycle:
// - created by `startSession` and re-ensured by every `spawnCli` call for the session
//   (a server restart may have swept it while the session stayed `running`);
// - removed best-effort by `completeSession` on every terminal transition;
// - orphans (terminal or unknown session, older than 1 hour, no live recorded pid)
//   are swept at server startup (index.ts) — crash recovery for unclean exits;
// - `AGENT_DEALER_KEEP_SESSION_SCRATCH=1` keeps everything for debugging.
//
// The Muse sandbox already leaves the server's os.tmpdir() writable and TMPDIR is on
// its env allowlist, so no sandbox or permission widening is needed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPidAlive as defaultIsPidAlive } from "./direct-start-temp-home-cleanup.js";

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
 * Creates (or reuses) the session's scratch dir with mode 0700. A symlink already
 * sitting at the path is unlinked first so children can never be redirected outside
 * it. Throws on failure — callers on the spawn path treat that as best-effort (log
 * and launch without the override) so a scratch problem never blocks a session.
 */
export function ensureSessionScratchDir(sessionId: string, tmpRoot: string = os.tmpdir()): string {
  const dir = sessionScratchDir(sessionId, tmpRoot);
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode is masked by the umask and ignored for an existing dir — force it.
  fs.chmodSync(dir, 0o700);
  return dir;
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
}

/**
 * Startup sweep for crash orphans: removes `agent-dealer-session-*` dirs whose
 * session is terminal or unknown, which are older than `recentMs`, and which no
 * live recorded pid owns. A `running`/`queued` session, a recent mtime, a live
 * recorded pid, or the keep-flag each independently spare a dir. Entries that are
 * not real directories (files, symlinks) are never touched.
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
    let session: ScratchSessionRecord | null = null;
    try {
      session = sessionId ? getSession(sessionId) : null;
    } catch {
      session = null;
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
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch {
      skipped.push(dir);
    }
  }
  return { removed, skipped };
}
