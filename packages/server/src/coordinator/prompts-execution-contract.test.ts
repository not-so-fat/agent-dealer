// NOT-306: developer and reviewer prompts render the frozen execution contract
// as dedicated sections — mode, non-goals, exit predicate, one-PR boundary,
// per-criterion evidence — without telling the worker to rediscover them.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExecutionContractV1, RedFirstProofArtifact } from "@agent-dealer/shared";
import { buildDeveloperPrompt, buildReviewerPrompt } from "./prompts.js";
import { parseReviewerResult } from "./reviewer-result.js";
import { coordinatorLocalPaths } from "./coordinator-local-paths.js";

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
    changedFiles: ["x"], shortstat: "1 file changed, 1 insertion(+)",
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
    changedFiles: ["x"], shortstat: "1 file changed, 1 insertion(+)",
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
// stay byte-identical to the prompt without any proof. The input is the
// canonical NOT-1250 artifact (`RedFirstProofArtifact`): state
// present/missing/malformed, headSha at the artifact level, entries with
// nested preFix.excerpt / head.result, exemptions under `exempt`.
const REVIEWED_HEAD = "b".repeat(40);
const RECORDED_HEAD = "b".repeat(40);
const TEST_FILE = "packages/shared/src/retry.test.ts";

const FEATURE_CONTRACT: ExecutionContractV1 = { ...CONTRACT, executionMode: "feature" };
const FEATURE_SNAPSHOT = { ...LEGACY_SNAPSHOT, executionContract: FEATURE_CONTRACT };

const OK_PROOF: RedFirstProofArtifact = {
  state: "present",
  headSha: RECORDED_HEAD,
  proof: {
    entries: [
      {
        criterion: "Retry succeeds on the second attempt",
        test: `${TEST_FILE}::retry succeeds on second attempt`,
        command: "node scripts/run-test-suite.mjs packages/shared/src/retry.test.ts",
        preFix: { result: "fail", excerpt: "AssertionError: retry count 1 !== 2" },
        head: { result: "pass" },
      },
    ],
    exempt: [
      {
        criterion: "No new warnings in the log",
        reason: "CI log review covers this; no unit test can observe it",
      },
    ],
  },
};

