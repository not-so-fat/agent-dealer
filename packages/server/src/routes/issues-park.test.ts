// packages/server/src/routes/issues-park.test.ts
//
// NOT-1780: park any idle issue with a nonblank operator reason until an
// explicit resume. The hold is persisted on the issue row (status, queue
// place, pending work and open actions untouched), a running session
// refuses with 409 and no mutation, and a racing start/park pair cannot
// both succeed. The no-reason usage-cap park keeps its NOT-358 behavior.

import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-park-"));

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { registerIssueRoutes } = await import("./issues.js");
const { getIssue, transitionIssue } = await import("../repository/issues.js");
const { getActiveWorkflowInstance, listWorkflowEventsForIssue } = await import(
  "../repository/workflow-events.js"
);
const { createHumanAction, listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { getQueuedEntryForIssue } = await import("../repository/queue-entries.js");
const { listWorkItemsForIssue } = await import("../repository/work-items.js");
const { createWorkerSession, startSession } = await import("../repository/worker-sessions.js");
const { resolveHumanActionAndAdvance } = await import("../coordinator/commands.js");
const { setAdmissionHealthCheckerForTests, startIssueViaQueue } = await import(
  "../coordinator/admission.js"
);

before(() => {
  migrate();
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
});

after(() => {
  setAdmissionHealthCheckerForTests(null);
});

beforeEach(() => {
  getDb().exec(`
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM worker_sessions;
    DELETE FROM artifacts;
    DELETE FROM workflow_instances;
    DELETE FROM queue_entries;
    DELETE FROM issues;
  `);
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
});

async function buildApp() {
  const app = Fastify();
  await registerIssueRoutes(app);
  return app;
}

async function createIssueViaApi(
  app: Awaited<ReturnType<typeof buildApp>>,
  title: string,
  opts: { enqueue?: boolean } = {}
): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/issues",
    payload: {
      title,
      repo: "acme/park",
      baseBranch: "main",
      developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
      reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
      acceptanceCriteria: "It works",
      ...(opts.enqueue === undefined ? {} : { enqueue: opts.enqueue }),
    },
  });
  assert.equal(res.statusCode, 200, `create failed: ${res.body}`);
  return (res.json() as { id: string }).id;
}

async function startViaApi(app: Awaited<ReturnType<typeof buildApp>>, issueId: string): Promise<void> {
  const res = await app.inject({ method: "POST", url: `/api/issues/${issueId}/start` });
  assert.equal(res.statusCode, 200, `start failed: ${res.body}`);
  assert.equal((res.json() as { state: string }).state, "admitted");
}

const REASON = "Waiting for upstream fix";

async function parkWithReason(
  app: Awaited<ReturnType<typeof buildApp>>,
  issueId: string,
  reason: string = REASON
) {
  return app.inject({
    method: "POST",
    url: `/api/issues/${issueId}/park`,
    payload: { reason, parkedBy: "operator" },
  });
}

