// NOT-991: regression fixtures for the fixed-finding `"followUp": null` rejection.
// A four-backtick report whose fixed findings carry followUp: null (and exception:
// null) must evaluate exactly as the omitted-field report — proceed, no follow-ups
// filed — while missing/null/malformed follow_up proposals, missing validation and a
// mismatched SHA still hold, with diagnostics naming the field and no payload echo.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluateOperatorHandoff,
  extractOperatorReport,
  isRepairableOperatorReportError,
} from "./operator-round.js";
import type { OperatorCarriedFinding } from "../repository/operator-rounds.js";
import { redactSensitive } from "./operator-redact.js";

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

// ---------------------------------------------------------------------------
// NOT-1008: a malformed operator-round report re-asks once instead of holding a
// finished PR for a human. Repairable: missing/invalid disposition (NOT-1004),
// duplicate fingerprints (NOT-1005), unknown fingerprints. The re-ask decision
// carries only the payload-free validation error; a second invalid report holds
// (saying the re-ask was already tried) and a valid second report proceeds.

test("NOT-1008 NOT-1024: disposition, duplicate, unknown-fingerprint, parse and contract errors classify as repairable", () => {
  assert.equal(
    isRepairableOperatorReportError(
      "the operator-round report does not match the contract (findings[0].disposition: expected 'fixed' | 'follow_up' | 'rejected', received undefined)"
    ),
    true
  );
  assert.equal(isRepairableOperatorReportError("finding(s) classified more than once (regression-a)"), true);
  assert.equal(
    isRepairableOperatorReportError("the report classifies finding(s) the last review did not raise (made-up)"),
    true
  );
  // NOT-1024: every other payload-free contract validation failure is the same
  // resubmittable shape error — the re-ask fixes it on the pinned head.
  assert.equal(
    isRepairableOperatorReportError(
      "the operator-round report does not match the contract (findings[0].followUp: expected object, received null)"
    ),
    true
  );
  // NOT-1024 updates the NOT-1008 exclusion: invalid JSON and a missing report
  // are extraction failures the one re-ask exists to recover.
  assert.equal(isRepairableOperatorReportError("the operator-round report is not valid JSON"), true);
  assert.equal(isRepairableOperatorReportError("the operator session ended without an operator-round report"), true);
  // Semantic/genuine-hold reasons and empty errors stay non-repairable.
  assert.equal(isRepairableOperatorReportError("Operator round held: local validation failed (npm test)."), false);
  assert.equal(isRepairableOperatorReportError(""), false);
  assert.equal(isRepairableOperatorReportError(undefined), false);
  assert.equal(isRepairableOperatorReportError(null), false);
});

test("NOT-1008 NOT-1004: a fixed finding with disposition omitted re-asks once with the payload-free error, then a valid second report proceeds", () => {
  // The operator fixed the finding but left out "disposition":"fixed".
  const missingDisposition = [
    { fingerprint: "regression-a", blocking: true, rationale: "Reproduced; fixed." },
    FIXED_OMITTED[1],
  ];
  const extracted = extractOperatorReport(transcript(fixedReport(missingDisposition)));
  assert.equal(extracted.report, null);
  assert.equal(
    extracted.error,
    "the operator-round report does not match the contract (findings[0].disposition: expected 'fixed' | 'follow_up' | 'rejected', received undefined)"
  );

  // First report: re-ask (no hold, no human action), carrying the same error.
  const first = evaluate(null, { reportError: extracted.error });
  assert.equal(first.kind, "reask");
  if (first.kind === "reask") {
    assert.equal(first.error, extracted.error);
    assert.match(first.reason, /findings\[0\]\.disposition/);
  }

  // Second report still invalid (re-ask spent): holds once, saying so.
  const second = evaluate(null, { reportError: extracted.error, reportReaskAttempts: 1 });
  assert.equal(second.kind, "hold");
  if (second.kind === "hold") {
    assert.match(second.reason, /findings\[0\]\.disposition/);
    assert.match(second.reason, /re-ask for a corrected operator-round report was already tried once/);
    assert.equal(second.repairable, true);
  }

  // Second report corrected: proceeds exactly as a first valid report.
  const corrected = extractOperatorReport(transcript(fixedReport(FIXED_OMITTED)));
  assert.equal(corrected.report !== null, true, corrected.error);
  const proceeded = evaluate(corrected.report, { reportReaskAttempts: 1 });
  assert.equal(proceeded.kind, "proceed");
  if (proceeded.kind === "proceed") assert.deepEqual(proceeded.followUps, []);
});

