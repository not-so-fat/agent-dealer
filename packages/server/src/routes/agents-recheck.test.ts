// packages/server/src/routes/agents-recheck.test.ts
//
// NOT-733: POST /api/agents/:id/recheck-capacity forces a fresh live probe
// for the agent's runtime and returns the refreshed health row.
import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-agent-recheck-"));

const { migrate, getDb } = await import("../db/index.js");
const { RecheckCapacityResult } = await import("@agent-dealer/shared");
const { createAgent } = await import("../repository/agents.js");
const {
  recordRuntimeAvailability,
  readRuntimeCapRow,
  clearAllRuntimeAvailability,
} = await import("../repository/runtime-availability.js");
const { registerRoutes } = await import("./index.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import(
  "../capacity/live-probe.js"
);
const { setAccountIdentityForTests } = await import("../capacity/account-identity.js");
const { setRuntimeIssuesUncachedForTests, clearAgentHealthCaches } = await import(
  "../adapters/agent-health.js"
);

before(() => migrate());

beforeEach(() => {
  getDb().exec("DELETE FROM agents; DELETE FROM runtime_availability;");
  clearAllRuntimeAvailability();
  clearAgentHealthCaches();
  resetLiveProbeStateForTests();
  // Health must not hit real CLIs — these tests assert the cap re-check only.
  setRuntimeIssuesUncachedForTests(async () => []);
});

afterEach(() => {
  setLiveProbeForTests(null);
  setAccountIdentityForTests(null);
  resetLiveProbeStateForTests();
  clearAgentHealthCaches();
});

async function buildApp() {
  const app = Fastify();
  await registerRoutes(app);
  return app;
}

function probe(status: "available" | "capped" | "unknown", over: Record<string, unknown> = {}) {
  return async () => ({
    status,
    accountId: "o***@example.com",
    resetAt: null,
    providerMessage: null,
    observedAt: new Date().toISOString(),
    ...over,
  });
}

function cappedCodexAgent() {
  const agent = createAgent({ name: "codex-op", runtime: "codex_local", deckId: randomUUID() });
  recordRuntimeAvailability({
    runtime: "codex_local",
    unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
    reason: "codex_local usage capped — stale",
    accountId: "o***@example.com",
    providerMessage: "stale provider message",
  });
  return agent;
}

test("POST /api/agents/:id/recheck-capacity 404s for an unknown agent", async () => {
  const app = await buildApp();
  const res = await app.inject({ method: "POST", url: `/api/agents/${randomUUID()}/recheck-capacity` });
  assert.equal(res.statusCode, 404);
});

test("forced recheck with available capacity clears the cap and refreshes the row", async () => {
  setAccountIdentityForTests({ codex_local: "o***@example.com" });
  const agent = cappedCodexAgent();
  const app = await buildApp();

  // First force with unknown: the stored wait is honored (and throttled).
  setLiveProbeForTests(probe("unknown", { providerMessage: "timed out" }));
  const held = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(held.statusCode, 200);
  const heldBody = RecheckCapacityResult.parse(held.json());
  assert.equal(heldBody.probe.status, "unknown");
  assert.ok(heldBody.agent.issues.some((i) => i.code === "usage_capped"));

  // Forcing again with live capacity clears despite the throttle above.
  setLiveProbeForTests(probe("available"));
  const res = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(res.statusCode, 200);
  const body = RecheckCapacityResult.parse(res.json());
  assert.equal(body.probe.status, "available");
  assert.equal(body.agent.issues.some((i) => i.code === "usage_capped"), false);
  assert.equal(readRuntimeCapRow("codex_local"), null);
});

test("forced recheck with a capped probe updates cap metadata on the row", async () => {
  setAccountIdentityForTests({ codex_local: "o***@example.com" });
  const agent = cappedCodexAgent();
  const app = await buildApp();
  const resetAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  setLiveProbeForTests(probe("capped", { resetAt, providerMessage: "primary window exhausted" }));
  const res = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(res.statusCode, 200);
  const body = RecheckCapacityResult.parse(res.json());
  assert.equal(body.probe.status, "capped");
  assert.equal(body.probe.resetAt, resetAt);
  const issue = body.agent.issues.find((i) => i.code === "usage_capped");
  assert.ok(issue);
  assert.equal(issue!.capAccount, "o***@example.com");
  assert.equal(issue!.providerMessage, "primary window exhausted");
  assert.equal(readRuntimeCapRow("codex_local")?.unavailableUntil, resetAt);
});

test("forced recheck after an account switch clears without probing", async () => {
  const agent = createAgent({ name: "codex-switched", runtime: "codex_local", deckId: randomUUID() });
  recordRuntimeAvailability({
    runtime: "codex_local",
    unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
    reason: "codex_local usage capped — old account",
    accountId: "o***@old.example",
  });
  setAccountIdentityForTests({ codex_local: "n***@new.example" });
  let calls = 0;
  setLiveProbeForTests(async () => {
    calls += 1;
    return probe("capped")();
  });
  const app = await buildApp();
  const res = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(res.statusCode, 200);
  const body = RecheckCapacityResult.parse(res.json());
  assert.equal(body.probe.status, "available");
  assert.equal(calls, 0);
  assert.equal(body.agent.issues.some((i) => i.code === "usage_capped"), false);
  assert.equal(readRuntimeCapRow("codex_local"), null);
});
