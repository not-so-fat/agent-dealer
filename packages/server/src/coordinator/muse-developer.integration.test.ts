// packages/server/src/coordinator/muse-developer.integration.test.ts
//
// NOT-278 acceptance: a `muse_code` developer profile with a deck goes through the real
// coordinator (startWorkflow → tick → routing) and the real developer effect — deck preflight,
// real git worktree, real push, real spawn of a *fake Muse process* (fixtures/fake-muse.mjs)
// on the isolated exec lane, fake GitHub. No paid service is ever called. Scenarios are picked
// with FAKE_MUSE_SCENARIO; the invocation is recorded to a file.
//
// The per-attempt Muse home lives under the Dealer-owned worker MCP config root (outside the
// worktree and outside OS temp — the temp roots are refused, so every fixture root here is a
// home scratch dir). The serve lane is never used for a deck-enabled Muse turn.
import { test, before, beforeEach, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const { createMuseFixtureScratchDir } = await import("../test-support/muse-fixture-scratch.js");
const HOME_SCRATCH = createMuseFixtureScratchDir(REPO_ROOT, ".dealer-muse-it-");
process.env.AGENT_DEALER_HOME = path.join(HOME_SCRATCH, "dealer-home");
fs.mkdirSync(process.env.AGENT_DEALER_HOME, { recursive: true });
process.env.AGENT_DEALER_SKIP_AGENT_HEALTH = "1";
process.env.MAX_COORDINATOR_CONCURRENCY = "1";
process.env.COORDINATOR_HEARTBEAT_MS = "20";
process.env.COORDINATOR_FAIL_BACKOFF_MS = "0";
process.env.CHECKS_POLL_TIMEOUT_MS = "60";
process.env.CHECKS_POLL_INTERVAL_MS = "10";
process.env.HEAD_RECONCILE_TIMEOUT_MS = "60";
process.env.HEAD_RECONCILE_INTERVAL_MS = "10";
process.env.USAGE_CAP_FALLBACK_COOLDOWN_MS = "60000";
const FAKE_MUSE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-muse.mjs");
process.env.MUSE_CLI = FAKE_MUSE;
const RECORD = path.join(process.env.AGENT_DEALER_HOME, "muse-invocation.json");
process.env.FAKE_MUSE_RECORD = RECORD;

const { migrate, getDb } = await import("../db/index.js");
const { MUSE_CODE_CONTRIBUTOR_MODEL, MUSE_CODE_EMBER_MODEL, parseProfileSnapshot } = await import("@agent-dealer/shared");
const {
  AgentModelSelectionError,
  createAgent,
  getAgent,
  listAgents,
  museModelSelectionError,
  reviewerAssignmentError,
  updateAgent,
} = await import("../repository/agents.js");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { listWorkerSessionsForIssue } = await import("../repository/worker-sessions.js");
const { listWorkItemsForIssue } = await import("../repository/work-items.js");
const { listArtifactsForIssue } = await import("../repository/artifacts-for-issue.js");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { listUsageEventsForIssue } = await import("../repository/usage-events.js");
const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
const { runtimeAvailability, recordRuntimeAvailability } = await import("../repository/runtime-availability.js");
const { startWorkflow } = await import("./commands.js");
const { registerEffectHandler, resetEffectHandlers } = await import("./effect-registry.js");
const { runCoordinatorTick, drainCoordinator } = await import("./worker-loop.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import(
  "../capacity/live-probe.js"
);

/** NOT-733: stored caps are re-checked live — default to unknown (honor the row). */
function stubUnknownLiveProbe(): void {
  resetLiveProbeStateForTests();
  setLiveProbeForTests(async () => ({
    status: "unknown",
    accountId: null,
    resetAt: null,
    providerMessage: "default test stub",
    observedAt: new Date().toISOString(),
  }));
}
const { runDeveloperEffect } = await import("./developer-effect.js");
const { realDeveloperSpawn, developerSessionLogPath } = await import("./spawn.js");
const { realGithubAdapter } = await import("../adapters/github.js");
const { runMuseDeveloperSession } = await import("./muse-spawn.js");
// NOT-1315: muse attempts are Runner jobs in production; this integration
// suite exercises the retained muse exec lane (capability-probe lane in
// muse-spawn.ts) through the effect seam, so it injects the lane directly.
const museLaneSpawn: typeof realDeveloperSpawn = (input) =>
  runMuseDeveloperSession({
    ...input,
    maxModelSteps: input.maxModelSteps ?? undefined,
    logPath: input.logPath ?? developerSessionLogPath(input.sessionId),
  });
const { getAgentDeckMcpUrl } = await import("../adapters/agent-deck.js");
const { getWorkerMcpConfigDir } = await import("../paths.js");
const { assertMuseSettings } = await import("../runners/muse-config.js");
type GithubFn = typeof realGithubAdapter;

before(() => migrate());
beforeEach(() => {
  getDb().exec("DELETE FROM work_items; DELETE FROM runtime_availability");
  fs.rmSync(RECORD, { force: true });
  delete process.env.FAKE_MUSE_SCENARIO;
  saveEnv();
  // Deterministic credentials: no saved login under this config home, so the attempt uses the
  // fake API key on stdin — unless a test creates muse/auth.json below it (the symlink path).
  // The sentinel vars prove the child receives exactly the approved environment.
  process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(HOME_SCRATCH, "cfg-"));
  process.env.META_API_KEY = FAKE_API_KEY;
  process.env.MUSE_SENTINEL = "must-not-reach-child";
  process.env.CODEX_HOME = path.join(HOME_SCRATCH, "codex-home-sentinel");
  process.env.DEALER_MUSE_SENTINEL = "must-not-reach-child";
  stubUnknownLiveProbe();
});
afterEach(() => {
  restoreEnv();
  setLiveProbeForTests(null);
  resetLiveProbeStateForTests();
});
after(() => {
  resetEffectHandlers();
  delete process.env.SESSION_IDLE_TIMEOUT_MS;
  restoreEnv();
  fs.rmSync(HOME_SCRATCH, { recursive: true, force: true });
});

