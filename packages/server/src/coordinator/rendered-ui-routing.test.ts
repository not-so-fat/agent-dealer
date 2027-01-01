// packages/server/src/coordinator/rendered-ui-routing.test.ts
//
// Rendered-UI developer routing: intake classifier + reassignment (with
// opt-out) and the evidence-only review switch (once per issue, never on a
// code blocker, reviewer never changed — never to Codex Dev).
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-rendered-ui-"));

const { migrate, getDb } = await import("../db/index.js");
const {
  BUILTIN_AGENT_CLAUDE_ID,
  BUILTIN_AGENT_CODEX_ID,
  BUILTIN_AGENT_CURSOR_ID,
  parseProfileSnapshot,
} = await import("@agent-dealer/shared");
const { createAgent } = await import("../repository/agents.js");
const { createIssueArtifact } = await import("../repository/artifacts.js");
const { createIssue, getIssue, setIssueDeveloperAgentId } = await import("../repository/issues.js");
const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
const { claimWorkItem, listWorkItemsForIssue } = await import("../repository/work-items.js");
const { stubManagedCloneForTests } = await import("../adapters/managed-repo.js");
const { startWorkflow, applyCompletion } = await import("./commands.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const { VISUAL_QA_RECEIPT_KIND } = await import("./visual-qa.js");
const {
  assessEvidenceOnlyReview,
  findingIsVisualEvidenceBlocker,
  intakeDeveloperRouting,
  needsRenderedUiEvidence,
  textIsVisualEvidenceBlockerText,
} = await import("./rendered-ui-routing.js");

const TEST_DECK_ID = "00000000-0000-4000-a000-000000000099";

before(() => migrate());
beforeEach(() => {
  getDb().exec("DELETE FROM work_items");
  stubManagedCloneForTests("acme/app");
});

let museAgentId: string | null = null;
function museDev(): string {
  if (!museAgentId) {
    museAgentId = createAgent({
      name: `muse-dev-${Math.random()}`,
      runtime: "muse_code",
      deckId: TEST_DECK_ID,
    }).id;
  }
  return museAgentId;
}

function newIssue(opts: {
  title?: string;
  acceptanceCriteria?: string;
  reviewerAgentId?: string;
  developerAgentId?: string;
  keepDeveloper?: boolean;
  maxReviewRounds?: number;
} = {}): string {
  return createIssue({
    title: opts.title ?? "Coordinate me",
    description: "d",
    acceptanceCriteria: opts.acceptanceCriteria ?? "It works",
    repo: "acme/app",
    developerAgentId: opts.developerAgentId ?? museDev(),
    reviewerAgentId: opts.reviewerAgentId ?? BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: opts.maxReviewRounds ?? 5,
    maxInfraAttempts: 3,
    autoMerge: false,
    source: "manual",
    ...(opts.keepDeveloper ? { keepDeveloper: true } : {}),
  }).id;
}

function switchEvents(issueId: string) {
  return listWorkflowEventsForIssue(issueId)
    .filter((e) => e.type === "issue.reassigned" && e.payloadJson)
    .map((e) => ({ event: e, payload: JSON.parse(e.payloadJson!) as Record<string, unknown> }))
    .filter((x) => typeof x.payload.developerSwitch === "string");
}

function claim(issueId: string) {
  const item = claimWorkItem(`test-${issueId}`, { leaseMs: 60_000 });
  assert.ok(item && item.issueId === issueId, "expected to lease this issue's work item");
  return item!;
}

async function complete(issueId: string, outcome: Parameters<typeof applyCompletion>[2]) {
  const item = claim(issueId);
  return { item, result: await applyCompletion(item.id, item.leaseToken!, outcome) };
}

const CLEAN_HANDOFF = {
  kind: "clean_handoff",
  branch: "issue-1",
  headSha: "abc123",
  baseSha: "base1",
  prNumber: 42,
  prUrl: "https://gh/pr/42",
} as const;

function changesRequested(opts: {
  findings: Array<{ fingerprint: string; severity: "blocking" | "non_blocking"; title: string; rationale: string; criterionRef?: string }>;
  evidenceAssessment?: string;
  // NOT-1901: a repeat review dispositions each frozen blocker; unresolved
  // requires failedBehavior (a repeated slug alone is unsupported).
  frozenDispositions?: Array<{ fingerprint: string; disposition: "resolved" | "unresolved"; evidence: string; failedBehavior?: string }>;
}) {
  return ReviewerResult.parse({
    verdict: "changes_requested",
    baseSha: "base1",
    headSha: "abc123",
    acceptanceCriteriaAssessment: "criteria judged",
    evidenceAssessment: opts.evidenceAssessment ?? "evidence ok",
    findings: opts.findings,
    ...(opts.frozenDispositions ? { frozenDispositions: opts.frozenDispositions } : {}),
    risks: [],
  });
}

function pendingDeveloperSnapshotRuntime(issueId: string): string | null {
  const pending = listWorkItemsForIssue(issueId).filter(
    (i) => i.kind === "developer" && i.status === "pending"
  );
  assert.equal(pending.length, 1, "exactly one pending developer attempt");
  const payload = JSON.parse(pending[0]!.payloadJson ?? "{}") as { profileSnapshot?: string };
  return parseProfileSnapshot(payload.profileSnapshot)?.runtime ?? null;
}

// ── Classifier ─────────────────────────────────────────────────────────────

test("needsRenderedUiEvidence: running-app screenshot/viewport/browser demands match", () => {
  const positives: Array<{ title?: string; description?: string; acceptanceCriteria?: string }> = [
    { acceptanceCriteria: "Screenshots of the running app at 375px and desktop viewports are attached" },
    { acceptanceCriteria: "Capture browser screenshots at a 390px viewport (desktop + mobile)" },
    { acceptanceCriteria: "Visual QA: verify the rendered page in a headless browser against the running app" },
    { acceptanceCriteria: "Verify at 1440x900 and 390x800 viewports in a browser" },
    { title: "Rendered UI overflows on mobile", acceptanceCriteria: "It works" },
    { description: "Users see a broken layout; attach desktop and mobile screenshots from the dev server" },
    { acceptanceCriteria: "The rendered page must show the banner at desktop width" },
    { acceptanceCriteria: "Verify the page renders correctly on mobile browsers" },
    { acceptanceCriteria: "Attach before and after screenshots of the fix" },
    { acceptanceCriteria: "Verify the mobile viewport at 390px in a browser" },
  ];
  for (const issue of positives) {
    assert.equal(needsRenderedUiEvidence(issue), true, JSON.stringify(issue));
  }
});

test("needsRenderedUiEvidence: non-UI and static/unit-only text do not match", () => {
  const negatives: Array<{ title?: string; description?: string; acceptanceCriteria?: string }> = [
    { acceptanceCriteria: "Fix the token refresh race; unit tests pass" },
    { title: "Update help text label", acceptanceCriteria: "Static copy change covered by unit tests" },
    { acceptanceCriteria: "Add a unit test for the 375px breakpoint styles" },
    { acceptanceCriteria: "No screenshots required; unit tests only" },
    { acceptanceCriteria: "Screenshots are not required for this change" },
    { description: "The component renders the empty-state label (unit test)" },
    { acceptanceCriteria: "Screenshot the static file:// build for the record" },
    { acceptanceCriteria: "Visual QA: not_required" },
    { title: "Rename internal helper", acceptanceCriteria: "Existing suites pass" },
    { acceptanceCriteria: "Snapshot tests cover the 375px layout" },
    // Incidental mentions that demand no running-app evidence (repair
    // round 2): a reporter-attached bug screenshot, an arbitrary px CSS
    // width, and browser-adjacent backend work must not reroute to Claude.
    { description: "See attached screenshot of the 500 error from the API" },
    { acceptanceCriteria: "Set the container max-width to 1200px" },
    { title: "Fix the flaky browser test in CI", acceptanceCriteria: "Browser tests pass in CI" },
    { title: "Browser crash on startup", acceptanceCriteria: "App launches without crashing" },
    { title: "Add the missing viewport meta tag", acceptanceCriteria: "Head includes the viewport meta tag" },
    { description: "The API on localhost returns 500 for invalid tokens", acceptanceCriteria: "Unit tests pass" },
  ];
  for (const issue of negatives) {
    assert.equal(needsRenderedUiEvidence(issue), false, JSON.stringify(issue));
  }
});

// ── Intake decision (pure) ─────────────────────────────────────────────────

const RENDERED_AC = "Screenshots of the running app at 375px and desktop viewports are attached";
const USABLE_MUSE = { usable: true, binary: "/opt/shell", args: [], reason: "pre-installed headless shell" };
const UNUSABLE_MUSE = { usable: false, binary: null, args: [], reason: "no headless shell installed" };

test("intakeDeveloperRouting: Muse + rendered evidence switches even with a usable static shell", () => {
  // A usable shell renders static file:// builds only; running-app evidence
  // is a different kind and Muse still cannot produce it (loopback EPERM).
  const usable = intakeDeveloperRouting({
    issue: { title: "T", description: null, acceptanceCriteria: RENDERED_AC },
    developerRuntime: "muse_code",
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    museVisualQa: USABLE_MUSE,
  });
  assert.equal(usable.switchToClaude, true);
  assert.match(usable.reason ?? "", /running app/);
  assert.match(usable.reason ?? "", /Claude Dev/);

  const unusable = intakeDeveloperRouting({
    issue: { title: "T", description: null, acceptanceCriteria: RENDERED_AC },
    developerRuntime: "muse_code",
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    museVisualQa: UNUSABLE_MUSE,
  });
  assert.equal(unusable.switchToClaude, true);
});

test("intakeDeveloperRouting: opt-out, capable runtimes, and non-rendered issues never switch", () => {
  const matched = { title: "T", description: null, acceptanceCriteria: RENDERED_AC };
  assert.equal(
    intakeDeveloperRouting({
      issue: matched,
      developerRuntime: "muse_code",
      keepDeveloper: true,
      museVisualQa: UNUSABLE_MUSE,
    }).switchToClaude,
    false,
    "keepDeveloper opts out"
  );
  for (const runtime of ["claude_code", "cursor_local", "codex_local"]) {
    assert.equal(
      intakeDeveloperRouting({ issue: matched, developerRuntime: runtime }).switchToClaude,
      false,
      `${runtime} can produce rendered evidence`
    );
  }
  assert.equal(
    intakeDeveloperRouting({
      issue: { title: "Backend fix", description: null, acceptanceCriteria: "unit tests pass" },
      developerRuntime: "muse_code",
      museVisualQa: UNUSABLE_MUSE,
    }).switchToClaude,
    false
  );
});

test("intakeDeveloperRouting: reviewer == Claude collision is noted, never substituted with Codex", () => {
  const decision = intakeDeveloperRouting({
    issue: { title: "T", description: null, acceptanceCriteria: RENDERED_AC },
    developerRuntime: "muse_code",
    reviewerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    museVisualQa: UNUSABLE_MUSE,
  });
  assert.equal(decision.switchToClaude, true);
  assert.equal(decision.developerEqualsReviewer, true);
  assert.match(decision.reason ?? "", /reviewer was kept unchanged/);
  assert.match(decision.reason ?? "", /Codex Dev was not substituted/);
});

// ── Intake at create (stored row + event) ──────────────────────────────────

test("createIssue: rendered-evidence Muse assignment is stored as Claude Dev with an event; reviewer unchanged", () => {
  const issueId = newIssue({ acceptanceCriteria: RENDERED_AC });
  const issue = getIssue(issueId)!;
  assert.equal(issue.developerAgentId, BUILTIN_AGENT_CLAUDE_ID);
  assert.equal(issue.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
  assert.notEqual(issue.reviewerAgentId, BUILTIN_AGENT_CODEX_ID);

  const events = switchEvents(issueId);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.payload.developerSwitch, "intake-rendered-ui");
  assert.equal(events[0]!.payload.fromDeveloperAgentId, museDev());
  assert.equal(events[0]!.payload.toDeveloperAgentId, BUILTIN_AGENT_CLAUDE_ID);
  assert.match(String(events[0]!.payload.reason), /rendered|running app/i);
});

test("createIssue: keepDeveloper opt-out and non-rendered issues keep the requested Muse developer", () => {
  const optedOut = getIssue(newIssue({ acceptanceCriteria: RENDERED_AC, keepDeveloper: true }))!;
  assert.equal(optedOut.developerAgentId, museDev());
  assert.equal(switchEvents(optedOut.id).length, 0);

  const backend = getIssue(newIssue({ acceptanceCriteria: "Fix the race; unit tests pass" }))!;
  assert.equal(backend.developerAgentId, museDev());
  assert.equal(switchEvents(backend.id).length, 0);
});

test("createIssue: incidental screenshot/px/browser mentions keep the requested Muse developer", () => {
  const issue = getIssue(
    newIssue({
      title: "Fix the flaky browser test in CI",
      acceptanceCriteria:
        "See attached screenshot of the 500 error; set the container max-width to 1200px; browser tests pass in CI",
    })
  )!;
  assert.equal(issue.developerAgentId, museDev(), "no running-app evidence demand, no reroute");
  assert.equal(issue.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
  assert.equal(switchEvents(issue.id).length, 0);
});

test("createIssue: Claude reviewer collision keeps the reviewer and notes it in the event", () => {
  const issue = getIssue(
    newIssue({ acceptanceCriteria: RENDERED_AC, reviewerAgentId: BUILTIN_AGENT_CLAUDE_ID })
  )!;
  assert.equal(issue.developerAgentId, BUILTIN_AGENT_CLAUDE_ID);
  assert.equal(issue.reviewerAgentId, BUILTIN_AGENT_CLAUDE_ID, "reviewer kept, never replaced");
  assert.notEqual(issue.reviewerAgentId, BUILTIN_AGENT_CODEX_ID);
  const events = switchEvents(issue.id);
  assert.equal(events[0]!.payload.developerEqualsReviewer, true);
});

// ── Evidence-only assessment (pure) ────────────────────────────────────────

const visualFinding = {
  fingerprint: "missing-375px-screenshots",
  severity: "blocking" as const,
  title: "Missing 375px screenshots of the running app",
  rationale: "No current-head screenshot evidence was provided.",
};
const codeFinding = {
  fingerprint: "missing-null-check",
  severity: "blocking" as const,
  title: "Missing null check in checkout totals",
  rationale: "args.total may be undefined and crashes the handler.",
};
/** Repair round 3: bare/non-visual "evidence" wordings. Missing test/CLI/
 * command-output evidence is a code blocker — it must never count as
 * missing rendered visual evidence or the evidence-only switch would fire
 * (and burn its once-per-issue allowance) on a review whose only blocker
 * is a missing test. */
const nonVisualEvidenceFindings = [
  {
    fingerprint: "missing-regression-test",
    severity: "blocking" as const,
    title: "Missing regression test",
    rationale: "No test evidence was provided for the refresh path.",
  },
  {
    fingerprint: "missing-cli-output-evidence",
    severity: "blocking" as const,
    title: "Missing CLI output evidence",
    rationale: "Paste the CLI output evidence for the migration run.",
  },
  {
    fingerprint: "missing-ac2-command-evidence",
    severity: "blocking" as const,
    title: "Missing evidence for AC2 command output",
    rationale: "AC2 needs the command output recorded in the conclusion.",
  },
];
/** Repair round 2: code-defect wordings that mention screenshot/viewport/
 * browser/visual QA. These are code blockers — they must never count as
 * missing-evidence blockers or the evidence-only switch would fire on a
 * review that has a code blocker. */
const defectFindings = [
  {
    fingerprint: "missing-viewport-meta-tag",
    severity: "blocking" as const,
    title: "Missing viewport meta tag",
    rationale: "The head template has no viewport meta tag, so mobile scaling breaks.",
  },
  {
    fingerprint: "nav-overflow-375px",
    severity: "blocking" as const,
    title: "375px screenshot shows the nav overflowing",
    rationale: "The nav overflows the header at 375px.",
  },
  {
    fingerprint: "visual-qa-button-overlaps-header",
    severity: "blocking" as const,
    title: "Visual QA: button overlaps header",
    rationale: "The button overlaps the header text at desktop width.",
  },
  {
    fingerprint: "missing-browser-polyfill",
    severity: "blocking" as const,
    title: "Missing browser polyfill",
    rationale: "The fetch call has no polyfill for older browsers.",
  },
];

test("assessEvidenceOnlyReview: visual-only blockers are evidence-only; any code blocker is not", () => {
  const base = { baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "ok", risks: [] };
  const visualOnly = assessEvidenceOnlyReview({
    result: ReviewerResult.parse({ ...base, verdict: "changes_requested", evidenceAssessment: "ok", findings: [visualFinding] }),
    coordinatorMissingOrInvalid: false,
    assessmentRecordsNotRun: false,
  });
  assert.equal(visualOnly.evidenceOnly, true);
  assert.deepEqual(visualOnly.codeBlockingFingerprints, []);

  const withCode = assessEvidenceOnlyReview({
    result: ReviewerResult.parse({
      ...base,
      verdict: "changes_requested",
      evidenceAssessment: "ok",
      findings: [visualFinding, codeFinding],
    }),
    coordinatorMissingOrInvalid: true,
    assessmentRecordsNotRun: true,
  });
  assert.equal(withCode.evidenceOnly, false, "one code blocker disables the switch");
  assert.deepEqual(withCode.codeBlockingFingerprints, ["missing-null-check"]);

  const noSignal = assessEvidenceOnlyReview({
    result: ReviewerResult.parse({ ...base, verdict: "changes_requested", evidenceAssessment: "ok", findings: [] }),
    coordinatorMissingOrInvalid: false,
    assessmentRecordsNotRun: false,
  });
  assert.equal(noSignal.evidenceOnly, false, "no findings and no visual signal is not evidence-only");

  const coordinatorOnly = assessEvidenceOnlyReview({
    result: ReviewerResult.parse({ ...base, verdict: "changes_requested", evidenceAssessment: "ok", findings: [] }),
    coordinatorMissingOrInvalid: true,
    assessmentRecordsNotRun: false,
  });
  assert.equal(coordinatorOnly.evidenceOnly, true, "zero findings + coordinator missing evidence");
});

test("findingIsVisualEvidenceBlocker: evidence-absence findings match, rendered defects do not", () => {
  assert.equal(findingIsVisualEvidenceBlocker(visualFinding), true);
  assert.equal(
    findingIsVisualEvidenceBlocker({
      fingerprint: "invalid-visual-qa-receipt",
      severity: "blocking",
      title: "Invalid Visual QA receipt",
      rationale: "Receipt is bound to a stale head.",
    }),
    true
  );
  assert.equal(
    findingIsVisualEvidenceBlocker({
      fingerprint: "button-overlap-375px",
      severity: "blocking",
      title: "Button overlaps text at 375px",
      rationale: "Rendered layout defect in the dashboard header.",
    }),
    false,
    "a rendered defect is a code blocker, not missing evidence"
  );
  assert.equal(findingIsVisualEvidenceBlocker(codeFinding), false);

  // Repair round 3: bare/non-visual evidence wordings ("no test evidence",
  // "missing CLI output evidence", …) are code blockers — a finding counts
  // only with a rendered-visual evidence noun, never bare `evidence`.
  for (const nonVisual of nonVisualEvidenceFindings) {
    assert.equal(
      findingIsVisualEvidenceBlocker(nonVisual),
      false,
      `${nonVisual.fingerprint} reports non-visual evidence, not missing rendered evidence`
    );
  }
  // Repair round 2: defect wordings that merely mention screenshot /
  // viewport / browser / Visual QA are code blockers, not missing evidence.
  for (const defect of defectFindings) {
    assert.equal(
      findingIsVisualEvidenceBlocker(defect),
      false,
      `${defect.fingerprint} is a code defect, not missing evidence`
    );
  }
  // Evidence-absence wordings still match.
  for (const absence of [
    {
      fingerprint: "missing-desktop-screenshots",
      severity: "blocking" as const,
      title: "Missing desktop screenshots",
      rationale: "No desktop screenshots were provided for this head.",
    },
    {
      fingerprint: "visual-qa-not-run",
      severity: "blocking" as const,
      title: "Visual QA not run for this head",
      rationale: "No visual QA was performed.",
    },
    {
      fingerprint: "stale-screenshot-evidence",
      severity: "blocking" as const,
      title: "Stale screenshot evidence",
      rationale: "The screenshot is bound to the previous head.",
    },
  ]) {
    assert.equal(
      findingIsVisualEvidenceBlocker(absence),
      true,
      `${absence.fingerprint} reports missing/invalid evidence`
    );
  }
});

test("textIsVisualEvidenceBlockerText: defect wordings are code blockers, absence wordings are evidence blockers", () => {
  for (const defect of [
    "Missing viewport meta tag",
    "375px screenshot shows the nav overflowing",
    "Visual QA: button overlaps header",
    "Missing browser polyfill",
    // Repair round 3: bare/non-visual evidence — no rendered-visual noun,
    // so these never count as missing visual evidence.
    "No test evidence was provided for the refresh path",
    "Missing CLI output evidence for the migration run",
    "Missing evidence for AC2 command output",
    "No evidence was provided",
    "Evidence is stale for the API contract",
  ]) {
    assert.equal(textIsVisualEvidenceBlockerText(defect), false, defect);
  }
  for (const absence of [
    "Missing 375px screenshots of the running app",
    "Visual QA: not run (desktop screenshots missing)",
    "Invalid Visual QA receipt bound to a stale head",
    "No visual evidence was provided",
    "Viewport evidence unavailable",
    "Browser evidence missing",
  ]) {
    assert.equal(textIsVisualEvidenceBlockerText(absence), true, absence);
  }
});

test("assessEvidenceOnlyReview: defect wordings are code blockers even with coordinator/assessment visual signals", () => {
  const base = { baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "ok", risks: [] };
  for (const defect of defectFindings) {
    const assessment = assessEvidenceOnlyReview({
      result: ReviewerResult.parse({
        ...base,
        verdict: "changes_requested",
        evidenceAssessment: "visual QA: not run (375px screenshots missing)",
        findings: [defect],
      }),
      coordinatorMissingOrInvalid: true,
      assessmentRecordsNotRun: true,
    });
    assert.equal(assessment.evidenceOnly, false, `${defect.fingerprint} must disable the switch`);
    assert.deepEqual(assessment.codeBlockingFingerprints, [defect.fingerprint]);
    assert.deepEqual(assessment.visualEvidenceFingerprints, []);
  }
  const mixed = assessEvidenceOnlyReview({
    result: ReviewerResult.parse({
      ...base,
      verdict: "changes_requested",
      evidenceAssessment: "visual QA: not run (375px screenshots missing)",
      findings: [visualFinding, defectFindings[0]!],
    }),
    coordinatorMissingOrInvalid: true,
    assessmentRecordsNotRun: true,
  });
  assert.equal(mixed.evidenceOnly, false, "one defect wording disables the switch");
  assert.deepEqual(mixed.codeBlockingFingerprints, ["missing-viewport-meta-tag"]);
});

test("assessEvidenceOnlyReview: bare/non-visual evidence wordings are code blockers even with coordinator/assessment visual signals (repair round 3)", () => {
  const base = { baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "ok", risks: [] };
  for (const nonVisual of nonVisualEvidenceFindings) {
    const assessment = assessEvidenceOnlyReview({
      result: ReviewerResult.parse({
        ...base,
        verdict: "changes_requested",
        evidenceAssessment: "visual QA: not run (375px screenshots missing)",
        findings: [nonVisual],
      }),
      coordinatorMissingOrInvalid: true,
      assessmentRecordsNotRun: true,
    });
    assert.equal(assessment.evidenceOnly, false, `${nonVisual.fingerprint} must disable the switch`);
    assert.deepEqual(assessment.codeBlockingFingerprints, [nonVisual.fingerprint]);
    assert.deepEqual(assessment.visualEvidenceFingerprints, []);
  }
  // A visual finding paired with a non-visual evidence blocker still has a
  // code blocker — no switch.
  const mixed = assessEvidenceOnlyReview({
    result: ReviewerResult.parse({
      ...base,
      verdict: "changes_requested",
      evidenceAssessment: "visual QA: not run (375px screenshots missing)",
      findings: [visualFinding, nonVisualEvidenceFindings[0]!],
    }),
    coordinatorMissingOrInvalid: true,
    assessmentRecordsNotRun: true,
  });
  assert.equal(mixed.evidenceOnly, false, "one non-visual evidence blocker disables the switch");
  assert.deepEqual(mixed.codeBlockingFingerprints, ["missing-regression-test"]);
  assert.deepEqual(mixed.visualEvidenceFingerprints, ["missing-375px-screenshots"]);
});

// ── Evidence-only switch through applyCompletion ───────────────────────────

// NOT-1939: the evidence-only switch now fires for a TRACED visual-evidence
// blocker — a finding citing a frozen criterion that requires the 375px
// screenshots. An untraced screenshot request demotes to advisory instead
// (see the NOT-1939 routing/reviewer-result cases).
const SCREENSHOT_CRITERION = "Screenshots of the running app at 375px are attached [agent]";
const tracedVisualFinding = { ...visualFinding, criterionRef: SCREENSHOT_CRITERION };

test("evidence-only review switches the next developer attempt to Claude Dev (same branch/PR, reviewer unchanged)", async () => {
  const issueId = newIssue({ acceptanceCriteria: `- [ ] ${SCREENSHOT_CRITERION}`, keepDeveloper: true });
  startWorkflow(issueId);
  await complete(issueId, CLEAN_HANDOFF);
  assert.equal(getIssue(issueId)!.developerAgentId, museDev(), "starts on Muse");

  await complete(issueId, {
    kind: "verdict",
    result: changesRequested({
      findings: [tracedVisualFinding],
      evidenceAssessment: "visual QA: not run (375px screenshots missing)",
    }),
  });

  const issue = getIssue(issueId)!;
  assert.equal(issue.developerAgentId, BUILTIN_AGENT_CLAUDE_ID);
  assert.equal(issue.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID, "reviewer never changed");
  assert.notEqual(issue.reviewerAgentId, BUILTIN_AGENT_CODEX_ID);
  assert.equal(issue.branch, "issue-1", "same branch");
  assert.equal(issue.prNumber, 42, "same PR");
  assert.equal(pendingDeveloperSnapshotRuntime(issueId), "claude_code", "next attempt dispatches to Claude");

  const events = switchEvents(issueId);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.payload.developerSwitch, "evidence-only-review");
  assert.equal(events[0]!.payload.fromDeveloperAgentId, museDev());
  assert.equal(events[0]!.payload.reviewRound, 1);
  assert.match(String(events[0]!.payload.reason), /round 1/);
  assert.match(String(events[0]!.payload.reason), /visual evidence/i);
});

test("a review with a code blocker retries the current Muse developer (no switch)", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, CLEAN_HANDOFF);

  await complete(issueId, {
    kind: "verdict",
    result: changesRequested({
      findings: [codeFinding],
      evidenceAssessment: "visual QA: not run (screenshots missing) but code also blocks",
    }),
  });

  const issue = getIssue(issueId)!;
  assert.equal(issue.developerAgentId, museDev(), "code blocker keeps the current developer");
  assert.equal(issue.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
  assert.equal(pendingDeveloperSnapshotRuntime(issueId), "muse_code");
  assert.equal(switchEvents(issueId).length, 0);
});

