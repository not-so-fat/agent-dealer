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

const { setMuseCapabilityProbeForTests, resetMuseCapabilityStateForTests, museCapabilityIssues } =
  await import("../adapters/muse-capability.js");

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

test("forced recheck after an account switch probes the new account", async () => {
  const agent = createAgent({ name: "codex-switched", runtime: "codex_local", deckId: randomUUID() });
  recordRuntimeAvailability({
    runtime: "codex_local",
    unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
    reason: "codex_local usage capped — old account",
    accountId: "old-operator@example.com",
  });
  setAccountIdentityForTests({ codex_local: "new-operator@example.com" });
  // New account is capped too: the fresh verdict records a new row for it.
  const resetAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  let calls = 0;
  setLiveProbeForTests(async () => {
    calls += 1;
    return probe("capped", { resetAt, providerMessage: "new account capped" })();
  });
  const app = await buildApp();
  const capped = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(capped.statusCode, 200);
  const cappedBody = RecheckCapacityResult.parse(capped.json());
  assert.equal(calls, 1, "forced recheck probes even after invalidation");
  assert.equal(cappedBody.probe.status, "capped");
  const issue = cappedBody.agent.issues.find((i) => i.code === "usage_capped");
  assert.ok(issue);
  assert.equal(issue!.capAccount, "n***@example.com");
  assert.equal(issue!.providerMessage, "new account capped");
  assert.equal(readRuntimeCapRow("codex_local")?.accountId, "new-operator@example.com");

  // New account has capacity: the probe clears the fresh row.
  setLiveProbeForTests(probe("available"));
  const res = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(res.statusCode, 200);
  const body = RecheckCapacityResult.parse(res.json());
  assert.equal(body.probe.status, "available");
  assert.equal(body.agent.issues.some((i) => i.code === "usage_capped"), false);
  assert.equal(readRuntimeCapRow("codex_local"), null);
});

test("forced recheck after an account switch reports unknown without a new wait", async () => {
  const agent = createAgent({ name: "codex-unknown", runtime: "codex_local", deckId: randomUUID() });
  recordRuntimeAvailability({
    runtime: "codex_local",
    unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
    reason: "codex_local usage capped — old account",
    accountId: "old-operator@example.com",
  });
  setAccountIdentityForTests({ codex_local: "new-operator@example.com" });
  setLiveProbeForTests(probe("unknown", { providerMessage: "timed out" }));
  const app = await buildApp();
  const res = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(res.statusCode, 200);
  const body = RecheckCapacityResult.parse(res.json());
  assert.equal(body.probe.status, "unknown");
  assert.equal(body.agent.issues.some((i) => i.code === "usage_capped"), false);
  assert.equal(readRuntimeCapRow("codex_local"), null);
});

test("forced recheck with no stored cap records a live capped verdict", async () => {
  setAccountIdentityForTests({ codex_local: "operator@example.com" });
  const agent = createAgent({ name: "codex-fresh", runtime: "codex_local", deckId: randomUUID() });
  const resetAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const observedAt = "2026-12-08T01:09:31.000Z";
  const observationSource = "muse-serve:usage/read";
  setLiveProbeForTests(
    probe("capped", { resetAt, providerMessage: "live cap found", observedAt, observationSource })
  );
  const app = await buildApp();
  const res = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(res.statusCode, 200);
  const body = RecheckCapacityResult.parse(res.json());
  assert.equal(body.probe.status, "capped");
  const issue = body.agent.issues.find((i) => i.code === "usage_capped");
  assert.ok(issue);
  assert.equal(issue!.capAccount, "o***@example.com");
  assert.equal(issue!.providerMessage, "live cap found");
  assert.equal(issue!.capObservedAt, observedAt);
  assert.equal(issue!.capObservationSource, observationSource);
  assert.equal(readRuntimeCapRow("codex_local")?.accountId, "operator@example.com");
  assert.equal(readRuntimeCapRow("codex_local")?.capObservationSource, observationSource);
});

test("forced recheck with no stored cap leaves a healthy row alone", async () => {
  setAccountIdentityForTests({ codex_local: "operator@example.com" });
  const agent = createAgent({ name: "codex-healthy", runtime: "codex_local", deckId: randomUUID() });
  setLiveProbeForTests(probe("available"));
  const app = await buildApp();
  const res = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(res.statusCode, 200);
  const body = RecheckCapacityResult.parse(res.json());
  assert.equal(body.probe.status, "available");
  assert.equal(body.agent.issues.some((i) => i.code === "usage_capped"), false);
  assert.equal(readRuntimeCapRow("codex_local"), null);
});

