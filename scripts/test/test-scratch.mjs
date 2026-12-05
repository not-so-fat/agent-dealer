import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Prefix every suite-owned scratch root shares — teardown refuses to delete anything else. */
export const TEST_SCRATCH_PREFIX = "agent-dealer-test-";

let cachedScratchRoot = null;

/**
 * Per-run scratch under the worker-supplied TMPDIR. Redirects TMPDIR/TMP/TEMP so
 * fixture writes stay inside this tree instead of a shared workspace.
 */
export function ensureTestScratchRoot() {
  if (cachedScratchRoot) {
    return cachedScratchRoot;
  }
  const parent = process.env.TMPDIR?.trim() || os.tmpdir();
  const root = path.join(parent, `${TEST_SCRATCH_PREFIX}${process.pid}`);
  fs.mkdirSync(root, { recursive: true });
  process.env.AGENT_DEALER_TEST_SCRATCH_ROOT = root;
  process.env.TMPDIR = root;
  process.env.TMP = root;
  process.env.TEMP = root;
  cachedScratchRoot = root;
  return root;
}

export function assertScratchUnderSuppliedTmpdir() {
  const root = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT;
  if (!root) {
    throw new Error("AGENT_DEALER_TEST_SCRATCH_ROOT is unset — call ensureTestScratchRoot() first.");
  }
  const parent = process.env.TMPDIR?.trim() || os.tmpdir();
  const rel = path.relative(path.dirname(root), parent);
  if (rel !== "" && !rel.startsWith("..")) {
    throw new Error(`test scratch root ${root} is not under the suite TMPDIR parent`);
  }
}