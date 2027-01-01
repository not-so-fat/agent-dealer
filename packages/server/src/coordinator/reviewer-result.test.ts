// packages/server/src/coordinator/reviewer-result.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveFrozenBlockersFromReviews,
  demoteUnsupportedBlockingFindings,
  parseReviewerResult,
  validateFrozenReview,
  type BlockingBasisContext,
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

const AGENT_CRITERION = "Fixture tests replay the NOT-1921 shape and pass";
const OPERATOR_CRITERION = "Operator records the live Sessions result";
const NOT1939_CONTEXT: BlockingBasisContext = {
  agentCriteria: [AGENT_CRITERION],
  operatorCriteria: [OPERATOR_CRITERION],
  ciCriteria: [],
  visualReviewRequired: false,
  redFirstGate: true,
};

const screenshotFinding = {
  fingerprint: "real-orca-sessions-visual-evidence-pending",
  severity: "blocking" as const,
  title: "Real rendered Orca Sessions screenshots required",
  rationale: "Provide real rendered screenshots of the Sessions screen; synthetic pages do not count.",
};

function not1939Result(findings: unknown[], verdict = "changes_requested") {
  return {
    verdict,
    baseSha: "b",
    headSha: "h",
    acceptanceCriteriaAssessment: "fixture criterion assessed",
    evidenceAssessment: "visual QA: not run",
    findings,
    risks: [],
  } as Parameters<typeof deriveFrozenBlockersFromReviews>[0][number]["result"];
}

test("NOT-1939: a first-pass screenshot-evidence blocker is not frozen when visual review is not required", () => {
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: not1939Result([screenshotFinding]) }],
    NOT1939_CONTEXT
  );
  assert.deepEqual(frozen.blockers, []);
  const demoted = demoteUnsupportedBlockingFindings(not1939Result([screenshotFinding]) as never, NOT1939_CONTEXT);
  assert.equal(demoted.findings[0]?.severity, "non_blocking");
  assert.equal(demoted.verdict, "approved");
});

test("NOT-1939: a bogus mandatory_gate screenshot request is advisory in validateFrozenReview", () => {
  const frozen = [{
    fingerprint: "a-blocker", severity: "blocking" as const, title: "A", rationale: "broken",
    firstHeadSha: "h", firstRound: 1,
  }];
  const result = {
    ...not1939Result([{
      ...screenshotFinding,
      basis: "mandatory_gate",
      contractGate: "real rendered Orca screenshots",
    }]),
    frozenDispositions: [{ fingerprint: "a-blocker", disposition: "resolved", evidence: "fixed" }],
  } as Parameters<typeof validateFrozenReview>[0];
  const validation = validateFrozenReview(result, frozen, {}, NOT1939_CONTEXT);
  assert.equal(validation.valid, true);
  assert.deepEqual(validation.unsupportedBlockingFingerprints, []);
  assert.ok(validation.advisoryFingerprints.includes(screenshotFinding.fingerprint));
});

test("NOT-1939: an evidence request behind an [operator] criterion is advisory", () => {
  const frozen = [{
    fingerprint: "a-blocker", severity: "blocking" as const, title: "A", rationale: "broken",
    firstHeadSha: "h", firstRound: 1,
  }];
  const result = {
    ...not1939Result([{
      fingerprint: "operator-evidence-missing",
      severity: "blocking",
      title: "Missing screenshots for operator verification",
      rationale: "Provide the screenshots so the operator result can be recorded.",
      basis: "criterion",
      criterionRef: OPERATOR_CRITERION,
    }]),
    frozenDispositions: [{ fingerprint: "a-blocker", disposition: "resolved", evidence: "fixed" }],
  } as unknown as Parameters<typeof validateFrozenReview>[0];
  const validation = validateFrozenReview(result, frozen, {}, NOT1939_CONTEXT);
  assert.equal(validation.valid, true);
  assert.ok(validation.advisoryFingerprints.includes("operator-evidence-missing"));
  assert.deepEqual(validation.legitimateBlockingFingerprints, []);
});

test("NOT-1939: a blocking finding tied to a failing frozen [agent] criterion still blocks", () => {
  const frozen = [{
    fingerprint: "a-blocker", severity: "blocking" as const, title: "A", rationale: "broken",
    firstHeadSha: "h", firstRound: 1,
  }];
  const result = {
    ...not1939Result([{
      fingerprint: "fixture-replay-missing",
      severity: "blocking",
      title: "Fixture replay test absent",
      rationale: "The named fixture test is not in the diff, so the criterion fails.",
      basis: "criterion",
      criterionRef: AGENT_CRITERION,
    }]),
    frozenDispositions: [{ fingerprint: "a-blocker", disposition: "resolved", evidence: "fixed" }],
  } as unknown as Parameters<typeof validateFrozenReview>[0];
  const validation = validateFrozenReview(result, frozen, {}, NOT1939_CONTEXT);
  assert.equal(validation.valid, true);
  assert.deepEqual(validation.legitimateBlockingFingerprints, ["fixture-replay-missing"]);
});
