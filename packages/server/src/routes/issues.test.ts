// packages/server/src/routes/issues.test.ts
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";

function tmpTraceFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-issue-trace-"));
  const file = path.join(dir, "session.ndjson");
  fs.writeFileSync(file, content);
  return file;
}

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-issue-routes-"));

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CODEX_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { registerIssueRoutes } = await import("./issues.js");
const { transitionIssue, listIssuesByExternalId, getIssue, createIssue } = await import("../repository/issues.js");
const { createHumanAction } = await import("../repository/human-actions.js");
const { createIssueArtifact } = await import("../repository/artifacts.js");
const { claimWorkItem, cancelWorkItem } = await import("../repository/work-items.js");
const { randomUUID } = await import("node:crypto");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { applyCompletion, resolveHumanActionAndAdvance, getTaskSnapshot, startWorkflow } = await import("../coordinator/commands.js");
const { ReviewerResult } = await import("../coordinator/reviewer-result.js");
const { getQueuedEntryForIssue, listQueuedEntries } = await import("../repository/queue-entries.js");
const { admitNext, setAdmissionHealthCheckerForTests, queueStatusForIssue } = await import(
  "../coordinator/admission.js"
);
const { listWorkflowInstancesForIssue } = await import("../repository/workflow-events.js");
const { listWorkItemsForIssue } = await import("../repository/work-items.js");
const { createWorkerSession, listWorkerSessionsForIssue, startSession } = await import("../repository/worker-sessions.js");
const { createAgent } = await import("../repository/agents.js");
const { listWorkflowEventsForIssue, getActiveWorkflowInstance } = await import("../repository/workflow-events.js");
const { deferLeasedWorkItemForUsageCap } = await import("../coordinator/usage-cap-defer.js");

before(() => {
  migrate();
  // Admission runs a real CLI/deck/gh health probe per agent — these route tests assert
  // routing and response shape, not agent health.
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
});

after(() => {
  setAdmissionHealthCheckerForTests(null);
});

// Start is admission-gated (NOT-118) and capacity is sequential, so a `developing` issue
// left behind by an earlier test would queue every later start instead of admitting it.
beforeEach(() => {
  getDb().exec(`
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM worker_sessions;
    DELETE FROM artifacts;
    DELETE FROM workflow_instances;
    DELETE FROM queue_entries;
    DELETE FROM operator_follow_ups;
    DELETE FROM operator_follow_up_intents;
    DELETE FROM operator_rounds;
    DELETE FROM issues;
  `);
});

/** NOT-961: mark the issue's one operator round as already used (the limit then parks on attempts_exhausted). */
function spendOperatorRound(issueId: string): void {
  getDb()
    .prepare(
      `INSERT INTO operator_rounds (id, issue_id, workflow_instance_id, work_item_id, trigger, outcome, findings_json,
         start_head_sha, validated_head_sha, report_json, hold_reason, filing_attempts, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 'changes_requested', 'needs_human', '[]', NULL, NULL, NULL, 'spent', 0, ?, ?)`
    )
    .run(randomUUID(), issueId, randomUUID(), new Date().toISOString(), new Date().toISOString());
}

async function buildApp() {
  const app = Fastify();
  await registerIssueRoutes(app);
  return app;
}

test("GET /api/issues polls omit info request logs while other routes still log", async (t) => {
  const logs: string[] = [];
  const stream = { write(chunk: string) { logs.push(String(chunk)); return true; } };
  const app = Fastify({ logger: { level: "info", stream } });
  t.after(() => app.close());
  await registerIssueRoutes(app);

  const control = await app.inject("/api/issues/recent-repos");
  assert.equal(control.statusCode, 200);
  assert.match(logs.join(""), /incoming request/);
  assert.match(logs.join(""), /request completed/);

  logs.length = 0;
  const poll = await app.inject("/api/issues?page=1&limit=50");
  assert.equal(poll.statusCode, 200);
  assert.doesNotMatch(logs.join(""), /incoming request|request completed/);
});

test("POST /api/issues creates an issue, GET lists it", async () => {
  const app = await buildApp();
  const createRes = await app.inject({
    method: "POST",
    url: "/api/issues",
    payload: { title: "Fix login bug", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID }});
  assert.equal(createRes.statusCode, 200);
  const created = createRes.json() as { id: string; status: string };
  assert.equal(created.status, "ready");
  // NOT-118: create enqueues for admission instead of starting.
  assert.equal(getQueuedEntryForIssue(created.id)?.state, "queued");

  const listRes = await app.inject({ method: "GET", url: "/api/issues" });
  const list = listRes.json() as Array<{ id: string }>;
  assert.ok(list.some((i) => i.id === created.id));
  await app.close();
});

test("POST /api/issues routes rendered-evidence Muse assignments to Claude Dev with an event; keepDeveloper opts out", async () => {
  const muse = createAgent({
    name: `muse-routed-${Math.random()}`,
    runtime: "muse_code",
    deckId: "00000000-0000-4000-a000-000000000099",
  });
  const app = await buildApp();
  const payload = {
    title: "Dashboard screenshots",
    repo: "acme/app",
    baseBranch: "main",
    developerAgentId: muse.id,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    acceptanceCriteria: "Screenshots of the running app at 375px and desktop viewports are attached",
  };
  const createRes = await app.inject({ method: "POST", url: "/api/issues", payload });
  assert.equal(createRes.statusCode, 200);
  const created = createRes.json() as { id: string; developerAgentId: string; reviewerAgentId: string };
  assert.equal(created.developerAgentId, BUILTIN_AGENT_CLAUDE_ID, "stored with Claude Dev");
  assert.equal(created.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID, "reviewer unchanged");
  assert.notEqual(created.reviewerAgentId, BUILTIN_AGENT_CODEX_ID);

  // The reason rides the timeline `issue show` renders (GET /api/issues/:id).
  const showRes = await app.inject({ method: "GET", url: `/api/issues/${created.id}` });
  assert.equal(showRes.statusCode, 200);
  const timeline = (showRes.json() as { timeline: Array<{ type: string; payloadJson: string | null }> }).timeline;
  const reassigned = timeline.filter((e) => e.type === "issue.reassigned");
  assert.equal(reassigned.length, 1);
  assert.match(reassigned[0]!.payloadJson ?? "", /running app/);

  const keptRes = await app.inject({ method: "POST", url: "/api/issues", payload: { ...payload, keepDeveloper: true } });
  assert.equal(keptRes.statusCode, 200);
  assert.equal((keptRes.json() as { developerAgentId: string }).developerAgentId, muse.id, "opt-out keeps Muse");
  await app.close();
});

test("POST /api/issues rejects a local filesystem path as repo (NOT-149)", async () => {
  const app = await buildApp();
  const res = await app.inject({
    method: "POST",
    url: "/api/issues",
    payload: {
      title: "Local path",
      repo: "/repo",
      baseBranch: "main",
      developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
      reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    },
  });
  assert.equal(res.statusCode, 400);
  await app.close();
});

test("POST and PATCH reject a reviewer agent that cannot review (developer-only Muse Code)", async () => {
  const app = await buildApp();
  const muse = createAgent({
    name: "muse-dev-only",
    runtime: "muse_code",
    deckId: "00000000-0000-4000-a000-000000000813",
  });

  // Create with a non-reviewer reviewer is a 400 naming the agent and why —
  // and writes neither an issue nor a queue row.
  const createRes = await app.inject({
    method: "POST",
    url: "/api/issues",
    payload: {
      title: "Muse-reviewed work",
      repo: "acme/app",
      baseBranch: "main",
      developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
      reviewerAgentId: muse.id,
      acceptanceCriteria: "It works",
    },
  });
  assert.equal(createRes.statusCode, 400);
  const createError = (createRes.json() as { error: string }).error;
  assert.match(createError, /muse-dev-only/);
  assert.ok(createError.includes(muse.id), "error identifies the agent id");
  assert.match(createError, /developer role only/);
  assert.equal(listQueuedEntries().length, 0);

  // The same assignment via PATCH is a 400 and leaves the row untouched.
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Valid assignment",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
      },
    })
  ).json() as { id: string };
  const patchRes = await app.inject({
    method: "PATCH",
    url: `/api/issues/${created.id}`,
    payload: { reviewerAgentId: muse.id },
  });
  assert.equal(patchRes.statusCode, 400);
  const patchError = (patchRes.json() as { error: string }).error;
  assert.match(patchError, /muse-dev-only/);
  assert.match(patchError, /developer role only/);
  assert.equal(getIssue(created.id)!.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
  await app.close();
});

test("NOT-118: POST /api/issues with enqueue:false creates a draft that is not queued", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Draft only",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
        enqueue: false}})
  ).json() as { id: string; status: string };
  assert.equal(created.status, "ready");
  assert.equal(getQueuedEntryForIssue(created.id), null);
  assert.equal(listQueuedEntries().length, 0);
  await app.close();
});

test("NOT-489: POST /api/issues without autoMerge persists true; an explicit false persists false; both still enqueue", async () => {
  const app = await buildApp();
  const payload = { title: "Agent-created", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID, acceptanceCriteria: "It works" };

  const omittedRes = await app.inject({ method: "POST", url: "/api/issues", payload });
  assert.equal(omittedRes.statusCode, 200);
  const omitted = omittedRes.json() as { id: string; autoMerge: boolean; queue: string };
  assert.equal(omitted.autoMerge, true);
  assert.equal(getIssue(omitted.id)!.autoMerge, true);
  assert.equal((getDb().prepare("SELECT auto_merge FROM issues WHERE id = ?").get(omitted.id) as { auto_merge: number }).auto_merge, 1);
  assert.equal(omitted.queue, "enqueued");
  assert.equal(getQueuedEntryForIssue(omitted.id)?.state, "queued");

  const optedOutRes = await app.inject({ method: "POST", url: "/api/issues", payload: { ...payload, title: "Final review please", autoMerge: false } });
  assert.equal(optedOutRes.statusCode, 200);
  const optedOut = optedOutRes.json() as { id: string; autoMerge: boolean; queue: string };
  assert.equal(optedOut.autoMerge, false);
  assert.equal(getIssue(optedOut.id)!.autoMerge, false);
  assert.equal((getDb().prepare("SELECT auto_merge FROM issues WHERE id = ?").get(optedOut.id) as { auto_merge: number }).auto_merge, 0);
  assert.equal(optedOut.queue, "enqueued");
  assert.equal(getQueuedEntryForIssue(optedOut.id)?.state, "queued");
  await app.close();
});

test("POST /api/issues matches a live (source, externalId) instead of duplicating it, and reports the queue it did not change", async () => {
  const app = await buildApp();
  const payload = { title: "Linear task", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID, source: "linear", externalId: "LIN-1" };
  const first = (await app.inject({ method: "POST", url: "/api/issues", payload })).json() as { id: string; created: boolean; queue: string };
  assert.equal(first.created, true);
  assert.equal(first.queue, "enqueued");
  const entryBefore = getQueuedEntryForIssue(first.id)!;

  const secondRes = await app.inject({ method: "POST", url: "/api/issues", payload });
  assert.equal(secondRes.statusCode, 200);
  const second = secondRes.json() as { id: string; created: boolean; queue: string };
  assert.equal(second.id, first.id);
  // NOT-141: the caller can tell nothing new was created — and, because the issue was
  // already waiting, that this request did not queue anything either.
  assert.equal(second.created, false);
  assert.equal(second.queue, "already_queued");
  assert.deepEqual(getQueuedEntryForIssue(first.id), entryBefore, "the queue entry is untouched");
  assert.equal(listIssuesByExternalId("linear", "LIN-1").length, 1);
  await app.close();
});

test("NOT-141: re-importing a ticket whose only issue is terminal creates a new, queued issue", async () => {
  const app = await buildApp();
  const payload = { title: "Second pass", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID, source: "linear", externalId: "LIN-CLOSED" };
  const first = (await app.inject({ method: "POST", url: "/api/issues", payload })).json() as { id: string };
  transitionIssue(first.id, "closed");

  const secondRes = await app.inject({ method: "POST", url: "/api/issues", payload });
  assert.equal(secondRes.statusCode, 200);
  const second = secondRes.json() as { id: string; status: string; created: boolean; queue: string; priorPasses: number };
  assert.notEqual(second.id, first.id, "a terminal row must not block a second pass");
  assert.equal(second.created, true);
  assert.equal(second.queue, "enqueued");
  assert.equal(second.priorPasses, 1, "the caller is told this is a second pass, not a first import");
  assert.equal(second.status, "ready");
  assert.equal(getQueuedEntryForIssue(second.id)?.state, "queued");
  // Both rows keep the same external id — (source, external_id) stays non-unique.
  const rows = listIssuesByExternalId("linear", "LIN-CLOSED");
  assert.deepEqual(rows.map((i) => i.status).sort(), ["closed", "ready"]);
  await app.close();
});

test("NOT-141: re-importing a ticket that is mid-flight answers 409 with the issue that holds it", async () => {
  const app = await buildApp();
  const payload = { title: "In flight", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID, source: "linear", externalId: "LIN-LIVE" };
  const first = (await app.inject({ method: "POST", url: "/api/issues", payload })).json() as { id: string };
  transitionIssue(first.id, "developing");
  const queuedBefore = listQueuedEntries().map((e) => e.issueId);

  const conflict = await app.inject({ method: "POST", url: "/api/issues", payload });
  assert.equal(conflict.statusCode, 409);
  const body = conflict.json() as { error: string; existingIssueId: string; existingIssueStatus: string };
  assert.equal(body.existingIssueId, first.id);
  assert.equal(body.existingIssueStatus, "developing");
  assert.match(body.error, /already tracking/);
  // Still one row, and the queue is exactly as it was — no entry invented for a second pass.
  assert.equal(listIssuesByExternalId("linear", "LIN-LIVE").length, 1);
  assert.deepEqual(listQueuedEntries().map((e) => e.issueId), queuedBefore);
  await app.close();
});

test("GET /api/issues/:id returns header, timeline, actions, findings, usage, readiness, metrics", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "Detail issue", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };
  const res = await app.inject({ method: "GET", url: `/api/issues/${created.id}` });
  assert.equal(res.statusCode, 200);
  const body = res.json() as {
    issue: { id: string };
    timeline: unknown[];
    humanActions: unknown[];
    findings: unknown[];
    usageSummary: unknown;
    readiness: { ok: boolean; missing: string[] };
    humanWaitMs: number;
    interventionCount: number;
    latestWorkflowInstance: unknown;
  };
  assert.equal(body.issue.id, created.id);
  assert.ok(Array.isArray(body.timeline));
  assert.ok(Array.isArray(body.humanActions));
  assert.ok(Array.isArray(body.findings));
  assert.ok(body.usageSummary);
  // No acceptanceCriteria was given at create time — not startable yet.
  assert.equal(body.readiness.ok, false);
  assert.ok(body.readiness.missing.includes("acceptance criteria"));
  assert.equal(body.humanWaitMs, 0);
  assert.equal(body.interventionCount, 0);
  assert.equal(body.latestWorkflowInstance, null);
  await app.close();
});

test("PATCH /api/issues/:id updates editable fields and satisfies the readiness gate", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "Underspecified", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };

  const patchRes = await app.inject({
    method: "PATCH",
    url: `/api/issues/${created.id}`,
    payload: { acceptanceCriteria: "It compiles and tests pass" }});
  assert.equal(patchRes.statusCode, 200);
  const patched = patchRes.json() as { acceptanceCriteria: string | null };
  assert.equal(patched.acceptanceCriteria, "It compiles and tests pass");

  const detail = (await app.inject({ method: "GET", url: `/api/issues/${created.id}` })).json() as {
    readiness: { ok: boolean };
  };
  assert.equal(detail.readiness.ok, true);
  await app.close();
});

