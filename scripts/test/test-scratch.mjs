import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { listScratchUsers, stopTestScratchTreeSync } from "./run-node-test-child.mjs";

/** Identities of processes that outlived teardown, kept inside the root for recovery. */
export const TEST_SCRATCH_SURVIVORS = ".survivors.json";

/**
 * NOT-802 R4: suite-owned scratch for automated test fixtures.
 *
 * Every fixture allocation routes through the suite scratch root
 * (`AGENT_DEALER_TEST_SCRATCH_ROOT`, created under the worker-supplied TMPDIR
 * parent). The root is removed after success, failure, and catchable
 * interruption — always after child processes stop (the runners forward
 * signals to the test child and wait for its close before tearing down).
 *
 * Uncatchable interruptions (SIGKILL, host crash) leave abandoned roots behind;
 * `recoverAbandonedTestScratch()` reclaims them at the next suite startup with
 * ownership checks. Only `agent-dealer-test-*` under the supplied parent is
 * ever touched — pre-existing `dealer-*` leftovers (e.g. under `~/work/tmp`)
 * are out of scope and never deleted.
 *
 * `AGENT_DEALER_KEEP_TEST_SCRATCH=1` preserves everything for debugging
 * (teardown and recovery both spare every root).
 */

/** Prefix every suite-owned scratch root shares — teardown refuses to delete anything else. */
export const TEST_SCRATCH_PREFIX = "agent-dealer-test-";
/**
 * Name for a per-file root nested inside a suite root. Kept short on purpose:
 * tsx puts its IPC socket at `$TMPDIR/tsx-<uid>/<pid>.pipe`, and two full
 * `agent-dealer-test-<pid>` levels under a macOS `/var/folders/.../T/` TMPDIR
 * exceed the 104-byte Unix socket path limit (EADDRINUSE / ENAMETOOLONG on
 * every tsx child). Top-level roots keep the full prefix (recovery scans it).
 */
export const NESTED_TEST_SCRATCH_PREFIX = "adt-";

/** A real suite root (not just a directory that happens to share the name). */
function isMarkedSuiteRoot(dir) {
  return path.basename(dir).startsWith(TEST_SCRATCH_PREFIX) && fs.existsSync(path.join(dir, TEST_SCRATCH_MARKER));
}

function isSuiteScratchName(scratchRoot) {
  const name = path.basename(scratchRoot);
  if (name.startsWith(TEST_SCRATCH_PREFIX)) return true;
  return name.startsWith(NESTED_TEST_SCRATCH_PREFIX) && isMarkedSuiteRoot(path.dirname(scratchRoot));
}

/**
 * Create a fresh directory `<parent>/<base>` (or `<base>-<n>` if taken) —
 * never adopt an existing one, so teardown only ever deletes what this
 * process created.
 */
