// packages/server/src/routes/agents-deck.test.ts
//
// NOT-1442: Dealer never reads Agent Deck's deck lists. Agent create/update,
// list+health, the Deck status probe and the Muse capability check all go
// through the Deck fetch seam (`fetchDeckAllowed`) — and none of them may
// request a deck-list path. The removed proxy routes answer 404.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-agents-deck-"));
process.env.AGENT_DEALER_SKIP_GITHUB_HEALTH = "1";

const { migrate, getDb } = await import("../db/index.js");
const { registerRoutes } = await import("./index.js");
const {
  setRuntimeIssuesUncachedForTests,
  clearAgentHealthCaches,
} = await import("../adapters/agent-health.js");
const {
  setMuseCapabilityProbeForTests,
  resetMuseCapabilityStateForTests,
  museCapabilityIssues,
  settleMuseCapabilityCheckForTests,
} = await import("../adapters/muse-capability.js");

migrate();

async function buildApp() {
  const app = Fastify();
  await registerRoutes(app);
  return app;
}

/** Record every Deck-bound fetch path while answering /health ok. */
function recordDeckFetches(paths: string[]) {
  return mock.method(globalThis, "fetch", async (url: string | URL) => {
    paths.push(new URL(String(url)).pathname);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
}

test("NOT-1442: agent create/update/list/health/status and Muse check never request a deck list", async () => {
  getDb().exec("DELETE FROM agents;");
  clearAgentHealthCaches();
  resetMuseCapabilityStateForTests();
  setRuntimeIssuesUncachedForTests(async () => []);
  const paths: string[] = [];
  const fetchMock = recordDeckFetches(paths);
  let probedDeckId: string | null | undefined;
  setMuseCapabilityProbeForTests(async (_version, _model, deckId) => {
    probedDeckId = deckId;
    return { status: "capable" };
  });
  try {
    const app = await buildApp();
    const deckId = randomUUID();
    const created = await app.inject({
      method: "POST",
      url: "/api/agents",
      payload: { name: "deck-op", runtime: "claude_code", deckId, deckName: "My Deck" },
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().deckId, deckId);
    assert.equal(created.json().deckName, "My Deck", "deckName stored exactly as sent");

    const newDeckId = randomUUID();
    const updated = await app.inject({
      method: "PATCH",
      url: `/api/agents/${created.json().id}`,
      payload: { deckId: newDeckId },
    });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(updated.json().deckId, newDeckId);
    assert.equal(updated.json().deckName, null, "changing deckId without deckName clears the name");

    const listed = await app.inject({ method: "GET", url: "/api/agents" });
    assert.equal(listed.statusCode, 200, listed.body);
    assert.ok(listed.json().agents.some((a: { id: string }) => a.id === created.json().id));

    const status = await app.inject({ method: "GET", url: "/api/agent-deck/status" });
    assert.equal(status.statusCode, 200, status.body);
    assert.equal(status.json().connected, true);
    for (const removed of ["deckCount", "deckAccessError", "deckAccessErrorMessage"]) {
      assert.equal(removed in status.json(), false, `${removed} removed from /api/agent-deck/status`);
    }

    // Muse capability check for a Muse agent binds that agent's own deck.
    const museDeckId = randomUUID();
    const museCreated = await app.inject({
      method: "POST",
      url: "/api/agents",
      payload: { name: "muse-op", runtime: "muse_code", deckId: museDeckId },
    });
    assert.equal(museCreated.statusCode, 201, museCreated.body);
    museCapabilityIssues("9.9.9-R1442.1", undefined, { agentId: museCreated.json().id });
    await settleMuseCapabilityCheckForTests();
    assert.equal(probedDeckId, museDeckId, "Muse probe receives the checked agent's deckId");

    assert.ok(paths.includes("/health"), `the Deck seam was exercised (paths: ${paths.join(", ")})`);
    assert.equal(
      paths.some((p) => p.startsWith("/api/launch/decks")),
      false,
      `no deck-list request was made (paths: ${paths.join(", ")})`
    );
    await app.close();
  } finally {
    fetchMock.mock.restore();
    setMuseCapabilityProbeForTests(null);
    setRuntimeIssuesUncachedForTests(null);
    clearAgentHealthCaches();
    resetMuseCapabilityStateForTests();
  }
});

test("NOT-1442 repair: a deck-less agent can be created and edited (health reports deck_missing)", async () => {
  getDb().exec("DELETE FROM agents;");
  clearAgentHealthCaches();
  setRuntimeIssuesUncachedForTests(async () => []);
  const app = await buildApp();
  try {
    const created = await app.inject({
      method: "POST",
      url: "/api/agents",
      payload: { name: "deck-less", runtime: "cursor_local", deckId: null },
    });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal(created.json().deckId, null);
    assert.equal(created.json().deckName, null);
    assert.ok(
      created.json().issues.some((i: { code: string }) => i.code === "deck_missing"),
      "health surfaces deck_missing for the deck-less agent"
    );

    const updated = await app.inject({
      method: "PATCH",
      url: `/api/agents/${created.json().id}`,
      payload: { name: "deck-less-renamed", defaultModel: "some-model" },
    });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(updated.json().name, "deck-less-renamed", "deck-less agent is editable (Save reachable)");
    assert.equal(updated.json().deckId, null);
  } finally {
    await app.close();
    setRuntimeIssuesUncachedForTests(null);
    clearAgentHealthCaches();
  }
});

test("NOT-1442: the removed deck-list proxy routes answer 404", async () => {
  const app = await buildApp();
  try {
    const decks = await app.inject({ method: "GET", url: "/api/agent-deck/decks" });
    assert.equal(decks.statusCode, 404);
    const playbooks = await app.inject({
      method: "GET",
      url: `/api/agent-deck/decks/${randomUUID()}/playbooks`,
    });
    assert.equal(playbooks.statusCode, 404);
  } finally {
    await app.close();
  }
});
