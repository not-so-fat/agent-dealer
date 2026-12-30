// packages/server/src/coordinator/checkout-coverage.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CheckoutCoverageTracker,
  isCoverageExemptPath,
  planBoundedReads,
  requiredCoverageFiles,
} from "./checkout-coverage.js";
import { incompleteReviewReason, parseReviewerResult } from "./reviewer-result.js";

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);

test("NOT-1779: bounded reads recover a truncated tail across a context boundary and reach a complete verdict with a tail finding", () => {
  const files = [
    { path: "tests/test_dealer_quest_real.py", headLines: 537 },
    { path: "core/node-enrol.sh", headLines: 3011 },
  ];
  const tracker = new CheckoutCoverageTracker({ baseSha, headSha, files });

  // A diff alone never counts as full-file coverage.
  tracker.recordDiff("tests/test_dealer_quest_real.py");
  assert.equal(tracker.isComplete(), false);

  // Bounded plan: every range is capped, incl. one starting after line 260.
  const plan = planBoundedReads(files);
  assert.ok(plan.every((r) => r.range.end - r.range.start + 1 <= 200));
  assert.ok(plan.some((r) => r.path === "tests/test_dealer_quest_real.py" && r.range.start === 401));

  // First read truncates at line 260: only 1-260 counts.
  tracker.recordFileRead("tests/test_dealer_quest_real.py", { start: 1, end: 537 }, { truncated: true, returnedThroughLine: 260 });
  assert.deepEqual(tracker.gaps().find((g) => g.path.startsWith("tests/"))?.ranges, [{ start: 261, end: 537 }]);

  // Context boundary: serialize the ledger, restore it, keep going from the gaps.
  const restored = CheckoutCoverageTracker.fromJSON(JSON.parse(JSON.stringify(tracker.toJSON())));
  for (const read of plan) {
    if (read.path === "tests/test_dealer_quest_real.py" && read.range.start >= 401 && read.range.start <= 537) {
      // Evidence found in the test tail (line 537) survives the boundary.
      restored.noteFinding({ fingerprint: "tail-finding", file: read.path, line: 537 });
    }
    restored.recordFileRead(read.path, read.range);
  }
  assert.equal(restored.isComplete(), true);
  assert.deepEqual(restored.gaps(), []);
  assert.equal(restored.incompleteReason(), undefined);
  assert.deepEqual(restored.findings, [{ fingerprint: "tail-finding", file: "tests/test_dealer_quest_real.py", line: 537 }]);
  assert.equal(restored.coverage().complete, true);
  assert.deepEqual(restored.coverage().gaps, []);
  assert.match(restored.evidence(), /tests\/test_dealer_quest_real\.py 1-537/);

  // The completed ledger plus the tail finding now go through the real
  // verdict parser validated against the pinned change: a complete
  // verdict is reached (not incomplete review) and the line-537 finding
  // is retained — blocking routes to changes_requested on its merits,
  // non-blocking approves.
  const expectedCoverage = { baseSha, headSha, files };
  const verdict = (severity: string) =>
    parseReviewerResult(
      `\`\`\`json\n${JSON.stringify({
        verdict: "approved",
        baseSha,
        headSha,
        acceptanceCriteriaAssessment: "Criteria met at the pinned head.",
        evidenceAssessment: restored.evidence(),
        findings: [
          {
            fingerprint: "tail-finding",
            severity,
            title: "Tail defect",
            rationale: "Only visible in the recovered tail past line 260.",
            file: "tests/test_dealer_quest_real.py",
            line: 537,
          },
        ],
        risks: [],
        coverage: restored.coverage(),
      })}\n\`\`\``,
      { expectedCoverage }
    );
  const blocked = verdict("blocking");
  assert.equal(blocked?.verdict, "changes_requested");
  assert.equal(blocked?.findings[0]?.fingerprint, "tail-finding");
  assert.equal(blocked?.findings[0]?.line, 537);
  assert.equal(incompleteReviewReason(blocked!, expectedCoverage), undefined);

  const approved = verdict("non_blocking");
  assert.equal(approved?.verdict, "approved");
  assert.equal(approved?.findings[0]?.line, 537);
  assert.equal(incompleteReviewReason(approved!, expectedCoverage), undefined);
});

test("NOT-1779: changing the head invalidates prior coverage; generated/lock/vendored stay exempt", () => {
  const tracker = new CheckoutCoverageTracker({
    baseSha,
    headSha,
    files: requiredCoverageFiles([
      { path: "src/a.ts", headLines: 10 },
      { path: "package-lock.json", headLines: 9999 },
      { path: "vendor/lib/x.ts", headLines: 9999 },
      { path: "dist/generated.js", headLines: 9999 },
      { path: "src/deleted.ts", headLines: 0, deleted: true },
    ]),
  });
  assert.deepEqual(tracker.gaps(), [{ path: "src/a.ts", ranges: [{ start: 1, end: 10 }] }]);
  assert.equal(isCoverageExemptPath("yarn.lock"), true);
  assert.equal(isCoverageExemptPath("node_modules/x/index.js"), true);
  assert.equal(isCoverageExemptPath("src/real.ts"), false);

  tracker.recordFileRead("src/a.ts", { start: 1, end: 10 });
  assert.equal(tracker.isComplete(), true);

  const moved = tracker.withHeadSha("c".repeat(40));
  assert.equal(moved.isComplete(), false);
  assert.deepEqual(moved.gaps(), [{ path: "src/a.ts", ranges: [{ start: 1, end: 10 }] }]);
  assert.match(moved.incompleteReason() ?? "", /not reviewed: incomplete review/);
  assert.match(moved.incompleteReason() ?? "", /src\/a\.ts/);
});
