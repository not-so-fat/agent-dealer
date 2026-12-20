// packages/server/src/coordinator/ember-dev.test.ts
//
// NOT-1256: Ember Dev — Claude Code on Meta's muse-ember-1.1. ONE logical scenario (AGENTS.md
// test budget): the seeded Ember Dev profile, spawned on the real developer path, gets the
// Meta env overlay with an isolated CLAUDE_CONFIG_DIR and never logs its token. Ember pricing,
// capacity-key and Visual QA prompt coverage extend usage.test.ts, usage-cap.test.ts and
// prompts.test.ts.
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
const { migrate, getDb } = await import("../db/index.js");
const { getAgent } = await import("../repository/agents.js");
const { buildProfileSnapshot } = await import("./profile-snapshot.js");
const { realDeveloperSpawn } = await import("./spawn.js");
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

test("NOT-1256: the Ember Dev profile spawns with the Meta env overlay and an attempt-scoped CLAUDE_CONFIG_DIR, and never logs the token", async (t) => {
  // The profile migrate() seeded: Claude Code on the Ember model with Claude Dev's
  // permissions, and Muse Dev (not Ember Dev) stays the default developer.
  const ember = getAgent(BUILTIN_AGENT_EMBER_DEV_ID);
  assert.ok(ember);
  assert.equal(ember.name, "Ember Dev");
  assert.equal(ember.runtime, "claude_code");
  assert.equal(ember.defaultModel, MUSE_CODE_EMBER_MODEL);
  assert.equal(ember.permissionPolicyJson, getAgent(BUILTIN_AGENT_CLAUDE_ID)!.permissionPolicyJson);
  const defaultAgent = getDb()
    .prepare("SELECT value_json FROM intake_settings WHERE key = 'linear.defaultAgentId'")
    .get() as { value_json: string } | undefined;
  assert.notEqual(defaultAgent && JSON.parse(defaultAgent.value_json), BUILTIN_AGENT_EMBER_DEV_ID);
  const snapshot = buildProfileSnapshot(ember, "developer");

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
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "done " + tok }) + "\\n");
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
});
