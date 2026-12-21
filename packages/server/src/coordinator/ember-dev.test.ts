// packages/server/src/coordinator/ember-dev.test.ts
//
// NOT-1256/NOT-1315: Ember Dev — Claude Code on Meta's muse-ember-1.1. ONE logical scenario
// (AGENTS.md test budget): the seeded Ember Dev profile, submitted through the real
// developer path as a leased Runner job, carries runtime + Ember model + frozen
// permissions and never puts credential material on the wire or in the kept log.
// (NOT-1315 migration: the Meta env overlay / CLAUDE_CONFIG_DIR / redaction are
// Runner-side launch concerns; spawnCli-level coverage remains in
// runners/spawn-cli.test.ts.) Fake Runner only — nothing reaches Meta/Anthropic.
import assert from "node:assert/strict";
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

test("NOT-1256/NOT-1315: the Ember Dev profile submits as a Runner job with no credential material on the wire", async (t) => {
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

  // NOT-1315 migration: the Meta env overlay, attempt-scoped CLAUDE_CONFIG_DIR
  // and token redaction are Runner-side execution concerns now (the Runner
  // owns the CLI launch). The Dealer-side boundary asserted here: runtime +
  // Ember model + frozen permissions ride the leased job, the operator's
  // Meta key never enters the job, and the composed log/transcript the
  // coordinator keeps is clean. Local-lane overlay/redaction coverage remains
  // in runners/spawn-cli.test.ts (spawnCli mechanism) and the probe lane.
  const { createIssue } = await import("../repository/issues.js");
  const { createWorkerSession } = await import("../repository/worker-sessions.js");
  const { setRunnerJobClientForTests } = await import("./runner-spawn.js");
  const issue = createIssue({
    title: "Ember remote fixture",
    acceptanceCriteria: "Ember job carries profile, no secrets",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_EMBER_DEV_ID,
    reviewerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  });
  const session = createWorkerSession({
    issueId: issue.id,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_EMBER_DEV_ID,
    runtime: ember.runtime,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), ".dealer-ember-spawn-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "worktrees", `${session.id}-developer`);
  fs.mkdirSync(cwd, { recursive: true });
  const operatorConfig = path.join(dir, "operator-config");
  fs.mkdirSync(path.join(operatorConfig, "muse"), { recursive: true });
  fs.writeFileSync(
    path.join(operatorConfig, "muse", "auth.json"),
    JSON.stringify({ providers: { meta: { api_key: FAKE_META_KEY } } }),
    { mode: 0o600 }
  );
  withEnv(t, {
    XDG_CONFIG_HOME: operatorConfig,
    ANTHROPIC_API_KEY: "ambient-anthropic-sentinel-NOT1256",
    META_API_KEY: undefined,
    AGENT_DEALER_RUNNER_ENABLED: "1",
  });
  const captured: unknown[] = [];
  setRunnerJobClientForTests({
    async submit(job) {
      captured.push(job);
      return {
        jobId: job.jobId,
        status: "succeeded" as const,
        cursor: 1,
        events: [{ seq: 1, chunk: "ember runner output\n" }],
        queuedAtRunner: null,
        result: { ref: job.ref, headSha: "c".repeat(40), baseSha: job.baseSha, exitCode: 0 },
        error: null,
      };
    },
    async get(jobId, cursor) {
      return { jobId, status: "succeeded" as const, cursor, events: [], queuedAtRunner: null, result: null, error: null };
    },
    async cancel() {},
  });
  t.after(() => setRunnerJobClientForTests(null));

  const logPath = path.join(dir, "ember.ndjson");
  const result = await realDeveloperSpawn({
    sessionId: session.id,
    runtime: ember.runtime,
    model: snapshot.model,
    policy: snapshot.permissionPolicy,
    prompt: "ember prompt\n",
    cwd,
    logPath,
    timeoutMs: 10_000,
    role: "developer",
    issueId: issue.id,
    repo: issue.repo,
    baseSha: "a".repeat(40),
    realBranch: `issue-${issue.id}`,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(captured.length, 1);
  const job = captured[0] as {
    runtime: string; model: string | null; role: string; prompt: string;
    permissionPolicy: unknown; deckGrantProfile: string;
  };
  assert.equal(job.runtime, "claude_code");
  assert.equal(job.model, MUSE_CODE_EMBER_MODEL, "Ember model rides the job (Runner applies the Meta overlay)");
  assert.equal(job.role, "developer");
  assert.equal(job.prompt, "ember prompt\n");
  assert.deepEqual(job.permissionPolicy, snapshot.permissionPolicy);
  assert.equal(job.deckGrantProfile, "edit");
  const wire = JSON.stringify(job);
  assert.ok(!wire.includes(FAKE_META_KEY), "Meta key never reaches the wire");
  assert.ok(!wire.includes("ambient-anthropic-sentinel-NOT1256"), "ambient Anthropic key never reaches the wire");

  // The coordinator-kept evidence is clean.
  const log = fs.readFileSync(logPath, "utf8");
  assert.match(log, /ember runner output/);
  assert.ok(!log.includes(FAKE_META_KEY), "token absent from session log");
  assert.ok(!result.transcript.includes(FAKE_META_KEY), "token absent from transcript");
});
