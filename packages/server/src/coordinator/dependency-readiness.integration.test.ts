// packages/server/src/coordinator/dependency-readiness.integration.test.ts
//
// NOT-104 acceptance, at the admission boundary: a Linear-sourced issue whose *declared*
// blockers are unsatisfied parks with a reason instead of burning a develop/review cycle on
// a base that is missing its upstream work.
//
// Everything here is network-free — the blockers provider is injected, and the one adapter
// case (which Linear relations count) stubs `fetch` rather than calling Linear.

import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BlockerState } from "./dependencies.js";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not104-"));

const { migrate, getDb } = await import("../db/index.js");
const { createAgent } = await import("../repository/agents.js");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { getActiveWorkflowInstance } = await import("../repository/workflow-events.js");
const { enqueueIssue, getQueuedEntryForIssue, listQueuedEntries } = await import(
  "../repository/queue-entries.js"
);
const { fetchLinearBlockers } = await import("../adapters/linear-inbox.js");
const {
  admitNext,
  setAdmissionHealthCheckerForTests,
  setCapacityPolicyForTests,
  resetCapacityPolicyForTests,
  resetEligibilityRulesForTests} = await import("./admission.js");
const {
  blockersFor,
  blockerVerdict,
  clearBlockerCacheForTests,
  isLinearIssueUuid,
  resetDependenciesForTests,
  setBlockerCacheTtlForTests,
  setBlockerFailureBackoffForTests,
  setBlockerFetchTimeoutForTests,
  setBlockersProviderForTests,
  setLinearBlockerFetcherForTests} = await import("./dependencies.js");

before(() => migrate());

/** Full wipe, in FK order — an admitted issue leaves work items and events behind. */
function resetTables() {
  getDb().exec(`
    DELETE FROM review_publications;
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM findings;
    DELETE FROM worker_sessions;
    DELETE FROM artifacts;
    DELETE FROM usage_events;
    DELETE FROM workflow_instances;
    DELETE FROM queue_entries;
    DELETE FROM issues;
  `);
}

beforeEach(() => {
  resetTables();
  // Admission otherwise probes the real Claude/Cursor/gh CLIs per queued entry.
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  resetCapacityPolicyForTests();
  resetEligibilityRulesForTests();
  resetDependenciesForTests();
});

afterEach(() => {
  setAdmissionHealthCheckerForTests(null);
  resetCapacityPolicyForTests();
  resetEligibilityRulesForTests();
  resetDependenciesForTests();
});

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not104-repo-"));
let seq = 0;

