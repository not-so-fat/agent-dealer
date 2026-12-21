import { test, before } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-events-"));

const { migrate } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID, roleCeiling } = await import("@agent-dealer/shared");
const { createIssue } = await import("./issues.js");
const { appendWorkflowEvent, listWorkflowEventsForIssue, listGuidanceMarkdownForIssue, eventCursor } =
  await import("./workflow-events.js");
// NOT-1308: the feed read model is accessed through the module namespace so the
// scenario below fails on assertions (not on a missing export) against the
// pre-feature base, where the fallbacks reproduce the old unfiltered listing.
const wfModule = (await import("./workflow-events.js")) as unknown as Record<string, unknown>;
const { getIssue } = await import("./issues.js");
const { createWorkerSession, getWorkerSession, startSession } =
  await import("./worker-sessions.js");
const { createRemoteSpawn } = await import("../coordinator/runner-spawn.js");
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

// NOT-1308 (+1 logical scenario): authenticated replayable workflow feed.
// Criterion 1 drives the PRODUCTION path in production order (worker-loop:
// create -> startSession -> worker.started, THEN the remote spawn queues at
// the Runner) so a `running` session row waiting for capacity must still
// snapshot as queued_at_runner, and leaving the queue must emit a replayable
// running transition after the queued cursor. Criterion 2 checks the
// boundary (expired cursor resync, unauthorized reads, and no raw
// log/path/credential material — including material placed in the payload
// `reason` field itself). Checks are collected per criterion instead of
// throwing at the first failure, so a red run names every broken criterion.
// Virtual time via explicit timestamps/nowMs; the Runner is a double, no
// live services, no sleeps beyond 2ms poll ticks.
test("NOT-1308: feed reconnect, snapshot match, resync after retention, and auth boundary", async () => {
  const QUEUED_AT = "2026-12-20T01:00:00.000Z";
  const HEARTBEAT_AT = "2026-12-20T01:05:00.000Z";
  const SECRET = "secret-token-value";
  const RAWLOG = "RAWLOG-MARKER";
  const WORKTREE = "/home/agent/worktree-marker-path";
  const TOKEN = "not1308-feed-token";
  // No blocklist keywords (token/secret/credential/...): a keyword filter
  // would pass this verbatim; only a closed allowlist drops it.
  const LEAK_REASON = `${RAWLOG} ${WORKTREE} plainvalue123 at capacity`;

  const problems: string[] = [];
  const check = (label: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      problems.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const checkAsync = async (label: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      problems.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const waitFor = async (cond: () => boolean, timeoutMs = 1000): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      if (cond()) return true;
      await new Promise((r) => setTimeout(r, 5));
    }
    return cond();
  };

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
    assert.ok(!text.includes("plainvalue123"), `${label} must not contain raw reason values`);
  };

  const issueId = seedIssue("Feed issue");
  const apiSnapshot = getIssue(issueId)!;

  // Production order (worker-loop.ts): the session is started and
  // `worker.started` emitted BEFORE the effect's remote spawn submits to
  // the Runner — so the queue wait happens on an already-`running` row.
  const session = createWorkerSession({ issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
  startSession(session.id);
  const workerStarted = appendWorkflowEvent({
    issueId, workerSessionId: session.id, type: "worker.started", actorType: "developer", stage: "developing", round: 1,
  });
  check("criterion1 production-order session is running before the Runner spawn sees the job", () => {
    assert.equal(getWorkerSession(session.id)!.status, "running");
    assert.equal(getWorkerSession(session.id)!.queuedAtRunner, null);
  });

  // Runner double: status flips queued -> running -> succeeded under test
  // control while the real createRemoteSpawn poll loop drives it.
  let runnerStatus: string = "queued";
  const runnerView = (jobId: string) => ({
    jobId,
    status: runnerStatus,
    cursor: 0,
    events: [] as { seq: number; chunk: string }[],
    queuedAtRunner: runnerStatus === "queued" ? QUEUED_AT : null,
    result:
      runnerStatus === "succeeded"
        ? { ref: "refs/heads/runner/feed", headSha: "a".repeat(40), baseSha: "b".repeat(40), exitCode: 0 }
        : null,
    error: null,
  });
  const fakeRunner = {
    submit: async (job: { jobId: string }) => runnerView(job.jobId),
    get: async (jobId: string) => runnerView(jobId),
    cancel: async () => undefined,
  };
  const remoteSpawn = createRemoteSpawn(fakeRunner as never, { pollIntervalMs: 2 });
  const spawnPromise = remoteSpawn({
    sessionId: session.id,
    runtime: "claude_code",
    policy: roleCeiling("developer"),
    model: "m-test",
    role: "developer",
    issueId,
    repo: "acme/app",
    baseSha: "b".repeat(40),
    realBranch: "issue-feed",
    prompt: "do the work",
    cwd: process.env.AGENT_DEALER_HOME!,
    timeoutMs: 60_000,
    logPath: path.join(process.env.AGENT_DEALER_HOME!, `${session.id}-runner.ndjson`),
    deckGrantProfile: "edit",
  } as never);
  spawnPromise.catch(() => undefined);

  let queuedCursor = 0;
  let queuedSnapReason: string | null = null;
  await checkAsync("criterion1 queued_at_runner observed while the session is already running (production order)", async () => {
    assert.ok(
      await waitFor(() => getWorkerSession(session.id)!.queuedAtRunner === QUEUED_AT),
      "queued_at_runner persisted on the running session"
    );
    const queuedEvent = listWorkflowEventsForIssue(issueId).find((e) => (e.type as string) === "runner.queued");
    assert.ok(queuedEvent, "durable runner.queued transition emitted");
    queuedCursor = eventCursor(queuedEvent!.id)!;
    assert.ok(eventCursor(workerStarted.id)! < queuedCursor, "worker.started precedes runner.queued in production order");
  });

  check("criterion1 queued snapshot matches API snapshot (issue id, reason, timestamps)", () => {
    const queuedSnap = snapshotForTest(issueId, { nowMs: Date.parse(QUEUED_AT) })!;
    queuedSnapReason = queuedSnap.reason;
    assert.equal(queuedSnap.issueId, apiSnapshot.id);
    assert.equal(queuedSnap.phase, "queued_at_runner");
    assert.equal(queuedSnap.reason, "runner_capacity");
    assert.equal(queuedSnap.ts, QUEUED_AT);
    assert.equal(queuedSnap.queuedAtRunner, QUEUED_AT);
    assert.equal(queuedSnap.updatedAt, apiSnapshot.updatedAt);
  });

  // Non-feed operational history inside the retention range below: guidance
  // must survive feed pruning (`listGuidanceMarkdownForIssue` reads it), and
  // its causation edge to the feed row `worker.started` must not FK-block
  // pruning that row.
  const guidance = appendWorkflowEvent({
    issueId, type: "guidance.added", actorType: "human", stage: "developing", round: 1,
    payload: { markdown: "Feed retention guidance" }, causationEventId: workerStarted.id });

  getDb().prepare("UPDATE worker_sessions SET heartbeat_at = ? WHERE id = ?").run(HEARTBEAT_AT, session.id);
  runnerStatus = "running";
  await checkAsync("criterion1 leaving the Runner queue emits a replayable running transition", async () => {
    assert.ok(
      await waitFor(() => listWorkflowEventsForIssue(issueId).some((e) => (e.type as string) === "runner.started")),
      "runner.started emitted after runner.queued"
    );
    assert.equal(
      snapshotForTest(issueId, { nowMs: Date.parse(HEARTBEAT_AT) + 60_000, stalledAfterMs: 120_000 })!.phase,
      "running"
    );
    const stalledSnap = snapshotForTest(issueId, { nowMs: Date.parse(HEARTBEAT_AT) + 20 * 60_000, stalledAfterMs: 120_000 })!;
    assert.equal(stalledSnap.phase, "stalled");
    assert.equal(stalledSnap.reason, "heartbeat_stale");
  });

  runnerStatus = "succeeded";
  await checkAsync("criterion1 remote spawn completes after leaving the queue", async () => {
    const spawned = await spawnPromise;
    assert.equal(spawned.exitCode, 0);
  });

  // The return transition's payload `reason` is a free-text leak probe: raw
  // log + worktree path + plain credential-shaped value, none of them
  // blocklist keywords. Only the allowlisted `outcome` may surface.
  const runnerStartedRow = listWorkflowEventsForIssue(issueId).find((e) => (e.type as string) === "runner.started")!;
  const deferred = appendWorkflowEvent({
    issueId, workerSessionId: session.id, type: "worker.deferred", actorType: "developer", stage: "developing",
    payload: { reason: LEAK_REASON, outcome: "usage_capped", worktreePath: WORKTREE, rawLog: RAWLOG },
    causationEventId: runnerStartedRow?.id ?? null });
  const humanAction = appendWorkflowEvent({
    issueId, type: "human_action.requested", actorType: "system", stage: "needs_human",
    payload: { actionType: "operator_verification", token: SECRET }, causationEventId: deferred.id });
  const merged = appendWorkflowEvent({
    issueId, type: "operator_round.merged", actorType: "system", stage: "done", payload: { prNumber: 7 },
    causationEventId: humanAction.id });

  check("criterion1 reconnect after queued event yields only later transitions matching the API snapshot", () => {
    const reconnected = feedForTest(issueId, { afterCursor: queuedCursor, authorized: true });
    assert.equal(reconnected.kind, "events");
    assert.deepStrictEqual(reconnected.events.map((e) => e.phase), ["running", "return", "needs_human", "merged"]);
    assert.ok(reconnected.events.every((e) => e.cursor > queuedCursor && e.issueId === apiSnapshot.id));
    assert.ok(reconnected.events.every((e, i, all) => i === 0 || all[i - 1].cursor < e.cursor), "cursors are strictly monotonic");
    const running = reconnected.events.find((e) => e.phase === "running")!;
    assert.equal(running.type, "runner.started");
    assert.equal(running.reason, "runner_running");
    assert.equal(reconnected.events.find((e) => e.phase === "return")!.reason, "usage_capped");
    assert.equal(reconnected.events.find((e) => e.phase === "needs_human")!.reason, "operator_verification");
  });

  check("criterion1 full replay queued transition matches snapshot reason and timestamps", () => {
    const full = feedForTest(issueId, { afterCursor: 0, authorized: true });
    assert.deepStrictEqual(
      full.events.map((e) => e.phase),
      ["running", "queued_at_runner", "running", "return", "needs_human", "merged"]
    );
    const queued = full.events.find((e) => e.phase === "queued_at_runner")!;
    assert.equal(queued.ts, QUEUED_AT);
    assert.equal(queued.queuedAtRunner, QUEUED_AT);
    assert.equal(queued.reason, queuedSnapReason ?? "runner_capacity");
    assert.equal(queued.issueId, apiSnapshot.id);
  });

  check("criterion2 no raw log, path, or credential material in feed payloads (including via reason)", () => {
    const page = feedForTest(issueId, { afterCursor: 0, authorized: true });
    assertNoSecrets("feed", page);
    assert.equal(page.events.find((e) => e.phase === "return")!.reason, "usage_capped");
  });

  check("criterion2 unauthorized subscription cannot read events and leaks nothing", () => {
    let unauthorizedErr = "";
    try {
      feedForTest(issueId, { afterCursor: 0, authorized: false });
    } catch (err) {
      unauthorizedErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(unauthorizedErr.length > 0, "unauthorized feed read must be refused");
    for (const secret of [SECRET, RAWLOG, TOKEN]) assert.ok(!unauthorizedErr.includes(secret), "error must not leak payload material");
    assert.throws(() => feedForTest(issueId, { afterCursor: -1, authorized: true }), "invalid cursor must be refused");
  });

  await checkAsync("criterion2 HTTP boundary: remote bearer gate, loopback exempt, API snapshot match", async () => {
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
      const full = feedForTest(issueId, { afterCursor: 0, authorized: true });
      assert.equal(full.events.find((e) => e.phase === "queued_at_runner")!.ts, detailJson.activeWorkerSession!.queuedAtRunner);

      const remoteDenied = await app.inject({ method: "GET", url: `/api/issues/${issueId}/workflow-feed`, remoteAddress: REMOTE });
      assert.equal(remoteDenied.statusCode, 401);
      assertNoSecrets("remote denied response", remoteDenied.body);
      const remoteDeniedMissing = await app.inject({ method: "GET", url: `/api/issues/no-such-issue/workflow-feed`, remoteAddress: REMOTE });
      assert.equal(remoteDeniedMissing.statusCode, 401, "unauthorized miss must be indistinguishable from an existing issue");
      const remoteOkMissing = await app.inject({ method: "GET", url: `/api/issues/no-such-issue/workflow-feed`, remoteAddress: REMOTE, headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(remoteOkMissing.statusCode, 404);
      const remoteBad = await app.inject({ method: "GET", url: `/api/issues/${issueId}/workflow-feed`, remoteAddress: REMOTE, headers: { authorization: "Bearer [REDACTED]" } });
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
  });

  // Retention: pruning through the running transition expires the queued cursor.
  let resyncNextCursor = queuedCursor;
  check("criterion2 expired cursor requests resync with a snapshot after retention", () => {
    const runnerStarted = listWorkflowEventsForIssue(issueId).find((e) => (e.type as string) === "runner.started");
    const upTo = runnerStarted ? eventCursor(runnerStarted.id)! : queuedCursor;
    pruneForTest(issueId, upTo);
    const resynced = feedForTest(issueId, { afterCursor: queuedCursor, authorized: true });
    resyncNextCursor = resynced.nextCursor;
    assert.equal(resynced.kind, "resync");
    assert.deepStrictEqual(resynced.events, []);
    assert.equal(resynced.snapshot!.issueId, apiSnapshot.id);
    assert.equal(resynced.snapshot!.cursor, eventCursor(merged.id));
    assert.equal(resynced.nextCursor, resynced.snapshot!.cursor);
    assertNoSecrets("resync page", resynced);
  });

  check("criterion2 retention preserves non-feed guidance and nulls dangling causation without FK failure", () => {
    assert.deepStrictEqual(listGuidanceMarkdownForIssue(issueId, null), ["Feed retention guidance"]);
    const retained = listWorkflowEventsForIssue(issueId);
    assert.equal(retained.find((e) => e.id === guidance.id)?.causationEventId, null);
    assert.equal(retained.find((e) => e.id === deferred.id)?.causationEventId, null);
    assert.equal(retained.find((e) => e.id === humanAction.id)?.causationEventId, deferred.id);
    assert.equal(retained.find((e) => e.id === merged.id)?.causationEventId, humanAction.id);
  });

  appendWorkflowEvent({ issueId, type: "queue.enqueued", actorType: "system", stage: "ready", payload: { reason: "requeued" } });
  check("criterion2 reads after resync yield only later transitions", () => {
    const afterResync = feedForTest(issueId, { afterCursor: resyncNextCursor, authorized: true });
    assert.equal(afterResync.kind, "events");
    assert.deepStrictEqual(afterResync.events.map((e) => e.phase), ["return"]);
  });

  // Cross-session adoption: the predecessor queued at the Runner and Dealer
  // went down before ever observing `running`; the Runner meanwhile ran the
  // job to success. The successor session adopts the succeeded job — its
  // first poll is terminal and it carries no queue stamp of its own — so the
  // replayable running transition must come from the predecessor's durable
  // queue evidence (queued_at_runner stamp + runner.queued row), or a
  // subscriber reconnecting after the queued cursor never sees it run.
  await checkAsync("criterion1 cross-session adoption of a predecessor-queued job emits runner.started before terminal", async () => {
    const CS_QUEUED_AT = "2026-12-20T02:00:00.000Z";
    const csIssueId = seedIssue("Feed cross-session issue");
    const predSession = createWorkerSession({ issueId: csIssueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
    startSession(predSession.id);
    appendWorkflowEvent({
      issueId: csIssueId, workerSessionId: predSession.id, type: "worker.started", actorType: "developer", stage: "developing", round: 1,
    });
    let csStatus = "queued";
    const csView = (jobId: string) => ({
      jobId,
      status: csStatus,
      cursor: 0,
      events: [] as { seq: number; chunk: string }[],
      queuedAtRunner: csStatus === "queued" ? CS_QUEUED_AT : null,
      result:
        csStatus === "succeeded"
          ? { ref: "refs/heads/runner/feed-cs", headSha: "c".repeat(40), baseSha: "d".repeat(40), exitCode: 0 }
          : null,
      error: null,
    });
    const csRunner = {
      submit: async (job: { jobId: string }) => csView(job.jobId),
      get: async (jobId: string) => csView(jobId),
      cancel: async () => undefined,
    };
    const csSpawn = createRemoteSpawn(csRunner as never, { pollIntervalMs: 2 });
    const csBase = {
      runtime: "claude_code",
      policy: roleCeiling("developer"),
      model: "m-test",
      role: "developer",
      issueId: csIssueId,
      repo: "acme/app",
      baseSha: "d".repeat(40),
      realBranch: "issue-feed-cs",
      prompt: "do the work",
      cwd: process.env.AGENT_DEALER_HOME!,
      timeoutMs: 60_000,
      deckGrantProfile: "edit",
    };
    const predAbort = new AbortController();
    const predPromise = csSpawn({
      ...csBase,
      sessionId: predSession.id,
      logPath: path.join(process.env.AGENT_DEALER_HOME!, `${predSession.id}-runner.ndjson`),
      signal: predAbort.signal,
    } as never);
    predPromise.catch(() => undefined);
    assert.ok(
      await waitFor(() => getWorkerSession(predSession.id)!.queuedAtRunner === CS_QUEUED_AT),
      "predecessor queued at the Runner"
    );
    const predQueued = listWorkflowEventsForIssue(csIssueId).find((e) => (e.type as string) === "runner.queued");
    assert.ok(predQueued, "predecessor emitted the durable runner.queued transition");
    const csQueuedCursor = eventCursor(predQueued!.id)!;

    // Dealer goes down before observing `running`; the Runner finishes meanwhile.
    predAbort.abort();
    await predPromise;
    csStatus = "succeeded";

    const succSession = createWorkerSession({ issueId: csIssueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
    startSession(succSession.id);
    appendWorkflowEvent({
      issueId: csIssueId, workerSessionId: succSession.id, type: "worker.started", actorType: "developer", stage: "developing", round: 1,
    });
    assert.equal(getWorkerSession(succSession.id)!.queuedAtRunner, null, "successor carries no queue stamp of its own");
    const succSpawned = await csSpawn({
      ...csBase,
      sessionId: succSession.id,
      logPath: path.join(process.env.AGENT_DEALER_HOME!, `${succSession.id}-runner.ndjson`),
      runnerJobId: `dealer:${predSession.id}`,
      runnerCursor: 0,
    } as never);
    assert.equal(succSpawned.exitCode, 0);
    const startedRows = listWorkflowEventsForIssue(csIssueId).filter((e) => (e.type as string) === "runner.started");
    assert.equal(startedRows.length, 1, "successor emitted exactly one runner.started for the predecessor-queued job");
    assert.ok(eventCursor(startedRows[0]!.id)! > csQueuedCursor, "runner.started lands after the predecessor queued cursor");
    const reconnected = feedForTest(csIssueId, { afterCursor: csQueuedCursor, authorized: true });
    assert.deepStrictEqual(reconnected.events.map((e) => e.type), ["worker.started", "runner.started"]);
    assert.ok(reconnected.events.every((e) => e.phase === "running" && e.cursor > csQueuedCursor));
  });

  assert.deepEqual(problems, []);
});

