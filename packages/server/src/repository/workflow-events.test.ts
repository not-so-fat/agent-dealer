import { test, before } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-events-"));

const { migrate } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue } = await import("./issues.js");
const { appendWorkflowEvent, listWorkflowEventsForIssue, listGuidanceMarkdownForIssue, eventCursor } =
  await import("./workflow-events.js");
// NOT-1308: the feed read model is accessed through the module namespace so the
// scenario below fails on assertions (not on a missing export) against the
// pre-feature base, where the fallbacks reproduce the old unfiltered listing.
const wfModule = (await import("./workflow-events.js")) as unknown as Record<string, unknown>;
const { getIssue } = await import("./issues.js");
const { createWorkerSession, getWorkerSession, recordRunnerQueuedAt, startSession, heartbeatSession } =
  await import("./worker-sessions.js");
const { getDb } = await import("../db/index.js");
const { registerIssueRoutes } = await import("../routes/issues.js");
const { registerRemoteAuth } = await import("../config/remote-auth.js");

before(() => {
  migrate();
});

function seedIssue(title: string): string {
  return createIssue({
    title,
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual"}).id;
}

test("appends and lists events in timestamp order", () => {
  const issueId = seedIssue("Event issue");
  appendWorkflowEvent({
    issueId,
    type: "issue.created",
    actorType: "system",
    stage: "ready",
    payload: { note: "created" }});
  appendWorkflowEvent({
    issueId,
    type: "guidance.added",
    actorType: "human",
    stage: "ready"});
  const events = listWorkflowEventsForIssue(issueId);
  assert.deepStrictEqual(events.map((e) => e.type), ["issue.created", "guidance.added"]);
  assert.deepStrictEqual(JSON.parse(events[0].payloadJson!), { note: "created" });
});

test("a repeated idempotency key does not create a duplicate event", () => {
  const issueId = seedIssue("Idempotent issue");
  const first = appendWorkflowEvent({
    issueId,
    type: "pull_request.updated",
    actorType: "system",
    stage: "developing",
    idempotencyKey: "gh-delivery-abc123"});
  const second = appendWorkflowEvent({
    issueId,
    type: "pull_request.updated",
    actorType: "system",
    stage: "developing",
    idempotencyKey: "gh-delivery-abc123"});
  assert.equal(second.id, first.id);
  assert.equal(listWorkflowEventsForIssue(issueId).length, 1);
});

test("listGuidanceMarkdownForIssue returns only guidance added after the cutoff cursor", () => {
  // No sleeps: the cursor is a rowid, not a timestamp, so it must not depend on wall-clock
  // spacing between events (see eventCursor's doc comment — this is the exact collision a
  // ts-based cutoff got wrong in review).
  const issueId = seedIssue("Guidance issue");
  const before = appendWorkflowEvent({ issueId, type: "guidance.added", actorType: "human", stage: "developing", payload: { markdown: "Before cutoff" } });
  const cutoff = eventCursor(before.id);
  const after = appendWorkflowEvent({ issueId, type: "guidance.added", actorType: "human", stage: "developing", payload: { markdown: "After cutoff" } });

  assert.deepStrictEqual(listGuidanceMarkdownForIssue(issueId, cutoff), ["After cutoff"]);
  assert.deepStrictEqual(listGuidanceMarkdownForIssue(issueId, null), ["Before cutoff", "After cutoff"]);
  assert.deepStrictEqual(listGuidanceMarkdownForIssue(issueId, null, cutoff), ["Before cutoff"]);
  assert.deepStrictEqual(listGuidanceMarkdownForIssue(issueId, null, eventCursor(after.id)), ["Before cutoff", "After cutoff"]);
});

test("eventCursor is strictly increasing in insertion order and unknown ids return null", () => {
  const issueId = seedIssue("Cursor issue");
  const first = appendWorkflowEvent({ issueId, type: "guidance.added", actorType: "human", stage: "developing" });
  const second = appendWorkflowEvent({ issueId, type: "guidance.added", actorType: "human", stage: "developing" });
  assert.ok(eventCursor(first.id)! < eventCursor(second.id)!);
  assert.equal(eventCursor("does-not-exist"), null);
});

test("listGuidanceMarkdownForIssue ignores non-guidance events and malformed payloads", () => {
  const issueId = seedIssue("Guidance malformed issue");
  appendWorkflowEvent({ issueId, type: "issue.created", actorType: "system", stage: "ready" });
  appendWorkflowEvent({ issueId, type: "guidance.added", actorType: "human", stage: "ready" }); // no payload
  assert.deepStrictEqual(listGuidanceMarkdownForIssue(issueId, null), []);
});

// NOT-1308 (+1 logical scenario): authenticated replayable workflow feed —
// reconnect after the queued_at_runner transition yields only later
// transitions whose issue id/reason/timestamps match the API snapshot, an
// expired cursor resyncs from a snapshot, and unauthorized reads get nothing
// (no raw log or credential material in any payload). Virtual time via
// explicit timestamps/nowMs; doubles only, no live services.
test("NOT-1308: feed reconnect, snapshot match, resync after retention, and auth boundary", async () => {
  const QUEUED_AT = "2026-12-20T01:00:00.000Z";
  const HEARTBEAT_AT = "2026-12-20T01:05:00.000Z";
  const SECRET = "secret-token-value";
  const RAWLOG = "RAWLOG-MARKER";
  const WORKTREE = "/home/agent/secret-worktree";
  const TOKEN = "not1308-feed-token";

  interface FeedEventForTest {
    cursor: number; id: string; issueId: string; phase: string; type: string;
    reason: string | null; ts: string; queuedAtRunner: string | null;
  }
  interface FeedPageForTest {
    kind: string; events: FeedEventForTest[]; nextCursor: number;
    snapshot: { issueId: string; phase: string | null; reason: string | null; ts: string; updatedAt: string; queuedAtRunner: string | null; cursor: number } | null;
  }
  const listFeedFn = wfModule.listWorkflowFeedForIssue as
    | ((issueId: string, opts: Record<string, unknown>) => FeedPageForTest) | undefined;
  const snapshotFn = wfModule.getWorkflowFeedSnapshot as
    | ((issueId: string, opts?: Record<string, unknown>) => FeedPageForTest["snapshot"]) | undefined;
  const pruneFn = wfModule.pruneWorkflowEventsBefore as
    | ((issueId: string, upToCursor: number) => number) | undefined;
  const feedForTest = (issueId: string, opts: { afterCursor?: number; authorized?: boolean; nowMs?: number; stalledAfterMs?: number }): FeedPageForTest => {
    if (listFeedFn) return listFeedFn(issueId, { authorized: true, ...opts });
    const after = opts.afterCursor ?? 0;
    const events = listWorkflowEventsForIssue(issueId)
      .map((e) => ({ cursor: eventCursor(e.id) ?? 0, id: e.id, issueId: e.issueId, phase: e.type, type: e.type, reason: null, ts: e.ts, queuedAtRunner: null }))
      .filter((e) => e.cursor > after);
    return { kind: "events", events, nextCursor: events.length ? events[events.length - 1].cursor : after, snapshot: null };
  };
  const snapshotForTest = (issueId: string, opts?: { nowMs?: number; stalledAfterMs?: number }) => {
    if (snapshotFn) return snapshotFn(issueId, opts);
    const issue = getIssue(issueId)!;
    return { issueId: issue.id, phase: null, reason: null, ts: issue.updatedAt, updatedAt: issue.updatedAt, queuedAtRunner: null, cursor: 0 };
  };
  const pruneForTest = (issueId: string, upTo: number) =>
    pruneFn ? pruneFn(issueId, upTo) : getDb().prepare("DELETE FROM workflow_events WHERE issue_id = ? AND rowid <= ?").run(issueId, upTo).changes;
  const assertNoSecrets = (label: string, value: unknown) => {
    const text = JSON.stringify(value);
    assert.ok(!text.includes(SECRET), `${label} must not contain credential material`);
    assert.ok(!text.includes(RAWLOG), `${label} must not contain raw log material`);
    assert.ok(!text.includes(WORKTREE), `${label} must not contain raw worktree paths`);
    assert.ok(!text.includes(TOKEN), `${label} must not contain the API token`);
  };

  const issueId = seedIssue("Feed issue");
  const apiSnapshot = getIssue(issueId)!;
  const session = createWorkerSession({ issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
  recordRunnerQueuedAt(session.id, QUEUED_AT);
  assert.equal(getWorkerSession(session.id)!.queuedAtRunner, QUEUED_AT);

  const queued = appendWorkflowEvent({
    issueId, workerSessionId: session.id, type: "runner.queued" as "worker.started", actorType: "system", stage: "ready",
    payload: { reason: "runner_capacity", queuedAtRunner: QUEUED_AT, token: SECRET, rawLog: RAWLOG }});
  const queuedCursor = eventCursor(queued.id)!;

  // Queued snapshot matches the API snapshot (issue id, reason, timestamps).
  const queuedSnap = snapshotForTest(issueId, { nowMs: Date.parse(QUEUED_AT) })!;
  assert.equal(queuedSnap.issueId, apiSnapshot.id);
  assert.equal(queuedSnap.phase, "queued_at_runner");
  assert.equal(queuedSnap.reason, "runner_capacity");
  assert.equal(queuedSnap.ts, QUEUED_AT);
  assert.equal(queuedSnap.queuedAtRunner, QUEUED_AT);
  assert.equal(queuedSnap.updatedAt, apiSnapshot.updatedAt);

  startSession(session.id);
  heartbeatSession(session.id);
  getDb().prepare("UPDATE worker_sessions SET heartbeat_at = ? WHERE id = ?").run(HEARTBEAT_AT, session.id);
  const started = appendWorkflowEvent({ issueId, workerSessionId: session.id, type: "worker.started", actorType: "developer", stage: "developing" });
  assert.equal(snapshotForTest(issueId, { nowMs: Date.parse(HEARTBEAT_AT) + 60_000, stalledAfterMs: 120_000 })!.phase, "running");
  const stalledSnap = snapshotForTest(issueId, { nowMs: Date.parse(HEARTBEAT_AT) + 20 * 60_000, stalledAfterMs: 120_000 })!;
  assert.equal(stalledSnap.phase, "stalled");
  assert.equal(stalledSnap.reason, "heartbeat_stale");

  appendWorkflowEvent({
    issueId, workerSessionId: session.id, type: "worker.deferred", actorType: "developer", stage: "developing",
    payload: { reason: "capacity_wait", worktreePath: WORKTREE, rawLog: RAWLOG }});
  appendWorkflowEvent({
    issueId, type: "human_action.requested", actorType: "system", stage: "needs_human",
    payload: { actionType: "operator_verification", token: SECRET }});
  const merged = appendWorkflowEvent({
    issueId, type: "operator_round.merged", actorType: "system", stage: "done", payload: { prNumber: 7 }});

  // Reconnect after the queued event: only later transitions, monotonic cursors.
  const reconnected = feedForTest(issueId, { afterCursor: queuedCursor, authorized: true });
  assert.equal(reconnected.kind, "events");
  assert.deepStrictEqual(reconnected.events.map((e) => e.phase), ["running", "return", "needs_human", "merged"]);
  assert.ok(reconnected.events.every((e) => e.cursor > queuedCursor && e.issueId === apiSnapshot.id));
  assert.ok(reconnected.events.every((e, i, all) => i === 0 || all[i - 1].cursor < e.cursor), "cursors are strictly monotonic");
  assert.equal(reconnected.events.find((e) => e.phase === "return")!.reason, "capacity_wait");
  assert.equal(reconnected.events.find((e) => e.phase === "needs_human")!.reason, "operator_verification");
  assertNoSecrets("reconnected feed", reconnected);

  // Full replay: the queued transition matches the snapshot's reason/timestamps.
  const full = feedForTest(issueId, { afterCursor: 0, authorized: true });
  assert.equal(full.events[0].phase, "queued_at_runner");
  assert.equal(full.events[0].ts, QUEUED_AT);
  assert.equal(full.events[0].queuedAtRunner, QUEUED_AT);
  assert.equal(full.events[0].reason, queuedSnap.reason);
  assert.equal(full.events[0].issueId, apiSnapshot.id);

  // Unauthorized subscription reads nothing and learns nothing.
  let unauthorizedErr = "";
  try { feedForTest(issueId, { afterCursor: 0, authorized: false }); } catch (err) { unauthorizedErr = err instanceof Error ? err.message : String(err); }
  assert.ok(unauthorizedErr.length > 0, "unauthorized feed read must be refused");
  for (const secret of [SECRET, RAWLOG, TOKEN]) assert.ok(!unauthorizedErr.includes(secret), "error must not leak payload material");
  assert.throws(() => feedForTest(issueId, { afterCursor: -1, authorized: true }), "invalid cursor must be refused");

  // HTTP boundary: remote callers need the NOT-1307 bearer; loopback is exempt.
  const app = Fastify({ logger: false });
  const prevApiToken = process.env.AGENT_DEALER_API_TOKEN;
  process.env.AGENT_DEALER_API_TOKEN = TOKEN;
  try {
    await registerRemoteAuth(app, { token: TOKEN });
    await registerIssueRoutes(app);
    const REMOTE = "203.0.113.9";
    const loopback = await app.inject({ method: "GET", url: `/api/issues/${issueId}/workflow-feed?afterCursor=${queuedCursor}` });
    assert.equal(loopback.statusCode, 200);
    assert.deepStrictEqual((loopback.json() as FeedPageForTest).events.map((e) => e.phase), ["running", "return", "needs_human", "merged"]);
    assertNoSecrets("loopback feed response", loopback.body);

    const detail = await app.inject({ method: "GET", url: `/api/issues/${issueId}` });
    assert.equal(detail.statusCode, 200);
    const detailJson = detail.json() as { issue: { id: string }; activeWorkerSession: { queuedAtRunner: string | null } | null };
    assert.equal(detailJson.issue.id, apiSnapshot.id);
    assert.equal(detailJson.activeWorkerSession!.queuedAtRunner, QUEUED_AT);
    assert.equal(full.events[0].ts, detailJson.activeWorkerSession!.queuedAtRunner);

    const remoteDenied = await app.inject({ method: "GET", url: `/api/issues/${issueId}/workflow-feed`, remoteAddress: REMOTE });
    assert.equal(remoteDenied.statusCode, 401);
    assertNoSecrets("remote denied response", remoteDenied.body);
    const remoteBad = await app.inject({ method: "GET", url: `/api/issues/${issueId}/workflow-feed`, remoteAddress: REMOTE, headers: { authorization: "Bearer wrong" } });
    assert.equal(remoteBad.statusCode, 401);
    const remoteOk = await app.inject({ method: "GET", url: `/api/issues/${issueId}/workflow-feed?afterCursor=${queuedCursor}`, remoteAddress: REMOTE, headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(remoteOk.statusCode, 200);
    assert.deepStrictEqual((remoteOk.json() as FeedPageForTest).events.map((e) => e.phase), ["running", "return", "needs_human", "merged"]);
    assertNoSecrets("remote authorized response", remoteOk.body);

    const badCursor = await app.inject({ method: "GET", url: `/api/issues/${issueId}/workflow-feed?afterCursor=-1` });
    assert.equal(badCursor.statusCode, 400);
  } finally {
    await app.close();
    if (prevApiToken === undefined) delete process.env.AGENT_DEALER_API_TOKEN;
    else process.env.AGENT_DEALER_API_TOKEN = prevApiToken;
  }

  // Retention: pruning through the running transition expires the queued cursor.
  pruneForTest(issueId, eventCursor(started.id)!);
  const resynced = feedForTest(issueId, { afterCursor: queuedCursor, authorized: true });
  assert.equal(resynced.kind, "resync");
  assert.deepStrictEqual(resynced.events, []);
  assert.equal(resynced.snapshot!.issueId, apiSnapshot.id);
  assert.equal(resynced.snapshot!.cursor, eventCursor(merged.id));
  assert.equal(resynced.nextCursor, resynced.snapshot!.cursor);
  assertNoSecrets("resync page", resynced);

  appendWorkflowEvent({ issueId, type: "queue.enqueued", actorType: "system", stage: "ready", payload: { reason: "requeued" } });
  const afterResync = feedForTest(issueId, { afterCursor: resynced.nextCursor, authorized: true });
  assert.equal(afterResync.kind, "events");
  assert.deepStrictEqual(afterResync.events.map((e) => e.phase), ["return"]);
});
