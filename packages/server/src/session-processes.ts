// packages/server/src/session-processes.ts
//
// NOT-787: a worker session's process tree, found by its scratch root. Every CLI
// spawned for a worker session runs with TMPDIR/TMP/TEMP = the session scratch dir
// (NOT-728), and every process it starts inherits that environment — including
// processes that left the worker's process group: a `tmux new -d` server daemonizes
// with setsid, a `nohup … &` loop is reparented to init. Signalling only the CLI pid
// (or only its process group) misses exactly those, and deleting the scratch dir
// underneath them is what the 2026-12-08 leaders outage RCA implicated.
//
// So a session's processes are: every live, same-uid process whose initial
// environment has TMPDIR/TMP/TEMP equal to (or nested under) the scratch dir, plus
// every descendant of such a process (a child that overrode its TMPDIR is still the
// worker's). The Dealer server itself and its ancestors are never included.
//
// Linux-only: the scan reads /proc. Where /proc is unavailable the scan returns no
// processes, which preserves the pre-NOT-787 behavior (remove the dir right away).
import fs from "node:fs";
import path from "node:path";

const TEMP_ENV_KEYS = ["TMPDIR", "TMP", "TEMP"] as const;

interface ProcEntry {
  pid: number;
  ppid: number;
  matches: boolean;
}

export interface ListSessionProcessesOpts {
  /** Defaults to /proc. Tests point it at a fixture tree. */
  procRoot?: string;
  /** Defaults to process.getuid(); only processes owned by this uid are returned. */
  uid?: number | null;
  /** Defaults to process.pid; this pid and its ancestors are never returned. */
  selfPid?: number;
}

function readStat(procRoot: string, pid: number): { ppid: number; state: string } | null {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
    // `pid (comm) state ppid …` — comm may contain spaces and parens; split after the last ')'.
    const rest = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    const ppid = Number(rest[1]);
    if (!Number.isInteger(ppid)) return null;
    return { state: rest[0] ?? "", ppid };
  } catch {
    return null;
  }
}

function envPointsInto(procRoot: string, pid: number, dir: string): boolean {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(path.join(procRoot, String(pid), "environ"));
  } catch {
    return false;
  }
  if (raw.length === 0) return false;
  const nested = dir.endsWith("/") ? dir : `${dir}/`;
  for (const entry of raw.toString("utf8").split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    if (!(TEMP_ENV_KEYS as readonly string[]).includes(key)) continue;
    const value = entry.slice(eq + 1);
    if (value === dir || value === nested.slice(0, -1) || value.startsWith(nested)) return true;
  }
  return false;
}

/**
 * Pids of every live process belonging to the session whose scratch dir is `dir`
 * (see the module comment). Never throws; returns [] when /proc is unreadable.
 */
export function listSessionProcesses(dir: string, opts: ListSessionProcessesOpts = {}): number[] {
  const procRoot = opts.procRoot ?? "/proc";
  const uid =
    opts.uid !== undefined ? opts.uid : typeof process.getuid === "function" ? process.getuid() : null;
  const selfPid = opts.selfPid ?? process.pid;
  const target = path.resolve(dir);

  let names: string[];
  try {
    names = fs.readdirSync(procRoot);
  } catch {
    return [];
  }

  const entries = new Map<number, ProcEntry>();
  const parentOf = new Map<number, number>();
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const stat = readStat(procRoot, pid);
    if (!stat) continue;
    parentOf.set(pid, stat.ppid);
    // Zombies have already exited — nothing left to signal, and their environ is empty.
    if (stat.state === "Z" || stat.state === "X") continue;
    if (uid !== null) {
      try {
        if (fs.statSync(path.join(procRoot, name)).uid !== uid) continue;
      } catch {
        continue;
      }
    }
    entries.set(pid, { pid, ppid: stat.ppid, matches: envPointsInto(procRoot, pid, target) });
  }

  // Never signal ourselves or anything we descend from.
  const protectedPids = new Set<number>([0, 1]);
  for (let p: number | undefined = selfPid, guard = 0; p !== undefined && p > 0 && guard < 4096; guard++) {
    protectedPids.add(p);
    p = parentOf.get(p);
  }

  const children = new Map<number, number[]>();
  for (const e of entries.values()) {
    const list = children.get(e.ppid);
    if (list) list.push(e.pid);
    else children.set(e.ppid, [e.pid]);
  }

  const result = new Set<number>();
  const stack = [...entries.values()].filter((e) => e.matches).map((e) => e.pid);
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (result.has(pid) || protectedPids.has(pid)) continue;
    result.add(pid);
    for (const child of children.get(pid) ?? []) stack.push(child);
  }
  return [...result].sort((a, b) => a - b);
}

/** Identity of a process at discovery time: its pid plus its kernel start time. */
export interface ProcessIdentity {
  pid: number;
  /** /proc/<pid>/stat field 22 (starttime, clock ticks since boot); null if unreadable. */
  startTime: string | null;
}

/**
 * Kernel start time of `pid` (field 22 of /proc/<pid>/stat), or null when the process
 * is gone, a zombie, or /proc is unavailable. Two observations of the same pid with
 * the same start time are the same process — this is what guards against pid reuse.
 */
