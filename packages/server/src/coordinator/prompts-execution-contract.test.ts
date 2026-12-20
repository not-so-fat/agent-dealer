// NOT-306: developer and reviewer prompts render the frozen execution contract
// as dedicated sections — mode, non-goals, exit predicate, one-PR boundary,
// per-criterion evidence — without telling the worker to rediscover them.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExecutionContractV1 } from "@agent-dealer/shared";
import { buildDeveloperPrompt, buildReviewerPrompt } from "./prompts.js";
import { parseReviewerResult } from "./reviewer-result.js";

const CONTRACT: ExecutionContractV1 = {
  version: "v1",
  executionMode: "bug fix",
  nonGoals: ["Rewriting the Linear ticket from Dealer", "Changing product scope after start"],
  exitPredicate: "The login retry succeeds observably on the second attempt.",
  onePrStoppingPoint: "Stop after the retry fix lands with its regression test.",
  acceptanceCriteria: [
    { text: "Retry succeeds on the second attempt", evidence: "auth tests | npm run test:unit | green" },
    { text: "No new warnings in the log", evidence: null },
  ],
};

const LEGACY_SNAPSHOT = {
  title: "Add widget",
  description: "Build the widget.",
  acceptanceCriteria: "Widget renders.",
  repo: "acme/app",
  baseBranch: "main",
};

const CONTRACT_SNAPSHOT = { ...LEGACY_SNAPSHOT, executionContract: CONTRACT };

