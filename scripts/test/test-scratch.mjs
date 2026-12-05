import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Prefix every suite-owned scratch root shares — teardown refuses to delete anything else. */
export const TEST_SCRATCH_PREFIX = "agent-dealer-test-";

let cachedScratchRoot = null;
/** TMPDIR (or os tmpdir) before the suite rewrites TMPDIR to the owned scratch root. */
let cachedSuppliedTmpdirParent = null;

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
  process.env.AGENT_DEALER_TEST_SCRATCH_ROOT = root;
  process.env.TMPDIR = root;
  process.env.TMP = root;
  process.env.TEMP = root;
  cachedScratchRoot = root;
  return root;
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

/** Remove the suite-owned scratch root; surfaces rm failures unless keep flag is set. */
export function removeTestScratchRoot(scratchRoot) {
  if (!scratchRoot) {
    return;
  }
  if (process.env.AGENT_DEALER_KEEP_TEST_SCRATCH === "1") {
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