// NOT-733 round 4: a cap observed from secret-bearing provider text must not
// leak the secret through the recheck response, the health row, or the
// capacity reason — before AND after the cap phrase.
test("forced recheck never surfaces secrets from the stored cap observation", async () => {
  const { recordUsageCapFromEvents } = await import("../runners/usage-cap.js");
  const { getRuntimeCapacitySnapshot } = await import("../capacity/service.js");
  const before = "SYNTHETIC_RECHECK_BEARER_BEFORE_003";
  const after = "SYNTHETIC_RECHECK_CREDENTIAL_AFTER_004";
  setAccountIdentityForTests({ codex_local: "operator@example.com" });
  const secretMsg =
    `Authorization: Bearer ${before} Rate limit exceeded ` + `(credential ${after})`;
  const cap = recordUsageCapFromEvents(
    [{ type: "turn.failed", error: { message: secretMsg } }],
    "codex_local"
  );
  assert.ok(cap);
  const agent = createAgent({ name: "codex-secret", runtime: "codex_local", deckId: randomUUID() });
  setLiveProbeForTests(probe("unknown", { providerMessage: "timed out" }));
  const app = await buildApp();
  const res = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(res.statusCode, 200);
  const body = RecheckCapacityResult.parse(res.json());
  assert.equal(body.probe.status, "unknown");
  const issue = body.agent.issues.find((i) => i.code === "usage_capped");
  assert.ok(issue, "unknown probe honors the stored cap");
  assert.equal(issue!.providerMessage, "rate limit exceeded");
  const serialized = JSON.stringify(body);
  for (const secret of [before, after]) {
    assert.ok(!serialized.includes(secret), "recheck response leaks a synthetic secret");
  }
  assert.ok(!serialized.includes("Bearer"), "recheck response carries auth material");
  const row = readRuntimeCapRow("codex_local");
  assert.ok(row);
  assert.ok(!row!.reason.includes(before) && !row!.reason.includes(after));
  const entry = getRuntimeCapacitySnapshot().runtimes.find((r) => r.runtime === "codex_local");
  assert.ok(entry?.activeCap, "capacity read still carries the active cap");
  assert.ok(!entry!.activeCap!.reason.includes(before) && !entry!.activeCap!.reason.includes(after));
});

test("POST recheck-capacity confirms an exhausted Muse build with the agent's configured model", async (t) => {
  const app = await buildApp();
  const agent = createAgent({
    name: "Muse Dev",
    runtime: "muse_code",
    deckId: randomUUID(),
    defaultModel: "muse-ember-1.1",
  });
  setAccountIdentityForTests({ muse_code: "operator@example.com" });
  setLiveProbeForTests(probe("available"));
  const version = "1.5.0-R11039.1";
  const from = "1.4.28-R10562.1";
  const file = path.join(process.env.AGENT_DEALER_HOME!, "muse-capability.json");
  const cli = path.join(process.env.AGENT_DEALER_HOME!, "muse-version");
  const previous = process.env.MUSE_CLI;
  t.after(async () => {
    if (previous === undefined) delete process.env.MUSE_CLI;
    else process.env.MUSE_CLI = previous;
    setMuseCapabilityProbeForTests(null);
    resetMuseCapabilityStateForTests();
    fs.rmSync(cli, { force: true });
    await app.close();
  });
  fs.writeFileSync(cli, `#!/bin/sh\necho 'Muse Code 1.5.0 (${version})'\n`, { mode: 0o755 });
  process.env.MUSE_CLI = cli;
  resetMuseCapabilityStateForTests();
  fs.writeFileSync(file, JSON.stringify({
    confirmedVersion: from,
    current: { version, from },
    lastChecked: {
      version, status: "model-access", attempts: 3, checkedAt: 1,
      model: agent.defaultModel, detail: "model muse-ember-1.1 does not exist or you lack access",
    },
  }));
  const launches: string[][] = [];
  setMuseCapabilityProbeForTests(async (build, model) => {
    launches.push([build, model]);
    return { status: "capable" };
  });
  museCapabilityIssues(version, undefined, { agentId: agent.id });
  assert.equal(launches.length, 0, "automatic retries remain exhausted after backoff");

  const res = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/recheck-capacity` });
  assert.equal(res.statusCode, 200);
  RecheckCapacityResult.parse(res.json());
  assert.deepEqual(launches, [[version, "muse-ember-1.1"]]);
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(state.confirmedVersion, version);
  assert.equal(state.lastChecked.status, "capable");
  assert.equal(state.lastChecked.attempts, 0);
});
