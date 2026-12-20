// NOT-1256: the one-shot Ember Dev seed (migrate()) — follows the db/*-migration.test.ts
// pattern. Only the stable profile id satisfies the seed: an operator's custom row named
// "Ember Dev" on the Ember model must not suppress it, the seeded row matches Claude Dev's
// permissions, Muse Dev stays the default developer, and an operator delete is final.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-ember-seed-migrate-"));

const { migrate, getDb, EMBER_DEV_SEED_FLAG } = await import("./index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_EMBER_DEV_ID, MUSE_CODE_EMBER_MODEL } = await import(
  "@agent-dealer/shared"
);
const { getAgent, listAgents } = await import("../repository/agents.js");

test("Ember Dev seeds by stable id despite a colliding custom row, keeps Muse Dev default, and stays deleted", () => {
  migrate();
  const db = getDb();
  // Simulate an upgrade where an operator already has their own "Ember Dev" row.
  db.prepare("DELETE FROM agents WHERE id = ?").run(BUILTIN_AGENT_EMBER_DEV_ID);
  db.prepare("DELETE FROM intake_settings WHERE key = ?").run(EMBER_DEV_SEED_FLAG);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO agents (id, name, runtime, default_model, permission_policy_json, is_builtin, created_at, updated_at)
     VALUES ('custom-ember', 'Ember Dev', 'claude_code', ?, '{"bogus":true}', 0, ?, ?)`
  ).run(MUSE_CODE_EMBER_MODEL, now, now);

  migrate();
  const ember = getAgent(BUILTIN_AGENT_EMBER_DEV_ID);
  assert.ok(ember, "stable Ember Dev seeded despite a pre-existing custom 'Ember Dev' row");
  assert.equal(ember.name, "Ember Dev");
  assert.equal(ember.runtime, "claude_code");
  assert.equal(ember.defaultModel, MUSE_CODE_EMBER_MODEL);
  assert.equal(ember.permissionPolicyJson, getAgent(BUILTIN_AGENT_CLAUDE_ID)!.permissionPolicyJson);
  assert.equal(getAgent("custom-ember")?.permissionPolicyJson, '{"bogus":true}', "custom row untouched");
  const defaultAgent = db
    .prepare("SELECT value_json FROM intake_settings WHERE key = 'linear.defaultAgentId'")
    .get() as { value_json: string };
  assert.notEqual(JSON.parse(defaultAgent.value_json), BUILTIN_AGENT_EMBER_DEV_ID, "Muse Dev stays default");

  db.prepare("DELETE FROM agents WHERE id IN (?, 'custom-ember')").run(BUILTIN_AGENT_EMBER_DEV_ID);
  migrate();
  assert.equal(getAgent(BUILTIN_AGENT_EMBER_DEV_ID), null, "an operator delete is final");
  assert.ok(!listAgents().some((a) => a.name === "Ember Dev"));
});