/** Fake API key for the stdin-delivery path — assertions require it to appear nowhere. */
const FAKE_API_KEY = "mk-test-fake-key-0123456789abcdef";

const MANAGED_ENV = ["XDG_CONFIG_HOME", "META_API_KEY", "MUSE_SENTINEL", "CODEX_HOME", "DEALER_MUSE_SENTINEL"] as const;
let savedEnv: Record<string, string | undefined> = {};
function saveEnv(): void {
  savedEnv = Object.fromEntries(MANAGED_ENV.map((k) => [k, process.env[k]]));
}
function restoreEnv(): void {
  for (const k of MANAGED_ENV) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

const TEST_DECK_ID = "00000000-0000-4000-a000-000000000099";
/** The MCP endpoint the spawn binds: the configured endpoint, always ending in `/mcp`. */
function expectedMcpUrl(): string {
  return `${getAgentDeckMcpUrl().replace(/\/mcp\/?$/, "")}/mcp`;
}
let repo: string;
let remote: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

before(() => {
  // Home scratch, never OS temp: the per-attempt guard refuses temp-dir worktrees, and the
  // coordinator worktree lives beside the repo it was cloned from.
  repo = fs.mkdtempSync(path.join(HOME_SCRATCH, "dealer-muse-repo-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  remote = fs.mkdtempSync(path.join(HOME_SCRATCH, "dealer-muse-remote-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
});
after(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(remote, { recursive: true, force: true });
});

function makeMuseIssue(opts: { maxInfraAttempts?: number; deckId?: string | null } = {}): string {
  // The Agents form requires a deck; the Muse developer session receives it on the exec lane.
  // A null deckId simulates a legacy deck-less profile: the form can no longer produce one,
  // so create with a deck and clear the column directly.
  const dev = createAgent({
    name: `muse-${Math.random()}`,
    runtime: "muse_code",
    deckId: opts.deckId ?? TEST_DECK_ID,
  });
  if (opts.deckId === null) {
    getDb().prepare("UPDATE agents SET deck_id = NULL WHERE id = ?").run(dev.id);
  }
  const rev = createAgent({ name: `rev-${Math.random()}`, runtime: "codex_local", deckId: TEST_DECK_ID });
  return createIssue({
    title: "Add widget",
    description: "Build the widget.",
    acceptanceCriteria: "Widget renders.",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 3,
    maxInfraAttempts: opts.maxInfraAttempts ?? 3,
    source: "manual",
  }).id;
}

/** Same in-memory GitHub as developer-effect.test.ts: real git tells it the head SHA. */
function fakeGithub(): GithubFn {
  const prs = new Map<string, { number: number; url: string; base: string }>();
  let next = 200;
  const remoteHead = (branch: string) => git(remote, "rev-parse", branch);
  return {
    async viewPr({ branch, number }) {
      if (!branch) throw new Error("explicit branch required");
      const pr = prs.get(branch);
      if (!pr || (number != null && number !== pr.number)) return null;
      return { number: pr.number, url: pr.url, baseRefName: pr.base, headRefName: branch, headRefOid: remoteHead(branch), isDraft: true };
    },
    async createDraftPr({ base, head }) {
      const number = next++;
      const url = `https://github.com/o/r/pull/${number}`;
      prs.set(head!, { number, url, base });
      return { ok: true, number, url };
    },
    async checksSnapshot() {
      return "success";
    },
    async publishReview() {
      throw new Error("unused");
    },
  };
}

/** Live deck preflight stub: the test deck answers as bound (same shape as the real MCP tool). */
import { withDeckGrantChannel, deckGrantChannelResult } from "../test-support/deck-grant-channel.js";
import { createFakeWorkerDeckGrantIssuer } from "../test-support/worker-grant-fake.js";
function museDeckCallTool(deckId: string = TEST_DECK_ID) {
  return async (name: string, args: Record<string, unknown>) => {
    const grant = deckGrantChannelResult(name, args);
    if (grant) return grant;
    if (name !== "get_bound_deck") throw new Error(`unexpected deck call ${name}`);
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ id: deckId, name: "test-deck" }) }],
    };
  };
}

function registerMuseDeveloper(deckCallTool: (name: string, args: Record<string, unknown>) => Promise<unknown> = museDeckCallTool()): void {
  registerEffectHandler("developer", (ctx) =>
    runDeveloperEffect(ctx, { deckCallTool, spawn: museLaneSpawn, github: fakeGithub() })
  );
}

/** Spawn wrapper that counts invocations — proves preflight failures never reach a child process. */
function countingSpawn(counter: { count: number }): typeof realDeveloperSpawn {
  return async (input) => {
    counter.count += 1;
    return museLaneSpawn(input);
  };
}

async function pump(max = 1): Promise<void> {
  for (let i = 0; i < max; i++) {
    await runCoordinatorTick({ leaseOwner: "pump" });
    await drainCoordinator();
  }
}

function recorded(): {
  argv: string[];
  cwd: string;
  cwdReal: string;
  xdgConfigHome: string;
  xdgDataHome: string;
  noAutoUpdate: string;
  settings: string;
  authLinked: boolean;
  authSymlink: boolean;
  apiKeyStdin: boolean;
  stdinBytes: number;
  envLeak: Record<string, boolean>;
  porcelain: string;
} {
  return JSON.parse(fs.readFileSync(RECORD, "utf8"));
}

