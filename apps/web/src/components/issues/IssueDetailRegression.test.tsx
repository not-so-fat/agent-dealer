// NOT-174 regression: the existing Issue Detail strips (live/failure vocabulary,
// timeline labels, status badges) keep working alongside Execution analysis.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
// node --import tsx compiles JSX in classic mode: components reference the
// React global at render time. (Under automatic JSX runtimes this is inert.)
(globalThis as { React?: unknown }).React ??= React;
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type {
  AgentWithHealth,
  HumanAction,
  Issue,
  WorkflowEvent,
  WorkflowInstance,
  WorkerSession,
} from "@agent-dealer/shared";
import type { IssueDetail as WebIssueDetail } from "../../api.js";
import IssueTimeline from "./IssueTimeline.js";
import IssueStatusBadge from "./IssueStatusBadge.js";
import IssueDetailBody, {
  CloseIssueConfirmation,
  DeleteIssueConfirmation,
  deleteConfirmationToken,
  executeAutoMergePolicyFlow,
  executeDeleteIssueFlow,
  isDeleteConfirmationSatisfied,
  type DeleteIssueFlowDeps,
} from "./IssueDetailBody.js";
import IssueConfigurationSection, { AutoMergePolicyControl, IssueConfigurationEditor } from "./IssueConfiguration.js";

function event(extra: Partial<WorkflowEvent>): WorkflowEvent {
  return {
    id: "evt-1",
    issueId: "issue-1",
    workflowInstanceId: null,
    type: "worker.failed",
    actorType: "developer",
    actorRef: "agent-1",
    round: 1,
    workerSessionId: null,
    stage: "developing",
    idempotencyKey: null,
    causationEventId: null,
    ts: "2026-09-20T10:00:00.000Z",
    payloadJson: null,
    artifactRef: null,
    ...extra,
  };
}

test("empty timeline keeps its empty state", () => {
  const html = renderToStaticMarkup(<IssueTimeline events={[]} />);
  assert.match(html, /No activity yet/);
});

test("worker failed/started events keep role-aware labels", () => {
  const html = renderToStaticMarkup(
    <IssueTimeline
      events={[
        event({ id: "a", type: "worker.failed", round: 2 }),
        event({ id: "b", type: "worker.started", actorType: "reviewer", round: 1 }),
        event({ id: "c", type: "workflow.started", actorType: "system", actorRef: null }),
      ]}
    />
  );
  assert.match(html, /Developer failed \(round 2\)/);
  assert.match(html, /Reviewer started \(round 1\)/);
  assert.match(html, /Workflow started/);
});

test("deck-unavailable deferral still reads as waiting, not a worker problem", () => {
  const html = renderToStaticMarkup(
    <IssueTimeline
      events={[
        event({
          id: "d",
          type: "worker.deferred",
          payloadJson: JSON.stringify({ outcome: "deck_unavailable" }),
        }),
      ]}
    />
  );
  assert.match(html, /Waiting for Agent Deck/);
});

test("review verdicts keep their handoff rendering", () => {
  const html = renderToStaticMarkup(
    <IssueTimeline
      events={[
        event({
          id: "r",
          type: "review.submitted",
          actorType: "reviewer",
          payloadJson: JSON.stringify({ verdict: "changes_requested", findings: [{ severity: "major" }] }),
        }),
      ]}
    />
  );
  assert.match(html, /changes requested/);
  assert.match(html, /1 finding/);
});

function issueFixture(extra: Partial<Issue> = {}): Issue {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    source: "manual",
    externalId: null,
    externalLabel: null,
    externalUrl: null,
    title: "Fix the retry badge",
    description: "Make the retry say what it kept.",
    acceptanceCriteria: "Operator sees preserved kinds.",
    repo: "github.com/owner/repo",
    baseBranch: "main",
    status: "ready",
    currentOwner: "developer",
    currentIntent: null,
    developerAgentId: null,
    reviewerAgentId: null,
    maxReviewRounds: 3,
    currentRound: 1,
    maxInfraAttempts: 2,
    infraAttempts: 0,
    maxCiAttempts: 3,
    ciAttempts: 0,
    branch: "dealer/issue-1",
    baseSha: null,
    headSha: null,
    prNumber: null,
    prUrl: null,
    autoMerge: false,
    createdAt: "2026-09-20T09:00:00.000Z",
    updatedAt: "2026-09-20T10:00:00.000Z",
    ...extra,
  };
}

function sessionFixture(extra: Partial<WorkerSession> = {}): WorkerSession {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    issueId: "11111111-1111-4111-8111-111111111111",
    role: "developer",
    round: 1,
    agentId: null,
    runtime: "claude_code",
    model: "opus-4",
    budgetJson: null,
    worktreePath: "/tmp/wt/issue-1",
    inputSha: null,
    status: "running",
    sessionRef: null,
    logPath: "/tmp/logs/session-1.log",
    exitCode: null,
    deckCorrelationId: null,
    queuedAtRunner: null,
    errorJson: null,
    metadataJson: null,
    profileSnapshotJson: null,
    processPid: 1234,
    processOwner: "coordinator",
    processStartedAt: null,
    createdAt: "2026-09-20T09:30:00.000Z",
    startedAt: "2026-09-20T09:31:00.000Z",
    heartbeatAt: "2026-09-20T10:00:00.000Z",
    completedAt: null,
    updatedAt: "2026-09-20T10:00:00.000Z",
    ...extra,
  };
}

function detailFixture(extra: Partial<WebIssueDetail> = {}): WebIssueDetail {
  return {
    issue: issueFixture(),
    timeline: [],
    humanActions: [],
    findings: [],
    usageSummary: { totalCostUsd: 1.23, totalDurationMs: 600_000, totalTokensIn: 12_000, totalTokensOut: 4_000 },
    readiness: { ok: true, missing: [] },
    humanWaitMs: 0,
    interventionCount: 0,
    latestWorkflowInstance: null,
    ...extra,
  };
}

