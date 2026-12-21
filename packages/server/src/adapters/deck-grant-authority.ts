// packages/server/src/adapters/deck-grant-authority.ts
//
// NOT-1300: the production `DeckGrantAuthority` implementations — the call to
// Agent Deck (NOT-1268 issuer interface) that local grant requests delegate
// to. Dealer never fabricates grant tokens locally (see
// `runners/scoped-grant.ts`); these adapters ask Deck to mint/revoke them:
//
// - `HttpDeckGrantAuthority` (production default): Deck's launch grant REST
//   endpoints (`POST /api/launch/deck-grants`, `POST
//   /api/launch/deck-grants/revoke`) via the guarded `fetchDeckAllowed`,
//   carrying the same dealer client headers as the playbook-patch calls.
// - `McpDeckGrantAuthority`: the Deck MCP tools `request_deck_grant` /
//   `revoke_deck_grant` over an injected deck channel (or a live MCP
//   connection). Used when a caller already injects its Deck channel into the
//   preflight — the channel *is* the Deck boundary there, so issuance rides
//   the same boundary instead of a second one.
//
// Revocation through either adapter terminally kills the bearer at Deck, so a
// holder presenting the token directly (bypassing Dealer's spawn gate) is
// still refused. Dealer additionally persists terminal tombstones
// (`DeckGrantIssuer`), covering the restart window.
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDataDir } from "../db/index.js";
import {
  DeckGrantIssuer,
  validateRemoteDeckGrantPayload,
  workerDeckBindingHeaders,
  DEFAULT_DECK_GRANT_TTL_MS,
  DECK_WORKER_BINDING,
  type DeckGrantAuthority,
  type DeckGrantScope,
  type RemoteDeckGrant,
} from "../runners/scoped-grant.js";
import { createDeckMcpTransport, getAgentDeckApiUrl, getAgentDeckMcpUrl } from "./agent-deck.js";
import { fetchDeckAllowed } from "../test-support/deck-isolation.js";

/** One tool call within a single connected MCP session (same shape as the preflight's). */
export type DeckGrantMcpCallTool = (name: string, args: Record<string, unknown>) => Promise<unknown>;

const DEALER_HEADERS = { "x-agent-deck-client": "dealer" } as const;

function issueArgs(scope: DeckGrantScope & { ttlMs?: number }): Record<string, unknown> {
  return {
    deckId: scope.deckId,
    workspace: scope.workspace,
    runtime: scope.runtime,
    sessionId: scope.sessionId ?? null,
    binding: DECK_WORKER_BINDING,
    ...(scope.ttlMs !== undefined ? { ttlMs: scope.ttlMs } : {}),
  };
}

/** Parse an authority response envelope (`{success, data}` or a bare payload). */
function authorityPayload(json: unknown): unknown {
  if (json && typeof json === "object" && "data" in json) {
    const j = json as { success?: boolean; data?: unknown; message?: string };
    if (j.success === false) throw new Error(j.message ?? "Agent Deck grant authority refused the request");
    return j.data;
  }
  return json;
}