for (const status of ["ready", "queued", "developing", "repairing", "reviewing", "final_review", "needs_human"] as const) {
  test(`park with a reason works for a ${status} issue and preserves its step`, async () => {
    const app = await buildApp();
    try {
      const issueId = await createIssueViaApi(app, `Park me (${status})`, {
        enqueue: status !== "ready" ? undefined : false,
      });
      const queuedEntryBefore = getQueuedEntryForIssue(issueId);
      if (status !== "ready" && status !== "queued") {
        await startViaApi(app, issueId);
        // developing (just started) → the status under test.
        const path: Record<string, string[]> = {
          developing: [],
          reviewing: ["reviewing"],
          repairing: ["reviewing", "repairing"],
          final_review: ["reviewing", "final_review"],
          needs_human: ["needs_human"],
        };
        for (const next of path[status]) transitionIssue(issueId, next as never);
      }
      if (status === "queued") assert.ok(queuedEntryBefore, "queued fixture holds a queue entry");

      const res = await parkWithReason(app, issueId);
      assert.equal(res.statusCode, 200, `park failed: ${res.body}`);
      const body = res.json() as { operatorPauseReason?: string | null; status: string };
      assert.equal(body.operatorPauseReason, REASON);

      const fresh = getIssue(issueId)!;
      assert.equal(fresh.operatorPauseReason, REASON, "the hold is persisted on the issue row");
      const expectedStatus = status === "queued" ? "ready" : status;
      assert.equal(fresh.status, expectedStatus, "parking never moves the issue");
      if (status === "queued") {
        assert.equal(getQueuedEntryForIssue(issueId)?.id, queuedEntryBefore!.id, "queue place is kept");
      }
      if (status !== "ready" && status !== "queued") {
        assert.ok(getActiveWorkflowInstance(issueId), "the workflow instance survives the park");
        const pending = listWorkItemsForIssue(issueId).filter((w) => w.status === "pending");
        assert.ok(pending.length >= 1, "pending work is preserved, not cancelled");
      }

      // The read model keeps the paused state and reason across a re-read
      // (and a migrate re-run, i.e. a restart against the same database).
      migrate();
      const detail = await app.inject({ method: "GET", url: `/api/issues/${issueId}` });
      assert.equal(detail.statusCode, 200);
      const detailBody = detail.json() as { issue: { operatorPauseReason?: string | null } };
      assert.equal(detailBody.issue.operatorPauseReason, REASON);

      const parkedEvents = listWorkflowEventsForIssue(issueId).filter(
        (e) => e.type === "issue.operator_parked"
      );
      assert.equal(parkedEvents.length, 1, "exactly one park audit event");
    } finally {
      await app.close();
    }
  });
}

test("a blank reason is a 400 with no mutation, and no reason keeps the cap park's 409", async () => {
  const app = await buildApp();
  try {
    const issueId = await createIssueViaApi(app, "Blank reason");
    const blank = await parkWithReason(app, issueId, "   ");
    assert.equal(blank.statusCode, 400);
    assert.equal(getIssue(issueId)!.operatorPauseReason ?? null, null, "no hold was written");

    // Without a reason the route is still the NOT-358 cap park: this started
    // issue is not waiting on a usage-cap window, so it refuses exactly as
    // before (and writes no operator hold).
    await startViaApi(app, issueId);
    const capPark = await app.inject({ method: "POST", url: `/api/issues/${issueId}/park`, payload: {} });
    assert.equal(capPark.statusCode, 409);
    assert.match((capPark.json() as { error: string }).error, /usage-cap/);
    assert.equal(getIssue(issueId)!.operatorPauseReason ?? null, null);
  } finally {
    await app.close();
  }
});

test("a running session returns 409 without mutation; terminal issues refuse too", async () => {
  const app = await buildApp();
  try {
    const issueId = await createIssueViaApi(app, "Running");
    await startViaApi(app, issueId);
    const session = createWorkerSession({
      issueId,
      role: "developer",
      round: 1,
      agentId: BUILTIN_AGENT_CLAUDE_ID,
      runtime: "claude_code",
    });
    startSession(session.id);

    const res = await parkWithReason(app, issueId);
    assert.equal(res.statusCode, 409);
    assert.match((res.json() as { error: string }).error, /running session/);
    assert.equal(getIssue(issueId)!.operatorPauseReason ?? null, null, "no hold was written");
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.operator_parked").length,
      0,
      "no park audit event was written"
    );

    const doneId = await createIssueViaApi(app, "Done one", { enqueue: false });
    transitionIssue(doneId, "done");
    const donePark = await parkWithReason(app, doneId);
    assert.equal(donePark.statusCode, 409);
    assert.equal(getIssue(doneId)!.operatorPauseReason ?? null, null);
  } finally {
    await app.close();
  }
});