/** The captured settings file: exactly one required agent-deck server, accepted by the guard. */
function expectDeckSettings(rec: ReturnType<typeof recorded>, issueId: string, deckId: string = TEST_DECK_ID): Record<string, any> {
  const settings = JSON.parse(rec.settings) as Record<string, any>;
  assert.deepEqual(Object.keys(settings).sort(), ["mcpServers", "run", "runtime_capabilities", "schema_version"]);
  assert.deepEqual(Object.keys(settings.mcpServers), ["agent-deck"]);
  const server = settings.mcpServers["agent-deck"];
  assert.equal(server.type, "streamable-http");
  assert.equal(server.url, expectedMcpUrl());
  assert.equal(server.mode, "required");
  // NOT-305: every worker session carries an opaque Deck correlation UUID, passed here
  // as the exact x-agent-deck-correlation-id observability header.
  const dev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
  assert.ok(dev.deckCorrelationId, "the developer session persists a Deck correlation ID");
  // cwdReal was resolved by the fixture at spawn time: the coordinator removes the
  // worktree after the turn, so resolving rec.cwd here would race cleanup.
  // NOT-1338: the scoped grant rides beside deck/workspace/correlation — never Authorization.
  assert.match(server.headers["x-agent-deck-grant"] ?? "", /^adg_ag_[0-9a-f-]+_[0-9a-f]+$/, "settings carry the scoped grant");
  assert.deepEqual(
    { ...server.headers, "x-agent-deck-grant": "<scoped-grant>" },
    {
      "x-agent-deck-deck-id": deckId,
      "x-agent-deck-workspace": rec.cwdReal,
      "x-agent-deck-correlation-id": dev.deckCorrelationId,
      "x-agent-deck-grant": "<scoped-grant>",
    },
  );
  assert.equal("enabled_tools" in server, false, "developers are unfiltered: no allowlist claim");
  assert.equal("disabled_tools" in server, false, "developers are unfiltered: no denylist claim");
  assertMuseSettings(
    settings,
    {
      url: expectedMcpUrl(),
      deckId,
      workspace: rec.cwdReal,
      correlationId: dev.deckCorrelationId,
      grantToken: server.headers["x-agent-deck-grant"],
    },
    "developer"
  );
  return settings;
}

test("fake-Muse developer session goes admission → verified branch → draft PR, with a frozen muse_code snapshot", async () => {
  const issueId = makeMuseIssue();
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "success";
  assert.equal(startWorkflow(issueId).ok, true);
  await pump();

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "reviewing");
  assert.equal(issue.branch, `issue-${issueId}`);
  assert.ok(issue.prNumber);
  assert.ok(git(repo, "ls-remote", "origin", `refs/heads/${issue.branch}`).length > 0);
  assert.equal(git(remote, "show", `${issue.branch}:feature.txt`), "implemented");

  const dev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
  assert.equal(dev.status, "done");
  assert.equal(dev.runtime, "muse_code");
  const snapshot = parseProfileSnapshot(dev.profileSnapshotJson)!;
  assert.equal(snapshot.runtime, "muse_code");
  assert.equal(snapshot.model, MUSE_CODE_CONTRIBUTOR_MODEL);

  const conclusion = listArtifactsForIssue(issueId).find((a) => a.kind === "implementation_conclusion")!;
  assert.match(String((JSON.parse(conclusion.contentJson!) as { text: string }).text), /added the widget/);
});

test("the turn runs the isolated exec lane (never serve) with the required agent-deck server and the exact environment", async () => {
  const issueId = makeMuseIssue();
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "success";
  startWorkflow(issueId);
  await pump();

  const rec = recorded();
  // Exec lane, not the shared serve host: the serve protocol has no per-session MCP identity and
  // could never produce a per-attempt settings file — the binary itself ran here.
  assert.equal(rec.argv[0], "exec");
  for (const expected of ["--json", "--no-foreign-personal-context", "--disable-web-tools", "--api-key-stdin"]) {
    assert.ok(rec.argv.includes(expected), expected);
  }
  assert.equal(rec.argv[rec.argv.indexOf("--model") + 1], MUSE_CODE_CONTRIBUTOR_MODEL);
  assert.equal(rec.argv[rec.argv.indexOf("--approval-mode") + 1], "never");
  assert.equal(rec.argv[rec.argv.indexOf("--sandbox-network") + 1], "restricted");
  assert.equal(rec.argv[rec.argv.indexOf("--max-model-steps") + 1], "300");
  for (const forbidden of ["--yolo", "--disable-sandbox", "--trust-workspace", "--mcp-config", "--agents"]) {
    assert.ok(!rec.argv.includes(forbidden), forbidden);
  }
  assert.equal(rec.noAutoUpdate, "1");
  // Per-attempt config lives under the Dealer-owned worker MCP config root — outside the
  // worktree and outside OS temp — and is removed after the session.
  const mcpRoot = fs.realpathSync(getWorkerMcpConfigDir());
  assert.ok(rec.xdgConfigHome.startsWith(`${mcpRoot}${path.sep}`), rec.xdgConfigHome);
  assert.ok(rec.xdgDataHome.startsWith(`${mcpRoot}${path.sep}`), rec.xdgDataHome);
  assert.ok(!rec.xdgConfigHome.startsWith(rec.cwd), "config is not under the worktree");
  assert.equal(fs.existsSync(rec.xdgConfigHome), false, "per-attempt config removed after success");
  assert.equal(fs.existsSync(rec.xdgDataHome), false, "per-attempt data removed after success");
  expectDeckSettings(rec, issueId);
  // Exact environment: ambient secrets and sentinels never reached the child.
  assert.deepEqual(rec.envLeak, {
    META_API_KEY: false,
    MUSE_SENTINEL: false,
    CODEX_HOME: false,
    DEALER_MUSE_SENTINEL: false,
  });
  // API-key auth travels on stdin only: the key is in neither argv, env, settings, nor the record.
  assert.equal(rec.apiKeyStdin, true);
  assert.equal(rec.stdinBytes, FAKE_API_KEY.length + 1);
  assert.equal(rec.authLinked, false, "api-key auth links no auth file");
  const recordRaw = fs.readFileSync(RECORD, "utf8");
  assert.ok(!recordRaw.includes(FAKE_API_KEY), "record holds a stdin length, never the key");
  assert.ok(!rec.settings.includes(FAKE_API_KEY), "settings hold no key");
  // The config dir is outside the worktree, so the worktree was porcelain-clean at spawn time.
  assert.equal(rec.porcelain, "");
});

