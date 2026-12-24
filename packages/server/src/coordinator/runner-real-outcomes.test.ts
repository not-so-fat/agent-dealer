// packages/server/src/coordinator/runner-real-outcomes.test.ts
//
// NOT-1416: the outcome fixture for Runner contract-v2 jobs. ONE
// parameterized scenario drives Dealer's real v2 jobs through the REAL
// agent-runner dispatcher and the REAL Runner node (both from the pinned
// devDependency `@not-so-fat/agent-runner` — contract/SOURCE.md's commit
// 0c7d4ff66cc1185f2f0fdf518e08128cba3d8730, agent-runner main NOT-1412
// #79, which contains #74 contract v2, #78 eligibility and #79 failure
// codes/completion), with only the agent CLI (`claude`) stubbed on PATH.
// The stub emits the CLI's native stream-json records and performs real
// git work in the node's REAL workspace checkout (the production
// WorkspacePreparer clones the fixture bare remote and fenced-pushes
// HEAD back to the temp branch).
//
// Dealer side is production code throughout: `toRunnerWireJob` (inside
// `runnerCliJobClient`), the real `agent-runner` CLI bin for
// submit/status/cancel, `createRemoteSpawn`'s terminal reading, the
// base-pin publish, `importSpawnedRunnerRef`'s fence (descendant +
// conflict markers), `recordUsageCapFromLog`, `parseReviewerResult` and
// `runnerFailureDiagnostic`. The two Runner seams are the ones Runner's
// own test/node.test.mjs uses, because a systemd user unit cannot start
// in CI: (1) the contained node launcher — `launch()` executes the
// adapter plan exactly once as a real child process (the same execution
// the production DarwinLauncher performs; the delegate here is a direct
// spawn of plan.argv, never a fake CLI), and (2) the WorkspacePreparer's
// injectable credential provider + git runner, where production git
// runs with one added `-c url.<bare>.insteadOf=<github url>` transport
// redirect so the fixture never touches the network (the preparer's
// credential validation, checkout verification and fenced push are
// untouched production code). Capability discovery is Runner's real
// `discoverLocalCapabilities` over the stub-headed PATH + fixture env
// keys — exactly what a provisioned node reports.
//
// Each row asserts the outcome kind Dealer records for the resulting
// spawn outcome (the mapping lives in developer-effect.ts /
// reviewer-effect.ts / routing.ts; the fixture asserts the production
// spawn result, import verdict, parsers and diagnostics those mappings
// consume, plus the exact strings the effect records).
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { roleCeiling, BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } from "@agent-dealer/shared";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-real-outcomes-"));
process.env.AGENT_DEALER_HOME = path.join(scratch, "dealer-home");
process.env.AGENT_DEALER_RUNNER_ENABLED = "1";

const { migrate } = await import("../db/index.js");
const { createIssue } = await import("../repository/issues.js");
const { createWorkerSession } = await import("../repository/worker-sessions.js");
const {
  RunnerUnschedulableError,
  clearSubmittedRunnerJobsForTests,
  createRemoteSpawn,
  importSpawnedRunnerRef,
  publishRunnerBasePin,
  runnerCliJobClient,
} = await import("./runner-spawn.js");
const { runnerFailureDiagnostic } = await import("./runner-spawn.js");
const { parseReviewerResult } = await import("./reviewer-result.js");
const { recordUsageCapFromLog } = await import("../runners/usage-cap.js");
const { runnerAttemptRef } = await import("../adapters/git-worktree.js");

/** Pinned Runner commit (contract/SOURCE.md): #74 + #78 + #79. */
const PINNED_RUNNER_COMMIT = "0c7d4ff66cc1185f2f0fdf518e08128cba3d8730";
const DECK_UUID = "11111111-2222-4333-8444-555555555555";
const LEADER = "fixture";
const REPO = "acme/app";
const REAL_BRANCH = "issue/fixture-branch";