function renderBody(detail: WebIssueDetail, agents: AgentWithHealth[] = []): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <IssueDetailBody
        issueId="11111111-1111-4111-8111-111111111111"
        detail={detail}
        agents={agents}
        onHumanActionsChanged={() => {}}
        refresh={() => {}}
        onError={() => {}}
      />
    </MemoryRouter>,
  );
}

test("live strip keeps running-session vocabulary, progress, and branch tip", () => {
  const instance: WorkflowInstance = {
    id: "33333333-3333-4333-8333-333333333333",
    issueId: "11111111-1111-4111-8111-111111111111",
    workflowVersion: "v1",
    startedAt: "2026-09-20T09:30:00.000Z",
    completedAt: null,
    outcome: null,
  };
  const html = renderBody(
    detailFixture({
      issue: issueFixture({ status: "developing", currentIntent: "Working on the fix" }),
      latestWorkflowInstance: instance,
      activeWorkerSession: sessionFixture(),
      liveProgress: "Writing the retry badge",
      branchTipStatus: {
        branch: "dealer/issue-1",
        state: "ahead",
        commitsAhead: 2,
        tipLabel: "2 ahead",
        restartRisk: false,
        worktree: null,
      },
    }),
  );
  assert.match(html, /Running now/);
  assert.match(html, /Last progress: Writing the retry badge/);
  assert.match(html, /Branch tip: 2 ahead/);
  assert.match(html, /Heartbeat/);
  assert.doesNotMatch(html, /Latest session failure/);
});

test("failure strip keeps the latest failure with branch tip and log", () => {
  const html = renderBody(
    detailFixture({
      issue: issueFixture({ status: "repairing" }),
      latestSessionFailure: {
        reason: "npm test timed out after 300s",
        when: "2026-09-20T10:00:00.000Z",
        role: "developer",
        outcome: "failed",
        sessionId: "session-1",
        logPath: "/tmp/logs/session-1.log",
        infraAttempts: 1,
        maxInfraAttempts: 3,
      },
      branchTipStatus: {
        branch: "dealer/issue-1",
        state: "empty",
        commitsAhead: 0,
        tipLabel: "no tip yet",
        restartRisk: true,
        worktree: null,
      },
    }),
  );
  assert.match(html, /Latest session failure/);
  assert.match(html, /npm test timed out/);
  assert.match(html, /Branch tip: no tip yet/);
  assert.match(html, /restart risk/);
  assert.doesNotMatch(html, /Running now/);
});

test("branch-tip panel mounts when no live or failure strip owns the slot", () => {
  const html = renderBody(
    detailFixture({
      issue: issueFixture({ status: "reviewing" }),
      branchTipStatus: {
        branch: "dealer/issue-1",
        state: "ahead",
        commitsAhead: 1,
        tipLabel: "1 ahead",
        restartRisk: false,
        worktree: null,
      },
    }),
  );
  assert.match(html, /Branch tip/);
  assert.match(html, /1 ahead/);
});

test("ready issue keeps its action controls", () => {
  const html = renderBody(detailFixture({ issue: issueFixture({ status: "ready" }) }));
  assert.match(html, /Run next/);
  assert.match(html, /Execute now/);
  assert.match(html, /Add to queue/);
});

test("NOT-789: capacity_recheck on a healthy developer does not block Run next or Execute now", () => {
  const museDev = agentFixture({
    runtime: "muse_code",
    name: "Muse Dev",
    healthy: true,
    issues: [
      {
        code: "capacity_recheck",
        message: "Muse Code capacity check pending until 5:40 PM",
        capRetryUntil: "2026-12-08T17:40:27.922Z",
      },
    ],
  });
  const html = renderBody(
    detailFixture({ issue: configuredIssue({ status: "ready" }) }),
    [museDev, REV],
  );
  assert.doesNotMatch(html, /Fix before Start/);
  assert.doesNotMatch(html, /disabled=""[^>]*>[\s\S]*Run next/);
  assert.doesNotMatch(html, /disabled=""[^>]*>[\s\S]*Execute now/);
});

test("unready issue keeps its edit control", () => {
  const html = renderBody(
    detailFixture({
      issue: issueFixture({ status: "ready" }),
      readiness: { ok: false, missing: ["acceptance criteria"] },
    }),
  );
  assert.match(html, /Edit title \/ description \/ acceptance criteria/);
  assert.match(html, /Not startable yet/);
});

test("open human action keeps its question and server-declared choices", () => {
  const action: HumanAction = {
    id: "44444444-4444-4444-8444-444444444444",
    issueId: "11111111-1111-4111-8111-111111111111",
    runId: null,
    workflowInstanceId: null,
    actionType: "policy_escalation",
    reason: "needs a human call",
    question: "Allow the deploy?",
    evidenceJson: null,
    responseOptionsJson: JSON.stringify([
      { choice: "approve", label: "Approve" },
      { choice: "deny", label: "Deny" },
    ]),
    continuationPreviewJson: null,
    requestId: null,
    status: "open",
    resolutionJson: null,
    resolvedBy: null,
    requestedAt: "2026-09-20T09:45:00.000Z",
    resolvedAt: null,
  };
  const html = renderBody(
    detailFixture({ issue: issueFixture({ status: "needs_human" }), humanActions: [action] }),
  );
  assert.match(html, /Human action needed/);
  assert.match(html, /Allow the deploy\?/);
  assert.match(html, /Approve/);
});

test("evidence panel, timeline, analysis section, and guidance mount together", () => {
  const html = renderBody(
    detailFixture({
      issue: issueFixture({ status: "developing" }),
      timeline: [event({ id: "a", type: "worker.failed", round: 2 })],
    }),
  );
  assert.match(html, /Evidence &amp; raw trace/);
  assert.match(html, /Developer failed \(round 2\)/);
  assert.match(html, /Execution analysis/);
  assert.match(html, /Guide this issue/);
});

