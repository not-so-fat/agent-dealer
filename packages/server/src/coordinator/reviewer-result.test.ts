// packages/server/src/coordinator/reviewer-result.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { incompleteReviewReason, parseReviewerResult } from "./reviewer-result.js";

const valid = {
  verdict: "approved",
  baseSha: "aaaa",
  headSha: "bbbb",
  acceptanceCriteriaAssessment: "Meets criteria.",
  evidenceAssessment: "Tests pass.",
  findings: [],
  risks: [],
};

test("parses a fenced json block, ignoring surrounding prose", () => {
  const result = parseReviewerResult(`Some reasoning here.\n\`\`\`json\n${JSON.stringify(valid)}\n\`\`\`\n`);
  assert.deepEqual(result, valid);
});

test("parses a bare JSON object with no fence", () => {
  const result = parseReviewerResult(JSON.stringify(valid));
  assert.deepEqual(result, valid);
});

test("returns null for prose with no valid JSON at all", () => {
  assert.equal(parseReviewerResult("I approve this PR."), null);
});

test("returns null when the fenced block doesn't match the schema (missing required field)", () => {
  const bad = { ...valid, verdict: undefined };
  assert.equal(parseReviewerResult(`\`\`\`json\n${JSON.stringify(bad)}\n\`\`\``), null);
});

test("rejects an unrecognized verdict", () => {
  const bad = { ...valid, verdict: "looks_good_to_me" };
  assert.equal(parseReviewerResult(`\`\`\`json\n${JSON.stringify(bad)}\n\`\`\``), null);
});

test("accepts an escalated verdict carrying a productScopeQuestion", () => {
  const escalated = { ...valid, verdict: "escalated", productScopeQuestion: "Should this support X?" };
  const result = parseReviewerResult(`\`\`\`json\n${JSON.stringify(escalated)}\n\`\`\``);
  assert.deepEqual(result, escalated);
});

test("NOT-150: escalated without productScopeQuestion remaps to changes_requested", () => {
  const bare = { ...valid, verdict: "escalated" };
  const result = parseReviewerResult(`\`\`\`json\n${JSON.stringify(bare)}\n\`\`\``);
  assert.equal(result?.verdict, "changes_requested");
  assert.equal(result?.productScopeQuestion, undefined);
  assert.ok(result?.findings.some((f) => f.severity === "blocking"));
  assert.ok(result?.findings.some((f) => f.fingerprint === "escalated-without-product-scope-question"));
});

test("NOT-630: parsing can preserve a bare escalated verdict for truncated-diff policy", () => {
  const bare = { ...valid, verdict: "escalated" };
  const result = parseReviewerResult(`\`\`\`json\n${JSON.stringify(bare)}\n\`\`\``, { normalize: false });
  assert.equal(result?.verdict, "escalated");
  assert.deepEqual(result?.findings, []);
});

test("NOT-150: bare escalate with existing blocking findings keeps those findings", () => {
  const bare = {
    ...valid,
    verdict: "escalated",
    findings: [{ fingerprint: "real-bug", severity: "blocking", title: "Bug", rationale: "breaks" }],
  };
  const result = parseReviewerResult(`\`\`\`json\n${JSON.stringify(bare)}\n\`\`\``);
  assert.equal(result?.verdict, "changes_requested");
  assert.equal(result?.findings.length, 1);
  assert.equal(result?.findings[0]?.fingerprint, "real-bug");
});

test("NOT-150: approved with a blocking finding remaps to changes_requested", () => {
  const bad = {
    ...valid,
    verdict: "approved",
    findings: [{ fingerprint: "diff-omits-shared-schema-files", severity: "blocking", title: "Omitted", rationale: "AC-critical" }],
  };
  const result = parseReviewerResult(`\`\`\`json\n${JSON.stringify(bad)}\n\`\`\``);
  assert.equal(result?.verdict, "changes_requested");
  assert.equal(result?.findings[0]?.fingerprint, "diff-omits-shared-schema-files");
});

test("findings carry file/line and severity through unchanged", () => {
  const withFindings = {
    ...valid,
    verdict: "changes_requested",
    findings: [{ fingerprint: "f1", severity: "blocking", title: "Bug", rationale: "It breaks", file: "a.ts", line: 10 }],
  };
  const result = parseReviewerResult(`\`\`\`json\n${JSON.stringify(withFindings)}\n\`\`\``);
  assert.deepEqual(result, withFindings);
});

test("non_blocking findings on approved pass through without remapping", () => {
  const withNits = {
    ...valid,
    findings: [{ fingerprint: "nit", severity: "non_blocking", title: "Nit", rationale: "Style" }],
  };
  const result = parseReviewerResult(`\`\`\`json\n${JSON.stringify(withNits)}\n\`\`\``);
  assert.deepEqual(result, withNits);
});

