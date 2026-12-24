// Agent Deck 4.0.0 (NOT-1393) retired per-run Runner grants: Deck provides
// playbooks, services, credentials and feedback while Runner owns execution.
// A worker binds its deck through the normal local MCP header (deck name or
// UUID) — no grant, no Authorization, no admin elevation.
//
// This drives the real Dealer deck preflight over HTTP against a stub shaped
// like Deck 4.0.0: the grant REST route answers HTTP 400, a request carrying
// `x-agent-deck-grant` is refused, and the MCP endpoint binds the deck named
// by `x-agent-deck-deck-id`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-deck4-"));

const { migrate } = await import("../db/index.js");
const { registerTestOwnedDeckUrl } = await import("../test-support/deck-isolation.js");
const { canListenOnLoopback, skipIfListenBlocked } = await import("../../../../scripts/test/can-listen.mjs");
const { prepareWorkerDeckConnection, releaseWorkerDeckConnection, verifyWorkerDeckConnection } = await import(
  "./agent-deck-bind.js"
);
const { roleCeiling } = await import("@agent-dealer/shared");

migrate();

const DECK = "7eb62206-f3a3-44d1-99e5-8f40b39be084";
const WT = "/tmp/worktrees/deck-4-reviewer";

/** Every request the Deck API port (REST) received, as "<method> <url>". */
const apiRequests: string[] = [];
/** Headers of every MCP POST. */
const mcpHeaders: http.IncomingHttpHeaders[] = [];
const transports = new Map<string, StreamableHTTPServerTransport>();
let mcpServer: http.Server | undefined;
let apiServer: http.Server | undefined;
let savedApiUrl: string | undefined;

function makeMcpServer(boundDeck: string): Server {
  const s = new Server({ name: "stub-deck-4", version: "4.0.0" }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name === "get_bound_deck") {
      return { content: [{ type: "text", text: JSON.stringify({ id: boundDeck }) }] };
    }
    return { isError: true, content: [{ type: "text", text: `unknown tool ${req.params.name}` }] };
  });
  return s;
}

function listen(server: http.Server, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => resolve(true));
  });
}

before(async () => {
  if (!(await canListenOnLoopback())) return;
  // Dealer derives the MCP port as API port - 1, so the pair must be adjacent.
  for (let attempt = 0; attempt < 20 && !apiServer; attempt += 1) {
    const mcp = http.createServer(async (req, res) => {
      if (req.method === "POST") mcpHeaders.push(req.headers);
      // Deck 4.0.0: a retired per-run grant no longer authenticates.
      if (req.headers["x-agent-deck-grant"] !== undefined) {
        res.writeHead(401, { "Content-Type": "application/json" }).end('{"error":"grant_retired"}');
        return;
      }
      const sid = req.headers["mcp-session-id"];
      let transport = typeof sid === "string" ? transports.get(sid) : undefined;
      if (!transport) {
        const deckHeader = req.headers["x-agent-deck-deck-id"];
        if (typeof deckHeader !== "string" || !deckHeader) {
          res.writeHead(400, { "Content-Type": "application/json" }).end('{"error":"no_deck"}');
          return;
        }
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            transports.set(id, transport!);
          },
        });
        transport.onclose = () => {
          if (transport!.sessionId) transports.delete(transport!.sessionId);
        };
        await makeMcpServer(deckHeader).connect(transport);
      }
      await transport.handleRequest(req, res);
    });
    if (!(await listen(mcp, 0))) continue;
    const mcpPort = (mcp.address() as AddressInfo).port;
    const api = http.createServer((req, res) => {
      apiRequests.push(`${req.method} ${req.url}`);
      // Deck 4.0.0 refuses the retired Runner-grant issue request.
      res.writeHead(400, { "Content-Type": "application/json" }).end('{"error":"runner_grants_retired"}');
    });
    if (!(await listen(api, mcpPort + 1))) {
      await new Promise<void>((r) => mcp.close(() => r()));
      continue;
    }
    mcpServer = mcp;
    apiServer = api;
  }
  assert.ok(mcpServer && apiServer, "could not bind an adjacent MCP/API port pair");
  const mcpPort = (mcpServer.address() as AddressInfo).port;
  const apiUrl = `http://127.0.0.1:${mcpPort + 1}`;
  registerTestOwnedDeckUrl(apiUrl);
  registerTestOwnedDeckUrl(`http://127.0.0.1:${mcpPort}`);
  savedApiUrl = process.env.AGENT_DECK_API_URL;
  process.env.AGENT_DECK_API_URL = apiUrl;
});

after(async () => {
  if (savedApiUrl === undefined) delete process.env.AGENT_DECK_API_URL;
  else process.env.AGENT_DECK_API_URL = savedApiUrl;
  for (const server of [mcpServer, apiServer]) {
    if (!server) continue;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

function assertHeaderBindingOnly(): void {
  assert.ok(mcpHeaders.length > 0, "the preflight must reach the Deck MCP endpoint");
  for (const headers of mcpHeaders) {
    assert.equal(headers["x-agent-deck-deck-id"], DECK);
    assert.equal(headers["x-agent-deck-workspace"], WT);
    assert.equal(headers["x-agent-deck-grant"], undefined);
    assert.equal(headers.authorization, undefined);
  }
  assert.deepEqual(apiRequests, [], "Dealer must not call any Deck grant route");
}

test("a Dealer job preflight passes against Deck 4.0.0 by binding the deck header, with no grant request", async (t) => {
  if (await skipIfListenBlocked(t)) return;
  mcpHeaders.length = 0;
  apiRequests.length = 0;
  const prepared = await prepareWorkerDeckConnection({
    deckId: DECK,
    worktreePath: WT,
    runtime: "claude_code",
    policy: roleCeiling("reviewer"),
    timeoutMs: 10_000,
  });
  assert.deepEqual(
    prepared.ok ? { ok: true } : prepared,
    { ok: true },
    "preflight against Deck 4.0.0 must pass",
  );
  if (!prepared.ok) return;
  try {
    const written = JSON.parse(fs.readFileSync(prepared.mcpConfigPath, "utf8"));
    assert.deepEqual(written.mcpServers["agent-deck"].headers, {
      "x-agent-deck-deck-id": DECK,
      "x-agent-deck-workspace": WT,
    });
  } finally {
    await releaseWorkerDeckConnection({ mcpConfigPath: prepared.mcpConfigPath });
  }
  assertHeaderBindingOnly();
});

test("the config-less preflight also passes against Deck 4.0.0 by header alone", async (t) => {
  if (await skipIfListenBlocked(t)) return;
  mcpHeaders.length = 0;
  apiRequests.length = 0;
  const verified = await verifyWorkerDeckConnection({ deckId: DECK, worktreePath: WT, timeoutMs: 10_000 });
  assert.deepEqual(verified, { ok: true });
  assertHeaderBindingOnly();
});
