// packages/server/src/coordinator/reviewer-result.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blockingTraceContextForSnapshot,
  demoteUnsupportedEvidenceFindings,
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

// NOT-1939: a blocking finding that only requests evidence the frozen
// criteria do not require is advice — never frozen, never a developer round.
const NOT1939_AC = [
  "- [ ] [agent] Fixture tests pass for the widget change.",
  "- [ ] [operator] Operator verifies the real login flow.",
].join("\n");
const not1939Trace = () =>
  blockingTraceContextForSnapshot({ acceptanceCriteria: NOT1939_AC }, { visualReviewRequired: false });

function not1939Result(findings: ReviewerResult["findings"], verdict: ReviewerResult["verdict"] = "changes_requested"): ReviewerResult {
  return {
    verdict,
    baseSha: "aaaa",
    headSha: "bbbb",
    acceptanceCriteriaAssessment: "Assessed.",
    evidenceAssessment: "visual QA: not run",
    findings,
    risks: [],
  };
}

const screenshotFinding = {
  fingerprint: "orca-sessions-visual-evidence-missing",
  severity: "blocking" as const,
  title: "Real rendered Orca / Sessions screenshots required",
  rationale: "Provide rendered app screenshots proving the Sessions surface renders correctly.",
};

test("NOT-1939: a first-pass screenshot-evidence blocker tied to no frozen criterion is not frozen", () => {
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: not1939Result([screenshotFinding]) }],
    not1939Trace()
  );
  assert.deepEqual(frozen.blockers, [], "evidence the [agent] criteria do not require must not freeze");
  const demoted = demoteUnsupportedEvidenceFindings(not1939Result([screenshotFinding]), not1939Trace());
  assert.deepEqual(demoted.demotedFingerprints, ["orca-sessions-visual-evidence-missing"]);
  assert.equal(demoted.result.findings[0]?.severity, "non_blocking");
  assert.equal(demoted.result.verdict, "approved");
});

test("NOT-1939: validateFrozenReview demotes the same finding sent as mandatory_gate with a gate naming nothing real", () => {
  const frozen = [{
    fingerprint: "a-blocker",
    severity: "blocking" as const,
    title: "Widget drops input",
    rationale: "Empty input throws.",
    firstHeadSha: "aaaa",
    firstRound: 1,
  }];
  const result: ReviewerResult = {
    ...not1939Result([{
      ...screenshotFinding,
      basis: "mandatory_gate",
      contractGate: "real rendered Orca screenshots",
    }]),
    frozenDispositions: [{ fingerprint: "a-blocker", disposition: "resolved", evidence: "widget.test.ts passes" }],
  };
  const validation = validateFrozenReview(result, frozen, {}, not1939Trace());
  assert.equal(validation.valid, true, validation.reasons.join("; "));
  assert.deepEqual(validation.unsupportedBlockingFingerprints, []);
  assert.ok(validation.advisoryFingerprints.includes("orca-sessions-visual-evidence-missing"));
});

test("NOT-1939: an evidence request behind an [operator] criterion is advisory; a finding tied to a failing [agent] criterion still blocks", () => {
  const operatorEvidence = {
    fingerprint: "operator-login-screenshot-evidence-missing",
    severity: "blocking" as const,
    title: "Provide screenshot evidence for the login flow",
    rationale: "Screenshot evidence is required to prove the operator criterion.",
    criterionRef: "ac-2",
  };
  const frozenOp = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: not1939Result([operatorEvidence]) }],
    not1939Trace()
  );
  assert.deepEqual(frozenOp.blockers, [], "operator-gate evidence requests stay advisory");

  const agentDefect = {
    fingerprint: "fixture-test-failing",
    severity: "blocking" as const,
    title: "Fixture test fails for the widget change",
    rationale: "The [agent] fixture test for this criterion fails at head.",
    criterionRef: "ac-1",
  };
  const frozenAgent = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: not1939Result([agentDefect]) }],
    not1939Trace()
  );
  assert.deepEqual(frozenAgent.blockers.map((b) => b.fingerprint), ["fixture-test-failing"]);
});