test("saved-login auth is symlinked, never copied, and carries no stdin key", async () => {
  const operatorAuthDir = path.join(process.env.XDG_CONFIG_HOME!, "muse");
  fs.mkdirSync(operatorAuthDir, { recursive: true });
  const operatorAuth = path.join(operatorAuthDir, "auth.json");
  fs.writeFileSync(operatorAuth, '{"token":"operator-owned"}');

  const issueId = makeMuseIssue();
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "success";
  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "reviewing");
  const rec = recorded();
  assert.equal(rec.authLinked, true);
  assert.equal(rec.authSymlink, true, "the login is linked, never copied");
  assert.equal(rec.apiKeyStdin, false);
  assert.equal(rec.stdinBytes, 0, "no key on stdin for saved-login auth");
  assert.equal(fs.existsSync(rec.xdgConfigHome), false, "per-attempt config (and link) removed");
  assert.equal(fs.readFileSync(operatorAuth, "utf8"), '{"token":"operator-owned"}', "operator credentials untouched");
  expectDeckSettings(rec, issueId);
});

test("usage events record muse_code, the confirmed model, duration and tokens; cost stays null", async () => {
  const issueId = makeMuseIssue();
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "success";
  startWorkflow(issueId);
  await pump();

  const [usage] = listUsageEventsForIssue(issueId);
  assert.equal(usage!.runtime, "muse_code");
  assert.equal(usage!.model, MUSE_CODE_CONTRIBUTOR_MODEL);
  assert.ok(usage!.durationMs! > 0);
  // fake-muse success USAGE: input 1000 + cache_read 50 + cache_write 0 (disjoint, like Claude).
  assert.equal(usage!.tokensIn, 1050);
  assert.equal(usage!.tokensOut, 200);
  assert.equal(usage!.costUsd, null);
});

test("tokens are null (not zero) when Muse reports no usage", async () => {
  const issueId = makeMuseIssue();
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "success-no-usage";
  startWorkflow(issueId);
  await pump();

  assert.equal(getIssue(issueId)!.status, "reviewing");
  const [usage] = listUsageEventsForIssue(issueId);
  assert.equal(usage!.runtime, "muse_code");
  assert.equal(usage!.model, MUSE_CODE_CONTRIBUTOR_MODEL);
  assert.equal(usage!.tokensIn, null);
  assert.equal(usage!.tokensOut, null);
  assert.equal(usage!.costUsd, null);
});

test("auth failure takes the infra-retry path without spending a review round", async () => {
  const issueId = makeMuseIssue();
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "auth";
  startWorkflow(issueId);
  await pump();

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "developing");
  assert.equal(issue.currentRound, 1, "no review round spent");
  assert.equal(issue.infraAttempts, 1, "one infra attempt spent");
  const dev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
  assert.equal(dev.status, "failed");
  assert.match(dev.errorJson ?? "", /Muse Code auth required/);
  const retry = listWorkItemsForIssue(issueId).find((w) => w.status === "pending");
  assert.ok(retry, "a fresh developer attempt is queued");
  assert.equal(listUsageEventsForIssue(issueId).length, 1, "the failed spawn still records usage");
  const rec = recorded();
  assert.equal(fs.existsSync(rec.xdgConfigHome), false, "per-attempt config removed after auth failure");
});

test("a usage cap finishes the capped item and parks visibly with no fallback, spending no attempt", async () => {
  const issueId = makeMuseIssue();
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "usage-cap";
  // NOT-1257 exhausted branch: earlier tests in this file accumulate other
  // profiles, so cap every non-Muse capacity account up front (the Muse
  // account is capped by the session itself). With no eligible fallback the
  // capped exit must park visibly rather than reroute — the same controlled
  // availability as the usage-cap integration test's exhausted phase.
  const exhaustedUntil = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
  for (const runtime of ["claude_code", "claude_code_meta", "codex_local", "cursor_local"] as const) {
    recordRuntimeAvailability({
      runtime,
      unavailableUntil: exhaustedUntil,
      reason: `${runtime} usage capped — NOT-1257 exhausted test`,
    });
  }
  startWorkflow(issueId);
  await pump();

  const issue = getIssue(issueId)!;
  assert.equal(issue.currentRound, 1);
  assert.equal(issue.infraAttempts, 0, "a usage cap defers without spending an attempt");
  // NOT-1257: with only the capped Muse profile available the capped item
  // finishes (no silent pending deferral behind an idle active status) and
  // the issue parks in needs_human with a resumable action instead.
  const item = listWorkItemsForIssue(issueId)[0]!;
  assert.equal(item.status, "done", "the capped item is finished, not left pending");
  assert.ok(
    !listWorkItemsForIssue(issueId).some((w) => w.status === "pending" || w.status === "leased"),
    "no silent pending continuation behind the park",
  );
  assert.equal(issue.status, "needs_human", "the park is supervisor-visible, never idle developing");
  assert.match(issue.currentIntent ?? "", /^developer usage-capped until \S+/);
  const open = listHumanActionsForIssue(issueId).filter((a) => a.status === "open");
  assert.equal(open.length, 1, "one resumable human action parks the wait");
  assert.equal(open[0]!.actionType, "policy_escalation");
  assert.match(open[0]!.reason, /^developer usage-capped until /);
  assert.ok(listWorkflowEventsForIssue(issueId).some((e) => e.type === "worker.deferred"));
  const availability = runtimeAvailability("muse_code");
  assert.equal(availability.available, false, "muse_code is marked unavailable");
  assert.match(availability.available ? "" : availability.reason, /muse_code usage capped/);
});

