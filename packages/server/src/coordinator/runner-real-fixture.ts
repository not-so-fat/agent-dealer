// packages/server/src/coordinator/runner-real-fixture.ts
//
// NOT-1398: reusable harness that exercises the REAL agent-runner
// dispatcher daemon and node daemon (pinned Runner version, see
// REAL_RUNNER_PINNED_VERSION) instead of the fake CLI in
// runner-dispatcher.test.ts. The only doubles are the leaf binaries the
// node itself calls, selected through the same seams a production install
// uses:
//
// - `claude` / `codex` stubs on PATH emitting native stream-json (the
//   shapes the real launch adapters parse: claude system/assistant/result
//   records, codex thread/item/turn records), acting on a
//   `FIXTURE1398:<mode>` marker in the job prompt;
// - a `gh` stub answering `gh auth token` with a fixture
//   github_pat_-shaped value (the node workspace credential provider's
//   only gh call);
// - a `git` wrapper rewriting the canonical
//   `https://github.com/acme/app.git` clone URL onto a local bare fixture
//   remote (the real node only clones github.com HTTPS URLs) and
//   delegating everything else to the real git;
// - a stub for the documented AGENT_RUNNER_SYSTEMD_RUNNER seam (the
//   executable substituted for systemctl/systemd-run): `show` answers the
//   loaded-slice/unit properties the Linux launcher preflights, and
//   `systemd-run` executes the payload after `--` directly with only the
//   unit --setenv environment (no parent-env leak), recording the payload
//   pid by unit name so `stop` can kill it.
//
// Everything else is real: dispatcher daemon (SQLite + HTTP), leader grant
// issued into the dispatcher DB, node enrolment/heartbeat/claim, the
// launch adapters, workspace preparation (clone at the pinned SHA,
// detached for readonly), the fenced push to refs/heads/runner/<issue>/<attempt>,
// failure classification, cursors and the submit/status/cancel CLI shapes
// Dealer's production client speaks.
//
// The scenario is gated (AGENT_DEALER_RUNNER_REAL=1 plus a binary whose
// --version equals the pin) so the default suite pays nothing; see
// `npm run test:runner-real` and .github/workflows/runner-real.yml.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

/** The box Runner version this contract is pinned to (NOT-1398). The CI
 * entry installs/resolves exactly this version and fails loud on drift;
 * `AGENT_DEALER_RUNNER_REAL_EXPECTED_VERSION` may override it for a local
 * box running a newer Runner while developing the harness. */
export const REAL_RUNNER_PINNED_VERSION = "0.5.15";

export const REAL_RUNNER_OWNER_ID = "leader:fixture1398";
export const REAL_RUNNER_GRANT_ID = "grant-leader-fixture1398-edit-1";
export const REAL_RUNNER_DECK_ID = "deck-fixture-1";
export const REAL_RUNNER_NODE_ID = "node-vps-1";

function findExecutable(name: string, dirs: string[]): string {
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  throw new Error(`real-runner fixture: executable ${name} not found in ${dirs.join(":")}`);
}

function realGitPath(): string {
  return findExecutable(
    "git",
    ["/usr/bin", "/bin", "/usr/local/bin", ...(process.env.PATH ?? "").split(":").filter(Boolean)],
  );
}

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("real-runner fixture: could not allocate a port"));
      });
    });
  });
}

