// packages/server/src/coordinator/runner-real-outcomes.test.ts
//
// NOT-1416: the outcome fixture for Runner contract-v2 jobs. ONE
// parameterized scenario drives Dealer's real v2 jobs through the REAL
// agent-runner dispatcher and the REAL Runner node (both from the pinned
// dependency `@not-so-fat/agent-runner` — contract/SOURCE.md's commit
// 0d89c25eb8be04e49907595f20329a35d139c767, agent-runner v0.14.0, the
// commit agent-box pins; NOT-1838 moved the pin from v0.8.0 so Dealer's
// in-process status poll speaks the deployed dispatcher's protocol),
// with only the agent CLI (`claude`) stubbed on PATH.
// The stub emits the CLI's native stream-json records and performs real
// git work in the node's REAL workspace checkout (the production
// WorkspacePreparer clones the fixture bare remote and fenced-pushes
// HEAD back to the temp branch).
//
// Dealer side is production code throughout: `toRunnerWireJob` (inside
// `runnerCliJobClient`), the real `agent-runner` CLI bin for
// submit/cancel (the status poll is in-process HTTP since NOT-1838 —
// the wrapper bin below logs every CLI argv so the fixture can assert
// zero `status` spawns while events still arrive), `createRemoteSpawn`'s
// terminal reading, the
// base-pin publish, the effects' classification order (lost → setup
// failure → usage cap → exit code → import → commitsAhead/no_pr), and
// `importSpawnedRunnerRef`'s fence (descendant + conflict markers)
// inside it. The two Runner seams are the ones Runner's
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
// Each row drives the PRODUCTION developer/reviewer effect through the
// coordinator tick, with only deps.spawn replaced — by a spawn that runs
// the real remote transport (`createRemoteSpawn` over the real CLI client)
// into the real Runner above. The row captures the DeveloperOutcome /
// ReviewerOutcome the effect returns (the exact value routing consumes)
// and asserts its kind and key reason parts, plus the tick's routing
// where the outcome alone is not the recorded result (row 10's hold).
// GitHub is the usual in-memory fake (rows assert Dealer's Runner reading,
// not gh); the repo is a managed checkout cloned from the fixture bare
// remote, so worktree/import/push are production git throughout.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { roleCeiling, BUILTIN_AGENT_CLAUDE_ID } from "@agent-dealer/shared";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-real-outcomes-"));
process.env.AGENT_DEALER_HOME = path.join(scratch, "dealer-home");
process.env.AGENT_DEALER_RUNNER_ENABLED = "1";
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
// startWorkflow's gh/agent-health preconditions are production gates this
// fixture must not depend on (no gh auth, no network in CI); the suite
// runner sets these too, but the fixture also runs standalone per docs.
process.env.AGENT_DEALER_SKIP_GITHUB_HEALTH = "1";
process.env.AGENT_DEALER_SKIP_AGENT_HEALTH = "1";
process.env.AGENT_DEALER_SKIP_LIVE_PROBE = "1";

