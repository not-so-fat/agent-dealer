import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ProductionDeckEndpointError,
  assertDeckEndpointAllowedForTests,
  isProductionDeckLoopbackEndpoint,
} from "./deck-isolation.js";
import { startEphemeralDeck } from "./ephemeral-deck.js";

const FORMER_API = process.env.AGENT_DECK_API_URL;
const FORMER_FLAG = process.env.AGENT_DEALER_TEST_ISOLATION;
const FORMER_ALLOW = process.env.AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS;

test("loopback production spellings are recognized", () => {
  assert.equal(isProductionDeckLoopbackEndpoint("127.0.0.1", 1111), true);
  assert.equal(isProductionDeckLoopbackEndpoint("localhost", 1110), true);
  assert.equal(isProductionDeckLoopbackEndpoint("[::1]", 1111), true);
  assert.equal(isProductionDeckLoopbackEndpoint("127.0.0.2", 1111), true);
  assert.equal(isProductionDeckLoopbackEndpoint("localhost.", 1110), true);
  assert.equal(isProductionDeckLoopbackEndpoint("[::ffff:7f00:1]", 1110), true);
  assert.equal(isProductionDeckLoopbackEndpoint("example.com", 1111), false);
});

test("reserved production endpoint fails before connect in test isolation", () => {
  process.env.AGENT_DEALER_TEST_ISOLATION = "1";
  delete process.env.AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS;
  assert.throws(
    () => assertDeckEndpointAllowedForTests("http://127.0.0.1:1111"),
    ProductionDeckEndpointError,
  );
  assert.throws(
    () => assertDeckEndpointAllowedForTests("http://localhost:1110/mcp"),
    ProductionDeckEndpointError,
  );
});

test("ephemeral deck on a random port is allowed and serves health", async (t) => {
  process.env.AGENT_DEALER_TEST_ISOLATION = "1";
  const { fetchDeckAllowed } = await import("./deck-isolation.js");
  let deck: Awaited<ReturnType<typeof startEphemeralDeck>>;
  try {
    deck = await startEphemeralDeck();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EPERM") {
      t.skip("loopback listen() is forbidden in this sandbox (EPERM) — CI runs this");
      return;
    }
    throw err;
  }
  try {
    assertDeckEndpointAllowedForTests(deck.apiUrl);
    const res = await fetchDeckAllowed(`${deck.apiUrl}/health`);
    assert.equal(res.ok, true);
  } finally {
    await deck.close();
  }
});

process.env.AGENT_DECK_API_URL = FORMER_API;
if (FORMER_FLAG === undefined) delete process.env.AGENT_DEALER_TEST_ISOLATION;
else process.env.AGENT_DEALER_TEST_ISOLATION = FORMER_FLAG;
if (FORMER_ALLOW === undefined) delete process.env.AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS;
else process.env.AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS = FORMER_ALLOW;