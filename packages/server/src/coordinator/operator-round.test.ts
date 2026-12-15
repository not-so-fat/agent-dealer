// NOT-991: regression fixtures for the fixed-finding `"followUp": null` rejection.
// A four-backtick report whose fixed findings carry followUp: null (and exception:
// null) must evaluate exactly as the omitted-field report — proceed, no follow-ups
// filed — while missing/null/malformed follow_up proposals, missing validation and a
// mismatched SHA still hold, with diagnostics naming the field and no payload echo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateOperatorHandoff, extractOperatorReport } from "./operator-round.js";
import type { OperatorCarriedFinding } from "../repository/operator-rounds.js";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const START = "89abcdef0123456789abcdef0123456789abcdef";

const CARRIED: OperatorCarriedFinding[] = [
  { fingerprint: "regression-a", severity: "blocking", title: "Regression A", rationale: "AC1 broke" },
  { fingerprint: "regression-b", severity: "blocking", title: "Regression B", rationale: "AC2 broke" },
];

const FENCE = "`".repeat(4);
function transcript(report: unknown): string {
  return `operator session prose\n${FENCE}operator-round\n${JSON.stringify(report)}\n${FENCE}\n`;
}

function fixedReport(findings: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    findings,
    validation: { commands: [{ command: "npm test -- operator", result: "pass", summary: "ok" }], passed: true },
    finalSha: HEAD,
    exception: null,
    ...overrides,
  };
}

const FIXED_NULL = [
  { fingerprint: "regression-a", disposition: "fixed", blocking: true, rationale: "Reproduced; fixed.", followUp: null },
  { fingerprint: "regression-b", disposition: "fixed", blocking: true, rationale: "Reproduced; fixed.", followUp: null },
];
const FIXED_OMITTED = [
  { fingerprint: "regression-a", disposition: "fixed", blocking: true, rationale: "Reproduced; fixed." },
  { fingerprint: "regression-b", disposition: "fixed", blocking: true, rationale: "Reproduced; fixed." },
];

function evaluate(report: unknown, overrides: Partial<Parameters<typeof evaluateOperatorHandoff>[0]> = {}) {
  return evaluateOperatorHandoff({
    report: report as never,
    findings: CARRIED,
    verifiedHeadSha: HEAD,
    startHeadSha: START,
    ...overrides,
  });
}

test("NOT-991: two fixed findings with followUp null proceed exactly as omitted, filing nothing", () => {
  const nulled = extractOperatorReport(transcript(fixedReport(FIXED_NULL)));
  const omitted = extractOperatorReport(transcript(fixedReport(FIXED_OMITTED)));
  assert.equal(nulled.report !== null, true, nulled.error);
  assert.deepEqual(nulled.report, omitted.report);

  const fromNull = evaluate(nulled.report);
  const fromOmitted = evaluate(omitted.report);
  assert.deepEqual(fromNull, fromOmitted);
  assert.equal(fromNull.kind, "proceed");
  if (fromNull.kind === "proceed") assert.deepEqual(fromNull.followUps, []);
});

test("NOT-991: a null proposal on a follow_up finding holds at extraction, naming findings[].followUp", () => {
  const extracted = extractOperatorReport(
    transcript(
      fixedReport([
        { fingerprint: "regression-a", disposition: "follow_up", blocking: false, rationale: "later", followUp: null },
        FIXED_OMITTED[1],
      ])
    )
  );
  assert.equal(extracted.report, null);
  assert.equal(
    extracted.error,
    "the operator-round report does not match the contract (findings[0].followUp: expected object, received null)"
  );

  // Even a report that bypassed the schema (constructed programmatically) holds.
  const decision = evaluate({
    findings: [
      { fingerprint: "regression-a", disposition: "follow_up", blocking: false, rationale: "later", followUp: null },
      FIXED_OMITTED[1],
    ],
    validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
    finalSha: HEAD,
    exception: null,
  });
  assert.equal(decision.kind, "hold");
  if (decision.kind === "hold") {
    assert.match(decision.reason, /followUp: null/);
    assert.match(decision.reason, /regression-a/);
  }
});

