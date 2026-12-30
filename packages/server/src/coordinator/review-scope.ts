// packages/server/src/coordinator/review-scope.ts
//
// NOT-1779 follow-up (1.11.1): the reviewer reviews every changed hunk plus
// the surrounding code it opens on demand — not every changed file in full
// at both revisions. Read coverage is not gated: a reviewer-reported range
// ledger is only the reviewer's own attestation, and gating on it failed
// every large review ("missing coverage ledger"). What stays is disclosure:
// the coordinator, which already knows the changed paths, prints which
// paths were in review scope and which were exempt in the review body.
//
// Pure and dependency-free so the prompt, the review body and tests share
// one definition of "exempt".

/** Max lines per bounded read slice — advice against tool-output truncation. */
export const REVIEW_READ_CHUNK_LINES = 200;

const LOCK_BASENAMES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock",
  "cargo.lock", "go.sum", "poetry.lock", "pdm.lock", "pipfile.lock",
  "composer.lock", "gemfile.lock", "flake.lock",
]);
const EXEMPT_SEGMENTS = new Set([
  "vendor", "vendored", "node_modules", "third_party", "third-party",
  "dist", "build", "generated", "__generated__",
]);

/**
 * Generated, lock and vendored files may be skimmed by stat instead of
 * reviewed hunk by hunk. Pure.
 */
export function isReviewScopeExemptPath(path: string): boolean {
  const normalized = path.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  if (!normalized) return true;
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  const base = segments[segments.length - 1] ?? "";
  if (LOCK_BASENAMES.has(base)) return true;
  if (segments.some((s) => EXEMPT_SEGMENTS.has(s))) return true;
  if (/\.(generated|min)\.[a-z0-9]+$/.test(base)) return true;
  return false;
}

/** Split changed paths into review scope and generated/lock/vendored exemptions. */
export function partitionReviewScope(changedFiles: readonly string[]): { inScope: string[]; exempt: string[] } {
  const inScope: string[] = [];
  const exempt: string[] = [];
  for (const p of changedFiles) (isReviewScopeExemptPath(p) ? exempt : inScope).push(p);
  return { inScope, exempt };
}

/** Max paths listed per group in the review body before eliding the rest. */
const DISCLOSURE_PATH_LIMIT = 50;

function listPaths(paths: readonly string[]): string[] {
  if (paths.length === 0) return ["- (none)"];
  const shown = paths.slice(0, DISCLOSURE_PATH_LIMIT).map((p) => `- \`${p}\``);
  if (paths.length > DISCLOSURE_PATH_LIMIT) shown.push(`- … and ${paths.length - DISCLOSURE_PATH_LIMIT} more`);
  return shown;
}

/**
 * Review-body disclosure of the coordinator-known change scope. Disclosure
 * only — it never gates the verdict.
 */
export function renderReviewScopeDisclosure(changedFiles: readonly string[]): string[] {
  const { inScope, exempt } = partitionReviewScope(changedFiles);
  return [
    `**Review scope** (coordinator-listed changed paths; disclosure, not a gate)`,
    `Paths in scope (${inScope.length}):`,
    ...listPaths(inScope),
    `Exempt — generated, lock or vendored, skimmed by stat (${exempt.length}):`,
    ...listPaths(exempt),
  ];
}