test("a review whose only blocker is a rendered defect mentioning screenshots does not switch (repair round 2)", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, CLEAN_HANDOFF);

  await complete(issueId, {
    kind: "verdict",
    result: changesRequested({
      findings: [defectFindings[1]!],
      evidenceAssessment: "visual QA: not run (375px screenshots missing)",
    }),
  });

  const issue = getIssue(issueId)!;
  assert.equal(issue.developerAgentId, museDev(), "defect wording is a code blocker: no switch");
  assert.equal(issue.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
  assert.equal(pendingDeveloperSnapshotRuntime(issueId), "muse_code");
  assert.equal(switchEvents(issueId).length, 0);
});

test("a review whose only blocker is missing non-visual evidence does not switch (repair round 3)", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, CLEAN_HANDOFF);

  await complete(issueId, {
    kind: "verdict",
    result: changesRequested({
      findings: [nonVisualEvidenceFindings[0]!],
      evidenceAssessment: "visual QA: not run (375px screenshots missing)",
    }),
  });

  const issue = getIssue(issueId)!;
  assert.equal(issue.developerAgentId, museDev(), "non-visual evidence is a code blocker: no switch");
  assert.equal(issue.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
  assert.notEqual(issue.reviewerAgentId, BUILTIN_AGENT_CODEX_ID);
  assert.equal(pendingDeveloperSnapshotRuntime(issueId), "muse_code");
  assert.equal(switchEvents(issueId).length, 0);
});

