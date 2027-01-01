// packages/server/src/coordinator/reviewer-result.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveFrozenBlockersFromReviews,
  parseReviewerResult,
  validateFrozenReview,
  type ReviewerResult,
} from "./reviewer-result.js";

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

// --- NOT-1939: evidence the frozen criteria do not require is advice ---

const AGENT_CRITERION = "Fixture tests cover the widget placeholder [agent]";
const OPERATOR_CRITERION = "Operator confirms the widget in the real app [operator]";

/** NOT-1939 trace context: one frozen [agent] criterion, visual review not required. */
const TRACE_CTX = {
  criteria: [AGENT_CRITERION, OPERATOR_CRITERION],
  visualReviewRequired: false,
  redFirstGateApplies: true,
  ciGateRequired: false,
};

function not1921ScreenshotFinding(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fingerprint: "orca-sessions-visual-evidence-missing",
    severity: "blocking",
    title: "Real rendered Orca / Sessions screenshots required",
    rationale: "Attach screenshots of the running Sessions screen; fixture tests are not enough.",
    ...extra,
  };
}

function reviewResult(overrides: Record<string, unknown>): ReviewerResult {
  return {
    verdict: "changes_requested",
    baseSha: "base-sha",
    headSha: "head-sha",
    acceptanceCriteriaAssessment: "criteria assessed",
    evidenceAssessment: "evidence assessed",
    findings: [],
    risks: [],
    ...overrides,
  } as unknown as ReviewerResult;
}

test("NOT-1939: a first-review screenshot request the frozen [agent] criteria do not require is not frozen", () => {
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: reviewResult({ findings: [not1921ScreenshotFinding()] }) }],
    TRACE_CTX
  );
  assert.deepEqual(frozen.blockers, [], "an untraced visual-evidence request never freezes as a blocker");
});

test("NOT-1939: the same request sent as a bogus mandatory_gate is not frozen either", () => {
  const frozen = deriveFrozenBlockersFromReviews(
    [{
      round: 1,
      result: reviewResult({
        findings: [not1921ScreenshotFinding({ basis: "mandatory_gate", contractGate: "Orca screenshot evidence" })],
      }),
    }],
    TRACE_CTX
  );
  assert.deepEqual(frozen.blockers, [], "a contractGate naming no frozen criterion or Dealer gate cannot freeze");
});

test("NOT-1939: validateFrozenReview demotes a bogus mandatory_gate screenshot request to advisory", () => {
  const frozenA = {
    fingerprint: "a-blocker",
    severity: "blocking" as const,
    title: "Widget drops input",
    rationale: "Empty input throws",
    firstHeadSha: "first-head-sha",
    firstRound: 1,
  };
  const result = reviewResult({
    frozenDispositions: [
      { fingerprint: "a-blocker", disposition: "resolved", evidence: "placeholder renders (widget.test.ts)" },
    ],
    findings: [not1921ScreenshotFinding({ basis: "mandatory_gate", contractGate: "Orca screenshot evidence" })],
  });
  const validation = validateFrozenReview(result, [frozenA], {}, TRACE_CTX);
  assert.deepEqual(validation.unsupportedBlockingFingerprints, [], "the bogus-gate request is not an unsupported blocker");
  assert.deepEqual(validation.legitimateBlockingFingerprints, [], "the bogus-gate request is not legitimate");
  assert.ok(
    validation.advisoryFingerprints.includes("orca-sessions-visual-evidence-missing"),
    "the request stays visible as advisory"
  );
  assert.equal(validation.valid, true, "with A resolved and only advisory findings, the verdict stands");
});

test("NOT-1939: a blocking finding citing a frozen [agent] criterion still freezes and blocks", () => {
  const tied = {
    fingerprint: "widget-placeholder-not-covered",
    severity: "blocking",
    title: "Placeholder behavior untested",
    rationale: "No fixture test covers the empty-input placeholder the criterion requires.",
    criterionRef: AGENT_CRITERION,
  };
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: reviewResult({ findings: [tied] }) }],
    TRACE_CTX
  );
  assert.deepEqual(frozen.blockers.map((b) => b.fingerprint), ["widget-placeholder-not-covered"]);

  const validation = validateFrozenReview(
    reviewResult({ findings: [tied] }),
    [],
    {},
    TRACE_CTX
  );
  // With no frozen set the trace classification still records the finding as
  // blocking-capable (never advisory) — freezing above is the blocking proof.
  assert.equal(validation.advisoryFingerprints.includes("widget-placeholder-not-covered"), false);
});

test("NOT-1939: evidence behind an [operator] criterion is advisory, never frozen", () => {
  const operatorEvidence = {
    fingerprint: "real-app-operator-evidence-missing",
    severity: "blocking",
    title: "Evidence from the real running app required",
    rationale: "Show the widget working in the real app.",
    criterionRef: OPERATOR_CRITERION,
  };
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: reviewResult({ findings: [operatorEvidence] }) }],
    TRACE_CTX
  );
  assert.deepEqual(frozen.blockers, [], "the operator_verification gate owns [operator] evidence");
});
