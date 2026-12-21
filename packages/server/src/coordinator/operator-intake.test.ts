// packages/server/src/coordinator/operator-intake.test.ts
//
// Operator follow-ups and corrected replacements default to Ember Dev: a child of a
// Muse Code parent moves to a healthy Ember Dev; any other developer is inherited,
// and Muse stays only when Ember is absent or unhealthy.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-operator-intake-"));

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CODEX_ID, BUILTIN_AGENT_EMBER_DEV_ID } = await import(
  "@agent-dealer/shared"
);
const { createAgent, getAgent } = await import("../repository/agents.js");
const { createIssue } = await import("../repository/issues.js");
const { resolveChildDeveloperAgentId, createOperatorDealerChild } = await import("./operator-intake.js");

let museId = "";

before(() => {
  migrate();
  assert.ok(getAgent(BUILTIN_AGENT_EMBER_DEV_ID), "migrate seeds Ember Dev");
  museId = createAgent({ name: "Muse Dev", runtime: "muse_code", deckId: null } as never).id;
});

function parentWith(developerAgentId: string) {
  return createIssue({
    title: "Parent",
    description: "parent",
    acceptanceCriteria: "- [ ] done",
    repo: "github.com/example/repo",
    baseBranch: "main",
    developerAgentId,
    reviewerAgentId: BUILTIN_AGENT_CODEX_ID,
    source: "manual",
    keepDeveloper: true,
  } as never);
}

const healthy = async () => true;
const unhealthy = async () => false;

test("a Muse Dev parent's child moves to healthy Ember Dev", async () => {
  assert.equal(await resolveChildDeveloperAgentId(parentWith(museId), healthy), BUILTIN_AGENT_EMBER_DEV_ID);
});

test("Muse Dev stays only as the fallback when Ember Dev is unhealthy, absent or its health read fails", async () => {
  const parent = parentWith(museId);
  assert.equal(await resolveChildDeveloperAgentId(parent, unhealthy), museId);
  assert.equal(
    await resolveChildDeveloperAgentId(parent, async () => {
      throw new Error("probe failed");
    }),
    museId
  );
  // Absent: the real health check reads the agents table first.
  const row = getDb().prepare("SELECT * FROM agents WHERE id = ?").get(BUILTIN_AGENT_EMBER_DEV_ID) as Record<string, unknown>;
  getDb().prepare("DELETE FROM agents WHERE id = ?").run(BUILTIN_AGENT_EMBER_DEV_ID);
  try {
    assert.equal(await resolveChildDeveloperAgentId(parent), museId);
  } finally {
    const cols = Object.keys(row);
    getDb()
      .prepare(`INSERT INTO agents (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
      .run(...cols.map((c) => row[c]));
  }
});

test("an explicit non-Muse parent developer is inherited unchanged", async () => {
  let probed = false;
  const probe = async () => ((probed = true), true);
  assert.equal(await resolveChildDeveloperAgentId(parentWith(BUILTIN_AGENT_CLAUDE_ID), probe), BUILTIN_AGENT_CLAUDE_ID);
  assert.equal(
    await resolveChildDeveloperAgentId(parentWith(BUILTIN_AGENT_EMBER_DEV_ID), probe),
    BUILTIN_AGENT_EMBER_DEV_ID
  );
  assert.equal(probed, false, "no health probe for a non-Muse parent");
});

test("the created child carries the resolved developer and keeps the parent's reviewer", async () => {
  const parent = parentWith(museId);
  const developerAgentId = await resolveChildDeveloperAgentId(parent, healthy);
  const child = createOperatorDealerChild(
    {
      parent,
      findingKey: "polish",
      proposal: { title: "Rename helper", description: "Rename for clarity.", acceptanceCriteria: "- [ ] renamed" },
      evidence: "naming only",
      kind: "follow_up",
      idempotencyKey: "6f1b0a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
    } as never,
    undefined,
    developerAgentId
  );
  assert.equal(child.developerAgentId, BUILTIN_AGENT_EMBER_DEV_ID);
  assert.equal(child.reviewerAgentId, BUILTIN_AGENT_CODEX_ID);
});