function reviewerPrompt(
  snapshot: Parameters<typeof buildReviewerPrompt>[0]["taskSnapshot"],
  redFirstProof?: RedFirstProofArtifact | null,
  redFirstProofChangedSinceRecorded?: readonly string[] | null
): string {
  return buildReviewerPrompt({
    taskSnapshot: snapshot,
    round: 1,
    baseSha: "a".repeat(40),
    headSha: REVIEWED_HEAD,
    changedFiles: ["x"], shortstat: "1 file changed, 1 insertion(+)",
    implementationConclusion: "Fixed the retry.",
    checksSummary: "success (at bbbbbbbb)",
    ...(redFirstProof !== undefined ? { redFirstProof } : {}),
    ...(redFirstProofChangedSinceRecorded !== undefined
      ? { redFirstProofChangedSinceRecorded }
      : {}),
  });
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
    assert.ok(prompt.includes(`${TEST_FILE}::retry succeeds on second attempt`));
    assert.ok(prompt.includes("node scripts/run-test-suite.mjs packages/shared/src/retry.test.ts"));
    assert.ok(prompt.includes("AssertionError: retry count 1 !== 2"));
    assert.match(prompt, /Head result: pass/);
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

test("red-first proof entry fields redact coordinator-local paths in the reviewer prompt", () => {
  const { homeDir, dataDir } = coordinatorLocalPaths();
  assert.ok(homeDir.length > 1 && dataDir.length > 1, "coordinator roots resolve");
  const localPath = `${homeDir}/work/agent-dealer-checkout`;
  const proof: RedFirstProofArtifact = {
    state: "present",
    headSha: RECORDED_HEAD,
    proof: {
      entries: [
        {
          criterion: `Retry succeeds when run from ${localPath}`,
          test: `${localPath}/${TEST_FILE}::retry succeeds on second attempt`,
          command: `node ${localPath}/scripts/run-test-suite.mjs ${TEST_FILE}`,
          preFix: {
            result: "fail",
            excerpt: `AssertionError: retry count 1 !== 2 at ${localPath}/packages/shared/src/retry.ts`,
          },
          head: { result: "pass" },
        },
      ],
      exempt: [
        {
          criterion: `No warnings when run from ${localPath}`,
          reason: `CI log review from ${localPath} covers this`,
        },
      ],
    },
  };
  const prompt = reviewerPrompt(CONTRACT_SNAPSHOT, proof);
  assert.match(prompt, /## Red-first proof/);
  assert.equal(prompt.includes(homeDir), false, "reviewer prompt must name no coordinator home root");
  assert.equal(prompt.includes(dataDir), false, "reviewer prompt must name no Dealer data root");
  assert.equal(prompt.includes(localPath), false, "the home-directory path from the proof must be gone");
  assert.ok(prompt.includes("~/work/agent-dealer-checkout"), "the redacted form must appear instead");
  assert.ok(
    prompt.includes("AssertionError: retry count 1 !== 2 at ~/work/agent-dealer-checkout/packages/shared/src/retry.ts"),
    "the pre-fix excerpt survives with its home path redacted"
  );
});

test("NOT-1251: a missing red-first proof renders its state for a feature contract", () => {
  // Canonical NOT-1250 `missing` artifact: headSha bound, no proof, no error.
  const prompt = reviewerPrompt(FEATURE_SNAPSHOT, { state: "missing", headSha: RECORDED_HEAD });
  assert.match(prompt, /## Red-first proof/);
  assert.ok(prompt.includes("missing"));
  assert.ok(prompt.includes("no red-first block was recorded"));
  assert.ok(prompt.includes("red-first-proof-missing"));
  // No artifact row at all (reader returns null) renders as missing too.
  const absent = reviewerPrompt(FEATURE_SNAPSHOT, null);
  assert.match(absent, /## Red-first proof/);
  assert.ok(absent.includes("no red_first_proof artifact recorded for this issue"));
  assert.ok(absent.includes("red-first-proof-missing"));
});

test("NOT-1251: a malformed red-first proof renders its state and error for a bug fix contract", () => {
  const prompt = reviewerPrompt(CONTRACT_SNAPSHOT, {
    state: "malformed",
    headSha: RECORDED_HEAD,
    error: "stored red_first_proof artifact does not match the contract (proof.entries[0].preFix.result: expected fail)",
  });
  assert.match(prompt, /## Red-first proof/);
  assert.ok(prompt.includes("malformed"));
  assert.ok(prompt.includes("does not match the contract"));
  assert.ok(prompt.includes("red-first-proof-missing"));
});

const STALE_HEAD = "c".repeat(40);
const STALE_PROOF: RedFirstProofArtifact = { ...OK_PROOF, headSha: STALE_HEAD };

test("NOT-1251: a stale proof renders both SHAs and the coordinator-verified unchanged test files", () => {
  // The coordinator renders the recorded..reviewed changed-files evidence
  // (both sides of renames/deletions).
  const prompt = reviewerPrompt(FEATURE_SNAPSHOT, STALE_PROOF, ["src/retry.ts"]);
  assert.match(prompt, /## Red-first proof/);
  assert.ok(prompt.includes(STALE_HEAD), "recorded (stale) head SHA must render");
  assert.ok(prompt.includes(REVIEWED_HEAD), "reviewed head SHA must render");
  assert.match(prompt, /differs/);
  assert.ok(prompt.includes("src/retry.ts"), "coordinator-verified changed file must render");
  assert.ok(prompt.includes(TEST_FILE), "listed test file must render");
  assert.match(prompt, /unchanged since the recorded head/);
  assert.doesNotMatch(prompt, /CHANGED since the recorded head/);
});

test("NOT-1251: a stale proof whose test file changed renders the coordinator-verified change", () => {
  const prompt = reviewerPrompt(FEATURE_SNAPSHOT, STALE_PROOF, [TEST_FILE, "src/retry.ts"]);
  assert.match(prompt, /## Red-first proof/);
  assert.match(prompt, /CHANGED since the recorded head/);
  assert.match(prompt, /stale/);
});

test("NOT-1251 repair: a listed test file renamed away since the recorded head renders CHANGED, never unchanged", () => {
  // Rename regression: `git diff --name-only` with rename detection reports
  // only the destination (`new.test.ts`), so the coordinator evidence now
  // lists BOTH sides of a rename. A proof entry naming the OLD path must
  // therefore render CHANGED (stale), not "every listed test file is
  // unchanged" — absence from a destination-only list proves nothing.
  const OLD_TEST_FILE = "packages/shared/src/old-retry.test.ts";
  const NEW_TEST_FILE = "packages/shared/src/new-retry.test.ts";
  const renamedProof: RedFirstProofArtifact = {
    ...OK_PROOF,
    headSha: STALE_HEAD,
    proof: {
      entries: [
        {
          ...OK_PROOF.proof!.entries[0],
          test: `${OLD_TEST_FILE}::retry succeeds on second attempt`,
        },
      ],
      exempt: [],
    },
  };
  const prompt = reviewerPrompt(FEATURE_SNAPSHOT, renamedProof, [NEW_TEST_FILE, OLD_TEST_FILE]);
  assert.match(prompt, /## Red-first proof/);
  assert.match(prompt, /CHANGED since the recorded head/);
  assert.ok(prompt.includes(OLD_TEST_FILE), "renamed-away listed test file must be named as changed");
  assert.doesNotMatch(prompt, /every listed test file is unchanged since the recorded head/);
});

test("NOT-1251: a stale proof without coordinator-verified evidence renders as unverifiable stale", () => {
  for (const evidence of [undefined, null] as const) {
    const prompt = reviewerPrompt(FEATURE_SNAPSHOT, STALE_PROOF, evidence);
    assert.match(prompt, /## Red-first proof/);
    assert.ok(prompt.includes(STALE_HEAD));
    assert.match(prompt, /could not verify which files changed since the recorded head/);
    assert.match(prompt, /treat this proof as stale/);
  }
});

for (const [label, snapshot] of [
  ["refactor", { ...LEGACY_SNAPSHOT, executionContract: { ...CONTRACT, executionMode: "refactor" as const } }],
  ["investigation", { ...LEGACY_SNAPSHOT, executionContract: { ...CONTRACT, executionMode: "investigation" as const } }],
  ["split child", { ...LEGACY_SNAPSHOT, executionContract: { ...CONTRACT, executionMode: "split child" as const } }],
  ["no contract", LEGACY_SNAPSHOT],
] as const) {
  test(`NOT-1251: ${label} reviewer prompt is byte-identical with and without redFirstProof`, () => {
    const withProof = reviewerPrompt(snapshot, OK_PROOF, ["src/retry.ts"]);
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
