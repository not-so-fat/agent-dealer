// packages/server/src/coordinator/reviewer-result.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveFrozenBlockersFromReviews,
  parseReviewerResult,
  validateFrozenReview,
  type BlockingTraceContext,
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

// NOT-1939: an evidence request the frozen criteria do not require is advice,
// never a frozen blocker — even in the first substantive review.
const AGENT_CRITERION = "Fixture tests replay the review-round routing shape [agent]";
const OPERATOR_CRITERION = "Operator records the live Orca Sessions result [operator]";
const TRACE: BlockingTraceContext = {
  criteria: [AGENT_CRITERION, OPERATOR_CRITERION],
  visualReviewRequired: false,
  redFirstGateApplies: false,
};
const screenshotFinding = {
  fingerprint: "real-orca-sessions-visual-evidence-pending",
  severity: "blocking" as const,
  title: "Missing rendered Orca Sessions screenshots",
  rationale: "Provide real rendered app screenshots of the Sessions screen; synthetic pages do not count as evidence.",
};
function resultWith(overrides: Record<string, unknown> = {}): ReviewerResult {
  return {
    verdict: "changes_requested",
    baseSha: "b",
    headSha: "h1",
    acceptanceCriteriaAssessment: "partial",
    evidenceAssessment: "visual QA: not run",
    findings: [],
    risks: [],
    ...overrides,
  } as ReviewerResult;
}

test("NOT-1939: deriveFrozenBlockersFromReviews never freezes an untraced screenshot-evidence request from the first review", () => {
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: resultWith({ findings: [screenshotFinding] }) }],
    TRACE
  );
  assert.deepEqual(frozen.blockers, []);
});

test("NOT-1939: a blocking finding tied to a failing frozen [agent] criterion still freezes", () => {
  const tied = {
    fingerprint: "fixture-replay-fails",
    severity: "blocking" as const,
    title: "Fixture replay fails",
    rationale: "The replayed fixture test fails: empty input throws instead of rendering.",
    criterionRef: AGENT_CRITERION,
  };
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: resultWith({ findings: [tied] }) }],
    TRACE
  );
  assert.deepEqual(frozen.blockers.map((b) => b.fingerprint), ["fixture-replay-fails"]);
});

test("NOT-1939: demoteUntracedBlockingFindings turns the only screenshot blocker advisory and approves", () => {
  // Exercised through the pre-existing validation entry point (not the new
  // demote helper) so this case fails on its assertion against pre-fix
  // code: with no frozen set, the screenshot finding must be advisory.
  const validation = validateFrozenReview(resultWith({ findings: [screenshotFinding] }), [], {}, TRACE);
  assert.equal(validation.valid, true, validation.reasons.join("; "));
  assert.deepEqual(validation.legitimateBlockingFingerprints, []);
  assert.ok(validation.advisoryFingerprints.includes(screenshotFinding.fingerprint));
});

test("NOT-1939 repair: an untraced request for live run logs (no visual words) is never frozen", () => {
  const logsFinding = {
    fingerprint: "live-orca-run-logs-missing",
    severity: "blocking" as const,
    title: "Provide live Orca run logs",
    rationale: "Provide live Orca run logs from a live Sessions run; the frozen fixture tests require none.",
  };
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: resultWith({ findings: [logsFinding] }) }],
    TRACE
  );
  assert.deepEqual(frozen.blockers, []);
  const validation = validateFrozenReview(resultWith({ findings: [logsFinding] }), [], {}, TRACE);
  assert.ok(validation.advisoryFingerprints.includes("live-orca-run-logs-missing"));
  assert.deepEqual(validation.legitimateBlockingFingerprints, []);
});

test("NOT-1939 repair round 3: a live run-output request stays advisory even when the rationale names the frozen fixture tests", () => {
  const outputFinding = {
    fingerprint: "live-orca-run-output-missing",
    severity: "blocking" as const,
    title: "Provide live Orca run output",
    rationale: "The frozen criteria are [agent] fixture tests only; provide the live Orca run output from a real Sessions run.",
  };
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: resultWith({ findings: [outputFinding] }) }],
    TRACE
  );
  assert.deepEqual(frozen.blockers, []);
  const validation = validateFrozenReview(resultWith({ findings: [outputFinding] }), [], {}, TRACE);
  assert.ok(validation.advisoryFingerprints.includes("live-orca-run-output-missing"));
  assert.deepEqual(validation.legitimateBlockingFingerprints, []);
});