test("NOT-1779: an unrecoverable coverage gap routes to incomplete review with empty findings and cannot approve", () => {
  const gapped = {
    ...valid,
    verdict: "approved",
    findings: [{ fingerprint: "some-finding", severity: "non_blocking", title: "Nit", rationale: "style" }],
    coverage: {
      baseSha: "aaaa",
      headSha: "bbbb",
      complete: false,
      files: [{ path: "tests/test_dealer_quest_real.py", ranges: [{ start: 1, end: 260 }] }],
      gaps: [{ path: "tests/test_dealer_quest_real.py", start: 261, end: 537 }],
    },
  };
  const result = parseReviewerResult(`\`\`\`json\n${JSON.stringify(gapped)}\n\`\`\``);
  assert.equal(result?.verdict, "changes_requested");
  assert.deepEqual(result?.findings, []);
  assert.match(result?.acceptanceCriteriaAssessment ?? "", /not reviewed: incomplete review/);
  assert.match(result?.acceptanceCriteriaAssessment ?? "", /tests\/test_dealer_quest_real\.py/);
  assert.match(result?.acceptanceCriteriaAssessment ?? "", /261-537/);
  assert.ok(incompleteReviewReason(result!));
});

test("NOT-1779: coverage recorded for a different head is invalidated and cannot approve; complete coverage for the pinned head passes", () => {
  const stale = {
    ...valid,
    verdict: "approved",
    coverage: {
      baseSha: "aaaa",
      headSha: "old-head",
      complete: true,
      files: [{ path: "core/node-enrol.sh", ranges: [{ start: 1, end: 3011 }] }],
      gaps: [],
    },
  };
  const staleResult = parseReviewerResult(`\`\`\`json\n${JSON.stringify(stale)}\n\`\`\``);
  assert.equal(staleResult?.verdict, "changes_requested");
  assert.deepEqual(staleResult?.findings, []);
  assert.match(staleResult?.acceptanceCriteriaAssessment ?? "", /core\/node-enrol\.sh/);

  const fresh = {
    ...valid,
    coverage: {
      baseSha: "aaaa",
      headSha: "bbbb",
      complete: true,
      files: [{ path: "core/node-enrol.sh", ranges: [{ start: 1, end: 3011 }] }],
      gaps: [],
    },
  };
  const freshResult = parseReviewerResult(`\`\`\`json\n${JSON.stringify(fresh)}\n\`\`\``);
  assert.equal(freshResult?.verdict, "approved");
  assert.equal(incompleteReviewReason(freshResult!), undefined);
});

test("NOT-1779: approval requires coverage validated against the pinned change — missing, empty or short ledgers cannot approve", () => {
  const expectedCoverage = {
    baseSha: "aaaa",
    headSha: "bbbb",
    files: [
      { path: "tests/test_dealer_quest_real.py", headLines: 537 },
      { path: "core/node-enrol.sh", headLines: 3011 },
    ],
  };
  const parse = (body: unknown) =>
    parseReviewerResult(`\`\`\`json\n${JSON.stringify(body)}\n\`\`\``, { expectedCoverage });

  // No ledger at all on a large pinned change: cannot approve, and the
  // gap names the first required path's full range.
  const missing = parse({ ...valid, verdict: "approved" });
  assert.equal(missing?.verdict, "changes_requested");
  assert.deepEqual(missing?.findings, []);
  assert.match(missing?.acceptanceCriteriaAssessment ?? "", /tests\/test_dealer_quest_real\.py/);
  assert.match(missing?.acceptanceCriteriaAssessment ?? "", /1-537/);

  // complete:true with an empty file list proves nothing.
  const empty = parse({
    ...valid,
    verdict: "approved",
    coverage: { baseSha: "aaaa", headSha: "bbbb", complete: true, files: [], gaps: [] },
  });
  assert.equal(empty?.verdict, "changes_requested");
  assert.match(empty?.acceptanceCriteriaAssessment ?? "", /tests\/test_dealer_quest_real\.py/);

  // complete:true claiming only the pre-truncation range (1-260 of 537)
  // with gaps omitted: validated against the pinned change, the omitted
  // tail 261-537 is the named gap — a truncated read never counts as
  // full-file coverage.
  const short = parse({
    ...valid,
    verdict: "approved",
    coverage: {
      baseSha: "aaaa",
      headSha: "bbbb",
      complete: true,
      files: [
        { path: "tests/test_dealer_quest_real.py", ranges: [{ start: 1, end: 260 }] },
        { path: "core/node-enrol.sh", ranges: [{ start: 1, end: 3011 }] },
      ],
      gaps: [],
    },
  });
  assert.equal(short?.verdict, "changes_requested");
  assert.deepEqual(short?.findings, []);
  assert.match(short?.acceptanceCriteriaAssessment ?? "", /coverage gap: tests\/test_dealer_quest_real\.py lines 261-537/);

  // A ledger for a different base is invalidated too.
  const wrongBase = parse({
    ...valid,
    verdict: "approved",
    coverage: {
      baseSha: "zzzz",
      headSha: "bbbb",
      complete: true,
      files: [
        { path: "tests/test_dealer_quest_real.py", ranges: [{ start: 1, end: 537 }] },
        { path: "core/node-enrol.sh", ranges: [{ start: 1, end: 3011 }] },
      ],
      gaps: [],
    },
  });
  assert.equal(wrongBase?.verdict, "changes_requested");
  assert.match(wrongBase?.acceptanceCriteriaAssessment ?? "", /base zzzz/);
});