test("zero findings + coordinator unavailable receipt switches (evidence-only via visual-qa classification)", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, CLEAN_HANDOFF);
  createIssueArtifact({
    issueId,
    kind: VISUAL_QA_RECEIPT_KIND,
    author: "system",
    content: {
      status: "unavailable",
      headSha: null,
      realApp: null,
      scenario: null,
      viewports: [],
      commands: null,
      screenshots: [],
      capability: "loopback listen unavailable (EPERM)",
      note: null,
      recordedAt: new Date().toISOString(),
    },
  });

  await complete(issueId, {
    kind: "verdict",
    result: changesRequested({
      findings: [],
      evidenceAssessment: "visual QA: not run (desktop screenshots missing)",
    }),
  });

  assert.equal(getIssue(issueId)!.developerAgentId, BUILTIN_AGENT_CLAUDE_ID);
  assert.equal(getIssue(issueId)!.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
  assert.equal(pendingDeveloperSnapshotRuntime(issueId), "claude_code");
  assert.equal(switchEvents(issueId).length, 1);
});

test("a bare escalate over only missing visual evidence also switches (no synthetic code blocker)", async () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  await complete(issueId, CLEAN_HANDOFF);

  await complete(issueId, {
    kind: "verdict",
    result: ReviewerResult.parse({
      verdict: "escalated",
      baseSha: "base1",
      headSha: "abc123",
      acceptanceCriteriaAssessment: "criteria judged",
      evidenceAssessment: "visual QA: not run (desktop screenshots missing)",
      findings: [visualFinding],
      risks: [],
    }),
  });

  assert.equal(getIssue(issueId)!.developerAgentId, BUILTIN_AGENT_CLAUDE_ID);
  assert.equal(pendingDeveloperSnapshotRuntime(issueId), "claude_code");
  assert.equal(switchEvents(issueId).length, 1);
});