const { migrate, getDb } = await import("../db/index.js");
const { createAgent } = await import("../repository/agents.js");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { createWorkerSession } = await import("../repository/worker-sessions.js");
const {
  clearSubmittedRunnerJobsForTests,
  createRemoteSpawn,
  publishRunnerBasePin,
  readRunnerState,
  runnerCliJobClient,
} = await import("./runner-spawn.js");
const { runDeveloperEffect } = await import("./developer-effect.js");
const { runReviewerEffect } = await import("./reviewer-effect.js");
const { routeDeveloperOutcome } = await import("./routing.js");
const { startWorkflow } = await import("./commands.js");
const { registerEffectHandler, resetEffectHandlers } = await import("./effect-registry.js");
const { runCoordinatorTick, drainCoordinator } = await import("./worker-loop.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import("../capacity/live-probe.js");
const { clearAllRuntimeAvailability } = await import("../repository/runtime-availability.js");
const { managedRepoPath } = await import("../adapters/managed-repo.js");

type DeveloperOutcome = Awaited<ReturnType<typeof runDeveloperEffect>>;
type ReviewerOutcome = Awaited<ReturnType<typeof runReviewerEffect>>;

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

/** One row's world: no leftover work items (retries included) or stored caps leak across rows. */
function resetQueueState(): void {
  getDb().exec("DELETE FROM review_publications; DELETE FROM work_items");
  clearAllRuntimeAvailability();
  stubUnknownLiveProbe();
}

async function pump(max = 1): Promise<void> {
  for (let i = 0; i < max; i++) {
    await runCoordinatorTick({ leaseOwner: "pump" });
    await drainCoordinator();
  }
}

/** Pinned Runner commit (contract/SOURCE.md): v0.14.0, the agent-box pin. */
const PINNED_RUNNER_COMMIT = "0d89c25eb8be04e49907595f20329a35d139c767";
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
/** NOT-1838: every argv the production CLI client spawns, one per line. */
let cliArgvLog = "";
function cliStatusInvocations(): string[] {
  if (!cliArgvLog || !fs.existsSync(cliArgvLog)) return [];
  return fs
    .readFileSync(cliArgvLog, "utf8")
    .split("\n")
    .filter((line) => line.startsWith("status "));
}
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
    '    case "hold": {',
    "      init();",
    "      const chunks = sc.chunks ?? 3;",
    "      const iv = sc.intervalMs ?? 2000;",
    "      for (let i = 0; i < chunks; i++) {",
    '        say({ type: "assistant", message: { content: [{ type: "text", text: "chunk-" + i + "\\n" }] }, session_id: "fixture-session" });',
    "        if (i < chunks - 1 || sc.tailSleep) await new Promise((r) => setTimeout(r, iv));",
    "      }",
    '      fs.writeFileSync("hold.txt", "held\\n");',
    '      git(["add", "."]); commitAll("hold work");',
    '      result("done"); return 0; }',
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
    "// NOT-1838 (pin 0.14.0): the dispatcher's eligibility gate requires a",
    "// runner.fleet.headroom.v1 sample from every node (an unmeasured node",
    "// waits forever). Production nodes report the OS sampler (service.js:",
    "// createOsHeadroomSampler); the fixture reports one deterministic",
    "// healthy sample, like its other seams (launcher, credentials).",
    "const headroomSampler = ({ runningJobIds = [] } = {}) => ({",
    '  contract: "runner.fleet.headroom.v1", observedAt: Date.now(), load1: 0.1, cpuCount: 4,',
    "  availableMemoryMiB: 1048576, swapUsedMiB: 0, runningJobIds,",
    "});",
    "const pull = createPullNode({ dispatcher: proxy, nodeId: cfg.nodeName, credential: enrolled.credential, snapshot, headroomSampler });",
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
  // The pinned dispatcher's submit door requires a standing Deck key for
  // the job's deck; the fixture node runs no Deck endpoint, so seed a
  // fixture presence key (never leaves the fixture dispatcher).
  service.dispatcher.setDeckKey({ deckId: DECK_UUID, key: "fixture-deck-key" });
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

let managedClone = "";

/** In-memory GitHub: real git (the fixture bare remote) tells it branch heads. */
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

type FakeGithub = ReturnType<typeof fakeGithub>;


let agentCounter = 0;
function makeEffectIssue(opts: { model?: string | null } = {}): string {
  agentCounter += 1;
  const dev = createAgent({
    name: `real-outcomes-dev-${agentCounter}`,
    runtime: "claude_code",
    deckId: DECK_UUID,
    ...(opts.model ? { defaultModel: opts.model } : {}),
  });
  const rev = createAgent({ name: `real-outcomes-rev-${agentCounter}`, runtime: "claude_code", deckId: DECK_UUID });
  return createIssue({
    title: "Real Runner outcome fixture",
    description: "Drive the real Runner through the production effects.",
    acceptanceCriteria: "Dealer records the right outcome for real Runner terminals",
    repo: `github.com/${REPO}`,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    autoMerge: false,
    source: "manual",
  }).id;
}

interface SpawnCapture {
  submits: number;
  inputs: Array<{ sessionId: string; cwd: string; model?: string | null }>;
  results: Array<{
    exitCode: number;
    timedOut?: boolean;
    transcript?: string;
    logPath: string;
    runner?: {
      status?: string;
      reason?: string | null;
      nodeId?: string | null;
      ref?: string | null;
      headSha?: string | null;
      failure?: { code?: string; reason?: string; stderrTail?: string } | null;
    } | null;
  }>;
}

/**
 * The row's deps.spawn: production `createRemoteSpawn` over the real CLI
 * client (submit-counted), exactly as production wires it — including the
 * default base-pin publish from the attempt cwd. Row 11 overrides the pin
 * publish to pre-export the temp ref at the base SHA instead.
 */
function remoteSpawnForRow(opts: {
  publishBasePin?: (job: { ref: string }, input: { cwd: string }) => Promise<void>;
} = {}): { spawn: (input: never) => Promise<never>; capture: SpawnCapture } {
  const capture: SpawnCapture = { submits: 0, inputs: [], results: [] };
  const countingClient = {
    submit: (job: Parameters<typeof runnerCliJobClient.submit>[0]) => {
      capture.submits += 1;
      return runnerCliJobClient.submit(job);
    },
    get: (id: string, cursor: number) => runnerCliJobClient.get(id, cursor),
    cancel: (id: string) => runnerCliJobClient.cancel(id),
  };
  let polls = 0;
  const inner = createRemoteSpawn(countingClient as typeof runnerCliJobClient, {
    pollIntervalMs: 20,
    pollSleep: async () => {
      polls += 1;
      if (polls > 4000) throw new Error("poll budget exceeded (job never reached a terminal?)");
    },
    publishBasePin: (opts.publishBasePin ??
      ((job: { ref: string }, input: { cwd: string }) => publishRunnerBasePin(job as never, input.cwd))) as never,
  });
  const spawn = async (input: never) => {
    const typed = input as unknown as SpawnCapture["inputs"][number];
    capture.inputs.push(typed);
    const result = (await inner(input)) as unknown as SpawnCapture["results"][number];
    capture.results.push(result);
    return result as never;
  };
  return { spawn, capture };
}

/** Drive one developer row through the tick; return the effect's recorded outcome. */
async function runDeveloperRow(opts: {
  scenario: string;
  scenarioExtra?: Record<string, unknown>;
  model?: string | null;
  issueId?: string;
  spawnOpts?: Parameters<typeof remoteSpawnForRow>[0];
  pumpOverride?: () => Promise<void>;
}): Promise<{
  issueId: string;
  outcome: DeveloperOutcome | undefined;
  capture: SpawnCapture;
  github: FakeGithub;
}> {
  resetQueueState();
  const github = fakeGithub();
  const { spawn, capture } = remoteSpawnForRow(opts.spawnOpts ?? {});
  let outcome: DeveloperOutcome | undefined;
  registerEffectHandler("developer", async (ctx) => {
    outcome = await runDeveloperEffect(ctx, { spawn: spawn as never, github: github as never });
    return outcome;
  });
  const issueId = opts.issueId ?? makeEffectIssue({ model: opts.model ?? null });
  writeScenario(opts.scenario, opts.scenarioExtra ?? {});
  startWorkflow(issueId);
  if (opts.pumpOverride) await opts.pumpOverride();
  else await pump(1);
  return { issueId, outcome, capture, github };
}

/** Rows after the usage-cap row run on a fresh dispatcher+node pair: at
 * the NOT-1451 pin the shared node's learned usage cap would otherwise
 * verdict every later job `usage limited (capped)` until the reset. */
async function withFreshFixtureDispatcher(label: string, fn: () => Promise<void>): Promise<void> {
  const d = await startDispatcher(label);
  const node = startNode(d, `node-vps-fixture-${label}`, true);
  try {
    useDispatcher(d);
    await waitNodeReady(node);
    await fn();
  } finally {
    useDispatcher(mainDispatcher);
    try { node.child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

let mainDispatcher: FixtureDispatcher;

before(async () => {
  for (const k of RUNNER_ENV_KEYS) savedEnv[k] = process.env[k];
  // Pin assertion: the dependency is the commit carrying #74/#78/#79 and NOT-1451 placement.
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

  // The coordinator's managed checkout for github.com/acme/app, pre-cloned
  // from the fixture bare remote (origin = the bare path, so every fetch/
  // push the effects do stays offline). Effects cut their worktrees here.
  managedClone = managedRepoPath(`github.com/${REPO}` as never);
  fs.mkdirSync(path.dirname(managedClone), { recursive: true });
  execFileSync("git", ["clone", "-q", bareRemote, managedClone]);
  gitOut(managedClone, "config", "user.email", "fixture@example.com");
  gitOut(managedClone, "config", "user.name", "Fixture");
  stubUnknownLiveProbe();

  writeStubClaude();
  writeNodeScript();
  writeScenario("noop");

  process.env.AGENT_RUNNER_OWNER_ID = `leader:${LEADER}`;
  process.env.AGENT_RUNNER_LEADERS = `${LEADER}:${DECK_UUID}`;
  delete process.env.AGENT_RUNNER_GRANT_ID;
  // NOT-1838: wrap the real CLI bin so every spawn's argv is logged.
  // `submit`/`cancel` still spawn it (once per job); the status poll
  // must never appear here — it rides the in-process HTTP client.
  cliArgvLog = path.join(scratch, "agent-runner-cli-argv.log");
  const wrapperBin = path.join(scratch, "agent-runner-wrapper");
  fs.writeFileSync(
    wrapperBin,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(cliArgvLog)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(runnerBin)} "$@"\n`,
    { mode: 0o755 }
  );
  process.env.AGENT_DEALER_RUNNER_BIN = wrapperBin;
  process.env.AGENT_DEALER_RUNNER_REMOTE_URL = bareRemote;

  mainDispatcher = await startDispatcher("main");
  useDispatcher(mainDispatcher);
  const node = startNode(mainDispatcher, "node-vps-fixture-1", true);
  await waitNodeReady(node);
});

after(async () => {
  // NOT-1838: across every row (the whole poll window), the production
  // client never spawned `agent-runner status`.
  assert.deepEqual(cliStatusInvocations(), [], "zero agent-runner status CLI processes across all rows");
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
  resetEffectHandlers();
  setLiveProbeForTests(null);
  resetLiveProbeStateForTests();
});

test("real Runner outcomes (contract v2 fixture, NOT-1416)", async (t) => {
  await t.test("1. developer edit that commits imports via the fenced temp ref (clean_handoff)", async () => {
    const run = await runDeveloperRow({ scenario: "commit" });
    assert.equal(run.outcome?.kind, "clean_handoff", JSON.stringify(run.outcome));
    assert.equal(run.capture.submits, 1);
    assert.equal(run.capture.results[0]?.runner?.status, "succeeded");
    // NOT-1838: the job's events/status arrived over the in-process HTTP
    // poll while the CLI wrapper logged zero `status` spawns (submit did
    // spawn the real CLI exactly once).
    assert.deepEqual(cliStatusInvocations(), [], "zero agent-runner status CLI processes during the poll window");
    assert.match(
      fs.existsSync(cliArgvLog) ? fs.readFileSync(cliArgvLog, "utf8") : "",
      /^submit /m,
      "submit still rides the CLI"
    );
    // Checkout proof: the stub CLI ran in a checkout at the pinned sha.
    const sessionId = run.capture.inputs[0]!.sessionId;
    const records = stubRecordsFor(`dealer:${sessionId}`);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.head, BASE_SHA, "edit checkout HEAD was the pinned workspace.sha");
    const outcome = run.outcome as Extract<DeveloperOutcome, { kind: "clean_handoff" }>;
    assert.ok(outcome.headSha && outcome.headSha !== BASE_SHA, "a new commit was handed off");
    // The import cleans up the temp ref; the pushed real branch on the
    // bare remote is the ground truth for what was handed off.
    const branch = getIssue(run.issueId)!.branch ?? `issue-${run.issueId}`;
    assert.equal(outcome.headSha, gitOut(bareRemote, "rev-parse", `refs/heads/${branch}`), "handed-off head is the pushed branch tip");
    assert.equal(outcome.baseSha, BASE_SHA);
  });

  await t.test("2. developer edit exiting 0 with no commit is no_pr (not clean_handoff, not session_failed)", async () => {
    const run = await runDeveloperRow({ scenario: "noop" });
    assert.equal(run.outcome?.kind, "no_pr", JSON.stringify(run.outcome));
    assert.equal(run.capture.results[0]?.runner?.status, "succeeded");
    assert.equal(run.capture.results[0]?.runner?.headSha, BASE_SHA, "no commit: published head is still the base pin");
  });

  await t.test("3. developer CLI exiting nonzero is session_failed carrying adapter_exit + stderr tail", async () => {
    const run = await runDeveloperRow({ scenario: "fail" });
    assert.equal(run.outcome?.kind, "session_failed", JSON.stringify(run.outcome));
    const outcome = run.outcome as Extract<DeveloperOutcome, { kind: "session_failed" }>;
    const reason = String(outcome.reason ?? "");
    assert.match(reason, /adapter_exit/, "Dealer's recorded reason carries Runner's failure.code");
    assert.match(reason, /fixture adapter boom detail/, "…and the stderr tail");
    assert.equal(run.capture.results[0]?.runner?.failure?.code, "adapter_exit", "Runner failure.code reaches Dealer verbatim");
  });

  await t.test("4. provider usage cap is usage_capped with the reset time; no import attempted", async () => {
    const resetsAtSeconds = Math.floor((Date.now() + 2 * 60 * 60 * 1000) / 1000);
    const run = await runDeveloperRow({ scenario: "cap", scenarioExtra: { resetsAtSeconds } });
    assert.equal(run.outcome?.kind, "usage_capped", JSON.stringify(run.outcome));
    const outcome = run.outcome as Extract<DeveloperOutcome, { kind: "usage_capped" }>;
    assert.equal(outcome.until, new Date(resetsAtSeconds * 1000).toISOString(), "Dealer records the provider reset time as the deferral horizon");
    assert.match(outcome.reason, /usage capped/);
    const branch = getIssue(run.issueId)!.branch ?? `issue-${run.issueId}`;
    assert.equal(gitOut(managedClone, "rev-parse", branch), BASE_SHA, "real branch never moved — no import");
    assert.equal(bareRefSha(run.capture.results[0]!.runner!.ref!), BASE_SHA, "temp ref never advanced — no import attempted");
  });

  await t.test("5. node killed mid-run is lost: session_failed naming the node, exactly one submit", async () => {
    const nowRef = { current: Date.now() };
    const d = await startDispatcher("lost", { nowRef });
    const node = startNode(d, "node-vps-fixture-lost", true);
    try {
      useDispatcher(d);
      await waitNodeReady(node);
      const countBefore = readAllStubCount();
      const runPromise = runDeveloperRow({
        scenario: "block",
        pumpOverride: async () => {
          // Start the tick (effect → spawn), wait until the stub CLI is
          // actually running on the node, then kill the node process
          // (SIGKILL — no cleanup, no goodbye), and advance the
          // dispatcher's clock past the lease/stale window.
          const pumping = pump(1);
          await pollUntil(() => readAllStubCount() > countBefore, "stub CLI invocation on the doomed node");
          node.child.kill("SIGKILL");
          nowRef.current += 61_000;
          await pumping;
        },
      });
      const run = await runPromise;
      const victimPid = latestStubPid();
      if (victimPid) { try { process.kill(victimPid, "SIGKILL"); } catch { /* orphan stub may already have exited */ } }
      assert.equal(run.capture.results[0]?.runner?.status, "lost");
      assert.equal(run.capture.submits, 1, "exactly one submit — no resubmit loop");
      // The effect's own lost classification (developer-effect.ts), exercised
      // end to end — not a string rebuilt here from the spawn result.
      assert.equal(run.outcome?.kind, "session_failed", JSON.stringify(run.outcome));
      assert.equal(
        (run.outcome as Extract<DeveloperOutcome, { kind: "session_failed" }>).reason,
        "Runner job lost on node node-vps-fixture-lost"
      );
    } finally {
      useDispatcher(mainDispatcher);
    }
  });

  await t.test("6. reviewer verdict inside a wrapped stream-json record decodes to a verdict", async () => {
    await withFreshFixtureDispatcher("reviewer", async () => {
    resetQueueState();
    const github = fakeGithub();
    // Setup only: a local committing spawn advances this issue to reviewing
    // with a real coordinator-verified head (the reviewer-effect.test.ts
    // pattern). The row under test is the reviewer stage below.
    const localCommitSpawn = async (input: { cwd: string }) => {
      fs.writeFileSync(path.join(input.cwd, "feature.txt"), "implemented\n");
      gitOut(input.cwd, "add", ".");
      gitOut(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "implement");
      return { exitCode: 0, transcript: "Implementation conclusion: added the widget.", logPath: "/dev/null", timedOut: false };
    };
    registerEffectHandler("developer", (ctx) =>
      runDeveloperEffect(ctx, { spawn: localCommitSpawn as never, github: github as never })
    );
    const issueId = makeEffectIssue();
    startWorkflow(issueId);
    await pump(1);
    const reviewed = getIssue(issueId)!;
    assert.equal(reviewed.status, "reviewing", "setup: developer stage reached reviewing");
    assert.ok(reviewed.headSha && reviewed.prNumber, "setup: verified head + PR recorded");

    writeScenario("verdict", { baseSha: BASE_SHA, headSha: reviewed.headSha });
    const { spawn, capture } = remoteSpawnForRow();
    let outcome: ReviewerOutcome | undefined;
    registerEffectHandler("reviewer", async (ctx) => {
      outcome = await runReviewerEffect(ctx, { spawn: spawn as never, github: github as never });
      return outcome;
    });
    await pump(1);
    assert.equal(capture.results[0]?.runner?.status, "succeeded");
    assert.equal(outcome?.kind, "verdict", JSON.stringify(outcome));
    const verdict = outcome as Extract<ReviewerOutcome, { kind: "verdict" }>;
    assert.equal(verdict.result.verdict, "approved");
    assert.equal(verdict.result.baseSha, BASE_SHA);
    assert.equal(verdict.result.headSha, reviewed.headSha);
    });
  });
  await t.test("7. conflict repair producing a two-parent merge commit imports (NOT-1384)", async () => {
    await withFreshFixtureDispatcher("merge", async () => {
    const run = await runDeveloperRow({ scenario: "merge" });
    assert.equal(run.outcome?.kind, "clean_handoff", JSON.stringify(run.outcome));
    const outcome = run.outcome as Extract<DeveloperOutcome, { kind: "clean_handoff" }>;
    const parents = gitOut(bareRemote, "rev-list", "--parents", "-n", "1", outcome.headSha).split(" ");
    assert.equal(parents.length, 3, "handed-off head is a two-parent merge commit");
    });
  });
  await t.test("8. conflict repair still holding markers is refused, naming the file", async () => {
    await withFreshFixtureDispatcher("markers", async () => {
    const run = await runDeveloperRow({ scenario: "markers" });
    assert.equal(run.outcome?.kind, "session_failed", JSON.stringify(run.outcome));
    const outcome = run.outcome as Extract<DeveloperOutcome, { kind: "session_failed" }>;
    assert.match(String(outcome.reason ?? ""), /unresolved conflict markers in .*conflicted\.txt/, `refusal names the marked file: ${outcome.reason}`);
    const branch = getIssue(run.issueId)!.branch ?? `issue-${run.issueId}`;
    assert.equal(gitOut(managedClone, "rev-parse", branch), BASE_SHA, "real branch never moved");
    });
  });
  await t.test("9. Ember developer on a Meta-capable node runs like case 1", async () => {
    const run = await runDeveloperRow({ scenario: "commit", model: "muse-ember-1.1" });
    assert.equal(run.outcome?.kind, "clean_handoff", JSON.stringify(run.outcome));
    assert.equal(run.capture.results[0]?.runner?.status, "succeeded");
    const sessionId = run.capture.inputs[0]!.sessionId;
    const records = stubRecordsFor(`dealer:${sessionId}`);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.head, BASE_SHA, "Ember edit checkout was at the pinned sha");
    assert.ok(records[0]!.argv.includes("muse-ember-1.1"), "node launched claude with the Ember model pin");
    assert.ok(records[0]!.baseUrl, "Meta route env present in the Ember launch");
  });

  await t.test("10. Ember developer with no Meta-key node is held unschedulable once", async () => {
    const d = await startDispatcher("nometa");
    const node = startNode(d, "node-vps-fixture-nometa", false);
    try {
      useDispatcher(d);
      await waitNodeReady(node);
      const run = await runDeveloperRow({ scenario: "commit", model: "muse-ember-1.1" });
      // The effect records the unschedulable submit as a setup-failure
      // session failure carrying Runner's reason…
      assert.equal(run.outcome?.kind, "session_failed", JSON.stringify(run.outcome));
      const outcome = run.outcome as Extract<DeveloperOutcome, { kind: "session_failed" }>;
      assert.match(String(outcome.reason ?? ""), /^run setup failed: unschedulable: /);
      assert.match(String(outcome.reason ?? ""), /Meta/, "reason carries Runner's eligibility explanation");
      assert.match(String(outcome.reason ?? ""), /node-vps-fixture-nometa/);
      // …and routing turns exactly that reason into the infrastructure hold
      // (policy_escalation, no infra attempt spent, reason shown).
      const routed = routeDeveloperOutcome(run.outcome!, {
        currentRound: 1,
        maxReviewRounds: 3,
        infraAttempts: 0,
        maxInfraAttempts: 3,
      });
      assert.equal(routed.next, "human_action", JSON.stringify(routed));
      if (routed.next === "human_action") {
        assert.equal(routed.actionType, "policy_escalation");
        assert.match(routed.reason, /Meta/);
        assert.match(routed.reason, /node-vps-fixture-nometa/);
      }
      assert.equal(run.capture.submits, 1, "exactly one submit — no resubmit loop");
      const sessionId = run.capture.inputs[0]?.sessionId;
      assert.equal(sessionId ? stubRecordsFor(`dealer:${sessionId}`).length : 0, 0, "no CLI ever ran");
    } finally {
      useDispatcher(mainDispatcher);
    }
  });

  await t.test("11. workspace.sha absent from the repository fails at checkout before any CLI runs", async () => {
    // Seed the issue branch at a commit that exists only in the
    // coordinator's managed clone — the node's clone of the bare remote
    // cannot contain it, so Runner's checkout verification must fail
    // before any CLI starts, with the row's local commit as workspace.sha.
    const issueId = makeEffectIssue();
    const branchName = `issue-${issueId}`;
    gitOut(managedClone, "checkout", "-q", "-b", "row11-tip", BASE_SHA);
    fs.writeFileSync(path.join(managedClone, "row11-only.txt"), "local only\n");
    gitOut(managedClone, "add", ".");
    gitOut(managedClone, "-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "commit", "-q", "-m", "row11 local-only tip");
    const absentSha = gitOut(managedClone, "rev-parse", "HEAD");
    gitOut(managedClone, "branch", "-f", branchName, absentSha);
    gitOut(managedClone, "checkout", "-q", "main");
    gitOut(managedClone, "branch", "-D", "row11-tip");
    assert.notEqual(absentSha, BASE_SHA);
    getDb().prepare("UPDATE issues SET branch = ? WHERE id = ?").run(branchName, issueId);

    const run = await runDeveloperRow({
      scenario: "commit",
      issueId,
      spawnOpts: {
        // Pre-export the temp ref at the base SHA (the coordinator pin the
        // node clones), never the absent tip — so the bare remote truly
        // lacks workspace.sha when the node checks it out.
        publishBasePin: async (job) => {
          gitOut(managedClone, "push", "-q", "origin", `${BASE_SHA}:${job.ref}`);
        },
      },
    });
    assert.equal(run.outcome?.kind, "session_failed", JSON.stringify(run.outcome));
    const outcome = run.outcome as Extract<DeveloperOutcome, { kind: "session_failed" }>;
    assert.equal(outcome.runnerSetupFailed, true, "Dealer records it as a Runner setup failure (infra retry budget)");
    const reason = String(outcome.reason ?? "");
    assert.match(reason, /workspace_ref_drift/, `Dealer's recorded reason names the drift: ${reason}`);
    assert.ok(reason.includes(absentSha), "reason names the expected (absent) sha");
    assert.ok(reason.includes(BASE_SHA), "reason names the checked-out sha");
    assert.equal(run.capture.results[0]?.runner?.failure?.code, "workspace_ref_drift");
    assert.equal(run.capture.submits, 1);
    const sessionId = run.capture.inputs[0]!.sessionId;
    assert.equal(stubRecordsFor(`dealer:${sessionId}`).length, 0, "Runner failed before the CLI started — stub recorded no invocation");
    // No import: the real branch stayed at the absent tip and the temp ref
    // stayed at the base pin export.
    assert.equal(gitOut(managedClone, "rev-parse", branchName), absentSha, "real branch unmoved — no import");
    assert.equal(bareRefSha(run.capture.results[0]!.runner!.ref!), BASE_SHA, "temp ref never advanced");
  });

  // Direct production spawn input (no coordinator tick): the same
  // `createRemoteSpawn` poll loop production attempts run, driven
  // against the real dispatcher + real node above. Rows 12-13 use it so
  // the poll window itself is the subject, not an effect row's outcome.
  function directSpawnInput(sessionId: string, issueId: string, logPath: string): never {
    return {
      sessionId,
      runtime: "claude_code",
      policy: roleCeiling("developer"),
      model: null,
      prompt: "Implement the fixture change and commit it.",
      cwd: cloneCwd,
      timeoutMs: 240_000,
      deckId: DECK_UUID,
      jobProfile: "edit",
      role: "developer",
      issueId,
      repo: `github.com/${REPO}`,
      baseSha: BASE_SHA,
      realBranch: REAL_BRANCH,
      logPath,
    } as never;
  }

  function countingClient(counter: { submits: number }) {
    return {
      submit: (job: Parameters<typeof runnerCliJobClient.submit>[0]) => {
        counter.submits += 1;
        return runnerCliJobClient.submit(job);
      },
      get: (id: string, cursor: number) => runnerCliJobClient.get(id, cursor),
      cancel: (id: string) => runnerCliJobClient.cancel(id),
    };
  }

  const publishPin = (job: { ref: string }) => publishRunnerBasePin(job as never, cloneCwd);

  await t.test("12. NOT-1838: restart resumes from the persisted cursor against the real dispatcher — no duplicate, no gap, zero status spawns", async () => {
    resetQueueState();
    const issueId = makeEffectIssue();
    // A real worker-session row: the persisted job id + cursor the
    // restart resumes from live in its metadata (mergeSessionMetadata
    // is a no-op for a session that does not exist).
    const sessionId = createWorkerSession({
      issueId,
      role: "developer",
      round: 1,
      agentId: BUILTIN_AGENT_CLAUDE_ID,
      runtime: null,
    }).id;
    const logPath = path.join(scratch, "restart-transcript.ndjson");
    const counter = { submits: 0 };
    const statusBefore = cliStatusInvocations().length;
    writeScenario("hold", { chunks: 3, intervalMs: 1500 });
    const input = directSpawnInput(sessionId, issueId, logPath);

    // First incarnation: poll until chunk-0 is durably appended (the
    // cursor is persisted beside it), then "crash" — the poll sleep
    // throws out of the spawn exactly like a coordinator exit between
    // polls, with no cancel forwarded and no in-memory state kept.
    let polls = 0;
    const crashing = createRemoteSpawn(countingClient(counter) as typeof runnerCliJobClient, {
      pollIntervalMs: 20,
      pollSleep: async () => {
        polls += 1;
        if (polls > 4000) throw new Error("poll budget exceeded (chunk-0 never persisted?)");
        const seen = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
        if (seen.includes("chunk-0")) throw new Error("simulated dealer restart");
      },
      publishBasePin: publishPin as never,
    });
    await assert.rejects(crashing(input), /simulated dealer restart/);
    const persisted = readRunnerState(sessionId);
    assert.ok((persisted?.cursor ?? 0) >= 1, `cursor persisted before the crash (got ${persisted?.cursor})`);
    assert.equal(counter.submits, 1, "exactly one submit before the crash");

    // Restarted incarnation: same session input, fresh spawn closure —
    // only the persisted job id + cursor survive, as after a real exit.
    const resumed = createRemoteSpawn(countingClient(counter) as typeof runnerCliJobClient, {
      pollIntervalMs: 20,
      pollSleep: async () => {},
      publishBasePin: publishPin as never,
    });
    const result = await resumed(input);
    assert.equal(result.exitCode, 0, JSON.stringify(result.runner));
    assert.equal(result.runner?.status, "succeeded");
    assert.equal(counter.submits, 1, "restart adopted the persisted job instead of resubmitting");
    const transcript = fs.readFileSync(logPath, "utf8");
    for (const marker of ["chunk-0", "chunk-1", "chunk-2"]) {
      assert.equal(transcript.split(marker).length - 1, 1, `${marker} delivered exactly once across the restart`);
    }
    assert.ok(
      transcript.indexOf("chunk-0") < transcript.indexOf("chunk-1") &&
        transcript.indexOf("chunk-1") < transcript.indexOf("chunk-2"),
      "events arrive in order across the restart"
    );
    assert.equal(cliStatusInvocations().length, statusBefore, "zero agent-runner status CLI processes during the restart poll window");
  });

  await t.test("13. NOT-1838: five concurrent jobs poll the real dispatcher for a 60s window with zero status spawns and per-job events", async () => {
    resetQueueState();
    const counter = { submits: 0 };
    const statusBefore = cliStatusInvocations().length;
    // Stub emits one chunk every 2s, 40 times (plus a trailing 2s sleep):
    // each job stays running for ~80s at the production 2s poll cadence.
    // The extra ~20s over the required window is headroom so the common
    // overlap assertion below can demand a full 60s of simultaneous
    // running despite submit/claim stagger between the five jobs and
    // 2s poll quantization at both edges.
    writeScenario("hold", { chunks: 40, intervalMs: 2000, tailSleep: true });
    const jobs = Array.from({ length: 5 }, (_, i) => {
      const issueId = makeEffectIssue();
      const sessionId = randomUUID();
      const logPath = path.join(scratch, `concurrent-${i}.ndjson`);
      return { logPath, input: directSpawnInput(sessionId, issueId, logPath) };
    });
    // Observe every poll the window makes: per-job running intervals
    // (from the status each in-process poll returns) and the status
    // CLI spawn count at that moment. Total elapsed time alone cannot
    // prove simultaneity — node capacity queueing some jobs into
    // successive 60s waves would still sum past 60s — so the
    // assertions below require all five running intervals to overlap
    // for the window, with zero status spawns throughout it.
    const polls: Array<{ jobId: string; atMs: number; status: string; statusSpawns: number }> = [];
    const trackingClient = {
      submit: (job: Parameters<typeof runnerCliJobClient.submit>[0]) => {
        counter.submits += 1;
        return runnerCliJobClient.submit(job);
      },
      get: async (id: string, cursor: number) => {
        const view = await runnerCliJobClient.get(id, cursor);
        polls.push({ jobId: id, atMs: Date.now(), status: view.status, statusSpawns: cliStatusInvocations().length });
        return view;
      },
      cancel: (id: string) => runnerCliJobClient.cancel(id),
    };
    const spawn = createRemoteSpawn(trackingClient as typeof runnerCliJobClient, {
      pollIntervalMs: 2000,
      publishBasePin: publishPin as never,
    });
    const startedMs = Date.now();
    const results = await Promise.all(jobs.map((j) => spawn(j.input)));
    // Simultaneous running state across the window: each job must be
    // observed `running` by the poller, and the five running intervals
    // must share a common overlap of at least the full 60s window the
    // ticket requires. Total elapsed time is NOT asserted as proof:
    // it can be consumed by submit/claim queueing before any job runs
    // (successive queued waves would still sum past 60s), so only the
    // common overlap of the observed running intervals proves all
    // five jobs were running together for 60s — successive queued
    // waves have no such common overlap.
    const runningByJob = new Map<string, { firstMs: number; lastMs: number; count: number }>();
    for (const poll of polls) {
      if (poll.status !== "running") continue;
      const entry = runningByJob.get(poll.jobId);
      if (entry) {
        entry.lastMs = poll.atMs;
        entry.count += 1;
      } else {
        runningByJob.set(poll.jobId, { firstMs: poll.atMs, lastMs: poll.atMs, count: 1 });
      }
    }
    assert.equal(
      runningByJob.size,
      5,
      `all five jobs were observed running by the poller (got ${runningByJob.size}: ${[...runningByJob.keys()].join(", ")})`
    );
    const intervals = [...runningByJob.values()];
    for (const [index, interval] of intervals.entries()) {
      assert.ok(
        interval.count >= 10,
        `job interval ${index} was polled running ${interval.count} times over ${interval.lastMs - interval.firstMs}ms`
      );
    }
    const commonStartMs = Math.max(...intervals.map((i) => i.firstMs));
    const commonEndMs = Math.min(...intervals.map((i) => i.lastMs));
    assert.ok(
      commonEndMs - commonStartMs >= 60_000,
      `all five jobs simultaneously running for ${commonEndMs - commonStartMs}ms (expected a shared 60s window; intervals: ${intervals
        .map((i) => `${i.firstMs - startedMs}..${i.lastMs - startedMs}ms`)
        .join(", ")})`
    );
    // Zero status CLI spawns throughout that shared window (every poll
    // in it must observe the spawn count unchanged), not just overall.
    const pollsInWindow = polls.filter((p) => p.atMs >= commonStartMs && p.atMs <= commonEndMs);
    assert.ok(pollsInWindow.length > 0, "poller observed polls inside the shared 60s running window");
    assert.ok(
      pollsInWindow.every((p) => p.statusSpawns === statusBefore),
      "zero agent-runner status CLI processes at every poll during the shared 60s window"
    );
    assert.ok(
      polls.every((p) => p.statusSpawns === statusBefore),
      "zero agent-runner status CLI processes at every poll during the concurrent window"
    );
    assert.equal(counter.submits, 5, "one CLI submit per job (submit stays on the CLI)");
    for (let i = 0; i < jobs.length; i++) {
      assert.equal(results[i]!.exitCode, 0, `job ${i} succeeded`);
      assert.equal(results[i]!.runner?.status, "succeeded", `job ${i} terminal status arrived over the in-process poll`);
      const transcript = fs.readFileSync(jobs[i]!.logPath, "utf8");
      assert.ok(transcript.length > 0, `job ${i} delivered new events during the window`);
      for (const marker of ["chunk-0", "chunk-15", "chunk-29", "chunk-39"]) {
        assert.equal(transcript.split(marker).length - 1, 1, `job ${i}: ${marker} delivered exactly once`);
      }
      assert.ok(
        transcript.indexOf("chunk-0") < transcript.indexOf("chunk-15") &&
          transcript.indexOf("chunk-15") < transcript.indexOf("chunk-29") &&
          transcript.indexOf("chunk-29") < transcript.indexOf("chunk-39"),
        `job ${i}: events in order`
      );
    }
    assert.equal(
      cliStatusInvocations().length,
      statusBefore,
      "zero agent-runner status CLI processes across the 60s concurrent poll window"
    );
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