test("status badges keep every status label", () => {
  const cases = [
    ["ready", "Ready"],
    ["developing", "Developing"],
    ["reviewing", "Reviewing"],
    ["repairing", "Repairing"],
    ["final_review", "Final review"],
    ["needs_human", "Needs human"],
    ["done", "Done"],
    ["closed", "Closed"],
  ] as const;
  for (const [status, label] of cases) {
    const html = renderToStaticMarkup(<IssueStatusBadge status={status} />);
    assert.match(html, new RegExp(label), `badge for ${status}`);
  }
});

// NOT-240: execution configuration fixtures.
const DEV_ID = "55555555-5555-4555-8555-555555555555";
const REV_ID = "66666666-6666-4666-8666-666666666666";

function agentFixture(extra: Partial<AgentWithHealth> = {}): AgentWithHealth {
  return {
    id: DEV_ID,
    name: "Cursor Dev",
    runtime: "cursor_local",
    workspaceRoot: null,
    deckId: null,
    deckName: null,
    playbookId: null,
    defaultPlanModel: null,
    defaultExecuteModel: null,
    defaultPlanBudgetJson: null,
    defaultExecuteBudgetJson: null,
    defaultModel: null,
    defaultEffort: null,
    defaultBudgetJson: null,
    purpose: null,
    playbookIdsJson: null,
    externalMemoryRefsJson: null,
    permissionPolicyJson: null,
    isBuiltin: false,
    createdAt: "2026-09-20T09:00:00.000Z",
    updatedAt: "2026-09-20T10:00:00.000Z",
    healthy: true,
    issues: [],
    ...extra,
  };
}

const DEV = agentFixture();
const REV = agentFixture({ id: REV_ID, name: "Codex Rev", runtime: "codex_local" });

function configuredIssue(extra: Partial<Issue> = {}): Issue {
  return issueFixture({
    repo: "github.com/owner/repo",
    developerAgentId: DEV_ID,
    reviewerAgentId: REV_ID,
    ...extra,
  });
}

test("configuration section shows repository, developer, and reviewer without expansion", () => {
  const html = renderBody(detailFixture({ issue: configuredIssue() }), [DEV, REV]);
  assert.match(html, /Configuration/);
  assert.match(html, /github\.com\/owner\/repo/);
  assert.match(html, /Cursor Dev/);
  assert.match(html, /Cursor/);
  assert.match(html, /Codex Rev/);
  assert.match(html, /Codex/);
});

test("missing agent profiles render an explicit unavailable state", () => {
  const html = renderBody(detailFixture({ issue: configuredIssue() }), []);
  assert.match(html, /Configuration/);
  assert.match(html, /Unavailable/);
});

test("unqueued ready issue can open the configuration editor", () => {
  const html = renderBody(
    detailFixture({ issue: configuredIssue({ status: "ready" }), queued: false, queueEntry: null }),
    [DEV, REV],
  );
  assert.match(html, /Edit configuration/);
});

test("queued ready issue can open the configuration editor without losing its wait reason", () => {
  const html = renderBody(
    detailFixture({
      issue: configuredIssue({ status: "ready" }),
      queued: true,
      queueEntry: { position: 2, waitReason: "waiting for slot" },
    }),
    [DEV, REV],
  );
  assert.match(html, /Edit configuration/);
  assert.match(html, /position 2/);
  assert.match(html, /waiting for slot/);
});

test("in-flight and terminal issues render configuration read-only", () => {
  const activeInstance: WorkflowInstance = {
    id: "33333333-3333-4333-8333-333333333333",
    issueId: "11111111-1111-4111-8111-111111111111",
    workflowVersion: "v1",
    startedAt: "2026-09-20T09:30:00.000Z",
    completedAt: null,
    outcome: null,
  };
  const cases: Array<{ status: Issue["status"]; active: boolean }> = [
    { status: "developing", active: true },
    { status: "reviewing", active: true },
    { status: "repairing", active: true },
    { status: "done", active: false },
    { status: "closed", active: false },
  ];
  for (const { status, active } of cases) {
    const html = renderBody(
      detailFixture({
        issue: configuredIssue({ status }),
        latestWorkflowInstance: active ? activeInstance : null,
      }),
      [DEV, REV],
    );
    assert.match(html, /Configuration/, `config visible for ${status}`);
    assert.match(html, /github\.com\/owner\/repo/, `repo visible for ${status}`);
    assert.doesNotMatch(html, /Edit configuration/, `no edit affordance for ${status}`);
  }
});

test("configuration editor edits repository and both agents together", () => {
  const html = renderToStaticMarkup(
    <IssueConfigurationEditor
      agents={[DEV, REV]}
      initialRepo="github.com/owner/repo"
      initialDeveloperId={DEV_ID}
      initialReviewerId={REV_ID}
      busy={false}
      onSave={() => {}}
      onCancel={() => {}}
    />,
  );
  assert.match(html, /github\.com\/owner\/repo/);
  assert.match(html, /Cursor Dev/);
  assert.match(html, /Codex Rev/);
  assert.match(html, /Save configuration/);
});

test("refreshed detail after admission wins the race renders configuration read-only", () => {
  // The editor was open on a `ready` issue; admission started the workflow elsewhere.
  // Save answers 409 and refresh() lands here: same configuration, no edit affordance,
  // and the frozen workflow snapshot is what the operator now sees.
  const html = renderBody(
    detailFixture({
      issue: configuredIssue({ status: "developing" }),
      latestWorkflowInstance: {
        id: "33333333-3333-4333-8333-333333333333",
        issueId: "11111111-1111-4111-8111-111111111111",
        workflowVersion: "v1",
        startedAt: "2026-09-20T09:30:00.000Z",
        completedAt: null,
        outcome: null,
      },
      queued: false,
      queueEntry: null,
    }),
    [DEV, REV],
  );
  assert.match(html, /Configuration/);
  assert.match(html, /github\.com\/owner\/repo/);
  assert.match(html, /Cursor Dev/);
  assert.doesNotMatch(html, /Edit configuration/);
});

