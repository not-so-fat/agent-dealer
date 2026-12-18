// NOT-288: the Issues home and Issue Detail share one compact action card —
// short question plus one-sentence context by default, full paths/commands/
// SHAs/evidence under Details — with choice labels sourced from the server's
// responseOptionsJson in both places.
import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
// node --import tsx compiles JSX in classic mode: components reference the
// React global at render time. (Under automatic JSX runtimes this is inert.)
(globalThis as { React?: unknown }).React ??= React;
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { HumanAction, Issue } from "@agent-dealer/shared";
import { summarizeHumanAction } from "@agent-dealer/shared";
import type { IssueDetail as WebIssueDetail } from "../../api.js";
import HumanActionCard from "./HumanActionCard.js";
import NeedsAttentionPanel from "./NeedsAttentionPanel.js";
import IssueDetailBody from "./IssueDetailBody.js";

const LOCAL_SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REMOTE_SHA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const WORKTREE_PATH = "/Users/friend/.agent-dealer-dev/worktrees/310f25af-developer";

function actionFixture(extra: Partial<HumanAction> = {}): HumanAction {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    issueId: "22222222-2222-4222-8222-222222222222",
    runId: null,
    workflowInstanceId: "33333333-3333-4333-8333-333333333333",
    actionType: "policy_escalation",
    reason: "Developer worktree has uncommitted changes after the session ended.",
    question: "Developer worktree has uncommitted changes after the session ended. Resume development, or close the issue?",
    evidenceJson: null,
    responseOptionsJson: JSON.stringify([
      { choice: "resume", label: "Resume development" },
      { choice: "close", label: "Close" },
    ]),
    continuationPreviewJson: null,
    requestId: null,
    status: "open",
    resolutionJson: null,
    resolvedBy: null,
    requestedAt: "2026-09-20T10:00:00.000Z",
    resolvedAt: null,
    ...extra,
  };
}

function worktreeConflictAction(): HumanAction {
  const reason =
    `issue branch is already used by worktree at ${WORKTREE_PATH}. ` +
    `Recovery:\ngit -C ${WORKTREE_PATH} status\ngit worktree remove --force ${WORKTREE_PATH}`;
  return actionFixture({
    reason,
    question: `${reason} Resume development, or close the issue?`,
    evidenceJson: JSON.stringify({ worktreeBlocker: { fingerprint: "abc123" } }),
  });
}

function divergedAction(): HumanAction {
  return actionFixture({
    reason: "Developer's commits could not be pushed: rejected: non-fast-forward",
    question: "Developer's commits could not be pushed: rejected. Push local, resume, or close?",
    evidenceJson: JSON.stringify({
      pushDivergence: {
        branch: "issue-1",
        localSha: LOCAL_SHA,
        remoteSha: REMOTE_SHA,
        ahead: 2,
        behind: 1,
        relationship: "diverged",
        worktreePath: WORKTREE_PATH,
      },
    }),
    responseOptionsJson: JSON.stringify([
      { choice: "push_with_lease", label: "Push with lease" },
      { choice: "resume", label: "Resume development" },
      { choice: "close", label: "Close" },
    ]),
  });
}

function ordinaryAction(): HumanAction {
  const reason = "Git/GitHub verification failed: gh pr checks timed out. (infra-attempt limit reached).";
  return actionFixture({ reason, question: `${reason} Resume development, or close the issue?` });
}

// NOT-1167: the two production stale-base hold shapes (see
// staleBaseSyncAvailableFixture / staleBaseBudgetSpentFixture in
// scripts/ci-visual/fixtures.ts, mirroring mergeFailureResponseOptionsFor).
function staleBaseSyncAvailableAction(): HumanAction {
  const reason =
    "Auto-merge held: the latest main tip 928775a6aaaa is not an ancestor of approved head ed80fc0bbbbb " +
    "(stale base). The PR stays unmerged and no push was made.";
  return actionFixture({
    reason,
    question: `${reason} Sync the current base into this branch, retry the merge, or close the issue?`,
    evidenceJson: JSON.stringify({ mergeFailure: true, staleBase: true }),
    responseOptionsJson: JSON.stringify([
      { choice: "sync_base", label: "Sync base" },
      { choice: "retry_merge", label: "Retry merge" },
      { choice: "close", label: "Close" },
    ]),
  });
}

function staleBaseBudgetSpentAction(): HumanAction {
  const reason =
    "Auto-merge held: the latest main tip 928775a6aaaa is not an ancestor of approved head ed80fc0bbbbb " +
    "(stale base), but Dealer already used 1 of 1 post-approval base sync(s) for this PR, " +
    "so it will not sync again. The PR stays unmerged and no push was made.";
  return actionFixture({
    reason,
    question: `${reason} Merge the latest base into the PR branch manually, then retry the merge, or close the issue?`,
    evidenceJson: JSON.stringify({ mergeFailure: true, staleBase: true }),
    responseOptionsJson: JSON.stringify([
      { choice: "retry_merge", label: "Retry merge" },
      { choice: "close", label: "Close" },
    ]),
  });
}

