// packages/server/src/adapters/agent-deck-bind.test.ts
//
// prepareWorkerDeckConnection materializes a per-attempt MCP config with deck launch
// headers (no Authorization) and verifies with get_bound_deck (NOT-106).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parse as parseToml } from "smol-toml";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-deckbind-"));

const { migrate } = await import("../db/index.js");
const { prepareWorkerDeckConnection, releaseWorkerDeckConnection, parseDeckToolResult, isDeckUnreachableError, verifyWorkerDeckConnection } =
  await import("./agent-deck-bind.js");
const { codexScopedConfigDeniesSendGate } = await import("./codex-scoped-config.js");
const { roleCeiling } = await import("@agent-dealer/shared");

/** Default worker policy: outboundMutation is false for BOTH roles (NOT-134). */
const DENIED = roleCeiling("reviewer");

migrate();

const DECK = "7eb62206-f3a3-44d1-99e5-8f40b39be084";
const WT = "/tmp/worktrees/session-a-developer";

function textResult(obj: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(obj) }] };
}

function errorResult(msg: string) {
  return { isError: true, content: [{ type: "text", text: msg }] };
}

const BASE_OPTS = {
  deckId: DECK,
  worktreePath: WT,
  runtime: "claude_code" as const,
};

test("parseDeckToolResult extracts and parses the text payload", () => {
  assert.deepEqual(parseDeckToolResult(textResult({ a: 1 })), { a: 1 });
  assert.throws(() => parseDeckToolResult({ content: [] }));
});

test("prepareWorkerDeckConnection verifies and writes a claude MCP config with deck headers, no Auth", async () => {
  let verifyCalled = false;
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    verifyCallTool: async (name) => {
      verifyCalled = true;
      assert.equal(name, "get_bound_deck");
      return textResult({ id: DECK, name: "personal-dev" });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(verifyCalled, true);
  if (result.ok) {
    assert.ok(fs.existsSync(result.mcpConfigPath));
    const written = JSON.parse(fs.readFileSync(result.mcpConfigPath, "utf8"));
    const headers = written.mcpServers["agent-deck"].headers;
    assert.equal(headers["x-agent-deck-deck-id"], DECK);
    assert.equal(headers["x-agent-deck-workspace"], WT);
    assert.equal(headers.Authorization, undefined);
    await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath });
    assert.equal(fs.existsSync(result.mcpConfigPath), false);
  }
});

// NOT-278: Muse Code settings come only from prepareMuseAttempt — the shared materializer
// must never run for Muse. Muse preflights through verifyWorkerDeckConnection instead.
test("verifyWorkerDeckConnection preflights Muse without materializing any MCP config", async () => {
  const calls: string[] = [];
  const result = await verifyWorkerDeckConnection({
    deckId: DECK,
    worktreePath: WT,
    callTool: async (name, args) => {
      calls.push(name);
      if (name === "get_bound_deck") return textResult({ id: DECK, name: "personal-dev" });
      return textResult({ id: args.playbook_id });
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["get_bound_deck"]);
});

test("verifyWorkerDeckConnection maps a wrong deck to infra_failure and silence to deck_unavailable", async () => {
  const wrong = await verifyWorkerDeckConnection({
    deckId: DECK,
    worktreePath: WT,
    callTool: async () => textResult({ id: "some-other-deck-id" }),
  });
  assert.equal(wrong.ok, false);
  if (!wrong.ok) {
    assert.equal(wrong.kind, "infra_failure");
    assert.match(wrong.reason, /returned deck some-other-deck-id, expected/);
  }
  const silent = await verifyWorkerDeckConnection({
    deckId: DECK,
    worktreePath: WT,
    callTool: async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1110"), { code: "ECONNREFUSED" });
    },
  });
  assert.equal(silent.ok, false);
  if (!silent.ok) {
    assert.equal(silent.kind, "deck_unavailable");
    assert.match(silent.reason, /unreachable/);
  }
});

test("verifyWorkerDeckConnection maps a missing configured playbook to infra_failure (NOT-278)", async () => {
  const missing = await verifyWorkerDeckConnection({
    deckId: DECK,
    worktreePath: WT,
    playbookIds: ["pb-required"],
    callTool: async (name, args) => {
      if (name === "get_bound_deck") return textResult({ id: DECK, name: "personal-dev" });
      return errorResult(`playbook ${(args as { playbook_id: string }).playbook_id} not found`);
    },
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.kind, "infra_failure");
    assert.match(missing.reason, /preflight failed/);
  }
});

test("prepareWorkerDeckConnection refuses Muse Code before writing any MCP config or verifying (NOT-278)", async () => {
  let verifyCalled = false;
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    runtime: "muse_code",
    verifyCallTool: async () => {
      verifyCalled = true;
      return textResult({ id: DECK });
    },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "infra_failure");
    assert.match(result.reason, /Muse Code does not support Agent Deck MCP/);
  }
  assert.equal(verifyCalled, false);
});