test("PATCH /api/issues/:id rejects an edit while a workflow is active", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Active workflow",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "Ready to go"}})
  ).json() as { id: string };
  const startRes = await app.inject({ method: "POST", url: `/api/issues/${created.id}/start` });
  assert.equal(startRes.statusCode, 200);

  const patchRes = await app.inject({ method: "PATCH", url: `/api/issues/${created.id}`, payload: { title: "Renamed" } });
  assert.equal(patchRes.statusCode, 409);
  await app.close();
});

test("PATCH /api/issues/:id rejects an edit to a terminal (done) issue even though it has no active workflow", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Completed issue",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "Ready to go"}})
  ).json() as { id: string };
  // Drive it to a terminal status directly — a `done` issue has no active workflow
  // instance either, which is exactly the gap: "no active instance" alone must not be
  // read as "editable."
  transitionIssue(created.id, "developing");
  transitionIssue(created.id, "reviewing");
  transitionIssue(created.id, "final_review");
  transitionIssue(created.id, "done");

  const patchRes = await app.inject({ method: "PATCH", url: `/api/issues/${created.id}`, payload: { title: "Renamed" } });
  assert.equal(patchRes.statusCode, 409);
  await app.close();
});

test("NOT-185: PATCH /api/issues/:id succeeds while parked at attempts_exhausted, and retry re-freezes the snapshot", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Parked",
        description: "old",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        maxReviewRounds: 1,
        acceptanceCriteria: "Old criteria"}})
  ).json() as { id: string };
  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${created.id}/start` })).statusCode, 200);

  const complete = async (outcome: Parameters<typeof applyCompletion>[2]) => {
    const item = claimWorkItem("route-test", { leaseMs: 60_000 })!;
    await applyCompletion(item.id, item.leaseToken!, outcome);
  };
  const patch = (payload: object) => app.inject({ method: "PATCH", url: `/api/issues/${created.id}`, payload });

  // Developer work item pending → still 409.
  assert.equal((await patch({ title: "Nope" })).statusCode, 409);

  await complete({ kind: "clean_handoff", branch: "b", headSha: "abc", baseSha: "base", prNumber: 1, prUrl: "https://gh/pr/1" });
  // Reviewer work item pending → still 409.
  assert.equal((await patch({ title: "Nope" })).statusCode, 409);
  // NOT-961: this issue's one operator round is already spent, so the limit parks.
  spendOperatorRound(created.id);
  await complete({
    kind: "verdict",
    result: ReviewerResult.parse({
      verdict: "changes_requested",
      baseSha: "b",
      headSha: "h",
      acceptanceCriteriaAssessment: "ok",
      evidenceAssessment: "ok",
      findings: [],
      risks: []})});

  // Non-task, non-agent fields stay frozen at the park — notably the review budget
  // (a non-goal). Agent profiles are swappable at the park (NOT-358, covered below),
  // so they are no longer in this blocked list. NOT-490: an autoMerge-only patch is the
  // policy command (allowed until the review decision), but mixed into a parked edit it
  // is still refused.
  for (const payload of [
    { maxReviewRounds: 5 },
    { maxInfraAttempts: 3 },
    { repo: "acme/other" },
    { baseBranch: "develop" },
    { autoMerge: true, title: "Mixed" },
    { title: "Mixed", maxReviewRounds: 5 },
  ]) {
    assert.equal((await patch(payload)).statusCode, 409, JSON.stringify(payload));
  }
  const untouched = getIssue(created.id)!;
  assert.equal(untouched.maxReviewRounds, 1);
  assert.equal(untouched.title, "Parked");

  const parked = await patch({ description: "new", acceptanceCriteria: "New criteria" });
  assert.equal(parked.statusCode, 200);
  assert.equal((parked.json() as { acceptanceCriteria: string }).acceptanceCriteria, "New criteria");

  const action = listHumanActionsForIssue(created.id).find((a) => a.actionType === "attempts_exhausted")!;
  assert.equal(resolveHumanActionAndAdvance(action.id, "yusuke", "retry").ok, true);
  const frozen = getTaskSnapshot(getIssue(created.id)!);
  assert.equal(frozen.acceptanceCriteria, "New criteria");
  assert.equal(frozen.description, "new");

  // The retry round is queued → running again → 409 again.
  assert.equal((await patch({ title: "Nope" })).statusCode, 409);
  await app.close();
});

test("POST /api/issues/:id/start with acceptance criteria starts the workflow", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Startable",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works"}})
  ).json() as { id: string };

  const res = await app.inject({ method: "POST", url: `/api/issues/${created.id}/start` });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { state: string; instance: { id: string }; workItem: { id: string; kind: string } };
  assert.equal(body.state, "admitted");
  assert.ok(body.instance.id);
  assert.equal(body.workItem.kind, "developer");

  const detail = (await app.inject({ method: "GET", url: `/api/issues/${created.id}` })).json() as {
    issue: { status: string };
  };
  assert.equal(detail.issue.status, "developing");
  await app.close();
});

test("NOT-118: POST /api/issues/:id/start without acceptance criteria queues it with a wait reason, no product_scope_decision", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "Underspecified start", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };

  const res = await app.inject({ method: "POST", url: `/api/issues/${created.id}/start` });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { state: string; position: number; waitReason: string | null };
  assert.equal(body.state, "queued");
  assert.equal(body.position, 1);
  assert.match(body.waitReason ?? "", /acceptance criteria/i);

  const detail = (await app.inject({ method: "GET", url: `/api/issues/${created.id}` })).json() as {
    issue: { status: string };
    humanActions: Array<{ actionType: string }>;
    queued: boolean;
    queueEntry: { position: number; waitReason: string | null } | null;
  };
  assert.equal(detail.issue.status, "ready");
  assert.equal(detail.humanActions.length, 0);
  assert.equal(detail.queued, true);
  assert.equal(detail.queueEntry?.position, 1);
  assert.match(detail.queueEntry?.waitReason ?? "", /acceptance criteria/i);
  await app.close();
});

test("POST /api/issues/:id/start 404s for an unknown id", async () => {
  const app = await buildApp();
  const res = await app.inject({ method: "POST", url: "/api/issues/does-not-exist/start" });
  assert.equal(res.statusCode, 404);
  await app.close();
});

test("GET /api/issues/:id 404s for an unknown id", async () => {
  const app = await buildApp();
  const res = await app.inject({ method: "GET", url: "/api/issues/does-not-exist" });
  assert.equal(res.statusCode, 404);
  await app.close();
});

test("GET /api/issues/:id/artifacts/:artifactId/trace serves the artifact's raw log file", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "Traceable", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };
  const logPath = tmpTraceFile('{"type":"assistant","message":{"content":[{"type":"text","text":"hello"}]}}\n');
  const artifact = createIssueArtifact({ issueId: created.id, kind: "developer_transcript", author: "system", blobPath: logPath });

  const res = await app.inject({ method: "GET", url: `/api/issues/${created.id}/artifacts/${artifact.id}/trace` });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { content: string; path: string; kind: string };
  assert.match(body.content, /hello/);
  assert.equal(body.path, logPath);
  assert.equal(body.kind, "developer_transcript");
  await app.close();
});

test("GET /api/issues/:id/artifacts/:artifactId/trace ignores a non-numeric max instead of returning the whole file", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "Huge trace", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };
  // Reproduces the exact repro from review: a file well over the 200,000-char hard cap.
  const logPath = tmpTraceFile("x".repeat(250_001));
  const artifact = createIssueArtifact({ issueId: created.id, kind: "developer_transcript", author: "system", blobPath: logPath });

  const res = await app.inject({ method: "GET", url: `/api/issues/${created.id}/artifacts/${artifact.id}/trace?max=not-a-number` });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { content: string };
  // Falls back to the default (50,000), not NaN-collapsing to the entire 250,001-char file.
  assert.equal(body.content.length, 50_000);
  await app.close();
});

test("GET /api/issues/:id/artifacts/:artifactId/trace clamps a negative max to the default and an oversized max to the hard cap", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "Bounds", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };
  const logPath = tmpTraceFile("y".repeat(250_001));
  const artifact = createIssueArtifact({ issueId: created.id, kind: "developer_transcript", author: "system", blobPath: logPath });

  const negative = await app.inject({ method: "GET", url: `/api/issues/${created.id}/artifacts/${artifact.id}/trace?max=-5` });
  assert.equal((negative.json() as { content: string }).content.length, 50_000);

  const oversized = await app.inject({ method: "GET", url: `/api/issues/${created.id}/artifacts/${artifact.id}/trace?max=999999999` });
  assert.equal((oversized.json() as { content: string }).content.length, 200_000);
  await app.close();
});

test("GET /api/issues/:id/artifacts/:artifactId/trace returns the actual tail, not zeroed/garbage bytes, for a large file", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "Tail correctness", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };
  const logPath = tmpTraceFile(`${"z".repeat(300_000)}END-OF-TRACE`);
  const artifact = createIssueArtifact({ issueId: created.id, kind: "developer_transcript", author: "system", blobPath: logPath });

  const res = await app.inject({ method: "GET", url: `/api/issues/${created.id}/artifacts/${artifact.id}/trace?max=100` });
  const body = res.json() as { content: string };
  assert.equal(body.content, `${"z".repeat(88)}END-OF-TRACE`);
  await app.close();
});

test("GET /api/issues/:id/artifacts/:artifactId/trace 404s for an artifact with no raw trace", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "No trace", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };
  const artifact = createIssueArtifact({ issueId: created.id, kind: "implementation_conclusion", author: "agent", content: { text: "done" } });

  const res = await app.inject({ method: "GET", url: `/api/issues/${created.id}/artifacts/${artifact.id}/trace` });
  assert.equal(res.statusCode, 404);
  await app.close();
});

test("GET /api/issues/:id/artifacts/:artifactId/trace 404s when the artifact belongs to a different issue", async () => {
  const app = await buildApp();
  const issueA = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "A", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };
  const issueB = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "B", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };
  const logPath = tmpTraceFile("secret");
  const artifact = createIssueArtifact({ issueId: issueA.id, kind: "developer_transcript", author: "system", blobPath: logPath });

  const res = await app.inject({ method: "GET", url: `/api/issues/${issueB.id}/artifacts/${artifact.id}/trace` });
  assert.equal(res.statusCode, 404);
  await app.close();
});

test("POST /api/issues/:id/guidance appends a guidance.added event", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "Guide me", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };
  const res = await app.inject({ method: "POST", url: `/api/issues/${created.id}/guidance`, payload: { markdown: "please prioritize this" } });
  assert.equal(res.statusCode, 200);
  const detail = (await app.inject({ method: "GET", url: `/api/issues/${created.id}` })).json() as { timeline: Array<{ type: string }> };
  assert.ok(detail.timeline.some((e) => e.type === "guidance.added"));
  await app.close();
});

test("POST /api/issues/:id/abort 404s for an unknown issue", async () => {
  const app = await buildApp();
  const res = await app.inject({ method: "POST", url: "/api/issues/does-not-exist/abort" });
  assert.equal(res.statusCode, 404);
  await app.close();
});

test("POST /api/issues/:id/abort closes a fresh issue and is idempotent on repeat", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({ method: "POST", url: "/api/issues", payload: { title: "Abort me", repo: "acme/app", baseBranch: "main", developerAgentId: BUILTIN_AGENT_CLAUDE_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID } })
  ).json() as { id: string };

  const first = await app.inject({ method: "POST", url: `/api/issues/${created.id}/abort`, payload: { resolvedBy: "yusuke" } });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { issueStatus: "closed", alreadyClosed: false });

  const detail = (await app.inject({ method: "GET", url: `/api/issues/${created.id}` })).json() as {
    issue: { status: string };
    timeline: Array<{ type: string }>;
  };
  assert.equal(detail.issue.status, "closed");
  assert.equal(detail.timeline.filter((e) => e.type === "issue.closed").length, 1);

  const second = await app.inject({ method: "POST", url: `/api/issues/${created.id}/abort` });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.json(), { issueStatus: "closed", alreadyClosed: true });
  const detailAfter = (await app.inject({ method: "GET", url: `/api/issues/${created.id}` })).json() as {
    timeline: Array<{ type: string }>;
  };
  assert.equal(detailAfter.timeline.filter((e) => e.type === "issue.closed").length, 1, "a repeated abort must not append another event");
  await app.close();
});

test("GET /api/issues/:id surfaces latestSessionFailure from worker.failed reason (NOT-113)", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Failure strip",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID}})
  ).json() as { id: string };

  const { startWorkflowInstance, appendWorkflowEvent } = await import("../repository/workflow-events.js");
  const { createWorkerSession, startSession, completeSession } = await import("../repository/worker-sessions.js");
  const instance = startWorkflowInstance(created.id, "dev_reviewer_v1");
  const session = createWorkerSession({
    issueId: created.id,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: "cursor_local"});
  startSession(session.id);
  completeSession(session.id, {
    status: "failed",
    errorJson: JSON.stringify({ reason: "recovered — worker process presumed dead" }),
    logPath: "/tmp/dealer-session.log"});
  appendWorkflowEvent({
    issueId: created.id,
    workflowInstanceId: instance.id,
    workerSessionId: session.id,
    type: "worker.failed",
    actorType: "developer",
    stage: "developing",
    round: 1,
    payload: {
      runtime: "cursor_local",
      model: null,
      sessionId: session.id,
      outcome: "session_failed",
      reason: "recovered — worker process presumed dead"}});

  const res = await app.inject({ method: "GET", url: `/api/issues/${created.id}` });
  assert.equal(res.statusCode, 200);
  const body = res.json() as {
    latestSessionFailure: {
      reason: string;
      logPath: string | null;
      infraAttempts: number;
      maxInfraAttempts: number;
    } | null;
  };
  assert.ok(body.latestSessionFailure);
  assert.match(body.latestSessionFailure!.reason, /presumed dead/);
  assert.equal(body.latestSessionFailure!.logPath, "/tmp/dealer-session.log");
  assert.equal(typeof body.latestSessionFailure!.infraAttempts, "number");

  // A later worker.completed supersedes the failure strip (stale-failure-strip).
  appendWorkflowEvent({
    issueId: created.id,
    workflowInstanceId: instance.id,
    workerSessionId: session.id,
    type: "worker.completed",
    actorType: "developer",
    stage: "reviewing",
    round: 1,
    payload: { outcome: "clean_handoff" }});
  const afterOk = await app.inject({ method: "GET", url: `/api/issues/${created.id}` });
  assert.equal(afterOk.statusCode, 200);
  assert.equal((afterOk.json() as { latestSessionFailure: unknown }).latestSessionFailure, null);

  await app.close();
});

test("NOT-148: GET /api/issues/:id surfaces branchTipStatus with restart risk after empty-tip infra failure", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Restart risk strip",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID}})
  ).json() as { id: string };

  const { incrementIssueInfraAttempts } = await import("../repository/issues.js");
  transitionIssue(created.id, "developing");
  incrementIssueInfraAttempts(created.id);

  const res = await app.inject({ method: "GET", url: `/api/issues/${created.id}` });
  assert.equal(res.statusCode, 200);
  const body = res.json() as {
    branchTipStatus: {
      tipLabel: string;
      commitsAhead: number | null;
      restartRisk: boolean;
      branch: string;
      worktree: { path: string; dirty: boolean; preserved: boolean } | null;
    } | null;
  };
  assert.ok(body.branchTipStatus);
  // No managed clone for the synthetic repo → unknown tip (not a false "no tip yet").
  assert.equal(body.branchTipStatus!.tipLabel, "unknown");
  assert.equal(body.branchTipStatus!.commitsAhead, null);
  assert.equal(body.branchTipStatus!.restartRisk, true);
  assert.equal(body.branchTipStatus!.worktree, null);
  assert.match(body.branchTipStatus!.branch, new RegExp(`issue-${created.id}`));

  // A fresh ready issue omits the tip strip payload.
  const readyCreated = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Idle tip omit",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID}})
  ).json() as { id: string };
  const idle = await app.inject({ method: "GET", url: `/api/issues/${readyCreated.id}` });
  assert.equal((idle.json() as { branchTipStatus: unknown }).branchTipStatus, null);

  await app.close();
});

// NOT-228: helpers + focused tests for Issues list filtering/pagination. Every
// test wipes `issues` in beforeEach, so the `R228` title marker scopes each
// cohort without cross-test interference.
const R228_PAYLOAD = {
  repo: "acme/app",
  baseBranch: "main",
  developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
  reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
};

async function r228Seed(app: Awaited<ReturnType<typeof buildApp>>, title: string, extra: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: "POST",
    url: "/api/issues",
    payload: { ...R228_PAYLOAD, ...extra, title },
  });
  assert.equal(res.statusCode, 200);
  return res.json() as { id: string };
}

interface R228Page {
  issues: Array<{ id: string; title: string; status: string; hasOpenHumanAction: boolean }>;
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

async function r228Get(app: Awaited<ReturnType<typeof buildApp>>, qs: string) {
  const res = await app.inject({ method: "GET", url: `/api/issues${qs}` });
  assert.equal(res.statusCode, 200);
  return res.json() as R228Page;
}

test("NOT-228: omitting page/limit keeps the legacy unpaginated array (CLI contract)", async () => {
  const app = await buildApp();
  const created = await r228Seed(app, "R228 legacy contract");
  for (const url of ["/api/issues", "/api/issues?status=ready", "/api/issues?q=R228&repo=github.com%2Facme%2Fapp"]) {
    const res = await app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 200);
    const body = res.json() as unknown;
    assert.ok(Array.isArray(body), `${url} still answers an array`);
    assert.ok((body as Array<{ id: string }>).some((i) => i.id === created.id));
  }
  await app.close();
});

test("NOT-217: PATCH agent assignments on a queued issue preserves position, refreshes the wait reason, and records issue.reassigned", async () => {
  const app = await buildApp();
  try {
    // Only the builtin Claude developer is unhealthy — everything else admits.
    setAdmissionHealthCheckerForTests(async (agent, role) =>
      role === "developer" && agent.id === BUILTIN_AGENT_CLAUDE_ID
        ? { ok: false, reason: `developer unhealthy: ${agent.name} — CLI missing` }
        : { ok: true }
    );
    const mk = async (title: string): Promise<string> =>
      (
        (
          await app.inject({
            method: "POST",
            url: "/api/issues",
            payload: {
              title,
              repo: "acme/app",
              baseBranch: "main",
              developerAgentId: BUILTIN_AGENT_CURSOR_ID,
              reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
              acceptanceCriteria: "It works",
            },
          })
        ).json() as { id: string }
      ).id;
    const a = await mk("Queued A");
    const b = await mk("Queued B");
    assert.equal(queueStatusForIssue(a)?.position, 1);
    assert.equal(queueStatusForIssue(b)?.position, 2);

    // Switch A onto the capped/unhealthy developer: same position, new wait reason, audit.
    const bad = await app.inject({
      method: "PATCH",
      url: `/api/issues/${a}`,
      payload: { developerAgentId: BUILTIN_AGENT_CLAUDE_ID },
    });
    assert.equal(bad.statusCode, 200);
    assert.equal((bad.json() as { developerAgentId: string }).developerAgentId, BUILTIN_AGENT_CLAUDE_ID);
    assert.deepEqual(
      listQueuedEntries().map((e) => e.issueId),
      [a, b],
      "reassignment must not reorder the queue"
    );
    assert.equal(queueStatusForIssue(a)?.position, 1);
    assert.match(queueStatusForIssue(a)?.waitReason ?? "", /developer unhealthy/);

    const events = listWorkflowEventsForIssue(a).filter((e) => e.type === "issue.reassigned");
    assert.equal(events.length, 1);
    assert.deepEqual(JSON.parse(events[0]!.payloadJson!), {
      fromRepo: "github.com/acme/app",
      toRepo: "github.com/acme/app",
      fromDeveloperAgentId: BUILTIN_AGENT_CURSOR_ID,
      toDeveloperAgentId: BUILTIN_AGENT_CLAUDE_ID,
      fromReviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
      toReviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    });

    // Switch back to the healthy developer: position unchanged, wait reason clears.
    const good = await app.inject({
      method: "PATCH",
      url: `/api/issues/${a}`,
      payload: { developerAgentId: BUILTIN_AGENT_CURSOR_ID },
    });
    assert.equal(good.statusCode, 200);
    assert.deepEqual(
      listQueuedEntries().map((e) => e.issueId),
      [a, b]
    );
    assert.equal(queueStatusForIssue(a)?.position, 1);
    assert.equal(queueStatusForIssue(a)?.waitReason, null);
    assert.equal(
      listWorkflowEventsForIssue(a).filter((e) => e.type === "issue.reassigned").length,
      2,
      "each assignment change is its own audit event"
    );
  } finally {
    setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  }
  await app.close();
});

test("NOT-228: page/limit paginate with a default of 25 and totals for the full cohort", async () => {
  const app = await buildApp();
  for (let n = 0; n < 30; n++) await r228Seed(app, `R228 pageable ${n}`);
  const q = encodeURIComponent("R228 pageable");
  const first = await r228Get(app, `?q=${q}&limit=25`);
  assert.equal(first.issues.length, 25);
  assert.equal(first.page, 1);
  assert.equal(first.limit, 25);
  assert.equal(first.total, 30);
  assert.equal(first.totalPages, 2);
  const second = await r228Get(app, `?q=${q}&limit=25&page=2`);
  assert.equal(second.issues.length, 5);
  assert.equal(second.total, 30);
  assert.deepEqual(
    new Set([...first.issues, ...second.issues].map((i) => i.id)).size,
    30,
    "pages neither duplicate nor skip rows"
  );
  // `page` alone still paginates (default limit); `limit` alone starts at page 1.
  const defaulted = await r228Get(app, `?q=${q}&page=2`);
  assert.equal(defaulted.limit, 25);
  assert.equal(defaulted.issues.length, 5);
  await app.close();
});

test("NOT-228: search, status, repo, and attention filters apply before pagination", async () => {
  const app = await buildApp();
  const repo = "github.com/r228/filtered";
  const keep = await r228Seed(app, "R228 filter keep me", { repo });
  const moved = await r228Seed(app, "R228 filter moved on", { repo });
  await r228Seed(app, "R228 filter other repo", { repo: "github.com/r228/elsewhere" });
  transitionIssue(moved.id, "developing");
  createHumanAction({
    issueId: moved.id,
    actionType: "final_review",
    reason: "Reviewer approved",
    question: "Accept?",
    responseOptions: ["complete"],
  });
  const q = encodeURIComponent("R228 filter");
  const byStatus = await r228Get(app, `?q=${q}&status=developing&page=1&limit=10`);
  assert.equal(byStatus.total, 1);
  assert.deepEqual(byStatus.issues.map((i) => i.id), [moved.id]);
  const byRepo = await r228Get(app, `?q=${q}&repo=${encodeURIComponent(repo)}&page=1&limit=10`);
  assert.equal(byRepo.total, 2);
  const attention = await r228Get(app, `?q=${q}&needsAttention=1&page=1&limit=10`);
  assert.equal(attention.total, 1);
  assert.deepEqual(attention.issues.map((i) => i.id), [moved.id]);
  assert.equal(attention.issues[0]!.hasOpenHumanAction, true);
  // Search matches the external label, not just the title: no "R228 filter"
  // title contains "not-228", so only the labeled row matches.
  const labeled = await r228Seed(app, "R228 filter label-only title", {
    source: "linear",
    externalId: "R228-LBL-1",
    externalLabel: "NOT-228",
  });
  const byLabel = await r228Get(app, `?q=${encodeURIComponent("not-228")}&page=1&limit=10`);
  assert.equal(byLabel.total, 1);
  assert.deepEqual(byLabel.issues.map((i) => i.id), [labeled.id]);
  void keep;
  await app.close();
});

test("NOT-228: limit clamps to 100 and out-of-range pages keep totals", async () => {
  const app = await buildApp();
  await r228Seed(app, "R228 bounds one");
  const capped = await r228Get(app, `?q=${encodeURIComponent("R228 bounds")}&page=1&limit=500`);
  assert.equal(capped.limit, 100);
  assert.equal(capped.total, 1);
  const pastEnd = await r228Get(app, `?q=${encodeURIComponent("R228 bounds")}&page=9&limit=10`);
  assert.deepEqual(pastEnd.issues, []);
  assert.equal(pastEnd.total, 1);
  assert.equal(pastEnd.page, 9);
  await app.close();
});

// NOT-385: Latest with no direction renders newest-first; the ascending
// reverse renders the same cohort oldest-first, and an unknown direction
// falls back to newest-first instead of failing.
test("NOT-385: direction defaults to newest-first, asc reverses, unknown falls back", async () => {
  const app = await buildApp();
  const oldIssue = await r228Seed(app, "R385 order old");
  const newIssue = await r228Seed(app, "R385 order new");
  getDb().prepare("UPDATE issues SET updated_at = ? WHERE id = ?").run("2026-08-01T00:00:00.000Z", oldIssue.id);
  getDb().prepare("UPDATE issues SET updated_at = ? WHERE id = ?").run("2026-09-01T00:00:00.000Z", newIssue.id);
  const q = encodeURIComponent("R385 order");
  const newest = await r228Get(app, `?q=${q}&page=1&limit=10`);
  assert.deepEqual(newest.issues.map((i) => i.id), [newIssue.id, oldIssue.id]);
  const explicitDesc = await r228Get(app, `?q=${q}&page=1&limit=10&direction=desc`);
  assert.deepEqual(explicitDesc.issues.map((i) => i.id), [newIssue.id, oldIssue.id]);
  const oldest = await r228Get(app, `?q=${q}&page=1&limit=10&direction=asc`);
  assert.deepEqual(oldest.issues.map((i) => i.id), [oldIssue.id, newIssue.id]);
  assert.equal(oldest.total, newest.total);
  const fallback = await r228Get(app, `?q=${q}&page=1&limit=10&direction=sideways`);
  assert.deepEqual(fallback.issues.map((i) => i.id), [newIssue.id, oldIssue.id]);
  await app.close();
});

// NOT-385: equal `updated_at` rows paginate without duplicates or skips in
// either direction — the rowid tie-breaker follows the timestamp direction
// before LIMIT/OFFSET applies.
test("NOT-385: equal timestamps paginate repeatably in both directions", async () => {
  const app = await buildApp();
  const ids: string[] = [];
  for (const title of ["R385 tie one", "R385 tie two", "R385 tie three"]) {
    ids.push((await r228Seed(app, title)).id);
  }
  for (const id of ids) {
    getDb().prepare("UPDATE issues SET updated_at = ? WHERE id = ?").run("2026-09-01T00:00:00.000Z", id);
  }
  const q = encodeURIComponent("R385 tie");
  const descFirst = await r228Get(app, `?q=${q}&limit=2&page=1`);
  const descSecond = await r228Get(app, `?q=${q}&limit=2&page=2`);
  assert.deepEqual(descFirst.issues.map((i) => i.id), [ids[2], ids[1]]);
  assert.deepEqual(descSecond.issues.map((i) => i.id), [ids[0]]);
  const ascFirst = await r228Get(app, `?q=${q}&limit=2&page=1&direction=asc`);
  const ascSecond = await r228Get(app, `?q=${q}&limit=2&page=2&direction=asc`);
  assert.deepEqual(ascFirst.issues.map((i) => i.id), [ids[0], ids[1]]);
  assert.deepEqual(ascSecond.issues.map((i) => i.id), [ids[2]]);
  for (const [first, second] of [[descFirst, descSecond], [ascFirst, ascSecond]] as const) {
    assert.equal(first.total, 3);
    assert.equal(first.totalPages, 2);
    assert.deepEqual(
      new Set([...first.issues, ...second.issues].map((i) => i.id)).size,
      3,
      "pages neither duplicate nor skip rows"
    );
  }
  await app.close();
});

// NOT-385: the direction composes with every filter — the reverse renders the
// same result set, only oldest-first.
test("NOT-385: direction coexists with the search, status, repo, and attention filters", async () => {
  const app = await buildApp();
  const repo = "github.com/r385/filtered";
  const keep = await r228Seed(app, "R385 filter keep me", { repo });
  const moved = await r228Seed(app, "R385 filter moved on", { repo });
  await r228Seed(app, "R385 filter other repo", { repo: "github.com/r385/elsewhere" });
  transitionIssue(moved.id, "developing");
  createHumanAction({
    issueId: moved.id,
    actionType: "final_review",
    reason: "Reviewer approved",
    question: "Accept?",
    responseOptions: ["complete"],
  });
  getDb().prepare("UPDATE issues SET updated_at = ? WHERE id = ?").run("2026-08-01T00:00:00.000Z", keep.id);
  getDb().prepare("UPDATE issues SET updated_at = ? WHERE id = ?").run("2026-09-01T00:00:00.000Z", moved.id);
  const q = encodeURIComponent("R385 filter");
  const repoParam = encodeURIComponent(repo);
  const newest = await r228Get(app, `?q=${q}&repo=${repoParam}&page=1&limit=10`);
  assert.deepEqual(newest.issues.map((i) => i.id), [moved.id, keep.id]);
  const oldest = await r228Get(app, `?q=${q}&repo=${repoParam}&page=1&limit=10&direction=asc`);
  assert.deepEqual(oldest.issues.map((i) => i.id), [keep.id, moved.id]);
  assert.equal(oldest.total, newest.total);
  const byStatus = await r228Get(app, `?q=${q}&status=developing&page=1&limit=10&direction=asc`);
  assert.deepEqual(byStatus.issues.map((i) => i.id), [moved.id]);
  const attention = await r228Get(app, `?q=${q}&needsAttention=1&page=1&limit=10&direction=asc`);
  assert.deepEqual(attention.issues.map((i) => i.id), [moved.id]);
  await app.close();
});

test("NOT-217: PATCH reviewer-only edit records before/after reviewers without touching the developer", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Reviewer swap",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CURSOR_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
      },
    })
  ).json() as { id: string };

  const res = await app.inject({
    method: "PATCH",
    url: `/api/issues/${created.id}`,
    payload: { reviewerAgentId: BUILTIN_AGENT_CLAUDE_ID },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { developerAgentId: string; reviewerAgentId: string };
  assert.equal(body.developerAgentId, BUILTIN_AGENT_CURSOR_ID);
  assert.equal(body.reviewerAgentId, BUILTIN_AGENT_CLAUDE_ID);

  const events = listWorkflowEventsForIssue(created.id).filter((e) => e.type === "issue.reassigned");
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]!.payloadJson!), {
    fromRepo: "github.com/acme/app",
    toRepo: "github.com/acme/app",
    fromDeveloperAgentId: BUILTIN_AGENT_CURSOR_ID,
    toDeveloperAgentId: BUILTIN_AGENT_CURSOR_ID,
    fromReviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    toReviewerAgentId: BUILTIN_AGENT_CLAUDE_ID,
  });
  // No-op rewrites (same assignment) emit no audit event.
  assert.equal(
    (await app.inject({ method: "PATCH", url: `/api/issues/${created.id}`, payload: { reviewerAgentId: BUILTIN_AGENT_CLAUDE_ID } })).statusCode,
    200
  );
  assert.equal(
    listWorkflowEventsForIssue(created.id).filter((e) => e.type === "issue.reassigned").length,
    1
  );
  await app.close();
});

test("NOT-217: PATCH title-only edit on a queued issue emits no reassignment event", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Title tweak",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CURSOR_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
      },
    })
  ).json() as { id: string };

  const res = await app.inject({
    method: "PATCH",
    url: `/api/issues/${created.id}`,
    payload: { title: "Title tweaked" },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(
    listWorkflowEventsForIssue(created.id).filter((e) => e.type === "issue.reassigned").length,
    0
  );
  await app.close();
});

test("NOT-217: PATCH that races admission answers 409 and never mutates the frozen workflow snapshot", async () => {
  const app = await buildApp();
  const healthyDev = createAgent({
    name: `not217-dev-${Math.random()}`,
    runtime: "claude_code",
    deckId: "00000000-0000-4000-a000-000000002217",
  });
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Raced edit",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CURSOR_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
      },
    })
  ).json() as { id: string };
  // The editor is open; another request admits the issue first.
  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${created.id}/start` })).statusCode, 200);
  assert.equal(getQueuedEntryForIssue(created.id), null);

  // Save now conflicts instead of displaying stale success.
  const save = await app.inject({
    method: "PATCH",
    url: `/api/issues/${created.id}`,
    payload: { developerAgentId: healthyDev.id, reviewerAgentId: healthyDev.id },
  });
  assert.equal(save.statusCode, 409);
  // Admitted issues read as their live status; parked-needs_human ones name the workflow.
  // Either way the save conflicts instead of displaying stale success.
  assert.match(String((save.json() as { error: string }).error), /developing|active workflow/);

  const issue = getIssue(created.id)!;
  assert.equal(issue.developerAgentId, BUILTIN_AGENT_CURSOR_ID, "frozen assignment untouched");
  assert.equal(issue.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID, "frozen assignment untouched");
  assert.equal(
    listWorkflowEventsForIssue(created.id).filter((e) => e.type === "issue.reassigned").length,
    0,
    "a conflicted edit leaves no audit event"
  );
  await app.close();
});

