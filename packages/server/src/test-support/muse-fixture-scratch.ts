import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function systemTempRoots(): string[] {
  const roots = new Set<string>(["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp", os.tmpdir()]);
  for (const r of [...roots]) {
    try {
      roots.add(fs.realpathSync(r));
    } catch {
      // ignore
    }
  }
  return [...roots];
}

function isUnderSystemTemp(dir: string): boolean {
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return false;
  }
  for (const tmp of systemTempRoots()) {
    const rel = path.relative(tmp, real);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

/**
 * Muse exec attempts refuse worktrees under OS temp. Prefer the suite scratch root when the
 * worker-supplied TMPDIR is outside system temp; otherwise use a repo-local prefix that teardown
 * must remove entirely (never a long-lived shared parent under `.temporal/`).
 */
export function createMuseFixtureScratchDir(repoRoot: string, prefix: string): string {
  const suite = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim();
  if (suite && !isUnderSystemTemp(suite)) {
    return fs.mkdtempSync(path.join(suite, prefix));
  }
  return fs.mkdtempSync(path.join(repoRoot, prefix));
}