test("prepareWorkerDeckConnection rejects when get_bound_deck reports a different deck", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    verifyCallTool: async () => textResult({ id: "some-other-deck-id" }),
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "infra_failure");
    assert.match(result.reason, /returned deck some-other-deck-id, expected/);
  }
});

test("prepareWorkerDeckConnection returns infra_failure when verify fails", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    verifyCallTool: async () => errorResult("no session"),
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "infra_failure");
    assert.match(result.reason, /get_bound_deck returned an error/);
  }
});

test("prepareWorkerDeckConnection preflights every configured playbook before spawn", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    playbookIds: ["pb-review", "pb-security", "pb-review"],
    verifyCallTool: async (name, args) => {
      calls.push({ name, args });
      if (name === "get_bound_deck") return textResult({ id: DECK });
      return textResult({ id: args.playbook_id });
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    { name: "get_bound_deck", args: {} },
    { name: "get_playbook", args: { playbook_id: "pb-review" } },
    { name: "get_playbook", args: { playbook_id: "pb-security" } },
  ]);
  if (result.ok) await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath });
});

test("prepareWorkerDeckConnection fails closed when a configured playbook is unavailable", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    playbookIds: ["pb-required"],
    verifyCallTool: async (name) =>
      name === "get_bound_deck" ? textResult({ id: DECK }) : errorResult("playbook missing"),
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "infra_failure");
    assert.match(result.reason, /get_playbook\(pb-required\) returned an error/);
  }
});

test("prepareWorkerDeckConnection shares one timeout budget across all preflight calls", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    playbookIds: ["pb-one", "pb-two"],
    timeoutMs: 40,
    verifyCallTool: async (name, args) => {
      if (name === "get_bound_deck") return textResult({ id: DECK });
      await new Promise((resolve) => setTimeout(resolve, 25));
      return textResult({ id: args.playbook_id });
    },
  });

  assert.equal(result.ok, false, "the second playbook must not receive a fresh timeout budget");
  if (!result.ok) assert.match(result.reason, /40ms total preflight budget/);
});

test("prepareWorkerDeckConnection for codex_local writes http_headers (no bearer) and CODEX_HOME env", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    runtime: "codex_local",
    verifyCallTool: async () => textResult({ id: DECK }),
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.ok(fs.statSync(result.mcpConfigPath).isDirectory());
    const toml = fs.readFileSync(path.join(result.mcpConfigPath, "config.toml"), "utf8");
    assert.match(toml, /\[mcp_servers\.agent-deck\]/);
    assert.match(toml, /http_headers/);
    assert.doesNotMatch(toml, /bearer_token_env_var/);
    assert.doesNotMatch(toml, /Authorization/);
    assert.equal(result.mcpEnv?.CODEX_HOME, result.mcpConfigPath);
    assert.equal(result.mcpEnv?.AGENT_DECK_AUTHORITY_BEARER, undefined);
    await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath });
    assert.equal(fs.existsSync(result.mcpConfigPath), false);
  }
});