test("NOT-240: PATCH repository plus agents on an unqueued ready issue succeeds, stays unqueued, and audits before/after", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Unqueued reconfig",
        repo: "acme/old-repo",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CURSOR_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
        enqueue: false,
      },
    })
  ).json() as { id: string };
  assert.equal(getQueuedEntryForIssue(created.id), null);

  const res = await app.inject({
    method: "PATCH",
    url: `/api/issues/${created.id}`,
    payload: {
      repo: "https://github.com/acme/new-repo.git",
      developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
      reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { repo: string; developerAgentId: string; reviewerAgentId: string };
  assert.equal(body.repo, "github.com/acme/new-repo", "repo is normalized like issue creation");
  assert.equal(body.developerAgentId, BUILTIN_AGENT_CLAUDE_ID);
  assert.equal(body.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
  assert.equal(getQueuedEntryForIssue(created.id), null, "an unqueued save stays unqueued");

  const events = listWorkflowEventsForIssue(created.id).filter((e) => e.type === "issue.reassigned");
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]!.payloadJson!), {
    fromRepo: "github.com/acme/old-repo",
    toRepo: "github.com/acme/new-repo",
    fromDeveloperAgentId: BUILTIN_AGENT_CURSOR_ID,
    toDeveloperAgentId: BUILTIN_AGENT_CLAUDE_ID,
    fromReviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    toReviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
  });
  await app.close();
});