test("configuration section stays read-only without an edit affordance after workflow start", () => {
  const html = renderToStaticMarkup(
    <IssueConfigurationSection
      issue={configuredIssue({ status: "developing" })}
      agents={[DEV, REV]}
      canEdit={false}
      editing={false}
      busy={false}
      onBeginEdit={() => {}}
      onSave={() => {}}
      onCancel={() => {}}
    />,
  );
  assert.match(html, /Configuration/);
  assert.match(html, /Cursor Dev/);
  assert.doesNotMatch(html, /Edit configuration/);
});

test("NOT-239: ready unqueued issue shows a low-prominence Close issue action, never Abort", () => {
  const html = renderBody(
    detailFixture({ issue: issueFixture({ status: "ready" }), queued: false, queueEntry: null }),
  );
  assert.match(html, /More actions/);
  assert.match(html, /Close issue/);
  assert.doesNotMatch(html, /Abort workflow/);
});

test("NOT-239: ready queued issue shows both Remove from queue and Close issue with distinct copy", () => {
  const html = renderBody(
    detailFixture({
      issue: issueFixture({ status: "ready" }),
      queued: true,
      queueEntry: { position: 2, waitReason: "waiting for slot" },
    }),
  );
  assert.match(html, /Remove from queue/);
  assert.match(html, /Close issue/);
  // Distinct explanatory copy: "do not run yet" keeps it ready, Close retires it.
  assert.match(html, /do not run yet/);
  assert.match(html, /no longer needed/);
  assert.match(html, /will never execute/);
  assert.doesNotMatch(html, /Abort workflow/);
});

test("NOT-239: close confirmation names every consequence and offers confirm and cancel", () => {
  const html = renderToStaticMarkup(
    <CloseIssueConfirmation busy={false} onConfirm={() => {}} onCancel={() => {}} />,
  );
  assert.match(html, /Close this issue\?/);
  assert.match(html, /will not execute/);
  assert.match(html, /queue entry will be removed/);
  assert.match(html, /History is retained/);
  assert.match(html, /closed work/);
  assert.match(html, /Close issue/);
  // Cancel keeps the issue: a distinct affordance that sends no request.
  assert.match(html, /Keep issue/);
});

test("NOT-239: terminal issues show neither Close issue nor Abort workflow", () => {
  for (const status of ["done", "closed"] as const) {
    const html = renderBody(detailFixture({ issue: issueFixture({ status }) }));
    assert.doesNotMatch(html, /Close issue/, `no Close for ${status}`);
    assert.doesNotMatch(html, /Abort workflow/, `no Abort for ${status}`);
    // NOT-365: Delete from Dealer owns the overflow on terminal states — the
    // More-actions area stays, with the permanent-removal action only.
    assert.match(html, /More actions/, `overflow kept for ${status}`);
    assert.match(html, /Delete from Dealer/, `Delete kept for ${status}`);
  }
});

test("NOT-239: in-flight issues keep Abort workflow and never show the pre-execution Close", () => {
  const activeInstance: WorkflowInstance = {
    id: "33333333-3333-4333-8333-333333333333",
    issueId: "11111111-1111-4111-8111-111111111111",
    workflowVersion: "v1",
    startedAt: "2026-09-20T09:30:00.000Z",
    completedAt: null,
    outcome: null,
  };
  for (const status of ["developing", "reviewing", "repairing", "final_review", "needs_human"] as const) {
    const html = renderBody(
      detailFixture({
        issue: issueFixture({ status }),
        latestWorkflowInstance: status === "needs_human" ? null : activeInstance,
      }),
    );
    assert.doesNotMatch(html, /Close issue/, `no pre-execution Close for ${status}`);
    assert.doesNotMatch(html, /More actions/, `no overflow for ${status}`);
    if (status !== "needs_human") {
      assert.match(html, /Abort workflow/, `Abort kept for ${status}`);
    }
  }
});

test("NOT-239: close has no shortcut on list, queue, or bulk surfaces", async () => {
  // Structural guard: the only non-test web source allowed to surface the Close
  // action is the Issue Detail body (secondary area) — the API client exposes
  // `closeIssue` (no space) for it, and list/queue/bulk surfaces name nothing.
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { join, relative } = await import("node:path");
  const srcDir = fileURLToPath(new URL("../../", import.meta.url));
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(name) || /\.test\./.test(name)) continue;
      if (readFileSync(full, "utf8").includes("Close issue")) hits.push(relative(srcDir, full));
    }
  };
  walk(srcDir);
  assert.deepEqual(hits.sort(), ["components/issues/IssueDetailBody.tsx"]);
});

test("timeline renders configuration updates with their label", () => {
  const html = renderToStaticMarkup(
    <IssueTimeline
      events={[
        event({
          id: "cfg",
          type: "issue.reassigned",
          actorType: "human",
          stage: "ready",
          payloadJson: JSON.stringify({
            fromRepo: "github.com/owner/old",
            toRepo: "github.com/owner/repo",
            fromDeveloperAgentId: DEV_ID,
            toDeveloperAgentId: DEV_ID,
            fromReviewerAgentId: REV_ID,
            toReviewerAgentId: REV_ID,
          }),
        }),
      ]}
    />,
  );
  assert.match(html, /Configuration updated/);
});

// NOT-363: source reload + always-available pre-execution task editor.
function linearIssue(extra: Partial<Issue> = {}): Issue {
  return issueFixture({
    source: "linear",
    externalId: "linear-uuid-1",
    externalLabel: "NOT-123",
    externalUrl: "https://linear.app/not-so-fat/issue/NOT-123/x",
    ...extra,
  });
}

test("NOT-363: ready Linear issue with passing readiness offers edit and Reload from Linear", () => {
  const html = renderBody(detailFixture({ issue: linearIssue({ status: "ready" }) }));
  assert.match(html, /Edit title \/ description \/ acceptance criteria/);
  assert.match(html, /Reload from Linear/);
});

