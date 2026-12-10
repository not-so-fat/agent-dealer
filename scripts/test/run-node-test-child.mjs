import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Run a Node test child with inherited stdio. Unlike spawnSync, the parent event loop
 * stays live so production-port sentinel connection handlers can run while tests execute.
 *
 * NOT-802 R4: `signal` (an AbortSignal) forwards catchable interruptions to the
 * whole test process tree — SIGTERM/SIGINT to the runner SIGTERMs the child,
 * its process group, and every scanned descendant (including daemonized
 * fixtures that left the group via setsid), escalates to SIGKILL after
 * `killGraceMs`, and resolves only after the tree stops, so the runner tears
 * down scratch after child processes stop. Normal completion also reaps
 * leaked daemonized survivors before resolving.
 */

const TEMP_ENV_KEYS = ["TMPDIR", "TMP", "TEMP"];

function readProcStat(pid) {
  try {
    const raw = fs.readFileSync(path.join("/proc", String(pid), "stat"), "utf8");
    const rest = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
    const ppid = Number(rest[1]);
    const startTime = rest[19];
    if (!Number.isInteger(ppid)) return null;
    return {
      ppid,
      state: rest[0] ?? "",
      startTime: startTime && /^\d+$/.test(startTime) ? startTime : null,
    };
  } catch {
    return null;
  }
}

function envPointsInto(pid, dir) {
  let raw;
  try {
    raw = fs.readFileSync(path.join("/proc", String(pid), "environ"));
  } catch {
    return false;
  }
  if (raw.length === 0) return false;
  const nested = dir.endsWith("/") ? dir : `${dir}/`;
  for (const entry of raw.toString("utf8").split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    if (!TEMP_ENV_KEYS.includes(entry.slice(0, eq))) continue;
    const value = entry.slice(eq + 1);
    if (value === dir || value.startsWith(nested)) return true;
  }
  return false;
}

/**
 * Pids belonging to the test tree: the child itself, every same-uid process
 * whose TMPDIR/TMP/TEMP points under `scratchRoot` (daemonized fixtures keep
 * that env even after reparenting to init), plus every descendant of those via
 * the ppid chain (a child that overrode TMPDIR is still the tree's). Never
 * includes this process, its ancestors, or pid 0/1. `seedParents` adds those
 * processes' direct children (and so their descendants) regardless of their
 * environment. Returns [] where /proc is unavailable (fallback: the caller
 * still signals the child + group).
 */
function listTreePids(childPid, scratchRoot, seedParents = []) {
  const seeds = new Set(seedParents);
  let names;
  try {
    names = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const target = scratchRoot ? path.resolve(scratchRoot) : null;
  const entries = new Map();
  const parentOf = new Map();
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const stat = readProcStat(pid);
    if (!stat) continue;
    parentOf.set(pid, stat.ppid);
    if (stat.state === "Z" || stat.state === "X") continue;
    if (uid !== null) {
      try {
        if (fs.statSync(path.join("/proc", name)).uid !== uid) continue;
      } catch {
        continue;
      }
    }
    const matches =
      pid === childPid ||
      seeds.has(stat.ppid) ||
      (target !== null && envPointsInto(pid, target));
    entries.set(pid, { pid, ppid: stat.ppid, matches, startTime: stat.startTime });
  }
  const protectedPids = new Set([0, 1]);
  for (let p = process.pid, guard = 0; p > 0 && guard < 4096; guard++) {
    protectedPids.add(p);
    p = parentOf.get(p);
    if (p === undefined) break;
  }
  const children = new Map();
  for (const e of entries.values()) {
    const list = children.get(e.ppid);
    if (list) list.push(e.pid);
    else children.set(e.ppid, [e.pid]);
  }
  const result = new Map();
  const stack = [...entries.values()].filter((e) => e.matches).map((e) => e.pid);
  while (stack.length > 0) {
    const pid = stack.pop();
    if (result.has(pid) || protectedPids.has(pid)) continue;
    const entry = entries.get(pid);
    if (!entry) continue;
    result.set(pid, entry.startTime);
    for (const child of children.get(pid) ?? []) stack.push(child);
  }
  return [...result.entries()].map(([pid, startTime]) => ({ pid, startTime }));
}