function createOwnScratchDir(parent, base) {
  for (let n = 0; n < 1000; n++) {
    const dir = path.join(parent, n === 0 ? base : `${base}-${n}`);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      return dir;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  throw new Error(`could not allocate a fresh test scratch root under ${parent}`);
}

/** Liveness marker written into every suite root at creation. */
export const TEST_SCRATCH_MARKER = ".suite.json";

/** Recovery spares roots newer than this (an hour) unless forced. */
export const TEST_SCRATCH_RECOVERY_RECENT_MS = 60 * 60 * 1000;

let cachedScratchRoot = null;
/** TMPDIR (or os tmpdir) before the suite rewrites TMPDIR to the owned scratch root. */
let cachedSuppliedTmpdirParent = null;
/** Preload teardown installs once per process (see installTestScratchTeardown). */
let teardownInstalled = false;
/** Signal handlers installed by installTestScratchTeardown (for runner disarm). */
let sigtermHandler = null;
let sigintHandler = null;
/** True once a signal teardown starts — a second signal terminates immediately. */
let signalTeardownActive = false;

export function getSuppliedTmpdirParent() {
  return cachedSuppliedTmpdirParent ?? process.env.TMPDIR?.trim() ?? os.tmpdir();
}

/**
 * Per-run scratch under the worker-supplied TMPDIR. Redirects TMPDIR/TMP/TEMP so
 * fixture writes stay inside this tree instead of a shared workspace.
 */
export function ensureTestScratchRoot() {
  if (cachedScratchRoot) {
    return cachedScratchRoot;
  }
  const parent = process.env.TMPDIR?.trim() || os.tmpdir();
  cachedSuppliedTmpdirParent = parent;
  // Nested only inside the suite root this process inherited from a runner
  // (or parent preload process) — not any TMPDIR that merely shares the name,
  // which stays a top-level parent that recovery scans.
  const inherited = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim();
  const nested =
    Boolean(inherited) && path.resolve(inherited) === path.resolve(parent) && isMarkedSuiteRoot(parent);
  fs.mkdirSync(parent, { recursive: true });
  const root = createOwnScratchDir(parent, `${nested ? NESTED_TEST_SCRATCH_PREFIX : TEST_SCRATCH_PREFIX}${process.pid}`);
  // Private suite root: 0700 regardless of umask (see test-home.mjs).
  try {
    fs.chmodSync(root, 0o700);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
  process.env.AGENT_DEALER_TEST_SCRATCH_ROOT = root;
  process.env.TMPDIR = root;
  process.env.TMP = root;
  process.env.TEMP = root;
  try {
    fs.writeFileSync(
      path.join(root, TEST_SCRATCH_MARKER),
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) + "\n",
    );
  } catch {
    // Marker is advisory; the root itself is what matters.
  }
  cachedScratchRoot = root;
  installTestScratchTeardown();
  return root;
}

/**
 * NOT-802 R4: teardown for preload-only entry points (the documented direct
 * command and every per-file baseline-verifier invocation), which use the
 * shared preload without either suite runner. Without this, each such process
 * leaves one `agent-dealer-test-*` tree behind — a baseline run can create
 * hundreds of new leftovers that later recovery must reap.
 *
 * The `exit` handler removes exactly the root this process allocated
 * (`cachedScratchRoot`): a top-level root for preload-only runs, a nested root
 * for children of the suite runners (the runner's explicit teardown owns the
 * parent). Explicit runners double-remove harmlessly (rm force + exists check).
 * Respects `AGENT_DEALER_KEEP_TEST_SCRATCH=1` via removeTestScratchRoot.
 * Runs on success and failure.
 *
 * Node does NOT emit `exit` when terminated by SIGTERM/SIGINT — without
 * explicit signal handlers a catchable interruption leaves the root behind.
 * The signal handlers remove the same root, then exit with the conventional
 * code (143 for TERM, 130 for INT) so `exit` handlers still run
 * (double-remove harmless). A second signal terminates immediately.
 *
 * Suite runners (run-test-suite.mjs, run-workspace-tests.mjs) disarm these
 * signal handlers via disarmTestScratchSignalTeardown() and use tree-aware
 * forwarding instead: they SIGTERM the test child tree, wait for every
 * descendant to stop, and only then tear down scratch. Preload-only processes
 * (a direct `node --test` orchestrator and its per-file children, baseline
 * verifier runs) do the same through stopTestScratchTreeSync(): every process
 * that belongs to this root — per-file test children, their fixture children,
 * and daemonized descendants that still point TMPDIR into it — is SIGTERMed
 * and awaited (SIGKILL after a grace) before the root is removed. The stop is
 * synchronous and also runs from the `exit` handler, so no other exit path
 * (node:test calling process.exit(), a fixture's own exit) can skip it. Note
 * that a `node --test` orchestrator does not load `--import` preloads itself:
 * each per-file child owns a root directly under the supplied TMPDIR, and on
 * SIGTERM the orchestrator forwards the signal to those children and exits
 * without waiting, so each child's handler is what stops its tree.
 */
export function installTestScratchTeardown() {
  if (teardownInstalled) {
    return;
  }
  teardownInstalled = true;
  process.on("exit", () => {
    const root = cachedScratchRoot;
    if (!root) {
      return;
    }
    if (!stopScratchUsersBeforeRemoval(root)) {
      return;
    }
    try {
      removeTestScratchRoot(root);
    } catch {
      // Exit-time teardown is best-effort; explicit runners surface errors.
    }
  });
  sigtermHandler = () => teardownForSignal("SIGTERM", 143);
  sigintHandler = () => teardownForSignal("SIGINT", 130);
  process.on("SIGTERM", sigtermHandler);
  process.on("SIGINT", sigintHandler);
}

function teardownForSignal(signal, exitCode) {
  if (signalTeardownActive) {
    // Second signal while tearing down: terminate immediately without retrying.
    process.exit(exitCode);
    return;
  }
  signalTeardownActive = true;
  // Remove both handlers so a second signal uses the default (immediate death)
  // instead of re-entering teardown.
  try {
    if (sigtermHandler) process.removeListener("SIGTERM", sigtermHandler);
  } catch {}
  try {
    if (sigintHandler) process.removeListener("SIGINT", sigintHandler);
  } catch {}
  const root = cachedScratchRoot;
  if (root) {
    // Stop the tree first, then delete: a descendant still running must never
    // find its scratch gone underneath it.
    if (stopScratchUsersBeforeRemoval(root)) {
      try {
        removeTestScratchRoot(root);
      } catch {
        // Signal-time teardown is best-effort; the exit handler retries.
      }
    }
  }
  process.exit(exitCode);
}

/**
 * Stop every process that belongs to `root`. True only when every observed
 * member is gone: scratch is never removed underneath a survivor (or after a
 * failed stop). A kept root records the survivors' identities in
 * `.survivors.json`; recovery reclaims it only after all of them (and every
 * other process still using the root) have exited. Debug retention keeps
 * processes and root. Runners call this before removeTestScratchRoot().
 */
let survivorWarningPrinted = false;
/** Identities an earlier teardown call recorded for `root` ([] when none). */
function readSurvivorRecords(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, TEST_SCRATCH_SURVIVORS), "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
export function stopScratchUsersBeforeRemoval(root) {
  if (process.env.AGENT_DEALER_KEEP_TEST_SCRATCH === "1") {
    return true;
  }
  let survivors;
  try {
    survivors = stopTestScratchTreeSync(root, { known: readSurvivorRecords(root) });
  } catch (error) {
    survivors = [{ pid: -1, error: String(error) }];
  }
  if (survivors.length === 0) {
    return true;
  }
  try {
    fs.writeFileSync(
      path.join(root, TEST_SCRATCH_SURVIVORS),
      JSON.stringify(survivors.filter((s) => s.pid > 0)),
    );
  } catch {
    // Recovery still scans for live users on Linux.
  }
  if (!survivorWarningPrinted) {
    survivorWarningPrinted = true;
    try {
      fs.writeSync(
        2,
        `[agent-dealer] keeping test scratch ${root}: processes still running (${survivors
          .map((s) => s.pid)
          .join(", ")}); recovery reclaims it later\n`,
      );
    } catch {
      // Nothing more to do at exit.
    }
  }
  return false;
}

/**
 * Disarm the signal-exit handlers for suite-runner parents, which forward
 * catchable interruptions to the test child tree and wait for every descendant
 * to stop before tearing down scratch. Without this, a SIGTERM to the runner
 * would exit immediately instead of waiting for the child. Test children
 * (spawned with --import preload) keep their handlers: they remove their
 * nested root and exit 143/130 when signalled.
 */
export function disarmTestScratchSignalTeardown() {
  try {
    if (sigtermHandler) process.removeListener("SIGTERM", sigtermHandler);
  } catch {}
  try {
    if (sigintHandler) process.removeListener("SIGINT", sigintHandler);
  } catch {}
  sigtermHandler = null;
  sigintHandler = null;
}

/**
 * Allocate one fixture directory under the suite scratch root. Every new
 * fixture (migration homes, failure logs, git repos, spawned-CLI roots) uses
 * this instead of `os.tmpdir()` directly, so teardown owns the whole tree.
 */
export function allocateFixtureDir(prefix) {
  const root = cachedScratchRoot ?? process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim();
  if (!root) {
    throw new Error("suite scratch root is unset — call ensureTestScratchRoot() first.");
  }
  const safe = String(prefix ?? "fixture-").replace(/[^A-Za-z0-9_.-]+/g, "-") || "fixture-";
  return fs.mkdtempSync(path.join(root, safe.endsWith("-") ? safe : `${safe}-`));
}

export function assertScratchUnderSuppliedTmpdir() {
  const root = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT;
  const parent = cachedSuppliedTmpdirParent;
  if (!root || !parent) {
    throw new Error(
      "AGENT_DEALER_TEST_SCRATCH_ROOT or supplied TMPDIR parent is unset — call ensureTestScratchRoot() first.",
    );
  }
  const rel = path.relative(parent, root);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`test scratch root ${root} is not under the suite TMPDIR parent ${parent}`);
  }
}