async function waitFor(
  label: string,
  check: () => boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return;
    if (Date.now() > deadline) throw new Error(`real-runner fixture: timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function embedded(value: string): string {
  return JSON.stringify(value);
}

// --- leaf-binary stubs -----------------------------------------------------
// Stub sources deliberately avoid backticks and ${} so they can live in
// template literals here without escaping games.

function claudeStubSource(captureDir: string): string {
  return String.raw`#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const CAPTURE = ${embedded(captureDir)};
let prompt = "";
process.stdin.on("data", (d) => { prompt += d; });
process.stdin.on("end", () => {
  const jobId = process.env.AGENT_RUNNER_JOB_ID || "unknown";
  try {
    fs.writeFileSync(path.join(CAPTURE, jobId + ".json"), JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      env: {
        ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL || null,
        CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR || null,
        AGENT_DECK_ID: process.env.AGENT_DECK_ID || null,
        AGENT_RUNNER_JOB_ID: jobId,
        hasAnthropicApiKey: typeof process.env.ANTHROPIC_API_KEY === "string" && process.env.ANTHROPIC_API_KEY.length > 0,
        hasMetaToken: typeof process.env.ANTHROPIC_AUTH_TOKEN === "string" && process.env.ANTHROPIC_AUTH_TOKEN.length > 0,
      },
      promptBytes: Buffer.byteLength(prompt),
    }, null, 2));
  } catch {}
  const m = /FIXTURE1398:([a-z-]+)/.exec(prompt);
  const mode = m ? m[1] : "edit-commit";
  const sid = "stub-session-1";
  const line = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  line({ type: "system", subtype: "init", session_id: sid });
  function git(args) { return execFileSync("git", args, { cwd: process.cwd(), encoding: "utf8" }); }
  function commitAll(msg) {
    git(["add", "."]);
    git(["-c", "user.email=stub@fixture", "-c", "user.name=Stub", "commit", "-q", "-m", msg]);
  }
  try {
    if (mode === "edit-commit" || mode === "large-prompt" || mode === "meta-profile") {
      fs.writeFileSync(path.join(process.cwd(), "runner-output.txt"), "stub edit\n");
      commitAll("stub edit commit");
    } else if (mode === "edit-no-commit") {
      fs.writeFileSync(path.join(process.cwd(), "runner-output.txt"), "uncommitted\n");
    } else if (mode === "conflict-repair") {
      fs.writeFileSync(path.join(process.cwd(), "shared.txt"), "line1\nresolved feature + base\n");
      commitAll("resolve conflict");
    } else if (mode === "perm-denied") {
      fs.writeFileSync(path.join(process.cwd(), "perm.txt"), "x\n");
      const objects = path.join(process.cwd(), ".git", "objects");
      const chmodAll = (p, m2) => {
        for (const e of fs.readdirSync(p, { withFileTypes: true })) {
          const f = path.join(p, e.name);
          if (e.isDirectory()) { chmodAll(f, m2); fs.chmodSync(f, m2); }
        }
        fs.chmodSync(p, m2);
      };
      chmodAll(objects, 0o555);
      let err = "";
      try {
        git(["add", "."]);
        git(["-c", "user.email=stub@fixture", "-c", "user.name=Stub", "commit", "-q", "-m", "perm"]);
        err = "commit unexpectedly succeeded";
      } catch (e) { err = String(e.stderr || e.message || e); }
      try { chmodAll(objects, 0o755); } catch {}
      line({ type: "assistant", message: { content: [{ type: "text", text: "commit failed: " + err }] }, session_id: sid });
      line({ type: "result", subtype: "error_during_execution", result: "git commit failed: " + err, is_error: true, session_id: sid });
      process.exit(1);
    } else if (mode === "cap-reset") {
      const text = "You've hit your session limit · resets 4:00pm (America/New_York)";
      line({ type: "assistant", message: { content: [{ type: "text", text: text }] }, session_id: sid });
      line({ type: "result", subtype: "error_during_execution", result: text, is_error: true, session_id: sid });
      process.exit(1);
    } else if (mode === "nonzero-exit") {
      line({ type: "assistant", message: { content: [{ type: "text", text: "about to boom" }] }, session_id: sid });
      process.stderr.write("stub boom nonzero\n");
      process.exit(3);
    } else if (mode === "killed-node") {
      line({ type: "assistant", message: { content: [{ type: "text", text: "hanging for kill" }] }, session_id: sid });
      fs.writeFileSync(path.join(CAPTURE, jobId + ".pid"), String(process.pid));
      setInterval(() => {}, 1000);
      return;
    } else if (mode === "reviewer-verdict") {
      // readonly: publish nothing, change nothing.
    }
  } catch (e) {
    const text = "stub action failed: " + String(e && e.stderr || e && e.message || e);
    line({ type: "assistant", message: { content: [{ type: "text", text: text }] }, session_id: sid });
    line({ type: "result", subtype: "error_during_execution", result: text, is_error: true, session_id: sid });
    process.exit(1);
  }
  const verdict = mode === "reviewer-verdict" ? "VERDICT: APPROVE fixture review\n" : "stub done " + mode + "\n";
  line({ type: "assistant", message: { content: [{ type: "text", text: verdict }] }, session_id: sid });
  line({ type: "result", subtype: "success", result: verdict, is_error: false, session_id: sid });
});
`;
}

function codexStubSource(captureDir: string): string {
  return String.raw`#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const CAPTURE = ${embedded(captureDir)};
