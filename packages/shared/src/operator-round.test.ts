// NOT-991: an operator session that emits `"followUp": null` on a fixed finding
// (copying the prompt's example shape) must parse exactly as if the field were
// omitted — while a missing, null or malformed proposal on a follow_up finding fails.
import { test } from "node:test";
import assert from "node:assert/strict";
import { OperatorRoundReport } from "./operator-round.js";

const VALIDATION = { commands: [{ command: "npm test", result: "pass" }], passed: true };

function report(findings: unknown[]) {
  return { findings, validation: VALIDATION, finalSha: "abc1234", exception: null };
}

const FIXED_NULL = [
  { fingerprint: "a", disposition: "fixed", blocking: true, rationale: "fixed a", followUp: null },
  { fingerprint: "b", disposition: "fixed", blocking: true, rationale: "fixed b", followUp: null },
];
const FIXED_OMITTED = [
  { fingerprint: "a", disposition: "fixed", blocking: true, rationale: "fixed a" },
  { fingerprint: "b", disposition: "fixed", blocking: true, rationale: "fixed b" },
];

test("NOT-991: fixed findings with followUp null parse exactly as omitted", () => {
  const parsed = OperatorRoundReport.safeParse(report(FIXED_NULL));
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  const omitted = OperatorRoundReport.parse(report(FIXED_OMITTED));
  assert.deepEqual(parsed.data, omitted);
  for (const f of parsed.data.findings) assert.equal("followUp" in f, false);
});

test("NOT-991: a null proposal on a follow_up finding still fails at findings[0].followUp", () => {
  const parsed = OperatorRoundReport.safeParse(
    report([{ fingerprint: "a", disposition: "follow_up", blocking: false, rationale: "later", followUp: null }])
  );
  assert.equal(parsed.success, false);
  if (parsed.success) return;
  assert.deepEqual(parsed.error.issues[0]?.path, ["findings", 0, "followUp"]);
});

test("NOT-991: a malformed non-null proposal on a follow_up finding still fails at the nested field", () => {
  const parsed = OperatorRoundReport.safeParse(
    report([{ fingerprint: "a", disposition: "follow_up", blocking: false, rationale: "later", followUp: { title: 42 } }])
  );
  assert.equal(parsed.success, false);
  if (parsed.success) return;
  assert.deepEqual(parsed.error.issues[0]?.path, ["findings", 0, "followUp", "title"]);
});

test("NOT-991: a valid proposal on a follow_up finding parses unchanged", () => {
  const proposal = { title: "Rename helper", description: "For clarity.", acceptanceCriteria: "- [ ] renamed" };
  const parsed = OperatorRoundReport.parse(
    report([{ fingerprint: "a", disposition: "follow_up", blocking: false, rationale: "later", followUp: proposal }])
  );
  assert.deepEqual(parsed.findings[0]?.followUp, proposal);
});

test("NOT-991: a missing proposal on a follow_up finding fails at findings[0].followUp", () => {
  const parsed = OperatorRoundReport.safeParse(
    report([{ fingerprint: "a", disposition: "follow_up", blocking: false, rationale: "later" }])
  );
  assert.equal(parsed.success, false);
  if (parsed.success) return;
  assert.deepEqual(parsed.error.issues[0]?.path, ["findings", 0, "followUp"]);
});

test("NOT-991: normalization is scoped to fixed findings — rejected with followUp null still fails", () => {
  const parsed = OperatorRoundReport.safeParse(
    report([{ fingerprint: "a", disposition: "rejected", blocking: false, rationale: "not a defect", followUp: null }])
  );
  assert.equal(parsed.success, false);
  if (parsed.success) return;
  assert.deepEqual(parsed.error.issues[0]?.path, ["findings", 0, "followUp"]);
});