test("resume-park clears the hold once, preserves open actions, and is idempotent", async () => {
  const app = await buildApp();
  try {
    const issueId = await createIssueViaApi(app, "Parked with an action");
    await startViaApi(app, issueId);
    // Settle the started round the way a real park arrives: no pending item,
    // status needs_human, one open policy_escalation.
    for (const item of listWorkItemsForIssue(issueId)) {
      if (item.status === "pending") {
        getDb().prepare("UPDATE work_items SET status = 'cancelled' WHERE id = ?").run(item.id);
      }
    }
    transitionIssue(issueId, "needs_human");
    const action = createHumanAction({
      issueId,
      actionType: "policy_escalation",
      reason: "Blocked on a human decision",
      question: "Resume development, or close the issue?",
      responseOptions: [
        { choice: "resume", label: "Resume development" },
        { choice: "close", label: "Close" },
      ],
    });

    const parked = await parkWithReason(app, issueId);
    assert.equal(parked.statusCode, 200);

    const resumed = await app.inject({
      method: "POST",
      url: `/api/issues/${issueId}/resume-park`,
      payload: { resumedBy: "operator" },
    });
    assert.equal(resumed.statusCode, 200, `resume failed: ${resumed.body}`);
    const resumedBody = resumed.json() as { operatorPauseReason?: string | null; clearedReason?: string | null };
    assert.equal(resumedBody.clearedReason, REASON);
    assert.equal(resumedBody.operatorPauseReason ?? null, null);
    assert.equal(getIssue(issueId)!.status, "needs_human", "resume does not move the issue");
    const stillOpen = listHumanActionsForIssue(issueId).find((a) => a.id === action.id);
    assert.equal(stillOpen?.status, "open", "the unresolved action survives the operator resume");

    const again = await app.inject({
      method: "POST",
      url: `/api/issues/${issueId}/resume-park`,
      payload: { resumedBy: "operator" },
    });
    assert.equal(again.statusCode, 200);
    assert.equal((again.json() as { clearedReason?: string | null }).clearedReason ?? null, null);
    assert.equal(
      listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.operator_resumed").length,
      1,
      "the hold is audited cleared exactly once"
    );
  } finally {
    await app.close();
  }
});

test("the existing action Resume clears the hold; other work choices refuse while paused", async () => {
  const app = await buildApp();
  try {
    const issueId = await createIssueViaApi(app, "Gate choices while paused");
    await startViaApi(app, issueId);
    for (const item of listWorkItemsForIssue(issueId)) {
      if (item.status === "pending") {
        getDb().prepare("UPDATE work_items SET status = 'cancelled' WHERE id = ?").run(item.id);
      }
    }
    transitionIssue(issueId, "reviewing");
    transitionIssue(issueId, "final_review");
    const action = createHumanAction({
      issueId,
      actionType: "final_review",
      reason: "Approved — merge, repair, or close?",
      question: "Merge this work, send it back for another repair round, or close it?",
      responseOptions: [
        { choice: "merge", label: "Merge" },
        { choice: "repair", label: "Request repair" },
        { choice: "close", label: "Close" },
      ],
    });

    assert.equal((await parkWithReason(app, issueId)).statusCode, 200);

    const refused = resolveHumanActionAndAdvance(action.id, "operator", "repair");
    assert.equal(refused.ok, false);
    if (!refused.ok) {
      assert.equal(refused.code, 409);
      assert.match(refused.error, /paused/);
    }
    assert.equal(listHumanActionsForIssue(issueId).find((a) => a.id === action.id)?.status, "open");
    assert.equal(getIssue(issueId)!.operatorPauseReason, REASON, "the hold survives a refused resolution");
    assert.equal(listWorkItemsForIssue(issueId).filter((w) => w.status === "pending").length, 0);

    // The paused-area resume releases the hold without resolving the action…
    const resumed = await app.inject({
      method: "POST",
      url: `/api/issues/${issueId}/resume-park`,
      payload: {},
    });
    assert.equal(resumed.statusCode, 200);
    assert.equal(listHumanActionsForIssue(issueId).find((a) => a.id === action.id)?.status, "open");

    // …and the same repair choice now proceeds.
    const proceeded = resolveHumanActionAndAdvance(action.id, "operator", "repair");
    assert.equal(proceeded.ok, true, JSON.stringify(proceeded));
  } finally {
    await app.close();
  }
});