test("NOT-363: ready manual issue offers the editor but no Reload from Linear", () => {
  const html = renderBody(detailFixture({ issue: issueFixture({ status: "ready" }) }));
  assert.match(html, /Edit title \/ description \/ acceptance criteria/);
  assert.doesNotMatch(html, /Reload from Linear/);
});

test("NOT-363: Linear issue with an active workflow offers neither reload nor pre-execution edit", () => {
  const html = renderBody(
    detailFixture({
      issue: linearIssue({ status: "developing" }),
      latestWorkflowInstance: {
        id: "33333333-3333-4333-8333-333333333333",
        issueId: "11111111-1111-4111-8111-111111111111",
        workflowVersion: "v1",
        startedAt: "2026-09-20T09:30:00.000Z",
        completedAt: null,
        outcome: null,
      },
    }),
  );
  assert.doesNotMatch(html, /Reload from Linear/);
  assert.doesNotMatch(html, /Edit title \/ description \/ acceptance criteria/);
});

test("NOT-363: Linear issue with a running worker keeps the editor but hides Reload from Linear", () => {
  const html = renderBody(
    detailFixture({
      issue: linearIssue({ status: "ready" }),
      activeWorkerSession: sessionFixture(),
    }),
  );
  assert.match(html, /Edit title \/ description \/ acceptance criteria/);
  assert.doesNotMatch(html, /Reload from Linear/);
});

test("NOT-363: timeline renders source reloads with their label", () => {
  const html = renderToStaticMarkup(
    <IssueTimeline
      events={[
        event({
          id: "src",
          type: "issue.source_reloaded",
          actorType: "human",
          stage: "ready",
          payloadJson: JSON.stringify({ source: "linear", externalLabel: "NOT-123" }),
        }),
      ]}
    />,
  );
  assert.match(html, /Task text reloaded from Linear/);
});

// NOT-365: Dealer-local hard delete — a separate low-prominence action that
// never touches the Linear ticket.

test("NOT-365: ready issue keeps Close issue and gains a separate Delete from Dealer", () => {
  const html = renderBody(
    detailFixture({ issue: issueFixture({ status: "ready" }), queued: false, queueEntry: null }),
  );
  assert.match(html, /More actions/);
  assert.match(html, /Close issue/);
  assert.match(html, /Delete from Dealer/);
  // Permanent-removal copy lives beside (never inside) the Close confirmation.
  assert.match(html, /permanently removes the local issue/);
  assert.doesNotMatch(html, /Abort workflow/);
});

test("NOT-365: delete confirmation requires the external label and spares the Linear ticket", () => {
  const html = renderToStaticMarkup(
    <DeleteIssueConfirmation
      expectedToken="NOT-123"
      externalLabel="NOT-123"
      busy={false}
      onConfirm={() => {}}
      onCancel={() => {}}
    />,
  );
  assert.match(html, /Delete this issue from Dealer\?/);
  assert.match(html, /permanently deletes the Dealer-local issue/);
  assert.match(html, /history, evidence, and files/);
  assert.match(html, /cannot be recovered/);
  assert.match(html, /The Linear ticket NOT-123 will not be deleted/);
  assert.match(html, /NOT-123/);
  // The confirm control starts disabled: an empty typed value never matches.
  assert.match(html, /disabled/);
  assert.match(html, /Keep issue/);
});

test("NOT-365: delete confirmation for a manual issue names the Dealer id instead", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  assert.equal(deleteConfirmationToken({ id, externalLabel: null }), id);
  assert.equal(
    deleteConfirmationToken({ id, externalLabel: "NOT-123" }),
    "NOT-123",
  );
  const html = renderToStaticMarkup(
    <DeleteIssueConfirmation
      expectedToken={id}
      externalLabel={null}
      busy={false}
      onConfirm={() => {}}
      onCancel={() => {}}
    />,
  );
  assert.match(html, /There is no linked Linear ticket to affect/);
  assert.doesNotMatch(html, /will not be deleted/);
});

test("NOT-365: typed delete confirmation is an exact match — mismatch stays disabled", () => {
  assert.equal(isDeleteConfirmationSatisfied("NOT-123", "NOT-123"), true);
  assert.equal(isDeleteConfirmationSatisfied("", "NOT-123"), false);
  assert.equal(isDeleteConfirmationSatisfied("not-123", "NOT-123"), false);
  assert.equal(isDeleteConfirmationSatisfied("NOT-123 ", "NOT-123"), false);
  assert.equal(isDeleteConfirmationSatisfied(" NOT-123", "NOT-123"), false);
  assert.equal(isDeleteConfirmationSatisfied("NOT-124", "NOT-123"), false);
});

test("NOT-365: active and parked issues show no Delete from Dealer", () => {
  const activeInstance: WorkflowInstance = {
    id: "33333333-3333-4333-8333-333333333333",
    issueId: "11111111-1111-4111-8111-111111111111",
    workflowVersion: "v1",
    startedAt: "2026-09-20T09:30:00.000Z",
    completedAt: null,
    outcome: null,
  };
  for (const status of ["developing", "reviewing", "repairing", "final_review", "needs_human"] as const) {
    const html = renderBody(
      detailFixture({
        issue: issueFixture({ status }),
        latestWorkflowInstance: status === "needs_human" ? null : activeInstance,
      }),
    );
    assert.doesNotMatch(html, /Delete from Dealer/, `no Delete for ${status}`);
    assert.doesNotMatch(html, /permanently removes the local issue/, `no delete copy for ${status}`);
  }
});

test("NOT-365: delete has no shortcut on list, queue, or bulk surfaces", async () => {
  // Structural guard mirroring the NOT-239 Close check: the only non-test web
  // source allowed to surface the Delete action is the Issue Detail body
  // (secondary area) — the API client exposes `deleteDealerIssue` (no spaces)
  // for it, the list page only renders the post-delete *notice*, and
  // list/queue/bulk surfaces name nothing.
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { join, relative } = await import("node:path");
  const srcDir = fileURLToPath(new URL("../../", import.meta.url));
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(ts|tsx)$/.test(name) || /\.test\./.test(name)) continue;
      if (readFileSync(full, "utf8").includes("Delete from Dealer")) hits.push(relative(srcDir, full));
    }
  };
  walk(srcDir);
  assert.deepEqual(hits.sort(), ["components/issues/IssueDetailBody.tsx"]);
});