test("NOT-991: a malformed non-null proposal holds, naming the nested field without echoing the payload", () => {
  const sentinel = "SENTINEL-PAYLOAD-7f3a";
  const extracted = extractOperatorReport(
    transcript(
      fixedReport([
        {
          fingerprint: "regression-a",
          disposition: "follow_up",
          blocking: false,
          rationale: "later",
          followUp: { title: sentinel, description: 42, acceptanceCriteria: "- [ ] x" },
        },
        FIXED_OMITTED[1],
      ])
    )
  );
  assert.equal(extracted.report, null);
  assert.equal(
    extracted.error,
    "the operator-round report does not match the contract (findings[0].followUp.description: expected string, received number)"
  );
  assert.equal((extracted.error ?? "").includes(sentinel), false, "diagnostic must not echo report payloads");
});

test("NOT-991: schema diagnostics never echo an invalid enum value from the payload", () => {
  const sentinel = "SENTINEL-ENUM-9b1c";
  const extracted = extractOperatorReport(
    transcript(
      fixedReport([
        { fingerprint: "regression-a", disposition: sentinel, blocking: true, rationale: "fixed", followUp: null },
        FIXED_OMITTED[1],
      ])
    )
  );
  assert.equal(extracted.report, null);
  assert.equal(
    extracted.error,
    "the operator-round report does not match the contract (findings[0].disposition: expected one of fixed, follow_up, rejected)"
  );
  assert.equal((extracted.error ?? "").includes(sentinel), false);
});

test("NOT-991: invalid JSON holds without echoing the transcript payload", () => {
  const sentinel = "SENTINEL-JSON-41d0";
  const extracted = extractOperatorReport(`prose\n${FENCE}operator-round\n{"findings":"${sentinel}",\n${FENCE}\n`);
  assert.equal(extracted.report, null);
  assert.equal(extracted.error, "the operator-round report is not valid JSON");
  assert.equal((extracted.error ?? "").includes(sentinel), false);
});

test("NOT-991: missing validation and a mismatched SHA still hold after a fixed-null report", () => {
  const noValidation = extractOperatorReport(transcript(fixedReport(FIXED_NULL, { validation: undefined, finalSha: HEAD })));
  // JSON.stringify drops the undefined validation key entirely.
  assert.equal(noValidation.report !== null, true, noValidation.error);
  const heldMissing = evaluate(noValidation.report);
  assert.equal(heldMissing.kind, "hold");
  if (heldMissing.kind === "hold") assert.match(heldMissing.reason, /no local validation was recorded/);

  const stale = extractOperatorReport(transcript(fixedReport(FIXED_NULL, { finalSha: START })));
  assert.equal(stale.report !== null, true, stale.error);
  const heldStale = evaluate(stale.report);
  assert.equal(heldStale.kind, "hold");
  if (heldStale.kind === "hold") assert.match(heldStale.reason, /is not the published head/);
});

test("NOT-991: a missing proposal on a follow_up finding holds, naming findings[].followUp", () => {
  const extracted = extractOperatorReport(
    transcript(
      fixedReport([
        { fingerprint: "regression-a", disposition: "follow_up", blocking: false, rationale: "polish, later" },
        FIXED_OMITTED[1],
      ])
    )
  );
  assert.equal(extracted.report, null);
  assert.equal(
    extracted.error,
    "the operator-round report does not match the contract (findings[0].followUp: expected object, received undefined)"
  );

  // Even a report that bypassed the schema (constructed programmatically) holds.
  const decision = evaluate({
    findings: [
      { fingerprint: "regression-a", disposition: "follow_up", blocking: false, rationale: "polish, later" },
      FIXED_OMITTED[1],
    ],
    validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
    finalSha: HEAD,
    exception: null,
  });
  assert.equal(decision.kind, "hold");
  if (decision.kind === "hold") {
    assert.match(decision.reason, /no followUp proposal/);
    assert.match(decision.reason, /regression-a/);
  }
});

test("NOT-991: a valid follow_up proposal proceeds and is carried into the filing decision", () => {
  const proposal = { title: "Rename helper", description: "Clarity.", acceptanceCriteria: "- [ ] renamed" };
  const extracted = extractOperatorReport(
    transcript(
      fixedReport([
        { fingerprint: "regression-a", disposition: "follow_up", blocking: false, rationale: "later", followUp: proposal },
        FIXED_OMITTED[1],
      ])
    )
  );
  assert.equal(extracted.report !== null, true, extracted.error);
  const decision = evaluate(extracted.report);
  assert.equal(decision.kind, "proceed");
  if (decision.kind === "proceed") assert.deepEqual(decision.followUps[0]?.followUp, proposal);
});
