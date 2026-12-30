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

test("NOT-1779 repair: deleted paths require bounded base-side coverage; unreadable head files stay explicitly uncovered and cannot approve", () => {
  // A large deleted text file: no head content, but its base content is the
  // reviewable evidence — a truncated deletion diff must not leave it
  // silently uncovered. Exempt (vendored) and empty deletions stay out.
  const required = requiredCoverageFiles([
    { path: "core/deleted.sh", headLines: 0, baseLines: 3011, deleted: true },
    { path: "src/kept.ts", headLines: 537 },
    { path: "vendor/lib/big.ts", headLines: 0, baseLines: 9999, deleted: true },
    { path: "src/gone-empty.ts", headLines: 0, baseLines: 0, deleted: true },
  ]);
  assert.deepEqual(required, [
    { path: "core/deleted.sh", headLines: 3011, side: "base", deleted: true },
    { path: "src/kept.ts", headLines: 537 },
  ]);

  const tracker = new CheckoutCoverageTracker({ baseSha, headSha, files: required });
  // The (possibly truncated) deletion diff alone never counts.
  tracker.recordDiff("core/deleted.sh");
  assert.deepEqual(tracker.gaps(), [
    { path: "core/deleted.sh", side: "base", ranges: [{ start: 1, end: 3011 }] },
    { path: "src/kept.ts", ranges: [{ start: 1, end: 537 }] },
  ]);
  assert.match(tracker.incompleteReason() ?? "", /core\/deleted\.sh lines 1-3011/);

  // Bounded base-side reads recover the deleted file in full.
  const plan = planBoundedReads(required);
  assert.ok(plan.every((r) => r.range.end - r.range.start + 1 <= 200));
  assert.ok(plan.some((r) => r.path === "core/deleted.sh" && r.range.start === 3001));
  for (const read of plan) tracker.recordFileRead(read.path, read.range, { side: read.side });
  assert.equal(tracker.isComplete(), true);
  assert.equal(tracker.coverage().files.find((f) => f.path === "core/deleted.sh")?.side, "base");

  const expectedCoverage = { baseSha, headSha, files: required };
  const parse = (coverage: unknown) =>
    parseReviewerResult(
      `\`\`\`json\n${JSON.stringify({
        verdict: "approved",
        baseSha,
        headSha,
        acceptanceCriteriaAssessment: "Meets criteria.",
        evidenceAssessment: "Read in full.",
        findings: [{ fingerprint: "nit", severity: "non_blocking", title: "Nit", rationale: "style" }],
        risks: [],
        coverage,
      })}\n\`\`\``,
      { expectedCoverage }
    );

  // A ledger that omits the deleted path (or covers only head files) leaves
  // the base-side gap named and cannot approve.
  const omitted = parse({
    baseSha, headSha, complete: true,
    files: [{ path: "src/kept.ts", ranges: [{ start: 1, end: 537 }] }],
    gaps: [],
  });
  assert.equal(omitted?.verdict, "changes_requested");
  assert.deepEqual(omitted?.findings, []);
  assert.match(omitted?.acceptanceCriteriaAssessment ?? "", /coverage gap: core\/deleted\.sh lines 1-3011/);
  assert.match(omitted?.acceptanceCriteriaAssessment ?? "", /base/);

  // The complete ledger including bounded base-side ranges for the deleted
  // path reaches a complete verdict.
  const complete = parse(tracker.coverage());
  assert.equal(complete?.verdict, "approved");
  assert.equal(incompleteReviewReason(complete!, expectedCoverage), undefined);

  // Unreadable head file (line count could not be computed, e.g. the count
  // read failed): retained as an explicit uncovered path — never dropped to
  // zero lines — and no claimed range can complete it.
  const unreadableRequired = requiredCoverageFiles([{ path: "core/huge.sh", headLines: 0, unreadable: true }]);
  assert.deepEqual(unreadableRequired, [{ path: "core/huge.sh", headLines: 0, unreadable: true }]);
  const stuck = new CheckoutCoverageTracker({ baseSha, headSha, files: unreadableRequired });
  stuck.recordFileRead("core/huge.sh", { start: 1, end: 9999 });
  assert.equal(stuck.isComplete(), false);
  assert.match(stuck.incompleteReason() ?? "", /core\/huge\.sh/);
  assert.match(stuck.incompleteReason() ?? "", /unreadable/);

  const unreadableExpected = { baseSha, headSha, files: unreadableRequired };
  const claimed = parseReviewerResult(
    `\`\`\`json\n${JSON.stringify({
      verdict: "approved",
      baseSha,
      headSha,
      acceptanceCriteriaAssessment: "Meets criteria.",
      evidenceAssessment: "Read in full.",
      findings: [],
      risks: [],
      coverage: {
        baseSha, headSha, complete: true,
        files: [{ path: "core/huge.sh", ranges: [{ start: 1, end: 9999 }] }],
        gaps: [],
      },
    })}\n\`\`\``,
    { expectedCoverage: unreadableExpected }
  );
  assert.equal(claimed?.verdict, "changes_requested");
  assert.deepEqual(claimed?.findings, []);
  assert.match(claimed?.acceptanceCriteriaAssessment ?? "", /core\/huge\.sh/);
  assert.match(claimed?.acceptanceCriteriaAssessment ?? "", /unreadable/);
});

test("NOT-1779: a truncated modified diff needs independent base and head reads across compaction", () => {
  const path = "core/modified.sh";
  const files = requiredCoverageFiles([{ path, headLines: 260, baseLines: 537 }]);
  const expectedCoverage = { baseSha, headSha, files };
  const tracker = new CheckoutCoverageTracker(expectedCoverage);
  const parse = (ledger: CheckoutCoverageTracker) => parseReviewerResult(
    `\`\`\`json\n${JSON.stringify({
      verdict: "approved", baseSha, headSha, risks: [], acceptanceCriteriaAssessment: "Met",
      evidenceAssessment: ledger.evidence(), findings: [{ fingerprint: "nit", severity: "non_blocking", title: "Nit", rationale: "style" }],
      coverage: { ...ledger.coverage(), complete: true, gaps: [] },
    })}\n\`\`\``, { expectedCoverage }
  );
  tracker.recordDiff(path);
  const plan = planBoundedReads(files);
  for (const read of plan.filter((r) => r.side !== "base")) tracker.recordFileRead(path, read.range);
  const headOnly = parse(tracker);
  assert.equal(headOnly?.verdict, "changes_requested");
  assert.deepEqual(headOnly?.findings, []);
  assert.match(headOnly!.acceptanceCriteriaAssessment, /modified\.sh lines 1-537 at base/);

  tracker.recordFileRead(path, { start: 1, end: 200 }, { side: "base", truncated: true, returnedThroughLine: 137 });
  const restored = CheckoutCoverageTracker.fromJSON(JSON.parse(JSON.stringify(tracker)));
  assert.match(parse(restored)!.acceptanceCriteriaAssessment, /modified\.sh lines 138-537 at base/);
  assert.deepEqual(restored.coverage().gaps, [{ path, side: "base", start: 138, end: 537 }]);
  for (const read of plan.filter((r) => r.side === "base")) restored.recordFileRead(path, read.range, { side: read.side });
  assert.equal(restored.isComplete(), true);
  assert.equal(parse(restored)?.verdict, "approved");
});
