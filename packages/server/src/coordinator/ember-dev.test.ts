// packages/server/src/coordinator/ember-dev.test.ts
//
// NOT-1256: Ember Dev — Claude Code on Meta's muse-ember-1.1. ONE logical scenario (AGENTS.md
// test budget): the migrated Ember Dev profile, spawned on the real developer path, gets the
// Meta env overlay with an isolated CLAUDE_CONFIG_DIR, never logs its token, and is priced at
// Ember rates. Pricing-helper, capacity-key and Visual QA prompt coverage extend the existing
// usage.test.ts, usage-cap.test.ts and prompts.test.ts patterns instead of adding scenarios here.
// Fake CLI only — nothing here reaches Meta or Anthropic.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, test } from "node:test";

const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-ember-dev-"));
process.env.AGENT_DEALER_HOME = HOME_DIR;

const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_EMBER_DEV_ID, MUSE_CODE_EMBER_MODEL } = await import(
  "@agent-dealer/shared"
);
const { getDb, migrate, EMBER_DEV_SEED_FLAG } = await import("../db/index.js");
const { getAgent, listAgents } = await import("../repository/agents.js");
const { buildProfileSnapshot } = await import("./profile-snapshot.js");
const { realDeveloperSpawn } = await import("./spawn.js");
const { extractSpawnUsage } = await import("./usage.js");
const { removeSessionScratchDir } = await import("../session-scratch.js");

/** Fake Meta key — the assertions prove this exact value never reaches a log or transcript. */
const FAKE_META_KEY = "meta-fake-key-NOT1256-0123456789abcdef";

before(() => {
  migrate();
});