let prompt = "";
process.stdin.on("data", (d) => { prompt += d; });
process.stdin.on("end", () => {
  const jobId = process.env.AGENT_RUNNER_JOB_ID || "unknown";
  try {
    fs.writeFileSync(path.join(CAPTURE, jobId + ".codex.json"), JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      AGENT_DECK_ID: process.env.AGENT_DECK_ID || null,
      AGENT_RUNNER_JOB_ID: jobId,
    }, null, 2));
  } catch {}
  const line = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  line({ type: "thread.started", thread_id: "codex-stub-1" });
  // Run a real test command in the checkout, then commit its fixture.
  let testOut = "";
  let testCode = 0;
  try {
    testOut = execFileSync(process.execPath, ["-e", "const a=require('node:assert/strict'); a.equal(1+1,2); console.log('stub test passed')"], { cwd: process.cwd(), encoding: "utf8" });
  } catch (e) {
    testCode = 1;
    testOut = String(e.stdout || "") + String(e.stderr || "");
  }
  fs.writeFileSync(path.join(process.cwd(), "codex-output.txt"), "codex stub edit\n");
  execFileSync("git", ["add", "."], { cwd: process.cwd() });
  execFileSync("git", ["-c", "user.email=stub@fixture", "-c", "user.name=Stub", "commit", "-q", "-m", "codex stub edit"], { cwd: process.cwd() });
  line({ type: "item.completed", item: { type: "command_execution", command: "node -e assert(1+1==2)", aggregated_output: testOut, exit_code: testCode } });
  line({ type: "item.completed", item: { type: "agent_message", text: "codex stub done\n" } });
  line({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  process.exit(testCode);
});
`;
}

function ghStubSource(): string {
  return String.raw`#!/usr/bin/env node
"use strict";
// Stub gh: the node workspace credential provider asks for a fine-grained
// token; hand back a fixture-pat-shaped value (never a real credential).
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "token") {
  process.stdout.write("github_pat_fixture_token_for_real_runner_only\n");
  process.exit(0);
}
process.stderr.write("stub gh: unsupported invocation\n");
process.exit(1);
`;
}

function gitWrapperSource(realGit: string, remoteGit: string): string {
  return String.raw`#!/usr/bin/env node
"use strict";
// Stub git: rewrite the canonical github clone URL onto the fixture bare
// remote; delegate everything else to the real git.
const { spawn } = require("node:child_process");
const REAL_GIT = ${embedded(realGit)};
const REMOTE = ${embedded(remoteGit)};
const CANONICAL = "https://github.com/acme/app.git";
const args = process.argv.slice(2).map((a) => (a === CANONICAL ? REMOTE : a));
const child = spawn(REAL_GIT, args, { stdio: "inherit" });
child.on("exit", (code, signal) => {
  if (signal) { process.kill(process.pid, signal); return; }
  process.exit(code ?? 1);
});
child.on("error", (e) => { process.stderr.write(String(e && e.message || e) + "\n"); process.exit(1); });
`;
}

function systemdStubSource(stateDir: string): string {
  return String.raw`#!/usr/bin/env node