test("NOT-1939 repair: a criterionRef that appends another demand to a frozen criterion traces nothing", () => {
  const appended = {
    fingerprint: "fixture-plus-screenshots",
    severity: "blocking" as const,
    title: "Fixture replay plus screenshots",
    rationale: "Provide screenshots alongside the fixture replay.",
    criterionRef: `${AGENT_CRITERION}; provide screenshots`,
  };
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: resultWith({ findings: [appended] }) }],
    TRACE
  );
  assert.deepEqual(frozen.blockers, []);
});

test("NOT-1939 repair round 4: an exact criterionRef does not trace an unrelated screenshot demand in the finding", () => {
  const unrelated = {
    fingerprint: "real-rendered-orca-screenshots",
    severity: "blocking" as const,
    title: "Provide real rendered Orca screenshots",
    rationale: "Provide real rendered app screenshots of the Sessions screen; the frozen fixture tests require none.",
    criterionRef: AGENT_CRITERION,
  };
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: resultWith({ findings: [unrelated] }) }],
    TRACE
  );
  assert.deepEqual(frozen.blockers, []);
  const validation = validateFrozenReview(resultWith({ findings: [unrelated] }), [], {}, TRACE);
  assert.equal(validation.valid, true, validation.reasons.join("; "));
  assert.deepEqual(validation.legitimateBlockingFingerprints, []);
  assert.ok(validation.advisoryFingerprints.includes("real-rendered-orca-screenshots"));
});

test("NOT-1939 repair: a mandatory_gate contractGate that appends a demand to a frozen criterion traces nothing", () => {
  const appendedGate = {
    fingerprint: "gate-plus-screenshots",
    severity: "blocking" as const,
    title: "Gate plus screenshots",
    rationale: "Provide screenshots for the gated criterion.",
    basis: "mandatory_gate" as const,
    contractGate: `${AGENT_CRITERION}; provide screenshots`,
  };
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: resultWith({ findings: [appendedGate] }) }],
    TRACE
  );
  assert.deepEqual(frozen.blockers, []);
});

test("NOT-1939 repair: a missing regression test stays blocking (repo-producible evidence is a code blocker)", () => {
  const missingTest = {
    fingerprint: "missing-regression-test",
    severity: "blocking" as const,
    title: "Missing regression test",
    rationale: "No test evidence was provided for the refresh path.",
  };
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: resultWith({ findings: [missingTest] }) }],
    TRACE
  );
  assert.deepEqual(frozen.blockers.map((b) => b.fingerprint), ["missing-regression-test"]);
});

test("NOT-1939: validateFrozenReview demotes a mandatory_gate blocker whose contractGate names no frozen criterion or Dealer gate", () => {
  const frozen = [{
    fingerprint: "a-blocker", severity: "blocking" as const, title: "A", rationale: "broken",
    firstHeadSha: "h0", firstRound: 1,
  }];
  const result = resultWith({
    headSha: "h1",
    frozenDispositions: [{ fingerprint: "a-blocker", disposition: "resolved", evidence: "fixed (widget.test.ts)" }],
    findings: [{ ...screenshotFinding, basis: "mandatory_gate", contractGate: "real rendered Orca screenshots" }],
  });
  const validation = validateFrozenReview(result, frozen, {}, TRACE);
  assert.equal(validation.valid, true, validation.reasons.join("; "));
  assert.deepEqual(validation.legitimateBlockingFingerprints, []);
  assert.deepEqual(validation.unsupportedBlockingFingerprints, []);
  assert.ok(validation.advisoryFingerprints.includes(screenshotFinding.fingerprint));
});

test("NOT-1939: validateFrozenReview demotes an evidence request behind an [operator] criterion (the operator gate owns it)", () => {
  const frozen = [{
    fingerprint: "a-blocker", severity: "blocking" as const, title: "A", rationale: "broken",
    firstHeadSha: "h0", firstRound: 1,
  }];
  const result = resultWith({
    headSha: "h1",
    frozenDispositions: [{ fingerprint: "a-blocker", disposition: "resolved", evidence: "fixed (widget.test.ts)" }],
    findings: [{
      fingerprint: "operator-evidence-missing",
      severity: "blocking",
      title: "Missing live evidence",
      rationale: "Provide the recording as evidence for the operator-verified result.",
      criterionRef: OPERATOR_CRITERION,
    }],
  });
  const validation = validateFrozenReview(result, frozen, {}, TRACE);
  assert.equal(validation.valid, true, validation.reasons.join("; "));
  assert.ok(validation.advisoryFingerprints.includes("operator-evidence-missing"));
  assert.deepEqual(validation.legitimateBlockingFingerprints, []);
});