export function readProcessStartTime(pid: number, procRoot = "/proc"): string | null {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
    const rest = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    // rest[0] is field 3 (state); starttime is field 22 → rest[19].
    const state = rest[0] ?? "";
    if (state === "Z" || state === "X") return null;
    const start = rest[19];
    return start && /^\d+$/.test(start) ? start : null;
  } catch {
    return null;
  }
}

export interface TerminateSessionProcessesOpts {
  /** SIGTERM → SIGKILL grace (default SPAWN_ABORT_KILL_GRACE_MS or 5s). */
  graceMs?: number;
  /** How long to wait for SIGKILLed processes to disappear (default 5s). */
  killWaitMs?: number;
  pollMs?: number;
  list?: (dir: string) => number[];
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Defaults to readProcessStartTime against /proc. Tests inject a fake. */
  startTimeOf?: (pid: number) => string | null;
  /** Identities already discovered by the caller (e.g. retireSessionScratch's first scan). */
  known?: ProcessIdentity[];
}

export function sessionKillGraceMs(): number {
  const raw = Number(process.env.SPAWN_ABORT_KILL_GRACE_MS ?? 5_000);
  return Number.isFinite(raw) && raw >= 0 ? raw : 5_000;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Stops every process of the session whose scratch dir is `dir`: SIGTERM (so CLIs can
 * reap their own children), re-scanning and SIGTERMing late arrivals until the grace
 * runs out, then SIGKILL for survivors. Resolves with the pids still alive at the end
 * — empty means the scratch dir is safe to delete. Never throws.
 *
 * Every process ever discovered stays a target until it is verifiably gone: its
 * identity (pid + kernel start time) is remembered across rescans. A rescan alone is
 * not enough — a descendant that overrode TMPDIR is only found through its matching
 * ancestor, and once that ancestor exits the descendant is reparented and drops out
 * of listSessionProcesses while still alive. A remembered pid whose start time no
 * longer matches has exited (its pid was reused) and is never signalled. A listed
 * pid whose identity cannot be read at all is never signalled either; if it is still
 * listed by the final scan it is reported in `remaining`, so the dir is kept.
 */
export async function terminateSessionProcesses(
  dir: string,
  opts: TerminateSessionProcessesOpts = {}
): Promise<{ signalled: number[]; remaining: number[] }> {
  const list = opts.list ?? ((d: string) => listSessionProcesses(d));
  const kill =
    opts.kill ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(pid, signal);
    });
  const startTimeOf = opts.startTimeOf ?? ((pid: number) => readProcessStartTime(pid));
  const graceMs = opts.graceMs ?? sessionKillGraceMs();
  const killWaitMs = opts.killWaitMs ?? 5_000;
  const pollMs = opts.pollMs ?? 100;
  const signalled = new Set<number>();

  // pid → start time at first discovery. A pid whose start time was unreadable at
  // discovery had already exited (or was a zombie) and is not tracked.
  const known = new Map<number, string>();
  const remember = (pid: number, startTime: string | null) => {
    if (known.has(pid) || startTime === null) return;
    known.set(pid, startTime);
  };
  for (const id of opts.known ?? []) remember(id.pid, id.startTime);

  // Pids the latest scan listed but whose identity could not be read. They are never
  // signalled (without an identity a reused pid is indistinguishable from the session's
  // process), but they are reported as remaining so the caller keeps the scratch dir.
  let unverified: number[] = [];

  /** Current scan ∪ every remembered process that is still the same process. Only
   * pids with a captured identity are returned — and therefore ever signalled. */
  const scan = (): number[] => {
    let current: number[];
    try {
      current = list(dir);
    } catch {
      current = [];
    }
    const missing: number[] = [];
    for (const pid of current) {
      if (known.has(pid)) continue;
      const startTime = startTimeOf(pid);
      if (startTime === null) missing.push(pid);
      else remember(pid, startTime);
    }
    unverified = missing;
    const live: number[] = [];
    for (const [pid, startTime] of known) {
      if (startTimeOf(pid) === startTime) live.push(pid);
      else known.delete(pid); // Exited (or its pid now belongs to someone else).
    }
    return live.sort((a, b) => a - b);
  };

  const send = (pids: number[], signal: NodeJS.Signals) => {
    for (const pid of pids) {
      // Re-verify identity right before signalling: never hit a reused pid, and never
      // signal a pid whose identity was not established.
      const expected = known.get(pid);
      if (expected === undefined) continue;
      if (startTimeOf(pid) !== expected) {
        known.delete(pid);
        continue;
      }
      try {
        kill(pid, signal);
        signalled.add(pid);
      } catch {
        // Exited between the scan and the signal (ESRCH), or not ours (EPERM).
      }
    }
  };

  const remainingOf = (live: number[]) =>
    [...new Set([...live, ...unverified])].sort((a, b) => a - b);

  let live = scan();
  const termed = new Set<number>();
  const deadline = Date.now() + graceMs;
  while (live.length > 0) {
    const fresh = live.filter((pid) => !termed.has(pid));
    send(fresh, "SIGTERM");
    for (const pid of fresh) termed.add(pid);
    if (Date.now() >= deadline) break;
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    live = scan();
  }
  if (live.length === 0) return { signalled: [...signalled], remaining: remainingOf(live) };

  const killDeadline = Date.now() + killWaitMs;
  while (live.length > 0) {
    send(live, "SIGKILL");
    if (Date.now() >= killDeadline) break;
    await sleep(pollMs);
    live = scan();
  }
  return { signalled: [...signalled], remaining: remainingOf(live) };
}