test("NOT-371: PATCH repository onto an active sibling's repo keeps position with no repository wait reason", async () => {
  const { setMaxActiveIssues } = await import("../repository/admission-settings.js");
  const app = await buildApp();
  try {
    // Two global slots: one admitted issue never blocks on capacity, so the free
    // slot proves repository identity alone never gates the queued sibling.
    setMaxActiveIssues(2);
    const mk = (title: string, repo: string) =>
      app.inject({
        method: "POST",
        url: "/api/issues",
        payload: {
          title,
          repo,
          baseBranch: "main",
          developerAgentId: BUILTIN_AGENT_CURSOR_ID,
          reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
          acceptanceCriteria: "It works",
        },
      });
    const holderId = ((await mk("Repo holder", "acme/hot-repo")).json() as { id: string }).id;
    assert.equal((await app.inject({ method: "POST", url: `/api/issues/${holderId}/execute` })).statusCode, 200);
    const queuedId = ((await mk("Queued mover", "acme/cold-repo")).json() as { id: string }).id;
    assert.equal(queueStatusForIssue(queuedId)?.position, 1);
    assert.equal(queueStatusForIssue(queuedId)?.waitReason, null);

    // Move onto the active sibling's repository: same position, still "next up" —
    // no repository-slot wait reason is ever synthesized.
    const clash = await app.inject({
      method: "PATCH",
      url: `/api/issues/${queuedId}`,
      payload: { repo: "acme/hot-repo" },
    });
    assert.equal(clash.statusCode, 200, clash.body);
    assert.equal((clash.json() as { repo: string }).repo, "github.com/acme/hot-repo");
    assert.equal(queueStatusForIssue(queuedId)?.position, 1, "a repository change must not reorder");
    assert.equal(queueStatusForIssue(queuedId)?.waitReason, null);

    // Move off to another repository: identical read state, position kept.
    const free = await app.inject({
      method: "PATCH",
      url: `/api/issues/${queuedId}`,
      payload: { repo: "acme/free-repo" },
    });
    assert.equal(free.statusCode, 200, free.body);
    assert.equal(queueStatusForIssue(queuedId)?.position, 1);
    assert.equal(queueStatusForIssue(queuedId)?.waitReason, null);

    const events = listWorkflowEventsForIssue(queuedId).filter((e) => e.type === "issue.reassigned");
    assert.equal(events.length, 2, "each repository change is its own audit event");
    assert.deepEqual(JSON.parse(events[0]!.payloadJson!), {
      fromRepo: "github.com/acme/cold-repo",
      toRepo: "github.com/acme/hot-repo",
      fromDeveloperAgentId: BUILTIN_AGENT_CURSOR_ID,
      toDeveloperAgentId: BUILTIN_AGENT_CURSOR_ID,
      fromReviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
      toReviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    });
  } finally {
    setMaxActiveIssues(1);
  }
  await app.close();
});

test("NOT-240: PATCH rejects an invalid repository and leaves the row and audit untouched", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Repo validation",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CURSOR_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
        enqueue: false,
      },
    })
  ).json() as { id: string };

  const bad = await app.inject({
    method: "PATCH",
    url: `/api/issues/${created.id}`,
    payload: { repo: "/tmp/local-path" },
  });
  assert.equal(bad.statusCode, 400);
  assert.equal(getIssue(created.id)!.repo, "github.com/acme/app");
  assert.equal(
    listWorkflowEventsForIssue(created.id).filter((e) => e.type === "issue.reassigned").length,
    0
  );

  // A same-value repository rewrite is a no-op: 200 with no audit event.
  const same = await app.inject({
    method: "PATCH",
    url: `/api/issues/${created.id}`,
    payload: { repo: "acme/app" },
  });
  assert.equal(same.statusCode, 200, same.body);
  assert.equal(
    listWorkflowEventsForIssue(created.id).filter((e) => e.type === "issue.reassigned").length,
    0
  );
  await app.close();
});

test("NOT-240: PATCH repository that races admission answers 409 and never mutates the frozen snapshot", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Raced repo edit",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CURSOR_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
      },
    })
  ).json() as { id: string };
  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${created.id}/start` })).statusCode, 200);

  const save = await app.inject({
    method: "PATCH",
    url: `/api/issues/${created.id}`,
    payload: { repo: "acme/other", developerAgentId: BUILTIN_AGENT_CLAUDE_ID },
  });
  assert.equal(save.statusCode, 409);
  assert.match(String((save.json() as { error: string }).error), /developing|active workflow/);

  const issue = getIssue(created.id)!;
  assert.equal(issue.repo, "github.com/acme/app", "frozen repository untouched");
  assert.equal(issue.developerAgentId, BUILTIN_AGENT_CURSOR_ID, "frozen assignment untouched");
  assert.equal(
    listWorkflowEventsForIssue(created.id).filter((e) => e.type === "issue.reassigned").length,
    0,
    "a conflicted edit leaves no audit event"
  );
  await app.close();
});

// ---------------------------------------------------------------------------
// NOT-239: Close issue — retire a `ready` issue that should never run.
// ---------------------------------------------------------------------------

/** A startable `ready` issue through the same HTTP create the UI uses. */
async function createClosableIssue(
  app: Awaited<ReturnType<typeof buildApp>>,
  title: string,
  extra: Record<string, unknown> = {}
): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/issues",
    payload: {
      title,
      repo: "acme/app",
      baseBranch: "main",
      developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
      reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
      acceptanceCriteria: "It works",
      ...extra,
    },
  });
  assert.equal(res.statusCode, 200, res.body);
  return (res.json() as { id: string }).id;
}

function closeEvents(issueId: string) {
  return listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.closed");
}

test("NOT-239: close retires an unqueued ready issue with no execution records", async () => {
  const app = await buildApp();
  const id = await createClosableIssue(app, "Obsolete draft", { enqueue: false });
  const before = getIssue(id)!;

  const res = await app.inject({
    method: "POST",
    url: `/api/issues/${id}/close`,
    payload: { closedBy: "yusuke" },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { issueStatus: "closed", alreadyClosed: false });

  const detail = (await app.inject({ method: "GET", url: `/api/issues/${id}` })).json() as {
    issue: { status: string; branch: string | null; prNumber: number | null };
    timeline: Array<{
      type: string;
      actorType: string;
      actorRef: string | null;
      ts: string;
      payloadJson: string | null;
    }>;
    queued: boolean;
    queueEntry: { position: number; waitReason: string | null } | null;
  };
  assert.equal(detail.issue.status, "closed");
  assert.equal(detail.issue.branch, before.branch, "close creates no branch");
  assert.equal(detail.issue.prNumber, null, "close creates no PR");
  assert.equal(detail.queued, false);
  assert.equal(detail.queueEntry, null);

  // Exactly one durable human-authored close event naming who closed and when.
  const closed = detail.timeline.filter((e) => e.type === "issue.closed");
  assert.equal(closed.length, 1);
  assert.equal(closed[0]!.actorType, "human");
  assert.equal(closed[0]!.actorRef, "yusuke");
  assert.ok(closed[0]!.ts, "close event carries its timestamp");
  const payload = JSON.parse(closed[0]!.payloadJson!) as Record<string, unknown>;
  assert.equal(payload.reason, "closed_by_operator");
  assert.equal(payload.closedBy, "yusuke");
  assert.equal(typeof payload.closedAt, "string");
  assert.equal(payload.wasQueued, false);
  assert.equal(payload.resolvedActions, 0);

  // No execution records of any kind.
  assert.equal(listWorkflowInstancesForIssue(id).length, 0);
  assert.equal(listWorkItemsForIssue(id).length, 0);
  assert.equal(listWorkerSessionsForIssue(id).length, 0);
  await app.close();
});

test("NOT-239: close on a queued ready issue atomically removes the entry and advances the next issue", async () => {
  const app = await buildApp();
  const first = await createClosableIssue(app, "First in line");
  const second = await createClosableIssue(app, "Second in line");
  assert.equal(queueStatusForIssue(first)?.position, 1);
  assert.equal(queueStatusForIssue(second)?.position, 2);

  const res = await app.inject({ method: "POST", url: `/api/issues/${first}/close` });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { issueStatus: "closed", alreadyClosed: false });

  assert.equal(getIssue(first)!.status, "closed");
  assert.equal(getQueuedEntryForIssue(first), null, "queue entry removed with the close");
  assert.equal(queueStatusForIssue(second)?.position, 1, "next issue advances normally");

  const payload = JSON.parse(closeEvents(first)[0]!.payloadJson!);
  assert.equal(payload.wasQueued, true);
  await app.close();
});

test("NOT-239: close is idempotent — a repeat on closed writes no new event", async () => {
  const app = await buildApp();
  const id = await createClosableIssue(app, "Twice closed", { enqueue: false });

  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${id}/close` })).statusCode, 200);
  const second = await app.inject({ method: "POST", url: `/api/issues/${id}/close` });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.json(), { issueStatus: "closed", alreadyClosed: true });
  assert.equal(closeEvents(id).length, 1, "a repeated close must not append another event");
  await app.close();
});

test("NOT-239: close 404s for an unknown issue", async () => {
  const app = await buildApp();
  const res = await app.inject({ method: "POST", url: "/api/issues/does-not-exist/close" });
  assert.equal(res.statusCode, 404);
  await app.close();
});

test("NOT-239: close refuses once execution started — exactly one terminal outcome, Abort stays the stop", async () => {
  const app = await buildApp();
  const id = await createClosableIssue(app, "Already running");
  const started = await app.inject({ method: "POST", url: `/api/issues/${id}/start` });
  assert.equal(started.statusCode, 200);
  assert.equal((started.json() as { state: string }).state, "admitted");

  const res = await app.inject({ method: "POST", url: `/api/issues/${id}/close` });
  assert.equal(res.statusCode, 409);
  assert.match((res.json() as { error: string }).error, /active workflow|Abort/);

  // Execution won: still developing, one instance, and no close event.
  assert.equal(getIssue(id)!.status, "developing");
  assert.equal(listWorkflowInstancesForIssue(id).length, 1);
  assert.equal(closeEvents(id).length, 0);
  await app.close();
});

test("NOT-239: close needs no readiness — an underspecified ready issue still closes", async () => {
  const app = await buildApp();
  // No acceptance criteria: unstartable, still `ready`, queued with a wait reason.
  const id = await createClosableIssue(app, "Misconfigured", { acceptanceCriteria: undefined });
  const cleared = await app.inject({
    method: "PATCH",
    url: `/api/issues/${id}`,
    payload: { acceptanceCriteria: null },
  });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.ok(getQueuedEntryForIssue(id), "still queued before close");

  const res = await app.inject({ method: "POST", url: `/api/issues/${id}/close` });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(getIssue(id)!.status, "closed");
  assert.equal(getQueuedEntryForIssue(id), null);
  await app.close();
});