function gitOut(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function resolveRunnerPackageRoot(): string {
  const override = process.env.AGENT_DEALER_RUNNER_PACKAGE_DIR?.trim();
  if (override) return override;
  try {
    const req = createRequire(import.meta.url);
    return path.dirname(req.resolve("@not-so-fat/agent-runner/package.json"));
  } catch {
    // Fall through to the PATH binary's package (mirrors
    // scripts/check-runner-contract.mjs resolution order).
  }
  const bin = execFileSync("which", ["agent-runner"], { encoding: "utf8" }).trim();
  return path.dirname(path.dirname(fs.realpathSync(bin)));
}

const runnerPkgRoot = resolveRunnerPackageRoot();
const runnerBin = path.join(runnerPkgRoot, "bin", "agent-runner.js");

let BASE_SHA = "";
let bareRemote = "";
let cloneCwd = "";
let stubBinDir = "";
let scenarioFile = "";
let recordFile = "";
let nodeScriptPath = "";
const savedEnv: Record<string, string | undefined> = {};
const RUNNER_ENV_KEYS = [
  "AGENT_DEALER_RUNNER_BIN",
  "AGENT_DEALER_RUNNER_REMOTE_URL",
  "AGENT_RUNNER_DISPATCHER",
  "AGENT_RUNNER_GRANT_REFERENCE",
  "AGENT_RUNNER_GRANT_ID",
  "AGENT_RUNNER_LEADERS",
  "AGENT_RUNNER_OWNER_ID",
] as const;

interface FixtureDispatcher {
  service: { close(): Promise<void>; grants: { issue(r: { ownerId: string; deckIds: string[] }): { reference: string } } };
  endpoint: string;
  grantReference: string;
  stateDir: string;
  nowRef?: { current: number };
}

interface FixtureNode {
  child: ChildProcess;
  name: string;
  output(): string;
}

const dispatchers: FixtureDispatcher[] = [];
const nodes: FixtureNode[] = [];

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** Poll a real condition (~10ms) with a loud deadline — no fixed sleeps. */
async function pollUntil(cond: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function writeScenario(name: string, extra: Record<string, unknown> = {}): void {
  fs.writeFileSync(scenarioFile, JSON.stringify({ name, ...extra }));
}

interface StubRecord {
  jobId: string | null;
  argv: string[];
  cwd: string;
  head: string | null;
  baseUrl: string | null;
  pid: number;
}

function stubRecordsFor(jobId: string): StubRecord[] {
  if (!fs.existsSync(recordFile)) return [];
  return fs
    .readFileSync(recordFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as StubRecord)
    .filter((r) => r.jobId === jobId && !(r.argv[0] === "auth" && r.argv[1] === "status"));
}

function bareRefSha(ref: string): string {
  return gitOut(bareRemote, "rev-parse", ref);
}

/** The stub `claude` CLI: native stream-json records, real git work. */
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
    "  fs.appendFileSync(RECORD_FILE, JSON.stringify({ jobId: process.env.AGENT_RUNNER_JOB_ID ?? null, argv, cwd: process.cwd(), head: head(), baseUrl: process.env.ANTHROPIC_BASE_URL ?? null, pid: process.pid }) + \"\\n\");",
    "  await new Promise((res) => { process.stdin.on(\"data\", () => {}); process.stdin.on(\"end\", res); process.stdin.resume(); });",
    "  const sc = JSON.parse(fs.readFileSync(SCENARIO_FILE, \"utf8\"));",
    "  const say = (o) => process.stdout.write(JSON.stringify(o) + \"\\n\");",
    '  const init = () => say({ type: "system", subtype: "init", session_id: "fixture-session" });',
    '  const result = (text) => say({ type: "result", subtype: "success", result: text, session_id: "fixture-session" });',
    '  const commitAll = (m) => git(["-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "commit", "-q", "-m", m]);',
    "  switch (sc.name) {",
    '    case "commit": {',
    '      fs.writeFileSync("feature.txt", "implemented\\n"); git(["add", "."]); commitAll("fixture implement");',
    "      init();",
    '      say({ type: "assistant", message: { content: [{ type: "text", text: "Implemented." }] }, session_id: "fixture-session" });',
    '      result("done"); return 0; }',
    '    case "noop": init(); result("nothing to do"); return 0;',
    '    case "fail": init(); process.stderr.write("fixture adapter boom detail\\n"); return 3;',
    '    case "cap": {',
    "      say({ type: \"rate_limit_event\", rate_limit_info: { status: \"rejected\", resetsAt: sc.resetsAtSeconds, rateLimitType: \"five_hour\" } });",
    '      say({ type: "result", subtype: "success", is_error: true, result: "You\'ve hit your usage limit — resets at " + new Date(sc.resetsAtSeconds * 1000).toISOString(), session_id: "fixture-session" });',
    "      return 1; }",
    '    case "block": {',
    "      init();",
    '      say({ type: "assistant", message: { content: [{ type: "text", text: "Working." }] }, session_id: "fixture-session" });',
    "      await new Promise((r) => setTimeout(r, 20000));",
    "      return 0; }",
    '    case "verdict": {',
    '      const verdict = { verdict: "approved", baseSha: sc.baseSha, headSha: sc.headSha, acceptanceCriteriaAssessment: "All criteria met.", evidenceAssessment: "Diff reviewed.", findings: [], risks: [] };',
    '      const text = "Review complete.\\n\\n```json\\n" + JSON.stringify(verdict, null, 2) + "\\n```";',
    "      init();",
    '      say({ type: "assistant", message: { content: [{ type: "text", text }] }, session_id: "fixture-session" });',
    "      result(text); return 0; }",
    '    case "merge": {',
    '      const branch = git(["branch", "--show-current"]);',
    '      git(["checkout", "-q", "-b", "fixture-side"]);',
    '      fs.writeFileSync("side.txt", "side\\n"); git(["add", "."]); commitAll("side work");',
    '      git(["checkout", "-q", branch]);',
    '      fs.writeFileSync("mainline.txt", "mainline\\n"); git(["add", "."]); commitAll("mainline work");',
    '      git(["-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "merge", "-q", "--no-ff", "fixture-side", "-m", "merge fixture-side"]);',
    '      init(); result("merged"); return 0; }',
    '    case "markers": {',
    '      fs.writeFileSync("conflicted.txt", "<".repeat(7) + " HEAD\\nours\\n" + "=".repeat(7) + "\\ntheirs\\n" + ">".repeat(7) + " side\\n");',
    '      git(["add", "."]); commitAll("conflicted work");',
    "      init(); result(\"done\"); return 0; }",
    '    default: process.stderr.write("unknown fixture scenario " + sc.name + "\\n"); return 9;',
    "  }",
    "}",
    "main().then((c) => process.exit(c), (e) => { process.stderr.write(String((e && e.stack) || e) + \"\\n\"); process.exit(1); });",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(stubBinDir, "claude"), script, { mode: 0o755 });
}