test("the existing action Resume itself clears the hold and queues exactly one next item", async () => {
  const app = await buildApp();
  try {
    const issueId = await createIssueViaApi(app, "Resume clears hold");
    await startViaApi(app, issueId);
    for (const item of listWorkItemsForIssue(issueId)) {
      if (item.status === "pending") {
        getDb().prepare("UPDATE work_items SET status = 'cancelled' WHERE id = ?").run(item.id);
      }
    }
    transitionIssue(issueId, "needs_human");
    const action = createHumanAction({
      issueId,
      actionType: "policy_escalation",
      reason: "Blocked on a human decision",
      question: "Resume development, or close the issue?",
      responseOptions: [
        { choice: "resume", label: "Resume development" },
        { choice: "close", label: "Close" },
      ],
    });
    assert.equal((await parkWithReason(app, issueId)).statusCode, 200);

    const resolved = resolveHumanActionAndAdvance(action.id, "operator", "resume");
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    assert.equal(getIssue(issueId)!.operatorPauseReason ?? null, null, "action Resume cleared the hold");
    assert.equal(listHumanActionsForIssue(issueId).find((a) => a.id === action.id)?.status, "resolved");
    const pending = listWorkItemsForIssue(issueId).filter((w) => w.status === "pending");
    assert.equal(pending.length, 1, "exactly one continuation queued");
    assert.equal(getIssue(issueId)!.status, "developing");
  } finally {
    await app.close();
  }
});

test("special human actions (blocked_by_closed_blocker, muse_capability) cannot be dismissed while paused", async () => {
  const app = await buildApp();
  try {
    // blocked_by_closed_blocker: resolving it records the operator's recovery
    // and dismisses the decision — while parked it must refuse 409, open.
    const blockedIssueId = await createIssueViaApi(app, "Blocked sibling", { enqueue: false });
    const blockedAction = createHumanAction({
      issueId: blockedIssueId,
      actionType: "blocked_by_closed_blocker",
      reason: "Blocked by a closed issue",
      question: "Re-run the blocker, or drop the blocks relation?",
      responseOptions: [
        { choice: "rerun_blocker", label: "I re-ran the blocker" },
        { choice: "drop_blocks_relation", label: "I dropped the blocks relation in Linear" },
      ],
    });
    assert.equal((await parkWithReason(app, blockedIssueId)).statusCode, 200);

    const blockedRefused = resolveHumanActionAndAdvance(blockedAction.id, "operator", "rerun_blocker");
    assert.equal(blockedRefused.ok, false, JSON.stringify(blockedRefused));
    if (!blockedRefused.ok) {
      assert.equal(blockedRefused.code, 409);
      assert.match(blockedRefused.error, /paused/);
    }
    assert.equal(
      listHumanActionsForIssue(blockedIssueId).find((a) => a.id === blockedAction.id)?.status,
      "open",
      "the dead-blocker decision survives the park untouched"
    );
    assert.equal(getIssue(blockedIssueId)!.operatorPauseReason, REASON, "the hold survives the refused dismissal");

    const blockedResumed = await app.inject({
      method: "POST",
      url: `/api/issues/${blockedIssueId}/resume-park`,
      payload: {},
    });
    assert.equal(blockedResumed.statusCode, 200);
    const blockedProceeded = resolveHumanActionAndAdvance(blockedAction.id, "operator", "rerun_blocker");
    assert.equal(blockedProceeded.ok, true, JSON.stringify(blockedProceeded));
    assert.equal(
      listHumanActionsForIssue(blockedIssueId).find((a) => a.id === blockedAction.id)?.status,
      "resolved",
      "after Resume the same choice resolves exactly once"
    );

    // muse_capability: acknowledging dismisses the escalation — while parked
    // it must refuse 409, open, with the hold intact.
    const museIssueId = await createIssueViaApi(app, "Muse sibling", { enqueue: false });
    const museAction = createHumanAction({
      issueId: museIssueId,
      actionType: "muse_capability",
      reason: "Muse capability unverified",
      question: "Acknowledge to admit developers anyway?",
      evidence: { kind: "unverified", version: "0.0.0-park-test", from: null, detail: "probe inconclusive", durationMs: null, capability: "developer sessions" },
      responseOptions: [{ choice: "acknowledge", label: "Acknowledge" }],
    });
    assert.equal((await parkWithReason(app, museIssueId)).statusCode, 200);

    const museRefused = resolveHumanActionAndAdvance(museAction.id, "operator", "acknowledge");
    assert.equal(museRefused.ok, false, JSON.stringify(museRefused));
    if (!museRefused.ok) {
      assert.equal(museRefused.code, 409);
      assert.match(museRefused.error, /paused/);
    }
    assert.equal(
      listHumanActionsForIssue(museIssueId).find((a) => a.id === museAction.id)?.status,
      "open",
      "the capability escalation survives the park untouched"
    );
    assert.equal(getIssue(museIssueId)!.operatorPauseReason, REASON, "the hold survives the refused dismissal");

    const museResumed = await app.inject({
      method: "POST",
      url: `/api/issues/${museIssueId}/resume-park`,
      payload: {},
    });
    assert.equal(museResumed.statusCode, 200);
    const museProceeded = resolveHumanActionAndAdvance(museAction.id, "operator", "acknowledge");
    assert.equal(museProceeded.ok, true, JSON.stringify(museProceeded));
    assert.equal(
      listHumanActionsForIssue(museIssueId).find((a) => a.id === museAction.id)?.status,
      "resolved",
      "after Resume the acknowledgement resolves exactly once"
    );
  } finally {
    await app.close();
  }
});