"use strict";
// Stub for the AGENT_RUNNER_SYSTEMD_RUNNER seam: substituted for both
// systemd-run and systemctl. systemctl show answers the loaded-slice /
// unit properties the launcher preflights; systemd-run executes the
// payload after -- directly, with ONLY the unit --setenv environment
// (a real unit never inherits the node daemon's env), recording the
// payload pid by unit name so stop can kill it.
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const STATE = ${embedded(stateDir)};
const args = process.argv.slice(2);
if (args.includes("stop")) {
  const unit = args[args.length - 1];
  try {
    const pid = Number(fs.readFileSync(path.join(STATE, unit + ".pid"), "utf8").trim());
    if (pid > 0) process.kill(pid, "SIGTERM");
  } catch {}
  process.exit(0);
}
if (args.includes("show")) {
  const target = args[args.indexOf("show") + 1] || "";
  if (target.endsWith(".slice")) {
    process.stdout.write("LoadState=loaded\nCPUWeight=10\nMemoryMax=infinity\n");
  } else if (args.some((a) => a.includes("ExecMain"))) {
    process.stdout.write("ExecMainCode=exited\nExecMainStatus=0\n");
  } else {
    process.stdout.write("MemoryMax=infinity\nMemorySwapMax=0\nOOMPolicy=kill\nOOMScoreAdjust=1000\nCPUWeight=10\nSlice=agent-deck-workers.slice\n");
  }
  process.exit(0);
}
const unitArg = args.find((a) => a.startsWith("--unit="));
const unit = unitArg ? unitArg.slice("--unit=".length) : "fixture-unit";
const env = {};
let workdir = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith("--setenv=")) {
    const kv = a.slice("--setenv=".length);
    const eq = kv.indexOf("=");
    if (eq > 0) env[kv.slice(0, eq)] = kv.slice(eq + 1);
  } else if (a === "-p" && args[i + 1] && args[i + 1].startsWith("WorkingDirectory=")) {
    workdir = args[i + 1].slice("WorkingDirectory=".length);
  }
}
const sep = args.indexOf("--");
const payload = sep >= 0 ? args.slice(sep + 1) : [];
if (!payload.length) { process.stderr.write("stub systemd-runner: no payload\n"); process.exit(1); }
const child = spawn(payload[0], payload.slice(1), { cwd: workdir || undefined, env, stdio: "inherit" });
const pidFile = path.join(STATE, unit + ".pid");
try { fs.writeFileSync(pidFile, String(child.pid)); } catch {}
const forward = (sig) => { try { child.kill(sig); } catch {} };
process.on("SIGTERM", () => forward("SIGTERM"));
process.on("SIGINT", () => forward("SIGINT"));
child.on("exit", (code, signal) => {
  try { fs.rmSync(pidFile, { force: true }); } catch {}
  if (signal) process.exit(128 + (signal === "SIGTERM" ? 15 : signal === "SIGKILL" ? 9 : 1));
  process.exit(code ?? 1);
});
child.on("error", (e) => { process.stderr.write(String(e && e.message || e) + "\n"); process.exit(1); });
`;
}

// --- fixture ---------------------------------------------------------------

export interface RealRunnerFixture {
  bin: string;
  endpoint: string;
  ownerId: string;
  grantId: string;
  grantReference: string;
  deckId: string;
  /** Local bare remote standing in for github.com/acme/app. */
  remoteGit: string;
  /** Seed commit: clean shared.txt. */
  baseSha: string;
  /** Descendant commit whose shared.txt carries unresolved conflict
   * markers (the conflict-repair round's pinned base). */
  markedSha: string;
  /** Clone of the fixture remote used for base-pin publishes / imports. */
  cloneCwd: string;
  captureDir: string;
  /** Dealer-side env for the production CLI client against this fixture. */
  dealerEnv: Record<string, string>;
  killNode(): void;
  restartNode(): Promise<void>;
  stop(): Promise<void>;
}

function resolveRunnerBin(): string {
  const configured =
    process.env.AGENT_DEALER_RUNNER_REAL_BIN?.trim() ||
    process.env.AGENT_RUNNER_BIN?.trim() ||
    "agent-runner";
  if (configured.includes("/")) return path.resolve(configured);
  return findExecutable(configured, (process.env.PATH ?? "").split(":").filter(Boolean));
}

export function realRunnerVersion(bin: string): string {
  return execFileSync(bin, ["--version"], { encoding: "utf8" }).trim().split(/\s+/).pop() ?? "";
}

export async function startRealRunnerFixture(scratchRoot: string): Promise<RealRunnerFixture> {
  if (process.platform !== "linux") {
    throw new Error(
      "real-runner fixture: the gated scenario runs the Linux node (systemd-runner seam); " +
        `got platform ${process.platform} — run it on the Linux box / CI entry`,
    );
  }
  const bin = resolveRunnerBin();
  const git = realGitPath();
  const root = fs.mkdtempSync(path.join(scratchRoot, "real-runner-"));
  const stateDir = path.join(root, "state");
  const home = path.join(root, "home");
  const captureDir = path.join(root, "capture");
  const stubBin = path.join(root, "stubbin");
  for (const dir of [stateDir, home, captureDir, stubBin]) fs.mkdirSync(dir, { recursive: true });

  // Fixture remote: seed commit (clean) + marked descendant on main.
  const remoteGit = path.join(root, "remote.git");
  execFileSync(git, ["init", "-q", "--bare", "-b", "main", remoteGit]);
  const seed = path.join(root, "seed");
  fs.mkdirSync(seed, { recursive: true });
  const sgit = (...args: string[]) =>
    execFileSync(git, args, { cwd: seed, encoding: "utf8" }).trim();
  sgit("init", "-q", "-b", "main");
  sgit("config", "user.email", "fixture@example.com");
  sgit("config", "user.name", "Fixture");
  fs.writeFileSync(path.join(seed, "README.md"), "hello\n");
  fs.writeFileSync(path.join(seed, "shared.txt"), "line1\nresolved feature + base\n");
  sgit("add", ".");
  sgit("commit", "-q", "-m", "seed");
  const baseSha = sgit("rev-parse", "HEAD");
  fs.writeFileSync(
    path.join(seed, "shared.txt"),
    "line1\n<<<<<<< HEAD\nfeature\n=======\nbase\n>>>>>>> main\n",
  );
  sgit("add", ".");
  sgit("commit", "-q", "-m", "marked merge (fixture)");
  const markedSha = sgit("rev-parse", "HEAD");
  sgit("remote", "add", "origin", remoteGit);
  sgit("push", "-q", "origin", "main");

  const cloneCwd = path.join(root, "attempt-clone");
  execFileSync(git, ["clone", "-q", remoteGit, cloneCwd]);

  // Leaf-binary stubs.
  const writeStub = (name: string, source: string) =>
    fs.writeFileSync(path.join(stubBin, name), source, { mode: 0o755 });
  writeStub("claude", claudeStubSource(captureDir));
  writeStub("codex", codexStubSource(captureDir));
  writeStub("gh", ghStubSource());
  writeStub("git", gitWrapperSource(git, remoteGit));
  writeStub("systemd-stub", systemdStubSource(stateDir));

  const dbPath = path.join(root, "dispatcher.db");
  // Issue the leader grant into the dispatcher DB before the daemon starts
  // (the daemon opens the same file). The grant file carries the opaque
  // reference; the grant id is the derived leader grant id.
  const grantOut = path.join(root, "grant.json");
  execFileSync(
    bin,
    ["grant", "issue", "--owner", REAL_RUNNER_OWNER_ID, "--deck", REAL_RUNNER_DECK_ID, "--db", dbPath, "--out", grantOut],
    { encoding: "utf8", env: { ...process.env, AGENT_RUNNER_STATE_DIR: stateDir } },
  );
  const grantReference = (JSON.parse(fs.readFileSync(grantOut, "utf8")) as { reference: string }).reference;
  if (!grantReference) throw new Error("real-runner fixture: grant issue returned no reference");

  const port = await findFreePort();
  const endpoint = `127.0.0.1:${port}`;
  const nodePath = [
    stubBin,
    path.dirname(process.execPath),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].join(":");
  const daemonEnv: NodeJS.ProcessEnv = {
    PATH: nodePath,
    HOME: home,
    USER: "fixture",
    LANG: process.env.LANG ?? "C.UTF-8",
    AGENT_RUNNER_STATE_DIR: stateDir,
    AGENT_RUNNER_SYSTEMD_RUNNER: path.join(stubBin, "systemd-stub"),
    ANTHROPIC_API_KEY: "fixture-anthropic-key",
    OPENAI_API_KEY: "fixture-openai-key",
    META_API_KEY: "fixture-meta-key",
    AGENT_RUNNER_GRANT_REFERENCE: grantReference,
  };

  const children = new Set<ChildProcess>();
  const spawnDaemon = (args: string[], env: NodeJS.ProcessEnv): { child: ChildProcess; log: () => string } => {
    const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    let text = "";
    child.stdout?.on("data", (d) => { text += String(d); });
    child.stderr?.on("data", (d) => { text += String(d); });
    child.once("exit", () => children.delete(child));
    return { child, log: () => text };
  };

  const dispatcher = spawnDaemon(["dispatcher", "--bind", endpoint, "--db", dbPath], daemonEnv);
  await waitFor("dispatcher listening", () => dispatcher.log().includes("listening on"), 15_000);

  let node = spawnDaemon(["node", "--name", REAL_RUNNER_NODE_ID, "--dispatcher", endpoint], daemonEnv);
  const waitForNode = async () =>
    waitFor("node enrolled and pulling", () => node.log().includes("pulling from"), 15_000);
  await waitForNode();

  const stopChild = async (child: ChildProcess, label: string): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
    ]);
    if (!exited) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
    void label;
  };

  return {
    bin,
    endpoint,
    ownerId: REAL_RUNNER_OWNER_ID,
    grantId: REAL_RUNNER_GRANT_ID,
    grantReference,
    deckId: REAL_RUNNER_DECK_ID,
    remoteGit,
    baseSha,
    markedSha,
    cloneCwd,
    captureDir,
    dealerEnv: {
      AGENT_DEALER_RUNNER_BIN: bin,
      AGENT_RUNNER_DISPATCHER: endpoint,
      AGENT_RUNNER_OWNER_ID: REAL_RUNNER_OWNER_ID,
      AGENT_RUNNER_GRANT_ID: REAL_RUNNER_GRANT_ID,
      AGENT_RUNNER_GRANT_REFERENCE: grantReference,
      AGENT_RUNNER_LEADERS: `fixture1398:${REAL_RUNNER_DECK_ID}`,
      AGENT_DEALER_RUNNER_REMOTE_URL: remoteGit,
    },
    killNode(): void {
      // SIGKILL the node daemon only: its heartbeats stop, the dispatcher
      // sweep expires the lease, and the held job goes terminal `lost`.
      node.child.kill("SIGKILL");
    },
    async restartNode(): Promise<void> {
      await stopChild(node.child, "node");
      node = spawnDaemon(["node", "--name", REAL_RUNNER_NODE_ID, "--dispatcher", endpoint], daemonEnv);
      await waitForNode();
    },
    async stop(): Promise<void> {
      // Kill any recorded unit payloads first so no stub outlives the stop.
      for (const entry of fs.readdirSync(stateDir)) {
        if (!entry.endsWith(".pid")) continue;
        try {
          const pid = Number(fs.readFileSync(path.join(stateDir, entry), "utf8").trim());
          if (pid > 0) process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      for (const child of [...children]) await stopChild(child, "daemon");
    },
  };
}
