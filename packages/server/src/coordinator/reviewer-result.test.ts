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
