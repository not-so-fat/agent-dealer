// NOT-314: `[operator]` gate — approved reviews block before merge until a
// human records the result, then merge on verified/waive and repair on repair.
// DB-backed (same harness shape as auto-merge.integration.test.ts).
import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not314-"));

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue, getIssue, updateIssue, transitionIssue } = await import("../repository/issues.js");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { listArtifactsForIssueByKind } = await import("../repository/artifacts-for-issue.js");
const { listWorkflowEventsForIssue, getActiveWorkflowInstance } = await import(
  "../repository/workflow-events.js"
);
const { claimWorkItem, getWorkItem, listWorkItemsForIssue } = await import("../repository/work-items.js");
const { createIssueArtifact } = await import("../repository/artifacts.js");
const {
  startWorkflow,
  applyCompletion,
  resolveHumanActionAndAdvance,
  resolveHumanActionAndAdvanceAsync,
  responseOptionsFor,
} = await import("./commands.js");
const { ReviewerResult } = await import("./reviewer-result.js");
const {
  setMergePrForTests,
  clearFinalizeInflightForTests,
  finalizeAutoMerge,
  gateOperatorVerification,
  OPERATOR_VERIFICATION_INTENT,
} = await import("./auto-merge.js");
const { stubManagedCloneForTests } = await import("../adapters/managed-repo.js");

const OPERATOR_AC = [
  "- [ ] Agent can list sessions from the registry",
  "- [ ] Operator can sign in with SSO and see the org dashboard [operator]",
  "  - `npm run probe:sso -- --env staging`",
  "- [ ] Docs describe the probe",
].join("\n");

let managedCwd = "";