test("NOT-365: successful delete navigates to the list with the Linear-sparing notice", async () => {
  // No DOM harness exists in this repo (server-rendered assertions only), so
  // the suite drives the exact flow `doDelete` delegates to — stubbed
  // collaborators, real sequencing, copy, and navigation contract.
  const calls: string[] = [];
  const navigations: Array<{ to: string; notice: string }> = [];
  const deps: DeleteIssueFlowDeps = {
    removeIssue: async (id) => {
      calls.push(`remove:${id}`);
      return { residualPaths: [] };
    },
    navigateToIssues: (notice) => {
      navigations.push({ to: "/issues", notice });
    },
    onHumanActionsChanged: () => calls.push("humanActions"),
    closeConfirmation: () => calls.push("close"),
    reportError: () => calls.push("error"),
    refresh: () => calls.push("refresh"),
  };
  const outcome = await executeDeleteIssueFlow(
    "11111111-1111-4111-8111-111111111111",
    { externalLabel: "NOT-123" },
    deps,
  );
  assert.equal(outcome, "deleted");
  // DELETE, then confirmation cleared, then the shell badge refresh — and no
  // error banner or detail refresh on the success path (the route is gone).
  assert.deepEqual(calls, ["remove:11111111-1111-4111-8111-111111111111", "close", "humanActions"]);
  assert.equal(navigations.length, 1, "success must navigate away from the deleted detail route");
  const [nav] = navigations;
  assert.ok(nav);
  assert.equal(nav.to, "/issues");
  assert.match(nav.notice, /Issue NOT-123 deleted from Dealer/);
  assert.match(nav.notice, /The Linear ticket was not deleted/);
  const { deletedNoticeFromLocationState } = await import("../../pages/IssuesListPage.js");
  assert.equal(
    deletedNoticeFromLocationState({ deletedNotice: nav.notice }),
    nav.notice,
    "the navigated notice must survive the list page's location-state reader",
  );
});

test("NOT-365: successful delete with residuals names them in the notice and still navigates", async () => {
  const notices: string[] = [];
  const outcome = await executeDeleteIssueFlow(
    "11111111-1111-4111-8111-111111111111",
    { externalLabel: "NOT-123" },
    {
      removeIssue: async () => ({ residualPaths: ["/home/blob-a.ndjson", "/home/blob-b.log"] }),
      navigateToIssues: (n) => {
        notices.push(n);
      },
      onHumanActionsChanged: () => {},
      closeConfirmation: () => {},
      reportError: () => {},
      refresh: () => {},
    },
  );
  assert.equal(outcome, "deleted");
  assert.equal(notices.length, 1);
  const [notice] = notices;
  assert.ok(notice);
  assert.match(notice, /The Linear ticket was not deleted/);
  assert.match(
    notice,
    /2 Dealer-owned file\(s\) could not be removed: \/home\/blob-a\.ndjson, \/home\/blob-b\.log/,
  );
});

test("NOT-365: successful delete of a manual issue names permanent local removal", async () => {
  const notices: string[] = [];
  const outcome = await executeDeleteIssueFlow(
    "11111111-1111-4111-8111-111111111111",
    { externalLabel: null },
    {
      removeIssue: async () => ({ residualPaths: [] }),
      navigateToIssues: (n) => {
        notices.push(n);
      },
      onHumanActionsChanged: () => {},
      closeConfirmation: () => {},
      reportError: () => {},
      refresh: () => {},
    },
  );
  assert.equal(outcome, "deleted");
  assert.equal(notices.length, 1);
  const [notice] = notices;
  assert.ok(notice);
  assert.match(notice, /11111111-1111-4111-8111-111111111111 permanently deleted from Dealer/);
  assert.doesNotMatch(notice, /Linear ticket was not deleted/);
});

test("NOT-365: refused delete closes the confirmation, reports, and refreshes without navigating", async () => {
  const failure = new Error(
    "Cannot delete issue with a running worker session s-1 — abort the workflow and let it fully settle first",
  );
  const calls: string[] = [];
  let navigated = false;
  let reported: unknown = null;
  const outcome = await executeDeleteIssueFlow(
    "11111111-1111-4111-8111-111111111111",
    { externalLabel: "NOT-123" },
    {
      removeIssue: async () => {
        throw failure;
      },
      navigateToIssues: () => {
        navigated = true;
      },
      onHumanActionsChanged: () => calls.push("humanActions"),
      closeConfirmation: () => calls.push("close"),
      reportError: (e) => {
        reported = e;
      },
      refresh: () => calls.push("refresh"),
    },
  );
  assert.equal(outcome, "refused");
  assert.equal(navigated, false, "a refused delete must stay on the detail route");
  // The stale confirmation clears, the server's 409 reaches the banner, and the
  // detail refreshes to the live state — the badge has nothing to catch up on.
  assert.deepEqual(calls, ["close", "refresh"]);
  assert.equal(reported, failure);
});

// NOT-422: product-scope pause contract adoption — the parked scope action
// keeps Edit, Reload from Linear, and the separate Resume, with the amended
// task shown as pending for the next snapshot.
function scopeActionFixture(extra: Partial<HumanAction> = {}): HumanAction {
  return {
    id: "77777777-7777-4777-8777-777777777777",
    issueId: "11111111-1111-4111-8111-111111111111",
    runId: null,
    workflowInstanceId: "33333333-3333-4333-8333-333333333333",
    actionType: "product_scope_decision",
    reason: "reviewer needs a scope call",
    question: "Is clean-machine proof still required?",
    evidenceJson: null,
    responseOptionsJson: JSON.stringify([{ choice: "resume", label: "Resume" }]),
    continuationPreviewJson: null,
    requestId: null,
    status: "open",
    resolutionJson: null,
    resolvedBy: null,
    requestedAt: "2026-09-20T09:45:00.000Z",
    resolvedAt: null,
    ...extra,
  };
}

