// packages/server/src/coordinator/ember-dev.test.ts
//
// NOT-1256: Ember Dev — Claude Code on Meta's muse-ember-1.1. Covers the seeded profile, the
// per-session Meta env overlay (with token redaction and an isolated CLAUDE_CONFIG_DIR) on the
// real spawn path, Ember-priced usage, the distinct capacity account, and the Visual QA prompt.
// Fake CLI only — nothing here reaches Meta or Anthropic.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, test } from "node:test";

const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-ember-dev-"));
process.env.AGENT_DEALER_HOME = HOME_DIR;

const {
  BUILTIN_AGENT_CLAUDE_ID,
  BUILTIN_AGENT_EMBER_DEV_ID,
  EMBER_DEV_CAPACITY_KEY,
  MUSE_CODE_EMBER_MODEL,
  capacityAccountKey,
  roleCeiling,
} = await import("@agent-dealer/shared");
const { getDb, migrate, EMBER_DEV_SEED_FLAG } = await import("../db/index.js");
const { getAgent, listAgents } = await import("../repository/agents.js");
const { clearAllRuntimeAvailability, recordRuntimeAvailability, runtimeAvailability } = await import(
  "../repository/runtime-availability.js"
);
const { resolveCapacityAvailability } = await import("../capacity/capacity-account.js");
const { recordUsageCapFromLog } = await import("../runners/usage-cap.js");
const { capableDeveloperVisualQaPromptSection } = await import("./visual-qa.js");
const { buildDeveloperPrompt } = await import("./prompts.js");
const { buildProfileSnapshot } = await import("./profile-snapshot.js");
const { realDeveloperSpawn } = await import("./spawn.js");
const { extractSpawnUsage } = await import("./usage.js");
const { emberCostUsdFromUsage } = await import("../runners/ember-claude.js");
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

test("NOT-1256: migrate seeds Ember Dev once (claude_code, muse-ember-1.1, Claude Dev policy) without changing the default developer", () => {
  const ember = getAgent(BUILTIN_AGENT_EMBER_DEV_ID);
  assert.ok(ember, "Ember Dev seeded");
  assert.equal(ember.name, "Ember Dev");
  assert.equal(ember.runtime, "claude_code");
  assert.equal(ember.defaultModel, MUSE_CODE_EMBER_MODEL);
  const claudeDev = getAgent(BUILTIN_AGENT_CLAUDE_ID)!;
  assert.equal(ember.permissionPolicyJson, claudeDev.permissionPolicyJson);
  assert.deepEqual(
    buildProfileSnapshot(ember, "developer").permissionPolicy,
    buildProfileSnapshot(claudeDev, "developer").permissionPolicy
  );
  const defaultAgent = getDb()
    .prepare("SELECT value_json FROM intake_settings WHERE key = 'linear.defaultAgentId'")
    .get() as { value_json: string };
  assert.notEqual(JSON.parse(defaultAgent.value_json), BUILTIN_AGENT_EMBER_DEV_ID);
  assert.ok(getDb().prepare("SELECT 1 FROM intake_settings WHERE key = ?").get(EMBER_DEV_SEED_FLAG));

  // An operator delete is final: re-running migrate never resurrects the profile.
  getDb().prepare("DELETE FROM agents WHERE id = ?").run(BUILTIN_AGENT_EMBER_DEV_ID);
  migrate();
  assert.equal(getAgent(BUILTIN_AGENT_EMBER_DEV_ID), null);
  assert.ok(!listAgents().some((a) => a.name === "Ember Dev"));
});

test("NOT-1256: Ember Dev developer spawn gets the Meta env overlay, an attempt-scoped CLAUDE_CONFIG_DIR, and never logs the token", async (t) => {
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
    runtime: "claude_code",
    model: MUSE_CODE_EMBER_MODEL,
    policy: roleCeiling("developer"),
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

test("NOT-1256: Ember cost helper prices uncached, cached, cache-write and output tokens at Ember list rates", () => {
  // 2,000 uncached + 500 cache-write (billed as uncached) → 2,500 × $0.07/M = $0.000175;
  // 1,000,000 cached × $0.002/M = $0.002; 10,000 out × $0.35/M = $0.0035 → $0.005675.
  const cost = emberCostUsdFromUsage({
    input_tokens: 2_000,
    cache_creation_input_tokens: 500,
    cache_read_input_tokens: 1_000_000,
    output_tokens: 10_000,
  });
  assert.equal(cost, 0.005675);
  assert.equal(emberCostUsdFromUsage({}), null);
});

test("NOT-1256: Claude Dev and Ember Dev capacity keys are distinct — a cap on one never blocks the other", async (t) => {
  clearAllRuntimeAvailability();
  t.after(() => clearAllRuntimeAvailability());
  assert.equal(capacityAccountKey("claude_code", MUSE_CODE_EMBER_MODEL), EMBER_DEV_CAPACITY_KEY);
  assert.equal(capacityAccountKey("claude_code", "sonnet"), "claude_code");
  const until = new Date(Date.now() + 60 * 60_000).toISOString();

  // Claude Dev (Anthropic subscription) capped → Ember Dev still available.
  recordRuntimeAvailability({ runtime: "claude_code", unavailableUntil: until, reason: "anthropic 5h cap" });
  assert.equal(runtimeAvailability("claude_code").available, false);
  assert.equal((await resolveCapacityAvailability("claude_code", MUSE_CODE_EMBER_MODEL)).available, true);
  clearAllRuntimeAvailability();

  // Ember Dev (Meta) capped, observed from its own session log → Claude Dev unaffected.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-ember-cap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const capLog = path.join(dir, "ember-cap.ndjson");
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  fs.writeFileSync(
    capLog,
    JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" } }) + "\n"
  );
  const cap = recordUsageCapFromLog(capLog, "claude_code", Date.now(), {
    observedAccountKey: null,
    capacityKey: capacityAccountKey("claude_code", MUSE_CODE_EMBER_MODEL),
  });
  assert.ok(cap, "Ember session cap detected");
  assert.equal(runtimeAvailability(EMBER_DEV_CAPACITY_KEY).available, false);
  const ember = await resolveCapacityAvailability("claude_code", MUSE_CODE_EMBER_MODEL);
  assert.equal(ember.available, false);
  assert.equal(ember.holdKind, "verified_cap");
  assert.equal(runtimeAvailability("claude_code").available, true, "Claude Dev not capped by Ember's limit");
});

test("NOT-1256: Ember Dev developer prompt carries the capable-runtime Visual QA section, not the Muse preflight", () => {
  const ember = {
    ...getAgent(BUILTIN_AGENT_CLAUDE_ID)!,
    id: BUILTIN_AGENT_EMBER_DEV_ID,
    name: "Ember Dev",
    defaultModel: MUSE_CODE_EMBER_MODEL,
  };
  const snapshot = buildProfileSnapshot(ember, "developer");
  const prompt = buildDeveloperPrompt({
    taskSnapshot: { title: "UI", description: "d", acceptanceCriteria: "a", repo: "acme/app", baseBranch: "main" },
    round: 1,
    runtime: snapshot.runtime,
    museDeveloper: snapshot.runtime === "muse_code",
  });
  for (const line of capableDeveloperVisualQaPromptSection()) assert.ok(prompt.includes(line), line);
  assert.match(prompt, /ONE bounded capability probe/);
});