/** The real Runner node, composed from production classes (see header). */
function writeNodeScript(): void {
  const lines = [
    'import { readFileSync, writeFileSync, mkdirSync } from "node:fs";',
    'import { spawn } from "node:child_process";',
    'import { join } from "node:path";',
    'import { pathToFileURL } from "node:url";',
    "const cfg = JSON.parse(readFileSync(process.argv[2], \"utf8\"));",
    'const src = (rel) => pathToFileURL(join(cfg.pkgRoot, "src", rel)).href;',
    "const idx = await import(src(\"index.js\"));",
    "const http = await import(src(\"http.js\"));",
    "const proto = await import(src(\"protocol.js\"));",
    "const {",
    "  createPullNode, createLocalWorker, createLaunchAdapter, createLinuxBudget,",
    "  createWorkspacePreparer, createSpawnGitRunner, discoverLocalCapabilities,",
    "  requiredCapabilitiesForLaunch, capabilityStringsForView, missingCapabilities,",
    "  LAUNCH_RUNTIMES,",
    "} = idx;",
    "const { createHttpNodeDispatcher } = http;",
    "const nodeEnv = {",
    "  PATH: cfg.pathEnv, HOME: cfg.nodeHome,",
    '  ANTHROPIC_API_KEY: "fixture-anthropic-key",',
    "  ...(cfg.meta ? { META_API_KEY: \"fixture-meta-key\" } : {}),",
    "};",
    "const budget = createLinuxBudget();",
    "// Contained launcher (Runner test/node.test.mjs fakeLauncher contract):",
    "// reserves budget and executes the adapter plan exactly once as a real",
    "// child process of plan.argv — stdin prompt, streamed stdout/stderr.",
    "const handles = new Map();",
    "const launcher = {",
    "  getHandle: (id) => handles.get(id) ?? null,",
    "  async launch({ jobId, command, plan, cwd, env, onStdout, onStderr }) {",
    "    const reservation = budget.reserve({ jobId });",
    "    const child = spawn(command[0], command.slice(1), { cwd: cwd ?? plan?.cwd, env: env ?? plan?.env, stdio: [\"pipe\", \"pipe\", \"pipe\"] });",
    "    const handle = { jobId, reservation, stopped: false,",
    "      async stop() { if (this.stopped) return true; this.stopped = true;",
    '        try { child.kill("SIGTERM"); } catch {}',
    '        setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 1500).unref?.();',
    "        budget.release(jobId); return true; } };",
    "    handle.done = new Promise((resolvePromise) => {",
    "      let inputFailed = false;",
    '      child.on("error", (e) => resolvePromise({ exitCode: 1, stderr: String(e?.message ?? e) }));',
    '      child.stdout?.on("data", (d) => onStdout?.(String(d)));',
    '      child.stderr?.on("data", (d) => onStderr?.(String(d)));',
    '      child.stdin.on("error", () => { inputFailed = true; });',
    "      child.stdin.end(plan?.stdin ?? \"\");",
    '      child.on("close", (code, signal) => {',
    "        handles.delete(jobId);",
    "        resolvePromise({ exitCode: inputFailed && code === 0 ? 1 : (code ?? 1), ...(signal ? { signal } : {}) });",
    "      });",
    "    });",
    "    handle.done.catch(() => {});",
    "    handles.set(jobId, handle);",
    "    return handle;",
    "  },",
    "};",
    "const capabilitiesView = discoverLocalCapabilities({ env: nodeEnv });",
    'const adminToken = readFileSync(join(cfg.dispatcherStateDir, "admin-token"), "utf8").trim();',
    "const adminProxy = createHttpNodeDispatcher({ endpoint: cfg.endpoint, adminToken });",
    "const enrolment = await adminProxy.createEnrolmentToken({ nodeId: cfg.nodeName });",
    "const proxy = createHttpNodeDispatcher({ endpoint: cfg.endpoint });",
    "const enrolled = await proxy.enrolNodeWithToken({",
    "  enrolmentToken: enrolment.enrolmentToken, nodeId: cfg.nodeName,",
    '  capabilities: ["read", "write"], labels: { host: "vps" },',
    "  os: process.platform + \"/\" + process.arch, runnerVersion: proto.PROTOCOL_VERSION,",
    "  runtimeCapabilities: capabilitiesView,",
    "});",
    "const snapshot = () => ({ runningJobIds: budget.runningJobIds(), runnerVersion: proto.PROTOCOL_VERSION, runtimeCapabilities: capabilitiesView });",
    "const pull = createPullNode({ dispatcher: proxy, nodeId: cfg.nodeName, credential: enrolled.credential, snapshot });",
    "// Transport redirect only: production git (clone/checkout/push through",
    "// the production WorkspacePreparer) with the fixture bare remote",
    "// substituted for the github.com URL via git's own insteadOf config.",
    "const baseGit = createSpawnGitRunner();",
    "const githubUrl = \"https://github.com/\" + cfg.repo + \".git\";",
    "const workspacePreparer = createWorkspacePreparer({",
    "  credentialProvider: async ({ repository, ref, sha, mode }) => {",
    '    const canPush = mode === "edit";',
    '    if (canPush && !/^runner\\/[^/]+\\/[^/]+$/.test(ref)) { const e = new Error("edit jobs require a runner/<issue>/<session> branch"); e.code = "workspace_push_denied"; throw e; }',
    "    return { repository, ref, sha, canPush, token: \"fixture-workspace-token\" };",
    "  },",
    "  runGit: (argv, opts) => baseGit([\"-c\", \"url.\" + cfg.bareRemote + \".insteadOf=\" + githubUrl, ...argv], opts),",
    "});",
    "const workerFor = (runtime) => createLocalWorker({",
    "  pullNode: pull,",
    "  adapter: createLaunchAdapter(runtime, { parentEnv: nodeEnv }),",
    "  dispatcher: proxy, budget, launcher,",
    "  workspaces: [cfg.scratchRoot], scratchRoot: cfg.scratchRoot,",
    "  workspacePreparer,",
    "  capabilityCheck: (spec) => {",
    "    let missing = missingCapabilities(capabilityStringsForView(capabilitiesView), requiredCapabilitiesForLaunch(spec.runtime, spec.model ?? null));",
    '    const client = capabilitiesView?.clients?.[spec.runtime];',
    '    if (client?.state === "unknown") missing = missing.filter((c) => c !== "runtime:" + spec.runtime && !c.startsWith("provider:"));',
    "    return { ok: missing.length === 0, missing, capabilities: capabilitiesView };",
    "  },",
    "  grantRef: (job) => job.grantRef ?? cfg.grantReference ?? undefined,",
    "});",
    "const controller = new AbortController();",
    'for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, () => controller.abort());',
    "const sleepAbortable = (ms) => new Promise((r) => { const t = setTimeout(r, ms); controller.signal.addEventListener(\"abort\", () => { clearTimeout(t); r(); }, { once: true }); });",
    "for (;;) {",
    "  if (controller.signal.aborted) break;",
    "  try { await pull.heartbeatNow(); break; }",
    "  catch (e) { process.stderr.write(\"node \" + cfg.nodeName + \": first heartbeat failed: \" + (e?.message ?? e) + \"\\n\"); await sleepAbortable(250); }",
    "}",
    "if (controller.signal.aborted) process.exit(0);",
    'writeFileSync(cfg.readyFile, "ready\\n");',
    "pull.start();",
    "process.stderr.write(\"node \" + cfg.nodeName + \" pulling from \" + cfg.endpoint + \"\\n\");",
    "const running = new Map();",
    "try {",
    "  while (!controller.signal.aborted) {",
    "    let claim = null;",
    "    try { claim = await pull.claimNext(); }",
    '    catch (e) { if (e?.code !== "node_unavailable") process.stderr.write("node " + cfg.nodeName + ": claim failed: " + (e?.message ?? e) + "\\n"); }',
    "    if (!claim) { await sleepAbortable(50); continue; }",
    "    const requested = claim.job?.clientId;",
    '    const runtime = LAUNCH_RUNTIMES.includes(requested) ? requested : "claude";',
    "    const task = workerFor(runtime).runClaimed(claim)",
    "      .then((o) => process.stderr.write(\"node \" + cfg.nodeName + \": \" + claim.jobId + \" \" + (o?.status ?? \"done\") + (o?.reason ? \" (\" + o.reason + \")\" : \"\") + \"\\n\"))",
    "      .catch((e) => process.stderr.write(\"node \" + cfg.nodeName + \": \" + claim.jobId + \" failed: \" + (e?.message ?? e) + \"\\n\"))",
    "      .finally(() => { running.delete(claim.jobId); });",
    "    running.set(claim.jobId, task);",
    "  }",
    "} finally { pull.stop(); }",
    "await Promise.allSettled([...running.values()]);",
  ].join("\n");
  nodeScriptPath = path.join(scratch, "fixture-node.mjs");
  fs.writeFileSync(nodeScriptPath, lines + "\n");
}

