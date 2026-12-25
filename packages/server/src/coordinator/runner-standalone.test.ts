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

function gitOut(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function stubRecords(): Array<{ cwd: string; head: string | null; argv: string[] }> {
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
    '  fs.appendFileSync(RECORD_FILE, JSON.stringify({ argv, cwd: process.cwd(), head: head(), inputFileSha256 }) + "\\n");',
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
  };
  delete parentEnv.AGENT_DEALER_RUNNER_ENABLED;
  standaloneClient = createLocalRunnerJobClient({
    rootDir: path.join(scratch, "runner-local"),
    parentEnv,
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
    runGit: (argv: string[], opts: unknown) =>
      baseGit(["-c", `url.${bareRemote}.insteadOf=${githubUrl}`, ...argv], opts),
  }) as unknown as { close(): Promise<void> };
  setRunnerJobClientForTests(standaloneClient as never);
});

after(async () => {
  setRunnerJobClientForTests(null);
  await standaloneClient?.close().catch(() => undefined);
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
  // prompt. A short HOME like a real coordinator's `/home/agent` survives
  // redaction verbatim — which is exactly the production shape that tripped
  // the guard — so run this attempt under one (restored below; the worker's
  // own HOME is pinned by the fixture parentEnv either way).
  const savedHome = process.env.HOME;
  process.env.HOME = "/home/agent";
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