test("the codex scoped config carries the send-gate denial, and drops it only when policy allows", async () => {
  // NOT-134: codex has no --disallowedTools, so this file is the only place the denial
  // can exist. Both roles default to outboundMutation:false, so both get it.
  const denied = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    runtime: "codex_local",
    verifyCallTool: async () => textResult({ id: DECK }),
  });
  assert.equal(denied.ok, true);
  if (denied.ok) {
    const cfg = parseToml(fs.readFileSync(path.join(denied.mcpConfigPath, "config.toml"), "utf8")) as {
      mcp_servers: Record<
        string,
        { disabled_tools?: string[]; tools?: Record<string, { approval_mode?: string }> }
      >;
    };
    assert.deepEqual(cfg.mcp_servers["agent-deck"].disabled_tools, ["call_service_tool"]);
    // A non-interactive `codex exec` has approval policy `never`, so the reads need an
    // explicit approval_mode or the deck is configured, connected and unusable. Exactly
    // the reads — the send gate must never appear here, since that entry could undo the
    // removal above.
    const tools = cfg.mcp_servers["agent-deck"].tools ?? {};
    assert.deepEqual(Object.keys(tools).sort(), [
      "bind_workspace",
      "get_bound_deck",
      "get_playbook",
      "list_service_tools",
    ]);
    for (const t of Object.keys(tools)) assert.equal(tools[t].approval_mode, "approve");
    assert.equal(tools["call_service_tool"], undefined);
    assert.equal(codexScopedConfigDeniesSendGate(denied.mcpConfigPath), true);
    await releaseWorkerDeckConnection({ mcpConfigPath: denied.mcpConfigPath });
  }

  const allowed = await prepareWorkerDeckConnection({
    policy: { ...DENIED, outboundMutation: true },
    ...BASE_OPTS,
    runtime: "codex_local",
    verifyCallTool: async () => textResult({ id: DECK }),
  });
  assert.equal(allowed.ok, true);
  if (allowed.ok) {
    const toml = fs.readFileSync(path.join(allowed.mcpConfigPath, "config.toml"), "utf8");
    assert.doesNotMatch(toml, /disabled_tools/);
    assert.equal(codexScopedConfigDeniesSendGate(allowed.mcpConfigPath), false);
    await releaseWorkerDeckConnection({ mcpConfigPath: allowed.mcpConfigPath });
  }
});

test("prepareWorkerDeckConnection for codex_local symlinks ambient auth.json and preserves auth policy", async () => {
  const ambientCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-ambient-codex-"));
  const ambientAuthPath = path.join(ambientCodexHome, "auth.json");
  fs.writeFileSync(ambientAuthPath, JSON.stringify({ tokens: { access_token: "real-secret-token" } }));
  fs.writeFileSync(
    path.join(ambientCodexHome, "config.toml"),
    [
      'cli_auth_credentials_store = "file"',
      'chatgpt_base_url = "https://chatgpt.example.com"',
      'forced_login_method = "chatgpt"',
      'forced_chatgpt_workspace_id = "ws_123"',
      'model = "should-not-be-copied"',
      "",
    ].join("\n")
  );
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = ambientCodexHome;
  try {
    const result = await prepareWorkerDeckConnection({
    policy: DENIED,
      ...BASE_OPTS,
      runtime: "codex_local",
      verifyCallTool: async () => textResult({ id: DECK }),
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      const isolatedAuthPath = path.join(result.mcpConfigPath, "auth.json");
      assert.ok(fs.lstatSync(isolatedAuthPath).isSymbolicLink());
      assert.equal(fs.readlinkSync(isolatedAuthPath), ambientAuthPath);

      const isolated = parseToml(fs.readFileSync(path.join(result.mcpConfigPath, "config.toml"), "utf8")) as Record<string, unknown>;
      assert.equal(isolated.cli_auth_credentials_store, "file");
      assert.equal(isolated.chatgpt_base_url, "https://chatgpt.example.com");
      assert.equal(isolated.forced_login_method, "chatgpt");
      assert.equal(isolated.forced_chatgpt_workspace_id, "ws_123");
      assert.equal(isolated.model, undefined);

      const mcpServers = isolated.mcp_servers as Record<string, { http_headers?: Record<string, string> }>;
      assert.equal(mcpServers["agent-deck"].http_headers?.["x-agent-deck-deck-id"], DECK);
      assert.equal(mcpServers["agent-deck"].http_headers?.Authorization, undefined);

      await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath });
      assert.equal(fs.existsSync(result.mcpConfigPath), false);
      assert.ok(fs.existsSync(ambientAuthPath));
    }
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(ambientCodexHome, { recursive: true, force: true });
  }
});

