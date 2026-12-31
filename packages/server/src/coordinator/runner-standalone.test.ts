// packages/server/src/coordinator/runner-standalone.test.ts
//
// NOT-1452 standalone end-to-end: with `AGENT_DEALER_RUNNER_ENABLED` and
// every `AGENT_RUNNER_*` variable unset, an issue runs its developer
// attempt and its reviewer attempt locally end to end — through the
// production dispatchers (`developerSpawnDispatcher` /
// `reviewerSpawnDispatcher`), the identical contract-v2 wire job, and
// the in-process `@not-so-fat/agent-runner` dispatcher + local worker
// (`createLocalRunnerJobClient`, the client production selects when no
// Runner is configured) — against a fixture bare remote and a stub
// `claude` CLI on PATH, reaching the reviewer verdict. No Runner
// process exists and no dispatcher address is contacted: the only
// injected seams are the workspace preparer's fixture credential/git
// transport (the same seams runner-real-outcomes.test.ts uses for its
// node) and the client override that installs the locally-composed
// standalone client in place of the process-lifetime singleton (whose
// selection is asserted directly below). Everything else — wire job,
// prompt guard, base-pin publish, fenced import, effects, routing — is
// production code.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-standalone-"));
process.env.AGENT_DEALER_HOME = path.join(scratch, "dealer-home");
process.env.MAX_COORDINATOR_CONCURRENCY = "2";
process.env.COORDINATOR_HEARTBEAT_MS = "20";
process.env.COORDINATOR_FAIL_BACKOFF_MS = "0";
process.env.CHECKS_POLL_TIMEOUT_MS = "5000";
process.env.CHECKS_POLL_INTERVAL_MS = "10";
process.env.HEAD_RECONCILE_TIMEOUT_MS = "500";
process.env.HEAD_RECONCILE_INTERVAL_MS = "10";
process.env.REVIEWER_TIMEOUT_MS = "60000";
process.env.REVIEWER_PUBLISH_WAIT_ATTEMPTS = "3";
process.env.REVIEWER_PUBLISH_WAIT_INTERVAL_MS = "10";
process.env.AGENT_DEALER_RUNNER_POLL_INTERVAL_MS = "20";
process.env.AGENT_DEALER_SKIP_GITHUB_HEALTH = "1";
process.env.AGENT_DEALER_SKIP_AGENT_HEALTH = "1";
process.env.AGENT_DEALER_SKIP_LIVE_PROBE = "1";

// Standalone means NONE of the Runner configuration exists.
const RUNNER_ENV_KEYS = [
  "AGENT_DEALER_RUNNER_ENABLED",
  "AGENT_DEALER_RUNNER_BIN",
  "AGENT_DEALER_RUNNER_REMOTE_URL",
  "AGENT_RUNNER_OWNER_ID",
  "AGENT_RUNNER_GRANT_REFERENCE",
  "AGENT_RUNNER_GRANT_ID",
  "AGENT_RUNNER_ACCOUNT_ID",
  "AGENT_RUNNER_DISPATCHER",
  "AGENT_RUNNER_BIN",
  "AGENT_RUNNER_LEADERS",
  "AGENT_RUNNER_DECK_MCP_URL",
  "AGENT_RUNNER_CLAUDE_MCP_URL",
] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of RUNNER_ENV_KEYS) {
  savedEnv[k] = process.env[k];
  delete process.env[k];
}
process.env.AGENT_DEALER_RUNNER_REMOTE_URL = ""; // set to the fixture bare remote in before()

const { migrate } = await import("../db/index.js");
const { createAgent } = await import("../repository/agents.js");
const { createIssue, getIssue } = await import("../repository/issues.js");
const {
  assertLocalRunnerNodeSupported,
  clearSubmittedRunnerJobsForTests,
  createLocalRunnerJobClient,
  defaultLocalRunnerCredentialProvider,
  developerSpawnDispatcher,
  getLocalStandaloneRunnerJobClient,
  getRunnerJobClient,
  reviewerSpawnDispatcher,
  setRunnerJobClientForTests,
  toRunnerWireJob,
} = await import("./runner-spawn.js");
const { getVerificationRunnerClient } = await import("./verification-runner.js");
const { runDeveloperEffect } = await import("./developer-effect.js");
const { runReviewerEffect } = await import("./reviewer-effect.js");
const { startWorkflow } = await import("./commands.js");
const { registerEffectHandler, resetEffectHandlers } = await import("./effect-registry.js");
const { runCoordinatorTick, drainCoordinator } = await import("./worker-loop.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import("../capacity/live-probe.js");
const { clearAllRuntimeAvailability } = await import("../repository/runtime-availability.js");
const { managedRepoPath } = await import("../adapters/managed-repo.js");

type DeveloperOutcome = Awaited<ReturnType<typeof runDeveloperEffect>>;
type ReviewerOutcome = Awaited<ReturnType<typeof runReviewerEffect>>;

const DECK_UUID = "11111111-2222-4333-8444-555555555555";
const REPO = "acme/app";

let BASE_SHA = "";
let bareRemote = "";
let stubBinDir = "";
let scenarioFile = "";
let recordFile = "";
let standaloneClient: { close(): Promise<void> } | null = null;
let fixtureRunGit: ((argv: string[], opts: unknown) => unknown) | null = null;

// NOT-1471 fixture Deck: a loopback MCP endpoint that records the
// pre-launch bind-check `initialize` request (scope headers + bearer) and
// either accepts it or refuses it GRANT_REQUIRED-shaped, so tests can
// prove the standalone worker binds the job's deck — or never launches.
const FIXTURE_DECK_KEY = "adg_fixture-dealer-deck-key-0123456789abcdef";
const WRONG_DEALER_DECK_ID = "99999999-8888-4777-8666-555555555555";
type FixtureDeckRequest = { authorization: string | null; deckId: string | null; workspace: string | null; url: string | undefined };
const fixtureDeck = {
  server: null as http.Server | null,
  url: "",
  mode: "accept" as "accept" | "refuse",
  initializeRequests: [] as FixtureDeckRequest[],
};

async function startFixtureDeck(): Promise<void> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      if (req.method === "DELETE") {
        res.writeHead(200);
        res.end();
        return;
      }
      let parsed: { id?: number; method?: string } = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof parsed;
      } catch {
        parsed = {};
      }
      if (parsed.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (parsed.method === "initialize") {
        const deckId = (req.headers["x-agent-deck-deck-id"] as string | undefined) ?? null;
        fixtureDeck.initializeRequests.push({
          authorization: (req.headers.authorization as string | undefined) ?? null,
          deckId,
          workspace: (req.headers["x-agent-deck-workspace"] as string | undefined) ?? null,
          url: req.url,
        });
        if (fixtureDeck.mode === "refuse") {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id ?? null,
              error: { code: -32001, message: `GRANT_REQUIRED: Deck key is not granted for deck ${deckId}` },
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fixture-deck-session" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id ?? null,
            result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fixture-deck", version: "0" } },
          })
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object", "fixture Deck listened on a loopback port");
  fixtureDeck.server = server;
  fixtureDeck.url = `http://127.0.0.1:${address.port}`;
}