before(() => {
  migrate();
  managedCwd = stubManagedCloneForTests("acme/app");
});
beforeEach(() => {
  getDb().exec(`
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
  clearFinalizeInflightForTests();
  setMergePrForTests(async () => ({ ok: true }));
});
afterEach(() => {
  setMergePrForTests(null);
  clearFinalizeInflightForTests();
});

function newIssue(acceptanceCriteria = OPERATOR_AC): string {
  return createIssue({
    title: "Coordinate me",
    description: "d",
    acceptanceCriteria,
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
    autoMerge: true,
  }).id;
}

function claim(issueId: string) {
  const item = claimWorkItem(`test-${issueId}`, { leaseMs: 60_000 });
  assert.ok(item && item.issueId === issueId, "expected to lease this issue's work item");
  return item!;
}

const okReview = ReviewerResult.parse({
  verdict: "approved",
  baseSha: "b",
  headSha: "h",
  acceptanceCriteriaAssessment: "ok",
  evidenceAssessment: "ok",
  findings: [],
  risks: [],
});

const cleanHandoff: {
  kind: "clean_handoff";
  branch: string;
  headSha: string;
  baseSha: string;
  prNumber: number;
  prUrl: string;
} = {
  kind: "clean_handoff",
  branch: "issue-1",
  headSha: "abc123",
  baseSha: "base1",
  prNumber: 42,
  prUrl: "https://gh/pr/42",
};

/** Developer handoff + approved review with autoMerge on (routes into finalize). */
async function approve(issueId: string, handoff = cleanHandoff) {
  const dev = claim(issueId);
  await applyCompletion(dev.id, dev.leaseToken!, handoff);
  const rev = claim(issueId);
  return applyCompletion(rev.id, rev.leaseToken!, { kind: "verdict", result: okReview });
}

function openOperatorAction(issueId: string) {
  const action = listHumanActionsForIssue(issueId).find(
    (a) => a.actionType === "operator_verification" && a.status === "open"
  );
  assert.ok(action, "expected an open operator_verification action");
  return action!;
}

test("approved review with an [operator] AC raises operator_verification and never merges", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue();
  startWorkflow(issueId);
  const result = await approve(issueId);

  assert.equal(result.applied, true);
  if (result.applied) assert.equal(result.issueStatus, "needs_human");
  assert.equal(calls.length, 0, "the merge adapter must not run behind the gate");

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  assert.equal(issue.currentOwner, "human");
  assert.equal(issue.currentIntent, OPERATOR_VERIFICATION_INTENT);
  assert.ok(getActiveWorkflowInstance(issueId), "workflow stays active for the human decision");

  const action = openOperatorAction(issueId);
  assert.match(action.question, /sign in with SSO/);
  assert.match(action.question, /npm run probe:sso -- --env staging/);
  const evidence = JSON.parse(action.evidenceJson!) as {
    operatorVerification: { headSha: string; criteria: Array<{ text: string; commands: string[] }> };
  };
  assert.equal(evidence.operatorVerification.headSha, "abc123");
  assert.equal(evidence.operatorVerification.criteria.length, 1);
  assert.deepEqual(evidence.operatorVerification.criteria[0]!.commands, [
    "`npm run probe:sso -- --env staging`",
  ]);
  const options = JSON.parse(action.responseOptionsJson!) as Array<{ choice: string; label: string }>;
  assert.deepEqual(
    options.map((o) => o.choice),
    ["verified", "waive", "repair"]
  );
});

test("a second finalize for the same head reuses the open action — still no merge", async () => {
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: true };
  });

  const issueId = newIssue();
  startWorkflow(issueId);
  await approve(issueId);
  const first = openOperatorAction(issueId).id;

  const again = await finalizeAutoMerge(issueId);
  assert.equal(again.humanActionId, first);
  assert.equal(again.issueStatus, "needs_human");
  assert.equal(merges, 0);
  assert.equal(
    listHumanActionsForIssue(issueId).filter(
      (a) => a.actionType === "operator_verification" && a.status === "open"
    ).length,
    1
  );
});

test("operator criteria with no recorded head SHA escalate instead of merging", async () => {
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: true };
  });

  // Parked for auto-merge with operator criteria but no handoff ever recorded
  // a head SHA — the gate cannot pin a verification, so it must hold the merge.
  const issueId = newIssue();
  startWorkflow(issueId);
  transitionIssue(issueId, "reviewing", { currentOwner: "system", currentIntent: "test" });
  transitionIssue(issueId, "final_review", { currentOwner: "system", currentIntent: "review-test" });
  assert.equal(getIssue(issueId)!.headSha, null);

  const blocked = gateOperatorVerification(issueId);
  assert.ok(blocked, "the gate must hold the merge when no head can be pinned");
  assert.equal(blocked.issueStatus, "needs_human");
  assert.ok(blocked.humanActionId);
  assert.equal(merges, 0);

  assert.equal(getIssue(issueId)!.status, "needs_human");
  const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1);
  assert.equal(open[0]!.actionType, "policy_escalation");
  assert.match(open[0]!.reason, /no head SHA/);

  // A repeat finalize reuses the open escalation — still no merge, no duplicate.
  const again = gateOperatorVerification(issueId);
  assert.ok(again);
  assert.equal(again.humanActionId, blocked.humanActionId);
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    1
  );
  assert.equal(merges, 0);
});

test("operator criteria at an unexpected status park the finalize without merging", async () => {
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: true };
  });

  // A racer's finalize while the issue is still reviewing (never parked): the
  // gate invents no action there, but must not let the merge through either.
  const issueId = newIssue();
  startWorkflow(issueId);
  transitionIssue(issueId, "reviewing", { currentOwner: "system", currentIntent: "test" });

  const parked = gateOperatorVerification(issueId);
  assert.ok(parked, "the gate must not let the merge through off-park");
  assert.equal(parked.issueStatus, "reviewing");
  assert.equal(parked.humanActionId, null);
  assert.equal(getIssue(issueId)!.status, "reviewing");
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    0
  );
  assert.equal(merges, 0);
});

test("no [operator] AC: the existing auto-merge path is unchanged", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue("It works");
  startWorkflow(issueId);
  const result = await approve(issueId);

  assert.equal(result.applied, true);
  if (result.applied) {
    assert.equal(result.issueStatus, "done");
    assert.equal(result.instanceCompleted, true);
  }
  assert.deepEqual(calls, [{ cwd: managedCwd, number: 42, expectedHeadSha: "abc123", repo: "github.com/acme/app" }]);
  assert.equal(getIssue(issueId)!.status, "done");
});

test("the gate reads the frozen snapshot, not live edits after start", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue("It works");
  startWorkflow(issueId);
  updateIssue(issueId, { acceptanceCriteria: OPERATOR_AC });
  await approve(issueId);

  assert.equal(getIssue(issueId)!.status, "done", "a tag added after freeze must not gate");
  assert.equal(calls.length, 1);
});

test("verified with a note stores the artifact and merges", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue();
  startWorkflow(issueId);
  await approve(issueId);
  const action = openOperatorAction(issueId);

  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "verified", {
    note: "SSO login OK — org dashboard listed 3 orgs (probe output pasted).",
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.issueStatus, "done");
    assert.equal(resolved.instanceCompleted, true);
    assert.equal(resolved.triggerReflect, true);
  }
  assert.deepEqual(calls, [{ cwd: managedCwd, number: 42, expectedHeadSha: "abc123", repo: "github.com/acme/app" }]);
  assert.equal(getIssue(issueId)!.status, "done");

  const stored = listArtifactsForIssueByKind(issueId, "operator_verification");
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.author, "human");
  const content = JSON.parse(stored[0]!.contentJson!) as {
    headSha: string;
    note: string;
    verifiedBy: string;
  };
  assert.equal(content.headSha, "abc123");
  assert.match(content.note, /SSO login OK/);
  assert.equal(content.verifiedBy, "op");
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    0
  );
});

test("waive with a note records the waiver event and merges", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue();
  startWorkflow(issueId);
  await approve(issueId);
  const action = openOperatorAction(issueId);

  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "waive", {
    note: "Staging SSO is down today; shipping behind the flag, will verify tomorrow.",
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.issueStatus, "done");
  assert.equal(calls.length, 1);
  assert.equal(getIssue(issueId)!.status, "done");

  const waived = listWorkflowEventsForIssue(issueId).filter(
    (e) => e.type === "operator_verification.waived"
  );
  assert.equal(waived.length, 1);
  const payload = JSON.parse(waived[0]!.payloadJson!) as { headSha: string; note: string };
  assert.equal(payload.headSha, "abc123");
  assert.match(payload.note, /Staging SSO is down/);
});

test("repair starts a repair round, threads the note, and a new head re-blocks the gate", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue();
  startWorkflow(issueId);
  await approve(issueId);
  const first = openOperatorAction(issueId);

  const repaired = resolveHumanActionAndAdvance(first.id, "op", "repair", {
    note: "The probe 404s — its path moved; fix the script and the doc.",
  });
  assert.equal(repaired.ok, true);
  if (repaired.ok) {
    assert.equal(repaired.issueStatus, "repairing");
    assert.ok(repaired.nextWorkItemId, "a repair round must be queued");
  }
  assert.equal(calls.length, 0, "repair must not merge");
  const next = getWorkItem(repaired.ok ? repaired.nextWorkItemId! : "");
  assert.ok(next, "expected the queued repair work item");
  const repairPayload = JSON.parse(next!.payloadJson!) as { operatorRepairNote?: string };
  assert.equal(
    repairPayload.operatorRepairNote,
    "The probe 404s — its path moved; fix the script and the doc."
  );

  // The repair round ships a new head; approving it must gate again on the new SHA.
  const secondHandoff = { ...cleanHandoff, headSha: "new999" };
  await approve(issueId, secondHandoff);
  assert.equal(calls.length, 0, "the new head must not merge unverified");
  const second = openOperatorAction(issueId);
  assert.notEqual(second.id, first.id, "a moved head gets a fresh gate action");
  const evidence = JSON.parse(second.evidenceJson!) as {
    operatorVerification: { headSha: string };
  };
  assert.equal(evidence.operatorVerification.headSha, "new999");
});

test("an empty note is rejected with 400 for every choice and leaves the action open", () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  return approve(issueId).then(() => {
    const action = openOperatorAction(issueId);
    for (const choice of ["verified", "waive", "repair"] as const) {
      for (const note of [undefined, "", "   "]) {
        const result = resolveHumanActionAndAdvance(action.id, "op", choice, { note });
        assert.equal(result.ok, false);
        if (!result.ok) assert.equal(result.code, 400, `${choice} with empty note must 400`);
      }
    }
    assert.equal(openOperatorAction(issueId).id, action.id, "the action must stay open");
  });
});

test("an unknown choice on operator_verification is rejected with 400", () => {
  const issueId = newIssue();
  startWorkflow(issueId);
  return approve(issueId).then(() => {
    const action = openOperatorAction(issueId);
    const result = resolveHumanActionAndAdvance(action.id, "op", "merge", {
      note: "has a note but wrong choice",
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 400);
  });
});

test("responseOptionsFor(operator_verification) matches the gate's stored options", () => {
  assert.deepEqual(
    responseOptionsFor("operator_verification"),
    [
      { choice: "verified", label: "Verified — merge" },
      { choice: "waive", label: "Waive — merge without it" },
      { choice: "repair", label: "Another repair round" },
    ]
  );
});

// NOT-384: a UI-affecting head whose recorded CI visual evidence is `missing`
// holds at the same gate — one operator_verification action naming the head
// SHA and the missing artifacts, no merge, and crucially no repair round.
function recordVisualEvidence(
  issueId: string,
  opts: { headSha: string; state: "available" | "missing" | "failed" | "not_applicable" }
): void {
  createIssueArtifact({
    issueId,
    kind: "visual_evidence",
    content: {
      headSha: opts.headSha,
      baseSha: "base1",
      uiAffecting: true,
      state: opts.state,
      runId: opts.state === "available" || opts.state === "failed" ? 42 : null,
      artifactNames: opts.state === "available" ? ["ui-screenshots", "ui-baseline", "ui-diff"] : [],
      reason:
        opts.state === "available"
          ? null
          : opts.state === "failed"
            ? "Visual run 42 for this head concluded failure — its captures are unusable"
            : opts.state === "not_applicable"
              ? "repository has no Visual workflow (workflow visual.yml not found on the default branch) — nothing to capture"
              : "no Visual workflow run found for head abc123",
    },
    author: "system",
  });
}

function assertNoRepairWorkScheduled(issueId: string): void {
  const pending = listWorkItemsForIssue(issueId).filter(
    (item) => item.status === "pending" || item.status === "leased"
  );
  assert.deepEqual(
    pending.map((item) => item.kind),
    [],
    "missing visual evidence must never schedule a repair round"
  );
}

for (const state of ["missing", "failed"] as const) {
  test(`NOT-384: ${state} visual evidence on a UI head raises operator_verification and never a repair round`, async () => {
    let merges = 0;
    setMergePrForTests(async () => {
      merges += 1;
      return { ok: true };
    });

    const issueId = newIssue("It works");
    startWorkflow(issueId);
    recordVisualEvidence(issueId, { headSha: "abc123", state });
    const result = await approve(issueId);

    assert.equal(result.applied, true);
    if (result.applied) {
      assert.equal(result.issueStatus, "needs_human");
      assert.equal(result.nextWorkItemId, null, "the gate queues no repair round");
      assert.ok(result.humanActionId);
    }
    assert.equal(merges, 0, "the merge adapter must not run behind the gate");
    assertNoRepairWorkScheduled(issueId);

    const action = openOperatorAction(issueId);
    assert.match(action.question, /abc123/, "the action names the head SHA");
    assert.match(action.question, /ui-screenshots/, "the action names the missing artifacts");
    assert.match(action.question, new RegExp(state), "the action names the evidence state");
    const evidence = JSON.parse(action.evidenceJson!) as {
      operatorVerification: {
        headSha: string;
        visualEvidence: { state: string; headSha: string; missingArtifacts: string[] };
      };
    };
    assert.equal(evidence.operatorVerification.headSha, "abc123");
    assert.equal(evidence.operatorVerification.visualEvidence.state, state);
    assert.ok(evidence.operatorVerification.visualEvidence.missingArtifacts.length > 0);
    const options = JSON.parse(action.responseOptionsJson!) as Array<{ choice: string }>;
    assert.deepEqual(
      options.map((o) => o.choice),
      ["verified", "waive", "repair"]
    );
  });
}

test("NOT-384: available visual evidence on a UI head merges normally", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue("It works");
  startWorkflow(issueId);
  recordVisualEvidence(issueId, { headSha: "abc123", state: "available" });
  const result = await approve(issueId);

  assert.equal(result.applied, true);
  if (result.applied) assert.equal(result.issueStatus, "done");
  assert.deepEqual(calls, [{ cwd: managedCwd, number: 42, expectedHeadSha: "abc123", repo: "github.com/acme/app" }]);
  assert.equal(getIssue(issueId)!.status, "done");
});

test("NOT-538: not_applicable visual evidence (no Visual workflow) on a UI head merges normally", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue("It works");
  startWorkflow(issueId);
  recordVisualEvidence(issueId, { headSha: "abc123", state: "not_applicable" });
  const result = await approve(issueId);

  assert.equal(result.applied, true);
  if (result.applied) assert.equal(result.issueStatus, "done");
  assert.deepEqual(calls, [{ cwd: managedCwd, number: 42, expectedHeadSha: "abc123", repo: "github.com/acme/app" }]);
  assert.equal(getIssue(issueId)!.status, "done");
});

test("NOT-575: an [agent] criterion that merely mentions [operator] never opens the gate", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  // The NOT-568 shape: the [agent] criterion's prose contains the string
  // [operator], but its trailing tag is [agent] — not a gate.
  const issueId = newIssue(
    [
      "- [ ] Verify the [operator] handoff renders for the agent review [agent]",
      "  Evidence: agent run | run the render test | green",
      "- [ ] Docs describe the probe [agent]",
      "  Evidence: doc review | read the probe doc | command documented",
    ].join("\n")
  );
  startWorkflow(issueId);
  const result = await approve(issueId);

  assert.equal(result.applied, true);
  if (result.applied) {
    assert.equal(result.issueStatus, "done");
    assert.equal(result.instanceCompleted, true);
  }
  assert.deepEqual(calls, [{ cwd: managedCwd, number: 42, expectedHeadSha: "abc123", repo: "github.com/acme/app" }]);
  assert.equal(getIssue(issueId)!.status, "done");
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    0
  );
});

test("NOT-575: a trailing-[operator] criterion with an Evidence line gates with the evidence in the action", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  const issueId = newIssue(
    [
      "- [ ] Agent can list sessions from the registry [agent]",
      "  Evidence: unit tests | run the registry suite | green",
      "- [ ] Operator can sign in with SSO and see the org dashboard [operator]",
      "  Evidence: operator run | `npm run probe:sso -- --env staging` | dashboard lists orgs",
    ].join("\n")
  );
  startWorkflow(issueId);
  await approve(issueId);

  assert.equal(calls.length, 0, "the merge adapter must not run behind the gate");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const action = openOperatorAction(issueId);
  assert.match(action.question, /sign in with SSO and see the org dashboard \[operator\]/);
  assert.match(action.question, /Evidence: operator run \| `npm run probe:sso -- --env staging`/);
  assert.doesNotMatch(action.question, /list sessions from the registry/);
  const evidence = JSON.parse(action.evidenceJson!) as {
    operatorVerification: { headSha: string; criteria: Array<{ text: string; commands: string[] }> };
  };
  assert.equal(evidence.operatorVerification.headSha, "abc123");
  assert.equal(evidence.operatorVerification.criteria.length, 1);
  assert.deepEqual(evidence.operatorVerification.criteria[0]!.commands, [
    "Evidence: operator run | `npm run probe:sso -- --env staging` | dashboard lists orgs",
  ]);

  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "verified", {
    note: "SSO login OK — org dashboard listed 3 orgs.",
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.issueStatus, "done");
  assert.equal(calls.length, 1);
  assert.equal(getIssue(issueId)!.status, "done");
});

test("NOT-575: a result recorded for only one of two [operator] criteria still blocks the merge", async () => {
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: true };
  });

  const issueId = newIssue(
    [
      "- [ ] Operator can sign in with SSO [operator]",
      "  Evidence: operator run | `npm run probe:sso` | dashboard shown",
      "- [ ] Operator can complete a paid checkout [operator]",
      "  Evidence: operator run | `npm run probe:checkout` | receipt shown",
    ].join("\n")
  );
  startWorkflow(issueId);
  await approve(issueId);
  assert.equal(merges, 0);
  const action = openOperatorAction(issueId);
  const evidence = JSON.parse(action.evidenceJson!) as {
    operatorVerification: { criteria: Array<{ text: string }> };
  };
  assert.equal(evidence.operatorVerification.criteria.length, 2);

  // A result covering only the first criterion (same head) must not release
  // the second — the gate still holds and reuses the open action.
  createIssueArtifact({
    issueId,
    kind: "operator_verification",
    author: "human",
    content: {
      headSha: "abc123",
      note: "SSO login OK.",
      verifiedBy: "op",
      verifiedAt: new Date().toISOString(),
      criteria: ["Operator can sign in with SSO [operator]"],
    },
  });
  const stillBlocked = await finalizeAutoMerge(issueId);
  assert.equal(stillBlocked.issueStatus, "needs_human");
  assert.equal(stillBlocked.humanActionId, action.id, "the same head reuses the open action");
  assert.equal(merges, 0);

  // Resolving the gated action covers both listed criteria and merges.
  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "verified", {
    note: "SSO login OK; paid checkout receipt shown.",
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.issueStatus, "done");
  assert.equal(merges, 1);
  const stored = listArtifactsForIssueByKind(issueId, "operator_verification");
  // Newest first: [0] is the resolve-recorded result covering both criteria.
  const recorded = JSON.parse(stored[0]!.contentJson!) as { criteria: string[] };
  assert.deepEqual(recorded.criteria, [
    "Operator can sign in with SSO [operator]",
    "Operator can complete a paid checkout [operator]",
  ]);
});

test("NOT-575: a trailing-[operator] contract criterion gates even when the AC string diverges", async () => {
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: true };
  });

  // The contract carries the genuine trailing-[operator] tag while an
  // explicitly-provided AC string has no tags at all — the gate must still
  // flag the contract criterion (the Agent Deck program's missed-gate shape).
  const description = [
    "Ship the SSO probe.",
    "",
    "## Builder execution mode",
    "bug fix",
    "",
    "## Non-goals",
    "- Rewriting the installer",
    "",
    "## Exit predicate",
    "SSO sign-in works with operator proof.",
    "",
    "## One-PR stopping point",
    "Stop after the probe lands.",
    "",
    "## Acceptance criteria",
    "- [ ] Agent lists sessions [agent]",
    "  Evidence: unit tests | run the registry suite | green",
    "- [ ] Operator signs in with SSO [operator]",
    "  Evidence: operator run | paste the output | dashboard shown",
    "",
  ].join("\n");
  const issueId = createIssue({
    title: "SSO probe",
    description,
    acceptanceCriteria: "- [ ] Agent lists sessions\n- [ ] Operator signs in with SSO",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
    autoMerge: true,
  }).id;
  startWorkflow(issueId);
  await approve(issueId);

  assert.equal(merges, 0, "the contract-tagged criterion must gate");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const action = openOperatorAction(issueId);
  assert.match(action.question, /Operator signs in with SSO \[operator\]/);

  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "verified", {
    note: "SSO login OK — dashboard shown.",
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.issueStatus, "done");
  assert.equal(merges, 1);
});

test("NOT-575 repair 2: a Linear-escaped trailing \\[operator\\] gates and merges after verify", async () => {
  const calls: Array<{ cwd: string; number: number; expectedHeadSha: string; repo?: string }> = [];
  setMergePrForTests(async (opts) => {
    calls.push(opts);
    return { ok: true };
  });

  // The NOT-567/569-572 shape: Linear escapes the tag brackets, so the
  // frozen text ends in `\]` — the gate must still flag the genuine
  // operator criterion, while the escaped `\[agent\]` criterion whose prose
  // mentions [operator] (the NOT-568 shape) must not appear in the action.
  const issueId = newIssue(
    [
      "- [ ] Verify the `[operator]` handoff renders for the agent review \\[agent\\]",
      "  Evidence: agent run | run the render test | green",
      "- [ ] Operator can sign in with SSO and see the org dashboard \\[operator\\]",
      "  Evidence: operator run | `npm run probe:sso -- --env staging` | dashboard lists orgs",
    ].join("\n")
  );
  startWorkflow(issueId);
  await approve(issueId);

  assert.equal(calls.length, 0, "the merge adapter must not run behind the gate");
  assert.equal(getIssue(issueId)!.status, "needs_human");
  const action = openOperatorAction(issueId);
  assert.match(action.question, /sign in with SSO and see the org dashboard/);
  assert.doesNotMatch(action.question, /handoff renders for the agent review/);
  const evidence = JSON.parse(action.evidenceJson!) as {
    operatorVerification: { headSha: string; criteria: Array<{ text: string; commands: string[] }> };
  };
  assert.equal(evidence.operatorVerification.headSha, "abc123");
  assert.equal(evidence.operatorVerification.criteria.length, 1);
  assert.deepEqual(evidence.operatorVerification.criteria[0]!.commands, [
    "Evidence: operator run | `npm run probe:sso -- --env staging` | dashboard lists orgs",
  ]);

  const resolved = await resolveHumanActionAndAdvanceAsync(action.id, "op", "verified", {
    note: "SSO login OK — org dashboard listed 3 orgs.",
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.issueStatus, "done");
  assert.equal(calls.length, 1);
  assert.equal(getIssue(issueId)!.status, "done");
});

test("NOT-384: [operator] criteria plus a visual hold raise one action naming both", async () => {
  let merges = 0;
  setMergePrForTests(async () => {
    merges += 1;
    return { ok: true };
  });

  const issueId = newIssue();
  startWorkflow(issueId);
  recordVisualEvidence(issueId, { headSha: "abc123", state: "missing" });
  await approve(issueId);

  assert.equal(merges, 0);
  const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1, "criteria and visual hold share one action for the head");
  assert.equal(open[0]!.actionType, "operator_verification");
  assert.match(open[0]!.question, /sign in with SSO/);
  assert.match(open[0]!.question, /ui-screenshots/);
  const evidence = JSON.parse(open[0]!.evidenceJson!) as {
    operatorVerification: { criteria: unknown[]; visualEvidence: { state: string } };
  };
  assert.equal(evidence.operatorVerification.criteria.length, 1);
  assert.equal(evidence.operatorVerification.visualEvidence.state, "missing");

  // One recorded result releases the combined action — a second finalize for
  // the same head reuses it instead of raising another.
  const again = await finalizeAutoMerge(issueId);
  assert.equal(again.humanActionId, open[0]!.id);
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open").length,
    1
  );
  assert.equal(merges, 0);
});
