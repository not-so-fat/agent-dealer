import http from "node:http";
import type { AddressInfo } from "node:net";

import { assertDeckEndpointAllowedForTests, registerTestOwnedDeckUrl } from "./deck-isolation.js";

export type EphemeralDeck = {
  apiUrl: string;
  mcpUrl: string;
  home: string;
  close: () => Promise<void>;
};

/**
 * Minimal loopback Deck stand-in on OS-assigned ports for tests that need the wire shape.
 * Isolated `AGENT_DECK_HOME` is not required for Dealer's HTTP client, but callers may set one.
 */
export async function startEphemeralDeck(home?: string): Promise<EphemeralDeck> {
  const deckHome = home ?? process.env.AGENT_DECK_HOME ?? process.env.AGENT_DEALER_TEST_SCRATCH_ROOT ?? "";
  const apiServer = http.createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url === "/api/launch/decks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { decks: [{ id: "fixture-deck", name: "fixture" }] } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const mcpServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  });

  const apiPort = await listen(apiServer);
  const mcpPort = await listen(mcpServer);
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const mcpUrl = `http://127.0.0.1:${mcpPort}`;
  // Register first: the guard requires an explicit declaration even for
  // loopback fixtures, so the assert below only passes after registration.
  registerTestOwnedDeckUrl(apiUrl);
  registerTestOwnedDeckUrl(mcpUrl);
  assertDeckEndpointAllowedForTests(apiUrl, "ephemeral deck API");
  assertDeckEndpointAllowedForTests(mcpUrl, "ephemeral deck MCP");

  return {
    apiUrl,
    mcpUrl,
    home: deckHome,
    close: async () => {
      await closeServer(apiServer);
      await closeServer(mcpServer);
    },
  };
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve(port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}