/** This process and its ancestors (plus 0/1): never members of a test tree. */
function selfAndAncestors() {
  const out = new Set([0, 1]);
  for (let p = process.pid, guard = 0; p > 1 && guard < 4096; guard++) {
    out.add(p);
    let parent = null;
    const stat = readProcStat(p);
    if (stat) parent = stat.ppid;
    else {
      const r = spawnSync("ps", ["-o", "ppid=", "-p", String(p)], { encoding: "utf8" });
      const n = Number(String(r.stdout ?? "").trim());
      parent = r.status === 0 && Number.isInteger(n) ? n : null;
    }
    if (parent === null) break;
    p = parent;
  }
  return out;
}

function psIdentity(pid) {
  // lstart has one-second resolution: the command line is part of the
  // identity so a same-second pid reuse by another program does not match.
  const r = spawnSync("ps", ["-o", "stat=,lstart=,args=", "-p", String(pid)], { encoding: "utf8" });
  if (r.status !== 0) return null;
  const line = String(r.stdout ?? "").trim();
  if (!line) return null;
  const [stat, ...rest] = line.split(/\s+/);
  return { zombie: stat.startsWith("Z"), lstart: rest.join(" ") };
}

export function isSameProcess(pid, startTime, via = "proc") {
  if (via === "ps") {
    // No /proc: identity is ps's start time; a reused pid has a different one.
    const id = psIdentity(pid);
    return id !== null && !id.zombie && id.lstart === startTime;
  }
  if (startTime === null) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  // A zombie has stopped running; only its parent can reap it, and a parent
  // blocked in a synchronous stop cannot. Count it as gone.
  const stat = readProcStat(pid);
  if (!stat || stat.state === "Z" || stat.state === "X") return false;
  return stat.startTime === startTime;
}