export function isTestScratchKept() {
  return process.env.AGENT_DEALER_KEEP_TEST_SCRATCH === "1";
}

/** Remove the suite-owned scratch root; surfaces rm failures unless keep flag is set. */
export function removeTestScratchRoot(scratchRoot) {
  if (!scratchRoot) {
    return;
  }
  if (isTestScratchKept()) {
    console.log(`[agent-dealer] keeping test scratch at ${scratchRoot}`);
    return;
  }
  if (!isSuiteScratchName(scratchRoot)) {
    throw new Error(`refusing to delete non-test scratch root: ${scratchRoot}`);
  }
  fs.rmSync(scratchRoot, { recursive: true, force: true });
  if (fs.existsSync(scratchRoot)) {
    throw new Error(`test scratch root still exists after teardown: ${scratchRoot}`);
  }
}

function defaultHasLiveUsers(dir) {
  let known = [];
  const file = path.join(dir, TEST_SCRATCH_SURVIVORS);
  if (fs.existsSync(file)) {
    // Unreadable survivor records fail closed: keep the root.
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return true;
    known = parsed;
  }
  return listScratchUsers(dir, known).length > 0;
}

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ownership-checked recovery for runs killed uncatchably (SIGKILL, host crash).
 * Scans `parent` for `agent-dealer-test-*` roots and removes only abandoned,
 * suite-owned ones. A root is reclaimed only when ALL hold:
 *
 * - its basename starts with `agent-dealer-test-` (unrelated directories,
 *   including historical `dealer-*` leftovers, always survive);
 * - it lstats as a real directory (symlinks and files are never followed);
 * - it is owned by this uid (when determinable);
 * - it is not this process's own root;
 * - no live suite owns it: the `.suite.json` pid is dead, or the marker is
 *   missing/unparsable AND the root is older than `recentMs`;
 * - no live process still uses it: none of the identities teardown recorded
 *   in `.survivors.json` is running, and (Linux) no process has its
 *   TMPDIR/TMP/TEMP inside it;
 * - the debug-retention flag is unset.
 *
 * A concurrently active suite (live marker pid) and anything recent without a
 * marker are left intact. Never throws — recovery must not fail a suite start.
 */
