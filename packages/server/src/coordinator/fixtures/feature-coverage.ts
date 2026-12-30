/** Complete ledger for fake developers that add one-line feature.txt. */
export function featureCoverage(baseSha: string, headSha: string, lines = 1, extraPaths: string[] = []) {
  return {
    baseSha, headSha, complete: true,
    files: ["feature.txt", ...extraPaths].map((path) => ({
      path, ranges: [{ start: 1, end: path === "feature.txt" ? lines : 1 }],
    })),
    gaps: [],
  };
}