test("prepareWorkerDeckConnection for codex_local tolerates no ambient auth.json", async () => {
  const ambientCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-ambient-codex-nokey-"));
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = ambientCodexHome;
  try {
    const result = await prepareWorkerDeckConnection({
    policy: DENIED,
      ...BASE_OPTS,
      runtime: "codex_local",
      verifyCallTool: async () => textResult({ id: DECK }),
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(fs.existsSync(path.join(result.mcpConfigPath, "auth.json")), false);
      await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath });
    }
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    fs.rmSync(ambientCodexHome, { recursive: true, force: true });
  }
});

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "test"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README"), "x\n");
  execFileSync("git", ["add", "README"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

test("prepareWorkerDeckConnection for cursor_local writes mcp.json and excludes it", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cursor-wt-"));
  initGitRepo(repo);
  try {
    const result = await prepareWorkerDeckConnection({
    policy: DENIED,
      deckId: DECK,
      worktreePath: repo,
      runtime: "cursor_local",
      verifyCallTool: async () => textResult({ id: DECK }),
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.mcpConfigPath, path.join(repo, ".cursor", "mcp.json"));
      assert.ok(fs.existsSync(result.mcpConfigPath));
      const written = JSON.parse(fs.readFileSync(result.mcpConfigPath, "utf8"));
      const headers = written.mcpServers["agent-deck"].headers;
      assert.equal(headers["x-agent-deck-deck-id"], DECK);
      assert.equal(headers.Authorization, undefined);

      const exclude = fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
      assert.match(exclude, /\/\.cursor\/mcp\.json/);

      await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath });
      assert.equal(fs.existsSync(result.mcpConfigPath), false);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("prepareWorkerDeckConnection refuses cursor_local when .cursor/mcp.json is tracked", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cursor-tracked-"));
  initGitRepo(repo);
  try {
    fs.mkdirSync(path.join(repo, ".cursor"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".cursor", "mcp.json"), "{}\n");
    execFileSync("git", ["add", ".cursor/mcp.json"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "track mcp"], { cwd: repo, stdio: "ignore" });

    const result = await prepareWorkerDeckConnection({
    policy: DENIED,
      deckId: DECK,
      worktreePath: repo,
      runtime: "cursor_local",
      verifyCallTool: async () => textResult({ id: DECK }),
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.kind, "infra_failure");
      assert.match(result.reason, /tracked/);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// NOT-136: unreachable deck vs. a deck that answered with an error.
// ---------------------------------------------------------------------------

/** What node's fetch actually throws when nothing is listening on the deck port. */
function fetchFailed(code: string): Error {
  const err = new TypeError("fetch failed");
  (err as { cause?: unknown }).cause = Object.assign(new Error(`connect ${code} 127.0.0.1:1110`), { code });
  return err;
}

test("isDeckUnreachableError separates transport death from a deck-reported error", () => {
  assert.equal(isDeckUnreachableError(fetchFailed("ECONNREFUSED")), true);
  assert.equal(isDeckUnreachableError(Object.assign(new Error("boom"), { code: "ENOTFOUND" })), true);
  assert.equal(
    isDeckUnreachableError(new AggregateError([Object.assign(new Error("x"), { code: "ECONNREFUSED" })], "all failed")),
    true
  );

  // Anything the deck itself produced must stay a real failure.
  assert.equal(isDeckUnreachableError(new Error("Error POSTing to endpoint (HTTP 500): boom")), false);
  assert.equal(isDeckUnreachableError(new Error("get_bound_deck returned an error: no session")), false);
  assert.equal(isDeckUnreachableError(new Error("invalid_token")), false);
  assert.equal(isDeckUnreachableError(null), false);
});

test("an HTTP status beats a transport-looking message — the deck answered", () => {
  // The SDK pastes the response body into the error message, so a deck that is up and
  // returns 500 with the body `fetch failed` (NOT-101's shape, reported over HTTP) throws
  // something that reads exactly like a dead port. The status proves bytes came back.
  assert.equal(
    isDeckUnreachableError(new StreamableHTTPError(500, "Error POSTing to endpoint: fetch failed")),
    false
  );
  assert.equal(
    isDeckUnreachableError(new StreamableHTTPError(502, "Error POSTing to endpoint: ECONNREFUSED upstream")),
    false
  );
  // Structural, not instanceof-dependent: a numeric status anywhere in the chain is enough.
  assert.equal(isDeckUnreachableError(Object.assign(new Error("fetch failed"), { status: 503 })), false);
  assert.equal(
    isDeckUnreachableError(new Error("connect failed", { cause: Object.assign(new Error("fetch failed"), { code: 500 }) })),
    false
  );
  // …and it does not swallow the real thing: a string code is a transport code, not a status.
  assert.equal(isDeckUnreachableError(fetchFailed("ECONNREFUSED")), true);
});

test("preflight defers only when nothing answered, never on an HTTP error body", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    verifyCallTool: async () => {
      throw new StreamableHTTPError(500, "Error POSTing to endpoint: fetch failed");
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "infra_failure");
    assert.match(result.reason, /preflight failed: Streamable HTTP error/);
  }
});

test("preflight against a dead deck returns deck_unavailable, not infra_failure", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    verifyCallTool: async () => {
      throw fetchFailed("ECONNREFUSED");
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "deck_unavailable");
    assert.match(result.reason, /Agent Deck is unreachable — fetch failed/);
  }
});

test("preflight that exhausts its budget with no answer is deck_unavailable", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    timeoutMs: 20,
    verifyCallTool: () => new Promise(() => {}),
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "deck_unavailable");
    assert.match(result.reason, /total preflight budget/);
  }
});