test("a timeout follows the existing timeout path (infra retry, no review round)", async () => {
  const issueId = makeMuseIssue();
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "hang";
  process.env.SESSION_IDLE_TIMEOUT_MS = "600";
  try {
    startWorkflow(issueId);
    await pump();
  } finally {
    delete process.env.SESSION_IDLE_TIMEOUT_MS;
  }

  const issue = getIssue(issueId)!;
  assert.equal(issue.currentRound, 1);
  assert.equal(issue.infraAttempts, 1);
  const dev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
  assert.equal(dev.status, "timed_out");
  const rec = recorded();
  assert.equal(fs.existsSync(rec.xdgConfigHome), false, "per-attempt config removed after timeout");
});

test("a run whose server-confirmed model differs is a failed session, not a handoff", async () => {
  const issueId = makeMuseIssue();
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "wrong-model";
  startWorkflow(issueId);
  await pump();

  const issue = getIssue(issueId)!;
  assert.equal(issue.currentRound, 1);
  assert.equal(issue.infraAttempts, 1);
  assert.notEqual(issue.status, "reviewing");
  const dev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
  assert.equal(dev.status, "failed");
  assert.equal(listUsageEventsForIssue(issueId)[0]!.model, "some-other-model", "the model that ran is recorded");
});

for (const [scenario, tool] of [
  ["cron", "cron_create"],
  ["cron-list", "cron_list"],
] as const) {
  test(`a session that called ${tool} fails as muse_cron_used and escalates to the operator`, async () => {
    const issueId = makeMuseIssue();
    registerMuseDeveloper();
    process.env.FAKE_MUSE_SCENARIO = scenario;
    startWorkflow(issueId);
    await pump();

    const issue = getIssue(issueId)!;
    assert.equal(issue.status, "needs_human");
    assert.equal(issue.infraAttempts, 0, "no retry: the same model would get the same tool");
    assert.equal(issue.branch, null, "nothing was pushed or handed off");
    assert.equal(git(repo, "ls-remote", "origin", `refs/heads/issue-${issueId}`), "");

    const dev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
    assert.equal(dev.status, "failed");
    assert.match(dev.errorJson ?? "", /muse_cron_used/);
    const action = listHumanActionsForIssue(issueId).find((a) => a.status === "open");
    assert.equal(action?.actionType, "policy_escalation");
    assert.match(action?.reason ?? JSON.stringify(action), /muse_cron_used/);
    assert.ok(listWorkflowEventsForIssue(issueId).some((e) => e.type === "worker.failed"));
    // The worktree is kept for inspection; the per-attempt config outside it is removed.
    const rec = recorded();
    assert.equal(fs.existsSync(rec.xdgConfigHome), false);
    assert.equal(fs.existsSync(rec.xdgDataHome), false);
    assert.equal(listUsageEventsForIssue(issueId).length, 1, "the spend is still recorded");
  });
}

// ── deck admission: Muse is fail-closed without a deck, like every runtime ───────────────────

test("a Muse developer profile without deckId fails as deck_failure before any Muse process starts", async () => {
  const issueId = makeMuseIssue({ deckId: null });
  const spawnCounter = { count: 0 };
  registerEffectHandler("developer", (ctx) =>
    runDeveloperEffect(ctx, {
      deckCallTool: museDeckCallTool(),
      spawn: countingSpawn(spawnCounter),
      github: fakeGithub(),
    })
  );
  assert.equal(startWorkflow(issueId).ok, true);
  await pump();

  assert.equal(spawnCounter.count, 0, "no spawn without a deck");
  assert.equal(fs.existsSync(RECORD), false, "no Muse process ever started");
  const dev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
  assert.equal(dev.status, "failed");
  assert.match(dev.errorJson ?? "", /deck/i);
  assert.notEqual(getIssue(issueId)!.status, "reviewing");
});

test("an unreachable deck waits as deck_unavailable without spawning", async () => {
  const issueId = makeMuseIssue();
  const spawnCounter = { count: 0 };
  const unreachable = async () => {
    throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1110"), { code: "ECONNREFUSED" });
  };
  registerEffectHandler("developer", (ctx) =>
    runDeveloperEffect(ctx, {
      deckCallTool: unreachable,
      spawn: countingSpawn(spawnCounter),
      github: fakeGithub(),
    })
  );
  assert.equal(startWorkflow(issueId).ok, true);
  await pump();

  assert.equal(spawnCounter.count, 0, "no spawn while the deck is unreachable");
  assert.equal(fs.existsSync(RECORD), false, "no Muse process ever started");
  const dev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
  assert.equal(dev.status, "cancelled", "a deck wait is a cancellation, never a crash");
});

test("a responding but wrong deck fails as deck_failure without spawning", async () => {
  const issueId = makeMuseIssue();
  const spawnCounter = { count: 0 };
  registerEffectHandler("developer", (ctx) =>
    runDeveloperEffect(ctx, {
      deckCallTool: museDeckCallTool("some-other-deck-id"),
      spawn: countingSpawn(spawnCounter),
      github: fakeGithub(),
    })
  );
  assert.equal(startWorkflow(issueId).ok, true);
  await pump();

  assert.equal(spawnCounter.count, 0, "no spawn on a deck mismatch");
  assert.equal(fs.existsSync(RECORD), false, "no Muse process ever started");
  const dev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
  assert.equal(dev.status, "failed");
  assert.match(dev.errorJson ?? "", /deck/i);
});

// ── per-attempt config cleanup, on the spawn itself ────────────────────────────────────────────

