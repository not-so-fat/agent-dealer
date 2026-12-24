// packages/server/src/adapters/agent-deck.test.ts
//
// NOT-1442: `testAgentDeckConnection` reports `connected` from Deck `/health`
// alone — Dealer no longer reads Deck's deck lists.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-agentdeck-"));

const { migrate } = await import("../db/index.js");
const {
  testAgentDeckConnection,
  isAgentDeckMcpRegistered,
  checkAgentDeckMcpRegistration,
  getAgentDeckMcpUrl,
} = await import("./agent-deck.js");

function expectedMcpPort(): string {
  const u = new URL(getAgentDeckMcpUrl());
  return u.port || (u.protocol === "https:" ? "443" : "80");
}

function expectedMcpHttpUrl(): string {
  return getAgentDeckMcpUrl().replace(/\/$/, "");
}

migrate();

function writeClaudeMcpFixture(mcpServers: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-mcp-"));
  const configPath = path.join(dir, ".claude.json");
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers }, null, 2));
  return configPath;
}

function withClaudeMcpConfig<T>(configPath: string | null, fn: () => T): T {
  const prev = process.env.CLAUDE_MCP_CONFIG;
  if (configPath === null) delete process.env.CLAUDE_MCP_CONFIG;
  else process.env.CLAUDE_MCP_CONFIG = configPath;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_MCP_CONFIG;
    else process.env.CLAUDE_MCP_CONFIG = prev;
  }
}

test("testAgentDeckConnection reports connected from /health alone and never requests the deck list", async () => {
  const paths: string[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (url: string) => {
    paths.push(new URL(String(url)).pathname);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  try {
    const result = await testAgentDeckConnection();
    assert.equal(result.connected, true);
    assert.equal("deckCount" in result, false, "deckCount is removed from the status");
    assert.equal("deckAccessError" in result, false, "deckAccessError is removed from the status");
    assert.equal("deckAccessErrorMessage" in result, false, "deckAccessErrorMessage is removed");
    assert.deepEqual(paths, ["/health"], "only the /health probe is made");
    assert.equal(paths.some((p) => p.startsWith("/api/launch/decks")), false);
  } finally {
    fetchMock.mock.restore();
  }
});

// MCP endpoint fixtures match `getAgentDeckMcpUrl()` for this isolated test run.

test("isAgentDeckMcpRegistered: stdio mcp-launch with matching env is registered (no url)", () => {
  const port = expectedMcpPort();
  const configPath = writeClaudeMcpFixture({
    "agent-deck": {
      type: "stdio",
      command: "agent-deck",
      args: ["mcp-launch"],
      env: { AGENT_DECK_MCP_PORT: port, AGENT_DECK_HOST: "127.0.0.1" },
    },
  });
  withClaudeMcpConfig(configPath, () => {
    assert.equal(isAgentDeckMcpRegistered(), true);
    assert.equal(checkAgentDeckMcpRegistration().status, "registered");
  });
});

test("isAgentDeckMcpRegistered: legacy HTTP url with matching host/port is registered", () => {
  const configPath = writeClaudeMcpFixture({
    "agent-deck": { url: expectedMcpHttpUrl() },
  });
  withClaudeMcpConfig(configPath, () => {
    assert.equal(isAgentDeckMcpRegistered(), true);
  });
});

test("isAgentDeckMcpRegistered: missing entry returns false / missing", () => {
  const configPath = writeClaudeMcpFixture({
    other: { url: "http://127.0.0.1:9999/mcp" },
  });
  withClaudeMcpConfig(configPath, () => {
    assert.equal(isAgentDeckMcpRegistered(), false);
    assert.equal(checkAgentDeckMcpRegistration().status, "missing");
  });
});

test("checkAgentDeckMcpRegistration: wrong stdio port is endpoint_mismatch, not registered", () => {
  const configPath = writeClaudeMcpFixture({
    "agent-deck": {
      type: "stdio",
      command: "agent-deck",
      args: ["mcp-launch"],
      env: { AGENT_DECK_MCP_PORT: "9999", AGENT_DECK_HOST: "127.0.0.1" },
    },
  });
  withClaudeMcpConfig(configPath, () => {
    assert.equal(isAgentDeckMcpRegistered(), false);
    const result = checkAgentDeckMcpRegistration();
    assert.equal(result.status, "endpoint_mismatch");
    if (result.status === "endpoint_mismatch") {
      assert.equal(result.expectedPort, expectedMcpPort());
      assert.equal(result.foundPort, "9999");
      assert.equal(result.expectedHost, "127.0.0.1");
      assert.equal(result.foundHost, "127.0.0.1");
    }
  });
});

test("isAgentDeckMcpRegistered: stdio without mcp-launch args is not registered", () => {
  const configPath = writeClaudeMcpFixture({
    "agent-deck": {
      type: "stdio",
      command: "agent-deck",
      args: ["mcp"],
      env: { AGENT_DECK_MCP_PORT: expectedMcpPort(), AGENT_DECK_HOST: "127.0.0.1" },
    },
  });
  withClaudeMcpConfig(configPath, () => {
    assert.equal(isAgentDeckMcpRegistered(), false);
    assert.equal(checkAgentDeckMcpRegistration().status, "missing");
  });
});