test("the evidence-only switch happens at most once per issue, even after a manual swap back to Muse", async () => {
  const issueId = newIssue({ acceptanceCriteria: `- [ ] ${SCREENSHOT_CRITERION}`, keepDeveloper: true });
  startWorkflow(issueId);
  await complete(issueId, CLEAN_HANDOFF);
  await complete(issueId, {
    kind: "verdict",
    result: changesRequested({
      findings: [tracedVisualFinding],
      evidenceAssessment: "visual QA: not run (375px screenshots missing)",
    }),
  });
  assert.equal(getIssue(issueId)!.developerAgentId, BUILTIN_AGENT_CLAUDE_ID, "first switch lands");

  await complete(issueId, CLEAN_HANDOFF);
  setIssueDeveloperAgentId(issueId, museDev());
  await complete(issueId, {
    kind: "verdict",
    result: changesRequested({
      findings: [tracedVisualFinding],
      evidenceAssessment: "visual QA: not run (375px screenshots missing)",
      // NOT-1901: the frozen round-1 visual blocker is still unresolved on
      // the repaired head, dispositioned with the failed behavior.
      frozenDispositions: [{
        fingerprint: visualFinding.fingerprint,
        disposition: "unresolved",
        evidence: "repaired head still carries no 375px screenshot",
        failedBehavior: "visual QA evidence at 375px is still missing",
      }],
    }),
  });

  assert.equal(getIssue(issueId)!.developerAgentId, museDev(), "no second switch");
  assert.equal(pendingDeveloperSnapshotRuntime(issueId), "muse_code");
  assert.equal(switchEvents(issueId).length, 1, "exactly one switch event");
  assert.equal(getIssue(issueId)!.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
});