test("NOT-239: a closed issue can never be admitted afterwards", async () => {
  const app = await buildApp();
  const id = await createClosableIssue(app, "Never run");
  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${id}/close` })).statusCode, 200);

  const start = await app.inject({ method: "POST", url: `/api/issues/${id}/start` });
  assert.equal(start.statusCode, 409);

  const execute = await app.inject({ method: "POST", url: `/api/issues/${id}/execute` });
  assert.equal(execute.statusCode, 409);

  // (The queue router is not mounted on this issues-only app — enqueue is
  // asserted at the repository level, which is what the route calls.)
  const { enqueueIssue } = await import("../repository/queue-entries.js");
  assert.throws(() => enqueueIssue(id), (err: unknown) => {
    assert.equal((err as { code?: number }).code, 409);
    assert.match(err instanceof Error ? err.message : String(err), /cannot enqueue/);
    return true;
  });

  // A coordinator tick racing the close finds nothing to start.
  assert.equal(await admitNext(), null);
  assert.equal(listWorkflowInstancesForIssue(id).length, 0);
  await app.close();
});

test("NOT-239: closed issues leave the default paginated list but stay findable by status filter and direct URL", async () => {
  const app = await buildApp();
  const closedId = await createClosableIssue(app, "Retired work");
  const activeId = await createClosableIssue(app, "Live work");
  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${closedId}/close` })).statusCode, 200);

  const def = (await app.inject({ method: "GET", url: "/api/issues?page=1" })).json() as {
    issues: Array<{ id: string }>;
  };
  assert.ok(def.issues.some((i) => i.id === activeId), "active issue stays in the default view");
  assert.ok(!def.issues.some((i) => i.id === closedId), "closed issue leaves the default view");

  const filtered = (await app.inject({ method: "GET", url: "/api/issues?status=closed&page=1" })).json() as {
    issues: Array<{ id: string }>;
  };
  assert.ok(filtered.issues.some((i) => i.id === closedId), "status filter still finds closed work");

  const direct = await app.inject({ method: "GET", url: `/api/issues/${closedId}` });
  assert.equal(direct.statusCode, 200);
  assert.equal((direct.json() as { issue: { status: string } }).issue.status, "closed");

  // Legacy unpaginated list (CLI contract) is untouched.
  const legacy = (await app.inject({ method: "GET", url: "/api/issues" })).json() as Array<{ id: string }>;
  assert.ok(legacy.some((i) => i.id === closedId));
  await app.close();
});

// NOT-358: parked agent-swap and cap-wait park shared helpers.
async function n358ParkAtAttemptsExhausted(
  app: Awaited<ReturnType<typeof buildApp>>,
  extra: Record<string, unknown> = {}
) {
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Swap me",
        description: "old",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        maxReviewRounds: 1,
        acceptanceCriteria: "Old criteria",
        ...extra,
      },
    })
  ).json() as { id: string };
  // Force-started: an HTTP start would queue behind other in-flight issues in the
  // same test — the PATCH surface under test is identical either way.
  assert.equal(startWorkflow(created.id).ok, true);
  const complete = async (outcome: Parameters<typeof applyCompletion>[2]) => {
    const item = claimWorkItem("route-test", { leaseMs: 60_000 })!;
    await applyCompletion(item.id, item.leaseToken!, outcome);
  };
  await complete({ kind: "clean_handoff", branch: "swap-b", headSha: "abc", baseSha: "base", prNumber: 1, prUrl: "https://gh/pr/1" });
  // NOT-961: this issue's one operator round is already spent, so the limit parks.
  spendOperatorRound(created.id);
  await complete({
    kind: "verdict",
    result: ReviewerResult.parse({
      verdict: "changes_requested",
      baseSha: "b",
      headSha: "h",
      acceptanceCriteriaAssessment: "ok",
      evidenceAssessment: "ok",
      findings: [],
      risks: [],
    }),
  });
  return created.id;
}

/** The frozen profile snapshot the resumed round carries — what the next session spawns from. */
function n358PendingSnapshot(issueId: string, kind: "developer" | "reviewer") {
  const item = listWorkItemsForIssue(issueId).find((i) => i.status === "pending" && i.kind === kind)!;
  assert.ok(item, `expected a pending ${kind} work item`);
  const payload = JSON.parse(item.payloadJson!) as { profileSnapshot?: string };
  const snapshot = JSON.parse(payload.profileSnapshot!) as { agentId: string; runtime: string; role: string };
  return snapshot;
}

test("NOT-358: PATCH swaps the developer alone at an attempts_exhausted park, and resume freezes the new profile", async () => {
  const app = await buildApp();
  const issueId = await n358ParkAtAttemptsExhausted(app);
  const patch = (payload: object) => app.inject({ method: "PATCH", url: `/api/issues/${issueId}`, payload });

  const res = await patch({ developerAgentId: BUILTIN_AGENT_CODEX_ID });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { developerAgentId: string; reviewerAgentId: string; branch: string | null; currentRound: number; maxReviewRounds: number };
  assert.equal(body.developerAgentId, BUILTIN_AGENT_CODEX_ID);
  assert.equal(body.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID, "the other role is untouched");
  assert.equal(body.branch, "swap-b", "the swap keeps the existing branch");
  assert.deepEqual([body.currentRound, body.maxReviewRounds], [1, 1], "rounds are unchanged");

  const events = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.reassigned");
  assert.equal(events.length, 1);
  assert.deepEqual(JSON.parse(events[0]!.payloadJson!), {
    fromRepo: "github.com/acme/app",
    toRepo: "github.com/acme/app",
    fromDeveloperAgentId: BUILTIN_AGENT_CLAUDE_ID,
    toDeveloperAgentId: BUILTIN_AGENT_CODEX_ID,
    fromReviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    toReviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
  });

  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "attempts_exhausted")!;
  assert.equal(resolveHumanActionAndAdvance(action.id, "op", "retry").ok, true);
  // The resumed developer round carries the NEW profile — the worker loop builds the
  // spawned session (agent + runtime) from exactly this snapshot.
  const snapshot = n358PendingSnapshot(issueId, "developer");
  assert.equal(snapshot.agentId, BUILTIN_AGENT_CODEX_ID);
  assert.equal(snapshot.runtime, "codex_local");
  assert.equal(snapshot.role, "developer");
  await app.close();
});

test("NOT-358: PATCH swaps the reviewer alone and both roles together at a policy_escalation park", async () => {
  const app = await buildApp();
  const created = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Capped",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
      },
    })
  ).json() as { id: string };
  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${created.id}/start` })).statusCode, 200);
  const item = claimWorkItem("route-test", { leaseMs: 60_000 })!;
  const until = new Date(Date.now() + 300_000).toISOString();
  // NOT-1257: build the parkable wait through the unchanged pre-spawn deferral.
  const deferredWait = deferLeasedWorkItemForUsageCap(
    item,
    item.leaseToken!,
    { kind: "usage_capped", until, reason: "claude_code usage capped — five_hour limit rejected" },
    getIssue(created.id)!,
    getActiveWorkflowInstance(created.id)!
  );
  assert.equal(deferredWait.deferred, true);

  // The detail names the wait — the dashboard parks from this notice.
  const waiting = (await app.inject({ method: "GET", url: `/api/issues/${created.id}` })).json() as {
    capWait: { kind: string; until: string; reason: string } | null;
  };
  assert.deepEqual(waiting.capWait, {
    kind: "usage_capped",
    until,
    reason: "claude_code usage capped — five_hour limit rejected",
  });

  const parked = await app.inject({ method: "POST", url: `/api/issues/${created.id}/park`, payload: {} });
  assert.equal(parked.statusCode, 200);
  const parkedBody = parked.json() as { id: string; status: string; humanActionId: string };
  assert.equal(parkedBody.status, "needs_human");
  assert.ok(parkedBody.humanActionId);

  const patch = (payload: object) => app.inject({ method: "PATCH", url: `/api/issues/${created.id}`, payload });
  const revRes = await patch({ reviewerAgentId: BUILTIN_AGENT_CLAUDE_ID });
  assert.equal(revRes.statusCode, 200);
  assert.equal((revRes.json() as { reviewerAgentId: string }).reviewerAgentId, BUILTIN_AGENT_CLAUDE_ID);

  const bothRes = await patch({ developerAgentId: BUILTIN_AGENT_CODEX_ID, reviewerAgentId: BUILTIN_AGENT_CURSOR_ID });
  assert.equal(bothRes.statusCode, 200);
  const bothBody = bothRes.json() as { developerAgentId: string; reviewerAgentId: string };
  assert.equal(bothBody.developerAgentId, BUILTIN_AGENT_CODEX_ID);
  assert.equal(bothBody.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
  assert.equal(
    listWorkflowEventsForIssue(created.id).filter((e) => e.type === "issue.reassigned").length,
    2,
    "one reassigned event per PATCH"
  );

  const action = listHumanActionsForIssue(created.id).find((a) => a.status === "open")!;
  assert.equal(action.actionType, "policy_escalation");
  assert.equal(resolveHumanActionAndAdvance(action.id, "op", "resume").ok, true);
  const snapshot = n358PendingSnapshot(created.id, "developer");
  assert.equal(snapshot.agentId, BUILTIN_AGENT_CODEX_ID);
  assert.equal(snapshot.runtime, "codex_local");
  await app.close();
});

test("NOT-358: PATCH agent IDs are rejected while running, queued behind work, completed, or with an active session (409), and unknown IDs are 400", async () => {
  const app = await buildApp();
  const mk = async (title: string) =>
    (
      (await app.inject({
        method: "POST",
        url: "/api/issues",
        payload: {
          title,
          repo: "acme/app",
          baseBranch: "main",
          developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
          reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
          acceptanceCriteria: "It works",
        },
      })).json() as { id: string }
    ).id;
  const patch = (id: string, payload: object) => app.inject({ method: "PATCH", url: `/api/issues/${id}`, payload });
  // `claimWorkItem` takes the oldest claimable item across issues — cancel each flow's
  // leftovers so later flows claim their own items.
  const cancelPending = (id: string) => {
    for (const i of listWorkItemsForIssue(id)) {
      if (i.status === "pending" || i.status === "leased") cancelWorkItem(i.id);
    }
  };

  // Running: a pending developer item owns the snapshot.
  const runningId = await mk("Running swap");
  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${runningId}/start` })).statusCode, 200);
  assert.equal((await patch(runningId, { developerAgentId: BUILTIN_AGENT_CODEX_ID })).statusCode, 409);
  assert.equal(getIssue(runningId)!.developerAgentId, BUILTIN_AGENT_CLAUDE_ID);
  assert.equal(listWorkflowEventsForIssue(runningId).filter((e) => e.type === "issue.reassigned").length, 0);
  cancelPending(runningId);

  // Queued behind work: parked at policy_escalation but a work item is still pending.
  // Force-started directly: an HTTP start would queue behind the running issue above.
  const queuedId = await mk("Queued swap");
  assert.equal(startWorkflow(queuedId).ok, true);
  transitionIssue(queuedId, "needs_human");
  createHumanAction({
    issueId: queuedId,
    actionType: "policy_escalation",
    reason: "test park",
    question: "Resume?",
  });
  assert.equal((await patch(queuedId, { reviewerAgentId: BUILTIN_AGENT_CLAUDE_ID })).statusCode, 409);
  assert.equal(getIssue(queuedId)!.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);
  cancelPending(queuedId);

  // Completed: history is immutable.
  const doneId = await mk("Done swap");
  transitionIssue(doneId, "developing");
  transitionIssue(doneId, "reviewing");
  transitionIssue(doneId, "final_review");
  transitionIssue(doneId, "done");
  assert.equal((await patch(doneId, { developerAgentId: BUILTIN_AGENT_CODEX_ID })).statusCode, 409);

  // Active session: parked with nothing pending/leased, but a worker still runs.
  const sessionId = await mk("Session swap");
  assert.equal(startWorkflow(sessionId).ok, true);
  const pending = claimWorkItem("route-test", { leaseMs: 60_000 })!;
  assert.equal(pending.issueId, sessionId);
  cancelWorkItem(pending.id);
  transitionIssue(sessionId, "needs_human");
  createHumanAction({
    issueId: sessionId,
    actionType: "policy_escalation",
    reason: "test park",
    question: "Resume?",
  });
  const worker = createWorkerSession({
    issueId: sessionId,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: "claude_code",
  });
  startSession(worker.id);
  const sessionRes = await patch(sessionId, { developerAgentId: BUILTIN_AGENT_CODEX_ID });
  assert.equal(sessionRes.statusCode, 409);
  assert.match((sessionRes.json() as { error: string }).error, /running session/);
  assert.equal(getIssue(sessionId)!.developerAgentId, BUILTIN_AGENT_CLAUDE_ID);

  // Unknown agent profiles are 400 and change nothing — at both park flavors.
  const parkedId = await n358ParkAtAttemptsExhausted(app);
  const unknownId = randomUUID();
  assert.equal((await patch(parkedId, { developerAgentId: unknownId })).statusCode, 400);
  assert.equal((await patch(parkedId, { reviewerAgentId: unknownId })).statusCode, 400);
  assert.equal(getIssue(parkedId)!.developerAgentId, BUILTIN_AGENT_CLAUDE_ID);
  assert.equal(getIssue(parkedId)!.reviewerAgentId, BUILTIN_AGENT_CURSOR_ID);

  // Locked fields stay locked at a policy_escalation park too.
  assert.equal((await patch(queuedId, { maxReviewRounds: 5 })).statusCode, 409);
  await app.close();
});

test("NOT-358: POST /api/issues/:id/park parks cap waits, and rejects anything else", async () => {
  const app = await buildApp();
  assert.equal((await app.inject({ method: "POST", url: "/api/issues/does-not-exist/park", payload: {} })).statusCode, 404);

  // No active workflow: nothing to park.
  const ready = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Never started",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
      },
    })
  ).json() as { id: string };
  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${ready.id}/park`, payload: {} })).statusCode, 409);

  // A plain pending item is not a cap wait.
  const plain = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Plain pending",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
      },
    })
  ).json() as { id: string };
  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${plain.id}/start` })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: `/api/issues/${plain.id}/park`, payload: {} })).statusCode, 409);
  // Cancel the plain pending item — `claimWorkItem` takes the oldest claimable item
  // across issues, so later flows must not see it.
  for (const i of listWorkItemsForIssue(plain.id)) {
    if (i.status === "pending" || i.status === "leased") cancelWorkItem(i.id);
  }

  // A running session blocks the park even when a cap wait is pending.
  const live = (
    await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Live session",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        acceptanceCriteria: "It works",
      },
    })
  ).json() as { id: string };
  assert.equal(startWorkflow(live.id).ok, true);
  const liveItem = claimWorkItem("route-test", { leaseMs: 60_000 })!;
  assert.equal(liveItem.issueId, live.id);
  // NOT-1466: Muse Dev is never an automatic developer fallback, so the
  // cap reroute below needs a non-Muse fallback (the builtins have no Deck
  // and the only other decked profiles in this file are muse_code) to land
  // in the rerouted `developing` state the park-rejection assertions check.
  createAgent({
    name: `not358-codex-fallback-${Math.random()}`,
    runtime: "codex_local",
    deckId: "00000000-0000-4000-a000-000000000099",
  });
  await applyCompletion(liveItem.id, liveItem.leaseToken!, {
    kind: "usage_capped",
    until: new Date(Date.now() + 300_000).toISOString(),
    reason: "claude_code usage capped — test",
  });
  const liveSession = createWorkerSession({
    issueId: live.id,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: "claude_code",
  });
  startSession(liveSession.id);
  const livePark = await app.inject({ method: "POST", url: `/api/issues/${live.id}/park`, payload: {} });
  assert.equal(livePark.statusCode, 409);
  assert.equal(getIssue(live.id)!.status, "developing");
  assert.ok(
    listWorkItemsForIssue(live.id).some((i) => i.status === "pending"),
    "the rejected park cancels nothing"
  );
  await app.close();
});