test("a racing start and park cannot both succeed: the loser refuses, nothing starts", async () => {
  const app = await buildApp();
  try {
    const issueId = await createIssueViaApi(app, "Race me");

    // Hold admission's health check open so the start is genuinely in flight
    // when the park lands. The checker signals the moment it is entered —
    // poll the real condition, never a fixed sleep (AGENTS.md): on a slow
    // run a timed wait could park before admission even reached the check,
    // and the race under test would never have been exercised.
    let releaseHealth!: (r: { ok: true }) => void;
    let signalHealthEntered!: () => void;
    const healthEntered = new Promise<void>((resolve) => (signalHealthEntered = resolve));
    setAdmissionHealthCheckerForTests(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          releaseHealth = resolve;
          signalHealthEntered();
        })
    );
    const startPromise = startIssueViaQueue(issueId);
    let entryDeadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        healthEntered,
        new Promise<never>((_resolve, reject) => {
          entryDeadline = setTimeout(
            () => reject(new Error("admission never entered the health check")),
            10_000
          );
        }),
      ]);
    } finally {
      if (entryDeadline) clearTimeout(entryDeadline);
    }

    const parked = await parkWithReason(app, issueId);
    assert.equal(parked.statusCode, 200, `park failed: ${parked.body}`);

    releaseHealth({ ok: true });
    const started = await startPromise;
    // The mutual-exclusion contract, stated directly: park and admission
    // must never both succeed. (With the in-transaction pause recheck in
    // startWorkflowCore removed, this assertion is the one that fails —
    // park returned 200 above and the start still admits.)
    assert.ok(
      !(parked.statusCode === 200 && started.state === "admitted"),
      `racing start and park both succeeded (park ${parked.statusCode}, start ${JSON.stringify(started)}) — admission and park must be mutually exclusive`
    );
    assert.equal(started.state, "queued", `start must not admit behind the hold: ${JSON.stringify(started)}`);
    assert.equal(getIssue(issueId)!.status, "ready");
    assert.equal(getActiveWorkflowInstance(issueId), null, "no workflow was started");
    assert.equal(getIssue(issueId)!.operatorPauseReason, REASON);
    assert.ok(getQueuedEntryForIssue(issueId), "the queue entry survives the race");
    assert.equal(listWorkItemsForIssue(issueId).length, 0, "no work item was queued");
  } finally {
    setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
    await app.close();
  }
});