export function recoverAbandonedTestScratch(parent, opts = {}) {
  const removed = [];
  const skipped = [];
  if (isTestScratchKept() && opts.keep !== false) {
    return { removed, skipped };
  }
  const now = opts.now ?? Date.now();
  const recentMs = opts.recentMs ?? TEST_SCRATCH_RECOVERY_RECENT_MS;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const hasLiveUsers = opts.hasLiveUsers ?? defaultHasLiveUsers;
  const ownRoot = opts.ownRoot ?? cachedScratchRoot ?? process.env.AGENT_DEALER_TEST_SCRATCH_ROOT ?? "";
  const uid = typeof process.getuid === "function" ? process.getuid() : null;

  let entries;
  try {
    entries = fs.readdirSync(parent);
  } catch {
    return { removed, skipped };
  }
  for (const name of entries) {
    if (!name.startsWith(TEST_SCRATCH_PREFIX)) continue;
    const dir = path.join(parent, name);
    if (ownRoot && path.resolve(dir) === path.resolve(ownRoot)) {
      skipped.push(dir);
      continue;
    }
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      if (uid !== null && st.uid !== uid) {
        skipped.push(dir);
        continue;
      }
    } catch {
      continue;
    }
    let marker = null;
    try {
      const raw = fs.readFileSync(path.join(dir, TEST_SCRATCH_MARKER), "utf8");
      marker = JSON.parse(raw);
    } catch {
      marker = null;
    }
    const markerPid =
      marker && Number.isInteger(marker.pid) && marker.pid > 0 ? marker.pid : null;
    if (markerPid !== null) {
      let alive = false;
      try {
        alive = isPidAlive(markerPid);
      } catch {
        alive = false;
      }
      if (alive) {
        skipped.push(dir); // Concurrently active suite — never touch.
        continue;
      }
    } else {
      // No usable marker: only age distinguishes an abandoned root from a
      // suite that is still writing its first files.
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(dir).mtimeMs;
      } catch {
        continue;
      }
      if (now - mtimeMs < recentMs) {
        skipped.push(dir);
        continue;
      }
    }
    let inUse = true;
    try {
      inUse = hasLiveUsers(dir);
    } catch {
      inUse = true;
    }
    if (inUse) {
      skipped.push(dir); // A survivor still runs in it — never delete under it.
      continue;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      if (fs.existsSync(dir)) {
        skipped.push(dir);
      } else {
        removed.push(dir);
      }
    } catch {
      skipped.push(dir);
    }
  }
  return { removed, skipped };
}