test("NOT-961: GET /api/issues rows expose operatorParentId and GET /api/issues/:id returns issue.operatorRound", async () => {
  const { createIssue } = await import("../repository/issues.js");
  const { createOperatorRound, linkOperatorFollowUp, updateOperatorRound } = await import(
    "../repository/operator-rounds.js"
  );
  const base = {
    repo: "acme/app",
    baseBranch: "main",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
  };
  const parent = createIssue({ ...base, title: "Parent" });
  const child = createIssue({ ...base, title: "Follow-up", source: "agent" });
  const plain = createIssue({ ...base, title: "Unrelated" });
  createOperatorRound({
    issueId: parent.id,
    workflowInstanceId: randomUUID(),
    trigger: "changes_requested",
    findings: [{ fingerprint: "polish", severity: "non_blocking", title: "Polish", rationale: "r" }],
    startHeadSha: "head1",
  });
  linkOperatorFollowUp(parent.id, "polish", child.id);
  updateOperatorRound(parent.id, { outcome: "awaiting_merge", validatedHeadSha: "head2" });

  const app = await buildApp();
  for (const url of ["/api/issues", "/api/issues?page=1&limit=25"]) {
    const res = await app.inject({ method: "GET", url });
    const body = res.json() as Array<{ id: string; operatorParentId: string | null }> | { issues: Array<{ id: string; operatorParentId: string | null }> };
    const rows = Array.isArray(body) ? body : body.issues;
    assert.equal(rows.find((r) => r.id === child.id)?.operatorParentId, parent.id, url);
    assert.equal(rows.find((r) => r.id === plain.id)?.operatorParentId, null, url);
    assert.equal(rows.find((r) => r.id === parent.id)?.operatorParentId, null, url);
  }

  const detail = (await app.inject({ method: "GET", url: `/api/issues/${parent.id}` })).json() as {
    issue: { operatorRound: { outcome: string; followUpIds: string[]; validatedHeadSha: string } | null };
  };
  assert.equal(detail.issue.operatorRound?.outcome, "awaiting_merge", "merged only after a confirmed merge");
  assert.deepEqual(detail.issue.operatorRound?.followUpIds, [child.id]);
  assert.equal(detail.issue.operatorRound?.validatedHeadSha, "head2");

  const childDetail = (await app.inject({ method: "GET", url: `/api/issues/${child.id}` })).json() as {
    issue: { operatorRound: unknown; operatorParentId: string | null };
  };
  assert.equal(childDetail.issue.operatorRound, null);
  assert.equal(childDetail.issue.operatorParentId, parent.id);

  const plainDetail = (await app.inject({ method: "GET", url: `/api/issues/${plain.id}` })).json() as {
    issue: { operatorRound: unknown };
  };
  assert.equal(plainDetail.issue.operatorRound, null);
  await app.close();
});

test("NOT-1307: non-loopback callers need a valid Bearer token for reads and mutations (loopback exempt, gate fails closed, bearer never logged)", async () => {
  // Load the gate module when present (head). At the pre-fix base it does not
  // exist, so fall back to the base wiring (issue routes only, no auth hook):
  // the boundary assertions below then reproduce the old behavior — a remote
  // unauthenticated read/mutation succeeds — and fail on the 401 expectation
  // instead of on a missing-module (TS2307 / ERR_MODULE_NOT_FOUND) error. The
  // specifier is indirect for exactly that reason: a literal path would fail
  // the base `tsc` build before any assertion runs.
  interface RemoteAuthModuleForTest {
    resolveListenHost: (env: NodeJS.ProcessEnv) => string;
    isLoopbackHost: (value: string) => boolean;
    assertBindingAuthorized: (host: string, token: string | undefined) => void;
    registerRemoteAuth: (app: ReturnType<typeof Fastify>, opts: { token?: string }) => Promise<void>;
    API_AUTH_REDACT_PATHS: readonly string[];
  }
  const authSpecifier: string = "../config/remote-auth.js";
  const auth = (await import(authSpecifier).catch(() => null)) as RemoteAuthModuleForTest | null;
  const TOKEN = "not1307-test-token-do-not-log";
  const REMOTE = "203.0.113.7";

  if (auth) {
    // Startup gate: default host is loopback and needs no credential; a nonlocal
    // bind without a credential fails before listen; with one it may proceed.
    assert.equal(auth.resolveListenHost({} as NodeJS.ProcessEnv), "127.0.0.1");
    assert.equal(auth.isLoopbackHost("127.0.0.1"), true);
    assert.equal(auth.isLoopbackHost("::1"), true);
    assert.equal(auth.isLoopbackHost("0.0.0.0"), false);
    assert.doesNotThrow(() => auth.assertBindingAuthorized("127.0.0.1", undefined));
    assert.throws(() => auth.assertBindingAuthorized("0.0.0.0", undefined), /AGENT_DEALER_API_TOKEN/);
    assert.doesNotThrow(() => auth.assertBindingAuthorized("0.0.0.0", TOKEN));
  }

  const logChunks: string[] = [];
  const logStream = {
    write: (chunk: string) => {
      logChunks.push(String(chunk));
      return true;
    },
  };
  const redactPaths = auth ? [...auth.API_AUTH_REDACT_PATHS] : ["req.headers.authorization"];
  const app = Fastify({ logger: { stream: logStream, level: "info", redact: redactPaths } });
  try {
  if (auth) await auth.registerRemoteAuth(app, { token: TOKEN });
  await registerIssueRoutes(app);
  const payload = {
    title: "Remote gated",
    repo: "acme/app",
    baseBranch: "main",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    acceptanceCriteria: "It works",
  };

  // Loopback compatibility: this machine needs no credential.
  const loopbackList = await app.inject({ method: "GET", url: "/api/issues" });
  assert.equal(loopbackList.statusCode, 200);

  // Remote read without a credential: denied, and the body echoes nothing secret.
  const remoteNoAuth = await app.inject({ method: "GET", url: "/api/issues", remoteAddress: REMOTE });
  assert.equal(remoteNoAuth.statusCode, 401);
  assert.ok(!remoteNoAuth.body.includes(TOKEN));

  // Remote read with an invalid credential: denied.
  const remoteBadAuth = await app.inject({
    method: "GET",
    url: "/api/issues",
    remoteAddress: REMOTE,
    headers: { authorization: "Bearer wrong-token" },
  });
  assert.equal(remoteBadAuth.statusCode, 401);

  // Remote mutation without a credential: denied and nothing persists.
  const countIssues = () => (getDb().prepare("SELECT COUNT(*) AS n FROM issues").get() as { n: number }).n;
  const before = countIssues();
  const deniedCreate = await app.inject({ method: "POST", url: "/api/issues", remoteAddress: REMOTE, payload });
  assert.equal(deniedCreate.statusCode, 401);
  assert.equal(countIssues(), before, "denied remote mutation must not persist");

  // Authorized remote identity reaches the permitted operations (mutation + read).
  const remoteCreate = await app.inject({
    method: "POST",
    url: "/api/issues",
    remoteAddress: REMOTE,
    headers: { authorization: `Bearer ${TOKEN}` },
    payload,
  });
  assert.equal(remoteCreate.statusCode, 200);
  const createdId = (remoteCreate.json() as { id: string }).id;
  const remoteList = await app.inject({
    method: "GET",
    url: "/api/issues",
    remoteAddress: REMOTE,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(remoteList.statusCode, 200);
  assert.ok((remoteList.json() as Array<{ id: string }>).some((i) => i.id === createdId));
  assert.ok(!remoteList.body.includes(TOKEN), "responses never echo the bearer");
  } finally {
    await app.close();
  }

  const logs = logChunks.join("");
  assert.ok(logs.length > 0, "request logs were captured");
  assert.ok(!logs.includes(TOKEN), "logs contain no bearer");
  assert.ok(!logs.includes("wrong-token"), "logs contain no presented credential");
});


// ---------------------------------------------------------------------------
// NOT-1934: issues from a tracker Dealer does not call (source: "external").
// The tracker links/closes via its GitHub integration, so Dealer seeds a
// branch carrying the external label at creation and ends every PR body with
// the closing phrase (proven at the GitHub adapter in developer-effect.test.ts)
// — without ever calling the tracker. Linear paths stay gated to Linear.
// Each test seeds its live external row directly where intake is not the
// behavior under test, so a pre-fix failure lands on the named behavior
// (the duplicate POST, the reload skip), not on an earlier create.
// ---------------------------------------------------------------------------

function externalPayload(externalId: string) {
  return {
    title: "Fix the external thing",
    description: "Work described only in the external tracker.",
    repo: "acme/app",
    baseBranch: "main",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    acceptanceCriteria: "It works",
    source: "external",
    externalId,
    externalLabel: "KEY-12",
    externalUrl: "https://example.com/KEY-12",
  };
}

/** A live external row, seeded directly (bypassing intake) so the duplicate
 * and skip-path tests fail pre-fix on their own behavior, not on creation. */
function seedLiveExternalIssue(externalId: string): string {
  const seeded = createIssue({
    title: "Fix the external thing",
    description: "Work described only in the external tracker.",
    repo: "acme/app",
    baseBranch: "main",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    acceptanceCriteria: "It works",
    source: "manual",
  });
  getDb()
    .prepare(
      "UPDATE issues SET source = 'external', external_id = ?, external_label = 'KEY-12', external_url = 'https://example.com/KEY-12' WHERE id = ?"
    )
    .run(externalId, seeded.id);
  return seeded.id;
}

test("NOT-1934: creating an external issue seeds its label branch before admission", async () => {
  const app = await buildApp();
  try {
    const createRes = await app.inject({ method: "POST", url: "/api/issues", payload: externalPayload("ext-ticket-12") });
    assert.equal(createRes.statusCode, 200, `external create accepted: ${createRes.body}`);
    const created = createRes.json() as { id: string; source: string; branch: string | null; created: boolean };
    assert.equal(created.created, true);
    assert.equal(created.source, "external");
    assert.ok(created.branch?.startsWith("key-12"), `branch prefix carries the label: ${created.branch}`);
    assert.equal(getQueuedEntryForIssue(created.id)?.state, "queued", "branch seeded before admission/enqueue");
  } finally {
    await app.close();
  }
});

test("NOT-1934: a second create for a live external ticket returns the existing issue", async () => {
  const existingId = seedLiveExternalIssue("ext-dup-12");
  const app = await buildApp();
  try {
    const secondRes = await app.inject({ method: "POST", url: "/api/issues", payload: externalPayload("ext-dup-12") });
    assert.equal(
      secondRes.statusCode,
      200,
      `duplicate create for a live external ticket returns the existing issue: ${secondRes.body}`
    );
    const second = secondRes.json() as { id: string; created: boolean };
    assert.equal(second.id, existingId);
    assert.equal(second.created, false);
    assert.equal(listIssuesByExternalId("external", "ext-dup-12").length, 1, "no duplicate row for the live ticket");
  } finally {
    await app.close();
  }
});

test("NOT-1934: reload, blockers, the after-merge check and follow-ups skip an external issue with zero tracker calls", async () => {
  const { blockersFor, setLinearBlockerFetcherForTests } = await import("../coordinator/dependencies.js");
  const { verifyLinearPostMerge, setPostMergeReaderForTests } = await import("../coordinator/linear-merge-verify.js");
  const { realOperatorIntake } = await import("../coordinator/operator-intake.js");

  const issueId = seedLiveExternalIssue("ext-skip-12");
  const trackerFetches: string[] = [];
  const realFetch = globalThis.fetch;
  // Trap tracker traffic only (Linear-shaped URLs); unrelated fetches pass through.
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url?: string })?.url ?? "";
    if (/linear/i.test(url)) {
      trackerFetches.push(url);
      throw new Error("tracker call trapped");
    }
    return realFetch(input as never, init);
  }) as typeof fetch;

  const app = await buildApp();
  try {
    // Reload first: a clean skip — the issue returns unchanged, nothing fetched.
    const beforeReload = getIssue(issueId)!;
    const reloadRes = await app.inject({ method: "POST", url: `/api/issues/${issueId}/reload-source` });
    assert.equal(reloadRes.statusCode, 200, `reload-source cleanly skips an external issue: ${reloadRes.body}`);
    const afterReload = getIssue(issueId)!;
    assert.equal(afterReload.title, beforeReload.title);
    assert.equal(afterReload.description, beforeReload.description);
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.source_reloaded").length,
      0,
      "a skipped reload writes no reload event"
    );

    // Blockers: no fetcher call for an external issue.
    let blockerCalls = 0;
    setLinearBlockerFetcherForTests(async () => {
      blockerCalls += 1;
      throw new Error("blocker fetch trapped");
    });
    try {
      const snapshot = await blockersFor([afterReload]);
      assert.equal(snapshot.size, 0);
      assert.equal(blockerCalls, 0, "blockers skip an external issue without calling the tracker");
    } finally {
      setLinearBlockerFetcherForTests(null);
    }

    // After-merge check: not a Linear issue, so it skips without reading Linear.
    let mergeReadCalls = 0;
    setPostMergeReaderForTests(async () => {
      mergeReadCalls += 1;
      throw new Error("post-merge read trapped");
    });
    try {
      const result = await verifyLinearPostMerge(issueId);
      assert.deepEqual(result, { checked: false, reason: "not a Linear-sourced issue" });
      assert.equal(mergeReadCalls, 0, "the after-merge check skips an external issue");
    } finally {
      setPostMergeReaderForTests(null);
    }

    // Follow-up tickets: a Dealer-native child, not a tracker sub-issue.
    const { issueId: childId } = await realOperatorIntake.file({
      parent: afterReload,
      findingKey: "external-follow-up",
      proposal: { title: "Polish the external thing", description: "", acceptanceCriteria: "- [ ] done" },
      evidence: "evidence",
      kind: "follow_up",
      idempotencyKey: randomUUID(),
    });
    const child = getIssue(childId)!;
    assert.equal(child.source, "agent", "follow-up of an external parent is Dealer-native");
    assert.equal(child.externalId, null);
    assert.equal(child.externalLabel, null);

    assert.deepEqual(trackerFetches, [], "no tracker call on any path above");
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
  }
});

