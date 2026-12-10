import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

/** Liveness marker written into every suite root at creation. */
export const TEST_SCRATCH_MARKER = ".suite.json";

/** Recovery spares roots newer than this (an hour) unless forced. */
export const TEST_SCRATCH_RECOVERY_RECENT_MS = 60 * 60 * 1000;

let cachedScratchRoot = null;
/** TMPDIR (or os tmpdir) before the suite rewrites TMPDIR to the owned scratch root. */
let cachedSuppliedTmpdirParent = null;
/** Preload teardown installs once per process (see installTestScratchTeardown). */
let teardownInstalled = false;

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
  const root = path.join(parent, `${TEST_SCRATCH_PREFIX}${process.pid}`);
  fs.mkdirSync(root, { recursive: true });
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
 * Runs on success and failure; catchable interruptions that terminate the
 * process also run it, after the test runner has settled its workers.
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
    try {
      removeTestScratchRoot(root);
    } catch {
      // Exit-time teardown is best-effort; explicit runners surface errors.
    }
  });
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
  const name = path.basename(scratchRoot);
  if (!name.startsWith(TEST_SCRATCH_PREFIX)) {
    throw new Error(`refusing to delete non-test scratch root: ${scratchRoot}`);
  }
  fs.rmSync(scratchRoot, { recursive: true, force: true });
  if (fs.existsSync(scratchRoot)) {
    throw new Error(`test scratch root still exists after teardown: ${scratchRoot}`);
  }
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