function gitOut(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

type StubRecord = {
  cwd: string;
  head: string | null;
  argv: string[];
  inputFileSha256?: string | null;
  mcpConfig?: string | null;
  deckIdEnv?: string | null;
  deckWorkspaceEnv?: string | null;
  runnerJobIdEnv?: string | null;
};

function stubRecords(): StubRecord[] {
  if (!fs.existsSync(recordFile)) return [];
  return fs.readFileSync(recordFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function writeScenario(name: string, extra: Record<string, unknown> = {}): void {
  fs.writeFileSync(scenarioFile, JSON.stringify({ name, ...extra }));
}

/** Stub `claude` CLI: native stream-json records, real git work in the
 * node's prepared checkout (commit for edit jobs, verdict for readonly). */
function writeStubClaude(): void {
  stubBinDir = path.join(scratch, "stub-bin");
  fs.mkdirSync(stubBinDir, { recursive: true });
  scenarioFile = path.join(scratch, "scenario.json");
  recordFile = path.join(scratch, "stub-invocations.ndjson");
  const script = [
    "#!/usr/bin/env node",
    '"use strict";',
    'const fs = require("node:fs");',
    'const { execFileSync } = require("node:child_process");',
    `const SCENARIO_FILE = ${JSON.stringify(scenarioFile)};`,
    `const RECORD_FILE = ${JSON.stringify(recordFile)};`,
    "const argv = process.argv.slice(2);",
    'function git(args) { return execFileSync("git", args, { encoding: "utf8" }).trim(); }',
    'function head() { try { return git(["rev-parse", "HEAD"]); } catch { return null; } }',
    "async function main() {",
    '  if (argv[0] === "auth" && argv[1] === "status") process.exit(0);',
    // NOT-1458: record the SHA-256 of the ticket file delivered into this
    // checkout (null when the job carried none), so tests can prove the
    // node-side delivery point without touching Dealer's worktree.
    '  let inputFileSha256 = null;',
    '  const delivered = ".agent-dealer-inputs/linear/ticket-note.txt";',
    '  if (fs.existsSync(delivered)) inputFileSha256 = require("node:crypto").createHash("sha256").update(fs.readFileSync(delivered)).digest("hex");',
    // Runner 0.14.0 passes --mcp-config as a scratch file path (cleaned up
    // after launch): capture its contents now so tests can inspect the
    // launch entry. Inline-JSON values pass through unchanged.
    '  let mcpConfig = null;',
    '  const mcpArg = argv.find((a) => a.startsWith("--mcp-config="));',
    '  if (mcpArg) { const v = mcpArg.slice("--mcp-config=".length); try { mcpConfig = v.startsWith("{") ? v : fs.readFileSync(v, "utf8"); } catch {} }',
    '  fs.appendFileSync(RECORD_FILE, JSON.stringify({ argv, cwd: process.cwd(), head: head(), inputFileSha256, mcpConfig, deckIdEnv: process.env.AGENT_DECK_ID ?? null, deckWorkspaceEnv: process.env.AGENT_DECK_WORKSPACE_ROOT ?? null, runnerJobIdEnv: process.env.AGENT_RUNNER_JOB_ID ?? null }) + "\\n");',
    "  await new Promise((res) => { process.stdin.on(\"data\", () => {}); process.stdin.on(\"end\", res); process.stdin.resume(); });",
    "  const sc = JSON.parse(fs.readFileSync(SCENARIO_FILE, \"utf8\"));",
    '  const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    '  const init = () => say({ type: "system", subtype: "init", session_id: "standalone-fixture" });',
    '  const result = (text) => say({ type: "result", subtype: "success", result: text, session_id: "standalone-fixture" });',
    "  switch (sc.name) {",
    '    case "commit": {',
    '      fs.writeFileSync("feature.txt", "implemented\\n"); git(["add", "."]);',
    '      git(["-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "commit", "-q", "-m", "fixture implement"]);',
    "      init();",
    '      say({ type: "assistant", message: { content: [{ type: "text", text: "Implemented." }] }, session_id: "standalone-fixture" });',
    '      result("done"); return 0; }',
    '    case "verdict": {',
    '      const verdict = { verdict: "approved", baseSha: sc.baseSha, headSha: sc.headSha, acceptanceCriteriaAssessment: "All criteria met.", evidenceAssessment: "Diff reviewed.", findings: [], risks: [] };',
    '      const text = "Review complete.\\n\\n```json\\n" + JSON.stringify(verdict, null, 2) + "\\n```";',
    "      init();",
    '      say({ type: "assistant", message: { content: [{ type: "text", text }] }, session_id: "standalone-fixture" });',
    "      result(text); return 0; }",
    '    case "fail-then-commit": {',
    // First developer invocation ends cleanly (exit 0) with sc.concludeText
    // as its conclusion but makes no commit, so the attempt fails as no_pr
    // and exactly that conclusion is carried into the retry prompt as the
    // prior implementation conclusion. Later developer invocations commit.
    // Readonly (reviewer) invocations never touch the counter — a leftover
    // reviewer job from an earlier test in this file must not consume the
    // first-attempt failure.
    '      if (!argv.join(" ").includes("acceptEdits")) return 0;',
    '      let count = 0;',
    '      try { count = Number(fs.readFileSync(sc.counterFile, "utf8")) || 0; } catch {}',
    '      fs.writeFileSync(sc.counterFile, String(count + 1));',
    '      if (count === 0) {',
    "        init();",
    '        say({ type: "assistant", message: { content: [{ type: "text", text: String(sc.concludeText) }] }, session_id: "standalone-fixture" });',
    '        result(String(sc.concludeText)); return 0; }',
    '      fs.writeFileSync("feature.txt", "implemented\\n"); git(["add", "."]);',
    '      git(["-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "commit", "-q", "-m", "fixture implement"]);',
    "      init();",
    '      say({ type: "assistant", message: { content: [{ type: "text", text: "Implemented." }] }, session_id: "standalone-fixture" });',
    '      result("done"); return 0; }',
    '    default: process.stderr.write("unknown fixture scenario " + sc.name + "\\n"); return 9;',
    "  }",
    "}",
    'main().then((c) => process.exit(c), (e) => { process.stderr.write(String((e && e.stack) || e) + "\\n"); process.exit(1); });',
    "",
  ].join("\n");
  fs.writeFileSync(path.join(stubBinDir, "claude"), script, { mode: 0o755 });
}

function fakeGithub() {
  const prs = new Map<string, { number: number; url: string; base: string; isDraft: boolean }>();
  const branchByNumber = new Map<number, string>();
  let nextNumber = 100;
  const remoteHead = (branch: string): string | null => {
    try {
      return gitOut(bareRemote, "rev-parse", `refs/heads/${branch}`);
    } catch {
      return null;
    }
  };
  return {
    async viewPr({ branch, number }: { branch?: string; number?: number | null }) {
      const resolved = branch ?? (number != null ? branchByNumber.get(number) : undefined);
      if (!resolved) return null;
      const pr = prs.get(resolved);
      if (!pr) return null;
      if (number != null && number !== pr.number) return null;
      const headRefOid = remoteHead(resolved);
      if (!headRefOid) return null;
      return { number: pr.number, url: pr.url, baseRefName: pr.base, headRefName: resolved, headRefOid, isDraft: pr.isDraft };
    },
    async createDraftPr({ base, head }: { base: string; head: string }) {
      if (!head) throw new Error("fakeGithub.createDraftPr requires an explicit --head");
      const number = nextNumber++;
      const url = `https://github.com/o/r/pull/${number}`;
      prs.set(head, { number, url, base, isDraft: true });
      branchByNumber.set(number, head);
      return { ok: true, number, url };
    },
    async updatePrBody() {},
    async checksSnapshot() {
      return "success" as const;
    },
    async hasPullRequestWorkflow() {
      return false;
    },
    async markPrReady({ number }: { number: number }) {
      const branch = branchByNumber.get(number);
      const pr = branch ? prs.get(branch) : undefined;
      if (pr) pr.isDraft = false;
    },
    async publishReview({ event }: { event: string }) {
      return { ok: true, event, usedCommentFallback: false };
    },
  };
}

async function pump(max = 1): Promise<void> {
  for (let i = 0; i < max; i++) {
    await runCoordinatorTick({ leaseOwner: "standalone-pump" });
    await drainCoordinator();
  }
}

before(async () => {
  migrate();
  bareRemote = path.join(scratch, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bareRemote]);
  const seed = path.join(scratch, "seed");
  fs.mkdirSync(seed, { recursive: true });
  gitOut(seed, "init", "-q", "-b", "main");
  gitOut(seed, "config", "user.email", "fixture@example.com");
  gitOut(seed, "config", "user.name", "Fixture");
  fs.writeFileSync(path.join(seed, "README.md"), "hello\n");
  gitOut(seed, "add", ".");
  gitOut(seed, "commit", "-q", "-m", "seed");
  gitOut(seed, "remote", "add", "origin", bareRemote);
  gitOut(seed, "push", "-q", "origin", "main");
  BASE_SHA = gitOut(seed, "rev-parse", "HEAD");

  // Coordinator managed checkout for github.com/acme/app (origin = fixture bare).
  const managedClone = managedRepoPath(`github.com/${REPO}` as never);
  fs.mkdirSync(path.dirname(managedClone), { recursive: true });
  execFileSync("git", ["clone", "-q", bareRemote, managedClone]);
  gitOut(managedClone, "config", "user.email", "fixture@example.com");
  gitOut(managedClone, "config", "user.name", "Fixture");

  writeStubClaude();
  writeScenario("commit");
  await startFixtureDeck();

  resetLiveProbeStateForTests();
  setLiveProbeForTests(async () => ({
    status: "unknown",
    accountId: null,
    resetAt: null,
    providerMessage: "standalone fixture stub",
    observedAt: new Date().toISOString(),
  }));

  // Coordinator-side temp-ref resolution reads the fixture bare remote.
  process.env.AGENT_DEALER_RUNNER_REMOTE_URL = bareRemote;

  // The standalone client, composed exactly as production composes it,
  // with only the fixture git transport injected: production git (the
  // WorkspacePreparer's clone/checkout/fenced push) with the fixture
  // bare remote substituted for the github.com URL via insteadOf.
  const workspaceSpec: string = "@not-so-fat/agent-runner/workspace";
  const workspaceMod: any = await import(/* @vite-ignore */ workspaceSpec);
  const baseGit = workspaceMod.createSpawnGitRunner();
  const githubUrl = `https://github.com/${REPO}.git`;
  const parentEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [stubBinDir, path.dirname(process.execPath), "/usr/bin:/bin"].join(path.delimiter),
    HOME: scratch,
    ANTHROPIC_API_KEY: "fixture-anthropic-key",
    // NOT-1471: standalone Dealer needs a real Deck key; the fixture Deck
    // (started above) accepts the pre-launch bind check for it.
    AGENT_DEALER_DECK_KEY: FIXTURE_DECK_KEY,
  };
  delete parentEnv.AGENT_DEALER_RUNNER_ENABLED;
  fixtureRunGit = (argv: string[], opts: unknown) =>
    baseGit(["-c", `url.${bareRemote}.insteadOf=${githubUrl}`, ...argv], opts);
  standaloneClient = createLocalRunnerJobClient({
    rootDir: path.join(scratch, "runner-local"),
    parentEnv,
    deckMcpUrl: fixtureDeck.url,
    pollMs: 10,
    credentialProvider: async ({ repository, ref, sha, mode }: any) => {
      const canPush = mode === "edit";
      if (canPush && !/^runner\/[^/]+\/[^/]+$/.test(ref)) {
        const err = new Error("edit jobs require a runner/<issue>/<session> branch") as Error & { code?: string };
        err.code = "workspace_push_denied";
        throw err;
      }
      return { repository, ref, sha, canPush, token: "fixture-workspace-token" };
    },
    runGit: fixtureRunGit,
  }) as unknown as { close(): Promise<void> };
  setRunnerJobClientForTests(standaloneClient as never);
});

after(async () => {
  setRunnerJobClientForTests(null);
  await standaloneClient?.close().catch(() => undefined);
  await new Promise<void>((resolve) => {
    if (!fixtureDeck.server) return resolve();
    fixtureDeck.server.close(() => resolve());
  });
  clearSubmittedRunnerJobsForTests();
  resetEffectHandlers();
  setLiveProbeForTests(null);
  resetLiveProbeStateForTests();
  clearAllRuntimeAvailability();
  for (const k of RUNNER_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  delete process.env.AGENT_DEALER_RUNNER_REMOTE_URL;
});

test("standalone: with no Runner configured, developer and reviewer attempts run locally end to end to the reviewer verdict", async () => {
  // Selection: nothing configured -> the in-process local client; the
  // configured-Runner flag is the only switch and it is off here.
  assert.equal(process.env.AGENT_DEALER_RUNNER_ENABLED, undefined, "no Runner enabled flag in standalone mode");
  for (const k of RUNNER_ENV_KEYS) {
    if (k === "AGENT_DEALER_RUNNER_REMOTE_URL") continue;
    assert.equal(process.env[k], undefined, `${k} unset in standalone mode`);
  }
  setRunnerJobClientForTests(null);
  try {
    assert.equal(getRunnerJobClient().localStandalone, true, "default selection is the standalone local client");
    assert.equal(getRunnerJobClient(), getLocalStandaloneRunnerJobClient(), "the process-lifetime standalone singleton serves unconfigured dispatch");
  } finally {
    setRunnerJobClientForTests(standaloneClient as never);
  }

  const github = fakeGithub();
  let devOutcome: DeveloperOutcome | undefined;
  let revOutcome: ReviewerOutcome | undefined;
  registerEffectHandler("developer", async (ctx) => {
    devOutcome = await runDeveloperEffect(ctx, { spawn: developerSpawnDispatcher as never, github: github as never });
    return devOutcome;
  });
  registerEffectHandler("reviewer", async (ctx) => {
    revOutcome = await runReviewerEffect(ctx, { spawn: reviewerSpawnDispatcher as never, github: github as never });
    return revOutcome;
  });

  const dev = createAgent({ name: "standalone-dev", runtime: "claude_code", deckId: DECK_UUID });
  const rev = createAgent({ name: "standalone-rev", runtime: "claude_code", deckId: DECK_UUID });
  const issueId = createIssue({
    title: "Standalone local run fixture",
    description: "Drive a developer and reviewer attempt on Dealer's own host with no Runner configured.",
    acceptanceCriteria: "Both attempts run locally and the reviewer verdict is approved",
    repo: `github.com/${REPO}`,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    autoMerge: false,
    source: "manual",
  }).id;

  startWorkflow(issueId);
  await pump(1);
  assert.equal(devOutcome?.kind, "clean_handoff", `developer attempt handed off locally: ${JSON.stringify(devOutcome)}`);
  const devHead = (devOutcome as Extract<DeveloperOutcome, { kind: "clean_handoff" }>).headSha;
  assert.ok(devHead && devHead !== BASE_SHA, "local developer attempt produced a new commit");
  const branch = getIssue(issueId)!.branch ?? `issue-${issueId}`;
  assert.equal(devHead, gitOut(bareRemote, "rev-parse", `refs/heads/${branch}`), "coordinator imported the locally produced head onto the real branch");

  // The stub CLI really ran in the local worker's prepared checkout at
  // the pinned base SHA, on this host.
  const recordsAfterDev = stubRecords();
  assert.ok(recordsAfterDev.some((r) => r.head === BASE_SHA), "stub CLI ran in a checkout pinned at the base SHA");

  writeScenario("verdict", { baseSha: BASE_SHA, headSha: devHead });
  await pump(2);
  assert.equal(revOutcome?.kind, "verdict", `reviewer attempt reached a verdict locally: ${JSON.stringify(revOutcome)}`);
  assert.equal((revOutcome as Extract<ReviewerOutcome, { kind: "verdict" }>).result.verdict, "approved", "reviewer verdict is approved");

  // No runner_required failure anywhere in the recorded outcomes.
  assert.equal(JSON.stringify([devOutcome, revOutcome]).includes("runner_required"), false, "no runner_required error in standalone mode");
});

test("standalone: the default credential provider accepts a default gh login token (gho_) and classic/fine-grained PATs", async () => {
  // A default `gh auth login` yields an OAuth `gho_…` token — the
  // previous github_pat_-only check made every standalone attempt fail
  // workspace_auth_failed for exactly the users standalone mode exists
  // for. In standalone mode the token is used only by this host's local
  // workspace preparer and never leaves the host, so every gh-issued
  // token family is accepted; a missing/garbage token still fails
  // closed with the coded workspace_auth_failed error.
  const stubDir = path.join(scratch, "stub-gh-bin");
  fs.mkdirSync(stubDir, { recursive: true });
  const ghPath = path.join(stubDir, "gh");
  const writeStubGh = (scriptBody: string): void => {
    fs.writeFileSync(ghPath, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  };
  const providerFor = (token: string | null) => {
    if (token === null) {
      writeStubGh(`echo "not logged in" >&2; exit 1`);
    } else {
      writeStubGh(`printf '%s\\n' ${JSON.stringify(token)}`);
    }
    return defaultLocalRunnerCredentialProvider({
      PATH: [stubDir, "/usr/bin:/bin"].join(path.delimiter),
      HOME: scratch,
    });
  };
  const request = { repository: "acme/app", ref: "runner/issue-1/session-1", sha: "a".repeat(40), mode: "edit" };
  for (const token of [
    "gho_16C7e42F292c6912E7710c838347Ae178B4a", // default `gh auth login` OAuth token
    "ghp_16C7e42F292c6912E7710c838347Ae178B4a", // classic PAT
    "github_pat_11ABCDEFG0a1b2c3d4e5f6g7h8i9j0k", // fine-grained PAT
  ]) {
    const cred = await providerFor(token)(request);
    assert.equal(cred.token, token, `provider accepts a ${token.slice(0, 10)}… token from gh`);
    assert.equal(cred.canPush, true, "edit jobs may push to their fenced runner ref");
  }
  for (const bad of [null, "", "not-a-token"]) {
    await assert.rejects(
      providerFor(bad)(request),
      (err: any) => err?.code === "workspace_auth_failed",
      `missing/garbage gh token (${JSON.stringify(bad)}) fails closed workspace_auth_failed`
    );
  }
});

test("standalone: verification jobs never ride the standalone local client", async () => {
  // getRunnerJobClient() selects the in-process local client here (no
  // Runner configured / test override installed in before()), but
  // getVerificationRunnerClient must steer around it to the shared
  // remote transport, which refuses verification jobs fail-closed
  // (runner_verification_unsupported) instead of launching an agent or
  // spawning build commands on the coordinator host.
  const verificationClient: any = getVerificationRunnerClient();
  assert.notEqual(verificationClient, standaloneClient, "verification does not use the standalone client instance");
  assert.equal(verificationClient.localStandalone, undefined, "verification client is never marked localStandalone");
});

test("standalone: the local Runner runtime requires Node >= 22.5 (node:sqlite) with a coded error below it", () => {
  assert.doesNotThrow(() => assertLocalRunnerNodeSupported("22.5.0"), "22.5.0 is the floor (node:sqlite added there)");
  assert.doesNotThrow(() => assertLocalRunnerNodeSupported(process.version), "the running Node satisfies the floor");
  for (const version of ["20.11.0", "22.4.9", "18.19.0"]) {
    assert.throws(
      () => assertLocalRunnerNodeSupported(version),
      (err: any) => err?.code === "runner_local_node_unsupported" && /Node >= 22\.5\.0/.test(String(err?.message ?? err)),
      `${version} fails with the coded, actionable node-version error`
    );
  }
});

test("standalone NOT-1458: with no Runner configured, a ticket file attachment is delivered into the local worker checkout", async () => {
  const { reconcileSourceAttachments } = await import("./source-attachments.js");
  const { createHash } = await import("node:crypto");
  const noteBytes = Buffer.from("ticket note bytes\n");
  const frozenSha = createHash("sha256").update(noteBytes).digest("hex");
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: {
      get: (name: string) =>
        name === "content-type" ? "text/plain" : name === "content-length" ? String(noteBytes.byteLength) : null,
    },
    arrayBuffer: async () => noteBytes.buffer.slice(noteBytes.byteOffset, noteBytes.byteOffset + noteBytes.byteLength) as ArrayBuffer,
  });

  const github = fakeGithub();
  let devOutcome: DeveloperOutcome | undefined;
  registerEffectHandler("developer", async (ctx) => {
    devOutcome = await runDeveloperEffect(ctx, { spawn: developerSpawnDispatcher as never, github: github as never });
    return devOutcome;
  });

  const dev = createAgent({ name: "standalone-files-dev", runtime: "claude_code", deckId: DECK_UUID });
  const rev = createAgent({ name: "standalone-files-rev", runtime: "claude_code", deckId: DECK_UUID });
  const issueId = createIssue({
    title: "Standalone file delivery fixture",
    description: "The developer attempt must find its ticket file in the worker checkout.",
    acceptanceCriteria: "The stub CLI reads the delivered file with the frozen SHA-256",
    repo: `github.com/${REPO}`,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    autoMerge: false,
    source: "manual",
  }).id;
  await reconcileSourceAttachments(
    issueId,
    [{ id: "att-note-1", title: "ticket-note.txt", url: "https://uploads.linear.app/abc/ticket-note.txt" } as never],
    { fetchImpl: fetchImpl as never }
  );

  writeScenario("commit");
  startWorkflow(issueId);
  await pump(1);
  assert.equal(devOutcome?.kind, "clean_handoff", `developer attempt handed off standalone: ${JSON.stringify(devOutcome)}`);

  const matching = stubRecords().filter((r) => (r as { inputFileSha256?: string | null }).inputFileSha256 === frozenSha);
  assert.ok(
    matching.length >= 1,
    "the stub CLI read .agent-dealer-inputs/linear/ticket-note.txt from its working directory with the frozen SHA-256"
  );
});

test("standalone retry: a first-attempt conclusion naming the home directory retries and commits, never self_contained_prompt_local_path", async () => {
  // The first developer attempt ends with a conclusion naming the
  // coordinator home directory and Dealer's data directory but makes no
  // commit (no_pr), so that conclusion rides the retry prompt as the prior
  // implementation conclusion. Before the carried-text redaction it tripped
  // the self-contained prompt guard before submit, so the retry never ran
  // and the issue burned its infra budget to needs_human. Now the retry is
  // submitted (paths neutralized) and its second stub run commits.
  const github = fakeGithub();
  const outcomes: DeveloperOutcome[] = [];
  registerEffectHandler("developer", async (ctx) => {
    const outcome = await runDeveloperEffect(ctx, { spawn: developerSpawnDispatcher as never, github: github as never });
    outcomes.push(outcome);
    return outcome;
  });

  const dev = createAgent({ name: "standalone-retry-dev", runtime: "claude_code", deckId: DECK_UUID });
  const rev = createAgent({ name: "standalone-retry-rev", runtime: "claude_code", deckId: DECK_UUID });
  const issueId = createIssue({
    title: "Standalone retry after home-naming failure fixture",
    description: "The first developer attempt fails naming coordinator-local paths; the retry must still run.",
    acceptanceCriteria: "The retry is submitted and commits with no self_contained_prompt_local_path error",
    repo: `github.com/${REPO}`,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    autoMerge: false,
    source: "manual",
  }).id;

  // The isolated test HOME is a long tmp path, which the transcript
  // redactor mangles into [REDACTED] before it can ever reach a retry
  // prompt. A short HOME like a real coordinator's survives redaction
  // verbatim — which is exactly the production shape that tripped the
  // guard — so run this attempt under a short, nonexistent one (restored
  // below; the worker's own HOME is pinned by the fixture parentEnv either
  // way, and AGENT_DEALER_HOME keeps Dealer state in scratch). Never a real
  // operator home: code that reads HOME/os.homedir() during the pump must
  // not resolve under one (AGENTS.md test isolation).
  const savedHome = process.env.HOME;
  process.env.HOME = "/nonexistent-dealer-home";
  const homeDir = os.homedir();
  const dataDir = process.env.AGENT_DEALER_HOME ?? path.join(homeDir, ".agent-dealer");
  const counterFile = path.join(scratch, "fail-then-commit-count.txt");
  fs.rmSync(counterFile, { force: true });
  writeScenario("fail-then-commit", {
    counterFile,
    concludeText: `Implemented the fix; scratch lived under ${homeDir}/work and state under ${dataDir}/dealer.db.`,
  });

  const recordsBefore = stubRecords().length;
  startWorkflow(issueId);
  // Poll real conditions: the retry outcome lands within a few ticks after
  // the first attempt's crash; needs_human (the pre-fix guard loop) is the
  // terminal failure state to stop on.
  try {
    for (let i = 0; i < 40; i++) {
      await pump(1);
      if (outcomes.some((o) => o.kind === "clean_handoff")) break;
      if (getIssue(issueId)?.status === "needs_human") break;
    }
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }

  assert.equal(
    JSON.stringify(outcomes).includes("self_contained_prompt_local_path"),
    false,
    `no self_contained_prompt_local_path error in standalone mode: ${JSON.stringify(outcomes)}`
  );
  const handoff = outcomes.find((o) => o.kind === "clean_handoff");
  assert.ok(handoff, `retry was submitted and ran to a clean handoff: ${JSON.stringify(outcomes)}`);
  const devHead = (handoff as Extract<DeveloperOutcome, { kind: "clean_handoff" }>).headSha;
  assert.ok(devHead && devHead !== BASE_SHA, "the retry produced a new commit");
  const retryRecords = stubRecords().slice(recordsBefore);
  const developerRecords = retryRecords.filter((r) => r.argv.includes("acceptEdits"));
  assert.ok(
    developerRecords.filter((r) => r.head === BASE_SHA).length >= 2,
    `the stub CLI ran for both the failed first attempt and the committed retry: ${JSON.stringify(developerRecords)} outcomes=${JSON.stringify(outcomes)}`
  );
});
// ---------------------------------------------------------------------------
// NOT-1471: the standalone local worker binds the agent's own deck.
// ---------------------------------------------------------------------------

function makeStandaloneDeckJob(attemptId: string): any {
  return {
    version: 1,
    jobId: `dealer:${attemptId}`,
    issueId: "issue-standalone-deck",
    attemptId,
    role: "developer",
    repo: REPO,
    baseSha: BASE_SHA,
    ref: `refs/heads/runner/issue-standalone-deck/${attemptId}`,
    realBranch: "main",
    runtime: "claude_code",
    model: null,
    effort: null,
    permissionPolicy: "allow_all",
    deckId: DECK_UUID,
    deckCorrelationId: null,
    jobProfile: "edit",
    prompt: "Implement the fixture feature.",
    timeoutMs: 60_000,
  };
}

function publishDeckJobBasePin(attemptId: string): void {
  // Same base-pin export the production spawn dispatcher performs before
  // submit: the node's authorized-branch checkout clones the temp branch.
  const managedClone = managedRepoPath(`github.com/${REPO}` as never);
  gitOut(managedClone, "push", "-q", bareRemote, `${BASE_SHA}:refs/heads/runner/issue-standalone-deck/${attemptId}`);
}

async function makeDeckClient(name: string, opts: { deckKey: string | null; wrongDeckEnv?: boolean }) {
  assert.ok(fixtureRunGit, "fixture git transport installed in before()");
  const parentEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [stubBinDir, path.dirname(process.execPath), "/usr/bin:/bin"].join(path.delimiter),
    HOME: scratch,
    ANTHROPIC_API_KEY: "fixture-anthropic-key",
  };
  delete parentEnv.AGENT_DEALER_RUNNER_ENABLED;
  delete parentEnv.AGENT_DEALER_DECK_KEY;
  if (opts.deckKey !== null) parentEnv.AGENT_DEALER_DECK_KEY = opts.deckKey;
  if (opts.wrongDeckEnv) {
    parentEnv.AGENT_DECK_ID = WRONG_DEALER_DECK_ID;
    parentEnv.AGENT_DECK_WORKSPACE_ROOT = "/wrong/dealer/root";
  } else {
    delete parentEnv.AGENT_DECK_ID;
    delete parentEnv.AGENT_DECK_WORKSPACE_ROOT;
  }
  const client: any = createLocalRunnerJobClient({
    rootDir: path.join(scratch, name),
    parentEnv,
    deckMcpUrl: fixtureDeck.url,
    pollMs: 10,
    credentialProvider: async ({ repository, ref, sha, mode }: any) => ({
      repository,
      ref,
      sha,
      canPush: mode === "edit",
      token: "fixture-workspace-token",
    }),
    runGit: fixtureRunGit,
  } as never);
  return client;
}

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "timed_out", "lost", "cancelled"]);