test("NOT-1953: an itsaplan ticket goes from key-only create to the after-merge check", async () => {
  const { ticketSourceFor, withClosingLine } = await import("../ticket-sources/registry.js");
  const {
    verifyLinearPostMerge,
    setPostMergeDelaysForTests,
    LINEAR_MERGE_VERIFY_ARTIFACT_KIND,
  } = await import("../coordinator/linear-merge-verify.js");
  const { listArtifactsForIssueByKind } = await import("../repository/artifacts-for-issue.js");
  const { blockersFor, setLinearBlockerFetcherForTests } = await import("../coordinator/dependencies.js");
  const { realOperatorIntake } = await import("../coordinator/operator-intake.js");

  const contractDir = new URL("../../../../contract/itsaplan/", import.meta.url);
  const readJson = (name: string) => JSON.parse(fs.readFileSync(new URL(name, contractDir), "utf8"));
  const recordedIssue = readJson("issue.json");
  const projectReply = readJson("project.json");
  const developmentIssue = readJson("issue-development.json");
  const updateReply = readJson("issue-update.json");

  const SECRET = "test-itsaplan-secret";
  const SETTING = JSON.stringify({
    itsaplan: { secretEnv: "ITSAPLAN_API_KEY", baseUrl: "https://plan.example.invalid/api" },
  });
  const savedEnv = {
    AGENT_DEALER_TICKET_SOURCES: process.env.AGENT_DEALER_TICKET_SOURCES,
    ITSAPLAN_API_KEY: process.env.ITSAPLAN_API_KEY,
  };
  const restoreEnv = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };

  interface FetchCall {
    method: string;
    url: string;
    apiKey: string | null;
    body: unknown;
  }
  const calls: FetchCall[] = [];
  let issueReply: unknown = recordedIssue;
  let readStatus: number | null = null;
  let readHeaders: Record<string, string> = {};
  let patchReply: { status: number; body: unknown } = { status: 200, body: updateReply };
  let timeoutNextRead = false;
  let issueReadFails = false;
  const PR_URL = "https://github.com/acme/app/pull/42";
  const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => JSON.stringify(body),
    json: async () => body,
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: unknown,
    init?: { method?: string; headers?: Record<string, string>; body?: unknown }
  ) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : ((input as { url?: string })?.url ?? "");
    const method = init?.method ?? "GET";
    const hostname = new URL(url).hostname;
    if (hostname === "127.0.0.1" || hostname === "localhost") {
      // Local health probes (admission wait-refresh) are not tracker calls.
      return realFetch(input as never, init as never);
    }
    calls.push({
      method,
      url,
      apiKey: init?.headers?.["x-api-key"] ?? null,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    const path = new URL(url).pathname;
    if (timeoutNextRead && method === "GET" && path === "/api/projects/KEY/issues/1") {
      const abort = new Error("The operation was aborted");
      abort.name = "AbortError";
      throw abort;
    }
    if (issueReadFails && method === "GET" && path === "/api/issues/10") {
      return jsonResponse(503, { error: "down" });
    }
    if (method === "GET" && path === "/api/projects/KEY/issues/1") {
      return readStatus != null
        ? jsonResponse(readStatus, { error: "nope" }, readHeaders)
        : jsonResponse(200, issueReply);
    }
    if (method === "GET" && path === "/api/projects/KEY/issues/2") {
      return jsonResponse(200, { ...recordedIssue, id: 11, sequenceNumber: 2, identifier: "KEY-2" });
    }
    if (method === "GET" && path === "/api/issues/10") return jsonResponse(200, issueReply);
    if (method === "GET" && path === "/api/projects/KEY") return jsonResponse(200, projectReply);
    if (method === "PATCH" && path === "/api/issues/10") return jsonResponse(patchReply.status, patchReply.body);
    if (hostname === "api.linear.app") {
      return jsonResponse(200, {
        data: {
          issue: {
            identifier: "LIN-1",
            url: "https://linear.app/example/LIN-1",
            state: { name: "In Progress", type: "started" },
            team: { id: "team-1" },
            attachments: { nodes: [] },
          },
        },
      });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  }) as typeof fetch;

  const app = await buildApp();
  try {
    process.env.AGENT_DEALER_TICKET_SOURCES = SETTING;
    process.env.ITSAPLAN_API_KEY = SECRET;
    setPostMergeDelaysForTests([0]);

    const itsaplanPayload = (extra: Record<string, unknown> = {}) => ({
      source: "itsaplan",
      externalLabel: "KEY-1",
      repo: "acme/app",
      baseBranch: "main",
      developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
      reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
      ...extra,
    });
    const patchCount = () => calls.filter((c) => c.method === "PATCH").length;

    // Status route: configured, no network call, no secret in the reply.
    calls.length = 0;
    const statusRes = await app.inject({ method: "GET", url: "/api/ticket-sources" });
    assert.equal(statusRes.statusCode, 200);
    assert.equal(calls.length, 0, "status route makes no network call");
    assert.ok(!statusRes.body.includes(SECRET), "status reply carries no secret");
    const statuses = statusRes.json() as Array<{
      kind: string;
      displayName: string;
      configured: boolean;
      capabilities: string[];
      reason?: string;
    }>;
    assert.deepEqual(
      statuses.map((s) => s.kind),
      ["linear", "external", "itsaplan"]
    );
    const itsaStatus = statuses.find((s) => s.kind === "itsaplan")!;
    assert.equal(itsaStatus.displayName, "It's a Plan");
    assert.equal(itsaStatus.configured, true);
    assert.ok(
      itsaStatus.capabilities.includes("read") &&
        itsaStatus.capabilities.includes("readState") &&
        itsaStatus.capabilities.includes("markDone"),
      "itsaplan capabilities listed"
    );

    // Each refusal gives its code and creates nothing.
    const refusals: Array<{
      name: string;
      status: number | null;
      http: number;
      code: string;
      unsetSetting?: boolean;
    }> = [
      { name: "401", status: 401, http: 503, code: "unauthorized" },
      { name: "404", status: 404, http: 404, code: "not_found" },
      { name: "429", status: 429, http: 503, code: "rate_limited" },
      { name: "503", status: 503, http: 503, code: "unavailable" },
      { name: "no setting", status: null, http: 503, code: "not_configured", unsetSetting: true },
    ];
    for (const row of refusals) {
      calls.length = 0;
      if (row.unsetSetting) delete process.env.AGENT_DEALER_TICKET_SOURCES;
      else process.env.AGENT_DEALER_TICKET_SOURCES = SETTING;
      readStatus = row.status;
      readHeaders = row.status === 429 ? { "retry-after": "2" } : {};
      const res = await app.inject({ method: "POST", url: "/api/issues", payload: itsaplanPayload() });
      assert.equal(res.statusCode, row.http, `${row.name}: ${res.body}`);
      const body = res.json() as { error: string; code: string; source: string };
      assert.equal(body.code, row.code, row.name);
      assert.equal(body.source, "itsaplan", row.name);
      assert.equal(listIssuesByExternalId("itsaplan", "10").length, 0, `${row.name} creates nothing`);
      if (row.unsetSetting) assert.equal(calls.length, 0, "not_configured makes no tracker call");
    }
    // A request that times out (the client aborts it) maps to unavailable
    // and creates nothing, like the 503 row above.
    timeoutNextRead = true;
    process.env.AGENT_DEALER_TICKET_SOURCES = SETTING;
    {
      const timeoutRes = await app.inject({ method: "POST", url: "/api/issues", payload: itsaplanPayload() });
      assert.equal(timeoutRes.statusCode, 503, `timeout: ${timeoutRes.body}`);
      const timeoutBody = timeoutRes.json() as { error: string; code: string; source: string };
      assert.equal(timeoutBody.code, "unavailable", "timeout");
      assert.equal(timeoutBody.source, "itsaplan", "timeout");
      assert.equal(listIssuesByExternalId("itsaplan", "10").length, 0, "timeout creates nothing");
    }
    timeoutNextRead = false;
    readStatus = null;
    readHeaders = {};
    process.env.AGENT_DEALER_TICKET_SOURCES = SETTING;

    // Key-only create: title/description/externalId filled from the ticket.
    const createRes = await app.inject({ method: "POST", url: "/api/issues", payload: itsaplanPayload() });
    assert.equal(createRes.statusCode, 200, `itsaplan create: ${createRes.body}`);
    const created = createRes.json() as {
      id: string;
      source: string;
      externalId: string | null;
      externalLabel: string | null;
      title: string;
      description: string | null;
      branch: string | null;
      created: boolean;
    };
    assert.equal(created.created, true);
    assert.equal(created.source, "itsaplan");
    assert.equal(created.externalId, "10", "externalId is the stable numeric id");
    assert.equal(created.externalLabel, "KEY-1");
    assert.equal(created.title, recordedIssue.title);
    assert.equal(created.description, recordedIssue.description);
    assert.ok(created.branch?.startsWith("key-1"), `branch starts with the lower-cased key: ${created.branch}`);
    assert.ok(calls.some((c) => c.apiKey === SECRET), "requests send x-api-key");

    // PR body ends with exactly one Fixes line after two rewrite rounds.
    const link = ticketSourceFor("itsaplan")!.link(
      {
        issueId: created.id,
        externalId: created.externalId,
        label: created.externalLabel,
        title: created.title,
      },
      { prior: 0 }
    );
    assert.equal(link.closingLine, "Fixes KEY-1");
    let prBody = withClosingLine("Done thing", link.closingLine);
    prBody = withClosingLine(prBody, link.closingLine);
    assert.equal(prBody.split("Fixes KEY-1").length - 1, 1, "exactly one closing line");
    assert.ok(prBody.endsWith("Fixes KEY-1"));

    // Second create for the same live ticket returns the existing issue.
    const secondRes = await app.inject({ method: "POST", url: "/api/issues", payload: itsaplanPayload() });
    assert.equal(secondRes.statusCode, 200, secondRes.body);
    const second = secondRes.json() as { id: string; created: boolean };
    assert.equal(second.id, created.id);
    assert.equal(second.created, false);
    assert.equal(listIssuesByExternalId("itsaplan", "10").length, 1, "no duplicate row");

    // A request-supplied title is kept (fresh ticket KEY-2).
    const suppliedRes = await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: { ...itsaplanPayload({ externalLabel: "KEY-2" }), title: "Supplied title" },
    });
    assert.equal(suppliedRes.statusCode, 200, suppliedRes.body);
    const supplied = suppliedRes.json() as { title: string; externalId: string | null };
    assert.equal(supplied.title, "Supplied title");
    assert.equal(supplied.externalId, "11");

    // After-merge rows against the hand-shaped replies.
    const seedDone = (): string => {
      const issue = createIssue({
        title: "Itsaplan work",
        description: "d",
        repo: "acme/app",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        source: "itsaplan",
        externalId: "10",
        externalLabel: "KEY-1",
      });
      transitionIssue(issue.id, "done", { prUrl: PR_URL });
      return issue.id;
    };
    const columnIssue = (columnId: number, extra: Record<string, unknown> = {}) => ({
      ...recordedIssue,
      columnId,
      ...extra,
    });
    const artifactsOf = (issueId: string) =>
      listArtifactsForIssueByKind(issueId, LINEAR_MERGE_VERIFY_ARTIFACT_KIND).map((a) =>
        JSON.parse(a.contentJson!)
      );

    // started → advanced, no PATCH.
    issueReply = columnIssue(12);
    let patchesBefore = patchCount();
    let rowId = seedDone();
    let result = await verifyLinearPostMerge(rowId);
    assert.equal(result.checked, true);
    if (result.checked) assert.equal(result.advanced, true);
    assert.equal(patchCount() - patchesBefore, 0, "started: no PATCH");
    assert.ok(artifactsOf(rowId).some((c) => c.outcome === "advanced"), "started records advanced");

    // completed → advanced, no PATCH.
    issueReply = columnIssue(13);
    patchesBefore = patchCount();
    rowId = seedDone();
    result = await verifyLinearPostMerge(rowId);
    assert.equal(result.checked, true);
    if (result.checked) assert.equal(result.advanced, true);
    assert.equal(patchCount() - patchesBefore, 0, "completed: no PATCH");

    // backlog but the PR URL is in development → advanced, no PATCH.
    issueReply = { ...developmentIssue, columnId: 11 };
    patchesBefore = patchCount();
    rowId = seedDone();
    result = await verifyLinearPostMerge(rowId);
    assert.equal(result.checked, true);
    if (result.checked) assert.equal(result.advanced, true);
    assert.equal(patchCount() - patchesBefore, 0, "linked PR: no PATCH");

    // backlog, nothing linked → exactly one PATCH, records written.
    issueReply = columnIssue(11);
    patchesBefore = patchCount();
    rowId = seedDone();
    result = await verifyLinearPostMerge(rowId);
    assert.equal(result.checked, true);
    assert.equal(patchCount() - patchesBefore, 1, "stale: exactly one PATCH");
    assert.ok(
      artifactsOf(rowId).some((c) => c.outcome === "stale" && c.fallback === "written"),
      "records written"
    );
    assert.deepEqual(calls.filter((c) => c.method === "PATCH").at(-1)!.body, { columnId: 13 });

    // 409 from the update → failed: and one stale notice naming the source + key.
    issueReply = columnIssue(11);
    patchReply = { status: 409, body: { code: "checklist_open", error: "checklist_open" } };
    patchesBefore = patchCount();
    rowId = seedDone();
    result = await verifyLinearPostMerge(rowId);
    assert.equal(result.checked, true);
    assert.equal(patchCount() - patchesBefore, 1, "409: exactly one PATCH");
    const failedArtifact = artifactsOf(rowId).find((c) => c.outcome === "stale");
    assert.ok(
      String(failedArtifact?.fallback).startsWith("failed:"),
      `409 records failed:: ${failedArtifact?.fallback}`
    );
    const openActions = listHumanActionsForIssue(rowId).filter((a) => a.status === "open");
    assert.equal(openActions.length, 1, "one stale notice");
    assert.match(openActions[0]!.reason, /It's a Plan/);
    assert.match(openActions[0]!.reason, /KEY-1/);
    patchReply = { status: 200, body: updateReply };

    // Unreadable ticket: readState fails, so markDone is called with no
    // context and must not write — no PATCH, and no project re-read to
    // learn the completed column. The stale notice still opens.
    issueReply = columnIssue(11);
    issueReadFails = true;
    patchesBefore = patchCount();
    const callsBeforeUnreadable = calls.length;
    rowId = seedDone();
    result = await verifyLinearPostMerge(rowId);
    issueReadFails = false;
    assert.equal(result.checked, true);
    assert.equal(patchCount() - patchesBefore, 0, "unreadable: no PATCH");
    assert.equal(
      calls.slice(callsBeforeUnreadable).filter((c) => c.method === "GET" && c.url.includes("/projects/")).length,
      0,
      "unreadable: markDone does not re-read the project"
    );
    const unreadableArtifact = artifactsOf(rowId).find((c) => c.outcome === "stale");
    assert.ok(
      String(unreadableArtifact?.fallback).startsWith("unavailable:"),
      `unreadable records unavailable:: ${unreadableArtifact?.fallback}`
    );
    assert.equal(
      listHumanActionsForIssue(rowId).filter((a) => a.status === "open").length,
      1,
      "unreadable: one stale notice"
    );

    // Unresolved column: the ticket's columnId matches no project column,
    // so its state cannot be resolved. Even though the project has a
    // completed column, the check must not write Done — no PATCH, an
    // unavailable: fallback, and the one stale notice.
    issueReply = columnIssue(999);
    patchesBefore = patchCount();
    rowId = seedDone();
    result = await verifyLinearPostMerge(rowId);
    assert.equal(result.checked, true);
    if (result.checked) assert.equal(result.advanced, false);
    assert.equal(patchCount() - patchesBefore, 0, "unresolved column: no PATCH");
    const unresolvedArtifact = artifactsOf(rowId).find((c) => c.outcome === "stale");
    assert.ok(
      String(unresolvedArtifact?.fallback).startsWith("unavailable:"),
      `unresolved column records unavailable:: ${unresolvedArtifact?.fallback}`
    );
    assert.equal(
      listHumanActionsForIssue(rowId).filter((a) => a.status === "open").length,
      1,
      "unresolved column: one stale notice"
    );

    // Unresolved column but the PR URL is linked → still advanced (the
    // tracker's integration demonstrably acted), and still no PATCH.
    issueReply = { ...developmentIssue, columnId: 999 };
    patchesBefore = patchCount();
    rowId = seedDone();
    result = await verifyLinearPostMerge(rowId);
    assert.equal(result.checked, true);
    if (result.checked) assert.equal(result.advanced, true);
    assert.equal(patchCount() - patchesBefore, 0, "unresolved column with linked PR: no PATCH");

    // Broken settings never affect Linear or startup (this app is already up).
    const linearConfiguredBefore = Boolean(process.env.LINEAR_API_KEY?.trim());
    const brokenCases: Array<{ name: string; setting: string | null; secret: string | null; reason: string }> = [
      { name: "malformed", setting: "{not json", secret: SECRET, reason: "invalid_setting" },
      { name: "missing secret", setting: SETTING, secret: null, reason: "missing_secret" },
      { name: "absent", setting: null, secret: SECRET, reason: "not_configured" },
    ];
    for (const row of brokenCases) {
      if (row.setting === null) delete process.env.AGENT_DEALER_TICKET_SOURCES;
      else process.env.AGENT_DEALER_TICKET_SOURCES = row.setting;
      if (row.secret === null) delete process.env.ITSAPLAN_API_KEY;
      else process.env.ITSAPLAN_API_KEY = row.secret;
      const sRes = await app.inject({ method: "GET", url: "/api/ticket-sources" });
      assert.equal(sRes.statusCode, 200, `${row.name}: status answers`);
      const rows = sRes.json() as Array<{ kind: string; configured: boolean; reason?: string }>;
      const itsa = rows.find((r) => r.kind === "itsaplan")!;
      assert.equal(itsa.configured, false, row.name);
      assert.equal(itsa.reason, row.reason, row.name);
      const lin = rows.find((r) => r.kind === "linear")!;
      assert.equal(lin.configured, linearConfiguredBefore, `${row.name}: linear unchanged`);
      const linRes = await app.inject({
        method: "POST",
        url: "/api/issues",
        payload: {
          title: `Linear ${row.name}`,
          description: "d",
          repo: "acme/app",
          developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
          reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
          source: "linear",
          externalId: `lin-${row.name}`,
          externalLabel: `LIN-${row.name}`,
        },
      });
      assert.equal(linRes.statusCode, 200, `Linear create passes (${row.name}): ${linRes.body}`);
      // The Linear after-merge check also passes under the broken setting:
      // the stubbed Linear GraphQL read reports the ticket started, so the
      // check records advanced against the hand-shaped Linear reply.
      const linId = (linRes.json() as { id: string }).id;
      const savedLinearKey = process.env.LINEAR_API_KEY;
      process.env.LINEAR_API_KEY = "test-linear-key";
      try {
        transitionIssue(linId, "done", { prUrl: PR_URL });
        const linResult = await verifyLinearPostMerge(linId);
        assert.equal(linResult.checked, true, `${row.name}: linear after-merge checked`);
        if (linResult.checked) assert.equal(linResult.advanced, true, `${row.name}: linear after-merge advanced`);
        assert.ok(
          artifactsOf(linId).some((c) => c.outcome === "advanced"),
          `${row.name}: linear after-merge records advanced`
        );
      } finally {
        if (savedLinearKey === undefined) delete process.env.LINEAR_API_KEY;
        else process.env.LINEAR_API_KEY = savedLinearKey;
      }
    }
    process.env.AGENT_DEALER_TICKET_SOURCES = SETTING;
    process.env.ITSAPLAN_API_KEY = SECRET;

    // Defined absences: reload is a clean skip, no blockers, a follow-up
    // child is Dealer-native — each with zero tracker calls.
    calls.length = 0;
    const beforeReload = getIssue(created.id)!;
    const reloadRes = await app.inject({ method: "POST", url: `/api/issues/${created.id}/reload-source` });
    assert.equal(reloadRes.statusCode, 200, `reload skips: ${reloadRes.body}`);
    assert.equal(getIssue(created.id)!.title, beforeReload.title);
    assert.equal(getIssue(created.id)!.description, beforeReload.description);
    let blockerCalls = 0;
    setLinearBlockerFetcherForTests(async () => {
      blockerCalls += 1;
      throw new Error("blocker fetch trapped");
    });
    try {
      const snapshot = await blockersFor([getIssue(created.id)!]);
      assert.equal(snapshot.size, 0);
      assert.equal(blockerCalls, 0, "blockers skip an itsaplan issue without calling the tracker");
    } finally {
      setLinearBlockerFetcherForTests(null);
    }
    const { issueId: childId } = await realOperatorIntake.file({
      parent: getIssue(created.id)!,
      findingKey: "itsaplan-follow-up",
      proposal: { title: "Follow up", description: "", acceptanceCriteria: "- [ ] done" },
      evidence: "evidence",
      kind: "follow_up",
      idempotencyKey: randomUUID(),
    });
    const child = getIssue(childId)!;
    assert.equal(child.source, "agent", "follow-up of an itsaplan parent is Dealer-native");
    assert.equal(child.externalId, null);
    assert.equal(calls.length, 0, `zero tracker calls across reload/blockers/follow-up: ${JSON.stringify(calls)}`);
  } finally {
    setPostMergeDelaysForTests(null);
    restoreEnv("AGENT_DEALER_TICKET_SOURCES", savedEnv.AGENT_DEALER_TICKET_SOURCES);
    restoreEnv("ITSAPLAN_API_KEY", savedEnv.ITSAPLAN_API_KEY);
    globalThis.fetch = realFetch;
    await app.close();
  }
});

