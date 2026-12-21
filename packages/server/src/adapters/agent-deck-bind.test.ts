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
import { createHash } from "node:crypto";
import { parse as parseToml } from "smol-toml";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-deckbind-"));

const { migrate } = await import("../db/index.js");
const { prepareWorkerDeckConnection, releaseWorkerDeckConnection, parseDeckToolResult, isDeckUnreachableError, verifyWorkerDeckConnection } =
  await import("./agent-deck-bind.js");
const { codexScopedConfigDeniesSendGate } = await import("./codex-scoped-config.js");
const { createFakeWorkerDeckGrantIssuer } = await import("../test-support/worker-grant-fake.js");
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

/** NOT-1338: the test Deck issues scoped grants in-memory — Dealer never mints tokens. */
const fakeGrants = createFakeWorkerDeckGrantIssuer();

const BASE_OPTS = {
  deckId: DECK,
  worktreePath: WT,
  runtime: "claude_code" as const,
  grantIssuer: fakeGrants,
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
    // NOT-1338: the scoped grant rides the config (never Authorization/admin).
    assert.equal(headers["x-agent-deck-grant"], result.deckGrant.token);
    await releaseWorkerDeckConnection({ mcpConfigPath: result.mcpConfigPath, deckGrant: result.deckGrant });
    assert.equal(fs.existsSync(result.mcpConfigPath), false);
    assert.ok(fakeGrants.cleanupIds.includes(result.deckGrant.id), "release revokes the attempt grant");
  }
});

// NOT-278: Muse Code settings come only from prepareMuseAttempt — the shared materializer
// must never run for Muse. Muse preflights through verifyWorkerDeckConnection instead.
test("verifyWorkerDeckConnection preflights Muse without materializing any MCP config", async () => {
  const calls: string[] = [];
  const result = await verifyWorkerDeckConnection({
    deckId: DECK,
    worktreePath: WT,
    grantIssuer: fakeGrants,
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
    grantIssuer: fakeGrants,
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
    grantIssuer: fakeGrants,
    callTool: async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1110"), { code: "ECONNREFUSED" });
    },
  });
  assert.equal(silent.ok, false);
  if (!silent.ok) {
    assert.equal(silent.kind, "deck_unavailable");
    assert.match(silent.reason, /unreachable/);
  }
  // NOT-1338: wrong-deck and transport-error paths both revoked their grants.
  assert.ok(fakeGrants.cleanupIds.includes(fakeGrants.issuedIds.at(-2)!), "wrong-deck grant revoked");
  assert.ok(fakeGrants.cleanupIds.includes(fakeGrants.issuedIds.at(-1)!), "transport-error grant revoked");
});

