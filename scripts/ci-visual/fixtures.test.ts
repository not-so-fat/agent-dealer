// NOT-490: the active pre-decision fixture applies cleanly to the real schema and
// leaves the shape recovery and the worker loop never touch.
// NOT-1167: the two stale-base hold fixtures apply cleanly and store exactly
// the server-shaped open policy_escalation (Sync base when budget remains;
// retry/close only, pointing at the manual sync, when it is spent).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  activeReviewingFixture,
  staleBaseBudgetSpentFixture,
  staleBaseSyncAvailableFixture,
  type SqlStatement,
} from "./fixtures.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("activeReviewingFixture opens one workflow instance and moves the issue to reviewing", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(join(root, "packages/server/src/db/schema.sql"), "utf8"));
  db.exec(`INSERT INTO agents (id, name, runtime, created_at, updated_at) VALUES ('a', 'a', 'claude_local', 'n', 'n')`);
  db.prepare(
    `INSERT INTO issues (id, source, title, repo, base_branch, status, current_owner, developer_agent_id, reviewer_agent_id, created_at, updated_at)
     VALUES ('i1', 'manual', 't', 'github.com/o/r', 'main', 'ready', 'human', 'a', 'a', 'n', 'n')`
  ).run();
  for (const { sql, params } of activeReviewingFixture("i1", "w1", "2026-10-14T00:00:00.000Z")) {
    db.prepare(sql).run(...params);
  }
  const issue = db.prepare("SELECT status, current_owner, current_round FROM issues WHERE id = 'i1'").get() as Record<string, unknown>;
  assert.deepEqual({ ...issue }, { status: "reviewing", current_owner: "reviewer", current_round: 1 });
  const instances = db.prepare("SELECT id, completed_at FROM workflow_instances WHERE issue_id = 'i1'").all();
  assert.deepEqual(instances.map((r) => ({ ...r })), [{ id: "w1", completed_at: null }]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM work_items").get() as { n: number }).n, 0);
});

function staleBaseDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync(join(root, "packages/server/src/db/schema.sql"), "utf8"));
  db.exec(`INSERT INTO agents (id, name, runtime, created_at, updated_at) VALUES ('a', 'a', 'claude_local', 'n', 'n')`);
  db.prepare(
    `INSERT INTO issues (id, source, title, repo, base_branch, status, current_owner, developer_agent_id, reviewer_agent_id, created_at, updated_at)
     VALUES ('i1', 'manual', 't', 'github.com/o/r', 'main', 'ready', 'human', 'a', 'a', 'n', 'n')`
  ).run();
  return db;
}

function assertStaleBaseHold(db: DatabaseSync, fixture: SqlStatement[], expectedChoices: string[], spent: boolean) {
  for (const { sql, params } of fixture) {
    db.prepare(sql).run(...params);
  }
  const issue = db.prepare("SELECT status, current_owner, current_round, current_intent FROM issues WHERE id = 'i1'").get() as Record<string, unknown>;
  assert.equal(issue.status, "needs_human");
  assert.equal(issue.current_owner, "human");
  assert.equal(issue.current_round, 1);
  assert.match(String(issue.current_intent), /\(stale base\)/);
  const instances = db.prepare("SELECT id, completed_at FROM workflow_instances WHERE issue_id = 'i1'").all();
  assert.deepEqual(instances.map((r) => ({ ...r })), [{ id: "w1", completed_at: null }]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM work_items").get() as { n: number }).n, 0);
  const actions = db.prepare("SELECT action_type, status, reason, question, evidence_json, response_options_json FROM human_actions WHERE issue_id = 'i1'").all() as Array<Record<string, unknown>>;
  assert.equal(actions.length, 1);
  const action = actions[0]!;
  assert.equal(action.action_type, "policy_escalation");
  assert.equal(action.status, "open");
  assert.match(String(action.reason), /\(stale base\)/);
  assert.deepEqual(JSON.parse(String(action.evidence_json)), { mergeFailure: true, staleBase: true });
  const choices = (JSON.parse(String(action.response_options_json)) as Array<{ choice: string }>).map((o) => o.choice);
  assert.deepEqual(choices, expectedChoices);
  assert.ok(!choices.includes("repair"), "stale-base holds never offer a code-only repair round");
  if (spent) {
    assert.match(String(action.reason), /already used 1 of 1 post-approval base sync\(s\)/);
    assert.match(String(action.question), /manually, then retry the merge/);
  } else {
    assert.match(String(action.question), /Sync the current base into this branch/);
  }
}

test("staleBaseSyncAvailableFixture stores a needs-human hold offering Sync base, never repair", () => {
  assertStaleBaseHold(
    staleBaseDb(),
    staleBaseSyncAvailableFixture("i1", "w1", "a1", "2026-12-17T00:00:00.000Z"),
    ["sync_base", "retry_merge", "close"],
    false
  );
});

test("staleBaseBudgetSpentFixture stores a needs-human hold pointing at the manual sync", () => {
  assertStaleBaseHold(
    staleBaseDb(),
    staleBaseBudgetSpentFixture("i1", "w1", "a1", "2026-12-17T00:00:00.000Z"),
    ["retry_merge", "close"],
    true
  );
});