function withEnv(t: { after: (fn: () => void) => void }, env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test("NOT-1256: the migrated Ember Dev profile spawns with the Meta env overlay, an attempt-scoped CLAUDE_CONFIG_DIR, Ember pricing, and never logs the token", async (t) => {
  const db = getDb();
  // Migration: only the stable profile satisfies the one-shot seed. An operator's custom row
  // named "Ember Dev" on the Ember model (different id, wrong permissions) must not suppress it.
  db.prepare("DELETE FROM agents WHERE id = ?").run(BUILTIN_AGENT_EMBER_DEV_ID);
  db.prepare("DELETE FROM intake_settings WHERE key = ?").run(EMBER_DEV_SEED_FLAG);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO agents (id, name, runtime, default_model, permission_policy_json, is_builtin, created_at, updated_at)
     VALUES ('custom-ember', 'Ember Dev', 'claude_code', ?, '{"bogus":true}', 0, ?, ?)`
  ).run(MUSE_CODE_EMBER_MODEL, now, now);
  migrate();
  const ember = getAgent(BUILTIN_AGENT_EMBER_DEV_ID);
  assert.ok(ember, "stable Ember Dev seeded despite a pre-existing custom 'Ember Dev' row");
  assert.equal(ember.name, "Ember Dev");
  assert.equal(ember.runtime, "claude_code");
  assert.equal(ember.defaultModel, MUSE_CODE_EMBER_MODEL);
  assert.equal(getAgent("custom-ember")?.permissionPolicyJson, '{"bogus":true}', "custom row untouched");
  const claudeDev = getAgent(BUILTIN_AGENT_CLAUDE_ID)!;
  assert.equal(ember.permissionPolicyJson, claudeDev.permissionPolicyJson);
  const snapshot = buildProfileSnapshot(ember, "developer");
  assert.deepEqual(snapshot.permissionPolicy, buildProfileSnapshot(claudeDev, "developer").permissionPolicy);
  const defaultAgent = db
    .prepare("SELECT value_json FROM intake_settings WHERE key = 'linear.defaultAgentId'")
    .get() as { value_json: string };
  assert.notEqual(JSON.parse(defaultAgent.value_json), BUILTIN_AGENT_EMBER_DEV_ID, "Muse Dev stays default");
  // An operator delete is final: re-running migrate never resurrects the profile.
  db.prepare("DELETE FROM agents WHERE id IN (?, 'custom-ember')").run(BUILTIN_AGENT_EMBER_DEV_ID);
  migrate();
  assert.equal(getAgent(BUILTIN_AGENT_EMBER_DEV_ID), null);
  assert.ok(!listAgents().some((a) => a.name === "Ember Dev"));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), ".dealer-ember-spawn-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionId = "00000000-0000-4000-8000-000000001256";
  t.after(() => removeSessionScratchDir(sessionId));
  const cwd = path.join(dir, "worktrees", `${sessionId}-developer`);
  fs.mkdirSync(cwd, { recursive: true });
  const operatorConfig = path.join(dir, "operator-config");
  fs.mkdirSync(path.join(operatorConfig, "muse"), { recursive: true });
  fs.writeFileSync(
    path.join(operatorConfig, "muse", "auth.json"),
    JSON.stringify({ providers: { meta: { api_key: FAKE_META_KEY } } }),
    { mode: 0o600 }
  );
  // The fake CLI records the env it was given (token only as a digest), then echoes the raw
  // token to stdout — split across two writes — and to stderr, like a misbehaving child would.
  const bin = path.join(dir, "claude-fake.cjs");
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const crypto = require("node:crypto");
fs.readFileSync(0);
const e = process.env;
const pick = ["ANTHROPIC_BASE_URL","ANTHROPIC_MODEL","ANTHROPIC_DEFAULT_OPUS_MODEL","ANTHROPIC_DEFAULT_SONNET_MODEL","ANTHROPIC_DEFAULT_HAIKU_MODEL","CLAUDE_CODE_SUBAGENT_MODEL","ENABLE_TOOL_SEARCH","CLAUDE_CONFIG_DIR"];
const receipt = Object.fromEntries(pick.map((k) => [k, e[k]]));
receipt.argv = process.argv.slice(2);
receipt.hasAnthropicApiKey = "ANTHROPIC_API_KEY" in e;
receipt.tokenSha = e.ANTHROPIC_AUTH_TOKEN ? crypto.createHash("sha256").update(e.ANTHROPIC_AUTH_TOKEN).digest("hex") : null;
receipt.configDirExists = !!e.CLAUDE_CONFIG_DIR && fs.statSync(e.CLAUDE_CONFIG_DIR).isDirectory();
fs.writeFileSync("receipt.json", JSON.stringify(receipt));
const tok = e.ANTHROPIC_AUTH_TOKEN || "";
const half = Math.floor(tok.length / 2);
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", model: e.ANTHROPIC_MODEL }) + "\\n");
process.stdout.write('{"type":"assistant","echo":"' + tok.slice(0, half));
setTimeout(() => {
  process.stdout.write(tok.slice(half) + '"}\\n');
  process.stderr.write("debug token=" + tok + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "done " + tok,
    total_cost_usd: 4.12,
    usage: { input_tokens: 1000000, cache_read_input_tokens: 10000000, cache_creation_input_tokens: 0, output_tokens: 200000 } }) + "\\n");
}, 20);
`,
    { mode: 0o700 }
  );
  withEnv(t, {
    CLAUDE_CLI: bin,
    XDG_CONFIG_HOME: operatorConfig,
    ANTHROPIC_API_KEY: "sk-ant-operator-subscription-must-not-reach-ember",
    META_API_KEY: undefined,
  });

  const logPath = path.join(dir, "ember.ndjson");
  const result = await realDeveloperSpawn({
    sessionId,
    runtime: ember.runtime,
    model: snapshot.model,
    policy: snapshot.permissionPolicy,
    prompt: "ember prompt\n",
    cwd,
    logPath,
    timeoutMs: 10_000,
  });
  assert.equal(result.exitCode, 0);

  const receipt = JSON.parse(fs.readFileSync(path.join(cwd, "receipt.json"), "utf8"));
  assert.equal(receipt.ANTHROPIC_BASE_URL, "https://api.meta.ai");
  for (const key of [
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
  ]) {
    assert.equal(receipt[key], "muse-ember-1.1", key);
  }
  assert.equal(receipt.ENABLE_TOOL_SEARCH, "true");
  assert.equal(receipt.hasAnthropicApiKey, false, "ANTHROPIC_API_KEY is unset for the child");
  assert.equal(receipt.tokenSha, createHash("sha256").update(FAKE_META_KEY).digest("hex"));
  // Same argv as Claude Dev plus the Ember model; prompt on stdin, never argv.
  assert.deepEqual(receipt.argv.slice(0, 2), ["--model", "muse-ember-1.1"]);
  assert.ok(receipt.argv.includes("--restricted"));
  assert.ok(!receipt.argv.some((a: string) => a.includes("ember prompt")));

  // Credential isolation: attempt-scoped under Dealer's temporal dir, never ~/.claude, and
  // removed once the attempt ends.
  const attemptRoot = path.join(HOME_DIR, ".temporal", "worker-mcp-config");
  assert.ok(receipt.CLAUDE_CONFIG_DIR.startsWith(attemptRoot + path.sep), receipt.CLAUDE_CONFIG_DIR);
  assert.match(path.relative(attemptRoot, receipt.CLAUDE_CONFIG_DIR), /^ember-claude-config-[^/]+\/\.claude$/);
  assert.ok(!receipt.CLAUDE_CONFIG_DIR.startsWith(path.join(os.homedir(), ".claude")));
  assert.equal(receipt.configDirExists, true);
  assert.equal(fs.existsSync(receipt.CLAUDE_CONFIG_DIR), false, "attempt config dir is removed after the spawn");

  // Redaction: the token never reaches the log (stdout + stderr trailer) or the transcript.
  const log = fs.readFileSync(logPath, "utf8");
  assert.ok(!log.includes(FAKE_META_KEY), "token absent from session log");
  assert.ok(!result.transcript.includes(FAKE_META_KEY), "token absent from transcript");
  assert.match(log, /"echo":"\[REDACTED\]"/);
  assert.match(log, /--- stderr ---\ndebug token=\[REDACTED\]/);

  // Ember pricing from the same NDJSON: 1M uncached in × $0.07/M + 10M cached × $0.002/M
  // + 0.2M out × $0.35/M = $0.16 — never Claude Code's Anthropic-priced total_cost_usd ($4.12).
  const usage = extractSpawnUsage(logPath, "claude_code", MUSE_CODE_EMBER_MODEL);
  assert.equal(usage.costUsd, 0.16);
  assert.notEqual(usage.costUsd, 4.12);
  assert.equal(usage.tokensIn, 11_000_000);
  assert.equal(usage.tokensOut, 200_000);
  // Claude Dev on the same log keeps the CLI-reported figure.
  assert.equal(extractSpawnUsage(logPath, "claude_code", null).costUsd, 4.12);
});