test("NOT-1008: an invalid disposition value re-asks without echoing the payload value", () => {
  const sentinel = "SENTINEL-DISPOSITION-5c1e";
  const extracted = extractOperatorReport(
    transcript(
      fixedReport([
        { fingerprint: "regression-a", disposition: sentinel, blocking: true, rationale: "fixed" },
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
  const decision = evaluate(null, { reportError: extracted.error });
  assert.equal(decision.kind, "reask");
  if (decision.kind === "reask") assert.equal(decision.error.includes(sentinel), false);

  // A report that bypassed extraction with no disposition is the same shape failure.
  const bypassed = evaluate({
    findings: [{ fingerprint: "regression-a", blocking: true, rationale: "fixed" }, FIXED_OMITTED[1]],
    validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
    finalSha: HEAD,
    exception: null,
  });
  assert.equal(bypassed.kind, "reask");
  if (bypassed.kind === "reask") {
    assert.match(bypassed.error, /findings\[0\]\.disposition: expected one of fixed, follow_up, rejected/);
  }
});

const CARRIED_THREE: OperatorCarriedFinding[] = [
  { fingerprint: "finding-a", severity: "blocking", title: "Finding A", rationale: "A broke" },
  { fingerprint: "finding-b", severity: "non_blocking", title: "Finding B", rationale: "B polish" },
  { fingerprint: "finding-c", severity: "non_blocking", title: "Finding C", rationale: "C polish" },
];

test("NOT-1008 NOT-1005: one fingerprint repeated three times over distinct carried findings re-asks once, holds on a still-invalid second report, and proceeds on a corrected one", () => {
  const duplicated = extractOperatorReport(
    transcript(
      fixedReport([
        { fingerprint: "finding-a", disposition: "fixed", blocking: true, rationale: "Reproduced A; fixed." },
        { fingerprint: "finding-a", disposition: "follow_up", blocking: false, rationale: "B filed under A.", followUp: { title: "B", description: "b", acceptanceCriteria: "- [ ] b" } },
        { fingerprint: "finding-a", disposition: "rejected", blocking: false, rationale: "C dismissed under A." },
      ])
    )
  );
  assert.equal(duplicated.report !== null, true, duplicated.error);
  const first = evaluate(duplicated.report, { findings: CARRIED_THREE });
  assert.equal(first.kind, "reask");
  if (first.kind === "reask") {
    assert.match(first.error, /finding\(s\) classified more than once \(1 duplicated fingerprint\(s\)\)/);
    assert.equal(first.error.includes("finding-a"), false, "diagnostic must not echo report fingerprint values");
  }

  const second = evaluate(duplicated.report, { findings: CARRIED_THREE, reportReaskAttempts: 1 });
  assert.equal(second.kind, "hold");
  if (second.kind === "hold") {
    assert.match(second.reason, /classified more than once/);
    assert.match(second.reason, /already tried once/);
  }

  const correctedReport = {
    findings: [
      { fingerprint: "finding-a", disposition: "fixed", blocking: true, rationale: "Reproduced A; fixed." },
      { fingerprint: "finding-b", disposition: "follow_up", blocking: false, rationale: "B later.", followUp: { title: "B", description: "b", acceptanceCriteria: "- [ ] b" } },
      { fingerprint: "finding-c", disposition: "rejected", blocking: false, rationale: "C is not a defect." },
    ],
    validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
    finalSha: HEAD,
    exception: null,
  };
  const proceeded = evaluate(correctedReport, { findings: CARRIED_THREE, reportReaskAttempts: 1 });
  assert.equal(proceeded.kind, "proceed");
  if (proceeded.kind === "proceed") {
    assert.deepEqual(
      proceeded.followUps.map((f) => f.fingerprint),
      ["finding-b"]
    );
  }
});

test("NOT-1008: an unknown fingerprint re-asks once, holds on a still-invalid second report, and proceeds on a corrected one", () => {
  const unknown = {
    findings: [
      FIXED_OMITTED[0],
      {
        fingerprint: "made-up",
        disposition: "follow_up",
        blocking: false,
        rationale: "new idea",
        followUp: { title: "New idea", description: "Not raised.", acceptanceCriteria: "- [ ] idea done" },
      },
    ],
    validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
    finalSha: HEAD,
    exception: null,
  };
  const first = evaluate(unknown);
  assert.equal(first.kind, "reask");
  if (first.kind === "reask") {
    assert.match(first.error, /classifies finding\(s\) the last review did not raise \(1 unknown fingerprint\(s\)\)/);
    assert.equal(first.error.includes("made-up"), false, "diagnostic must not echo report fingerprint values");
  }
  const second = evaluate(unknown, { reportReaskAttempts: 1 });
  assert.equal(second.kind, "hold");
  if (second.kind === "hold") {
    assert.match(second.reason, /did not raise \(1 unknown fingerprint\(s\)\)/);
    assert.equal(second.reason.includes("made-up"), false, "hold reason must not echo report fingerprint values");
    assert.match(second.reason, /already tried once/);
  }
  const corrected = {
    ...unknown,
    findings: [FIXED_OMITTED[0], { fingerprint: "regression-b", disposition: "rejected", blocking: false, rationale: "not a defect" }],
  };
  assert.equal(evaluate(corrected, { reportReaskAttempts: 1 }).kind, "proceed");
});

// Repair round 3: duplicate/unknown diagnostics are persisted, emitted and
// carried into the re-ask prompt, so they must be value-free — arbitrary
// operator-controlled fingerprint payloads (not just secrets `redactSensitive`
// recognizes) must never appear. Counts only; carried fingerprints are
// supplied to the re-ask separately.
test("NOT-1008 repair: a duplicated sentinel fingerprint never appears in the re-ask error or the hold reason", () => {
  const sentinel = "SENTINEL-DUP-FINGERPRINT-83d2";
  const report = {
    findings: [
      { fingerprint: sentinel, disposition: "fixed", blocking: true, rationale: "a" },
      { fingerprint: sentinel, disposition: "follow_up", blocking: false, rationale: "b", followUp: { title: "B", description: "b", acceptanceCriteria: "- [ ] b" } },
      { fingerprint: sentinel, disposition: "rejected", blocking: false, rationale: "c" },
    ],
    validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
    finalSha: HEAD,
    exception: null,
  };
  const first = evaluate(report);
  assert.equal(first.kind, "reask");
  if (first.kind === "reask") {
    assert.match(first.error, /classified more than once \(1 duplicated fingerprint\(s\)\)/);
    assert.equal(first.error.includes(sentinel), false, "re-ask error must not echo the duplicated fingerprint");
    assert.equal(first.reason.includes(sentinel), false, "re-ask reason must not echo the duplicated fingerprint");
  }
  const second = evaluate(report, { reportReaskAttempts: 1 });
  assert.equal(second.kind, "hold");
  if (second.kind === "hold") {
    assert.match(second.reason, /classified more than once \(1 duplicated fingerprint\(s\)\)/);
    assert.match(second.reason, /already tried once/);
    assert.equal(second.reason.includes(sentinel), false, "hold reason must not echo the duplicated fingerprint");
  }
});

test("NOT-1008 repair: an invented sentinel fingerprint never appears in the re-ask error or the hold reason", () => {
  const sentinel = "SENTINEL-UNKNOWN-FINGERPRINT-19ac";
  const report = {
    findings: [
      FIXED_OMITTED[0],
      { fingerprint: sentinel, disposition: "rejected", blocking: false, rationale: "new idea" },
    ],
    validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
    finalSha: HEAD,
    exception: null,
  };
  const first = evaluate(report);
  assert.equal(first.kind, "reask");
  if (first.kind === "reask") {
    assert.match(first.error, /did not raise \(1 unknown fingerprint\(s\)\)/);
    assert.equal(first.error.includes(sentinel), false, "re-ask error must not echo the invented fingerprint");
    assert.equal(first.reason.includes(sentinel), false, "re-ask reason must not echo the invented fingerprint");
  }
  const second = evaluate(report, { reportReaskAttempts: 1 });
  assert.equal(second.kind, "hold");
  if (second.kind === "hold") {
    assert.match(second.reason, /did not raise \(1 unknown fingerprint\(s\)\)/);
    assert.match(second.reason, /already tried once/);
    assert.equal(second.reason.includes(sentinel), false, "hold reason must not echo the invented fingerprint");
  }
});

test("NOT-1008: genuine holds still hold immediately at zero re-asks — validation, SHA, blockers, out-of-scope fixes, omitted findings, exceptions", () => {
  const valid = {
    findings: FIXED_OMITTED,
    validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
    finalSha: HEAD,
    exception: null,
  };
  const cases: Array<[string, unknown, RegExp]> = [
    ["missing validation", { ...valid, validation: undefined }, /no local validation was recorded/],
    [
      "failed validation",
      { ...valid, validation: { commands: [{ command: "npm test", result: "fail" }], passed: false } },
      /local validation failed \(npm test\)/,
    ],
    ["SHA mismatch", { ...valid, finalSha: START }, /is not the published head/],
    [
      "unfixed blocker",
      {
        ...valid,
        findings: [
          { fingerprint: "regression-a", disposition: "follow_up", blocking: true, rationale: "later", followUp: { title: "A", description: "a", acceptanceCriteria: "- [ ] a" } },
          FIXED_OMITTED[1],
        ],
      },
      /blocking finding\(s\) not fixed/,
    ],
    [
      "out-of-scope fix",
      { ...valid, findings: [{ ...FIXED_OMITTED[0], blocking: false }, FIXED_OMITTED[1]] },
      /non-blocking finding\(s\) were changed/,
    ],
    ["omitted carried finding", { ...valid, findings: [FIXED_OMITTED[0]] }, /have no disposition/],
  ];
  for (const [label, report, pattern] of cases) {
    const decision = evaluate(report);
    assert.equal(decision.kind, "hold", label);
    if (decision.kind === "hold") assert.match(decision.reason, pattern, label);
  }

  const exception = evaluate(
    {
      findings: [],
      validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
      finalSha: HEAD,
      exception: { kind: "wrong_spec", question: "Is AC1 right?" },
    },
    { startHeadSha: HEAD }
  );
  assert.equal(exception.kind, "hold");
  if (exception.kind === "hold") assert.match(exception.reason, /stopped before any edit/);
});

const HEAD_CHANGED = "fedcba9876543210fedcba9876543210fedcba98";

test("NOT-1008: a re-ask handoff on a different verified head than the pinned first head holds, even when the report is valid and names the new head", () => {
  const validOnChangedHead = {
    findings: FIXED_OMITTED,
    validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
    finalSha: HEAD_CHANGED,
    exception: null,
  };
  // The re-ask session committed (or the branch advanced): verified head and
  // the report's finalSha agree with each other, but not with the pinned head
  // the first handoff verified. That must never proceed toward filing/merge.
  const changed = evaluate(validOnChangedHead, {
    verifiedHeadSha: HEAD_CHANGED,
    pinnedHeadSha: HEAD,
    reportReaskAttempts: 1,
  });
  assert.equal(changed.kind, "hold");
  if (changed.kind === "hold") {
    assert.match(changed.reason, /different head/);
    assert.match(changed.reason, /pinned operator-round head/);
    assert.match(changed.reason, new RegExp(HEAD_CHANGED.slice(0, 12)));
    assert.match(changed.reason, new RegExp(HEAD.slice(0, 12)));
    assert.equal(changed.repairable, undefined, "a changed head is a genuine hold, not another re-ask");
  }

  // The same valid report on the pinned head proceeds exactly as today.
  const sameHead = evaluate(
    { ...validOnChangedHead, finalSha: HEAD },
    { verifiedHeadSha: HEAD, pinnedHeadSha: HEAD, reportReaskAttempts: 1 }
  );
  assert.equal(sameHead.kind, "proceed");

  // Pin precedence: a changed head holds even when the report is also
  // repairable-malformed — it never earns a (further) re-ask off a new head.
  const malformedOnChangedHead = evaluate(null, {
    reportError:
      "the operator-round report does not match the contract (findings[0].disposition: expected 'fixed' | 'follow_up' | 'rejected', received undefined)",
    verifiedHeadSha: HEAD_CHANGED,
    pinnedHeadSha: HEAD,
    reportReaskAttempts: 0,
  });
  assert.equal(malformedOnChangedHead.kind, "hold");
  if (malformedOnChangedHead.kind === "hold") assert.match(malformedOnChangedHead.reason, /different head/);
});

// Repair round 4: a repairable fingerprint error must not preempt an independently
// detectable genuine hold. A report that duplicates a fingerprint AND failed
// validation (or names the wrong SHA, leaves a blocker unfixed, or fixes a
// non-blocker) holds immediately at zero re-asks — the re-ask is only for a
// report whose only defect is its shape.
test("NOT-1008 repair: a repairable fingerprint error never preempts a genuine validation, SHA, blocker or scope hold", () => {
  const dupFindings = [
    { fingerprint: "finding-a", disposition: "fixed", blocking: true, rationale: "Reproduced A; fixed." },
    {
      fingerprint: "finding-a",
      disposition: "follow_up",
      blocking: false,
      rationale: "B filed under A.",
      followUp: { title: "B", description: "b", acceptanceCriteria: "- [ ] b" },
    },
    { fingerprint: "finding-a", disposition: "rejected", blocking: false, rationale: "C dismissed under A." },
  ];
  const dupBase = {
    findings: dupFindings,
    validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
    finalSha: HEAD,
    exception: null,
  };
  const unknownFindings = [
    FIXED_OMITTED[0],
    { fingerprint: "made-up", disposition: "rejected", blocking: false, rationale: "new idea" },
  ];
  const cases: Array<[string, unknown, OperatorCarriedFinding[], RegExp]> = [
    [
      "duplicate + validation did not pass",
      { ...dupBase, validation: { commands: [{ command: "npm test", result: "pass" }], passed: false } },
      CARRIED_THREE,
      /local validation did not pass/,
    ],
    [
      "duplicate + failed command",
      { ...dupBase, validation: { commands: [{ command: "npm test", result: "fail" }], passed: false } },
      CARRIED_THREE,
      /local validation failed \(npm test\)/,
    ],
    ["duplicate + missing validation", { ...dupBase, validation: undefined }, CARRIED_THREE, /no local validation was recorded/],
    ["duplicate + SHA mismatch", { ...dupBase, finalSha: START }, CARRIED_THREE, /is not the published head/],
    [
      "duplicate + unfixed blocker",
      { ...dupBase, findings: [dupFindings[0], { ...dupFindings[1], blocking: true }, dupFindings[2]] },
      CARRIED_THREE,
      /blocking finding\(s\) not fixed/,
    ],
    [
      "duplicate + out-of-scope fix",
      { ...dupBase, findings: [{ ...dupFindings[0], blocking: false }, dupFindings[1], dupFindings[2]] },
      CARRIED_THREE,
      /non-blocking finding\(s\) were changed/,
    ],
    [
      "unknown + failed validation",
      {
        findings: unknownFindings,
        validation: { commands: [{ command: "npm test", result: "fail" }], passed: false },
        finalSha: HEAD,
        exception: null,
      },
      CARRIED,
      /local validation failed \(npm test\)/,
    ],
    [
      "unknown + SHA mismatch",
      {
        findings: unknownFindings,
        validation: { commands: [{ command: "npm test", result: "pass" }], passed: true },
        finalSha: START,
        exception: null,
      },
      CARRIED,
      /is not the published head/,
    ],
  ];
  for (const [label, report, findings, pattern] of cases) {
    const decision = evaluate(report, { findings });
    assert.equal(decision.kind, "hold", label);
    if (decision.kind === "hold") {
      assert.match(decision.reason, pattern, label);
      assert.equal(/already tried once/.test(decision.reason), false, `${label}: a genuine hold is not a spent re-ask`);
    }
  }
});

// ---------------------------------------------------------------------------
// NOT-1024: a valid report wrapped in prose or the wrong fence proceeds on the
// first pass; a malformed report (extraction, JSON parse or contract failure)
// spends the one NOT-1008 re-ask — shared across error types — and only a
// second failure holds.

const TICK3 = "`".repeat(3);

test("NOT-1024: prose plus a triple-backtick json fence extracts the canonical report and proceeds without a re-ask", () => {
  const canonical = extractOperatorReport(transcript(fixedReport(FIXED_OMITTED)));
  assert.equal(canonical.report !== null, true, canonical.error);
  const wrapped =
    "Fixed both regressions; targeted tests pass.\n" +
    "Visual QA: not run (headless browser unavailable in this session)\n" +
    `${TICK3}json\n${JSON.stringify(fixedReport(FIXED_OMITTED))}\n${TICK3}\n`;
  const extracted = extractOperatorReport(wrapped);
  assert.equal(extracted.report !== null, true, extracted.error);
  assert.deepEqual(extracted.report, canonical.report);
  assert.equal(evaluate(extracted.report).kind, "proceed", "a wrapped valid report needs no retry");
});

test("NOT-1024: multiple fences with the report last — four-backtick pr-description first, operator-round last", () => {
  const canonical = extractOperatorReport(transcript(fixedReport(FIXED_OMITTED)));
  assert.equal(canonical.report !== null, true, canonical.error);
  const prBody =
    "## Summary\nFixed both regressions.\n" +
    `${TICK3}json\n{"unrelated":true}\n${TICK3}\n` +
    `${TICK3}\nplain snippet\n${TICK3}\n`;
  const wrapped =
    "Markdown summary.\nVisual QA: not run (see above).\n" +
    `${FENCE}pr-description\n${prBody}${FENCE}\n` +
    `${FENCE}operator-round\n${JSON.stringify(fixedReport(FIXED_OMITTED))}\n${FENCE}\n`;
  const extracted = extractOperatorReport(wrapped);
  assert.equal(extracted.report !== null, true, extracted.error);
  assert.deepEqual(extracted.report, canonical.report);
  assert.equal(evaluate(extracted.report).kind, "proceed");
});

test("NOT-1024: report JSON as the final four-backtick pr-description fence (the NOT-1016 shape) extracts and proceeds", () => {
  const canonical = extractOperatorReport(transcript(fixedReport(FIXED_OMITTED)));
  assert.equal(canonical.report !== null, true, canonical.error);
  const wrapped =
    "Markdown summary of the fixes.\nVisual QA: not run (headless browser unavailable).\n" +
    `${FENCE}pr-description\n${JSON.stringify(fixedReport(FIXED_OMITTED))}\n${FENCE}\n`;
  const extracted = extractOperatorReport(wrapped);
  assert.equal(extracted.report !== null, true, extracted.error);
  assert.deepEqual(extracted.report, canonical.report);
  assert.equal(evaluate(extracted.report).kind, "proceed");
});

test("NOT-1024: unrelated fences never win and the last report fence beats an earlier stale one", () => {
  const stale = fixedReport(FIXED_OMITTED, { finalSha: START });
  const wrapped =
    `${FENCE}operator-round\n${JSON.stringify(stale)}\n${FENCE}\n` +
    `${TICK3}bash\ngit log -1 --format=%H\necho '${JSON.stringify(fixedReport(FIXED_NULL))}'\n${TICK3}\n` +
    `${TICK3}json\n{"unrelated":true}\n${TICK3}\n` +
    `${TICK3}json\n${JSON.stringify(fixedReport(FIXED_OMITTED))}\n${TICK3}\n`;
  const extracted = extractOperatorReport(wrapped);
  assert.equal(extracted.report !== null, true, extracted.error);
  assert.equal(extracted.report?.finalSha, HEAD, "the last report fence wins, not the stale canonical one");
  assert.equal(evaluate(extracted.report).kind, "proceed");

  // Unrelated fences after a good canonical report are ignored, not selected.
  const goodThenUnrelated =
    transcript(fixedReport(FIXED_OMITTED)) +
    `${TICK3}bash\necho '{"findings":[],"validation":{},"finalSha":"x"}'\n${TICK3}\n` +
    `${TICK3}json\n{"unrelated":true}\n${TICK3}\n`;
  const kept = extractOperatorReport(goodThenUnrelated);
  assert.equal(kept.report !== null, true, kept.error);
  assert.equal(kept.report?.finalSha, HEAD);
});

test("NOT-1024 repair: a later malformed json fence supersedes an earlier valid operator-round fence and spends the one re-ask", () => {
  const brokenJson = `{"findings":[],"validation":{"commands":[],"passed":true},"finalSha":"${HEAD}",}`;
  const wrapped =
    transcript(fixedReport(FIXED_OMITTED)) + `${TICK3}json\n${brokenJson}\n${TICK3}\n`;
  const extracted = extractOperatorReport(wrapped);
  assert.equal(extracted.report, null, "the later malformed attempt wins over the stale earlier valid report");
  assert.equal(extracted.error, "the operator-round report is not valid JSON");

  const first = evaluate(null, { reportError: extracted.error, reportReaskAttempts: 0 });
  assert.equal(first.kind, "reask");
  if (first.kind === "reask") assert.equal(first.error, extracted.error);

  const second = evaluate(null, { reportError: extracted.error, reportReaskAttempts: 1 });
  assert.equal(second.kind, "hold");
  if (second.kind === "hold") {
    assert.match(second.reason, /the operator-round report is not valid JSON/);
    assert.match(second.reason, /re-ask for a corrected operator-round report was already tried once/);
  }

  // Reverse order still holds: a valid fence after a broken one proceeds.
  const reversed =
    `${TICK3}json\n${brokenJson}\n${TICK3}\n` + transcript(fixedReport(FIXED_OMITTED));
  const revExtracted = extractOperatorReport(reversed);
  assert.equal(revExtracted.report !== null, true, revExtracted.error);
  assert.equal(revExtracted.report?.finalSha, HEAD);
  assert.equal(evaluate(revExtracted.report).kind, "proceed");

  // Same supersession for a broken report in a four-backtick pr-description
  // fence, while a Markdown pr-description after a valid report is ignored.
  const brokenPrDesc =
    transcript(fixedReport(FIXED_OMITTED)) + `${FENCE}pr-description\n${brokenJson}\n${FENCE}\n`;
  const brokenPrExtracted = extractOperatorReport(brokenPrDesc);
  assert.equal(brokenPrExtracted.report, null);
  assert.equal(brokenPrExtracted.error, "the operator-round report is not valid JSON");

  const markdownPrDesc =
    transcript(fixedReport(FIXED_OMITTED)) + `${FENCE}pr-description\n## Summary\nFixed it.\n${FENCE}\n`;
  const markdownPrExtracted = extractOperatorReport(markdownPrDesc);
  assert.equal(markdownPrExtracted.report !== null, true, markdownPrExtracted.error);
  assert.equal(markdownPrExtracted.report?.finalSha, HEAD);
});

test("NOT-1024: prose around a bare top-level object extracts the canonical report (NOT-991 normalization included); nested-only reports do not count", () => {
  const canonical = extractOperatorReport(transcript(fixedReport(FIXED_OMITTED)));
  assert.equal(canonical.report !== null, true, canonical.error);
  const wrapped =
    `Working notes {draft} and {"note":"wip"} before the result.\n` +
    `${JSON.stringify(fixedReport(FIXED_NULL))}\n` +
    `That is the report — see {appendix} for detail.`;
  const extracted = extractOperatorReport(wrapped);
  assert.equal(extracted.report !== null, true, extracted.error);
  assert.deepEqual(extracted.report, canonical.report, "bare JSON yields the same report as the canonical fence");
  assert.equal(evaluate(extracted.report).kind, "proceed", "valid bare JSON proceeds without a retry");

  const nestedOnly = `Result: {"wrapper":${JSON.stringify(fixedReport(FIXED_OMITTED))}}`;
  const nested = extractOperatorReport(nestedOnly);
  assert.equal(nested.report, null, "a report nested inside another object is not a top-level report");
  assert.equal(nested.error, "the operator session ended without an operator-round report");
});

test("NOT-1024: truly invalid JSON re-asks once payload-free; a valid correction proceeds; a second failure (any error type) holds naming that error", () => {
  const sentinel = "SENTINEL-BROKEN-1024";
  const broken = extractOperatorReport(`prose\n${FENCE}operator-round\n{"findings":"${sentinel}",\n${FENCE}\n`);
  assert.equal(broken.report, null);
  assert.equal(broken.error, "the operator-round report is not valid JSON");
  assert.equal((broken.error ?? "").includes(sentinel), false);

  // First failure at zero spent re-asks: re-ask once (persisted counter = 0 → 1
  // in the coordinator flow), carrying only the payload-free parse error.
  const first = evaluate(null, { reportError: broken.error, reportReaskAttempts: 0 });
  assert.equal(first.kind, "reask");
  if (first.kind === "reask") {
    assert.equal(first.error, broken.error);
    assert.equal(first.error.includes(sentinel), false);
  }

  // The correction lands on the pinned head with the budget now spent: proceeds.
  const corrected = extractOperatorReport(`Corrected report:\n${JSON.stringify(fixedReport(FIXED_OMITTED))}`);
  assert.equal(corrected.report !== null, true, corrected.error);
  assert.equal(evaluate(corrected.report, { reportReaskAttempts: 1 }).kind, "proceed");

  // A second invalid-JSON failure holds — second error included, prior retry noted, never a third attempt.
  const secondInvalid = evaluate(null, { reportError: broken.error, reportReaskAttempts: 1 });
  assert.equal(secondInvalid.kind, "hold");
  if (secondInvalid.kind === "hold") {
    assert.match(secondInvalid.reason, /the operator-round report is not valid JSON/);
    assert.match(secondInvalid.reason, /re-ask for a corrected operator-round report was already tried once/);
  }

  // The budget is shared across error types: invalid JSON first, a contract
  // failure second still holds at once, naming the second error.
  const contract = extractOperatorReport(
    transcript(fixedReport([{ fingerprint: "regression-a", blocking: true, rationale: "fixed" }, FIXED_OMITTED[1]]))
  );
  assert.equal(contract.report, null);
  const secondContract = evaluate(null, { reportError: contract.error, reportReaskAttempts: 1 });
  assert.equal(secondContract.kind, "hold");
  if (secondContract.kind === "hold") {
    assert.match(secondContract.reason, /findings\[0\]\.disposition/);
    assert.match(secondContract.reason, /already tried once/);
  }
});

test("NOT-1024: a malformed report in a generic json fence surfaces its contract error and re-asks; broken bare JSON and a missing report re-ask once too", () => {
  const missingDisposition = [
    { fingerprint: "regression-a", blocking: true, rationale: "Reproduced; fixed." },
    FIXED_OMITTED[1],
  ];
  const wrapped =
    "Here is the report:\n" + `${TICK3}json\n${JSON.stringify(fixedReport(missingDisposition))}\n${TICK3}\n`;
  const extracted = extractOperatorReport(wrapped);
  assert.equal(extracted.report, null);
  assert.equal(
    extracted.error,
    "the operator-round report does not match the contract (findings[0].disposition: expected 'fixed' | 'follow_up' | 'rejected', received undefined)"
  );
  assert.equal(evaluate(null, { reportError: extracted.error }).kind, "reask");

  const brokenBare = extractOperatorReport(
    `Report: {"findings":[],"validation":{"commands":[],"passed":true},"finalSha":"${HEAD}",} trailing prose`
  );
  assert.equal(brokenBare.report, null);
  assert.equal(brokenBare.error, "the operator-round report is not valid JSON");
  assert.equal(evaluate(null, { reportError: brokenBare.error }).kind, "reask");

  const missing = extractOperatorReport("All done — no structured report attached.");
  assert.equal(missing.report, null);
  assert.equal(missing.error, "the operator session ended without an operator-round report");
  assert.equal(evaluate(null, { reportError: missing.error }).kind, "reask");
  const missingSecond = evaluate(null, { reportError: missing.error, reportReaskAttempts: 1 });
  assert.equal(missingSecond.kind, "hold");
  if (missingSecond.kind === "hold") assert.match(missingSecond.reason, /already tried once/);
});

test("NOT-1024: a wrapped report with failed local validation still holds immediately — a genuine hold is never downgraded to a re-ask", () => {
  const failed = fixedReport(FIXED_OMITTED, {
    validation: { commands: [{ command: "npm test", result: "fail" }], passed: false },
  });
  const extracted = extractOperatorReport(`Summary.\n${TICK3}json\n${JSON.stringify(failed)}\n${TICK3}\n`);
  assert.equal(extracted.report !== null, true, extracted.error);
  const decision = evaluate(extracted.report);
  assert.equal(decision.kind, "hold");
  if (decision.kind === "hold") {
    assert.match(decision.reason, /local validation failed \(npm test\)/);
    assert.equal(/already tried once/.test(decision.reason), false, "an immediate hold spends no re-ask");
  }
});

// Repair round 3: schema-valid sparse reports are real report attempts. The
// schema defaults findings and makes validation/finalSha/exception optional, so
// {"findings":[]} and an exception-only object must be extracted and reach
// evaluateOperatorHandoff — which holds immediately for missing local validation
// or honors the exception — instead of being rejected as "no report" and
// spending the one repair re-ask. Unrelated JSON (no report keys) still loses.
test("NOT-1024 repair: sparse {\"findings\":[]} in json, pr-description and bare prose extracts and holds immediately for missing validation, spending no re-ask", () => {
  const sparseJson = `${TICK3}json\n{"findings":[]}\n${TICK3}\n`;
  const wrappedForms: Array<[string, string]> = [
    ["json fence", sparseJson],
    ["pr-description fence", `${FENCE}pr-description\n{"findings":[]}\n${FENCE}\n`],
    ["bare prose", `Notes first. {"findings":[]} Trailing notes.`],
  ];
  for (const [label, wrapped] of wrappedForms) {
    const extracted = extractOperatorReport(wrapped);
    assert.equal(extracted.report !== null, true, `${label}: ${extracted.error}`);
    assert.deepEqual(extracted.report?.findings, [], label);
    for (const attempts of [0, 1]) {
      const decision = evaluate(extracted.report, { reportReaskAttempts: attempts });
      assert.equal(decision.kind, "hold", `${label}: immediate hold at ${attempts} re-ask(s), never a re-ask`);
      if (decision.kind === "hold") {
        assert.match(decision.reason, /no local validation was recorded/, label);
        assert.equal(/already tried once/.test(decision.reason), false, label);
        assert.equal(decision.repairable, undefined, label);
      }
    }
  }

  // Last attempt wins: a sparse report after a valid canonical one supersedes
  // it and holds, instead of proceeding on the stale report.
  const superseded = extractOperatorReport(transcript(fixedReport(FIXED_OMITTED)) + sparseJson);
  assert.equal(superseded.report !== null, true, superseded.error);
  assert.deepEqual(superseded.report?.findings, []);
  assert.equal(evaluate(superseded.report).kind, "hold");

  // Unrelated JSON (no report keys) after a valid report still never wins.
  const unrelated = extractOperatorReport(
    transcript(fixedReport(FIXED_OMITTED)) + `${TICK3}json\n{"unrelated":true}\n${TICK3}\n`
  );
  assert.equal(unrelated.report?.finalSha, HEAD);
  assert.equal(evaluate(unrelated.report).kind, "proceed");
});

test("NOT-1024 repair: an exception-only report in json, pr-description and bare prose extracts and is honored as an exception hold", () => {
  const exceptionOnly = { exception: { kind: "wrong_spec", question: "Is AC1 right?" } };
  const wrappedForms = [
    `${TICK3}json\n${JSON.stringify(exceptionOnly)}\n${TICK3}\n`,
    `${FENCE}pr-description\n${JSON.stringify(exceptionOnly)}\n${FENCE}\n`,
    `Stopped before editing. ${JSON.stringify(exceptionOnly)}`,
  ];
  for (const wrapped of wrappedForms) {
    const extracted = extractOperatorReport(wrapped);
    assert.equal(extracted.report !== null, true, extracted.error);
    assert.deepEqual(extracted.report?.exception, exceptionOnly.exception);
    const decision = evaluate(extracted.report, { startHeadSha: HEAD });
    assert.equal(decision.kind, "hold");
    if (decision.kind === "hold") {
      assert.match(decision.reason, /stopped before any edit/);
      assert.equal(decision.question, "Is AC1 right?");
      assert.deepEqual(decision.exception, exceptionOnly.exception);
    }
  }
});

test("NOT-1024 repair: a schema-invalid sparse final attempt supersedes an earlier valid report and spends the one re-ask", () => {
  const sparseInvalid = `{"findings":"bad"}`;
  const contractError =
    "the operator-round report does not match the contract (findings: expected array, received string)";
  const wrappedForms: Array<[string, string]> = [
    ["json fence after valid canonical", transcript(fixedReport(FIXED_OMITTED)) + `${TICK3}json\n${sparseInvalid}\n${TICK3}\n`],
    [
      "pr-description fence after valid canonical",
      transcript(fixedReport(FIXED_OMITTED)) + `${FENCE}pr-description\n${sparseInvalid}\n${FENCE}\n`,
    ],
    ["bare prose after valid bare", `${JSON.stringify(fixedReport(FIXED_OMITTED))}\nFinal attempt: ${sparseInvalid}`],
    ["bare sparse-invalid alone", sparseInvalid],
  ];
  for (const [label, wrapped] of wrappedForms) {
    const extracted = extractOperatorReport(wrapped);
    assert.equal(extracted.report, null, `${label}: the final sparse attempt wins over any stale valid report`);
    assert.equal(extracted.error, contractError, label);
    const first = evaluate(null, { reportError: extracted.error, reportReaskAttempts: 0 });
    assert.equal(first.kind, "reask", label);
    if (first.kind === "reask") assert.equal(first.error, contractError, label);
    const second = evaluate(null, { reportError: extracted.error, reportReaskAttempts: 1 });
    assert.equal(second.kind, "hold", label);
    if (second.kind === "hold") {
      assert.match(second.reason, /findings: expected array, received string/, label);
      assert.match(second.reason, /re-ask for a corrected operator-round report was already tried once/, label);
    }
  }
  // A valid correction after the re-ask proceeds normally (no third-attempt path needed).
  const corrected = extractOperatorReport(transcript(fixedReport(FIXED_OMITTED)));
  assert.equal(corrected.report !== null, true, corrected.error);
  assert.equal(evaluate(corrected.report, { reportReaskAttempts: 1 }).kind, "proceed");
  // Objects with no report keys are still unrelated and never supersede a valid report.
  const unrelatedAfterValid =
    transcript(fixedReport(FIXED_OMITTED)) + `${TICK3}json\n{"unrelated":true}\n${TICK3}\n`;
  const kept = extractOperatorReport(unrelatedAfterValid);
  assert.equal(kept.report?.finalSha, HEAD);
  assert.equal(evaluate(kept.report).kind, "proceed");
});

test("NOT-1024 repair: a malformed sparse attempt re-asks once as invalid JSON, then holds on the second failure", () => {
  const extracted = extractOperatorReport(`${TICK3}json\n{"findings":[],}\n${TICK3}\n`);
  assert.equal(extracted.report, null);
  assert.equal(extracted.error, "the operator-round report is not valid JSON");
  assert.equal(evaluate(null, { reportError: extracted.error, reportReaskAttempts: 0 }).kind, "reask");
  const second = evaluate(null, { reportError: extracted.error, reportReaskAttempts: 1 });
  assert.equal(second.kind, "hold");
  if (second.kind === "hold") {
    assert.match(second.reason, /the operator-round report is not valid JSON/);
    assert.match(second.reason, /re-ask for a corrected operator-round report was already tried once/);
  }
});

// 2026-12-15 false holds (NOT-1056, NOT-1062): carried fingerprints of 40+ chars were
// redacted to "[REDACTED]" before matching, so one became "unknown" and two became
// "duplicated", and the round held after its one re-ask.
test("long kebab-case fingerprints survive redaction and match the carried findings", () => {
  const longA = "incomplete-leader-evidence-still-archives";
  const longB = "missing-exact-head-connector-visual-evidence";
  assert.equal(redactSensitive(longA), longA);
  assert.equal(redactSensitive(longB), longB);
  const carried: OperatorCarriedFinding[] = [
    { fingerprint: longA, severity: "blocking", title: "A", rationale: "a" },
    { fingerprint: longB, severity: "blocking", title: "B", rationale: "b" },
  ];
  const report = fixedReport([
    { fingerprint: longA, disposition: "fixed", blocking: true, rationale: "fixed" },
    { fingerprint: longB, disposition: "fixed", blocking: true, rationale: "fixed" },
  ]);
  const extracted = extractOperatorReport(transcript(report));
  assert.equal(extracted.report !== null, true, extracted.error);
  assert.equal(evaluate(extracted.report, { findings: carried }).kind, "proceed");
});

test("secret-looking 40+ char tokens are still redacted", () => {
  for (const token of [
    "AbCdEf0123456789AbCdEf0123456789AbCdEf0123",
    "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0e1f2",
    "9f3a-81bc-77de-4a2f-9c0e-55aa-12bb-0cd1-ee99-1a2b",
    "dGhpcyBpcyBhIGxvbmcgYmFzZTY0IHNlY3JldCB0b2tlbg==",
  ]) {
    const out = redactSensitive(`value ${token} end`);
    assert.match(out, /\[REDACTED\]/, token);
    assert.equal(out.includes(token.replace(/=+$/, "")), false, token);
  }
});

// NOT-1107: a slug segment starting with a secret prefix ("skips-policy", "ghost-…")
// was cut by the prefix rule — \b matches after a hyphen and no separator was
// required after the prefix — so the carried fingerprint never matched.
test("NOT-1107: fingerprints whose segment starts with a secret prefix survive redaction and match the carried findings", () => {
  const skips = "explicit-pick-same-revision-skips-policy";
  const ghost = "adds-ghost-retry-on-failure";
  assert.equal(redactSensitive(skips), skips);
  assert.equal(redactSensitive(ghost), ghost);
  const carried: OperatorCarriedFinding[] = [
    { fingerprint: skips, severity: "blocking", title: "A", rationale: "a" },
    { fingerprint: ghost, severity: "blocking", title: "B", rationale: "b" },
  ];
  const report = fixedReport([
    { fingerprint: skips, disposition: "fixed", blocking: true, rationale: "fixed" },
    { fingerprint: ghost, disposition: "fixed", blocking: true, rationale: "fixed" },
  ]);
  const extracted = extractOperatorReport(transcript(report));
  assert.equal(extracted.report !== null, true, extracted.error);
  assert.equal(evaluate(extracted.report, { findings: carried }).kind, "proceed");

  const mixed = redactSensitive(
    "fp explicit-pick-same-revision-skips-policy key sk-ant-api03-abcdefghijklmnop and ghp_abcdefghijklmnopqrstuvwxyz123456"
  );
  assert.equal(mixed, "fp explicit-pick-same-revision-skips-policy key [REDACTED] and [REDACTED]");
  assert.equal(mixed.includes("sk-ant-api03-abcdefghijklmnop"), false, mixed);
  assert.equal(mixed.includes("ghp_abcdefghijklmnopqrstuvwxyz123456"), false, mixed);
});

// ---------------------------------------------------------------------------
// NOT-1081: before-fix reproductions (`expected_fail`) and sandbox-unavailable
// commands must not false-hold the round as `local validation failed`.

test("NOT-1081: an expected_fail reproduction paired with a passing run of the same command at the final head proceeds", () => {
  const cmd = "python -m pytest tests/test_qm_prune.py -k InstructionPrune";
  const extracted = extractOperatorReport(
    transcript(
      fixedReport(FIXED_OMITTED, {
        validation: {
          commands: [
            { command: cmd, result: "expected_fail", summary: "failed before the fix, as reproduced" },
            { command: cmd, result: "pass", summary: "passes after the fix" },
          ],
          passed: true,
        },
      })
    )
  );
  assert.equal(extracted.report !== null, true, extracted.error);
  const decision = evaluate(extracted.report);
  assert.equal(decision.kind, "proceed");
  if (decision.kind === "proceed") assert.deepEqual(decision.followUps, []);
});

// NOT-1407: a before-fix reproduction often starts with a leading setup step
// that reverts the fix (`git checkout <sha> -- <files> && <cmd>`), while the
// passing final-head run is the bare test command. Pair on the test command
// after any leading setup steps; a genuinely different test command — with or
// without a setup prefix — still holds.
test("NOT-1407: an expected_fail with a leading setup prefix pairs with the bare passing command, but a different command still holds", () => {
  const cmd = "node --test packages/server/src/coordinator/operator-round.test.ts";
  const setup = "git checkout ebd65b3 -- packages/server/src/coordinator/operator-round.ts";
  const paired = evaluate({
    findings: FIXED_OMITTED,
    validation: {
      commands: [
        { command: `${setup} && ${cmd}`, result: "expected_fail", summary: "failed before the fix, as reproduced" },
        { command: cmd, result: "pass", summary: "passes at the final head" },
      ],
      passed: true,
    },
    finalSha: HEAD,
    exception: null,
  });
  assert.equal(paired.kind, "proceed");

  const other = "node --test packages/server/src/coordinator/prompts.test.ts";
  const unpaired = evaluate({
    findings: FIXED_OMITTED,
    validation: {
      commands: [
        { command: `${setup} && ${other}`, result: "expected_fail", summary: "reproduced before the fix" },
        { command: cmd, result: "pass", summary: "a different test command passes" },
      ],
      passed: true,
    },
    finalSha: HEAD,
    exception: null,
  });
  assert.equal(unpaired.kind, "hold");
  if (unpaired.kind === "hold") {
    assert.match(unpaired.reason, /expected-fail reproduction\(s\) have no passing run of the same command/);
    assert.ok(
      unpaired.reason.includes("prompts.test.ts"),
      "hold names the unpaired test command (report redaction may mask the setup path)"
    );
  }
});

// NOT-1700: reproduction setup (a revert to a base SHA with tests at head) is
// structured `setup` metadata on the expected_fail entry, never trailing prose
// in `command`. The bare executable command pairs with the same bare passing
// command at finalSha; setup survives parsing independently of that pairing.
test("NOT-1700: an expected_fail with separate setup metadata pairs with the bare passing command at finalSha and proceeds", () => {
  const cmd = "bash tests/notes-path.sh";
  const setup = {
    baseSha: "b382e8d",
    revertedPaths: ["linux/user-profile.sh"],
    description: "linux/user-profile.sh reverted to pre-fix b382e8d, tests at head",
  };
  const extracted = extractOperatorReport(
    transcript(
      fixedReport(FIXED_OMITTED, {
        validation: {
          commands: [
            { command: cmd, result: "expected_fail", summary: "failed before the fix, as reproduced", setup },
            { command: cmd, result: "pass", summary: "passes at the final head" },
          ],
          passed: true,
        },
      })
    )
  );
  assert.equal(extracted.report !== null, true, extracted.error);
  const first = extracted.report!.validation!.commands[0] as unknown as { setup?: unknown };
  assert.deepEqual(first.setup, setup, "reproduction setup survives parsing as structured metadata");
  const decision = evaluate(extracted.report);
  assert.equal(decision.kind, "proceed");
});

test("NOT-1700: a setup-carrying expected_fail with no pass, or only a pass for another target, holds naming the unmatched command", () => {
  const cmd = "bash tests/notes-path.sh";
  const setup = {
    baseSha: "b382e8d",
    revertedPaths: ["linux/user-profile.sh"],
    description: "linux/user-profile.sh reverted to pre-fix b382e8d, tests at head",
  };
  for (const commands of [
    [{ command: cmd, result: "expected_fail", summary: "reproduced before the fix", setup }],
    [
      { command: cmd, result: "expected_fail", summary: "reproduced before the fix", setup },
      { command: "bash tests/other-target.sh", result: "pass", summary: "a different target passes" },
    ],
  ]) {
    const extracted = extractOperatorReport(
      transcript(fixedReport(FIXED_OMITTED, { validation: { commands, passed: true } }))
    );
    assert.equal(extracted.report !== null, true, extracted.error);
    const first = extracted.report!.validation!.commands[0] as unknown as { setup?: unknown };
    assert.deepEqual(first.setup, setup, "reproduction setup survives parsing as structured metadata");
    const decision = evaluate(extracted.report);
    assert.equal(decision.kind, "hold", "validation.passed alone never releases an unpaired reproduction");
    if (decision.kind === "hold") {
      assert.match(decision.reason, /expected-fail reproduction\(s\) have no passing run of the same command/);
      assert.ok(decision.reason.includes(cmd), "hold names the unmatched command");
      assert.match(decision.reason, /setup.*metadata/i);
      assert.match(decision.reason, /clean pair/i);
    }
  }
});

test("NOT-1700: setup metadata does not weaken the guards — a fail at head holds locally and a stale finalSha pass holds", () => {
  const cmd = "bash tests/notes-path.sh";
  const setup = {
    baseSha: "b382e8d",
    revertedPaths: ["linux/user-profile.sh"],
    description: "linux/user-profile.sh reverted to pre-fix b382e8d, tests at head",
  };
  // The same head command failed: a local validation hold, even with setup present.
  const failed = extractOperatorReport(
    transcript(
      fixedReport(FIXED_OMITTED, {
        validation: {
          commands: [
            { command: cmd, result: "expected_fail", summary: "before fix", setup },
            { command: cmd, result: "pass", summary: "after fix" },
            { command: cmd, result: "fail", summary: "fails at head" },
          ],
          passed: false,
        },
      })
    )
  );
  assert.equal(failed.report !== null, true, failed.error);
  const failedFirst = failed.report!.validation!.commands[0] as unknown as { setup?: unknown };
  assert.deepEqual(failedFirst.setup, setup, "reproduction setup survives parsing as structured metadata");
  const failedDecision = evaluate(failed.report);
  assert.equal(failedDecision.kind, "hold");
  if (failedDecision.kind === "hold") {
    assert.match(failedDecision.reason, /local validation failed/);
    assert.ok(failedDecision.reason.includes(cmd), "hold names the failed command");
  }

  // A paired pass pinned to a stale finalSha still holds on the finalSha guard.
  const staleSha = "89abcdef0123456789abcdef0123456789abcdef";
  const stale = extractOperatorReport(
    transcript(
      fixedReport(FIXED_OMITTED, {
        validation: {
          commands: [
            { command: cmd, result: "expected_fail", summary: "before fix", setup },
            { command: cmd, result: "pass", summary: "passes at the stale head" },
          ],
          passed: true,
        },
        finalSha: staleSha,
      })
    )
  );
  assert.equal(stale.report !== null, true, stale.error);
  const staleFirst = stale.report!.validation!.commands[0] as unknown as { setup?: unknown };
  assert.deepEqual(staleFirst.setup, setup, "reproduction setup survives parsing as structured metadata");
  const staleDecision = evaluate(stale.report);
  assert.equal(staleDecision.kind, "hold");
  if (staleDecision.kind === "hold") {
    assert.match(staleDecision.reason, /not the published head/);
    assert.ok(staleDecision.reason.includes(staleSha), "hold names the stale validated SHA");
  }
});

// NOT-1700: the exact legacy annotated form appends reproduction setup as
// trailing prose to the last shell segment, so it must never pair by stripping
// arbitrary shell text. It holds with an actionable reason naming the command
// and telling the reporter to move setup into metadata and supply a clean pair.
test("NOT-1700: the legacy annotated expected_fail holds actionably instead of pairing by stripping trailing prose", () => {
  const annotated =
    "bash tests/notes-path.sh (with linux/user-profile.sh reverted to pre-fix b382e8d, tests at head)";
  const extracted = extractOperatorReport(
    transcript(
      fixedReport(FIXED_OMITTED, {
        validation: {
          commands: [
            { command: annotated, result: "expected_fail", summary: "reproduced before the fix" },
            { command: "bash tests/notes-path.sh", result: "pass", summary: "passes at the final head" },
          ],
          passed: true,
        },
      })
    )
  );
  assert.equal(extracted.report !== null, true, extracted.error);
  const decision = evaluate(extracted.report);
  assert.equal(decision.kind, "hold", "a trailing prose annotation never pairs by arbitrary shell-text removal");
  if (decision.kind === "hold") {
    assert.ok(decision.reason.includes(annotated), "hold identifies the annotated command");
    assert.match(decision.reason, /move .*setup.* into .*`setup` metadata/i);
    assert.match(decision.reason, /clean .*pair/i);
    assert.match(decision.reason, /executable test command only/);
  }
});

test("NOT-1081: an expected_fail with no passing pair holds, naming the command", () => {
  const cmd = "python /tmp/probe_boundary.py";
  const extracted = extractOperatorReport(
    transcript(
      fixedReport(FIXED_OMITTED, {
        validation: {
          commands: [{ command: cmd, result: "expected_fail", summary: "reproduced before the fix" }],
          passed: true,
        },
      })
    )
  );
  assert.equal(extracted.report !== null, true, extracted.error);
  const decision = evaluate(extracted.report);
  assert.equal(decision.kind, "hold");
  if (decision.kind === "hold") {
    assert.match(decision.reason, /expected-fail reproduction\(s\) have no passing run/);
    assert.ok(decision.reason.includes(cmd), "hold names the unpaired command");
    assert.equal(decision.unavailable, undefined);
    assert.match(decision.question, /Resume development, or close the issue\?/);
  }
});

test("NOT-1081: an unavailable command holds for operator_verification naming the command and the head SHA", () => {
  const cmd = "npm run probe:postgres -- --pg-url disposable-instance";
  const extracted = extractOperatorReport(
    transcript(
      fixedReport(FIXED_OMITTED, {
        validation: {
          commands: [
            { command: "npm test -- operator", result: "pass", summary: "ok" },
            { command: cmd, result: "unavailable", summary: "no Postgres or psycopg in the sandbox" },
          ],
          passed: true,
        },
      })
    )
  );
  assert.equal(extracted.report !== null, true, extracted.error);
  const decision = evaluate(extracted.report);
  assert.equal(decision.kind, "hold");
  if (decision.kind === "hold") {
    assert.deepEqual(decision.unavailable, {
      commands: [{ command: cmd, summary: "no Postgres or psycopg in the sandbox" }],
      headSha: HEAD,
    });
    assert.ok(decision.question.includes(cmd), "question names the unavailable command");
    assert.ok(decision.question.includes(HEAD), "question names the head SHA");
    assert.match(decision.question, /paste the output/i);
    assert.match(decision.question, /waive/i);
    assert.doesNotMatch(decision.question, /Resume development, or close the issue\?/);
  }
});

// A sandbox-unavailable command that a `[ci]` acceptance criterion owns is
// deferred to CI (the green PR-checks gate on the final head is the proof)
// instead of opening an `operator_verification` hold; every other unavailable
// command keeps the NOT-1081 hold unchanged.
const CI_UNAVAILABLE_CMD = "bash tests/public-component-install.sh";
const CI_UNAVAILABLE_SUMMARY = "not run in this repair sandbox — CI runs it at the final head";
const CI_CRITERION =
  "- [ ] Add and run `bash tests/public-component-install.sh` on a fresh host without GitHub credentials [ci]";

function unavailableReport(commands: Array<{ command: string; summary: string }>) {
  return {
    findings: FIXED_OMITTED,
    validation: {
      commands: [
        { command: "npm test -- operator", result: "pass", summary: "ok" },
        ...commands.map((c) => ({ ...c, result: "unavailable" })),
      ],
      passed: true,
    },
    finalSha: HEAD,
    exception: null,
  };
}

test("a report whose only unavailable command matches a [ci] criterion proceeds and records it deferred to CI at the verified head", () => {
  const decision = evaluate(
    unavailableReport([{ command: CI_UNAVAILABLE_CMD, summary: CI_UNAVAILABLE_SUMMARY }]),
    { acceptanceCriteria: CI_CRITERION }
  );
  assert.equal(decision.kind, "proceed");
  if (decision.kind === "proceed") {
    assert.deepEqual(decision.followUps, []);
    assert.deepEqual(decision.deferredToCi, [
      { command: CI_UNAVAILABLE_CMD, summary: CI_UNAVAILABLE_SUMMARY, headSha: HEAD },
    ]);
  }
});

test("the same unavailable command under an [agent]/[operator] criterion, or no criterion, still holds with the unchanged reason", () => {
  const report = unavailableReport([{ command: CI_UNAVAILABLE_CMD, summary: CI_UNAVAILABLE_SUMMARY }]);
  const expectedReason =
    `Operator round held: the sandbox cannot run local validation command(s) ` +
    `${CI_UNAVAILABLE_CMD} (${CI_UNAVAILABLE_SUMMARY}) at head ${HEAD}.`;
  for (const [label, overrides] of [
    ["[agent] criterion", { acceptanceCriteria: CI_CRITERION.replace("[ci]", "[agent]") }],
    ["[operator] criterion", { acceptanceCriteria: CI_CRITERION.replace("[ci]", "[operator]") }],
    ["criterion naming another command", { acceptanceCriteria: "- [ ] Run `bash tests/other.sh` [ci]" }],
    ["no acceptance criteria", {}],
  ] as const) {
    const decision = evaluate(report, overrides);
    assert.equal(decision.kind, "hold", label);
    if (decision.kind === "hold") {
      assert.equal(decision.reason, expectedReason, label);
      assert.deepEqual(
        decision.unavailable,
        { commands: [{ command: CI_UNAVAILABLE_CMD, summary: CI_UNAVAILABLE_SUMMARY }], headSha: HEAD },
        label
      );
      assert.equal(decision.deferredToCi, undefined, label);
    }
  }
});

test("NOT-1802: a report whose only unavailable command is the browser probe holds naming the visual criterion, its viewports and the head — never the probe command", () => {
  const probe = "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --window-size=800,600 about:blank";
  const report = unavailableReport([{ command: probe, summary: "chromium binary is not installed" }]);
  const criterion =
    "- [ ] Capture screenshots of the quest board at 1440×900 and 390×844 for the tack panel [ci]";
  const decision = evaluate(report, { acceptanceCriteria: criterion });
  assert.equal(decision.kind, "hold");
  if (decision.kind === "hold") {
    assert.ok(decision.unavailable, "hold is an operator_verification hold");
    assert.equal(decision.unavailable.headSha, HEAD);
    assert.match(decision.question, /1440/);
    assert.match(decision.question, /390/);
    assert.match(decision.question, /844/);
    assert.ok(decision.question.includes(HEAD), "question names the exact head");
    assert.match(decision.question, /screenshot/i);
    assert.doesNotMatch(decision.question, /chromium --headless/);
    assert.doesNotMatch(decision.reason, /chromium --headless/);
    assert.doesNotMatch(
      decision.unavailable.commands.map((c) => c.command).join("; "),
      /chromium --headless/
    );
  }
  // Two visual [ci] criteria, one viewport each: the hold must collect
  // viewports across BOTH before falling back — never stop at the first size.
  const split = evaluate(report, {
    acceptanceCriteria: [
      "- [ ] Capture a screenshot at 1440×900 of the board [ci]",
      "- [ ] Capture a screenshot at 390×844 of the tack panel [ci]",
    ].join("\n"),
  });
  assert.equal(split.kind, "hold");
  if (split.kind === "hold") {
    assert.match(split.question, /1440x900/, "hold names the first criterion's viewport");
    assert.match(split.question, /390x844/, "hold names the second criterion's viewport");
    assert.match(split.question, /board/, "hold names the first criterion's capture target");
    assert.match(split.question, /tack panel/, "hold names the second criterion's capture target");
    assert.ok(split.question.includes(HEAD), "hold names the exact head");
    assert.doesNotMatch(split.question, /chromium --headless/);
  }
  // No visual criterion on the ticket: the default viewports are named instead.
  const fallback = evaluate(report, {});
  assert.equal(fallback.kind, "hold");
  if (fallback.kind === "hold") {
    assert.match(fallback.question, /1440x900/);
    assert.match(fallback.question, /390x800/);
    assert.ok(fallback.question.includes(HEAD));
    assert.doesNotMatch(fallback.question, /chromium --headless/);
  }
  // A real app capture that reuses the probe's output path is NOT a probe:
  // distinguished by its target (the app URL, not about:blank), it keeps the
  // ordinary unavailable-command hold naming the exact command.
  const realCapture =
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --window-size=1440,900 http://127.0.0.1:5173/board";
  const realSummary = "browser unavailable in the sandbox";
  const real = evaluate(unavailableReport([{ command: realCapture, summary: realSummary }]), {
    acceptanceCriteria: criterion,
  });
  assert.equal(real.kind, "hold");
  if (real.kind === "hold") {
    assert.equal(
      real.question,
      `Operator round held: the sandbox cannot run local validation command(s) ` +
        `${realCapture} (${realSummary}) at head ${HEAD}. ` +
        `Run each command at head ${HEAD} outside the sandbox and paste the output ` +
        `to verify, waive it with a reason, or request another repair round.`
    );
    assert.deepEqual(real.unavailable, {
      commands: [{ command: realCapture, summary: realSummary }],
      headSha: HEAD,
    });
  }
  // Same output path, real-app targets in other shapes (relative file path,
  // space-separated screenshot output, bare hostname): still NOT probes —
  // the probe is distinguished by its about:blank target alone, so each
  // keeps the ordinary hold naming the exact command.
  for (const realCapture of [
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --window-size=1440,900 dist/index.html",
    "chromium --headless --screenshot /tmp/dealer-visual-probe.png --window-size=1440,900 ./dist/index.html",
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --window-size=1440,900 example.com/board",
    // Real-app URL reusing the probe output path: never a probe, even when
    // the command also runs the about:blank probe (chained or extra target).
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --window-size=1440,900 http://localhost:5173/board",
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --window-size=1440,900 about:blank http://127.0.0.1:5173/board",
    // Target shapes with no scheme/path marks that a target-like heuristic
    // used to let through beside about:blank: a plain word, a shell
    // variable, a --url= flag value, a target before the flags, and a real
    // capture chained after the probe. Any positional other than
    // about:blank is a real target — fail closed.
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --window-size=1440,900 about:blank board",
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --window-size=1440,900 about:blank $APP_URL",
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --window-size=1440,900 --url=example.com/board about:blank",
    "chromium dist/index.html --headless --screenshot=/tmp/dealer-visual-probe.png about:blank",
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png about:blank && chromium --headless --screenshot=/tmp/dealer-visual-probe.png board",
  ]) {
    const decision = evaluate(unavailableReport([{ command: realCapture, summary: realSummary }]), {
      acceptanceCriteria: criterion,
    });
    assert.equal(decision.kind, "hold", realCapture);
    if (decision.kind === "hold") {
      assert.ok(
        decision.question.includes(realCapture),
        `ordinary hold names the exact real-capture command: ${realCapture}`
      );
      assert.deepEqual(decision.unavailable, {
        commands: [{ command: realCapture, summary: realSummary }],
        headSha: HEAD,
      });
    }
  }
  // The space-separated probe form (screenshot output as its own token,
  // about:blank target) is still the capability probe, never a hold command.
  const spacedProbe =
    "chromium --headless --screenshot /tmp/dealer-visual-probe.png --window-size=800,600 about:blank";
  const spaced = evaluate(
    unavailableReport([{ command: spacedProbe, summary: "chromium binary is not installed" }]),
    {
      acceptanceCriteria: criterion,
    }
  );
  assert.equal(spaced.kind, "hold");
  if (spaced.kind === "hold") {
    assert.match(spaced.question, /1440x900/);
    assert.doesNotMatch(spaced.question, /chromium --headless/);
    assert.doesNotMatch(spaced.question, /dealer-visual-probe/);
  }
  // Probe variants builders plausibly run stay probes: space-separated
  // numeric flag values, a redirect, an env prefix with a space-separated
  // --user-data-dir, and the quoted resolved-shell binary path.
  for (const probeVariant of [
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --window-size 800,600 about:blank",
    "chromium --headless --screenshot=/tmp/dealer-visual-probe.png --virtual-time-budget 5000 about:blank 2>/dev/null",
    "FOO=bar chromium --headless --user-data-dir /tmp/profile --screenshot=/tmp/dealer-visual-probe.png about:blank",
    "'/home/jane doe/.cache/ms-playwright/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell' --headless --no-sandbox --screenshot=/tmp/dealer-visual-probe.png --window-size=800,600 about:blank",
  ]) {
    const variant = evaluate(unavailableReport([{ command: probeVariant, summary: "chromium binary is not installed" }]), {
      acceptanceCriteria: criterion,
    });
    assert.equal(variant.kind, "hold", probeVariant);
    if (variant.kind === "hold") {
      assert.match(variant.question, /1440x900/, `probe variant holds naming viewports: ${probeVariant}`);
      assert.doesNotMatch(variant.question, /chromium --headless/);
      assert.doesNotMatch(variant.question, /dealer-visual-probe/);
      assert.ok(variant.question.includes(HEAD));
    }
  }
});

test("one CI-owned and one other unavailable command holds naming only the other command", () => {
  const otherCmd = "npm run probe:postgres -- --pg-url disposable-instance";
  const decision = evaluate(
    unavailableReport([
      { command: CI_UNAVAILABLE_CMD, summary: CI_UNAVAILABLE_SUMMARY },
      { command: otherCmd, summary: "no Postgres or psycopg in the sandbox" },
    ]),
    { acceptanceCriteria: CI_CRITERION }
  );
  assert.equal(decision.kind, "hold");
  if (decision.kind === "hold") {
    assert.equal(
      decision.reason,
      `Operator round held: the sandbox cannot run local validation command(s) ` +
        `${otherCmd} (no Postgres or psycopg in the sandbox) at head ${HEAD}.`
    );
    assert.equal(decision.reason.includes(CI_UNAVAILABLE_CMD), false, "hold reason names only the non-CI command");
    assert.deepEqual(decision.unavailable, {
      commands: [{ command: otherCmd, summary: "no Postgres or psycopg in the sandbox" }],
      headSha: HEAD,
    });
    assert.deepEqual(decision.deferredToCi, [
      { command: CI_UNAVAILABLE_CMD, summary: CI_UNAVAILABLE_SUMMARY, headSha: HEAD },
    ]);
  }
});

test("an escaped \\[ci\\] tag with the command in backticks is matched as CI-owned", () => {
  const decision = evaluate(
    unavailableReport([{ command: CI_UNAVAILABLE_CMD, summary: CI_UNAVAILABLE_SUMMARY }]),
    {
      acceptanceCriteria:
        "- [ ] Add and run `bash tests/public-component-install.sh` on a fresh host without GitHub credentials \\[ci\\]",
    }
  );
  assert.equal(decision.kind, "proceed");
  if (decision.kind === "proceed") {
    assert.deepEqual(decision.deferredToCi, [
      { command: CI_UNAVAILABLE_CMD, summary: CI_UNAVAILABLE_SUMMARY, headSha: HEAD },
    ]);
  }
});

test("a leading [ci] tag (plain or Markdown-escaped) owns the named command", () => {
  const report = unavailableReport([{ command: CI_UNAVAILABLE_CMD, summary: CI_UNAVAILABLE_SUMMARY }]);
  for (const [label, acceptanceCriteria] of [
    [
      "leading [ci]",
      "- [ ] [ci] Add and run `bash tests/public-component-install.sh` on a fresh host without GitHub credentials",
    ],
    [
      "leading escaped \\[ci\\]",
      "- [ ] \\[ci\\] Add and run `bash tests/public-component-install.sh` on a fresh host without GitHub credentials",
    ],
  ] as const) {
    const decision = evaluate(report, { acceptanceCriteria });
    assert.equal(decision.kind, "proceed", label);
    if (decision.kind === "proceed") {
      assert.deepEqual(
        decision.deferredToCi,
        [{ command: CI_UNAVAILABLE_CMD, summary: CI_UNAVAILABLE_SUMMARY, headSha: HEAD }],
        label
      );
    }
  }
});

test("a [ci] criterion naming a longer command does not own the shorter unavailable command it contains", () => {
  const report = unavailableReport([{ command: "bash tests/install.sh", summary: "no network in the sandbox" }]);
  const expectedReason =
    `Operator round held: the sandbox cannot run local validation command(s) ` +
    `bash tests/install.sh (no network in the sandbox) at head ${HEAD}.`;
  for (const [label, acceptanceCriteria] of [
    ["criterion names the .bak suffix", "- [ ] Run `bash tests/install.sh.bak` on a fresh host [ci]"],
    ["criterion name extends the command token", "- [ ] Run `bash tests/install.sh-extra` on a fresh host [ci]"],
    ["criterion prefixes the command token", "- [ ] Run `xbash tests/install.sh` on a fresh host [ci]"],
    [
      "criterion names an extra --fresh argument in backticks",
      "- [ ] Run `bash tests/install.sh --fresh` on a fresh host [ci]",
    ],
    [
      "criterion names an extra --fresh argument without backticks",
      "- [ ] Run bash tests/install.sh --fresh on a fresh host [ci]",
    ],
  ] as const) {
    const decision = evaluate(report, { acceptanceCriteria });
    assert.equal(decision.kind, "hold", label);
    if (decision.kind === "hold") {
      assert.equal(decision.reason, expectedReason, label);
      assert.deepEqual(
        decision.unavailable,
        { commands: [{ command: "bash tests/install.sh", summary: "no network in the sandbox" }], headSha: HEAD },
        label
      );
      assert.equal(decision.deferredToCi, undefined, label);
    }
  }
});

test("a [ci] criterion naming the command in unquoted prose followed by more prose owns it", () => {
  const report = unavailableReport([{ command: "bash tests/install.sh", summary: "no network in the sandbox" }]);
  for (const [label, acceptanceCriteria] of [
    ["unquoted command followed by prose", "- [ ] Run bash tests/install.sh on a fresh host [ci]"],
    [
      "unquoted command followed by prose with an escaped tag",
      "- [ ] Run bash tests/install.sh on a fresh host without GitHub credentials \\[ci\\]",
    ],
  ] as const) {
    const decision = evaluate(report, { acceptanceCriteria });
    assert.equal(decision.kind, "proceed", label);
    if (decision.kind === "proceed") {
      assert.deepEqual(
        decision.deferredToCi,
        [{ command: "bash tests/install.sh", summary: "no network in the sandbox", headSha: HEAD }],
        label
      );
    }
  }
});

test("NOT-1081: a real fail still holds as local validation failed, even alongside a paired expected_fail", () => {
  const cmd = "python -m pytest tests/test_qm_prune.py";
  const decision = evaluate({
    findings: FIXED_OMITTED,
    validation: {
      commands: [
        { command: cmd, result: "expected_fail", summary: "before fix" },
        { command: cmd, result: "pass", summary: "after fix" },
        { command: "npm test", result: "fail", summary: "1 failing" },
      ],
      passed: false,
    },
    finalSha: HEAD,
    exception: null,
  });
  assert.equal(decision.kind, "hold");
  if (decision.kind === "hold") {
    assert.match(decision.reason, /^Operator round held: local validation failed \(npm test\)\.$/);
    assert.equal(decision.unavailable, undefined);
  }
});

test("NOT-1081: an unavailable command without a summary fails the contract at validation.commands[].summary", () => {
  for (const command of [
    { command: "npm run probe:postgres", result: "unavailable" },
    { command: "npm run probe:postgres", result: "unavailable", summary: "   " },
  ]) {
    const extracted = extractOperatorReport(
      transcript(fixedReport(FIXED_OMITTED, { validation: { commands: [command], passed: true } }))
    );
    assert.equal(extracted.report, null);
    assert.match(
      extracted.error ?? "",
      /validation\.commands\[0\]\.summary: unavailable commands require a summary/
    );
    // A contract failure is the repairable shape error — it spends the one re-ask.
    assert.equal(evaluate(null, { reportError: extracted.error }).kind, "reask");
  }
});

// NOT-1080: the NOT-1068 shape — the validation object is left unclosed, so
// finalSha and exception nest inside it and the fence no longer parses. The
// nested validation object parses on its own and is report-like, but it is
// not a top-level object: recovery must refuse it and surface the repairable
// not-valid-JSON error so the one corrected-report re-ask fires, instead of
// accepting it as a sparse report and holding genuinely on missing validation.
test("NOT-1080: a fence with validation left unclosed (finalSha/exception nested) yields no report and re-asks once", () => {
  const malformed = `{
  "findings": [
    {"fingerprint":"regression-a","disposition":"fixed","blocking":true,"rationale":"Reproduced; fixed."},
    {"fingerprint":"regression-b","disposition":"fixed","blocking":true,"rationale":"Reproduced; fixed."}
  ],
  "validation": {"commands":[{"command":"npm test -- operator","result":"pass","summary":"ok"}],"passed":true,
  "finalSha":"${HEAD}",
  "exception":null
}`;
  const extracted = extractOperatorReport(
    `operator session prose\n${FENCE}operator-round\n${malformed}\n${FENCE}\n`
  );
  assert.equal(extracted.report, null, "a report built from the nested validation object must never win");
  assert.equal(extracted.error, "the operator-round report is not valid JSON");

  const decision = evaluate(null, { reportError: extracted.error, reportReaskAttempts: 0 });
  assert.equal(decision.kind, "reask");
  if (decision.kind === "reask") {
    assert.equal(decision.error, "the operator-round report is not valid JSON");
  }
});

// NOT-1080 repair: the same malformed-fence rule for arrays — a balanced valid
// report object nested inside an unclosed `[` is at JSON depth 1, not a
// top-level object. Recovery must refuse it and surface the repairable
// not-valid-JSON error so the one corrected-report re-ask fires.
test("NOT-1080 repair: a valid report nested in an unclosed array yields no report and re-asks once", () => {
  const arrayNested = `[${JSON.stringify(fixedReport(FIXED_OMITTED))}`;
  const extracted = extractOperatorReport(
    `operator session prose\n${FENCE}operator-round\n${arrayNested}\n${FENCE}\n`
  );
  assert.equal(extracted.report, null, "a report built from the array-nested object must never win");
  assert.equal(extracted.error, "the operator-round report is not valid JSON");

  const decision = evaluate(null, { reportError: extracted.error, reportReaskAttempts: 0 });
  assert.equal(decision.kind, "reask");
  if (decision.kind === "reask") {
    assert.equal(decision.error, "the operator-round report is not valid JSON");
  }
});

// NOT-1080 repair round 3: a mismatched closer must never return the scan to
// top-level. Counting both closer kinds let `[}` or `{]` "close" the wrong
// opener, so the balanced valid report after it was recovered as top-level.
// The delimiter stack ignores mismatched closers, so the report stays nested
// (or inside the malformed outer span) and recovery surfaces the repairable
// not-valid-JSON error so the one corrected-report re-ask fires.
test("NOT-1080 repair: a mismatched closer cannot expose a nested report as top-level", () => {
  const valid = JSON.stringify(fixedReport(FIXED_OMITTED));
  const malformedForms = [`[}${valid}`, `{]${valid}`, `[}${valid}]`, `{]${valid}}`];
  for (const [index, content] of malformedForms.entries()) {
    const extracted = extractOperatorReport(
      `operator session prose\n${FENCE}operator-round\n${content}\n${FENCE}\n`
    );
    assert.equal(extracted.report, null, `mismatched-closer form ${index} must yield no report built from a nested object`);
    assert.equal(extracted.error, "the operator-round report is not valid JSON", `form ${index}`);

    const decision = evaluate(null, { reportError: extracted.error, reportReaskAttempts: 0 });
    assert.equal(decision.kind, "reask", `form ${index}`);
    if (decision.kind === "reask") {
      assert.equal(decision.error, "the operator-round report is not valid JSON", `form ${index}`);
    }
  }
});

// NOT-1080 repair round 4: an unmatched prose quote before a valid top-level
// report must not hide it. String mode begins only inside a tracked JSON
// delimiter, so a `"` at depth 0 (prose punctuation) cannot suppress the
// report's opening `{`; the valid object is still recovered (NOT-1004/1008).
test("NOT-1080 repair: an unmatched prose quote before a valid top-level report does not hide it", () => {
  const canonical = extractOperatorReport(transcript(fixedReport(FIXED_OMITTED)));
  assert.equal(canonical.report !== null, true, canonical.error);
  const valid = JSON.stringify(fixedReport(FIXED_OMITTED));
  const forms: Array<[string, string]> = [
    ["operator-round fence", `prose\n${FENCE}operator-round\nIntro "note\n${valid}\n${FENCE}\n`],
    ["bare prose", `Intro "note\n${valid}`],
  ];
  for (const [label, wrapped] of forms) {
    const extracted = extractOperatorReport(wrapped);
    assert.equal(extracted.report !== null, true, `${label}: ${extracted.error}`);
    assert.deepEqual(extracted.report, canonical.report, label);
    assert.equal(evaluate(extracted.report).kind, "proceed", `${label}: a recovered valid report needs no re-ask`);
  }
});

// ---------------------------------------------------------------------------
// NOT-1081 lifecycle: finalizeOperatorRound must actually open the stored
// operator_verification action (type, response options, head-pinned evidence),
// and verified/waive must land where an otherwise successful operator round
// lands — auto-merge park when autoMerge is on, human final review when off.
// DB-backed (same harness shape as operator-verification.integration.test.ts).
process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1081-"));
const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue, getIssue, transitionIssue } = await import("../repository/issues.js");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { listArtifactsForIssueByKind } = await import("../repository/artifacts-for-issue.js");
const { listWorkflowEventsForIssue, getActiveWorkflowInstance } = await import(
  "../repository/workflow-events.js"
);
const { createOperatorRound, updateOperatorRound, getOperatorRoundForIssue } = await import(
  "../repository/operator-rounds.js"
);
const { startWorkflow, resolveHumanActionAndAdvance } = await import("./commands.js");
const { finalizeOperatorRound } = await import("./operator-round.js");
const { AUTO_MERGE_INTENT } = await import("./auto-merge.js");
const { stubManagedCloneForTests } = await import("../adapters/managed-repo.js");

before(() => {
  migrate();
  stubManagedCloneForTests("acme/app");
});
beforeEach(() => {
  getDb().exec(`
    DELETE FROM operator_follow_ups;
    DELETE FROM operator_rounds;
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM findings;
    DELETE FROM review_publications;
    DELETE FROM worker_sessions;
    DELETE FROM artifacts;
    DELETE FROM usage_events;
    DELETE FROM workflow_instances;
    DELETE FROM issues;
  `);
});

const UNAVAILABLE_CMD = "npm run probe:postgres -- --pg-url disposable-instance";

/** Files an otherwise-proceeding report with one unavailable command through finalize. */
async function holdUnavailable(autoMerge: boolean) {
  const cmd = UNAVAILABLE_CMD;
  const issueId = createIssue({
    title: "Unavailable command hold",
    description: "d",
    acceptanceCriteria: "- [ ] Probe passes",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
    autoMerge,
  }).id;
  const started = startWorkflow(issueId);
  assert.equal(started.ok, true, JSON.stringify(started));
  const instance = getActiveWorkflowInstance(issueId);
  assert.ok(instance, "expected an active workflow instance");
  transitionIssue(issueId, getIssue(issueId)!.status, { headSha: HEAD });
  const extracted = extractOperatorReport(
    transcript(
      fixedReport(FIXED_OMITTED, {
        validation: {
          commands: [
            { command: "npm test -- operator", result: "pass", summary: "ok" },
            { command: cmd, result: "unavailable", summary: "no Postgres or psycopg in the sandbox" },
          ],
          passed: true,
        },
      })
    )
  );
  assert.equal(extracted.report !== null, true, extracted.error);
  createOperatorRound({
    issueId,
    workflowInstanceId: instance.id,
    trigger: "changes_requested",
    findings: CARRIED,
    startHeadSha: START,
  });
  updateOperatorRound(issueId, {
    outcome: "filing",
    validatedHeadSha: HEAD,
    report: extracted.report,
  });
  const result = await finalizeOperatorRound(issueId);
  return { issueId, cmd, result };
}

function openAction(issueId: string, actionType: string) {
  const action = listHumanActionsForIssue(issueId).find(
    (a) => a.actionType === actionType && a.status === "open"
  );
  assert.ok(action, `expected an open ${actionType} action`);
  return action!;
}

test("NOT-1081 lifecycle: finalize opens a stored operator_verification action naming the command and head", async () => {
  const { issueId, cmd, result } = await holdUnavailable(true);
  assert.equal(result.issueStatus, "needs_human");
  assert.ok(result.humanActionId, "finalize returns the hold action id");
  const action = openAction(issueId, "operator_verification");
  assert.equal(action.id, result.humanActionId);
  assert.deepEqual(
    (JSON.parse(action.responseOptionsJson ?? "[]") as Array<{ choice: string }>).map((o) => o.choice),
    ["verified", "waive", "repair"]
  );
  assert.ok(action.question.includes(cmd), "question names the unavailable command");
  assert.ok(action.question.includes(HEAD), "question names the head SHA");
  const evidence = JSON.parse(action.evidenceJson!) as {
    operatorRound: { unavailable: { commands: unknown[]; headSha: string } };
    operatorVerification: {
      headSha: string;
      criteria: Array<{ text: string; commands: string[] }>;
      unavailable: unknown[];
    };
  };
  assert.equal(evidence.operatorVerification.headSha, HEAD);
  assert.equal(evidence.operatorVerification.criteria[0]!.text, cmd);
  assert.deepEqual(evidence.operatorVerification.unavailable, [
    { command: cmd, summary: "no Postgres or psycopg in the sandbox" },
  ]);
  assert.equal(evidence.operatorRound.unavailable.headSha, HEAD);
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.equal(getOperatorRoundForIssue(issueId)!.outcome, "needs_human");
});

test("NOT-1081 lifecycle: verified lands on human final review when autoMerge is off, merge park when on", async () => {
  for (const autoMerge of [false, true]) {
    const { issueId } = await holdUnavailable(autoMerge);
    const action = openAction(issueId, "operator_verification");
    const resolved = resolveHumanActionAndAdvance(action.id, "operator@example.com", "verified", {
      note: "ran the probe against a disposable instance: ok",
    });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    const issue = getIssue(issueId)!;
    assert.equal(issue.status, "final_review", `autoMerge=${autoMerge}`);
    const stored = listArtifactsForIssueByKind(issueId, "operator_verification");
    assert.equal(stored.length, 1, `verified result recorded (autoMerge=${autoMerge})`);
    if (!autoMerge) {
      assert.equal(resolved.ok && resolved.pendingMerge, undefined, "no merge park when autoMerge is off");
      assert.equal(issue.currentOwner, "human");
      assert.notEqual(issue.currentIntent, AUTO_MERGE_INTENT);
      assert.match(issue.currentIntent ?? "", /Awaiting final human review/);
      openAction(issueId, "final_review");
      assert.equal(getOperatorRoundForIssue(issueId)!.outcome, "final_review");
    } else {
      assert.equal(resolved.ok && resolved.pendingMerge, true, "verified still parks for merge when autoMerge is on");
      assert.equal(issue.currentOwner, "system");
      assert.equal(issue.currentIntent, AUTO_MERGE_INTENT);
      assert.equal(
        listHumanActionsForIssue(issueId).some((a) => a.actionType === "final_review" && a.status === "open"),
        false,
        "no human final-review action when autoMerge is on"
      );
    }
  }
});

test("NOT-1081 lifecycle: waive lands on human final review when autoMerge is off, merge park when on", async () => {
  for (const autoMerge of [false, true]) {
    const { issueId } = await holdUnavailable(autoMerge);
    const action = openAction(issueId, "operator_verification");
    const resolved = resolveHumanActionAndAdvance(action.id, "operator@example.com", "waive", {
      note: "accepted risk: disposable instance unavailable this week",
    });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    assert.equal(getIssue(issueId)!.status, "final_review", `autoMerge=${autoMerge}`);
    assert.ok(
      listWorkflowEventsForIssue(issueId).some((e) => e.type === "operator_verification.waived"),
      `waiver recorded (autoMerge=${autoMerge})`
    );
    if (!autoMerge) {
      assert.equal(resolved.ok && resolved.pendingMerge, undefined, "no merge park when autoMerge is off");
      assert.equal(getIssue(issueId)!.currentOwner, "human");
      openAction(issueId, "final_review");
    } else {
      assert.equal(resolved.ok && resolved.pendingMerge, true, "waive still parks for merge when autoMerge is on");
      assert.equal(getIssue(issueId)!.currentIntent, AUTO_MERGE_INTENT);
    }
  }
});

// Reduced Runner replays. Keep the original final report and trailing service
// log, omit private tool history, session IDs and duplicated assistant prose.
for (const [id, passed, commands] of [["22f54307", false, 3], ["6f39e82b", true, 6]] as const) {
  test(`Runner operator report from ${id} survives log framing`, () => {
    const raw = fs.readFileSync(new URL(`../runners/fixtures/operator-${id}.ndjson`, import.meta.url), "utf8");
    for (const transcript of [raw, raw.replaceAll("\n", "")]) {
      const { report, error } = extractOperatorReport(transcript);
      assert.ok(report, error);
      assert.equal(report.finalSha, "019045b55f39930f2e84b0a6282bcfb41c17e264");
      assert.equal(report.validation?.passed, passed);
      assert.equal(report.validation?.commands.length, commands);
    }
  });
}