const PARKED_SCOPE_INSTANCE: WorkflowInstance = {
  id: "33333333-3333-4333-8333-333333333333",
  issueId: "11111111-1111-4111-8111-111111111111",
  workflowVersion: "v1",
  startedAt: "2026-09-20T09:30:00.000Z",
  completedAt: null,
  outcome: null,
};

test("NOT-422: parked scope pause offers edit, reload, the pending notice, and Resume", () => {
  const html = renderBody(
    detailFixture({
      issue: linearIssue({ status: "needs_human" }),
      latestWorkflowInstance: PARKED_SCOPE_INSTANCE,
      humanActions: [scopeActionFixture()],
      readiness: { ok: true, missing: [] },
      pendingSnapshotChangedFields: ["description", "acceptanceCriteria", "executionContract"],
    }),
  );
  assert.match(html, /Edit title \/ description \/ acceptance criteria/);
  assert.match(html, /Reload from Linear/);
  assert.match(html, /Amended contract pending for the next snapshot/);
  assert.match(html, /Changed: description, acceptanceCriteria, executionContract/);
  assert.match(html, /Resume applies the amended task to the next developer round/);
  // The separate Resume button itself — not just the notice text above.
  assert.match(html, /<button[^>]*>\s*Resume\s*<\/button>/);
});

test("NOT-422: parked scope pause without edits shows the controls but no pending notice", () => {
  const html = renderBody(
    detailFixture({
      issue: linearIssue({ status: "needs_human" }),
      latestWorkflowInstance: PARKED_SCOPE_INSTANCE,
      humanActions: [scopeActionFixture()],
      readiness: { ok: true, missing: [] },
      pendingSnapshotChangedFields: [],
    }),
  );
  assert.match(html, /Edit title \/ description \/ acceptance criteria/);
  assert.match(html, /Reload from Linear/);
  assert.match(html, /<button[^>]*>\s*Resume\s*<\/button>/);
  assert.doesNotMatch(html, /Amended contract pending for the next snapshot/);
});

test("NOT-422: parked scope pause with a running worker hides the contract-mutation controls", () => {
  const html = renderBody(
    detailFixture({
      issue: linearIssue({ status: "needs_human" }),
      latestWorkflowInstance: PARKED_SCOPE_INSTANCE,
      humanActions: [scopeActionFixture()],
      readiness: { ok: true, missing: [] },
      activeWorkerSession: sessionFixture(),
      pendingSnapshotChangedFields: ["description"],
    }),
  );
  assert.doesNotMatch(html, /Edit title \/ description \/ acceptance criteria/);
  assert.doesNotMatch(html, /Reload from Linear/);
  // Resume stays a separate explicit action, and the pending notice is
  // informational — neither mutates the contract.
  assert.match(html, /<button[^>]*>\s*Resume\s*<\/button>/);
  assert.match(html, /Amended contract pending for the next snapshot/);
});

test("NOT-422: parked scope pause on a manual issue offers edit but no Reload from Linear", () => {
  const html = renderBody(
    detailFixture({
      issue: issueFixture({ status: "needs_human" }),
      latestWorkflowInstance: PARKED_SCOPE_INSTANCE,
      humanActions: [scopeActionFixture()],
      readiness: { ok: true, missing: [] },
      pendingSnapshotChangedFields: ["title"],
    }),
  );
  assert.match(html, /Edit title \/ description \/ acceptance criteria/);
  assert.doesNotMatch(html, /Reload from Linear/);
  assert.match(html, /Amended contract pending for the next snapshot/);
  assert.match(html, /<button[^>]*>\s*Resume\s*<\/button>/);
});

test("NOT-365: list-page deletion notice reads the navigation state and nothing else", async () => {
  const { deletedNoticeFromLocationState } = await import("../../pages/IssuesListPage.js");
  assert.equal(
    deletedNoticeFromLocationState({
      deletedNotice: "Issue NOT-123 deleted from Dealer. The Linear ticket was not deleted.",
    }),
    "Issue NOT-123 deleted from Dealer. The Linear ticket was not deleted.",
  );
  assert.equal(deletedNoticeFromLocationState(null), null);
  assert.equal(deletedNoticeFromLocationState(undefined), null);
  assert.equal(deletedNoticeFromLocationState({}), null);
  assert.equal(deletedNoticeFromLocationState({ deletedNotice: "" }), null);
  assert.equal(deletedNoticeFromLocationState({ deletedNotice: 42 }), null);
});

// NOT-490: the auto-merge policy is always visible; it is a switch exactly while the
// server says it is editable, and a save refreshes on success and on conflict.
const ACTIVE_INSTANCE: WorkflowInstance = {
  id: "33333333-3333-4333-8333-333333333333",
  issueId: "11111111-1111-4111-8111-111111111111",
  workflowVersion: "v1",
  startedAt: "2026-09-20T09:30:00.000Z",
  completedAt: null,
  outcome: null,
};

const SWITCH = /<button[^>]*role="switch"[^>]*aria-checked="(true|false)"[^>]*aria-labelledby="auto-merge-policy-label"/;

test("NOT-490: queued ready issue shows Auto-merge Off with an accessible switch", () => {
  const html = renderBody(
    detailFixture({
      issue: configuredIssue({ status: "ready", autoMerge: false }),
      queued: true,
      queueEntry: { position: 2, waitReason: "waiting for slot" },
      autoMergePolicy: { editable: true, reason: null },
    }),
    [DEV, REV],
  );
  assert.match(html, /Auto-merge after reviewer approval/);
  const m = html.match(SWITCH);
  assert.ok(m, "switch rendered");
  assert.equal(m![1], "false");
  assert.match(html, /role="switch"[^>]*>[\s\S]*?Off<\/button>/);
  assert.match(html, /keeps the queue position/);
  assert.doesNotMatch(html, /Locked —/);
});