async function pollLocalJobToTerminal(client: any, jobId: string): Promise<{ view: any; chunks: string[] }> {
  const deadline = Date.now() + 30_000;
  let cursor = 0;
  const chunks: string[] = [];
  for (;;) {
    const view = await client.get(jobId, cursor);
    cursor = view.cursor;
    for (const e of view.events ?? []) chunks.push(e.chunk ?? "");
    if (TERMINAL_STATUSES.has(view.status)) return { view, chunks };
    assert.ok(Date.now() < deadline, `local job ${jobId} reached a terminal state before the deadline (last status ${view.status})`);
    await new Promise((res) => setTimeout(res, 10));
  }
}

function deckLaunchEntry(record: StubRecord): any {
  // The stub captures the launch-time MCP config contents (Runner
  // 0.14.0 passes a scratch file path and cleans it up after launch).
  if (typeof record.mcpConfig === "string" && record.mcpConfig) {
    const cfg = JSON.parse(record.mcpConfig);
    return cfg.mcpServers?.["agent-deck"] ?? Object.values(cfg.mcpServers ?? {})[0] ?? null;
  }
  const arg = record.argv.find((a) => a.startsWith("--mcp-config="));
  assert.ok(arg, "stub CLI argv carries --mcp-config for the local worker launch");
  const value = arg.slice("--mcp-config=".length);
  const cfg = JSON.parse(value.startsWith("{") ? value : fs.readFileSync(value, "utf8"));
  return cfg.mcpServers?.["agent-deck"] ?? Object.values(cfg.mcpServers ?? {})[0] ?? null;
}