/** renderToStaticMarkup escapes quotes/apostrophes — accept either form. */
function htmlContains(html: string, text: string): boolean {
  if (html.includes(text)) return true;
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
  return html.includes(escaped);
}

function renderCard(action: HumanAction): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <HumanActionCard action={action} linkTo={`/issues/${action.issueId}`} onChoose={() => {}} />
    </MemoryRouter>
  );
}

/** The collapsed default view ends at <details>: technical facts live inside it. */
function collapsedBoundary(html: string): { head: string; details: string } {
  const idx = html.indexOf("<details");
  assert.ok(idx > 0, "card renders a collapsed Details disclosure");
  assert.ok(!/<details[^>]*\bopen\b/.test(html), "Details start collapsed");
  return { head: html.slice(0, idx), details: html.slice(idx) };
}

test("worktree conflict card asks a short question; path and commands sit under Details", () => {
  const html = renderCard(worktreeConflictAction());
  const { head, details } = collapsedBoundary(html);
  assert.match(head, /saved worktree still holds this branch/);
  assert.ok(!head.includes(WORKTREE_PATH), "default view hides the worktree path");
  assert.ok(!head.includes("git -C"), "default view hides recovery commands");
  assert.match(head, /preserved/);
  assert.ok(details.includes(WORKTREE_PATH), "Details reveal the worktree path");
  assert.ok(details.includes("git worktree remove"), "Details reveal the exact recovery commands");
  assert.ok(details.includes(worktreeConflictAction().reason), "Details keep the full reason");
});

test("diverged push card keeps Push with lease with SHAs pinned under Details", () => {
  const html = renderCard(divergedAction());
  const { head, details } = collapsedBoundary(html);
  assert.match(head, /pinned lease/);
  assert.match(html, /Push with lease/);
  assert.ok(!head.includes("Resume safely"), "preserved-work resume never promises safety");
  assert.ok(details.includes(LOCAL_SHA), "Details pin the full local SHA");
  assert.ok(details.includes(REMOTE_SHA), "Details pin the full remote SHA");
  assert.ok(details.includes("origin/issue-1"), "Details name the branch");
});

test("stale-base hold with budget available offers Sync base and never a repair round", () => {
  const action = staleBaseSyncAvailableAction();
  const summary = summarizeHumanAction(action);
  assert.equal(summary.kind, "merge-failure");
  assert.equal(summary.primaryChoice, "sync_base");
  const html = renderCard(action);
  const { head } = collapsedBoundary(html);
  assert.match(head, /The PR branch is behind the base — sync before merging/);
  assert.match(head, /code-only repair round cannot fix ancestry/);
  assert.match(head, /Sync base merges the latest base into the PR branch/);
  assert.match(html, /Sync base/);
  assert.match(html, /Retry merge/);
  assert.ok(!html.includes("Another repair round"), "the misleading repair choice stays hidden");
  // The detail page (buttons, as in the CI visual capture) agrees.
  assert.match(renderDetail(action), /Sync base/);
});

test("stale-base hold with budget spent points at the manual sync and offers neither Sync base nor repair", () => {
  const action = staleBaseBudgetSpentAction();
  const summary = summarizeHumanAction(action);
  assert.equal(summary.kind, "merge-failure");
  assert.equal(summary.primaryChoice, "retry_merge");
  assert.ok(!summary.displayOptions.some((o) => o.choice === "sync_base" || o.choice === "repair"));
  const html = renderCard(action);
  const { head } = collapsedBoundary(html);
  assert.match(head, /The PR branch is behind the base — sync before merging/);
  assert.match(head, /post-approval sync budget is spent/);
  assert.match(head, /Merge the latest base into the PR branch manually/);
  assert.match(html, /Retry merge/);
  assert.ok(!head.includes("Sync base"), "spent budget must not offer Sync base");
  assert.ok(!html.includes("Another repair round"), "the misleading repair choice stays hidden");
  assert.match(renderDetail(action), /Merge the latest base into the PR branch manually/);
});

test("ordinary escalation offers Resume safely with a one-sentence context", () => {
  const html = renderCard(ordinaryAction());
  const { head } = collapsedBoundary(html);
  assert.match(head, /Development is parked/);
  assert.match(head, /Git\/GitHub verification failed/);
  assert.match(html, /Resume safely/);
  assert.ok(!head.includes("Resume development, or close the issue?"), "folded suffix leaves the default view");
});