async function startDispatcher(label: string, opts: { nowRef?: { current: number } } = {}): Promise<FixtureDispatcher> {
  const svc = await import(pathToFileURL(path.join(runnerPkgRoot, "src/service.js")).href);
  const stateDir = path.join(scratch, `dispatcher-${label}`);
  const service = await svc.startDispatcherService({
    bind: "127.0.0.1:0",
    stateDir,
    sweepIntervalMs: 100,
    log: () => {},
    ...(opts.nowRef ? { now: () => opts.nowRef!.current } : {}),
  });
  const endpoint = `${service.address.host}:${service.address.port}`;
  const issued = service.grants.issue({ ownerId: `leader:${LEADER}`, deckIds: [DECK_UUID] });
  const d: FixtureDispatcher = { service, endpoint, grantReference: issued.reference, stateDir, nowRef: opts.nowRef };
  dispatchers.push(d);
  return d;
}

function startNode(d: FixtureDispatcher, name: string, meta: boolean): FixtureNode {
  const nodeHome = path.join(scratch, `node-home-${name}`);
  const nodeScratch = path.join(scratch, `node-scratch-${name}`);
  fs.mkdirSync(nodeHome, { recursive: true });
  fs.mkdirSync(nodeScratch, { recursive: true });
  const readyFile = path.join(scratch, `node-${name}.ready`);
  const cfg = {
    pkgRoot: runnerPkgRoot,
    endpoint: d.endpoint,
    nodeName: name,
    dispatcherStateDir: d.stateDir,
    grantReference: d.grantReference,
    meta,
    repo: REPO,
    bareRemote,
    scratchRoot: nodeScratch,
    nodeHome,
    readyFile,
    pathEnv: [stubBinDir, path.dirname(process.execPath), "/usr/bin:/bin"].join(path.delimiter),
  };
  const cfgPath = path.join(scratch, `node-${name}.json`);
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  const child = spawn(process.execPath, [nodeScriptPath, cfgPath], {
    env: {
      PATH: cfg.pathEnv,
      HOME: nodeHome,
      TMPDIR: nodeScratch,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: string[] = [];
  child.stdout?.on("data", (c) => chunks.push(String(c)));
  child.stderr?.on("data", (c) => chunks.push(String(c)));
  const node: FixtureNode = { child, name, output: () => chunks.join("").slice(-4000) };
  nodes.push(node);
  return node;
}

async function waitNodeReady(node: FixtureNode): Promise<void> {
  const readyFile = path.join(scratch, `node-${node.name}.ready`);
  await pollUntil(() => fs.existsSync(readyFile), `node ${node.name} enrol + first heartbeat (output: ${node.output()})`);
}

function useDispatcher(d: FixtureDispatcher): void {
  process.env.AGENT_RUNNER_DISPATCHER = d.endpoint;
  process.env.AGENT_RUNNER_GRANT_REFERENCE = d.grantReference;
}

function attemptSession(role: "developer" | "reviewer" = "developer") {
  const issue = createIssue({
    title: "Real Runner outcome fixture",
    acceptanceCriteria: "Dealer records the right outcome for real Runner terminals",
    repo: `github.com/${REPO}`,
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  });
  const session = createWorkerSession({
    issueId: issue.id,
    role,
    round: 1,
    agentId: role === "reviewer" ? BUILTIN_AGENT_CURSOR_ID : BUILTIN_AGENT_CLAUDE_ID,
    runtime: null,
  });
  return { issue, session };
}

interface RowRun {
  issue: { id: string };
  session: { id: string };
  jobId: string;
  submits: number;
  result?: Awaited<ReturnType<ReturnType<typeof createRemoteSpawn>>>;
  error?: unknown;
}

async function runRowJob(opts: {
  scenario: string;
  scenarioExtra?: Record<string, unknown>;
  role?: "developer" | "reviewer";
  model?: string | null;
  baseSha?: string;
  publishBasePin?: boolean;
  prePublishTempRefAt?: string;
}): Promise<RowRun> {
  const role = opts.role ?? "developer";
  const { issue, session } = attemptSession(role);
  const jobId = `dealer:${session.id}`;
  writeScenario(opts.scenario, opts.scenarioExtra ?? {});
  const dir = fs.mkdtempSync(path.join(scratch, "attempt-"));
  if (opts.prePublishTempRefAt) {
    const ref = runnerAttemptRef(issue.id, session.id);
    gitOut(cloneCwd, "push", "-q", "origin", `${opts.prePublishTempRefAt}:${ref}`);
  }
  let submits = 0;
  const countingClient = {
    submit: (job: Parameters<typeof runnerCliJobClient.submit>[0]) => {
      submits += 1;
      return runnerCliJobClient.submit(job);
    },
    get: (id: string, cursor: number) => runnerCliJobClient.get(id, cursor),
    cancel: (id: string) => runnerCliJobClient.cancel(id),
  };
  let polls = 0;
  const spawnFn = createRemoteSpawn(countingClient as typeof runnerCliJobClient, {
    pollIntervalMs: 20,
    pollSleep: async () => {
      polls += 1;
      if (polls > 4000) throw new Error("poll budget exceeded (job never reached a terminal?)");
    },
    ...(opts.publishBasePin === false
      ? {}
      : { publishBasePin: (job: { baseSha: string | null; ref: string }) => publishRunnerBasePin(job as never, cloneCwd) }),
  });
  const input = {
    sessionId: session.id,
    runtime: "claude_code" as const,
    policy: roleCeiling(role === "reviewer" ? "reviewer" : "developer"),
    model: opts.model ?? null,
    effort: null,
    prompt: "Implement the fixture change.",
    cwd: cloneCwd,
    timeoutMs: 60_000,
    deckId: DECK_UUID,
    deckGrantProfile: role === "reviewer" ? ("readonly" as const) : ("edit" as const),
    role,
    issueId: issue.id,
    repo: `github.com/${REPO}`,
    baseSha: opts.baseSha ?? BASE_SHA,
    realBranch: REAL_BRANCH,
    logPath: path.join(dir, "worker.ndjson"),
  };
  const run: RowRun = { issue, session, jobId, submits: 0 };
  try {
    run.result = await spawnFn(input as never);
  } catch (err) {
    run.error = err;
  }
  run.submits = submits;
  return run;
}

function legacyCheckout() {
  return { kind: "legacy_local" as const, repoPath: cloneCwd, identity: null };
}

function importRow(run: RowRun) {
  gitOut(cloneCwd, "branch", "-f", REAL_BRANCH, BASE_SHA);
  return importSpawnedRunnerRef({
    checkout: legacyCheckout() as never,
    spawned: run.result as never,
    issueId: run.issue.id,
    sessionId: run.session.id,
    realBranch: REAL_BRANCH,
  });
}

let mainDispatcher: FixtureDispatcher;

before(async () => {
  for (const k of RUNNER_ENV_KEYS) savedEnv[k] = process.env[k];
  // Pin assertion: the devDependency is the commit carrying #74/#78/#79.
  const jobsSrc = fs.readFileSync(path.join(runnerPkgRoot, "src/jobs.js"), "utf8");
  const nodeSrc = fs.readFileSync(path.join(runnerPkgRoot, "src/node.js"), "utf8");
  assert.ok(jobsSrc.includes("unschedulable"), `pinned Runner ${PINNED_RUNNER_COMMIT} lacks #78 eligibility`);
  assert.ok(nodeSrc.includes("adapter_exit"), `pinned Runner ${PINNED_RUNNER_COMMIT} lacks #79 failure codes`);
  const contractSrc = fs.readFileSync(path.join(runnerPkgRoot, "src/contract.js"), "utf8");
  assert.match(contractSrc, /2\.0\.0/, "pinned Runner lacks contract v2 (#74)");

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
  cloneCwd = path.join(scratch, "attempt-clone");
  execFileSync("git", ["clone", "-q", bareRemote, cloneCwd]);
  gitOut(cloneCwd, "config", "user.email", "fixture@example.com");
  gitOut(cloneCwd, "config", "user.name", "Fixture");

  writeStubClaude();
  writeNodeScript();
  writeScenario("noop");

  process.env.AGENT_RUNNER_OWNER_ID = `leader:${LEADER}`;
  process.env.AGENT_RUNNER_LEADERS = `${LEADER}:${DECK_UUID}`;
  delete process.env.AGENT_RUNNER_GRANT_ID;
  process.env.AGENT_DEALER_RUNNER_BIN = runnerBin;
  process.env.AGENT_DEALER_RUNNER_REMOTE_URL = bareRemote;

  mainDispatcher = await startDispatcher("main");
  useDispatcher(mainDispatcher);
  const node = startNode(mainDispatcher, "node-vps-fixture-1", true);
  await waitNodeReady(node);
});

after(async () => {
  for (const n of nodes) {
    try { n.child.kill("SIGKILL"); } catch { /* already gone */ }
  }
  for (const d of dispatchers) {
    try { await d.service.close(); } catch { /* best effort */ }
  }
  for (const k of RUNNER_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  clearSubmittedRunnerJobsForTests();
});

test("real Runner outcomes (contract v2 fixture, NOT-1416)", async (t) => {
  await t.test("1. developer edit that commits imports via the fenced temp ref (clean_handoff)", async () => {
    const run = await runRowJob({ scenario: "commit" });
    assert.equal(run.error, undefined, String(run.error ?? ""));
    assert.equal(run.result?.exitCode, 0);
    assert.equal(run.result?.runner?.status, "succeeded");
    assert.equal(run.submits, 1);
    // Checkout proof: the stub CLI ran in a checkout at the pinned sha.
    const records = stubRecordsFor(run.jobId);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.head, BASE_SHA, "edit checkout HEAD was the pinned workspace.sha");
    const head = run.result!.runner!.headSha!;
    assert.ok(head && head !== BASE_SHA, "node fenced-pushed a new commit");
    assert.equal(head, bareRefSha(run.result!.runner!.ref!), "head resolves from the remote temp ref");
    const imported = await importRow(run);
    assert.deepEqual(imported.ok, true, imported.ok ? "" : imported.reason);
    if (imported.ok) assert.equal(imported.sha, head);
  });

  await t.test("2. developer edit exiting 0 with no commit is no_pr (not clean_handoff, not session_failed)", async () => {
    const run = await runRowJob({ scenario: "noop" });
    assert.equal(run.error, undefined, String(run.error ?? ""));
    assert.equal(run.result?.exitCode, 0);
    assert.equal(run.result?.runner?.status, "succeeded");
    assert.equal(run.result?.runner?.headSha, BASE_SHA, "no commit: published head is still the base pin");
  });

  await t.test("3. developer CLI exiting nonzero is session_failed carrying adapter_exit + stderr tail", async () => {
    const run = await runRowJob({ scenario: "fail" });
    assert.equal(run.error, undefined, String(run.error ?? ""));
    assert.equal(run.result?.runner?.status, "failed");
    const failure = run.result!.runner!.failure as { code?: string; stderrTail?: string } | undefined;
    assert.equal(failure?.code, "adapter_exit", "Runner failure.code reaches Dealer verbatim");
    assert.match(String(failure?.stderrTail ?? ""), /fixture adapter boom detail/);
    const diagnostic = runnerFailureDiagnostic(run.result!.runner!.failure);
    assert.match(String(diagnostic), /adapter_exit/, "Dealer's recorded crash reason carries Runner's failure.code");
    assert.match(String(diagnostic), /fixture adapter boom detail/, "…and the stderr tail");
  });

  await t.test("4. provider usage cap is usage_capped with the reset time; no import attempted", async () => {
    const resetsAtSeconds = Math.floor((Date.now() + 2 * 60 * 60 * 1000) / 1000);
    const run = await runRowJob({ scenario: "cap", scenarioExtra: { resetsAtSeconds } });
    assert.equal(run.error, undefined, String(run.error ?? ""));
    const cap = recordUsageCapFromLog(run.result!.logPath, "claude_code", Date.now());
    assert.ok(cap, `Dealer's usage-cap parser records a cap from the real Runner transcript; transcript was:\n${run.result!.transcript}`);
    assert.equal(cap.providerResetAt, new Date(resetsAtSeconds * 1000).toISOString());
    assert.match(cap.reason, /usage capped/);
    assert.ok(!run.result!.runner!.headSha || run.result!.runner!.headSha === BASE_SHA, "no published work to import");
    assert.equal(bareRefSha(run.result!.runner!.ref!), BASE_SHA, "temp ref never advanced — no import attempted");
  });

  await t.test("5. node killed mid-run is lost: session_failed naming the node, exactly one submit", async () => {
    const nowRef = { current: Date.now() };
    const d = await startDispatcher("lost", { nowRef });
    const node = startNode(d, "node-vps-fixture-lost", true);
    try {
      useDispatcher(d);
      await waitNodeReady(node);
      const countBefore = readAllStubCount();
      const runPromise = runRowJob({ scenario: "block" });
      // Wait until the stub CLI is actually running on the node, then kill
      // the node process (SIGKILL — no cleanup, no goodbye heartbeat).
      await pollUntil(() => readAllStubCount() > countBefore, "stub CLI invocation on the doomed node");
      const victimPid = latestStubPid();
      node.child.kill("SIGKILL");
      // Advance the dispatcher's clock past the 60s lease/stale window so
      // its sweep marks the job lost now, not a minute from now.
      nowRef.current += 61_000;
      const run = await runPromise;
      if (victimPid) { try { process.kill(victimPid, "SIGKILL"); } catch { /* orphan stub may already have exited */ } }
      assert.equal(run.error, undefined, String(run.error ?? ""));
      assert.equal(run.result?.runner?.status, "lost");
      assert.equal(run.result?.runner?.lost, true);
      assert.equal(run.submits, 1, "exactly one submit — no resubmit loop");
      // The effect's exact recorded reason for a lost Runner job.
      assert.equal(`Runner job lost on node ${run.result!.runner!.nodeId ?? "unknown"}`, "Runner job lost on node node-vps-fixture-lost");
    } finally {
      useDispatcher(mainDispatcher);
    }
  });

  await t.test("6. reviewer verdict inside a wrapped stream-json record decodes to a verdict", async () => {
    const run = await runRowJob({
      scenario: "verdict",
      role: "reviewer",
      scenarioExtra: { baseSha: BASE_SHA, headSha: BASE_SHA },
    });
    assert.equal(run.error, undefined, String(run.error ?? ""));
    assert.equal(run.result?.runner?.status, "succeeded");
    const parsed = parseReviewerResult(run.result!.transcript);
    assert.ok(parsed, "verdict decodes from the wrapped assistant record — not session_failed");
    assert.equal(parsed.verdict, "approved");
    assert.equal(parsed.baseSha, BASE_SHA);
    assert.equal(parsed.headSha, BASE_SHA);
  });

  await t.test("7. conflict repair producing a two-parent merge commit imports (NOT-1384)", async () => {
    const run = await runRowJob({ scenario: "merge" });
    assert.equal(run.error, undefined, String(run.error ?? ""));
    assert.equal(run.result?.runner?.status, "succeeded");
    const imported = await importRow(run);
    assert.deepEqual(imported.ok, true, imported.ok ? "" : imported.reason);
    if (imported.ok) {
      const parents = gitOut(bareRemote, "rev-list", "--parents", "-n", "1", imported.sha).split(" ");
      assert.equal(parents.length, 3, "imported head is a two-parent merge commit");
    }
  });

  await t.test("8. conflict repair still holding markers is refused, naming the file", async () => {
    const run = await runRowJob({ scenario: "markers" });
    assert.equal(run.error, undefined, String(run.error ?? ""));
    assert.equal(run.result?.runner?.status, "succeeded");
    const imported = await importRow(run);
    assert.equal(imported.ok, false);
    if (!imported.ok) {
      assert.match(imported.reason, /unresolved conflict markers in .*conflicted\.txt/, `refusal names the marked file: ${imported.reason}`);
    }
    assert.equal(gitOut(cloneCwd, "rev-parse", REAL_BRANCH), BASE_SHA, "real branch never moved");
  });

  await t.test("9. Ember developer on a Meta-capable node runs like case 1", async () => {
    const run = await runRowJob({ scenario: "commit", model: "muse-ember-1.1" });
    assert.equal(run.error, undefined, String(run.error ?? ""));
    assert.equal(run.result?.runner?.status, "succeeded");
    const records = stubRecordsFor(run.jobId);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.head, BASE_SHA, "Ember edit checkout was at the pinned sha");
    assert.ok(records[0]!.argv.includes("muse-ember-1.1"), "node launched claude with the Ember model pin");
    assert.ok(records[0]!.baseUrl, "Meta route env present in the Ember launch");
    const imported = await importRow(run);
    assert.deepEqual(imported.ok, true, imported.ok ? "" : imported.reason);
  });

  await t.test("10. Ember developer with no Meta-key node is rejected unschedulable once", async () => {
    const d = await startDispatcher("nometa");
    const node = startNode(d, "node-vps-fixture-nometa", false);
    try {
      useDispatcher(d);
      await waitNodeReady(node);
      const run = await runRowJob({ scenario: "commit", model: "muse-ember-1.1" });
      assert.ok(run.error instanceof RunnerUnschedulableError, `expected unschedulable, got ${String(run.error ?? "success")}`);
      assert.match((run.error as InstanceType<typeof RunnerUnschedulableError>).reason, /Meta/, "Dealer sees Runner's eligibility reason");
      assert.match((run.error as InstanceType<typeof RunnerUnschedulableError>).reason, /node-vps-fixture-nometa/);
      assert.equal(run.submits, 1, "exactly one submit — no resubmit loop");
      assert.equal(stubRecordsFor(run.jobId).length, 0, "no CLI ever ran");
    } finally {
      useDispatcher(mainDispatcher);
    }
  });

  await t.test("11. workspace.sha absent from the repository fails at checkout before any CLI runs", async () => {
    const bogusSha = "0123456789abcdef0123456789abcdef01234567";
    assert.notEqual(bogusSha, BASE_SHA);
    const run = await runRowJob({
      scenario: "commit",
      baseSha: bogusSha,
      publishBasePin: false,
      prePublishTempRefAt: BASE_SHA,
    });
    assert.equal(run.error, undefined, String(run.error ?? ""));
    assert.equal(run.result?.runner?.status, "failed");
    const reason = String(run.result!.runner!.reason ?? "");
    assert.match(reason, /(workspace_ref_drift|run setup failed|checkout|moved|drift)/i, `reason names the checkout failure: ${reason}`);
    assert.ok(reason.includes(bogusSha), "reason names the expected (absent) sha");
    assert.equal(stubRecordsFor(run.jobId).length, 0, "Runner failed before the CLI started — stub recorded no invocation");
  });
});

function readAllStubCount(): number {
  if (!fs.existsSync(recordFile)) return 0;
  return fs.readFileSync(recordFile, "utf8").split("\n").filter(Boolean).length;
}

function latestStubPid(): number | null {
  if (!fs.existsSync(recordFile)) return null;
  const lines = fs.readFileSync(recordFile, "utf8").split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const rec = JSON.parse(lines[i]!) as StubRecord;
      if (!(rec.argv[0] === "auth")) return rec.pid;
    } catch { /* keep scanning */ }
  }
  return null;
}