// NOT-1953 red-first rows (operator round): each block reaches its own
// behavior's first assertion without depending on an earlier row's create —
// payloads supply a title (no title-validation masking) and prerequisites
// are seeded directly in the repository, so a pre-fix run fails at the
// behavior under test, not on an earlier validation/route/missing-issue step.
test("NOT-1953: a 401 refusal maps to unauthorized and creates nothing", async () => {
  const SECRET = "test-itsaplan-secret";
  const saved = {
    AGENT_DEALER_TICKET_SOURCES: process.env.AGENT_DEALER_TICKET_SOURCES,
    ITSAPLAN_API_KEY: process.env.ITSAPLAN_API_KEY,
  };
  const realFetch = globalThis.fetch;
  let trackerCalls = 0;
  globalThis.fetch = (async () => {
    trackerCalls += 1;
    return {
      ok: false,
      status: 401,
      headers: new Headers(),
      text: async () => JSON.stringify({ error: "bad key" }),
      json: async () => ({ error: "bad key" }),
    };
  }) as typeof fetch;
  const app = await buildApp();
  try {
    process.env.AGENT_DEALER_TICKET_SOURCES = JSON.stringify({
      itsaplan: { secretEnv: "ITSAPLAN_API_KEY", baseUrl: "https://plan.example.invalid/api" },
    });
    process.env.ITSAPLAN_API_KEY = SECRET;
    const res = await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        source: "itsaplan",
        externalLabel: "KEY-1",
        title: "Supplied title",
        description: "Supplied description",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
      },
    });
    // Code is asserted before status: on pre-fix code the refusal mapping
    // itself is absent, so this is the first failing assertion.
    const body = res.json() as { code?: string; source?: string };
    assert.equal(body.code, "unauthorized", "401 refusal maps to unauthorized");
    assert.equal(body.source, "itsaplan", "401 refusal names the source");
    assert.equal(res.statusCode, 503, "401 refusal answers 503");
    assert.equal(listIssuesByExternalId("itsaplan", "10").length, 0, "401 refusal creates nothing");
    assert.ok(trackerCalls > 0, "the tracker was actually asked");
  } finally {
    if (saved.AGENT_DEALER_TICKET_SOURCES === undefined) delete process.env.AGENT_DEALER_TICKET_SOURCES;
    else process.env.AGENT_DEALER_TICKET_SOURCES = saved.AGENT_DEALER_TICKET_SOURCES;
    if (saved.ITSAPLAN_API_KEY === undefined) delete process.env.ITSAPLAN_API_KEY;
    else process.env.ITSAPLAN_API_KEY = saved.ITSAPLAN_API_KEY;
    globalThis.fetch = realFetch;
    await app.close();
  }
});

test("NOT-1953: a supplied empty description is kept, not overwritten from the tracker", async () => {
  const saved = {
    AGENT_DEALER_TICKET_SOURCES: process.env.AGENT_DEALER_TICKET_SOURCES,
    ITSAPLAN_API_KEY: process.env.ITSAPLAN_API_KEY,
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () =>
      JSON.stringify({ id: 10, identifier: "KEY-1", title: "Tracker title", description: "tracker description" }),
    json: async () => ({ id: 10, identifier: "KEY-1", title: "Tracker title", description: "tracker description" }),
  })) as typeof fetch;
  const app = await buildApp();
  try {
    process.env.AGENT_DEALER_TICKET_SOURCES = JSON.stringify({
      itsaplan: { secretEnv: "ITSAPLAN_API_KEY", baseUrl: "https://plan.example.invalid/api" },
    });
    process.env.ITSAPLAN_API_KEY = "test-itsaplan-secret";
    const res = await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        source: "itsaplan",
        externalLabel: "KEY-1",
        title: "Supplied title",
        description: "",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
      },
    });
    assert.equal(res.statusCode, 200, `empty-description create: ${res.body}`);
    const created = res.json() as { description: string | null; title: string };
    assert.equal(created.description, "", "a supplied empty description is kept verbatim");
    assert.equal(created.title, "Supplied title", "a supplied title is kept");
  } finally {
    if (saved.AGENT_DEALER_TICKET_SOURCES === undefined) delete process.env.AGENT_DEALER_TICKET_SOURCES;
    else process.env.AGENT_DEALER_TICKET_SOURCES = saved.AGENT_DEALER_TICKET_SOURCES;
    if (saved.ITSAPLAN_API_KEY === undefined) delete process.env.ITSAPLAN_API_KEY;
    else process.env.ITSAPLAN_API_KEY = saved.ITSAPLAN_API_KEY;
    globalThis.fetch = realFetch;
    await app.close();
  }
});

test("NOT-1953: a second create for the same live ticket returns the existing issue", async () => {
  const saved = {
    AGENT_DEALER_TICKET_SOURCES: process.env.AGENT_DEALER_TICKET_SOURCES,
    ITSAPLAN_API_KEY: process.env.ITSAPLAN_API_KEY,
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () =>
      JSON.stringify({ id: 10, identifier: "KEY-1", title: "Tracker title", description: "tracker description" }),
    json: async () => ({ id: 10, identifier: "KEY-1", title: "Tracker title", description: "tracker description" }),
  })) as typeof fetch;
  // Seed the live ticket directly (bypassing the create route), so this row
  // reaches duplicate matching even when the route create itself is absent.
  const seeded = createIssue({
    title: "Seeded ticket",
    description: "d",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    source: "external",
    externalId: "10",
    externalLabel: "KEY-1",
  });
  getDb().prepare(`UPDATE issues SET source = 'itsaplan' WHERE id = ?`).run(seeded.id);
  const app = await buildApp();
  try {
    process.env.AGENT_DEALER_TICKET_SOURCES = JSON.stringify({
      itsaplan: { secretEnv: "ITSAPLAN_API_KEY", baseUrl: "https://plan.example.invalid/api" },
    });
    process.env.ITSAPLAN_API_KEY = "test-itsaplan-secret";
    const res = await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        source: "itsaplan",
        externalLabel: "KEY-1",
        title: "Supplied title",
        repo: "acme/app",
        baseBranch: "main",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
      },
    });
    assert.equal(res.statusCode, 200, `duplicate itsaplan create returns the existing issue: ${res.body}`);
    const body = res.json() as { id: string; created: boolean };
    assert.equal(body.id, seeded.id, "duplicate matched by the stable id");
    assert.equal(body.created, false, "duplicate reports created:false");
    assert.equal(listIssuesByExternalId("itsaplan", "10").length, 1, "no duplicate row");
  } finally {
    if (saved.AGENT_DEALER_TICKET_SOURCES === undefined) delete process.env.AGENT_DEALER_TICKET_SOURCES;
    else process.env.AGENT_DEALER_TICKET_SOURCES = saved.AGENT_DEALER_TICKET_SOURCES;
    if (saved.ITSAPLAN_API_KEY === undefined) delete process.env.ITSAPLAN_API_KEY;
    else process.env.ITSAPLAN_API_KEY = saved.ITSAPLAN_API_KEY;
    globalThis.fetch = realFetch;
    await app.close();
  }
});

test("NOT-1953: a malformed setting lists itsaplan unconfigured and Linear still creates", async () => {
  const saved = {
    AGENT_DEALER_TICKET_SOURCES: process.env.AGENT_DEALER_TICKET_SOURCES,
    ITSAPLAN_API_KEY: process.env.ITSAPLAN_API_KEY,
  };
  const linearConfiguredBefore = Boolean(process.env.LINEAR_API_KEY?.trim());
  const app = await buildApp();
  try {
    process.env.AGENT_DEALER_TICKET_SOURCES = "{not json";
    process.env.ITSAPLAN_API_KEY = "test-itsaplan-secret";
    const res = await app.inject({ method: "GET", url: "/api/ticket-sources" });
    const rows = (Array.isArray(res.json()) ? res.json() : []) as Array<{
      kind: string;
      configured: boolean;
      reason?: string;
    }>;
    const itsa = rows.find((r) => r.kind === "itsaplan");
    assert.ok(itsa, "malformed setting: itsaplan status row is listed");
    assert.equal(itsa!.configured, false, "malformed setting: itsaplan not configured");
    assert.equal(itsa!.reason, "invalid_setting", "malformed setting: itsaplan reason");
    const lin = rows.find((r) => r.kind === "linear");
    assert.equal(lin?.configured, linearConfiguredBefore, "malformed setting: linear unchanged");
    const linRes = await app.inject({
      method: "POST",
      url: "/api/issues",
      payload: {
        title: "Linear under broken setting",
        description: "d",
        repo: "acme/app",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        source: "linear",
        externalId: "lin-broken-setting",
        externalLabel: "LIN-1",
      },
    });
    assert.equal(linRes.statusCode, 200, `malformed setting: Linear create still passes: ${linRes.body}`);
  } finally {
    if (saved.AGENT_DEALER_TICKET_SOURCES === undefined) delete process.env.AGENT_DEALER_TICKET_SOURCES;
    else process.env.AGENT_DEALER_TICKET_SOURCES = saved.AGENT_DEALER_TICKET_SOURCES;
    if (saved.ITSAPLAN_API_KEY === undefined) delete process.env.ITSAPLAN_API_KEY;
    else process.env.ITSAPLAN_API_KEY = saved.ITSAPLAN_API_KEY;
    await app.close();
  }
});

test("NOT-1953: reload of an itsaplan issue is a clean skip with zero tracker calls", async () => {
  const { blockersFor, setLinearBlockerFetcherForTests } = await import("../coordinator/dependencies.js");
  const { realOperatorIntake } = await import("../coordinator/operator-intake.js");
  const seeded = createIssue({
    title: "Seeded ticket",
    description: "d",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    source: "external",
    externalId: "10",
    externalLabel: "KEY-1",
  });
  getDb().prepare(`UPDATE issues SET source = 'itsaplan' WHERE id = ?`).run(seeded.id);
  const realFetch = globalThis.fetch;
  let trackerCalls = 0;
  globalThis.fetch = (async () => {
    trackerCalls += 1;
    throw new Error("tracker fetch trapped");
  }) as typeof fetch;
  const app = await buildApp();
  try {
    const reloadRes = await app.inject({ method: "POST", url: `/api/issues/${seeded.id}/reload-source` });
    assert.equal(reloadRes.statusCode, 200, `itsaplan reload is a clean skip: ${reloadRes.body}`);
    assert.equal(getIssue(seeded.id)!.title, "Seeded ticket", "reload left the issue unchanged");
    let blockerCalls = 0;
    setLinearBlockerFetcherForTests(async () => {
      blockerCalls += 1;
      throw new Error("blocker fetch trapped");
    });
    try {
      const snapshot = await blockersFor([getIssue(seeded.id)!]);
      assert.equal(snapshot.size, 0, "itsaplan issue is not dependency-tracked");
      assert.equal(blockerCalls, 0, "blockers skip itsaplan without a tracker call");
    } finally {
      setLinearBlockerFetcherForTests(null);
    }
    const { issueId: childId } = await realOperatorIntake.file({
      parent: getIssue(seeded.id)!,
      findingKey: "itsaplan-absence-follow-up",
      proposal: { title: "Follow up", description: "", acceptanceCriteria: "- [ ] done" },
      evidence: "evidence",
      kind: "follow_up",
      idempotencyKey: randomUUID(),
    });
    assert.equal(getIssue(childId)!.source, "agent", "follow-up child is Dealer-native");
    assert.equal(trackerCalls, 0, "zero tracker calls across reload/blockers/follow-up");
  } finally {
    globalThis.fetch = realFetch;
    await app.close();
  }
});
