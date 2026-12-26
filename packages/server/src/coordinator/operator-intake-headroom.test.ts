// packages/server/src/coordinator/operator-intake-headroom.test.ts
//
// NOT-1562: before Dealer files a Linear follow-up, it keeps >=20 slots free
// under the Free-plan cap (250) by archiving the oldest completed/canceled
// issues closed >3 days ago; on USAGE_LIMIT_EXCEEDED it archives once more and
// retries the create exactly once. All Linear traffic is faked in memory —
// no network calls.

import { test, before, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-headroom-"));
delete process.env.AGENT_DEALER_LINEAR_ISSUE_CAP;
delete process.env.AGENT_DEALER_LINEAR_MIN_FREE;
delete process.env.AGENT_DEALER_LINEAR_ARCHIVE_MIN_AGE_DAYS;

const { createLinearChild, realOperatorIntake } = await import("./operator-intake.js");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { migrate } = await import("../db/index.js");

// The realOperatorIntake.file tests below persist Dealer issues.
before(() => migrate());

const NOW = Date.parse("2026-12-26T12:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

interface FakeIssue {
  id: string;
  identifier: string;
  stateType: string;
  stateName: string;
  completedAt: string | null;
  canceledAt: string | null;
  archivedAt: string | null;
  children: FakeIssue[];
}

let seq = 0;
function fakeIssue(
  identifier: string,
  stateType: string,
  closedDaysAgo: number | null,
  extra: Partial<FakeIssue> = {},
  nowMs: number = NOW
): FakeIssue {
  const closed = closedDaysAgo == null ? null : iso(nowMs - closedDaysAgo * DAY);
  return {
    id: `issue-${++seq}-${identifier}`,
    identifier,
    stateType,
    stateName: stateType,
    completedAt: stateType === "completed" ? closed : null,
    canceledAt: stateType === "canceled" ? closed : null,
    archivedAt: null,
    children: [],
    ...extra,
  };
}

function toNode(i: FakeIssue) {
  return {
    id: i.id,
    identifier: i.identifier,
    archivedAt: i.archivedAt,
    completedAt: i.completedAt,
    canceledAt: i.canceledAt,
    state: { name: i.stateName, type: i.stateType },
    children: { nodes: i.children.map((c) => ({ id: c.id, archivedAt: c.archivedAt })) },
  };
}

interface FakeLinearOpts {
  issues: FakeIssue[];
  /** How many of the first issueCreate calls answer USAGE_LIMIT_EXCEEDED. */
  createFailures?: number;
  /** Issue ids whose state flips to open when re-read for archiving. */
  flipOnReread?: Set<string>;
}

function makeFakeLinear(opts: FakeLinearOpts) {
  const archiveCalls: string[] = [];
  let createCalls = 0;
  const flipped = new Set<string>();
  const byId = (id: string) => opts.issues.find((i) => i.id === id);

  const graphql = async ({ operation, variables }: { operation: string; variables?: Record<string, unknown> }) => {
    switch (operation) {
      case "linearHeadroomIssues": {
        const unarchived = opts.issues.filter((i) => !i.archivedAt);
        const first = Number(variables?.first ?? 100);
        const offset = variables?.after ? Number(variables.after) : 0;
        const page = unarchived.slice(offset, offset + first);
        return {
          issues: {
            nodes: page.map(toNode),
            pageInfo: {
              hasNextPage: offset + first < unarchived.length,
              endCursor: String(offset + first),
            },
          },
        };
      }
      case "linearHeadroomIssue": {
        const issue = byId(String(variables?.id));
        if (!issue) return { issue: null };
        if (opts.flipOnReread?.has(issue.id) && !flipped.has(issue.id)) {
          flipped.add(issue.id);
          issue.stateType = "started";
          issue.stateName = "started";
          issue.completedAt = null;
        }
        return { issue: toNode(issue) };
      }
      case "linearHeadroomArchive": {
        const issue = byId(String(variables?.id));
        if (!issue) throw new Error("archive: unknown issue");
        issue.archivedAt = iso(NOW);
        archiveCalls.push(issue.identifier);
        return { issueArchive: { success: true, issue: { id: issue.id, identifier: issue.identifier } } };
      }
      case "operatorFollowUpLookup":
        return { issue: null };
      case "operatorFollowUpParent":
        return { issue: { id: "parent-uuid", identifier: "NOT-1", team: { id: "team-1" } } };
      case "operatorFollowUpCreate": {
        createCalls += 1;
        if (createCalls <= (opts.createFailures ?? 0)) {
          // Mirrors linearGraphqlRequest surfacing a GraphQL error body.
          throw new Error(
            JSON.stringify([
              { message: "USAGE_LIMIT_EXCEEDED: workspace issue limit reached", extensions: { code: "USAGE_LIMIT_EXCEEDED" } },
            ])
          );
        }
        const input = variables?.input as { id: string };
        const created = fakeIssue("NOT-999", "unstarted", null, { id: input.id });
        opts.issues.push(created);
        return {
          issueCreate: {
            success: true,
            issue: { id: created.id, identifier: created.identifier, url: "https://linear.app/x/NOT-999", parent: { identifier: "NOT-1" } },
          },
        };
      }
      default:
        throw new Error(`unexpected Linear operation in fake: ${operation}`);
    }
  };

  return { graphql, archiveCalls, createCalls: () => createCalls };
}

function req(idempotencyKey: string) {
  return {
    parent: {
      id: "dealer-parent",
      title: "Parent",
      externalId: "parent-uuid",
      externalLabel: "NOT-1",
      externalUrl: "https://linear.app/x/NOT-1",
      source: "linear",
    },
    findingKey: "polish",
    proposal: { title: "Polish thing", description: "", acceptanceCriteria: "- [ ] done" },
    evidence: "evidence",
    kind: "follow_up" as const,
    idempotencyKey,
  } as never;
}

/** 245 unarchived: 30 completed 4–10d ago (NOT-101 oldest), 10 completed 1d ago, 20 open, 185 recent filler. */
function crowdedIssues(nowMs: number = NOW): { issues: FakeIssue[]; oldIdentifiers: string[]; recentIdentifiers: string[]; openIdentifiers: string[] } {
  const issues: FakeIssue[] = [];
  const oldIdentifiers: string[] = [];
  for (let i = 0; i < 30; i++) {
    const identifier = `NOT-${101 + i}`;
    oldIdentifiers.push(identifier);
    issues.push(fakeIssue(identifier, "completed", 10 - i * 0.2, {}, nowMs));
  }
  const recentIdentifiers: string[] = [];
  for (let i = 0; i < 10; i++) {
    const identifier = `NOT-${201 + i}`;
    recentIdentifiers.push(identifier);
    issues.push(fakeIssue(identifier, "completed", 1, {}, nowMs));
  }
  const openIdentifiers: string[] = [];
  for (let i = 0; i < 20; i++) {
    const identifier = `NOT-${301 + i}`;
    openIdentifiers.push(identifier);
    issues.push(fakeIssue(identifier, i % 2 ? "started" : "backlog", null, {}, nowMs));
  }
  for (let i = 0; i < 185; i++) {
    issues.push(fakeIssue(`NOT-${1001 + i}`, "completed", 1, {}, nowMs));
  }
  assert.equal(issues.length, 245);
  return { issues, oldIdentifiers, recentIdentifiers, openIdentifiers };
}

const childKey = (n: number) => `00000000-0000-4000-8000-00000000010${n}`;

test("NOT-1562 headroom: at 245/250, archives exactly 15 oldest >3-day completed issues, then creates once", async () => {
  const { issues, oldIdentifiers, recentIdentifiers, openIdentifiers } = crowdedIssues();
  const fake = makeFakeLinear({ issues });
  const logs: string[] = [];
  const child = await createLinearChild(req(childKey(1)), {
    graphql: fake.graphql as never,
    nowMs: NOW,
    log: (l) => logs.push(l),
  });
  assert.equal(child.identifier, "NOT-999");
  assert.equal(fake.createCalls(), 1);
  assert.deepEqual(fake.archiveCalls, oldIdentifiers.slice(0, 15), "oldest-closed first, exactly 15");
  for (const id of [...recentIdentifiers, ...openIdentifiers]) {
    assert.ok(!fake.archiveCalls.includes(id), `${id} must never be archived`);
  }
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /countBefore=245/);
  assert.match(logs[0]!, /countAfter=230/);
  assert.match(logs[0]!, /cap=250/);
  assert.match(logs[0]!, /archived=15/);
  assert.match(logs[0]!, new RegExp(oldIdentifiers[0]!));
});

test("NOT-1562 no-op: at 200/250 nothing is archived and the create happens once", async () => {
  const issues: FakeIssue[] = [];
  for (let i = 0; i < 200; i++) issues.push(fakeIssue(`NOT-${2000 + i}`, "completed", 1));
  const fake = makeFakeLinear({ issues });
  const logs: string[] = [];
  const child = await createLinearChild(req(childKey(2)), {
    graphql: fake.graphql as never,
    nowMs: NOW,
    log: (l) => logs.push(l),
  });
  assert.equal(child.identifier, "NOT-999");
  assert.equal(fake.createCalls(), 1);
  assert.deepEqual(fake.archiveCalls, []);
  assert.match(logs[0]!, /countBefore=200/);
});

test("NOT-1562 retry: USAGE_LIMIT_EXCEEDED triggers one more archive pass and one retry, then succeeds", async () => {
  const { issues, oldIdentifiers } = crowdedIssues();
  const fake = makeFakeLinear({ issues, createFailures: 1 });
  const logs: string[] = [];
  const child = await createLinearChild(req(childKey(3)), {
    graphql: fake.graphql as never,
    nowMs: NOW,
    log: (l) => logs.push(l),
  });
  assert.equal(child.identifier, "NOT-999", "filed with no escalation — the create eventually succeeded");
  assert.equal(fake.createCalls(), 2, "exactly one retry");
  assert.deepEqual(fake.archiveCalls, oldIdentifiers.slice(0, 15));
  assert.equal(logs.length, 2, "one journal line per archive pass");
  assert.match(logs[1]!, /countBefore=230/);
});

test("NOT-1562 retry exhausted: two USAGE_LIMIT_EXCEEDED answers stop after one retry and throw with count/cap/archived", async () => {
  const { issues, oldIdentifiers } = crowdedIssues();
  const fake = makeFakeLinear({ issues, createFailures: 99 });
  let caught: unknown;
  try {
    await createLinearChild(req(childKey(4)), {
      graphql: fake.graphql as never,
      nowMs: NOW,
      log: () => {},
    });
  } catch (err) {
    caught = err;
  }
  assert.equal(fake.createCalls(), 2, "exactly one retry (2 issueCreate calls in total)");
  assert.deepEqual(fake.archiveCalls, oldIdentifiers.slice(0, 15));
  // operator-round.ts turns this error into `could not file the follow-up for <fp>: <err>`.
  const escalation = `could not file the follow-up for polish: ${String(caught)}`;
  assert.match(escalation, /USAGE_LIMIT_EXCEEDED/);
  assert.match(escalation, /count=230/);
  assert.match(escalation, /cap=250/);
  assert.match(escalation, /archived=15/);
});

test("NOT-1562 safety: candidates with an unarchived child or a changed state on re-read are skipped", async () => {
  const issues: FakeIssue[] = [];
  const child = fakeIssue("NOT-90", "started", null);
  const withChild = fakeIssue("NOT-10", "completed", 10, { children: [child] });
  const flips = fakeIssue("NOT-11", "completed", 9);
  issues.push(withChild, flips, child);
  const normal: string[] = [];
  for (let i = 0; i < 25; i++) {
    const identifier = `NOT-${12 + i}`;
    normal.push(identifier);
    issues.push(fakeIssue(identifier, "completed", 8 - i * 0.1));
  }
  for (let i = 0; i < 20; i++) issues.push(fakeIssue(`NOT-${301 + i}`, "backlog", null));
  const filler = 245 - issues.length;
  for (let i = 0; i < filler; i++) issues.push(fakeIssue(`NOT-${3000 + i}`, "canceled", 1));
  assert.equal(issues.length, 245);

  const fake = makeFakeLinear({ issues: [...issues], flipOnReread: new Set([flips.id]) });
  const result = await createLinearChild(req(childKey(5)), {
    graphql: fake.graphql as never,
    nowMs: NOW,
    log: () => {},
  });
  assert.equal(result.identifier, "NOT-999");
  assert.ok(!fake.archiveCalls.includes("NOT-10"), "parent with unarchived child is skipped");
  assert.ok(!fake.archiveCalls.includes("NOT-11"), "state changed to open on re-read is skipped");
  assert.ok(!fake.archiveCalls.includes("NOT-90"), "open child is never archived");
  assert.equal(withChild.archivedAt, null);
  assert.equal(flips.archivedAt, null);
  assert.deepEqual(fake.archiveCalls, normal.slice(0, 15), "next oldest eligible issues fill the slots");
});

// --- Public-surface tests (NOT-1562 red-first) ---------------------------------
// These drive the pre-existing public entry point, realOperatorIntake.file,
// with a fake global fetch (the worker-loop.test.ts pattern), so on the base
// v1.10.3 they fail on the real defect — 0 archive calls / 1 issueCreate —
// rather than on a missing export. Issue ages are relative to the real clock
// because file() reads Date.now() internally instead of an injected nowMs.

function makeFakeFetchLinear(opts: { issues: FakeIssue[]; createFailures?: number }) {
  const archiveCalls: string[] = [];
  let createCalls = 0;
  const byId = (id: string) => opts.issues.find((i) => i.id === id);
  const fetchFn = async (_url: unknown, init?: { body?: unknown }) => {
    const { query, variables } = JSON.parse(String(init?.body ?? "{}")) as {
      query: string;
      variables?: Record<string, unknown>;
    };
    const reply = (data: unknown) => Response.json({ data });
    if (query.includes("HeadroomIssues")) {
      const unarchived = opts.issues.filter((i) => !i.archivedAt);
      const first = Number(variables?.first ?? 100);
      const offset = variables?.after ? Number(variables.after) : 0;
      const page = unarchived.slice(offset, offset + first);
      return reply({
        issues: {
          nodes: page.map(toNode),
          pageInfo: { hasNextPage: offset + first < unarchived.length, endCursor: String(offset + first) },
        },
      });
    }
    if (query.includes("HeadroomIssue(")) {
      const issue = byId(String(variables?.id));
      return reply({ issue: issue ? toNode(issue) : null });
    }
    if (query.includes("issueArchive")) {
      const issue = byId(String(variables?.id));
      if (!issue) throw new Error("archive: unknown issue");
      issue.archivedAt = iso(Date.now());
      archiveCalls.push(issue.identifier);
      return reply({ issueArchive: { success: true, issue: { id: issue.id, identifier: issue.identifier } } });
    }
    if (query.includes("query Existing")) return reply({ issue: null });
    if (query.includes("query Parent")) {
      return reply({ issue: { id: "parent-uuid", identifier: "NOT-1", team: { id: "team-1" } } });
    }
    if (query.includes("issueCreate")) {
      createCalls += 1;
      if (createCalls <= (opts.createFailures ?? 0)) {
        return Response.json({
          errors: [
            { message: "USAGE_LIMIT_EXCEEDED: workspace issue limit reached", extensions: { code: "USAGE_LIMIT_EXCEEDED" } },
          ],
        });
      }
      const input = variables?.input as { id: string };
      const created = fakeIssue("NOT-999", "unstarted", null, { id: input.id }, Date.now());
      opts.issues.push(created);
      return reply({
        issueCreate: {
          success: true,
          issue: { id: created.id, identifier: created.identifier, url: "https://linear.app/x/NOT-999", parent: { identifier: "NOT-1" } },
        },
      });
    }
    if (query.includes("issueUpdate")) return reply({ issueUpdate: { success: true } });
    throw new Error(`unexpected Linear query in fake fetch: ${query.slice(0, 120)}`);
  };
  return { fetchFn, archiveCalls, createCalls: () => createCalls };
}

function installFakeFetch(t: TestContext, fetchFn: unknown) {
  t.mock.method(globalThis, "fetch", fetchFn as never);
  const oldKey = process.env.LINEAR_API_KEY;
  process.env.LINEAR_API_KEY = "test";
  t.after(() => {
    if (oldKey === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = oldKey;
  });
}

function linearParentIssue() {
  return createIssue({
    title: "Parent",
    acceptanceCriteria: "- [ ] done",
    repo: "acme/app",
    developerAgentId: "00000000-0000-4000-a000-000000000001",
    reviewerAgentId: "00000000-0000-4000-a000-000000000002",
    baseBranch: "main",
    maxReviewRounds: 1,
    maxInfraAttempts: 3,
    autoMerge: true,
    source: "linear",
    externalId: "parent-uuid",
    externalLabel: "NOT-1",
    externalUrl: "https://linear.app/x/NOT-1",
  });
}

function fileReq(parent: ReturnType<typeof linearParentIssue>) {
  return {
    parent,
    findingKey: "polish",
    proposal: { title: "Polish thing", description: "", acceptanceCriteria: "- [ ] done" },
    evidence: "evidence",
    kind: "follow_up" as const,
    idempotencyKey: crypto.randomUUID(),
  };
}

test("NOT-1562 headroom via realOperatorIntake.file: at 245/250 archives 15 oldest >3-day issues, then creates once", async (t) => {
  const { issues, oldIdentifiers, recentIdentifiers, openIdentifiers } = crowdedIssues(Date.now());
  const fake = makeFakeFetchLinear({ issues });
  installFakeFetch(t as never, fake.fetchFn);
  const parent = linearParentIssue();
  const { issueId } = await realOperatorIntake.file(fileReq(parent) as never);
  assert.equal(fake.createCalls(), 1, "issueCreate called exactly once");
  assert.deepEqual(fake.archiveCalls, oldIdentifiers.slice(0, 15), "oldest-closed first, exactly 15");
  for (const id of [...recentIdentifiers, ...openIdentifiers]) {
    assert.ok(!fake.archiveCalls.includes(id), `${id} must never be archived`);
  }
  assert.equal(getIssue(issueId)?.externalLabel, "NOT-999", "Dealer child imported from the created Linear issue");
});

test("NOT-1562 retry via realOperatorIntake.file: USAGE_LIMIT_EXCEEDED archives once more and retries the create exactly once", async (t) => {
  const { issues, oldIdentifiers } = crowdedIssues(Date.now());
  const fake = makeFakeFetchLinear({ issues, createFailures: 1 });
  installFakeFetch(t as never, fake.fetchFn);
  const parent = linearParentIssue();
  let result: { issueId: string } | undefined;
  let caught: unknown;
  try {
    result = await realOperatorIntake.file(fileReq(parent) as never);
  } catch (err) {
    caught = err;
  }
  // Archive assertions first: on the defect these fail (0 archives, 1 create)
  // before any success/no-escalation assertion is reached.
  assert.deepEqual(fake.archiveCalls, oldIdentifiers.slice(0, 15), "one archive pass before the first create");
  assert.equal(fake.createCalls(), 2, "exactly one retry (2 issueCreate calls in total)");
  assert.equal(caught, undefined, "filed with no escalation — the create eventually succeeded");
  assert.equal(getIssue(result!.issueId)?.externalLabel, "NOT-999");
});