async function postGrant(
  pathSuffix: string,
  body: Record<string, unknown>,
  deckId?: string
): Promise<unknown> {
  const res = await fetchDeckAllowed(`${getAgentDeckApiUrl()}${pathSuffix}`, {
    method: "POST",
    headers: {
      ...DEALER_HEADERS,
      "Content-Type": "application/json",
      ...(deckId ? { "x-agent-deck-deck-id": deckId } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const message =
      json && typeof json === "object" && typeof (json as { message?: unknown }).message === "string"
        ? (json as { message: string }).message
        : text.slice(0, 200);
    throw new Error(`Agent Deck grant request failed: HTTP ${res.status}${message ? ` ${message}` : ""}`);
  }
  return authorityPayload(json);
}

/**
 * Production authority: Deck's launch grant REST endpoints. `issue` asks Deck
 * to mint a scoped worker grant; `revoke` asks Deck to terminally revoke the
 * bearer so it can never be presented again — by Dealer or directly.
 */
export class HttpDeckGrantAuthority implements DeckGrantAuthority {
  async issue(scope: DeckGrantScope & { ttlMs?: number }): Promise<RemoteDeckGrant> {
    const payload = await postGrant(
      "/api/launch/deck-grants",
      { ...issueArgs(scope), ttlMs: scope.ttlMs ?? DEFAULT_DECK_GRANT_TTL_MS },
      scope.deckId
    );
    return validateRemoteDeckGrantPayload(payload);
  }

  async revoke(token: string, scope?: DeckGrantScope): Promise<void> {
    await postGrant("/api/launch/deck-grants/revoke", { token }, scope?.deckId);
  }
}

function mcpResultPayload(result: unknown, tool: string): unknown {
  const r = result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> } | null;
  const text = Array.isArray(r?.content)
    ? r.content.filter((b) => b.type === "text" && b.text).map((b) => b.text!).join("\n").trim()
    : "";
  if (r?.isError) throw new Error(`${tool} returned an error: ${text || "(no detail)"}`);
  if (!text) throw new Error(`${tool} returned an empty result`);
  return JSON.parse(text) as unknown;
}

/**
 * Deck MCP authority over an injected deck channel, or a live short-lived MCP
 * connection when no channel is injected (headers: deck + workspace for
 * issuance; the grant itself for revocation, so Deck authenticates the bearer
 * it is asked to kill).
 */
export class McpDeckGrantAuthority implements DeckGrantAuthority {
  constructor(private readonly callTool?: DeckGrantMcpCallTool) {}

  private async call(
    tool: string,
    args: Record<string, unknown>,
    liveHeaders: Record<string, string>
  ): Promise<unknown> {
    if (this.callTool) return this.callTool(tool, args);
    const mcpBase = getAgentDeckMcpUrl().replace(/\/mcp\/?$/, "");
    const transport = createDeckMcpTransport(`${mcpBase}/mcp`, liveHeaders);
    const client = new Client({ name: "agent-dealer-deck-grant", version: "0.0.1" });
    try {
      await client.connect(transport);
      return await client.callTool({ name: tool, arguments: args });
    } finally {
      // NOT-960: DELETE the server session so Deck frees it.
      await transport.terminateSession().catch(() => {});
      try {
        await client.close();
      } catch {
        // best-effort after a connection failure
      }
    }
  }

  async issue(scope: DeckGrantScope & { ttlMs?: number }): Promise<RemoteDeckGrant> {
    const result = await this.call(
      "request_deck_grant",
      issueArgs(scope),
      workerDeckBindingHeaders({ deckId: scope.deckId, workspace: scope.workspace })
    );
    return validateRemoteDeckGrantPayload(authorityPayload(mcpResultPayload(result, "request_deck_grant")));
  }

  async revoke(token: string, scope?: DeckGrantScope): Promise<void> {
    const headers = scope
      ? workerDeckBindingHeaders({ deckId: scope.deckId, workspace: scope.workspace, grantToken: token })
      : { "x-agent-deck-grant": token };
    const result = await this.call("revoke_deck_grant", { token }, headers);
    // Surface an error result; an ok result's payload carries no authority Dealer needs.
    mcpResultPayload(result, "revoke_deck_grant");
  }
}

/** HTTP authority against Agent Deck's launch grant endpoints (production). */
export function createHttpDeckGrantAuthority(): DeckGrantAuthority {
  return new HttpDeckGrantAuthority();
}

/** MCP authority over an injected deck channel (or live MCP when omitted). */
export function createMcpDeckGrantAuthority(callTool?: DeckGrantMcpCallTool): DeckGrantAuthority {
  return new McpDeckGrantAuthority(callTool);
}

/** Persisted terminal registry directory (token hashes only, never bearers). */
export function defaultGrantTombstoneDir(): string {
  return path.join(getDataDir(), "deck-grants");
}

let defaultIssuer: DeckGrantIssuer | undefined;

/**
 * The shared production issuer: local requests delegate to
 * `HttpDeckGrantAuthority`, Runner payloads adopt into the same registry, and
 * terminal state persists under the data dir so revocation survives restarts.
 */
export function getDefaultDeckGrantIssuer(): DeckGrantIssuer {
  defaultIssuer ??= new DeckGrantIssuer({
    authority: createHttpDeckGrantAuthority(),
    tombstoneDir: defaultGrantTombstoneDir(),
  });
  return defaultIssuer;
}