test("verifyWorkerDeckConnection maps a missing configured playbook to infra_failure (NOT-278)", async () => {
  const flakyGrants = createFakeWorkerDeckGrantIssuer({ failRevoke: true });
  const missing = await verifyWorkerDeckConnection({
    deckId: DECK,
    worktreePath: WT,
    grantIssuer: flakyGrants,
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
    // NOT-1338: revocation could not reach the authority — pending cleanup surfaces.
    assert.match(missing.reason, /pending durable retry/);
  }
  assert.deepEqual(flakyGrants.pendingIds, [flakyGrants.issuedIds[0]]);

  // NOT-1338 repair: a revocation *storage* failure persisted no pending
  // row, so it must never surface as durable pending cleanup. The verify
  // failure path throws the storage error (grant id named, ownership kept)
  // instead of returning an infra_failure reason claiming a retry exists.
  const storageGrants = createFakeWorkerDeckGrantIssuer({ failRevokeStorage: true });
  await assert.rejects(
    verifyWorkerDeckConnection({
      deckId: DECK,
      worktreePath: WT,
      grantIssuer: storageGrants,
      callTool: async () => textResult({ id: "some-other-deck-id" }),
    }),
    (err: unknown) => {
      assert.match((err as Error).message, /deck_job_grant_storage_error/);
      assert.match((err as Error).message, new RegExp(storageGrants.issuedIds[0]!));
      assert.doesNotMatch((err as Error).message, /pending durable retry/);
      return true;
    },
    "storage failure on the failure path throws instead of claiming durable pending",
  );
  assert.deepEqual(storageGrants.pendingIds, [], "no pending row was persisted");
  assert.equal(storageGrants.cleanupIds.includes(storageGrants.issuedIds[0]!), false);

  // Release path: the config file is still deleted, but the storage error
  // throws so the caller retains the grant instead of losing ownership.
  const prepared = await prepareWorkerDeckConnection({
    policy: DENIED,
    deckId: DECK,
    worktreePath: WT,
    runtime: "claude_code" as const,
    grantIssuer: storageGrants,
    verifyCallTool: async () => textResult({ id: DECK }),
  });
  assert.equal(prepared.ok, true);
  if (prepared.ok) {
    await assert.rejects(
      releaseWorkerDeckConnection({ mcpConfigPath: prepared.mcpConfigPath, deckGrant: prepared.deckGrant }),
      /deck_job_grant_storage_error/,
      "release storage failure throws instead of logging a false pending claim",
    );
    assert.equal(fs.existsSync(prepared.mcpConfigPath), false, "config deleted despite the storage failure");
    assert.equal(prepared.deckGrant.grantState, "active", "grant not marked revoked — caller keeps ownership to retry");
    assert.deepEqual(storageGrants.pendingIds, [], "still no pending row after release storage failure");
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
  // NOT-1338: the timeout path revoked its grant before losing ownership.
  assert.ok(fakeGrants.cleanupIds.includes(fakeGrants.issuedIds.at(-1)!), "timeout grant revoked");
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
    grantIssuer: fakeGrants,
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
    grantIssuer: fakeGrants,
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

// ---------------------------------------------------------------------------
// NOT-1336: Deck-issued Runner grant contract (adapter + validator only).
// One logical scenario: a contract-shaped transport double verifies the
// trusted-dispatcher call (box admin Bearer + dispatcher id, Deck main wire
// fields label/defaultDeck/runId/workspaceRoot/profile/submitter, Deck-fixed
// five-minute expiry, revoke by issued ID); denied calls fail closed without
// logging secrets; Runner-supplied grants validate without minting.
// ---------------------------------------------------------------------------

test("NOT-1336 Deck job-grant adapter issues, validates and revokes by issued ID; mis-scoped or denied calls fail closed without secrets", async () => {
  const mod = await import("./agent-deck-grant.js").catch((err) => {
    assert.fail(`agent-deck-grant adapter module must exist: ${(err as Error).message}`);
  });
  // Loose structural typing: the red run compiles this file against the
  // pre-fix adapter, so failures must be behavioral assertions, not types.
  const {
    buildDeckJobGrantRequest,
    issueDeckJobGrant,
    revokeDeckJobGrant,
    runIdForDealerSession,
    validateDeckJobGrant,
    DECK_JOB_GRANT_MAX_TTL_MS,
  } = mod as unknown as {
    buildDeckJobGrantRequest: (opts: Record<string, unknown>) => Record<string, unknown>;
    issueDeckJobGrant: (req: Record<string, unknown>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
    revokeDeckJobGrant: (id: string, opts: Record<string, unknown>) => Promise<void>;
    runIdForDealerSession: (s: string) => string;
    validateDeckJobGrant: (issued: { grant: unknown; token: unknown }, expected: Record<string, unknown>, nowMs: number) => Record<string, unknown>;
    DECK_JOB_GRANT_MAX_TTL_MS: number;
  };

  // Virtual time: every expiry assertion below is pinned to NOW.
  const NOW = Date.parse("2026-12-20T12:00:00.000Z");
  const SESSION = "11111111-2222-4333-8444-555555555555";
  const ADMIN_SECRET = "box-admin-secret-for-test-only";
  const DISPATCHER_ID = "agent-dealer";
  const GRANT_ID = "ag_99999999-8888-4777-8666-555555555555";
  const SECRET = `adg_${GRANT_ID}_test_secret_must_never_be_logged`;
  const AUTH = { adminSecret: ADMIN_SECRET, dispatcherId: DISPATCHER_ID };
  // Deck fixes Runner expiry at five minutes; Dealer never supplies expiresAt.
  assert.equal(DECK_JOB_GRANT_MAX_TTL_MS, 5 * 60 * 1000, "Runner grant lifetime is Deck-fixed at five minutes");

  const expected = {
    label: "dealer-runner-grant",
    defaultDeck: DECK,
    runId: runIdForDealerSession(SESSION),
    workspaceRoot: WT,
    profile: "edit" as const,
    submitter: "dealer-dispatcher",
    sessionId: SESSION,
  };
  assert.equal(expected.runId, SESSION, "Dealer session maps explicitly to the contractual run identity");
  assert.throws(() => runIdForDealerSession("  "), /session/i);

  const grantBody = {
    id: GRANT_ID,
    // Deck's persisted Runner-grant identity/scope (v1 contract).
    grantKind: "runner",
    allowedDecks: [DECK],
    label: expected.label,
    defaultDeck: expected.defaultDeck,
    runId: expected.runId,
    workspaceRoot: expected.workspaceRoot,
    profile: expected.profile,
    submitter: expected.submitter,
    sessionId: SESSION,
    expiresAt: new Date(NOW + 300_000).toISOString(),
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
    label: expected.label,
    defaultDeck: expected.defaultDeck,
    workspaceRoot: expected.workspaceRoot,
    profile: expected.profile,
    submitter: expected.submitter,
    sessionId: SESSION,
  });
  assert.equal(request.runId, SESSION);
  assert.equal("expiresAt" in request, false, "Dealer never supplies expiresAt; Deck fixes Runner expiry");
  assert.throws(
    () => buildDeckJobGrantRequest({ dealerSessionId: SESSION, label: expected.label, defaultDeck: DECK, workspaceRoot: WT, profile: "claude_code" as never, submitter: expected.submitter }),
    /profile/i,
    "only Deck profile readonly|edit is accepted",
  );
  assert.throws(
    () => buildDeckJobGrantRequest({ dealerSessionId: SESSION, label: " ", defaultDeck: DECK, workspaceRoot: WT, profile: "edit", submitter: expected.submitter }),
    /label/i,
    "a missing label is refused before any transport call",
  );
  assert.equal(calls.length, 0);

  const grant = await issueDeckJobGrant(request, { fetchFn: okFetch, nowMs: NOW, ...AUTH });
  assert.equal(grant.id, GRANT_ID, "data.grant.id is parsed as the issued grant id");
  assert.equal(grant.token, SECRET, "data.token is parsed separately as the bearer");
  assert.notEqual(grant.id, grant.token);
  assert.equal(grant.expiresAtMs, NOW + 300_000);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /\/api\/agent-grants$/);
  const sentHeaders = calls[0]!.init.headers as Record<string, string>;
  assert.equal(sentHeaders.Authorization, `Bearer ${ADMIN_SECRET}`, "create presents the box admin secret as Bearer");
  assert.equal(sentHeaders["x-agent-deck-dispatcher-id"], DISPATCHER_ID, "create identifies the trusted dispatcher");
  assert.equal(sentHeaders["x-agent-deck-client"], undefined, "x-agent-deck-client is not authentication");
  const sentBody = JSON.parse(String(calls[0]!.init.body));
  assert.deepEqual(
    sentBody,
    {
      label: expected.label,
      defaultDeck: DECK,
      runId: SESSION,
      workspaceRoot: WT,
      profile: "edit",
      submitter: expected.submitter,
    },
    "wire body is exactly Deck main's Runner-grant shape",
  );

  // Missing dispatcher credentials fail closed before any transport call.
  const savedAdmin = process.env.AGENT_DECK_ADMIN_SECRET;
  const savedDispatcher = process.env.AGENT_DECK_DISPATCHER_ID;
  delete process.env.AGENT_DECK_ADMIN_SECRET;
  delete process.env.AGENT_DECK_DISPATCHER_ID;
  try {
    await assert.rejects(
      () => issueDeckJobGrant(request, { fetchFn: okFetch, nowMs: NOW }),
      /dispatcher|credential|admin/i,
      "issue without dispatcher credentials fails closed",
    );
    await assert.rejects(
      () => revokeDeckJobGrant(GRANT_ID, { fetchFn: okFetch }),
      /dispatcher|credential|admin/i,
      "revoke without dispatcher credentials fails closed",
    );
  } finally {
    if (savedAdmin !== undefined) process.env.AGENT_DECK_ADMIN_SECRET = savedAdmin;
    if (savedDispatcher !== undefined) process.env.AGENT_DECK_DISPATCHER_ID = savedDispatcher;
  }
  assert.equal(calls.length, 1, "unauthenticated calls never reach the transport");

  // Expiry is bounded from Deck's issuance, not Dealer's request: a grant
  // minted 2s after the request carries expiresAt = mint + 5min — beyond
  // requestNow + 5min, yet exactly bounded at response time. The response-
  // time clock (nowFn, consulted after Deck answers) must accept it, while
  // the same payload measured at request time stays rejected as unbounded.
  let virtualNow = NOW;
  const slowFetch = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    virtualNow = NOW + 2_000;
    const minted = { ...grantBody, expiresAt: new Date(virtualNow + 300_000).toISOString() };
    const payload = { success: true, data: { grant: minted, token: SECRET } };
    return { ok: true, status: 201, json: async () => payload, text: async () => JSON.stringify(payload) } as Response;
  };
  const slowGrant = await issueDeckJobGrant(request, { fetchFn: slowFetch, nowMs: NOW, nowFn: () => virtualNow, ...AUTH });
  assert.equal(slowGrant.expiresAtMs, NOW + 2_000 + 300_000, "slow-minted grant is accepted at response time");
  await assert.rejects(
    () => issueDeckJobGrant(request, { fetchFn: slowFetch, nowMs: NOW, ...AUTH }),
    /unbounded|exceeds/i,
    "the same grant measured at request time exceeds the five-minute bound",
  );

  // Runner-supplied grants validate without minting (pure validator, no fetch).
  const adopted = validateDeckJobGrant({ grant: grantBody, token: SECRET }, expected, NOW);
  assert.equal(adopted.id, GRANT_ID);
  assert.equal(adopted.workspaceRoot, WT);
  assert.equal(adopted.defaultDeck, DECK);
  assert.equal(adopted.profile, "edit");
  assert.equal(adopted.grantKind, "runner", "adopted grant identifies itself as a Runner grant");
  assert.deepEqual(adopted.allowedDecks, [DECK], "adopted grant is scoped to exactly the requested deck");
  const reject = (label: string, mutate: (g: Record<string, unknown>) => void) => {
    const tampered = { ...grantBody } as Record<string, unknown>;
    mutate(tampered);
    assert.throws(() => validateDeckJobGrant({ grant: tampered, token: SECRET }, expected, NOW), Error, label);
  };
  reject("stale grant is rejected", (g) => { g.expiresAt = new Date(NOW - 1).toISOString(); });
  reject("grant beyond the five-minute Runner window is rejected", (g) => { g.expiresAt = new Date(NOW + 300_001).toISOString(); });
  reject("wrong default deck is rejected", (g) => { g.defaultDeck = "some-other-deck"; });
  reject("wrong workspace root is rejected", (g) => { g.workspaceRoot = "/tmp/elsewhere"; });
  reject("wrong profile is rejected", (g) => { g.profile = "readonly"; });
  reject("non-contract profile is rejected", (g) => { g.profile = "admin"; });
  reject("wrong label is rejected", (g) => { g.label = "other-label"; });
  reject("wrong submitter is rejected", (g) => { g.submitter = "mallory"; });
  reject("wrong run is rejected", (g) => { g.runId = "99999999-0000-4000-8000-000000000000"; });
  reject("null session when session-bound is rejected", (g) => { g.sessionId = null; });
  reject("missing requested identity is rejected", (g) => { delete g.submitter; });
  reject("missing label is rejected", (g) => { delete g.label; });
  reject("non-Runner grant kind is rejected", (g) => { g.grantKind = "admin"; });
  reject("missing grant kind is rejected", (g) => { delete g.grantKind; });
  reject("broadened allowed decks are rejected", (g) => { g.allowedDecks = [DECK, "some-other-deck"]; });
  reject("wrong single allowed deck is rejected", (g) => { g.allowedDecks = ["some-other-deck"]; });
  reject("missing allowed decks is rejected", (g) => { delete g.allowedDecks; });
  assert.throws(() => validateDeckJobGrant({ grant: grantBody, token: " " }, expected, NOW), /token/i);

  const otherId = "ag_00000000-8888-4777-8666-555555555555";
  for (const token of [SECRET.replace(GRANT_ID, otherId), "malformed", `adg_${GRANT_ID}_`, `${SECRET} space`]) {
    assert.throws(
      () => validateDeckJobGrant({ grant: grantBody, token }, expected, NOW),
      { message: "deck_job_grant_scope_mismatch: token does not match grant id" },
      "a different grant's bearer or malformed token is rejected without echoing secrets",
    );
  }

  // Revoke by issued ID (never by bearer), authenticated as the dispatcher.
  const revokeFetch = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ success: true, data: { id: GRANT_ID, revoked: true } }), text: async () => "{}" } as Response;
  };
  await revokeDeckJobGrant(GRANT_ID, { fetchFn: revokeFetch, ...AUTH });
  const revokeCall = calls[calls.length - 1]!;
  assert.match(revokeCall.url, new RegExp(`/api/agent-grants/${GRANT_ID}/revoke$`));
  assert.equal(String(revokeCall.init.body ?? ""), "", "revoke carries no bearer body");
  const revokeHeaders = revokeCall.init.headers as Record<string, string>;
  assert.equal(revokeHeaders.Authorization, `Bearer ${ADMIN_SECRET}`, "revoke presents the box admin secret as Bearer");
  assert.equal(revokeHeaders["x-agent-deck-dispatcher-id"], DISPATCHER_ID, "revoke identifies the trusted dispatcher");
  await assert.rejects(() => revokeDeckJobGrant(" ", { fetchFn: revokeFetch, ...AUTH }), /grant id/i);

  // Revocation needs Deck's affirmative success envelope — a bare 2xx is not proof.
  const bareRevoke = (payload: unknown) => async () =>
    ({ ok: true, status: 200, json: async () => payload, text: async () => "{}" }) as Response;
  await assert.rejects(() => revokeDeckJobGrant(GRANT_ID, { fetchFn: bareRevoke({}), ...AUTH }), /revoke/i, "empty-object revoke is not acknowledged revocation");
  await assert.rejects(() => revokeDeckJobGrant(GRANT_ID, { fetchFn: bareRevoke({ success: true }), ...AUTH }), /revoke/i, "success without revoke data is not acknowledged revocation");
  await assert.rejects(() => revokeDeckJobGrant(GRANT_ID, { fetchFn: bareRevoke({ success: true, data: {} }), ...AUTH }), /revoke/i, "empty revoke data is not acknowledged revocation");
  await assert.rejects(
    () => revokeDeckJobGrant(GRANT_ID, { fetchFn: bareRevoke({ success: true, data: { id: "some-other-grant", revoked: true } }), ...AUTH }),
    /revoke/i,
    "revoking a different grant id is not acknowledged",
  );
  await assert.rejects(() => revokeDeckJobGrant(GRANT_ID, { fetchFn: bareRevoke({ success: false, data: { id: GRANT_ID, revoked: true } }), ...AUTH }), /revoke/i);

  // Trusted-local transport only: a non-loopback Deck endpoint must fail
  // before any authenticated fetch, so the box admin secret is never sent
  // off-box. The endpoint is registered test-owned so the test-isolation
  // guard admits the resolver — the grant transport's own loopback check
  // is what must refuse it (in production no test guard is active).
  const { registerTestOwnedDeckUrl } = await import("../test-support/deck-isolation.js");
  const REMOTE_DECK_URL = "https://deck.remote.example:9999";
  registerTestOwnedDeckUrl(REMOTE_DECK_URL);
  const callsBeforeRemote = calls.length;
  const savedApiUrl = process.env.AGENT_DECK_API_URL;
  process.env.AGENT_DECK_API_URL = REMOTE_DECK_URL;
  try {
    const assertLocalOnly = (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.match(msg, /local/i, "non-local endpoint rejection names the trusted-local requirement");
      assert.equal(msg.includes(ADMIN_SECRET), false, "non-local rejection never echoes the admin secret");
      return true;
    };
    await assert.rejects(() => issueDeckJobGrant(request, { fetchFn: okFetch, nowMs: NOW, ...AUTH }), assertLocalOnly, "issue to a non-local Deck endpoint fails closed");
    await assert.rejects(() => revokeDeckJobGrant(GRANT_ID, { fetchFn: revokeFetch, ...AUTH }), assertLocalOnly, "revoke to a non-local Deck endpoint fails closed");
  } finally {
    if (savedApiUrl !== undefined) process.env.AGENT_DECK_API_URL = savedApiUrl;
    else delete process.env.AGENT_DECK_API_URL;
  }
  assert.equal(calls.length, callsBeforeRemote, "non-local endpoint calls never reach the transport");

  // Denied calls fail closed and never surface either secret they were handed.
  const logged: string[] = [];
  const origError = console.error;
  const origWarn = console.warn;
  const origLog = console.log;
  console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  console.warn = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  console.log = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  try {
    const deniedFetch = async () =>
      ({ ok: false, status: 403, json: async () => ({ success: false, error: `denied ${SECRET} ${ADMIN_SECRET}` }), text: async () => `denied ${SECRET} ${ADMIN_SECRET}` }) as Response;
    await assert.rejects(
      () => issueDeckJobGrant(request, { fetchFn: deniedFetch, nowMs: NOW, ...AUTH }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes(SECRET), false, "issue denial never echoes the grant bearer");
        assert.equal(msg.includes(ADMIN_SECRET), false, "issue denial never echoes the admin secret");
        return true;
      },
    );
    await assert.rejects(
      () => revokeDeckJobGrant(GRANT_ID, { fetchFn: deniedFetch, ...AUTH }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes(SECRET), false);
        assert.equal(msg.includes(ADMIN_SECRET), false, "revoke denial never echoes the admin secret");
        return true;
      },
    );
  } finally {
    console.error = origError;
    console.warn = origWarn;
    console.log = origLog;
  }
  assert.equal(logged.join("\n").includes(SECRET), false, "denied calls log no grant secrets");
  assert.equal(logged.join("\n").includes(ADMIN_SECRET), false, "denied calls log no admin secret");
});