test("standalone NOT-1471: with AGENT_DEALER_DECK_KEY set, the local worker launches bound to the job deck with the configured key (never dealer-local-, never the inherited deck env, key never on the wire)", async () => {
  fixtureDeck.mode = "accept";
  fixtureDeck.initializeRequests.length = 0;
  writeScenario("commit");
  const attemptId = "standalone-deck-bound";
  const client = await makeDeckClient("runner-local-deck-bound", { deckKey: FIXTURE_DECK_KEY, wrongDeckEnv: true });
  try {
    const job = makeStandaloneDeckJob(attemptId);
    publishDeckJobBasePin(attemptId);
    const submitted = await client.submit(job);
    const { view, chunks } = await pollLocalJobToTerminal(client, submitted.jobId);
    assert.equal(view.status, "succeeded", `local developer job succeeded bound to its deck: ${JSON.stringify(view)}`);

    // The stub CLI launched in the pinned checkout, with the job's deck
    // (not Dealer's inherited wrong deck) in its scope env.
    const record = stubRecords().find((r) => r.runnerJobIdEnv === `dealer:${attemptId}`);
    assert.ok(record, "stub CLI record for this job exists");
    assert.equal(record.head, BASE_SHA, "stub CLI ran at the pinned base SHA");
    assert.equal(record.deckIdEnv, DECK_UUID, "worker child AGENT_DECK_ID is the job deck, not the inherited wrong deck");
    assert.notEqual(record.deckWorkspaceEnv, "/wrong/dealer/root", "worker child AGENT_DECK_WORKSPACE_ROOT is not the inherited wrong root");

    // The Deck launch entry carries Dealer's Deck MCP URL (the fixture
    // endpoint here), the job deck as the scope-header template, and the
    // Authorization bearer template — never the key value itself.
    const entry = deckLaunchEntry(record);
    assert.ok(entry, "launch entry has an agent-deck MCP server");
    assert.equal(entry.url, `${fixtureDeck.url}/mcp`, "launch entry URL is Dealer's Deck MCP endpoint");
    assert.equal(entry.headers?.["x-agent-deck-deck-id"], "${AGENT_DECK_ID}", "scope header templates the job deck env");
    assert.equal(entry.headers?.Authorization, "Bearer ${AGENT_DECK_RUN_TOKEN}", "launch entry carries the Authorization bearer template");

    // The pre-launch bind check hit the fixture Deck with the job deck
    // scope header and the configured key as bearer.
    const bind = fixtureDeck.initializeRequests.find((r) => r.deckId === DECK_UUID);
    assert.ok(bind, "fixture Deck saw a bind-check initialize for the job deck");
    assert.equal(bind.authorization, `Bearer ${FIXTURE_DECK_KEY}`, "bind check presented the configured Deck key");

    // The dispatcher's stored key for the deck is the configured key.
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(path.join(scratch, "runner-local-deck-bound", "dispatcher.db"), { readOnly: true });
    try {
      const row = db.prepare("SELECT deck_key FROM deck_keys WHERE deck_id = ?").get(DECK_UUID) as { deck_key: string } | undefined;
      assert.ok(row, "dispatcher holds a standing key for the job deck");
      assert.equal(row.deck_key, FIXTURE_DECK_KEY, "dispatcher key for the deck is the configured key");
      assert.equal(row.deck_key.startsWith("dealer-local-"), false, "dispatcher key is not a generated dealer-local- key");
    } finally {
      db.close();
    }

    // The key value never appears in the wire job, the prompt, or job events.
    const wireJson = JSON.stringify(toRunnerWireJob(job));
    assert.equal(wireJson.includes(FIXTURE_DECK_KEY), false, "key not in wire job");
    assert.equal(String(job.prompt).includes(FIXTURE_DECK_KEY), false, "key not in prompt");
    assert.equal(chunks.join("").includes(FIXTURE_DECK_KEY), false, "key not in job events/transcript chunks");
    assert.equal(JSON.stringify(view).includes(FIXTURE_DECK_KEY), false, "key not in the job view");
  } finally {
    await client.close().catch(() => undefined);
  }
});

