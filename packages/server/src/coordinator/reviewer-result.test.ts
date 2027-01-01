// packages/server/src/coordinator/reviewer-result.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReviewerResult } from "./reviewer-result.js";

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

// --- NOT-1939: off-criteria evidence requests are advice, never blockers ---
const NOT1939_CTX = {
  acceptanceCriteria: "- [ ] Fixture tests pass [agent]\n",
  visualReviewRequired: false,
};
const NOT1939_SCREENSHOT_FINDING = {
  fingerprint: "orca-sessions-visual-evidence-missing",
  severity: "blocking" as const,
  title: "Real rendered Orca Sessions screenshots missing",
  rationale: "Provide real rendered screenshots of the Sessions screen at desktop and mobile widths.",
};

test("NOT-1939: a first-pass visual-evidence blocker the frozen [agent] criteria do not require is not frozen", async () => {
  const mod = (await import("./reviewer-result.js")) as unknown as Record<string, unknown>;
  const derive = mod.deriveFrozenBlockersFromReviews as ((reviews: unknown[], ctx?: unknown) => { blockers: unknown[] }) | undefined;
  assert.equal(typeof derive, "function");
  const frozen = derive!([
    {
      round: 1,
      result: {
        verdict: "changes_requested", baseSha: "b", headSha: "h",
        acceptanceCriteriaAssessment: "x", evidenceAssessment: "y",
        findings: [NOT1939_SCREENSHOT_FINDING], risks: [],
      },
    },
  ], NOT1939_CTX);
  assert.deepEqual(frozen.blockers, [], "an untraced rendered-evidence request must never freeze as a blocker");
});

test("NOT-1939: a bogus mandatory_gate contractGate demotes to advisory in validateFrozenReview (no frozen set and frozen set alike)", async () => {
  const mod = (await import("./reviewer-result.js")) as unknown as Record<string, unknown>;
  const validate = mod.validateFrozenReview as ((result: unknown, frozen: unknown[], expected?: unknown, ctx?: unknown) => { valid: boolean; advisoryFingerprints: string[]; unsupportedBlockingFingerprints: string[] }) | undefined;
  assert.equal(typeof validate, "function");
  const bogusGateFinding = {
    ...NOT1939_SCREENSHOT_FINDING,
    basis: "mandatory_gate" as const,
    contractGate: "real rendered Orca screenshots",
  };
  const noFrozen = validate!({
    verdict: "changes_requested", baseSha: "b", headSha: "h",
    acceptanceCriteriaAssessment: "x", evidenceAssessment: "y",
    findings: [bogusGateFinding], risks: [],
  }, [], {}, NOT1939_CTX);
  assert.equal(noFrozen.valid, true);
  assert.deepEqual(noFrozen.advisoryFingerprints, ["orca-sessions-visual-evidence-missing"]);
  assert.deepEqual(noFrozen.unsupportedBlockingFingerprints, []);

  const withFrozen = validate!({
    verdict: "changes_requested", baseSha: "b", headSha: "h",
    acceptanceCriteriaAssessment: "x", evidenceAssessment: "y",
    frozenDispositions: [{ fingerprint: "a-blocker", disposition: "resolved", evidence: "fixed (widget.test.ts)" }],
    findings: [bogusGateFinding], risks: [],
  }, [{ fingerprint: "a-blocker", severity: "blocking", title: "A", rationale: "broken", firstHeadSha: "b", firstRound: 1 }], {}, NOT1939_CTX);
  assert.equal(withFrozen.valid, true, "the bogus-gate evidence request is advisory beside a resolved frozen set");
  assert.deepEqual(withFrozen.advisoryFingerprints, ["orca-sessions-visual-evidence-missing"]);
});

test("NOT-1939: an [operator] criterionRef demotes to advisory; a failing [agent] criterionRef still blocks and freezes", async () => {
  const mod = (await import("./reviewer-result.js")) as unknown as Record<string, unknown>;
  const demote = mod.demoteUntracedEvidenceFindings as ((result: unknown, ctx?: unknown) => { verdict: string; findings: Array<{ severity: string }> }) | undefined;
  const derive = mod.deriveFrozenBlockersFromReviews as ((reviews: unknown[], ctx?: unknown) => { blockers: Array<{ fingerprint: string }> }) | undefined;
  assert.equal(typeof demote, "function", "a demotion step exists in the verdict path");
  assert.equal(typeof derive, "function");
  const operatorCtx = {
    acceptanceCriteria: "- [ ] Operator verifies the real device flow [operator]\n",
    visualReviewRequired: false,
  };
  const operatorResult = demote!({
    verdict: "changes_requested", baseSha: "b", headSha: "h",
    acceptanceCriteriaAssessment: "x", evidenceAssessment: "y",
    findings: [{ ...NOT1939_SCREENSHOT_FINDING, criterionRef: "criterion-1" }], risks: [],
  }, operatorCtx);
  assert.equal(operatorResult.findings[0]!.severity, "non_blocking", "evidence behind an [operator] criterion is advice — the operator gate owns it");
  assert.equal(operatorResult.verdict, "approved");

  const agentResult = demote!({
    verdict: "changes_requested", baseSha: "b", headSha: "h",
    acceptanceCriteriaAssessment: "x", evidenceAssessment: "y",
    findings: [{
      fingerprint: "fixture-test-fails",
      severity: "blocking",
      title: "Fixture test fails",
      rationale: "The named fixture test still fails at this head.",
      criterionRef: "criterion-1",
    }], risks: [],
  }, NOT1939_CTX);
  assert.equal(agentResult.findings[0]!.severity, "blocking", "a finding tied to a failing frozen [agent] criterion still blocks");
  const frozen = derive!([
    {
      round: 1,
      result: {
        verdict: "changes_requested", baseSha: "b", headSha: "h",
        acceptanceCriteriaAssessment: "x", evidenceAssessment: "y",
        findings: [{
          fingerprint: "fixture-test-fails", severity: "blocking", title: "Fixture test fails",
          rationale: "The named fixture test still fails at this head.", criterionRef: "criterion-1",
        }], risks: [],
      },
    },
  ], NOT1939_CTX);
  assert.deepEqual(frozen.blockers.map((b) => b.fingerprint), ["fixture-test-fails"]);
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
