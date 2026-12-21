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
const { canListenOnLoopback, skipIfListenBlocked } = await import("../../../../scripts/test/can-listen.mjs");
const { withDeckClient } = await import("./reflect-authority.js");
const { verifyWorkerDeckConnection } = await import("./agent-deck-bind.js");

const DECK = "7eb62206-f3a3-44d1-99e5-8f40b39be084";

/** Session ids the stub handed out (on initialize); DELETE requests seen as "<path> <session id>". */
const opened: string[] = [];
const deleted: string[] = [];
const transports = new Map<string, StreamableHTTPServerTransport>();
let server: http.Server;
let apiServer: http.Server;
let savedApiUrl: string | undefined;
let grantSeq = 0;

/**
 * NOT-1300: the stub Deck's launch grant REST authority (issue/revoke) — the
 * production HTTP authority's endpoints, served on the derived API port.
 */
function handleGrantRequest(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (!req.url?.startsWith("/api/launch/deck-grants")) return false;
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(body || "{}") as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    const reply = (data: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data }));
    };
    if (req.url === "/api/launch/deck-grants/revoke") return reply({ ok: true });
    return reply({
      token: `dgr_stub_${++grantSeq}`,
      deckId: req.headers["x-agent-deck-deck-id"],
      workspace: parsed.workspace,
      runtime: parsed.runtime,
      sessionId: parsed.sessionId ?? null,
      binding: "worker",
      expiresAt: Date.now() + 3_600_000,
    });
  });
  return true;
}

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
  // getAgentDeckMcpUrl derives the MCP port as API port - 1. The API port serves
  // the stub's launch grant authority (NOT-1300 HTTP issuance/revocation).
  const apiUrl = `http://127.0.0.1:${mcpPort + 1}`;
  apiServer = http.createServer((req, res) => {
    if (handleGrantRequest(req, res)) return;
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => apiServer.listen(mcpPort + 1, "127.0.0.1", r));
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
  if (apiServer) {
    apiServer.closeAllConnections();
    await new Promise<void>((r) => apiServer.close(() => r()));
  }
});

/** Every opened session must have been DELETEd at the MCP endpoint path, in order. */
function expectedDeletes(): string[] {
  return opened.map((id) => `/mcp ${id}`);
}

beforeEach(() => {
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
  const ok = await verifyWorkerDeckConnection({ deckId: DECK, worktreePath: "/tmp/wt", timeoutMs: 5_000 });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.ok(ok.deckGrant, "NOT-1300: preflight carries the authority-issued grant");
  assert.equal(opened.length, 1);
  assert.deepEqual(deleted, expectedDeletes(), "success path must DELETE /mcp with the session id");

  // A different expected deck makes get_bound_deck fail validation after the session opened.
  const wrong = await verifyWorkerDeckConnection({
    deckId: "00000000-0000-0000-0000-000000000000",
    worktreePath: "/tmp/wt",
    timeoutMs: 5_000,
  });
  assert.equal(wrong.ok, false);
  assert.equal(opened.length, 2);
  assert.deepEqual(deleted, expectedDeletes(), "error path must DELETE /mcp with the session id");
});