function seedIssue(opts: { source: "manual" | "linear"; externalId?: string; title?: string }) {
  const suffix = `${seq++}-${Math.random().toString(36).slice(2, 8)}`;
  const dev = createAgent({ name: `n104-dev-${suffix}`, runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099"});
  const rev = createAgent({ name: `n104-rev-${suffix}`, runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099"});
  return createIssue({
    title: opts.title ?? `Issue ${suffix}`,
    description: "d",
    acceptanceCriteria: "It works",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 2,
    source: opts.source,
    ...(opts.externalId ? { externalId: opts.externalId, externalLabel: opts.externalId } : {})});
}

function blocker(over: Partial<BlockerState> & { identifier: string }): BlockerState {
  return {
    id: over.id ?? "",
    identifier: over.identifier,
    stateName: over.stateName ?? "In Progress",
    stateType: over.stateType ?? "started"};
}

/** Provider stub: declared blockers per Linear issue id, everything else reported as clean. */
function provideBlockers(byExternalId: Record<string, BlockerState[]>) {
  setBlockersProviderForTests(
    async (issues) => new Map(issues.map((i) => [i.externalId!, byExternalId[i.externalId!] ?? []]))
  );
}

function waitReason(issueId: string): string | null {
  return getQueuedEntryForIssue(issueId)?.waitReason ?? null;
}

test("unsatisfied declared blocker: entry is not admitted and names the blocker and its state", async () => {
  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  enqueueIssue(issue.id);
  provideBlockers({ "lin-a": [blocker({ identifier: "NOT-123", stateName: "In Progress" })] });

  assert.equal(await admitNext(), null);
  assert.equal(getIssue(issue.id)!.status, "ready");
  assert.equal(getActiveWorkflowInstance(issue.id), null);
  const entry = getQueuedEntryForIssue(issue.id);
  assert.equal(entry?.state, "queued", "blocked means parked, never dequeued");
  assert.equal(entry?.waitReason, "Blocked by NOT-123");
});

test("satisfaction (decision 2): unlinked blocker needs completed/canceled; dealer-linked needs dealer done", async () => {
  // Unlinked: `started` blocks, `completed` and `canceled` do not.
  for (const [stateType, stateName, admitted] of [
    ["started", "In Progress", false],
    ["backlog", "Backlog", false],
    ["completed", "Done", true],
    ["canceled", "Canceled", true],
  ] as const) {
    resetTables();
    const issue = seedIssue({ source: "linear", externalId: "lin-u" });
    enqueueIssue(issue.id);
    provideBlockers({ "lin-u": [blocker({ identifier: "NOT-9", stateName, stateType })] });
    const result = await admitNext();
    assert.equal(
      result?.issueId === issue.id,
      admitted,
      `unlinked blocker in ${stateType} should ${admitted ? "" : "not "}admit`
    );
  }

  // Dealer-linked: Linear "Done" is not enough — issues get marked Done at PR-approval time,
  // before the code lands. Only dealer `done` (the PR actually merged) releases it.
  resetTables();
  const upstream = seedIssue({ source: "linear", externalId: "lin-up" });
  const dependent = seedIssue({ source: "linear", externalId: "lin-dep" });
  enqueueIssue(dependent.id);
  provideBlockers({
    "lin-dep": [blocker({ id: "lin-up", identifier: "NOT-UP", stateName: "Done", stateType: "completed" })]});

  assert.equal(await admitNext(), null, "Linear says Done but the dealer issue has not merged");
  assert.equal(waitReason(dependent.id), "Blocked by NOT-UP");

  getDb().prepare("UPDATE issues SET status = 'done' WHERE id = ?").run(upstream.id);
  assert.equal((await admitNext())?.issueId, dependent.id);

  // Nor does Linear `canceled` release a dealer-linked blocker: the dealer issue is still
  // unmerged, so the dependent would branch from a base without it. Dealer status is the
  // only authority once the blocker is in dealer — even after it is closed there.
  resetTables();
  const abandoned = seedIssue({ source: "linear", externalId: "lin-ab" });
  const downstream = seedIssue({ source: "linear", externalId: "lin-down" });
  enqueueIssue(downstream.id);
  provideBlockers({
    "lin-down": [
      blocker({ id: "lin-ab", identifier: "NOT-AB", stateName: "Canceled", stateType: "canceled" }),
    ]});

  assert.equal(await admitNext(), null, "canceled in Linear, still developing in dealer");
  assert.equal(waitReason(downstream.id), "Blocked by NOT-AB");

  getDb().prepare("UPDATE issues SET status = 'closed' WHERE id = ?").run(abandoned.id);
  assert.equal(await admitNext(), null, "dealer `closed` is not `done` either");
  assert.equal(waitReason(downstream.id), "Blocked by NOT-AB");
});

test("NOT-1465: a blocker closed without merging opens exactly one human action on the dependent; a merged done blocker admits with none", async () => {
  const openActionsFor = (issueId: string) =>
    listHumanActionsForIssue(issueId).filter((a) => a.status === "open");

  // B still active (non-terminal): A stays queued and gets no action.
  const blockerIssue = seedIssue({ source: "linear", externalId: "lin-n1465-b" });
  const dependent = seedIssue({ source: "linear", externalId: "lin-n1465-a" });
  enqueueIssue(dependent.id);
  provideBlockers({
    "lin-n1465-a": [
      blocker({ id: "lin-n1465-b", identifier: "NOT-B1465", stateName: "In Progress", stateType: "started" }),
    ]});

  assert.equal(await admitNext(), null, "active blocker still parks the dependent");
  assert.equal(getQueuedEntryForIssue(dependent.id)?.state, "queued");
  assert.equal(openActionsFor(dependent.id).length, 0, "an active blocker asks for no decision");

  // B ends `closed` without a merge: every dealer pass is terminal and none is `done`, so
  // the dependent can never be admitted — one admission pass opens exactly one action on A
  // naming B, and a re-run opens no second while the first is open.
  getDb().prepare("UPDATE issues SET status = 'closed' WHERE id = ?").run(blockerIssue.id);
  assert.equal(await admitNext(), null, "closed-without-merge still does not satisfy the blocker");
  assert.equal(getQueuedEntryForIssue(dependent.id)?.state, "queued");
  const opened = openActionsFor(dependent.id);
  assert.equal(opened.length, 1, "exactly one open human action on the dependent");
  const text = `${opened[0]!.reason} ${opened[0]!.question} ${opened[0]!.evidenceJson ?? ""}`;
  assert.match(text, /NOT-B1465/, "the action names the blocker identifier");
  assert.match(text, /closed/, "the action names the blocker's Dealer status");

  assert.equal(await admitNext(), null);
  assert.equal(openActionsFor(dependent.id).length, 1, "a re-run opens no second action while the first is open");
  assert.equal(listHumanActionsForIssue(dependent.id).length, 1);

  // Resolving records the operator's out-of-Dealer recovery and never starts the
  // dependent: the blocker is still dead, so the next pass asks again (level-triggered).
  const { resolveHumanActionAndAdvanceAsync } = await import("./commands.js");
  const resolved = await resolveHumanActionAndAdvanceAsync(opened[0]!.id, "op", "drop_blocks_relation");
  assert.equal(resolved.ok, true);
  assert.equal(getIssue(dependent.id)!.status, "ready", "resolving starts nothing");
  assert.equal(getActiveWorkflowInstance(dependent.id), null);
  assert.equal(openActionsFor(dependent.id).length, 0);
  assert.equal(await admitNext(), null, "the relation was not actually dropped, so still blocked");
  assert.equal(openActionsFor(dependent.id).length, 1, "a still-dead blocker re-asks after the previous action resolved");

  // B `done` (merged): A is admitted and gets no action (fresh fixture, so no stale action
  // from the closed sub-case above can mask the count).
  resetTables();
  const mergedBlocker = seedIssue({ source: "linear", externalId: "lin-n1465-b2" });
  const dependent2 = seedIssue({ source: "linear", externalId: "lin-n1465-a2" });
  enqueueIssue(dependent2.id);
  provideBlockers({
    "lin-n1465-a2": [
      blocker({ id: "lin-n1465-b2", identifier: "NOT-B1465", stateName: "Done", stateType: "completed" }),
    ]});
  getDb().prepare("UPDATE issues SET status = 'done' WHERE id = ?").run(mergedBlocker.id);

  assert.equal((await admitNext())?.issueId, dependent2.id, "a merged blocker admits the dependent");
  assert.equal(getIssue(dependent2.id)!.status, "developing");
  assert.equal(listHumanActionsForIssue(dependent2.id).length, 0, "a satisfied blocker opens no action");
});

test("NOT-141: a blocker's live pass decides; a merged pass only answers once none is live", async () => {
  const merged = seedIssue({ source: "linear", externalId: "lin-multi", title: "Blocker pass 1" });
  const dependent = seedIssue({ source: "linear", externalId: "lin-multi-dep" });
  enqueueIssue(dependent.id);
  provideBlockers({
    "lin-multi-dep": [
      blocker({ id: "lin-multi", identifier: "NOT-MULTI", stateName: "In Progress", stateType: "started" }),
    ]});

  assert.equal(await admitNext(), null, "the blocker has not merged yet");
  getDb().prepare("UPDATE issues SET status = 'done' WHERE id = ?").run(merged.id);

  // Pass 1 merged, then the ticket was re-imported for a regression — the shape a terminal
  // row no longer blocking a re-import makes normal. The live pass is more work the
  // dependent has to wait for, so a landed pass 1 must not release it.
  const followUp = seedIssue({ source: "linear", externalId: "lin-multi", title: "Blocker pass 2" });
  assert.equal(await admitNext(), null, "pass 2 is ready — the blocker is live again");
  assert.equal(waitReason(dependent.id), "Blocked by NOT-MULTI");

  // Asserted on the verdict rather than through admission: a `developing` pass 2 occupies the
  // only sequential slot, so admission would park the dependent on capacity and the blocker
  // rule would never be reached. Linear says Done and pass 1 merged — the live pass still wins.
  getDb().prepare("UPDATE issues SET status = 'developing' WHERE id = ?").run(followUp.id);
  assert.deepEqual(
    blockerVerdict(blocker({ id: "lin-multi", identifier: "NOT-MULTI", stateName: "Done", stateType: "completed" })),
    { satisfied: false, state: "developing" }
  );

  // Pass 2 abandoned without landing. With no live pass left the merged one answers again —
  // an abandoned follow-up cannot un-satisfy a blocker whose code is already in.
  getDb().prepare("UPDATE issues SET status = 'closed' WHERE id = ?").run(followUp.id);
  assert.equal((await admitNext())?.issueId, dependent.id);
});

test("blocker merges: the entry is admitted on the next tick, with no unblock event and across a restart", async () => {
  const upstream = seedIssue({ source: "linear", externalId: "lin-up" });
  const dependent = seedIssue({ source: "linear", externalId: "lin-dep" });
  enqueueIssue(dependent.id);
  provideBlockers({
    "lin-dep": [
      blocker({ id: "lin-up", identifier: "NOT-UP", stateName: "In Progress", stateType: "started" }),
    ]});

  assert.equal(await admitNext(), null);
  assert.equal(await admitNext(), null, "still blocked on a later tick — level-triggered, not edge");
  assert.equal(getQueuedEntryForIssue(dependent.id)?.state, "queued");

  // The PR lands. Nothing notifies admission; the next tick simply re-reads the world, which
  // is also what a freshly restarted server does.
  getDb().prepare("UPDATE issues SET status = 'done' WHERE id = ?").run(upstream.id);

  const admittedAt = await admitNext();
  assert.equal(admittedAt?.issueId, dependent.id);
  assert.equal(getIssue(dependent.id)!.status, "developing");
  assert.equal(getQueuedEntryForIssue(dependent.id), null);
});

// --- NOT-734: the blocker reaches done through a confirmed external merge ---

test("NOT-734: a blocker merged externally during review releases its dependent through normal admission", async () => {
  const { abortIssueAsync } = await import("./commands.js");
  const { transitionIssue } = await import("../repository/issues.js");
  const { setPrStateReaderForTests, resetExternalMergeForTests } = await import("./external-merge.js");
  try {
    setCapacityPolicyForTests(() => 2);
    const upstream = seedIssue({ source: "linear", externalId: "lin-up" });
    const dependent = seedIssue({ source: "linear", externalId: "lin-dep" });
    enqueueIssue(upstream.id);
    enqueueIssue(dependent.id);
    // The Linear edges never change throughout this test — every snapshot the
    // provider serves must be this same unsatisfied list, so the release below
    // can only come from the dealer `done`, never from edited blockers.
    const linearEdges: BlockerState[][] = [];
    setBlockersProviderForTests(async (issues) => {
      const served = new Map(
        issues.map((i) => [
          i.externalId!,
          i.externalId === "lin-dep"
            ? [blocker({ id: "lin-up", identifier: "NOT-UP", stateName: "In Progress", stateType: "started" })]
            : [],
        ])
      );
      linearEdges.push(JSON.parse(JSON.stringify(served.get("lin-dep") ?? [])) as BlockerState[]);
      return served;
    });

    assert.equal((await admitNext())?.issueId, upstream.id);
    transitionIssue(upstream.id, "reviewing", { prNumber: 7, headSha: "abc123" });

    assert.equal(await admitNext(), null);
    assert.equal(waitReason(dependent.id), "Blocked by NOT-UP");

    // A hand merge lands the PR outside Dealer; the abort confirms it, so the
    // blocker finishes as done with its review work resolved like any abort.
    setPrStateReaderForTests(async () => "MERGED");
    const aborted = await abortIssueAsync(upstream.id, "yusuke");
    assert.deepEqual(aborted, { ok: true, issueStatus: "done", alreadyClosed: false });

    const admitted = await admitNext();
    assert.equal(admitted?.issueId, dependent.id);
    assert.equal(getIssue(dependent.id)!.status, "developing");
    assert.equal(getQueuedEntryForIssue(dependent.id), null);
    assert.ok(linearEdges.length >= 1, "expected the provider to serve the edges at least once");
    for (const snapshot of linearEdges) {
      assert.deepEqual(
        snapshot,
        [blocker({ id: "lin-up", identifier: "NOT-UP", stateName: "In Progress", stateType: "started" })],
        "no Linear edge was added, removed, or edited to release the dependent"
      );
    }
  } finally {
    resetExternalMergeForTests();
  }
});

test("NOT-734: a blocker aborted with an unmerged, missing, or unreadable PR stays closed and keeps its dependent parked", async () => {
  const { abortIssueAsync } = await import("./commands.js");
  const { transitionIssue } = await import("../repository/issues.js");
  const { setPrStateReaderForTests, resetExternalMergeForTests } = await import("./external-merge.js");
  try {
    setCapacityPolicyForTests(() => 2);
    const cases: Array<{ name: string; prNumber: number | null; read: () => Promise<unknown> }> = [
      { name: "open", prNumber: 7, read: async () => "OPEN" },
      { name: "closed-unmerged", prNumber: 7, read: async () => "CLOSED" },
      {
        name: "missing",
        prNumber: null,
        read: async () => {
          throw new Error("must not be called without a PR number");
        },
      },
      {
        name: "unreadable",
        prNumber: 7,
        read: async () => {
          throw new Error("gh pr view failed: network down");
        },
      },
    ];
    for (const setup of cases) {
      resetTables();
      const upstream = seedIssue({ source: "linear", externalId: "lin-up" });
      const dependent = seedIssue({ source: "linear", externalId: "lin-dep" });
      enqueueIssue(upstream.id);
      enqueueIssue(dependent.id);
      provideBlockers({
        "lin-dep": [
          blocker({ id: "lin-up", identifier: "NOT-UP", stateName: "In Progress", stateType: "started" }),
        ],
      });

      assert.equal((await admitNext())?.issueId, upstream.id, setup.name);
      transitionIssue(upstream.id, "reviewing", {
        ...(setup.prNumber != null ? { prNumber: setup.prNumber } : {}),
        headSha: "abc123",
      });

      setPrStateReaderForTests(async () => setup.read());
      const aborted = await abortIssueAsync(upstream.id, "yusuke");
      assert.deepEqual(aborted, { ok: true, issueStatus: "closed", alreadyClosed: false }, setup.name);

      assert.equal(await admitNext(), null, setup.name);
      assert.equal(waitReason(dependent.id), "Blocked by NOT-UP", setup.name);
      assert.equal(getQueuedEntryForIssue(dependent.id)?.state, "queued", setup.name);
    }
  } finally {
    resetExternalMergeForTests();
  }
});

test("skip-ahead: a blocked head entry is skipped and a later eligible entry is admitted in the same tick", async () => {
  const blocked = seedIssue({ source: "linear", externalId: "lin-head", title: "Blocked head" });
  const free = seedIssue({ source: "linear", externalId: "lin-tail", title: "Eligible tail" });
  enqueueIssue(blocked.id);
  enqueueIssue(free.id);
  provideBlockers({ "lin-head": [blocker({ identifier: "NOT-7", stateName: "Todo", stateType: "unstarted" })] });

  const result = await admitNext();
  assert.equal(result?.issueId, free.id);
  assert.equal(getIssue(blocked.id)!.status, "ready");
  assert.equal(waitReason(blocked.id), "Blocked by NOT-7");
});

test("manual issues are never blocked by this rule, including while Linear is unreachable", async () => {
  const manual = seedIssue({ source: "manual" });
  enqueueIssue(manual.id);
  // A provider that would blow up if it were ever consulted for a manual issue.
  setBlockersProviderForTests(async () => {
    throw new Error("Linear 503");
  });

  assert.equal((await admitNext())?.issueId, manual.id);
  assert.equal(getIssue(manual.id)!.status, "developing");
});

test("fetch failure: Linear-sourced parks with `dependency state unavailable` while manual is admitted, and resumes with no operator action", async () => {
  const linear = seedIssue({ source: "linear", externalId: "lin-a", title: "Linear head" });
  const manual = seedIssue({ source: "manual", title: "Manual tail" });
  enqueueIssue(linear.id);
  enqueueIssue(manual.id);
  setBlockersProviderForTests(async () => {
    throw new Error("Linear HTTP 503");
  });

  assert.equal((await admitNext())?.issueId, manual.id, "a Linear outage must not pause manual work");
  const parked = getQueuedEntryForIssue(linear.id);
  assert.equal(parked?.state, "queued", "parked, never dequeued/failed/canceled");
  assert.equal(parked?.waitReason, "Linear fetch failed — dependency state unavailable (Linear HTTP 503)");
  assert.equal(getIssue(linear.id)!.status, "ready");

  // Linear comes back. No operator action, no re-enqueue — the next tick admits it.
  getDb().prepare("UPDATE issues SET status = 'done' WHERE id = ?").run(manual.id);
  provideBlockers({});
  assert.equal((await admitNext())?.issueId, linear.id);
});

test("cycle: two issues blocking each other both park, each naming the other", async () => {
  const a = seedIssue({ source: "linear", externalId: "lin-a", title: "A" });
  const b = seedIssue({ source: "linear", externalId: "lin-b", title: "B" });
  enqueueIssue(a.id);
  enqueueIssue(b.id);
  provideBlockers({
    "lin-a": [blocker({ id: "lin-b", identifier: "NOT-B", stateName: "Todo", stateType: "unstarted" })],
    "lin-b": [blocker({ id: "lin-a", identifier: "NOT-A", stateName: "Todo", stateType: "unstarted" })]});

  assert.equal(await admitNext(), null, "a cycle stalls the pair — it never produces a wrong run");
  assert.equal(waitReason(a.id), "Blocked by NOT-B");
  assert.equal(waitReason(b.id), "Blocked by NOT-A");
  assert.deepEqual(
    listQueuedEntries().map((e) => e.issueId),
    [a.id, b.id]
  );
});

test("a hanging Linear API cannot stall the coordinator tick", async () => {
  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  enqueueIssue(issue.id);
  setBlockerFetchTimeoutForTests(50);
  setBlockersProviderForTests(() => new Promise<never>(() => {}));

  const startedAt = Date.now();
  assert.equal(await admitNext(), null);
  assert.ok(Date.now() - startedAt < 2_000, "admitNext must return on the timeout, not on the fetch");
  assert.match(waitReason(issue.id) ?? "", /^Linear timed out — dependency state unavailable/);
  assert.equal(getQueuedEntryForIssue(issue.id)?.state, "queued");
});

test("one batched query per admitNext, including when capacity is full (NOT-921)", async () => {
  const one = seedIssue({ source: "linear", externalId: "lin-1" });
  const two = seedIssue({ source: "linear", externalId: "lin-2" });
  const three = seedIssue({ source: "linear", externalId: "lin-3" });
  for (const i of [one, two, three]) enqueueIssue(i.id);

  const calls: string[][] = [];
  setLinearBlockerFetcherForTests(async (ids) => {
    calls.push([...ids].sort());
    return new Map(ids.map((id) => [id, [blocker({ identifier: `X-${id}` })]]));
  });

  await admitNext();
  assert.deepEqual(calls, [["lin-1", "lin-2", "lin-3"]], "one query covering every queued entry");

  // NOT-921: a full system still resolves blockers so queued-while-full rows compose both
  // causes — one more batched query covering the same queue, not zero traffic.
  clearBlockerCacheForTests();
  setCapacityPolicyForTests(() => 0);
  await admitNext();
  assert.deepEqual(
    calls,
    [
      ["lin-1", "lin-2", "lin-3"],
      ["lin-1", "lin-2", "lin-3"],
    ],
    "a full tick still makes one batched blocker query"
  );
});

test("the TTL cache is never served past its TTL when the refresh fails", async () => {
  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  let mode: "ok" | "fail" = "ok";
  let fetches = 0;
  setLinearBlockerFetcherForTests(async (ids) => {
    fetches++;
    if (mode === "fail") throw new Error("Linear HTTP 500");
    return new Map(ids.map((id) => [id, []]));
  });

  setBlockerCacheTtlForTests(60_000);
  assert.deepEqual([...(await blockersFor([issue]))], [["lin-a", []]]);
  assert.equal(fetches, 1);
  // Inside the TTL: served from cache, no second query.
  assert.deepEqual([...(await blockersFor([issue]))], [["lin-a", []]]);
  assert.equal(fetches, 1);

  // Past the TTL with a failing refresh: the expired list is *not* reused — a dependency
  // declared during the outage would otherwise be invisible for the whole outage.
  setBlockerCacheTtlForTests(0);
  mode = "fail";
  await assert.rejects(() => blockersFor([issue]), /Linear HTTP 500/);

  // ...and that surfaces at the admission boundary as a park, not as "no blockers".
  setLinearBlockerFetcherForTests(async () => {
    throw new Error("Linear HTTP 500");
  });
  enqueueIssue(issue.id);
  assert.equal(await admitNext(), null);
  assert.match(waitReason(issue.id) ?? "", /^Linear fetch failed — dependency state unavailable/);
});

test("a failing Linear is asked once per backoff window, not once per tick", async () => {
  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  enqueueIssue(issue.id);
  let fetches = 0;
  setLinearBlockerFetcherForTests(async () => {
    fetches++;
    throw new Error("Linear HTTP 503");
  });

  for (let tick = 0; tick < 5; tick++) assert.equal(await admitNext(), null);
  assert.equal(fetches, 1, "an outage must not become one query per 3s tick");
  assert.match(
    waitReason(issue.id) ?? "",
    /^Linear fetch failed — dependency state unavailable \(Linear HTTP 503\)$/,
    "ticks that only wait out the backoff keep the real cause"
  );

  // The window is short, and nothing else has to happen: once it lapses the next tick asks
  // again and admits on the first success.
  setBlockerFailureBackoffForTests(0);
  assert.equal(await admitNext(), null, "one more failure to lapse the window");
  assert.equal(fetches, 2);
  setLinearBlockerFetcherForTests(async (ids) => new Map(ids.map((id) => [id, []])));
  assert.equal((await admitNext())?.issueId, issue.id);
});

test("HTTP 429 backs off until Linear's reset header, not only the short failure window", async () => {
  // NOT-152: a rate-limit must outlive FAILURE_BACKOFF_MS when X-RateLimit-Requests-Reset says so.
  const { LinearHttpError } = await import("../adapters/linear-graphql.js");
  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  let fetches = 0;
  setBlockerFailureBackoffForTests(50);
  setLinearBlockerFetcherForTests(async () => {
    fetches++;
    throw new LinearHttpError({
      status: 429,
      operation: "fetchLinearBlockers",
      rateLimit: {
        requestsRemaining: "0",
        requestsReset: String(Date.now() + 60_000),
      },
      bodySnippet: "rate limited",
      retryAfterMs: 60_000,
    });
  });

  await assert.rejects(() => blockersFor([issue]), (err: unknown) => {
    assert.ok(err instanceof LinearHttpError);
    assert.equal(err.status, 429);
    return true;
  });
  assert.equal(fetches, 1);

  await new Promise((r) => setTimeout(r, 80));
  await assert.rejects(() => blockersFor([issue]), /backing off/);
  assert.equal(fetches, 1, "must not re-hit Linear while the rate-limit window is open");
});

test("overlapping ticks share one fetch: the second parks instead of opening a second call", async () => {
  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  let release: (v: Map<string, BlockerState[]>) => void = () => {};
  let fetches = 0;
  setLinearBlockerFetcherForTests(() => {
    fetches++;
    return new Promise((resolve) => {
      release = resolve;
    });
  });

  const first = blockersFor([issue]);
  await assert.rejects(() => blockersFor([issue]), /already in flight/);
  release(new Map([["lin-a", []]]));
  assert.deepEqual([...(await first)], [["lin-a", []]]);
  assert.equal(fetches, 1);
});

type StubRequest = { query: string; variables: Record<string, unknown> };

/** One page of `inverseRelations`, as Linear returns it. */
type StubRelationPage = {
  nodes: unknown[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
};

/**
 * Stub Linear's GraphQL endpoint for `fetchLinearBlockers`.
 *
 * `batch` is the `issues.nodes` payload of the initial batched query. `rounds` answers the
 * aliased nested-relation requests that follow, one entry per round, keyed by issue id — an
 * id absent from a round's map is one Linear declined to return. Returns the request bodies
 * so a test can assert how many queries were made and which cursors each carried.
 */
function stubLinearIssues(
  batch: unknown[],
  rounds: Array<Record<string, StubRelationPage>> = []
): { requests: StubRequest[]; restore: () => void } {
  const requests: StubRequest[] = [];
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.LINEAR_API_KEY;
  process.env.LINEAR_API_KEY = "lin_test";
  let round = 0;
  globalThis.fetch = (async (_url: unknown, init: { body?: string }) => {
    const req = JSON.parse(init.body ?? "{}") as StubRequest;
    requests.push(req);

    let data: unknown;
    if (req.query.includes("BlockingRelationsPage")) {
      const byId = rounds[round++] ?? {};
      const aliased: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(req.variables)) {
        if (!name.startsWith("ids")) continue;
        const id = (value as string[])[0]!;
        const page = byId[id];
        aliased[`r${name.slice(3)}`] = { nodes: page ? [{ id, inverseRelations: page }] : [] };
      }
      data = aliased;
    } else {
      data = { issues: { nodes: batch, pageInfo: { hasNextPage: false, endCursor: null } } };
    }
    return new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof globalThis.fetch;
  return {
    requests,
    restore: () => {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.LINEAR_API_KEY;
      else process.env.LINEAR_API_KEY = originalKey;
    }};
}

/** The first page of a relation connection that continues at `endCursor`. */
function firstPageOf(nodes: unknown[], endCursor: string): StubRelationPage {
  return { nodes, pageInfo: { hasNextPage: true, endCursor } };
}

/** A relation page that ends the connection. */
function lastPageOf(nodes: unknown[]): StubRelationPage {
  return { nodes, pageInfo: { hasNextPage: false, endCursor: null } };
}

function blocksRelation(id: string, identifier: string) {
  return { type: "blocks", issue: { id, identifier, state: { name: "In Progress", type: "started" } } };
}

/** `n` relations of one type, enough to fill a page — none of them a `blocks` edge. */
function noiseRelations(n: number, type: "related" | "duplicate"): unknown[] {
  return Array.from({ length: n }, (_, i) => ({
    type,
    issue: { id: `lin-noise-${i}`, identifier: `NOT-N${i}`, state: { name: "Todo", type: "unstarted" } }}));
}

test("only `blocks` relations from inverseRelations gate admission", async () => {
  const { requests, restore } = stubLinearIssues([
    {
      id: "lin-a",
      inverseRelations: lastPageOf([
        blocksRelation("lin-b", "NOT-B"),
        { type: "related", issue: { id: "lin-c", identifier: "NOT-C", state: { name: "Todo", type: "unstarted" } } },
        { type: "duplicate", issue: { id: "lin-d", identifier: "NOT-D", state: { name: "Todo", type: "unstarted" } } },
        // An unreadable blocker (other team / deleted) is still unsatisfied.
        { type: "blocks", issue: null },
      ])},
  ]);

  try {
    const blockers = await fetchLinearBlockers(["lin-a"]);
    assert.deepEqual(blockers.get("lin-a")?.map((b) => b.identifier), ["NOT-B", "an unreadable blocker"]);
    const body = requests[0]!;
    assert.match(body.query, /inverseRelations/);
    assert.doesNotMatch(body.query, /\n\s*relations\(/, "reading `relations` gates the wrong side");
    assert.deepEqual(body.variables.ids, ["lin-a"]);
  } finally {
    restore();
  }

  // The sub-issue hierarchy is never read at all, so an open parent epic cannot block its
  // own children: the only edge this rule knows about is the `blocks` relation above.
  const child = seedIssue({ source: "linear", externalId: "lin-child" });
  enqueueIssue(child.id);
  provideBlockers({ "lin-child": [] });
  assert.equal((await admitNext())?.issueId, child.id);
});

test("a relation list longer than one page is paged through, not treated as a failure", async () => {
  // `related` and `duplicate` share the connection with `blocks`, so a heavily cross-linked
  // ticket can push its real blocker onto a later page. Dropping the issue there would park
  // it forever — every tick would re-read the same first page.
  const { requests, restore } = stubLinearIssues(
    [{ id: "lin-a", inverseRelations: firstPageOf(noiseRelations(50, "related"), "cursor-1") }],
    [
      {
        "lin-a": lastPageOf([...noiseRelations(3, "duplicate"), blocksRelation("lin-b", "NOT-B")])},
    ]
  );

  try {
    const blockers = await fetchLinearBlockers(["lin-a"]);
    assert.deepEqual(blockers.get("lin-a")?.map((b) => b.identifier), ["NOT-B"]);
    assert.equal(requests.length, 2, "the nested connection is paged, not re-read");
    assert.deepEqual(requests[1]?.variables, { ids0: ["lin-a"], after0: "cursor-1" });
  } finally {
    restore();
  }
});

test("nested paging stays batched: many paginated entries cost one request per round, not one per entry", async () => {
  // The regression this guards: a per-issue pagination call turns a queue of well-linked
  // tickets back into per-entry Linear traffic, which is exactly what batching exists to
  // prevent. Three issues, two rounds deep, must still be 1 + 2 requests in total.
  const ids = ["lin-a", "lin-b", "lin-c"];
  const { requests, restore } = stubLinearIssues(
    ids.map((id) => ({
      id,
      inverseRelations: firstPageOf(noiseRelations(50, "related"), `${id}-cursor-1`)})),
    [
      Object.fromEntries(
        ids.map((id) => [id, firstPageOf(noiseRelations(50, "duplicate"), `${id}-cursor-2`)])
      ),
      Object.fromEntries(ids.map((id) => [id, lastPageOf([blocksRelation(`${id}-up`, `UP-${id}`)])])),
    ]
  );

  try {
    const blockers = await fetchLinearBlockers(ids);
    for (const id of ids) {
      assert.deepEqual(blockers.get(id)?.map((b) => b.identifier), [`UP-${id}`]);
    }
    assert.equal(requests.length, 3, "one batched query plus one request per pagination round");
    // Every round carries all three ids with their own cursors — no request names one entry.
    assert.deepEqual(requests[1]?.variables, {
      ids0: ["lin-a"], after0: "lin-a-cursor-1",
      ids1: ["lin-b"], after1: "lin-b-cursor-1",
      ids2: ["lin-c"], after2: "lin-c-cursor-1"});
    assert.deepEqual(requests[2]?.variables, {
      ids0: ["lin-a"], after0: "lin-a-cursor-2",
      ids1: ["lin-b"], after1: "lin-b-cursor-2",
      ids2: ["lin-c"], after2: "lin-c-cursor-2"});
  } finally {
    restore();
  }
});

test("one issue that will not finish paging does not take the rest of the round down with it", async () => {
  const { requests, restore } = stubLinearIssues(
    [
      { id: "lin-a", inverseRelations: firstPageOf(noiseRelations(50, "related"), "a-1") },
      { id: "lin-b", inverseRelations: firstPageOf(noiseRelations(50, "related"), "b-1") },
    ],
    // Linear returns lin-b's next page and declines lin-a's.
    [{ "lin-b": lastPageOf([blocksRelation("lin-up", "NOT-UP")]) }]
  );

  try {
    const blockers = await fetchLinearBlockers(["lin-a", "lin-b"]);
    assert.equal(blockers.has("lin-a"), false, "an unfinishable list is unknown for this tick");
    assert.deepEqual(blockers.get("lin-b")?.map((b) => b.identifier), ["NOT-UP"]);
    assert.equal(requests.length, 2);
  } finally {
    restore();
  }
});

test("relation volume alone never blocks: 51 non-`blocks` relations resolve to no blockers", async () => {
  const { restore } = stubLinearIssues(
    [{ id: "lin-a", inverseRelations: firstPageOf(noiseRelations(50, "related"), "cursor-1") }],
    [{ "lin-a": lastPageOf(noiseRelations(1, "duplicate")) }]
  );

  try {
    assert.deepEqual((await fetchLinearBlockers(["lin-a"])).get("lin-a"), []);
  } finally {
    restore();
  }

  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  enqueueIssue(issue.id);
  provideBlockers({ "lin-a": [] });
  assert.equal((await admitNext())?.issueId, issue.id);
});

test("a relation list Linear will not finish is unknown, not `no blockers`", async () => {
  // The follow-up page comes back without the issue: we saw part of the list, and the
  // blocker that matters may be in the part we did not. That is unknown → park for this
  // tick, and the next tick simply asks again.
  const { restore } = stubLinearIssues(
    [{ id: "lin-a", inverseRelations: firstPageOf([{ type: "related", issue: null }], "cursor-1") }],
    [{}]
  );

  try {
    assert.equal((await fetchLinearBlockers(["lin-a"])).has("lin-a"), false);
  } finally {
    restore();
  }

  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  enqueueIssue(issue.id);
  setLinearBlockerFetcherForTests(async () => new Map());
  assert.equal(await admitNext(), null);
  assert.equal(waitReason(issue.id), "dependency state unavailable");
});

// --- NOT-158: the park reason names the cause (and the reset time) instead of staying opaque ---

async function rateLimitedFetcher(resetInMs: number, counter: { fetches: number }) {
  const { LinearHttpError } = await import("../adapters/linear-graphql.js");
  return async () => {
    counter.fetches++;
    throw new LinearHttpError({
      status: 200,
      operation: "fetchLinearBlockers",
      rateLimit: { requestsRemaining: "0", requestsReset: String(Date.now() + resetInMs) },
      bodySnippet: "RATELIMITED",
      retryAfterMs: resetInMs,
    });
  };
}

test("rate limit: /api/queue names it with a parseable reset time, holds through backoff, and Start does not bypass", async () => {
  const Fastify = (await import("fastify")).default;
  const { registerIssueRoutes } = await import("../routes/issues.js");
  const { registerQueueRoutes } = await import("../routes/queue.js");
  const app = Fastify();
  await registerIssueRoutes(app);
  await registerQueueRoutes(app);

  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  enqueueIssue(issue.id);
  const counter = { fetches: 0 };
  const resetInMs = 20 * 60_000;
  const before = Date.now();
  setLinearBlockerFetcherForTests(await rateLimitedFetcher(resetInMs, counter));

  assert.equal(await admitNext(), null);
  // Further ticks are inside the backoff window: no new fetch, and the cause must survive.
  for (let tick = 0; tick < 3; tick++) assert.equal(await admitNext(), null);
  assert.equal(counter.fetches, 1, "rate limit backs off instead of re-hitting Linear");

  const queue = (await app.inject({ method: "GET", url: "/api/queue" })).json() as Array<{
    issueId: string;
    waitReason: string | null;
  }>;
  const reason = queue.find((e) => e.issueId === issue.id)?.waitReason ?? "";
  assert.match(reason, /^Linear rate limited — retry ~\d{2}:\d{2} local \(requests-remaining=0, resets /);
  const iso = reason.match(/resets (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/)?.[1];
  assert.ok(iso, "reset time must be machine-parseable");
  const resetAt = Date.parse(iso!);
  assert.ok(resetAt >= before + resetInMs - 1_000 && resetAt <= Date.now() + resetInMs + 1_000);

  // NOT-118: Start goes to the front but stays parked, with the same specific reason.
  const start = await app.inject({ method: "POST", url: `/api/issues/${issue.id}/start` });
  assert.equal(start.statusCode, 200);
  const body = start.json() as { state: string; waitReason?: string | null };
  assert.equal(body.state, "queued");
  assert.match(body.waitReason ?? "", /^Linear rate limited — retry ~/);
  assert.equal(getActiveWorkflowInstance(issue.id), null, "no bypass of dependency readiness");
  assert.equal(getIssue(issue.id)!.status, "ready");
  assert.equal(counter.fetches, 1, "Start must not open a fetch inside the rate-limit window");
  await app.close();
});

test("a later successful fetch clears the rate-limit reason and admits", async () => {
  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  enqueueIssue(issue.id);
  const counter = { fetches: 0 };
  setBlockerFailureBackoffForTests(0);
  setLinearBlockerFetcherForTests(await rateLimitedFetcher(0, counter));
  assert.equal(await admitNext(), null);
  assert.match(waitReason(issue.id) ?? "", /^Linear rate limited/);

  setLinearBlockerFetcherForTests(async (ids) => new Map(ids.map((id) => [id, []])));
  assert.equal((await admitNext())?.issueId, issue.id);
});

test("a missing LINEAR_API_KEY parks with its own reason", async () => {
  // A real Linear UUID: malformed ids never reach the default fetcher, so they never need a key.
  const issue = seedIssue({ source: "linear", externalId: "7a2e7533-65f8-4752-a903-d419f47b2093" });
  enqueueIssue(issue.id);
  const originalKey = process.env.LINEAR_API_KEY;
  delete process.env.LINEAR_API_KEY;
  try {
    assert.equal(await admitNext(), null);
  } finally {
    if (originalKey !== undefined) process.env.LINEAR_API_KEY = originalKey;
  }
  assert.equal(waitReason(issue.id), "LINEAR_API_KEY not set — dependency state unavailable");
  assert.equal(getQueuedEntryForIssue(issue.id)?.state, "queued");
});

test("a non-rate-limit HTTP error is named by status, not as a rate limit", async () => {
  const { LinearHttpError } = await import("../adapters/linear-graphql.js");
  const issue = seedIssue({ source: "linear", externalId: "lin-a" });
  enqueueIssue(issue.id);
  setLinearBlockerFetcherForTests(async () => {
    throw new LinearHttpError({
      status: 500,
      operation: "fetchLinearBlockers",
      rateLimit: {},
      bodySnippet: "boom",
      retryAfterMs: null,
    });
  });
  assert.equal(await admitNext(), null);
  assert.equal(
    waitReason(issue.id),
    "Linear HTTP 500 — dependency state unavailable, retrying automatically"
  );
});

// 2026-12-17: a queued Linear-sourced issue with externalId "test" made Linear reject the whole
// batched blocker query ("Argument Validation Error" at `issues`), so every Linear-sourced entry
// waited on "Linear fetch failed — dependency state unavailable" instead of its real blocker.
test("a malformed Linear external id cannot fail the batch: other entries still read their blockers", async () => {
  const blockerId = "15e60ab5-2684-4275-a0d9-fbff2047891c";
  const dependentId = "16fbd6c6-dc7c-43dc-a290-b254575804a7";
  const requests: StubRequest[] = [];
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.LINEAR_API_KEY;
  process.env.LINEAR_API_KEY = "lin_test";
  // Like Linear: one non-UUID in the id filter rejects the whole request.
  globalThis.fetch = (async (_url: unknown, init: { body?: string }) => {
    const req = JSON.parse(init.body ?? "{}") as StubRequest;
    requests.push(req);
    const ids = (req.variables.ids ?? []) as string[];
    const body = ids.some((id) => !isLinearIssueUuid(id))
      ? { errors: [{ message: "Argument Validation Error", path: ["issues"], extensions: { code: "INVALID_INPUT" } }] }
      : {
          data: {
            issues: {
              nodes: ids.map((id) => ({
                id,
                inverseRelations: lastPageOf(
                  id === dependentId
                    ? [{ type: "blocks", issue: { id: blockerId, identifier: "NOT-1171", state: { name: "Todo", type: "unstarted" } } }]
                    : []
                ),
              })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;

  try {
    const bad = seedIssue({ source: "linear", externalId: "test" });
    const upstream = seedIssue({ source: "linear", externalId: blockerId });
    const dependent = seedIssue({ source: "linear", externalId: dependentId });
    const snapshot = await blockersFor([bad, upstream, dependent]);
    assert.ok(requests.length >= 1);
    for (const req of requests) {
      assert.ok(!((req.variables.ids ?? []) as string[]).includes("test"), "malformed id is never sent");
    }
    assert.equal(snapshot.has("test"), false, "the malformed id stays unknown, not unblocked");
    assert.deepEqual(snapshot.get(blockerId), []);
    assert.deepEqual(snapshot.get(dependentId)?.map((b) => b.identifier), ["NOT-1171"]);

    // A batch holding only malformed ids makes no request at all.
    clearBlockerCacheForTests();
    requests.length = 0;
    assert.equal((await blockersFor([bad])).size, 0);
    assert.equal(requests.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = originalKey;
  }
});

test("NOT-1952: a failing/hanging second source leaves Linear verdicts and backoff untouched, sources queried in parallel", async () => {
  const { registerTicketSource, unregisterTicketSource } = await import(
    "../ticket-sources/registry.js"
  );
  const { TicketSourceError } = await import("../ticket-sources/types.js");
  const { blockerSnapshotFor, blockerSnapshotKey, blockerUnavailableReason, blockerUnavailableReasonForSource, blockersForIssue, cachedBlockersFor } =
    await import("./dependencies.js");

  let fakeMode: "reject" | "hang" | "blocked" = "reject";
  let fakeCalls = 0;
  registerTicketSource({
    kind: "fake-tracker",
    displayName: "FakeTracker",
    link: () => ({ branchName: null, closingLine: null }),
    blockers: async (ids) => {
      fakeCalls++;
      if (fakeMode === "hang") return new Promise<never>(() => {});
      if (fakeMode === "blocked")
        return new Map(
          ids.map((id) => [
            id,
            [
              {
                id: "fake-blocker-1952",
                identifier: "FAKE-1952",
                stateName: "In Progress",
                stateType: "started",
                sourceKind: "fake-tracker",
              },
            ],
          ])
        );
      throw new TicketSourceError({
        kind: "fake-tracker",
        code: "unavailable",
        message: "FakeTracker unreachable",
      });
    },
  });

  let linearHang = false;
  let linearOmitId: string | null = null;
  let linearCalls = 0;
  setLinearBlockerFetcherForTests(async (ids) => {
    linearCalls++;
    if (linearHang) return new Promise<never>(() => {});
    return new Map(ids.filter((id) => id !== linearOmitId).map((id) => [id, []]));
  });

  try {
    const linear = seedIssue({ source: "linear", externalId: "lin-1952", title: "Linear verdict" });
    // A stored source value outside the product enum, inserted the way a
    // future tracker would arrive: the row carries it, the registry owns it.
    const fakeSeed = seedIssue({ source: "linear", externalId: "fake-1952", title: "Fake source" });
    getDb().prepare("UPDATE issues SET source = 'fake-tracker' WHERE id = ?").run(fakeSeed.id);
    const fake = getIssue(fakeSeed.id)!;
    assert.equal(fake.source, "fake-tracker");

    // Baseline: the Linear verdict with no second source anywhere near.
    const baseline = await blockerSnapshotFor([linear]);
    assert.deepEqual(baseline.get("lin-1952"), []);
    assert.equal(linearCalls, 1);

    // The second source rejects: Linear's verdict is byte-for-byte the
    // baseline, and the fake source's ids stay unknown (fail closed).
    const mixed = await blockerSnapshotFor([fake, linear]);
    assert.deepEqual(mixed.get("lin-1952"), baseline.get("lin-1952"), "Linear verdict unchanged while the fake source is down");
    assert.equal(mixed.has("fake-1952"), false, "the failing source's ids are unknown, not unblocked");

    // At the admission boundary the fake issue parks fail-closed with a
    // reason naming its own source, while the Linear issue admits.
    setCapacityPolicyForTests(() => 2);
    enqueueIssue(linear.id);
    enqueueIssue(fake.id);
    assert.equal((await admitNext())?.issueId, linear.id);
    assert.equal(getQueuedEntryForIssue(fake.id)?.state, "queued", "the fake issue parks, never dequeues");
    assert.match(waitReason(fake.id) ?? "", /^FakeTracker fetch failed — dependency state unavailable/);
    assert.equal(getIssue(fake.id)!.status, "ready");

    // The fake outage must not have put the Linear fetcher into backoff:
    // with the cache lapsed, the next Linear-only read fetches again.
    setBlockerCacheTtlForTests(0);
    const before = linearCalls;
    const after = await blockerSnapshotFor([linear]);
    assert.equal(linearCalls, before + 1, "Linear is fetched again, not skipped by its own backoff");
    assert.deepEqual(after.get("lin-1952"), []);

    // Same external ID under both sources: one source's verdict must never
    // be read as the other's. With the fake source rejecting, its shared-ID
    // issue parks fail-closed while Linear's [] admits.
    setBlockerCacheTtlForTests(60_000);
    const seedFakeShared = (externalId: string, title: string) => {
      const seed = seedIssue({ source: "linear", externalId, title });
      getDb().prepare("UPDATE issues SET source = 'fake-tracker' WHERE id = ?").run(seed.id);
      return getIssue(seed.id)!;
    };
    const linearShared = seedIssue({
      source: "linear",
      externalId: "shared-1952",
      title: "Linear shared",
    });
    const fakeShared = seedFakeShared("shared-1952", "Fake shared");
    clearBlockerCacheForTests();
    fakeMode = "reject";
    const collision = await blockerSnapshotFor([fakeShared, linearShared]);
    enqueueIssue(fakeShared.id);
    enqueueIssue(linearShared.id);
    assert.equal(
      (await admitNext())?.issueId,
      linearShared.id,
      "only the Linear shared-ID issue admits while the fake source is down"
    );
    assert.equal(getQueuedEntryForIssue(fakeShared.id)?.state, "queued");
    assert.match(waitReason(fakeShared.id) ?? "", /^FakeTracker fetch failed — dependency state unavailable/);
    assert.deepEqual(blockersForIssue(collision, linearShared), [], "Linear's verdict for the shared ID");
    assert.equal(
      blockersForIssue(collision, fakeShared),
      undefined,
      "the failing source's shared ID is unknown, not Linear's []"
    );
    // An unscoped cache peek must never guess which source answered:
    // Linear's cached [] for the shared ID is not the fake source's verdict.
    assert.equal(
      cachedBlockersFor("shared-1952"),
      null,
      "unscoped cache peek never attributes one source's cached verdict to another"
    );
    // A bare entry in a snapshot that also carries source-keyed entries
    // must never answer for a different source.
    const mixedSnapshot: Parameters<typeof blockersForIssue>[0] = new Map([
      ["shared-1952", []],
      [blockerSnapshotKey("linear", "shared-1952"), []],
    ]);
    assert.deepEqual(
      blockersForIssue(mixedSnapshot, linearShared),
      [],
      "Linear reads its own source-keyed verdict"
    );
    assert.equal(
      blockersForIssue(mixedSnapshot, fakeShared),
      undefined,
      "the bare entry never answers for the fake source when source-keyed entries exist"
    );

    // Both succeed with different verdicts for the shared ID: neither
    // overwrites the other in the snapshot or the per-source cache.
    const linearSharedB = seedIssue({
      source: "linear",
      externalId: "shared-1952",
      title: "Linear shared B",
    });
    const fakeSharedB = seedFakeShared("shared-1952", "Fake shared B");
    clearBlockerCacheForTests();
    fakeMode = "blocked";
    enqueueIssue(fakeSharedB.id);
    enqueueIssue(linearSharedB.id);
    assert.equal(
      (await admitNext())?.issueId,
      linearSharedB.id,
      "the fake source's blocked verdict is not overwritten by Linear's []"
    );
    assert.equal(waitReason(fakeSharedB.id), "Blocked by FAKE-1952");
    assert.deepEqual(cachedBlockersFor("shared-1952", "linear"), []);
    assert.deepEqual(
      cachedBlockersFor("shared-1952", "fake-tracker")?.map((b) => b.identifier),
      ["FAKE-1952"]
    );

    // Unknown Linear ID while FakeTracker is down: the Linear issue parks
    // with the bare constant, never FakeTracker's reason.
    const linearUnknown = seedIssue({
      source: "linear",
      externalId: "lin-unknown-1952",
      title: "Linear unknown",
    });
    clearBlockerCacheForTests();
    fakeMode = "reject";
    linearOmitId = "lin-unknown-1952";
    enqueueIssue(linearUnknown.id);
    assert.equal(await admitNext(), null, "fake issues park and the unknown Linear ID parks");
    assert.equal(waitReason(linearUnknown.id), "dependency state unavailable");
    // The unscoped reason must not surface FakeTracker's recorded outage
    // either: with no source named there is no failure to attribute.
    assert.equal(
      blockerUnavailableReason(),
      "dependency state unavailable",
      "unscoped unavailable reason never names another source's failure"
    );
    linearOmitId = null;

    // Parallel budget: both sources hang until the fetch timeout; one
    // snapshot for both resolves within a single timeout window (250ms
    // budget + 250ms grace), not two sequential windows.
    clearBlockerCacheForTests();
    fakeMode = "hang";
    linearHang = true;
    setBlockerFetchTimeoutForTests(250);
    const fakeCallsBefore = fakeCalls;
    const startedAt = Date.now();
    const hung = await blockerSnapshotFor([fake, linear]);
    const elapsed = Date.now() - startedAt;
    assert.ok(fakeCalls > fakeCallsBefore, "the hanging source was actually queried");
    assert.equal(hung.size, 0, "both timed-out sources stay unknown");
    assert.ok(elapsed < 800, `both sources resolve within one timeout window, took ${elapsed}ms`);
    assert.match(blockerUnavailableReasonForSource("fake-tracker") ?? "", /^FakeTracker timed out/);
    assert.match(blockerUnavailableReasonForSource("linear") ?? "", /^Linear timed out/);
  } finally {
    unregisterTicketSource("fake-tracker");
    linearHang = false;
    setBlockerFetchTimeoutForTests(null);
    resetDependenciesForTests();
  }
});