function signalTree(list, signal) {
  for (const { pid, startTime, via } of list) {
    if (!isSameProcess(pid, startTime, via)) continue;
    try {
      process.kill(pid, signal);
    } catch {
      // Exited between the scan and the signal, or not ours.
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForTreeGone(list, timeoutMs, pollMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const alive = list.filter(({ pid, startTime, via }) => isSameProcess(pid, startTime, via));
    if (alive.length === 0) return [];
    if (Date.now() >= deadline) return alive;
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

/**
 * Descendants of this process via `ps` (no /proc, e.g. macOS). Ppid chain only:
 * a daemon that left the tree before the scan cannot be attributed without
 * /proc environ, so this is the portable floor, not the Linux guarantee.
 */
function listDescendantsViaPs() {
  const r = spawnSync("ps", ["-A", "-o", "pid=,ppid=,stat=,lstart=,args="], { encoding: "utf8" });
  if (r.status !== 0 || typeof r.stdout !== "string") return [];
  const children = new Map();
  const identity = new Map();
  for (const line of r.stdout.split("\n")) {
    const [pidRaw, ppidRaw, stat, ...rest] = line.trim().split(/\s+/);
    const pid = Number(pidRaw);
    const ppid = Number(ppidRaw);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    if (String(stat ?? "").startsWith("Z")) continue;
    identity.set(pid, rest.join(" "));
    const list = children.get(ppid);
    if (list) list.push(pid);
    else children.set(ppid, [pid]);
  }
  const out = new Set();
  const stack = [...(children.get(process.pid) ?? [])];
  while (stack.length > 0) {
    const pid = stack.pop();
    if (out.has(pid) || pid === process.pid || pid <= 1) continue;
    out.add(pid);
    for (const child of children.get(pid) ?? []) stack.push(child);
  }
  return [...out]
    .filter((pid) => identity.has(pid))
    .map((pid) => ({ pid, startTime: identity.get(pid), via: "ps" }));
}

/**
 * NOT-802 R4: stop every process that belongs to `scratchRoot` before the
 * caller deletes it — the preload-only signal teardown (direct `node --test`
 * commands and baseline-verifier runs) has no runner-owned child, so it uses
 * this instead of `runNodeTestChild`'s forwarding. Same ownership rules as the
 * runner: same-uid processes whose TMPDIR/TMP/TEMP points into the root
 * (daemonized fixtures keep it after reparenting to init) plus their ppid
 * descendants, never this process or its ancestors; on hosts without /proc,
 * this process's ppid descendants. SIGTERM, wait `graceMs`, SIGKILL the rest,
 * wait `killWaitMs`. Resolves to the pids still alive (normally none).
 */
function scanScratchTree(scratchRoot, seedParents = []) {
  if (fs.existsSync("/proc/self/stat")) {
    // Env matches plus children of this process and of every known member,
    // whatever their env.
    return listTreePids(null, scratchRoot, [process.pid, ...seedParents]);
  }
  return listDescendantsViaPs();
}

/** The identity of a process captured now, for later isSameProcess checks. */
export function captureProcessIdentity(pid) {
  if (fs.existsSync("/proc/self/stat")) {
    const stat = readProcStat(pid);
    if (!stat || stat.state === "Z" || stat.state === "X") return null;
    return { pid, startTime: stat.startTime, via: "proc" };
  }
  const id = psIdentity(pid);
  return id && !id.zombie ? { pid, startTime: id.lstart, via: "ps" } : null;
}

/**
 * Live processes still using `scratchRoot` without any parent relationship to
 * the caller: env-matched processes (and their descendants) on Linux, plus any
 * identity in `known` that is still running. Recovery uses this so a root kept
 * for its survivors is never reclaimed under them.
 */
export function listScratchUsers(scratchRoot, known = []) {
  const alive = known.filter(({ pid, startTime, via }) => isSameProcess(pid, startTime, via));
  const seen = new Set(alive.map(({ pid }) => pid));
  for (const member of listTreePids(null, scratchRoot)) {
    if (!seen.has(member.pid)) alive.push(member);
  }
  return alive;
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}

/**
 * Synchronous on purpose: the preload calls this from its SIGTERM/SIGINT
 * handlers and from its `exit` handler, and node:test's orchestrator may call
 * process.exit() while an async wait is pending (its per-file children exit on
 * the same signal). Blocking here for at most about rounds × (graceMs +
 * killWaitMs) is the only way the stop is guaranteed to finish before scratch
 * is removed.
 *
 * Every identity ever observed is retained until it is seen to exit, so a
 * member that loses its matching parent mid-teardown is still waited for. The
 * tree is rescanned while waiting (children of every known member, whatever
 * their env), so descendants created during shutdown are caught as long as
 * they appear while a known member is alive. `known` carries identities
 * recorded by an earlier call (`.survivors.json`).
 *
 * Off Linux, identity is ps `lstart` (one-second resolution) plus the command
 * line: a pid reused within the same second by the same command is
 * indistinguishable there. Accepted limit (recorded decision) — macOS has no
 * finer portable process identity, and Linux, the CI host, uses /proc start
 * ticks. Returns the known members and
 * scan members still alive at the end (normally none); callers must not
 * remove scratch while any remain.
 */
export function stopTestScratchTreeSync(
  scratchRoot,
  { graceMs = 3000, killWaitMs = 2000, rounds = 3, pollMs = 50, known: priorKnown = [] } = {},
) {
  const known = new Map();
  const keyOf = ({ pid, startTime }) => `${pid}:${startTime}`;
  // Identities recorded by an earlier teardown call (e.g. the signal handler
  // before the exit hook) stay members until they exit.
  // Records are only trusted as full identities: a start time is required
  // (null would reduce the check to liveness), and this process and its
  // ancestors are never members, whatever a record says.
  const protectedPids = priorKnown.length > 0 ? selfAndAncestors() : new Set();
  for (const member of priorKnown) {
    if (
      member &&
      Number.isInteger(member.pid) &&
      member.pid > 1 &&
      !protectedPids.has(member.pid) &&
      typeof member.startTime === "string" &&
      member.startTime.length > 0 &&
      (member.via === undefined || member.via === "proc" || member.via === "ps")
    ) {
      known.set(keyOf(member), { pid: member.pid, startTime: member.startTime, via: member.via });
    }
  }
  const alive = () => [...known.values()].filter(({ pid, startTime, via }) => isSameProcess(pid, startTime, via));
  const absorb = (signal) => {
    // Seed only with members verified alive now: an exited member's pid may
    // already belong to an unrelated process whose children are not ours.
    const pids = alive().map(({ pid }) => pid);
    for (const member of scanScratchTree(scratchRoot, pids)) {
      const key = keyOf(member);
      if (known.has(key)) continue;
      known.set(key, member);
      if (signal) signalTree([member], signal);
    }
  };
  const waitPhase = (ms, signal) => {
    const deadline = Date.now() + ms;
    for (;;) {
      absorb(signal);
      if (alive().length === 0) return;
      if (Date.now() >= deadline) return;
      sleepSync(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  };
  for (let round = 0; round < rounds; round++) {
    absorb(null);
    const live = alive();
    if (live.length === 0) break;
    signalTree(live, "SIGTERM");
    waitPhase(graceMs, "SIGTERM");
    const remaining = alive();
    if (remaining.length > 0) {
      signalTree(remaining, "SIGKILL");
      waitPhase(killWaitMs, "SIGKILL");
    }
  }
  absorb(null);
  return alive();
}

export function runNodeTestChild(
  argv,
  { cwd, env, signal, killGraceMs = 5000, killWaitMs = 5000 } = {},
) {
  return new Promise((resolve, reject) => {
    // Detached: the child leads a fresh process group, so group signals reach
    // exactly this tree and never the runner's own group.
    const child = spawn(process.execPath, argv, {
      cwd,
      env,
      stdio: "inherit",
      detached: process.platform !== "win32",
    });
    const childPid = child.pid ?? null;
    const scratchRoot =
      env?.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim() ||
      process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim() ||
      null;
    let settled = false;
    let escalation;

    const signalGroup = (sig) => {
      if (childPid === null || process.platform === "win32") return;
      try {
        process.kill(-childPid, sig);
      } catch {
        // Group already gone.
      }
    };

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      if (escalation) clearTimeout(escalation);
      // The immediate child closed — reap any daemonized survivors (a tmux
      // server, a detached sleeper) before resolving, so caller teardown runs
      // after the whole tree stops. Covers success, failure, and interruption.
      void (async () => {
        try {
          const survivors =
            childPid !== null ? listTreePids(childPid, scratchRoot) : [];
          const alive = survivors.filter(({ pid, startTime }) =>
            pid !== childPid && isSameProcess(pid, startTime),
          );
          if (alive.length > 0) {
            signalTree(alive, "SIGTERM");
            const remaining = await waitForTreeGone(alive, killGraceMs);
            if (remaining.length > 0) {
              signalTree(remaining, "SIGKILL");
              await waitForTreeGone(remaining, killWaitMs);
            }
          }
        } catch {
          // Best-effort: the caller's teardown still runs.
        }
        resolve(value);
      })();
    };

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
      signalGroup("SIGTERM");
      // Daemonized descendants that left the group still match the tree scan
      // (TMPDIR env, ppid chain) while the child is alive — TERM them now,
      // before the child exits and orphans them to init.
      try {
        if (childPid !== null) {
          const tree = listTreePids(childPid, scratchRoot).filter(
            ({ pid }) => pid !== childPid,
          );
          signalTree(tree, "SIGTERM");
        }
      } catch {
        // Best-effort; the escalation below retries with SIGKILL.
      }
      escalation = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        signalGroup("SIGKILL");
        try {
          if (childPid !== null) {
            signalTree(listTreePids(childPid, scratchRoot), "SIGKILL");
          }
        } catch {
          // Already gone.
        }
      }, killGraceMs);
      escalation.unref?.();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      if (escalation) clearTimeout(escalation);
      reject(err);
    });
    child.on("close", (status, sig) => {
      finish({ status: status ?? (sig ? 1 : 0), signal: sig ?? null });
    });
  });
}
