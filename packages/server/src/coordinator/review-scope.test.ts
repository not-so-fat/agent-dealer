// packages/server/src/coordinator/review-scope.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { isReviewScopeExemptPath, partitionReviewScope, renderReviewScopeDisclosure } from "./review-scope.js";
import { parseReviewerResult, incompleteReviewReason } from "./reviewer-result.js";

test("NOT-1779 follow-up: generated, lock and vendored paths are exempt; source paths are in scope", () => {
  for (const p of ["package-lock.json", "pnpm-lock.yaml", "vendor/x.go", "a/node_modules/b.js", "dist/index.js", "api.generated.ts", "app.min.js"]) {
    assert.equal(isReviewScopeExemptPath(p), true, p);
  }
  for (const p of ["src/index.ts", "core/supervisor.sh", ".github/workflows/ci.yml", "README.md"]) {
    assert.equal(isReviewScopeExemptPath(p), false, p);
  }
  assert.deepEqual(partitionReviewScope(["src/a.ts", "yarn.lock", "b.py"]), { inScope: ["src/a.ts", "b.py"], exempt: ["yarn.lock"] });
});

test("NOT-1779 follow-up: the scope disclosure lists in-scope and exempt paths, eliding past 50", () => {
  const many = Array.from({ length: 52 }, (_, i) => `src/f${i}.ts`);
  const text = renderReviewScopeDisclosure([...many, "go.sum"]).join("\n");
  assert.match(text, /Paths in scope \(52\):/);
  assert.match(text, /- `src\/f49\.ts`/);
  assert.doesNotMatch(text, /src\/f50\.ts/);
  assert.match(text, /… and 2 more/);
  assert.match(text, /\(1\):\n- `go\.sum`/);
  assert.match(renderReviewScopeDisclosure(["src/a.ts"]).join("\n"), /\(0\):\n- \(none\)/);
});

test("NOT-1779 follow-up: a verdict without a coverage object is complete; a legacy coverage object is ignored", () => {
  const base = { verdict: "approved", baseSha: "a".repeat(40), headSha: "b".repeat(40), acceptanceCriteriaAssessment: "Met.", evidenceAssessment: "Reviewed hunks of src/big.ts.", findings: [], risks: [] };
  const plain = parseReviewerResult("```json\n" + JSON.stringify(base) + "\n```");
  assert.equal(plain?.verdict, "approved");
  assert.equal(incompleteReviewReason(plain!), undefined);
  const legacy = parseReviewerResult("```json\n" + JSON.stringify({ ...base, coverage: { complete: false, gaps: [{ path: "x", start: 1, end: 9 }] } }) + "\n```");
  assert.equal(legacy?.verdict, "approved");
  assert.equal("coverage" in legacy!, false);
});