function issueFixture(): Issue {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    source: "manual",
    externalId: null,
    externalLabel: null,
    externalUrl: null,
    title: "Fix the retry badge",
    description: "d",
    acceptanceCriteria: "a",
    repo: "github.com/owner/repo",
    baseBranch: "main",
    status: "needs_human",
    currentOwner: "human",
    currentIntent: null,
    developerAgentId: null,
    reviewerAgentId: null,
    maxReviewRounds: 3,
    currentRound: 1,
    maxInfraAttempts: 2,
    infraAttempts: 2,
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
  };
}

function renderHome(action: HumanAction): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <NeedsAttentionPanel actions={[action]} busyActionId={null} onResolve={() => {}} />
    </MemoryRouter>
  );
}

function renderDetail(action: HumanAction): string {
  const detail: WebIssueDetail = {
    issue: issueFixture(),
    timeline: [],
    humanActions: [action],
    findings: [],
    usageSummary: { totalCostUsd: 0, totalDurationMs: 0, totalTokensIn: 0, totalTokensOut: 0 },
    readiness: { ok: true, missing: [] },
    humanWaitMs: 0,
    interventionCount: 0,
    latestWorkflowInstance: null,
  };
  return renderToStaticMarkup(
    <MemoryRouter>
      <IssueDetailBody
        issueId={detail.issue.id}
        detail={detail}
        agents={[]}
        onHumanActionsChanged={() => {}}
        refresh={() => {}}
        onError={() => {}}
      />
    </MemoryRouter>
  );
}

function operatorAction(extra: Partial<HumanAction> = {}): HumanAction {
  return actionFixture({
    actionType: "operator_verification",
    reason:
      "Reviewer approved abc12345, but 1 acceptance criterion requires a human operator " +
      "to verify (tagged [operator] in the frozen task snapshot) and no result is recorded " +
      "for this head. The PR stays unmerged until the result is recorded:\n" +
      "- [ ] Operator can sign in with SSO and see the org dashboard [operator]\n" +
      "  - `npm run probe:sso -- --env staging`",
    question: "Paste the probe output to record verification, waive with a reason, or send the work back for another repair round?",
    evidenceJson: JSON.stringify({
      operatorVerification: {
        criteria: [
          {
            text: "Operator can sign in with SSO and see the org dashboard [operator]",
            commands: ["npm run probe:sso -- --env staging"],
          },
        ],
        headSha: "abc12345",
      },
    }),
    responseOptionsJson: JSON.stringify([
      { choice: "verified", label: "Verified" },
      { choice: "waive", label: "Waive" },
      { choice: "repair", label: "Repair" },
    ]),
    ...extra,
  });
}

test("detail renders operator_verification with a required note field and all server choices", () => {
  const html = renderDetail(operatorAction());
  assert.match(html, /Result note \(required\)/, "note textarea names the requirement");
  assert.match(html, /Verified/);
  assert.match(html, /Waive/);
  assert.match(html, /Repair/);
  // Static markup cannot carry the disabled prop state, but the gate is the
  // empty note: buttons carry the enter-the-note-first hint.
  assert.match(html, /Enter the result note first/);
});

test("home links issue-scoped operator_verification out instead of resolving inline", () => {
  const action = operatorAction();
  const html = renderHome(action);
  assert.ok(html.includes(`/issues/${action.issueId}`), "issue-scoped action links to its issue");
  assert.ok(!html.includes("Result note (required)"), "the note lives on the issue page, not the list");
});

test("home renders a required note field for run-scoped operator_verification", () => {
  const html = renderHome(operatorAction({ issueId: null, runId: "44444444-4444-4444-8444-444444444444" }));
  assert.match(html, /Result note \(required\)/);
  assert.match(html, /Verified/);
});

for (const [name, make] of [
  ["worktree conflict", worktreeConflictAction],
  ["diverged push", divergedAction],
  ["ordinary escalation", ordinaryAction],
  ["stale-base sync available", staleBaseSyncAvailableAction],
  ["stale-base budget spent", staleBaseBudgetSpentAction],
] as const) {
  test(`home and detail agree on the ${name} action`, () => {
    const action = make();
    const summary = summarizeHumanAction(action);
    const home = renderHome(action);
    const detail = renderDetail(action);
    for (const html of [home, detail]) {
      assert.ok(htmlContains(html, summary.title), "same compact question");
      if (summary.context) assert.ok(htmlContains(html, summary.context), "same one-sentence context");
      for (const option of summary.displayOptions) {
        assert.ok(htmlContains(html, option.label), `same choice label: ${option.label}`);
      }
      assert.ok(html.includes("Details"), "expandable Details present");
      assert.ok(htmlContains(html, summary.details.reason), "Details carry the full reason");
    }
    // The issue timeline stays auditable: the detail still renders its section.
    assert.match(detail, /No activity yet/);
  });
}
