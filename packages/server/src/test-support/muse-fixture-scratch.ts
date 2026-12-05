import fs from "node:fs";
import path from "node:path";

/**
 * Suite-owned Muse fixture roots under `AGENT_DEALER_TEST_SCRATCH_ROOT` (set by test runners).
 * Falls back to a repo-local prefix only when tests run without the runner preload.
 */
export function createMuseFixtureScratchDir(repoRoot: string, prefix: string): string {
  const suite = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim();
  if (suite) {
    return fs.mkdtempSync(path.join(suite, prefix));
  }
  return fs.mkdtempSync(path.join(repoRoot, prefix));
}