test("standalone NOT-1471: a GRANT_REQUIRED bind refusal ends deck_bind_failed naming the deck and the fake CLI never launches", async () => {
  fixtureDeck.mode = "refuse";
  writeScenario("commit");
  const attemptId = "standalone-deck-grant-refused";
  const client = await makeDeckClient("runner-local-deck-refused", { deckKey: FIXTURE_DECK_KEY });
  try {
    const job = makeStandaloneDeckJob(attemptId);
    publishDeckJobBasePin(attemptId);
    const submitted = await client.submit(job);
    const { view } = await pollLocalJobToTerminal(client, submitted.jobId);
    assert.equal(view.status, "failed", `job failed on the refused bind: ${JSON.stringify(view)}`);
    assert.equal(view.failure?.code, "deck_bind_failed", "terminal failure code is deck_bind_failed");
    const diagnostic = JSON.stringify({ failure: view.failure, error: view.error });
    assert.ok(diagnostic.includes("deck_bind_failed"), "failure diagnostic carries deck_bind_failed");
    assert.ok(diagnostic.includes(DECK_UUID), `failure names the deck UUID: ${diagnostic}`);
    assert.ok(diagnostic.includes("GRANT_REQUIRED"), `failure carries Deck's GRANT_REQUIRED refusal: ${diagnostic}`);
    assert.equal(
      stubRecords().some((r) => r.runnerJobIdEnv === `dealer:${attemptId}`),
      false,
      "fake CLI was never launched for the refused job"
    );
  } finally {
    fixtureDeck.mode = "accept";
    await client.close().catch(() => undefined);
  }
});