// ---------------------------------------------------------------------------
// NOT-1337: pending Dealer grant revocations survive restart. One logical
// scenario: cleanup persists the nonsecret grant ID before calling Deck;
// a revoke outage leaves the row pending (local reuse denied at once); every
// Dealer-side issuer/grant object is then discarded, state is reconstructed
// from isolated disk, and the production recovery path retries by the same
// ID on bounded backoff until Deck acknowledges — after which Deck denies
// the bearer and retries stop. The post-restart sweep below is the
// production startup shape (no force), so a not-yet-due row is left for
// its persisted backoff instant. No bearer (or its hash) reaches disk or
// logs.
// ---------------------------------------------------------------------------

test("NOT-1337 pending Deck job-grant revocation survives discarding the grant and issuer, retries by ID until acknowledged, and never persists the bearer", async () => {
  // Tolerant imports + loose structural typing: this file also compiles
  // and runs against the pre-NOT-1337 adapter (red-first proof), where the
  // durable store and the recovery exports do not exist yet. Absence is
  // therefore handled below by falling back to the pre-existing raw
  // by-ID revoke / pure validator, and every NOT-1337 expectation is a
  // collected behavioral check — on the old code the checks fail because
  // no pending row is persisted, local reuse is not denied, and there is
  // no acknowledgement memory, never because a module import failed.
  const mod = await import("./agent-deck-grant.js").catch(() => ({}));
  const repoPath: string = "../repository/deck-job-grant-revocations.js";
  const repoMod = await import(repoPath).catch(() => null);
  const m = mod as unknown as Record<string, unknown>;
  const {
    buildDeckJobGrantRequest,
    issueDeckJobGrant,
    revokeDeckJobGrant,
    validateDeckJobGrant,
    cleanupDeckJobGrant,
    recoverPendingDeckJobGrantRevocations,
    assertDeckJobGrantUsableLocally,
    validateDeckJobGrantForLocalUse,
    deckJobGrantRevocationBackoffMs,
  } = m as unknown as {
    buildDeckJobGrantRequest: (opts: Record<string, unknown>) => Record<string, unknown>;
    issueDeckJobGrant: (req: Record<string, unknown>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
    revokeDeckJobGrant: (id: string, opts: Record<string, unknown>) => Promise<void>;
    validateDeckJobGrant: (issued: { grant: unknown; token: unknown }, expected: Record<string, unknown>, nowMs: number) => Record<string, unknown>;
    cleanupDeckJobGrant: (grant: string | { id: string }, opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
    recoverPendingDeckJobGrantRevocations: (opts: Record<string, unknown>) => Promise<{ revoked: string[]; pending: string[]; notDue: string[] }>;
    assertDeckJobGrantUsableLocally: (grantId: string) => void;
    validateDeckJobGrantForLocalUse: (issued: { grant: unknown; token: unknown }, expected: Record<string, unknown>, nowMs: number) => Record<string, unknown>;
    deckJobGrantRevocationBackoffMs: (failedAttempts: number) => number;
  };
  const getRevocation = ((repoMod as unknown as { getDeckJobGrantRevocation?: (id: string) => Record<string, unknown> | null } | null)?.getDeckJobGrantRevocation ?? (() => null)) as (id: string) => Record<string, unknown> | null;
  const { closeDb, getDb, getDbPath } = await import("../db/index.js");

  const failures: string[] = [];
  const check = (label: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      failures.push(`${label} — ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    }
  };
  const checkAsync = async (label: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      failures.push(`${label} — ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    }
  };
  const backoffMs = typeof deckJobGrantRevocationBackoffMs === "function"
    ? deckJobGrantRevocationBackoffMs
    : (failedAttempts: number) => Math.min(30_000 * 2 ** (Math.max(1, failedAttempts) - 1), 30 * 60 * 1000);
  const cleanupOrRaw = async (grant: string | { id: string }, opts: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (typeof cleanupDeckJobGrant === "function") return cleanupDeckJobGrant(grant, opts);
    const grantId = typeof grant === "string" ? grant : grant.id;
    try {
      await revokeDeckJobGrant(grantId, opts);
      return { status: "revoked", grantId, attempts: 0 };
    } catch {
      return { status: "authority-error", grantId, attempts: 0 };
    }
  };
  const recoverOrRaw = async (opts: Record<string, unknown>, dueId: string | null): Promise<{ revoked: string[]; pending: string[]; notDue: string[] }> => {
    if (typeof recoverPendingDeckJobGrantRevocations === "function") return recoverPendingDeckJobGrantRevocations(opts);
    if (dueId === null) return { revoked: [], pending: [], notDue: [] };
    try {
      await revokeDeckJobGrant(dueId, opts);
      return { revoked: [dueId], pending: [], notDue: [] };
    } catch {
      return { revoked: [], pending: [dueId], notDue: [] };
    }
  };
  const usableOrRaw = (grantId: string): void => {
    if (typeof assertDeckJobGrantUsableLocally === "function") assertDeckJobGrantUsableLocally(grantId);
  };
  const validateLocalOrRaw = (issued: { grant: unknown; token: unknown }, expected: Record<string, unknown>, nowMs: number): Record<string, unknown> =>
    typeof validateDeckJobGrantForLocalUse === "function"
      ? validateDeckJobGrantForLocalUse(issued, expected, nowMs)
      : validateDeckJobGrant(issued, expected, nowMs);

  const ADMIN_SECRET = "box-admin-secret-for-test-only";
  const AUTH = { adminSecret: ADMIN_SECRET, dispatcherId: "agent-dealer" };
  const SESSION = "22222222-3333-4444-8555-666666666666";
  let virtualNow = Date.parse("2026-12-20T13:00:00.000Z");
  const nowFn = () => virtualNow;

  // Isolated Deck authority double: the issuer side of Deck. Its state is
  // the server-side truth and survives a Dealer restart; Dealer-side
  // transport/issuer closures are discarded and rebuilt below.
  const authority = {
    outage: false,
    grants: new Map<string, { token: string; revoked: boolean }>(),
    revokeAttempts: [] as string[],
    mintSeq: 0,
  };
  const mintIds = [
    "ag_77777777-6666-4555-8444-333333333333",
    "ag_12121212-3434-4565-8765-909090909090",
  ];
  const makeIssuerFetch = () => async (url: string, init: RequestInit = {}) => {
    const body = init.body ? String(init.body) : "";
    if (/\/api\/agent-grants$/.test(url)) {
      const id = mintIds[authority.mintSeq++]!;
      const token = `adg_${id}_revoke_outage_secret_must_never_be_logged`;
      authority.grants.set(id, { token, revoked: false });
      const payload = {
        success: true,
        data: {
          grant: {
            id, grantKind: "runner", allowedDecks: [DECK], label: "dealer-runner-grant",
            defaultDeck: DECK, runId: SESSION, workspaceRoot: WT, profile: "edit",
            submitter: "dealer-dispatcher", sessionId: SESSION,
            expiresAt: new Date(virtualNow + 300_000).toISOString(),
          },
          token,
        },
      };
      return { ok: true, status: 201, json: async () => payload, text: async () => JSON.stringify(payload) } as Response;
    }
    const revokeMatch = /\/api\/agent-grants\/([^/]+)\/revoke$/.exec(url);
    if (revokeMatch) {
      const id = decodeURIComponent(revokeMatch[1]!);
      authority.revokeAttempts.push(id);
      assert.equal(body, "", "revoke retries carry the grant ID in the path, never a bearer body");
      if (authority.outage) {
        return { ok: false, status: 503, json: async () => ({ success: false, error: "revoke outage" }), text: async () => "revoke outage" } as Response;
      }
      const held = authority.grants.get(id);
      assert.ok(held, `authority must see a revoke for its known grant id ${id}`);
      held.revoked = true;
      const payload = { success: true, data: { id, revoked: true } };
      return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) } as Response;
    }
    throw new Error(`unexpected authority url ${url}`);
  };
  const bearerAccepted = (token: string): boolean => {
    const id = /^adg_(ag_\S+?)_\S+$/.exec(token)?.[1];
    const held = id ? authority.grants.get(id) : undefined;
    return !!held && held.token === token && !held.revoked;
  };

  const logged: string[] = [];
  const savedConsole = { error: console.error, warn: console.warn, log: console.log };
  console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  console.warn = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  console.log = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };
  let bearerForLogCheck = "";
  try {
    // Phase A: issue, then cleanup during a revoke outage.
    let issuerFetchA: unknown = makeIssuerFetch();
    const request = buildDeckJobGrantRequest({
      dealerSessionId: SESSION, label: "dealer-runner-grant", defaultDeck: DECK,
      workspaceRoot: WT, profile: "edit", submitter: "dealer-dispatcher", sessionId: SESSION,
    });
    let phaseAGrant: Record<string, unknown> | null = await issueDeckJobGrant(request, { fetchFn: issuerFetchA, nowFn, ...AUTH });
    const GRANT_ID = String(phaseAGrant.id);
    const bearerCopy = String(phaseAGrant.token); // an attacker's retained copy, for the final denial check
    bearerForLogCheck = bearerCopy;
    assert.equal(bearerAccepted(bearerCopy), true, "authority accepts the freshly issued bearer");

    authority.outage = true;
    const first = await cleanupOrRaw(phaseAGrant as unknown as { id: string }, { fetchFn: issuerFetchA, nowFn, ...AUTH });
    check("outage cleanup outcome", () => {
      assert.equal(first.status, "pending", "outage cleanup reports pending, never success");
      assert.equal(first.failureKind, "authority", "authority failure is distinguished from success");
      assert.equal(first.grantId, GRANT_ID);
    });
    check("first revoke attempt", () => {
      assert.deepEqual(authority.revokeAttempts, [GRANT_ID], "authority saw the same grant ID (first attempt)");
      assert.equal(bearerAccepted(bearerCopy), true, "outage means Deck has not revoked yet");
    });

    // Local reuse is denied immediately, while the row is merely pending.
    check("local reuse while pending", () => {
      assert.throws(() => usableOrRaw(GRANT_ID), /revok|terminal|pending/i, "pending revocation denies local reuse at once");
      assert.throws(
        () => validateLocalOrRaw({ grant: phaseAGrant, token: bearerCopy }, request, virtualNow),
        /revok|terminal|pending/i,
        "a still-valid bearer cannot be re-adopted locally once revocation is pending",
      );
    });

    // Repeated cleanup is safe and keeps the single pending row.
    const again = await cleanupOrRaw(GRANT_ID, { fetchFn: issuerFetchA, nowFn, ...AUTH });
    check("repeated cleanup during outage", () => {
      assert.equal(again.status, "pending", "repeated cleanup during outage stays pending, without throwing");
      assert.deepEqual(authority.revokeAttempts, [GRANT_ID, GRANT_ID]);
      const pendingRow = getRevocation(GRANT_ID);
      assert.equal(pendingRow?.status, "pending", "pending work survives failed calls on disk");
      assert.equal(pendingRow?.attempts, 2, "each failed authority call is counted");
      assert.equal(pendingRow?.nextRetryAt, new Date(virtualNow + backoffMs(2)).toISOString(), "retry is scheduled on bounded backoff");
    });

    // Discard every Dealer-side issuer and grant object; reconstruct from disk.
    phaseAGrant = null;
    issuerFetchA = null;
    closeDb();
    migrate(); // production startup reopens the same isolated dealer.db
    const issuerFetchB = makeIssuerFetch();
    check("reconstruction from disk", () => {
      assert.equal(getRevocation(GRANT_ID)?.status, "pending", "reconstructed store still holds the pending revocation by ID alone");
    });

    // Startup-shape sweep (production boot passes no force, respecting
    // next_retry_at): before the backoff instant the authority is untouched.
    const early = await recoverOrRaw({ fetchFn: issuerFetchB, nowFn, ...AUTH }, null);
    check("startup sweep before backoff instant", () => {
      assert.deepEqual(early.revoked, []);
      assert.ok(early.notDue.includes(GRANT_ID), "not-yet-due pending work is left for its backoff instant");
      assert.equal(authority.revokeAttempts.length, 2, "no authority call before the backoff instant");
    });

    // ...at the instant it retries (same ID), survives another outage failure...
    virtualNow += backoffMs(2);
    const stillOut = await recoverOrRaw({ fetchFn: issuerFetchB, nowFn, ...AUTH }, GRANT_ID);
    check("post-restart recovery during continued outage", () => {
      assert.deepEqual(stillOut.revoked, []);
      assert.ok(stillOut.pending.includes(GRANT_ID), "failed startup recovery leaves the revocation pending");
      assert.deepEqual(authority.revokeAttempts, [GRANT_ID, GRANT_ID, GRANT_ID], "recovery after restart retries by the same ID");
    });

    // ...and stops at Deck's acknowledgement, which denies the bearer.
    virtualNow += backoffMs(3);
    authority.outage = false;
    const recovered = await recoverOrRaw({ fetchFn: issuerFetchB, nowFn, ...AUTH }, GRANT_ID);
    check("acknowledged recovery", () => {
      assert.deepEqual(recovered.revoked, [GRANT_ID], "acknowledged recovery reports the grant revoked");
      assert.equal(bearerAccepted(bearerCopy), false, "authority denies subsequent bearer use after acknowledgement");
      assert.throws(() => usableOrRaw(GRANT_ID), /revok|terminal|pending/i, "revoked grant stays terminally denied locally");
    });

    // Acknowledgement stops retries; repeated cleanup/recovery are safe no-ops.
    const attemptsAfterAck = authority.revokeAttempts.length;
    const repeatCleanup = await cleanupOrRaw(GRANT_ID, { fetchFn: issuerFetchB, nowFn, ...AUTH });
    const repeatRecovery = await recoverOrRaw({ fetchFn: issuerFetchB, nowFn, ...AUTH }, GRANT_ID);
    const revokedRow = getRevocation(GRANT_ID);
    check("acknowledgement stops retries", () => {
      assert.equal(repeatCleanup.status, "revoked");
      assert.deepEqual(repeatRecovery.revoked, [], "repeated recovery after acknowledgement revokes nothing more");
      assert.equal(authority.revokeAttempts.length, attemptsAfterAck, "acknowledgement stops all further authority retries");
    });
    check("revoked row on disk", () => {
      assert.equal(revokedRow?.status, "revoked");
      assert.equal(revokedRow?.nextRetryAt ?? null, null, "revoked rows schedule no retry");
    });

    // Durable records carry the nonsecret ID only: no bearer, no bearer hash,
    // no admin secret — so a hash alone could neither be found nor retried.
    const bearerHash = createHash("sha256").update(bearerCopy).digest("hex");
    check("nonsecret durable record shape", () => {
      assert.equal(getRevocation(bearerHash), null, "a bearer hash alone finds no revocation record to retry from");
      assert.deepEqual(
        Object.keys(revokedRow ?? {}).sort(),
        ["attempts", "createdAt", "grantId", "lastFailureKind", "nextRetryAt", "revokedAt", "status", "updatedAt"],
        "revocation record fields carry no token or hash column",
      );
    });
    getDb().pragma("wal_checkpoint(TRUNCATE)");
    const dbBytes = fs.readFileSync(getDbPath()).toString("latin1");
    check("durable bytes carry no bearer", () => {
      for (const secret of [bearerCopy, bearerHash, ADMIN_SECRET]) {
        assert.equal(dbBytes.includes(secret), false, "durable records contain no bearer, bearer hash, or admin secret");
        assert.equal(JSON.stringify(revokedRow).includes(secret), false);
      }
    });

    // Storage failure is distinct from authority failure: with the store
    // gone, cleanup fails closed as a storage error and never calls Deck.
    const second = await issueDeckJobGrant(request, { fetchFn: issuerFetchB, nowFn, ...AUTH });
    const SECOND_ID = String(second.id);
    getDb().exec("DROP TABLE IF EXISTS deck_job_grant_revocations");
    const attemptsBeforeStorage = authority.revokeAttempts.length;
    await checkAsync("storage failure distinct from authority failure", async () => {
      await assert.rejects(
        () => cleanupOrRaw(SECOND_ID, { fetchFn: issuerFetchB, nowFn, ...AUTH }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /storage/i, "missing store surfaces as a storage failure, not an authority denial");
          return true;
        },
        "cleanup without durable storage fails closed",
      );
      assert.equal(authority.revokeAttempts.length, attemptsBeforeStorage, "storage failure never reaches the authority");
      assert.throws(() => usableOrRaw(SECOND_ID), /storage/i, "local reuse fails closed when the store cannot be read");
    });
    migrate(); // restore the table for later tests in this file
  } finally {
    console.error = savedConsole.error;
    console.warn = savedConsole.warn;
    console.log = savedConsole.log;
  }
  assert.equal(logged.join("\n").includes(bearerForLogCheck), false, "logs contain no bearer");
  assert.equal(logged.join("\n").includes(ADMIN_SECRET), false, "logs contain no admin secret");
  assert.equal(failures.length, 0, `NOT-1337 revocation-recovery behavior failures: ${failures.join("; ")}`);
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
    grantIssuer: fakeGrants,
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