function scratchWorktree(): string {
  const wt = fs.mkdtempSync(path.join(HOME_SCRATCH, "dealer-muse-wt-"));
  git(wt, "init", "-q", "-b", "main");
  git(wt, "config", "user.email", "t@example.com");
  git(wt, "config", "user.name", "T");
  fs.writeFileSync(path.join(wt, "a.txt"), "a\n");
  git(wt, "add", ".");
  git(wt, "commit", "-q", "-m", "init");
  return wt;
}

/** Direct spawn input on a scratch worktree: the deck comes from the frozen profile value. */
function directInput(wt: string, sessionId: string, extra: Record<string, unknown> = {}) {
  return {
    // NOT-1338: direct sessions issue from the fake test Deck, never REST.
    grantIssuer: createFakeWorkerDeckGrantIssuer(),
    sessionId,
    runtime: "muse_code",
    policy: { worktreeWrite: true } as never,
    model: MUSE_CODE_CONTRIBUTOR_MODEL,
    deckId: TEST_DECK_ID,
    agentDeckUrl: expectedMcpUrl(),
    prompt: "Implement it",
    cwd: wt,
    timeoutMs: 20_000,
    logPath: path.join(HOME_SCRATCH, `muse-log-${sessionId}.ndjson`),
    ...extra,
  } as Parameters<typeof runMuseDeveloperSession>[0];
}

for (const scenario of ["success", "auth", "usage-cap", "cron"]) {
  test(`per-attempt Muse config is removed after a ${scenario} session`, async () => {
    const wt = scratchWorktree();
    try {
      process.env.FAKE_MUSE_SCENARIO = scenario;
      // NOT-1338 repair: named issuer — the locally issued grant must be
      // revoked after the session, success or failure, not just consumed.
      const issuer = createFakeWorkerDeckGrantIssuer();
      const result = await runMuseDeveloperSession(
        directInput(wt, "00000000-0000-4000-8000-000000000001", { grantIssuer: issuer })
      );
      assert.deepEqual(issuer.cleanupIds, issuer.issuedIds, "locally issued grant revoked after the session");
      assert.deepEqual(issuer.pendingIds, [], "no pending cleanup after a clean session");
      const rec = recorded();
      const mcpRoot = fs.realpathSync(getWorkerMcpConfigDir());
      assert.ok(rec.xdgConfigHome.startsWith(`${mcpRoot}${path.sep}`), "config was written outside the worktree and outside temp");
      assert.equal(fs.existsSync(rec.xdgConfigHome), false);
      assert.equal(fs.existsSync(rec.xdgDataHome), false);
      assert.deepEqual(rec.envLeak, {
        META_API_KEY: false,
        MUSE_SENTINEL: false,
        CODEX_HOME: false,
        DEALER_MUSE_SENTINEL: false,
      });
      assert.ok(!fs.readFileSync(RECORD, "utf8").includes(FAKE_API_KEY), "no key in the record");
      assert.ok(result.muse);
      fs.rmSync(result.logPath, { force: true });
      if (result.muse.rawLogPath) fs.rmSync(result.muse.rawLogPath, { force: true });
    } finally {
      fs.rmSync(wt, { recursive: true, force: true });
    }
  });
}

test("per-attempt Muse config is removed when the process cannot be started", async () => {
  const wt = scratchWorktree();
  const prev = process.env.MUSE_CLI;
  process.env.MUSE_CLI = path.join(wt, "no-such-muse");
  const before = new Set(fs.readdirSync(getWorkerMcpConfigDir()));
  const issuer = createFakeWorkerDeckGrantIssuer();
  try {
    await assert.rejects(
      runMuseDeveloperSession(directInput(wt, "00000000-0000-4000-8000-000000000002", { grantIssuer: issuer }))
    );
    // NOT-1338 repair: spawnCli consumed the grant before the spawn failed;
    // the consumed locally issued grant is still revoked, not leaked.
    assert.deepEqual(issuer.cleanupIds, issuer.issuedIds, "consumed grant revoked after spawn failure");
    assert.equal(fs.existsSync(RECORD), false, "no Muse process ever started");
    // NOT-1338 repair r3: when that cleanup itself fails on storage (no
    // durable pending row), the failure surfaces alongside the spawn
    // failure instead of hiding behind it — naming the live grant.
    const storageIssuer = createFakeWorkerDeckGrantIssuer({ failRevokeStorage: true });
    await assert.rejects(
      runMuseDeveloperSession(directInput(wt, "00000000-0000-4000-8000-000000000003", { grantIssuer: storageIssuer })),
      (err: unknown) => {
        assert.ok(err instanceof AggregateError, "spawn and cleanup failures both surface");
        assert.match((err as AggregateError).message, /also failed/, "cleanup failure is not hidden behind the spawn failure");
        assert.ok(
          (err as AggregateError).message.includes(storageIssuer.issuedIds[0] ?? ""),
          "combined error names the still-live grant for by-id revocation",
        );
        return true;
      },
    );
    assert.deepEqual(storageIssuer.cleanupIds, [], "storage failure persisted no cleanup record");
  } finally {
    process.env.MUSE_CLI = prev;
    fs.rmSync(wt, { recursive: true, force: true });
  }
  const after = new Set(fs.readdirSync(getWorkerMcpConfigDir()));
  assert.deepEqual([...after].filter((e) => !before.has(e)), [], "no stranded attempt dir");
});