test("standalone NOT-1471: with AGENT_DEALER_DECK_KEY unset the attempt is refused before launch with a coded error naming the deck and the fix", async () => {
  fixtureDeck.mode = "accept";
  writeScenario("commit");
  const savedDeckKey = process.env.AGENT_DEALER_DECK_KEY;
  delete process.env.AGENT_DEALER_DECK_KEY;
  const attemptId = "standalone-deck-no-key";
  const client = await makeDeckClient("runner-local-deck-no-key", { deckKey: null });
  try {
    const job = makeStandaloneDeckJob(attemptId);
    await assert.rejects(
      client.submit(job),
      (err: any) => {
        assert.ok(
          String(err?.code ?? "").length > 0,
          `refusal is coded (code=${String(err?.code ?? "(none)")})`
        );
        const message = String(err?.message ?? err);
        assert.ok(message.includes(DECK_UUID), `refusal names the deck UUID: ${message}`);
        assert.ok(message.includes("AGENT_DEALER_DECK_KEY"), `refusal names the fix variable: ${message}`);
        return true;
      },
      "missing AGENT_DEALER_DECK_KEY refuses the standalone submit"
    );
    assert.equal(
      stubRecords().some((r) => r.runnerJobIdEnv === `dealer:${attemptId}`),
      false,
      "no worker CLI launched without a Deck key"
    );
  } finally {
    if (savedDeckKey === undefined) delete process.env.AGENT_DEALER_DECK_KEY;
    else process.env.AGENT_DEALER_DECK_KEY = savedDeckKey;
    await client.close().catch(() => undefined);
  }
});