test("a reachable deck that answers with an HTTP error still fails the attempt", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    verifyCallTool: async () => {
      throw new Error("Error POSTing to endpoint (HTTP 500): internal error");
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "infra_failure");
    assert.match(result.reason, /preflight failed: Error POSTing/);
  }
});

test("a deck that answers, reporting its own upstream as dead, is not mistaken for a dead deck", async () => {
  // NOT-101's shape: the deck is up and replies, but a proxied MCP service behind it is
  // down, so its `isError` text is the literal string a dead port produces. Classifying on
  // prose would defer this forever; it is a real deck error and must spend the attempt.
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    verifyCallTool: async () => errorResult("fetch failed"),
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.kind, "infra_failure");
    assert.match(result.reason, /preflight failed: get_bound_deck returned an error: fetch failed/);
  }
});

test("a deck that loses the connection mid-playbook is deck_unavailable", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    playbookIds: ["pb-review"],
    verifyCallTool: async (name) => {
      if (name === "get_bound_deck") return textResult({ id: DECK });
      throw fetchFailed("ECONNRESET");
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.kind, "deck_unavailable");
});

// NOT-305: every new worker session persists an opaque Deck correlation UUID before
// spawn, and every runtime launch config carries it as the exact
// `x-agent-deck-correlation-id` observability header (never authority).
const CORRELATION_ID = "aaaaaaaa-1111-4111-a111-aaaaaaaaaaaa";

test("prepareWorkerDeckConnection writes the exact correlation header for claude_code", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    correlationId: CORRELATION_ID,
    verifyCallTool: async (name) => {
      assert.equal(name, "get_bound_deck");
      return textResult({ id: DECK, name: "personal-dev" });
    },
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const written = JSON.parse(fs.readFileSync(result.mcpConfigPath, "utf8"));
    const headers = written.mcpServers["agent-deck"].headers;
    assert.equal(headers["x-agent-deck-correlation-id"], CORRELATION_ID);
    await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath });
  }
});

test("prepareWorkerDeckConnection omits the correlation header when the session has none", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    verifyCallTool: async () => textResult({ id: DECK, name: "personal-dev" }),
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const written = JSON.parse(fs.readFileSync(result.mcpConfigPath, "utf8"));
    const headers = written.mcpServers["agent-deck"].headers;
    assert.equal("x-agent-deck-correlation-id" in headers, false);
    await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath });
  }
});

test("prepareWorkerDeckConnection writes the exact correlation header for codex_local", async () => {
  const result = await prepareWorkerDeckConnection({
    policy: DENIED,
    ...BASE_OPTS,
    runtime: "codex_local",
    correlationId: CORRELATION_ID,
    verifyCallTool: async () => textResult({ id: DECK }),
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const toml = fs.readFileSync(path.join(result.mcpConfigPath, "config.toml"), "utf8");
    assert.match(toml, new RegExp(`x-agent-deck-correlation-id = "${CORRELATION_ID}"`));
    await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath });
  }
});