test("NOT-1779 repair: a deleted path's ledger side must match the required base side — omitted or head side cannot approve", () => {
  const expectedCoverage = {
    baseSha: "aaaa",
    headSha: "bbbb",
    files: [{ path: "core/deleted.sh", headLines: 3011, side: "base" as const, deleted: true }],
  };
  const parse = (entry: unknown) =>
    parseReviewerResult(
      `\`\`\`json\n${JSON.stringify({
        ...valid,
        verdict: "approved",
        findings: [{ fingerprint: "nit", severity: "non_blocking", title: "Nit", rationale: "style" }],
        coverage: { baseSha: "aaaa", headSha: "bbbb", complete: true, files: [entry], gaps: [] },
      })}\n\`\`\``,
      { expectedCoverage }
    );

  // The defect: full claimed ranges with NO side field passed as base
  // coverage, because side was optional and only an explicit "head" was rejected.
  for (const entry of [
    { path: "core/deleted.sh", ranges: [{ start: 1, end: 3011 }] },
    { path: "core/deleted.sh", ranges: [{ start: 1, end: 3011 }], side: "head" },
  ]) {
    const result = parse(entry);
    assert.equal(result?.verdict, "changes_requested", JSON.stringify(entry));
    assert.deepEqual(result?.findings, []);
    assert.match(result?.acceptanceCriteriaAssessment ?? "", /coverage gap: core\/deleted\.sh lines 1-3011/);
    assert.match(result?.acceptanceCriteriaAssessment ?? "", /base/);
  }

  // Explicit bounded base-side coverage for the deleted path passes.
  const baseCovered = parse({ path: "core/deleted.sh", ranges: [{ start: 1, end: 3011 }], side: "base" });
  assert.equal(baseCovered?.verdict, "approved");
  assert.equal(incompleteReviewReason(baseCovered!, expectedCoverage), undefined);
});

test("NOT-1779: complete coverage for the pinned change retains a tail finding through parse (complete verdict, finding at line 537)", () => {
  const expectedCoverage = {
    baseSha: "aaaa",
    headSha: "bbbb",
    files: [
      { path: "tests/test_dealer_quest_real.py", headLines: 537 },
      { path: "core/node-enrol.sh", headLines: 3011 },
    ],
  };
  const coverage = {
    baseSha: "aaaa",
    headSha: "bbbb",
    complete: true,
    files: [
      { path: "tests/test_dealer_quest_real.py", ranges: [{ start: 1, end: 200 }, { start: 201, end: 537 }] },
      { path: "core/node-enrol.sh", ranges: [{ start: 1, end: 3011 }] },
    ],
    gaps: [],
  };
  const finding = {
    fingerprint: "tail-finding",
    severity: "blocking" as const,
    title: "Tail defect",
    rationale: "Found only by reading past the old 260-line truncation point.",
    file: "tests/test_dealer_quest_real.py",
    line: 537,
  };
  const blocked = parseReviewerResult(
    `\`\`\`json\n${JSON.stringify({ ...valid, verdict: "approved", findings: [finding], coverage })}\n\`\`\``,
    { expectedCoverage }
  );
  // Complete coverage: not an incomplete review — the blocking tail
  // finding is retained and routes to changes_requested on its merits.
  assert.equal(blocked?.verdict, "changes_requested");
  assert.equal(blocked?.findings[0]?.fingerprint, "tail-finding");
  assert.equal(blocked?.findings[0]?.line, 537);
  assert.equal(incompleteReviewReason(blocked!, expectedCoverage), undefined);

  const approved = parseReviewerResult(
    `\`\`\`json\n${JSON.stringify({ ...valid, verdict: "approved", findings: [{ ...finding, severity: "non_blocking" }], coverage })}\n\`\`\``,
    { expectedCoverage }
  );
  assert.equal(approved?.verdict, "approved");
  assert.equal(approved?.findings[0]?.line, 537);
});

test("Runner uses the last object in the assistant response and ignores tools and users", () => {
  const fence = "`".repeat(5);
  const text = [JSON.stringify({ ...valid, headSha: "old" }), fence, JSON.stringify(valid), fence].join("\n");
  const records = [
    { kind: "message", text },
    { kind: "result", text: "" },
    { kind: "tool", text: JSON.stringify({ ...valid, headSha: "tool" }) },
    { kind: "message", role: "user", text: JSON.stringify({ ...valid, headSha: "user" }) },
  ];
  assert.deepEqual(parseReviewerResult(records.map(r => JSON.stringify(r)).join("\n")), valid);
  assert.equal(parseReviewerResult(JSON.stringify(records[2])), null);
});
