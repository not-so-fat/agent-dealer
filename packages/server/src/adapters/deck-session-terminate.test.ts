// NOT-960: one-shot Deck MCP clients (reflect + preflight) must DELETE their server
// session on close. `Client.close()` only aborts locally, so without the DELETE Deck
// retained every session (1,940 after 21.6 h on the box).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const { registerTestOwnedDeckUrl } = await import("../test-support/deck-isolation.js");
const { createFakeWorkerDeckGrantIssuer } = await import("../test-support/worker-grant-fake.js");
const { canListenOnLoopback, skipIfListenBlocked } = await import("../../../../scripts/test/can-listen.mjs");
const { withDeckClient } = await import("./reflect-authority.js");
const { verifyWorkerDeckConnection } = await import("./agent-deck-bind.js");

const DECK = "7eb62206-f3a3-44d1-99e5-8f40b39be084";

/** Session ids the stub handed out (on initialize); DELETE requests seen as "<path> <session id>". */
const opened: string[] = [];
const bindingHeaders: http.IncomingHttpHeaders[] = [];
const deleted: string[] = [];
const transports = new Map<string, StreamableHTTPServerTransport>();
let server: http.Server;
let savedApiUrl: string | undefined;

function makeMcpServer(): Server {
  const s = new Server({ name: "stub-deck", version: "0.0.0" }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name === "get_bound_deck") {
      return { content: [{ type: "text", text: JSON.stringify({ id: DECK }) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
  });
  return s;
}

before(async () => {
  // Sandbox without listen(): no stub server — the tests below skip.
  if (!(await canListenOnLoopback())) return;
  server = http.createServer(async (req, res) => {
    // Observe the real worker transport on both initialize and subsequent MCP POSTs.
    if (req.method === "POST") bindingHeaders.push(req.headers);
    const sid = req.headers["mcp-session-id"];
    if (req.method === "DELETE") deleted.push(`${req.url} ${sid ?? "<none>"}`);
    let transport = typeof sid === "string" ? transports.get(sid) : undefined;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          opened.push(id);
          transports.set(id, transport!);
        },
      });
      transport.onclose = () => {
        if (transport!.sessionId) transports.delete(transport!.sessionId);
      };
      await makeMcpServer().connect(transport);
    }
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const mcpPort = (server.address() as AddressInfo).port;
  // getAgentDeckMcpUrl derives the MCP port as API port - 1; the API port is never dialed.
  const apiUrl = `http://127.0.0.1:${mcpPort + 1}`;
  registerTestOwnedDeckUrl(apiUrl);
  registerTestOwnedDeckUrl(`http://127.0.0.1:${mcpPort}`);
  savedApiUrl = process.env.AGENT_DECK_API_URL;
  process.env.AGENT_DECK_API_URL = apiUrl;
});

after(async () => {
  if (!server) return;
  if (savedApiUrl === undefined) delete process.env.AGENT_DECK_API_URL;
  else process.env.AGENT_DECK_API_URL = savedApiUrl;
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

/** Every opened session must have been DELETEd at the MCP endpoint path, in order. */
function expectedDeletes(): string[] {
  return opened.map((id) => `/mcp ${id}`);
}

beforeEach(() => {
  bindingHeaders.length = 0;
  opened.length = 0;
  deleted.length = 0;
});

test("reflect withDeckClient DELETEs its MCP session on success and on error", async (t) => {
  if (await skipIfListenBlocked(t)) return;
  const data = await withDeckClient(DECK, 5_000, (callTool) => callTool("get_bound_deck", {}));
  assert.ok(data);
  assert.equal(opened.length, 1);
  assert.deepEqual(deleted, expectedDeletes(), "success path must DELETE /mcp with the session id");

  await assert.rejects(
    withDeckClient(DECK, 5_000, async (callTool) => {
      await callTool("get_bound_deck", {});
      throw new Error("reflect failed");
    }),
    /reflect failed/
  );
  assert.equal(opened.length, 2);
  assert.deepEqual(deleted, expectedDeletes(), "error path must DELETE /mcp with the session id");
});

test("worker deck preflight DELETEs its MCP session on success and on error", async (t) => {
  if (await skipIfListenBlocked(t)) return;
  const grantIssuer = createFakeWorkerDeckGrantIssuer();
  const ok = await verifyWorkerDeckConnection({ deckId: DECK, worktreePath: "/tmp/wt", timeoutMs: 5_000, grantIssuer });
  assert.equal(ok.ok, true);
  assert.equal(ok.deckGrant.id, grantIssuer.issuedIds[0]);
  assert.ok(bindingHeaders.length > 0);
  for (const headers of bindingHeaders) {
    assert.equal(headers.authorization, `Bearer ${grantIssuer.payloads[0].token}`);
    assert.equal(headers["x-agent-deck-grant"], undefined);
    assert.equal(headers["x-agent-deck-deck-id"], DECK);
    assert.equal(headers["x-agent-deck-workspace"], "/tmp/wt");
  }
  await ok.deckGrant.revoke();
  assert.equal(opened.length, 1);
  assert.deepEqual(deleted, expectedDeletes(), "success path must DELETE /mcp with the session id");

  // A different expected deck makes get_bound_deck fail validation after the session opened.
  const wrong = await verifyWorkerDeckConnection({
    grantIssuer,
    deckId: "00000000-0000-0000-0000-000000000000",
    worktreePath: "/tmp/wt",
    timeoutMs: 5_000,
  });
  assert.equal(wrong.ok, false);
  assert.deepEqual(grantIssuer.cleanupIds, grantIssuer.issuedIds);
  assert.equal(opened.length, 2);
  assert.deepEqual(deleted, expectedDeletes(), "error path must DELETE /mcp with the session id");
});