test("prepareWorkerDeckConnection writes the exact correlation header for cursor_local", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cursor-correlation-"));
  initGitRepo(repo);
  try {
    const result = await prepareWorkerDeckConnection({
      policy: DENIED,
      deckId: DECK,
      worktreePath: repo,
      runtime: "cursor_local",
      correlationId: CORRELATION_ID,
      verifyCallTool: async () => textResult({ id: DECK }),
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      const written = JSON.parse(fs.readFileSync(result.mcpConfigPath, "utf8"));
      assert.equal(written.mcpServers["agent-deck"].headers["x-agent-deck-correlation-id"], CORRELATION_ID);
      await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// NOT-1336: Deck-issued Runner grant contract (adapter + validator only).
// One logical scenario: a contract-shaped transport double verifies the
// trusted-local dispatcher call (run/submitter/workspace/deck/worker profile,
// bounded expiry, revoke by issued ID); denied calls fail closed without
// logging secrets; Runner-supplied grants validate without minting.
// ---------------------------------------------------------------------------

test("NOT-1336 Deck job-grant adapter issues, validates and revokes by issued ID; mis-scoped or denied calls fail closed without secrets", async () => {
  const mod = await import("./agent-deck-grant.js").catch((err) => {
    assert.fail(`agent-deck-grant adapter module must exist: ${(err as Error).message}`);
  });
  const {
    buildDeckJobGrantRequest,
    issueDeckJobGrant,
    revokeDeckJobGrant,
    runIdForDealerSession,
    validateDeckJobGrant,
    DECK_JOB_GRANT_MAX_TTL_MS,
  } = mod as typeof import("./agent-deck-grant.js");

  // Virtual time: every expiry assertion below is pinned to NOW.
  const NOW = Date.parse("2026-12-20T12:00:00.000Z");
  const SESSION = "11111111-2222-4333-8444-555555555555";
  const SECRET = "adg_test_secret_must_never_be_logged";
  const GRANT_ID = "ag_99999999-8888-4777-8666-555555555555";
  const expected = {
    runId: runIdForDealerSession(SESSION),
    submitter: "dealer-dispatcher",
    workspace: WT,
    deckId: DECK,
    workerProfile: "claude_code",
    sessionId: SESSION,
  };
  assert.equal(expected.runId, SESSION, "Dealer session maps explicitly to the contractual run identity");
  assert.throws(() => runIdForDealerSession("  "), /session/i);

  const grantBody = {
    id: GRANT_ID,
    runId: expected.runId,
    submitter: expected.submitter,
    workspace: expected.workspace,
    deckId: expected.deckId,
    workerProfile: expected.workerProfile,
    sessionId: SESSION,
    expiresAt: new Date(NOW + 3_600_000).toISOString(),
  };
  const issuedJson = { success: true, data: { grant: grantBody, token: SECRET } };

  type FetchCall = { url: string; init: RequestInit };
  const calls: FetchCall[] = [];
  const okFetch = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return { ok: true, status: 201, json: async () => issuedJson, text: async () => JSON.stringify(issuedJson) } as Response;
  };

  const request = buildDeckJobGrantRequest({
    dealerSessionId: SESSION,
    submitter: expected.submitter,
    workspace: expected.workspace,
    deckId: expected.deckId,
    workerProfile: expected.workerProfile,
    expiresAtMs: NOW + 3_600_000,
    nowMs: NOW,
  });
  assert.equal(request.runId, SESSION);
  assert.throws(
    () => buildDeckJobGrantRequest({ dealerSessionId: SESSION, submitter: expected.submitter, workspace: WT, deckId: DECK, workerProfile: "claude_code", expiresAtMs: NOW + DECK_JOB_GRANT_MAX_TTL_MS + 1, nowMs: NOW }),
    /expiry|bounded/i,
    "an unbounded expiry is refused before any transport call",
  );
  assert.equal(calls.length, 0);

  const grant = await issueDeckJobGrant(request, { fetchFn: okFetch, nowMs: NOW });
  assert.equal(grant.id, GRANT_ID, "data.grant.id is parsed as the issued grant id");
  assert.equal(grant.token, SECRET, "data.token is parsed separately as the bearer");
  assert.notEqual(grant.id, grant.token);
  assert.equal(grant.expiresAtMs, NOW + 3_600_000);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /\/api\/agent-grants$/);
  const sentHeaders = calls[0]!.init.headers as Record<string, string>;
  assert.equal(sentHeaders["x-agent-deck-client"], "dealer", "trusted-local dispatcher authentication rides the guarded transport");
  assert.equal(sentHeaders.Authorization, undefined, "no worker/admin bearer is invented");
  const sentBody = JSON.parse(String(calls[0]!.init.body));
  assert.deepEqual(
    { runId: sentBody.runId, submitter: sentBody.submitter, workspace: sentBody.workspace, deckId: sentBody.deckId, workerProfile: sentBody.workerProfile },
    { runId: SESSION, submitter: expected.submitter, workspace: WT, deckId: DECK, workerProfile: "claude_code" },
  );
  assert.equal(sentBody.expiresAt, new Date(NOW + 3_600_000).toISOString());

  // Runner-supplied grants validate without minting (pure validator, no fetch).
  const adopted = validateDeckJobGrant({ grant: grantBody, token: SECRET }, expected, NOW);
  assert.equal(adopted.id, GRANT_ID);
  const reject = (label: string, mutate: (g: Record<string, unknown>) => void) => {
    const tampered = { ...grantBody } as Record<string, unknown>;
    mutate(tampered);
    assert.throws(() => validateDeckJobGrant({ grant: tampered, token: SECRET }, expected, NOW), Error, label);
  };
  reject("stale grant is rejected", (g) => { g.expiresAt = new Date(NOW - 1).toISOString(); });
  reject("unbounded grant is rejected", (g) => { g.expiresAt = new Date(NOW + DECK_JOB_GRANT_MAX_TTL_MS + 1).toISOString(); });
  reject("wrong deck is rejected", (g) => { g.deckId = "some-other-deck"; });
  reject("wrong workspace is rejected", (g) => { g.workspace = "/tmp/elsewhere"; });
  reject("wrong worker profile is rejected", (g) => { g.workerProfile = "codex_local"; });
  reject("wrong submitter is rejected", (g) => { g.submitter = "mallory"; });
  reject("wrong run is rejected", (g) => { g.runId = "99999999-0000-4000-8000-000000000000"; });
  reject("null session when session-bound is rejected", (g) => { g.sessionId = null; });
  reject("missing requested identity is rejected", (g) => { delete g.submitter; });
  assert.throws(() => validateDeckJobGrant({ grant: grantBody, token: " " }, expected, NOW), /token/i);

  // Revoke by issued ID (never by bearer).
  const revokeFetch = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ success: true, data: { revoked: true } }), text: async () => "{}" } as Response;
  };
  await revokeDeckJobGrant(GRANT_ID, { fetchFn: revokeFetch });
  const revokeCall = calls[calls.length - 1]!;
  assert.match(revokeCall.url, new RegExp(`/api/agent-grants/${GRANT_ID}/revoke$`));
  assert.equal(String(revokeCall.init.body ?? ""), "", "revoke carries no bearer body");
  await assert.rejects(() => revokeDeckJobGrant(" ", { fetchFn: revokeFetch }), /grant id/i);

  // Denied calls fail closed and never surface the secret they were handed.
  const logged: string[] = [];
  const origError = console.error;
  const origWarn = console.warn;
  const origLog = console.log;
  console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  console.warn = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  console.log = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  try {
    const deniedFetch = async () =>
      ({ ok: false, status: 403, json: async () => ({ success: false, error: `denied ${SECRET}` }), text: async () => `denied ${SECRET}` }) as Response;
    await assert.rejects(() => issueDeckJobGrant(request, { fetchFn: deniedFetch, nowMs: NOW }));
    await assert.rejects(() => revokeDeckJobGrant(GRANT_ID, { fetchFn: deniedFetch }));
  } finally {
    console.error = origError;
    console.warn = origWarn;
    console.log = origLog;
  }
  assert.equal(logged.join("\n").includes(SECRET), false, "denied calls log no secrets");
});