test("an aborted session still removes the per-attempt config", async () => {
  const wt = scratchWorktree();
  const controller = new AbortController();
  try {
    process.env.FAKE_MUSE_SCENARIO = "hang";
    const pending = runMuseDeveloperSession(
      directInput(wt, "00000000-0000-4000-8000-000000000003", {
        timeoutMs: 30_000,
        signal: controller.signal,
      })
    );
    setTimeout(() => controller.abort(), 500);
    await pending;
    const rec = recorded();
    assert.equal(fs.existsSync(rec.xdgConfigHome), false, "per-attempt config removed after abort");
  } finally {
    delete process.env.FAKE_MUSE_SCENARIO;
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test("missing credentials fail before spawn: nothing is written and no process starts", async () => {
  const wt = scratchWorktree();
  const savedKey = process.env.META_API_KEY;
  const savedCfg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(HOME_SCRATCH, "cfg-noauth-"));
  delete process.env.META_API_KEY;
  try {
    await assert.rejects(
      runMuseDeveloperSession(directInput(wt, "00000000-0000-4000-8000-000000000004")),
      /Muse Code auth required/
    );
    assert.equal(fs.existsSync(RECORD), false, "no Muse process ever started");
  } finally {
    if (savedKey === undefined) delete process.env.META_API_KEY;
    else process.env.META_API_KEY = savedKey;
    process.env.XDG_CONFIG_HOME = savedCfg;
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test("a missing deckId fails before spawn: nothing is written and no process starts", async () => {
  const wt = scratchWorktree();
  try {
    await assert.rejects(
      runMuseDeveloperSession(directInput(wt, "00000000-0000-4000-8000-000000000005", { deckId: null })),
      /deckId/
    );
    assert.equal(fs.existsSync(RECORD), false, "no Muse process ever started");
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

// ── NOT-919: Muse Dev model selection — profile round-trip, launch, log evidence ─────────────

test("NOT-919: a Muse Dev profile saves and reloads Ember and Spark; unset and existing Spark profiles keep Spark", () => {
  const ember = createAgent({ name: `muse-ember-${Math.random()}`, runtime: "muse_code", deckId: TEST_DECK_ID, defaultModel: MUSE_CODE_EMBER_MODEL });
  assert.equal(getAgent(ember.id)!.defaultModel, MUSE_CODE_EMBER_MODEL, "Ember round-trips");
  // Restoring Spark is one profile edit.
  assert.equal(updateAgent(ember.id, { defaultModel: MUSE_CODE_CONTRIBUTOR_MODEL })!.defaultModel, MUSE_CODE_CONTRIBUTOR_MODEL);
  assert.equal(getAgent(ember.id)!.defaultModel, MUSE_CODE_CONTRIBUTOR_MODEL, "Spark round-trips");
  assert.equal(updateAgent(ember.id, { defaultModel: MUSE_CODE_EMBER_MODEL })!.defaultModel, MUSE_CODE_EMBER_MODEL);
  // An edit that does not touch the model keeps the selection.
  assert.equal(updateAgent(ember.id, { name: `renamed-${Math.random()}` })!.defaultModel, MUSE_CODE_EMBER_MODEL);

  // Unset → Spark, on create and when explicitly cleared.
  const unset = createAgent({ name: `muse-unset-${Math.random()}`, runtime: "muse_code", deckId: TEST_DECK_ID });
  assert.equal(unset.defaultModel, MUSE_CODE_CONTRIBUTOR_MODEL);
  assert.equal(updateAgent(ember.id, { defaultModel: null })!.defaultModel, MUSE_CODE_CONTRIBUTOR_MODEL);

  // An existing Spark profile (pre-NOT-919 row) keeps Spark through unrelated edits.
  const legacy = createAgent({ name: `muse-legacy-${Math.random()}`, runtime: "muse_code", deckId: TEST_DECK_ID });
  assert.equal(updateAgent(legacy.id, { purpose: "existing Spark profile" })!.defaultModel, MUSE_CODE_CONTRIBUTOR_MODEL);
  // A legacy row with no stored model, and a row switched in from another runtime, resolve to Spark.
  getDb().prepare("UPDATE agents SET default_model = NULL WHERE id = ?").run(legacy.id);
  assert.equal(updateAgent(legacy.id, { purpose: "legacy null" })!.defaultModel, MUSE_CODE_CONTRIBUTOR_MODEL);
  const codex = createAgent({ name: `codex-${Math.random()}`, runtime: "codex_local", deckId: TEST_DECK_ID, defaultModel: "gpt-5.6-sol" });
  assert.equal(updateAgent(codex.id, { runtime: "muse_code" })!.defaultModel, MUSE_CODE_CONTRIBUTOR_MODEL);
});

test("NOT-919: unsupported Muse model ids are rejected before save, and before launch", async () => {
  for (const bad of ["muse-ember-9.9", "gpt-5.6-sol", "muse-spark-1.3"]) {
    assert.match(museModelSelectionError("muse_code", bad) ?? "", /Unsupported Muse Code model/, bad);
    const name = `muse-bad-${Math.random()}`;
    assert.throws(
      () => createAgent({ name, runtime: "muse_code", deckId: TEST_DECK_ID, defaultModel: bad }),
      AgentModelSelectionError
    );
    assert.equal(listAgents().some((a) => a.name === name), false, "nothing stored");
  }
  assert.equal(museModelSelectionError("muse_code", MUSE_CODE_EMBER_MODEL), null);
  assert.equal(museModelSelectionError("muse_code", null), null);
  assert.equal(museModelSelectionError("codex_local", "anything"), null, "other runtimes are unaffected");
  const ember = createAgent({ name: `muse-keep-${Math.random()}`, runtime: "muse_code", deckId: TEST_DECK_ID, defaultModel: MUSE_CODE_EMBER_MODEL });
  assert.throws(() => updateAgent(ember.id, { defaultModel: "muse-ember-9.9" }), AgentModelSelectionError);
  assert.equal(getAgent(ember.id)!.defaultModel, MUSE_CODE_EMBER_MODEL, "a rejected edit changes nothing");

  // A frozen snapshot carrying an unsupported id (e.g. a row edited outside Dealer) never launches.
  const wt = scratchWorktree();
  try {
    await assert.rejects(
      runMuseDeveloperSession(directInput(wt, "00000000-0000-4000-8000-000000000919", { model: "muse-ember-9.9" })),
      /Unsupported Muse Code developer model/
    );
    assert.equal(fs.existsSync(RECORD), false, "no Muse process ever started");
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
  }
});

test("NOT-919: Muse stays ineligible for review whichever model it selects", () => {
  for (const model of [MUSE_CODE_EMBER_MODEL, MUSE_CODE_CONTRIBUTOR_MODEL]) {
    const muse = createAgent({ name: `muse-rev-${Math.random()}`, runtime: "muse_code", deckId: TEST_DECK_ID, defaultModel: model });
    assert.match(reviewerAssignmentError(muse.id) ?? "", /Muse Code cannot be a reviewer \(developer role only\)/, model);
  }
});

/** The developer session's normalized log `result` event — where the confirmed model is logged. */
function loggedMuseResult(issueId: string): { requestedModel: string; confirmedModel: string | null; failure: unknown } {
  const dev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
  const logPath = dev.logPath;
  assert.ok(logPath, "the developer session records its log path");
  const line = fs.readFileSync(logPath, "utf8").split("\n").find((l) => l.includes('"type":"result"'));
  assert.ok(line, "the session log carries a result event");
  const { muse } = JSON.parse(line) as { muse: { requestedModel: string; confirmedModel: string | null; failure: unknown } };
  return { requestedModel: muse.requestedModel, confirmedModel: muse.confirmedModel, failure: muse.failure };
}

test("NOT-919 exit predicate: a Muse Dev session confirms Ember in its log; switching back confirms Spark with the same developer-only restrictions", async () => {
  const shapes: string[][] = [];
  const dev = createAgent({ name: `muse-pilot-${Math.random()}`, runtime: "muse_code", deckId: TEST_DECK_ID, defaultModel: MUSE_CODE_EMBER_MODEL });
  const rev = createAgent({ name: `rev-${Math.random()}`, runtime: "codex_local", deckId: TEST_DECK_ID });
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "success";
  for (const model of [MUSE_CODE_EMBER_MODEL, MUSE_CODE_CONTRIBUTOR_MODEL]) {
    if (model === MUSE_CODE_CONTRIBUTOR_MODEL) {
      // Restore Spark: one profile edit, no other change.
      updateAgent(dev.id, { defaultModel: MUSE_CODE_CONTRIBUTOR_MODEL });
    }
    // Each run starts like a fresh test: the previous issue's queued review must not hold the slot.
    getDb().exec("DELETE FROM work_items");
    fs.rmSync(RECORD, { force: true });
    const issueId = createIssue({
      title: `Pilot ${model}`,
      description: "Build the widget.",
      acceptanceCriteria: "Widget renders.",
      repo,
      baseBranch: "main",
      developerAgentId: dev.id,
      reviewerAgentId: rev.id,
      maxReviewRounds: 3,
      maxInfraAttempts: 3,
      source: "manual",
    }).id;
    assert.equal(startWorkflow(issueId).ok, true);
    await pump();

    assert.equal(getIssue(issueId)!.status, "reviewing", `${model} session handed off`);
    const session = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
    assert.equal(parseProfileSnapshot(session.profileSnapshotJson)!.model, model, "the frozen snapshot carries the selection");
    const rec = recorded();
    assert.equal(rec.argv.filter((a) => a === "--model").length, 1);
    assert.equal(rec.argv[rec.argv.indexOf("--model") + 1], model, "launched with exactly the selected --model");
    expectDeckSettings(rec, issueId);
    const masked = [...rec.argv];
    for (const flag of ["--model", "--session-id", "--prompt-file"]) masked[masked.indexOf(flag) + 1] = "<value>";
    shapes.push(masked);

    const logged = loggedMuseResult(issueId);
    console.log(`[NOT-919] developer session log (${model}): ${JSON.stringify({ type: "result", muse: logged })}`);
    assert.deepEqual(logged, { requestedModel: model, confirmedModel: model, failure: null });
    assert.equal(listUsageEventsForIssue(issueId)[0]!.model, model, "usage records the confirmed model");
  }
  assert.deepEqual(shapes[0], shapes[1], "Spark and Ember launch with identical developer-only restrictions");
  assert.ok(!shapes[0]!.includes("--disable-write") && !shapes[0]!.includes("--disable-shell"));
});

test("NOT-919: an Ember session the runtime does not confirm fails visibly and records no model as having run", async () => {
  const dev = createAgent({ name: `muse-unconf-${Math.random()}`, runtime: "muse_code", deckId: TEST_DECK_ID, defaultModel: MUSE_CODE_EMBER_MODEL });
  const rev = createAgent({ name: `rev-${Math.random()}`, runtime: "codex_local", deckId: TEST_DECK_ID });
  registerMuseDeveloper();
  process.env.FAKE_MUSE_SCENARIO = "unconfirmed-model";
  const issueId = createIssue({
    title: "Unconfirmed",
    description: "Build the widget.",
    acceptanceCriteria: "Widget renders.",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  }).id;
  startWorkflow(issueId);
  await pump();

  assert.notEqual(getIssue(issueId)!.status, "reviewing");
  const session = listWorkerSessionsForIssue(issueId).find((s) => s.role === "developer")!;
  assert.equal(session.status, "failed");
  const logged = loggedMuseResult(issueId);
  console.log(`[NOT-919] unconfirmed session log: ${JSON.stringify({ type: "result", muse: logged })}`);
  assert.equal(logged.requestedModel, MUSE_CODE_EMBER_MODEL);
  assert.equal(logged.confirmedModel, null);
  assert.match(JSON.stringify(logged.failure), /server did not confirm model muse-ember-1\.1/);
  assert.equal(listUsageEventsForIssue(issueId)[0]!.model, null, "the requested model is never credited as having run");
});