test("developer prompt renders every contract section verbatim, never as pointers", () => {
  const prompt = buildDeveloperPrompt({ taskSnapshot: CONTRACT_SNAPSHOT, round: 1 });
  assert.match(prompt, /## Execution contract \(frozen v1/);
  assert.match(prompt, /### Execution mode/);
  assert.ok(prompt.includes("bug fix"), "mode value must appear verbatim");
  assert.match(prompt, /### Non-goals/);
  assert.ok(prompt.includes("Rewriting the Linear ticket from Dealer"));
  assert.ok(prompt.includes("Changing product scope after start"));
  assert.match(prompt, /### Exit predicate/);
  assert.ok(prompt.includes("The login retry succeeds observably on the second attempt."));
  assert.match(prompt, /### One-PR stopping point/);
  assert.ok(prompt.includes("Stop after the retry fix lands with its regression test."));
  assert.match(prompt, /### Per-criterion evidence/);
  assert.ok(prompt.includes("Retry succeeds on the second attempt"));
  assert.ok(prompt.includes("Evidence: auth tests | npm run test:unit | green"));
  assert.ok(prompt.includes("No new warnings in the log"));
  assert.match(prompt, /do not rediscover/i);
});

test("reviewer prompt renders the contract and demands exit-predicate plus per-criterion evidence verdicts", () => {
  const prompt = buildReviewerPrompt({
    taskSnapshot: CONTRACT_SNAPSHOT,
    round: 1,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    diff: "diff --git a/x b/x\n+added line\n",
  });
  assert.match(prompt, /## Execution contract \(frozen v1/);
  assert.ok(prompt.includes("The login retry succeeds observably on the second attempt."));
  assert.ok(prompt.includes("Evidence: auth tests | npm run test:unit | green"));
  // The verdict contract assesses the exit predicate and each evidence line —
  // not just the prose acceptance criteria.
  assert.match(prompt, /"exitPredicateAssessment"/);
  assert.match(prompt, /EACH criterion's stated evidence/i);
  assert.match(prompt, /never a blanket "evidence looks good"/);
  assert.match(prompt, /"approved" additionally requires the exit predicate to hold/);
});

test("legacy snapshots without a contract omit the contract section but keep the shared verdict shape", () => {
  const developer = buildDeveloperPrompt({ taskSnapshot: LEGACY_SNAPSHOT, round: 1 });
  assert.doesNotMatch(developer, /## Execution contract/);
  assert.match(developer, /## Acceptance criteria/);
  const reviewer = buildReviewerPrompt({
    taskSnapshot: LEGACY_SNAPSHOT,
    round: 1,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    diff: "diff --git a/x b/x\n+added line\n",
  });
  assert.doesNotMatch(reviewer, /## Execution contract/);
  // The exit-predicate/evidence verdict rules apply to every review, so the
  // reviewer shape always carries the optional assessment field.
  assert.match(reviewer, /"exitPredicateAssessment"/);
  assert.match(reviewer, /Tasks without a contract omit "exitPredicateAssessment"/);
});

test("a null contract is identical to an absent one", () => {
  const absent = buildDeveloperPrompt({ taskSnapshot: LEGACY_SNAPSHOT, round: 1 });
  assert.equal(
    buildDeveloperPrompt({ taskSnapshot: { ...LEGACY_SNAPSHOT, executionContract: null }, round: 1 }),
    absent
  );
});

// NOT-1251: feature / bug-fix reviews must show the recorded red-first proof
// and gate approval on it; every other mode (and contract-free reviews) must
// stay byte-identical to the prompt without any proof.
const REVIEWED_HEAD = "b".repeat(40);
const RECORDED_HEAD = "b".repeat(40);

const FEATURE_CONTRACT: ExecutionContractV1 = { ...CONTRACT, executionMode: "feature" };
const FEATURE_SNAPSHOT = { ...LEGACY_SNAPSHOT, executionContract: FEATURE_CONTRACT };

const OK_PROOF = {
  state: "ok" as const,
  proof: {
    headSha: RECORDED_HEAD,
    entries: [
      {
        criterion: "Retry succeeds on the second attempt",
        test: "retry succeeds on second attempt",
        command: "npm run test:unit -- retry",
        preFixExcerpt: "AssertionError: retry count 1 !== 2",
        headResult: "1 passed",
      },
    ],
    exemptions: [
      {
        criterion: "No new warnings in the log",
        reason: "CI log review covers this; no unit test can observe it",
      },
    ],
  },
};

function reviewerPrompt(
  snapshot: Parameters<typeof buildReviewerPrompt>[0]["taskSnapshot"],
  redFirstProof?: unknown
): string {
  return buildReviewerPrompt({
    taskSnapshot: snapshot,
    round: 1,
    baseSha: "a".repeat(40),
    headSha: REVIEWED_HEAD,
    diff: "diff --git a/x b/x\n+added line\n",
    implementationConclusion: "Fixed the retry.",
    checksSummary: "success (at bbbbbbbb)",
    ...(redFirstProof !== undefined ? { redFirstProof } : {}),
  } as Parameters<typeof buildReviewerPrompt>[0]);
}

for (const [mode, snapshot] of [
  ["bug fix", CONTRACT_SNAPSHOT],
  ["feature", FEATURE_SNAPSHOT],
] as const) {
  test(`NOT-1251: ${mode} reviewer prompt renders the red-first section, entries, exemptions and gate`, () => {
    const prompt = reviewerPrompt(snapshot, OK_PROOF);
    assert.match(prompt, /## Red-first proof/);
    // Placement: after the implementation conclusion and the CI checks.
    const conclusionAt = prompt.indexOf("## Developer's implementation conclusion");
    const ciAt = prompt.indexOf("## CI checks");
    const proofAt = prompt.indexOf("## Red-first proof");
    assert.ok(conclusionAt >= 0 && ciAt > conclusionAt && proofAt > ciAt, "red-first section must follow conclusion + CI");
    // Each entry renders criterion, test, command, pre-fix excerpt, head result.
    assert.ok(prompt.includes("Retry succeeds on the second attempt"));
    assert.ok(prompt.includes("retry succeeds on second attempt"));
    assert.ok(prompt.includes("npm run test:unit -- retry"));
    assert.ok(prompt.includes("AssertionError: retry count 1 !== 2"));
    assert.ok(prompt.includes("1 passed"));
    // Each exemption renders with its reason.
    assert.ok(prompt.includes("No new warnings in the log"));
    assert.ok(prompt.includes("CI log review covers this; no unit test can observe it"));
    // Recorded head SHA beside the reviewed head SHA.
    assert.ok(prompt.includes(RECORDED_HEAD), "recorded head SHA must render");
    assert.ok(prompt.includes(REVIEWED_HEAD), "reviewed head SHA must render");
    // The approval gate names both fingerprints.
    assert.ok(prompt.includes("red-first-proof-missing"));
    assert.ok(prompt.includes("red-first-proof-weak"));
  });
}

test("NOT-1251: a missing red-first proof renders its state and error for a feature contract", () => {
  const prompt = reviewerPrompt(FEATURE_SNAPSHOT, {
    state: "missing",
    error: "no red_first_proof artifact recorded for this issue",
  });
  assert.match(prompt, /## Red-first proof/);
  assert.ok(prompt.includes("missing"));
  assert.ok(prompt.includes("no red_first_proof artifact recorded for this issue"));
  assert.ok(prompt.includes("red-first-proof-missing"));
});

test("NOT-1251: a malformed red-first proof renders its state and error for a bug fix contract", () => {
  const prompt = reviewerPrompt(CONTRACT_SNAPSHOT, {
    state: "malformed",
    error: "red_first_proof artifact failed validation: entries.0.test is required",
  });
  assert.match(prompt, /## Red-first proof/);
  assert.ok(prompt.includes("malformed"));
  assert.ok(prompt.includes("entries.0.test is required"));
  assert.ok(prompt.includes("red-first-proof-missing"));
});

test("NOT-1251: a stale proof (recorded head differs from the reviewed head) renders both SHAs", () => {
  const staleHead = "c".repeat(40);
  const prompt = reviewerPrompt(FEATURE_SNAPSHOT, {
    state: "ok",
    proof: { ...OK_PROOF.proof, headSha: staleHead },
  });
  assert.match(prompt, /## Red-first proof/);
  assert.ok(prompt.includes(staleHead), "recorded (stale) head SHA must render");
  assert.ok(prompt.includes(REVIEWED_HEAD), "reviewed head SHA must render");
  assert.match(prompt, /differs/);
});

for (const [label, snapshot] of [
  ["refactor", { ...LEGACY_SNAPSHOT, executionContract: { ...CONTRACT, executionMode: "refactor" as const } }],
  ["investigation", { ...LEGACY_SNAPSHOT, executionContract: { ...CONTRACT, executionMode: "investigation" as const } }],
  ["split child", { ...LEGACY_SNAPSHOT, executionContract: { ...CONTRACT, executionMode: "split child" as const } }],
  ["no contract", LEGACY_SNAPSHOT],
] as const) {
  test(`NOT-1251: ${label} reviewer prompt is byte-identical with and without redFirstProof`, () => {
    const withProof = reviewerPrompt(snapshot, OK_PROOF);
    const withoutProof = reviewerPrompt(snapshot);
    assert.equal(withProof, withoutProof);
    assert.doesNotMatch(withProof, /## Red-first proof/);
    assert.doesNotMatch(withProof, /red-first-proof-missing/);
  });
}

test("reviewer output parses an exit-predicate assessment; legacy outputs still parse", () => {
  const withPredicate = {
    verdict: "approved",
    baseSha: "aaaa",
    headSha: "bbbb",
    acceptanceCriteriaAssessment: "All criteria met.",
    evidenceAssessment: "Criterion 1 verified via auth tests (green); criterion 2 has no stated evidence.",
    exitPredicateAssessment: "The retry succeeds observably on the second attempt — holds at this tip.",
    findings: [],
    risks: [],
  };
  const parsed = parseReviewerResult(`\`\`\`json\n${JSON.stringify(withPredicate)}\n\`\`\``);
  assert.deepEqual(parsed, withPredicate);
  const legacy = {
    verdict: "approved",
    baseSha: "aaaa",
    headSha: "bbbb",
    acceptanceCriteriaAssessment: "Meets criteria.",
    evidenceAssessment: "Tests pass.",
    findings: [],
    risks: [],
  };
  assert.deepEqual(parseReviewerResult(JSON.stringify(legacy)), legacy);
});
