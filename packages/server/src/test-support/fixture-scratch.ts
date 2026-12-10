// NOT-802 R4: suite-owned fixture allocation for test bodies (TypeScript side).
//
// New fixtures (migration homes, failure logs, git repos, spawned-CLI roots)
// allocate through `allocateFixtureDir()` instead of `os.tmpdir()` directly,
// so the whole tree sits under the suite scratch root and teardown owns it.
// Cleanup runs in `t.after()` (success and failure) and the runners forward
// catchable interruptions to the test child before tearing down.

import fs from "node:fs";
import path from "node:path";

/** Suite scratch root or throw when isolation did not apply. */
export function suiteScratchRoot(): string {
  const root = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim();
  if (!root) {
    throw new Error("AGENT_DEALER_TEST_SCRATCH_ROOT is unset — test isolation did not apply");
  }
  return root;
}

/** One fixture directory under the suite scratch root. */
export function allocateFixtureDir(prefix = "fixture-"): string {
  const root = suiteScratchRoot();
  const safe = prefix.replace(/[^A-Za-z0-9_.-]+/g, "-") || "fixture-";
  return fs.mkdtempSync(path.join(root, safe.endsWith("-") ? safe : `${safe}-`));
}

/** Remove one fixture directory. Never throws. Returns true when gone. */
export function removeFixtureDir(dir: string): boolean {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort — the suite teardown owns the rest.
  }
  return !fs.existsSync(dir);
}