test("NOT-490: active pre-decision issue keeps the switch while frozen inputs stay read-only", () => {
  const html = renderBody(
    detailFixture({
      issue: configuredIssue({ status: "reviewing", autoMerge: true }),
      latestWorkflowInstance: ACTIVE_INSTANCE,
      autoMergePolicy: { editable: true, reason: null },
    }),
    [DEV, REV],
  );
  const m = html.match(SWITCH);
  assert.ok(m, "switch rendered while reviewing");
  assert.equal(m![1], "true");
  assert.match(html, /role="switch"[^>]*>[\s\S]*?On<\/button>/);
  assert.doesNotMatch(html, /Edit configuration/, "repository/agents stay frozen");
});

test("NOT-490: after the merge decision the policy is read-only with the server's explanation", () => {
  const html = renderBody(
    detailFixture({
      issue: configuredIssue({ status: "final_review", autoMerge: false }),
      latestWorkflowInstance: ACTIVE_INSTANCE,
      autoMergePolicy: {
        editable: false,
        reason: "The reviewer approved and the merge decision is committed — use Merge on the final review action.",
      },
    }),
    [DEV, REV],
  );
  assert.match(html, /Auto-merge after reviewer approval/);
  assert.doesNotMatch(html, /role="switch"/);
  assert.match(html, /<span class="text-white\/85">Off<\/span>/);
  assert.match(html, /Locked — The reviewer approved and the merge decision is committed/);
});

test("NOT-490: terminal issues and older servers render the policy read-only", () => {
  const done = renderBody(
    detailFixture({
      issue: configuredIssue({ status: "done", autoMerge: true }),
      autoMergePolicy: { editable: false, reason: "The issue is done." },
    }),
    [DEV, REV],
  );
  assert.doesNotMatch(done, /role="switch"/);
  assert.match(done, /<span class="text-white\/85">On<\/span>/);
  assert.match(done, /Locked — The issue is done\./);

  // No `autoMergePolicy` in the payload: never offer a control the server may refuse.
  const legacy = renderBody(detailFixture({ issue: configuredIssue({ status: "ready", autoMerge: false }) }), [DEV, REV]);
  assert.match(legacy, /Auto-merge after reviewer approval/);
  assert.doesNotMatch(legacy, /role="switch"/);
});

test("NOT-490: a successful policy save sends the flipped value and refreshes", async () => {
  const calls: string[] = [];
  const result = await executeAutoMergePolicyFlow(true, {
    patchAutoMerge: async (v) => {
      calls.push(`patch:${v}`);
      return {};
    },
    reportError: () => calls.push("error"),
    refresh: () => void calls.push("refresh"),
  });
  assert.equal(result, "saved");
  assert.deepEqual(calls, ["patch:true", "refresh"]);
});

test("NOT-490: a conflicting policy save reports the 409 and refreshes to the committed policy", async () => {
  const calls: string[] = [];
  const conflict = new Error("Auto-merge can no longer be changed: The reviewer approved and the merge decision is committed");
  let reported: unknown = null;
  const result = await executeAutoMergePolicyFlow(true, {
    patchAutoMerge: async () => {
      calls.push("patch");
      throw conflict;
    },
    reportError: (e) => {
      reported = e;
      calls.push("error");
    },
    refresh: () => void calls.push("refresh"),
  });
  assert.equal(result, "refused");
  assert.deepEqual(calls, ["patch", "error", "refresh"]);
  assert.equal(reported, conflict);
});

test("NOT-490: the policy flow settles only after the committed-policy refresh does (save and conflict)", async () => {
  for (const outcome of ["saved", "refused"] as const) {
    let releasePatch!: () => void;
    let releaseRefresh!: () => void;
    const patchGate = new Promise<void>((r) => (releasePatch = r));
    const refreshGate = new Promise<void>((r) => (releaseRefresh = r));
    const calls: string[] = [];
    let settled = false;
    const flow = executeAutoMergePolicyFlow(true, {
      patchAutoMerge: async () => {
        await patchGate;
        if (outcome === "refused") throw new Error("409");
        return {};
      },
      reportError: () => calls.push("error"),
      refresh: async () => {
        calls.push("refresh:start");
        await refreshGate;
        calls.push("refresh:done");
      },
    }).then((r) => {
      settled = true;
      return r;
    });
    releasePatch();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(settled, false, `${outcome}: still busy while the refresh is in flight`);
    assert.deepEqual(calls, outcome === "refused" ? ["error", "refresh:start"] : ["refresh:start"]);
    releaseRefresh();
    assert.equal(await flow, outcome);
    assert.equal(calls.at(-1), "refresh:done");
  }
});

test("NOT-490: the switch is disabled and aria-busy while a save is in flight", () => {
  const html = renderToStaticMarkup(
    <AutoMergePolicyControl autoMerge={false} policy={{ editable: true, reason: null }} busy onToggle={() => {}} />
  );
  assert.match(html, /role="switch"[^>]*aria-busy="true"[^>]*disabled=""/);
});

test("NOT-490: timeline names a policy-only change and keeps the generic configuration label", () => {
  const html = renderToStaticMarkup(
    <IssueTimeline
      events={[
        event({
          id: "p1",
          type: "issue.reassigned",
          actorType: "human",
          payloadJson: JSON.stringify({ fromAutoMerge: false, toAutoMerge: true, actor: "human" }),
        }),
        event({
          id: "p2",
          type: "issue.reassigned",
          actorType: "human",
          payloadJson: JSON.stringify({ fromRepo: "a", toRepo: "b", fromAutoMerge: true, toAutoMerge: false }),
        }),
      ]}
    />,
  );
  assert.match(html, /Auto-merge turned on/);
  assert.match(html, /Configuration updated/);
});
