// packages/server/src/coordinator/runner-real-contract.test.ts
//
// NOT-1398 real-binary tier: exercise the REAL agent-runner dispatcher
// daemon and pull-node daemon (pinned by AGENT_DEALER_RUNNER_REAL_VERSION
// when set; the box binary reported by --version otherwise) through
// Dealer's production transport (`runnerCliJobClient` +
// `createRemoteSpawn`), with stub `claude`/`codex` launch CLIs on the
// node's PATH emitting native stream-json. The node finds the stubs
// because it prepends `$HOME/.local/bin` to its launch PATH, so the
// stub HOME is a scratch dir whose `.local/bin` holds claude/codex/gh
// and a git wrapper that rewrites the canonical
// `https://github.com/acme/app.git` clone URL to the fixture bare
// remote (the node's credential provider asks stub `gh` for a
// `github_pat_…` token, exactly the shape production requires).
//
// This tier is opt-in (AGENT_DEALER_RUNNER_REAL_CONTRACT=1, see the
// `test:runner-contract` npm entry) because it needs the installed
// agent-runner binary and two daemons; the always-on CI tier is the
// fake-dispatcher matrix in runner-dispatcher.test.ts. Disabling is by
// skip, never by deleting or weakening the tier.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { roleCeiling, BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } from "@agent-dealer/shared";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-real-"));
process.env.AGENT_DEALER_RUNNER_ENABLED = "1";

const { migrate } = await import("../db/index.js");
const { createIssue } = await import("../repository/issues.js");
const { createWorkerSession } = await import("../repository/worker-sessions.js");
const {
  createRemoteSpawn,
  getRunnerJobClient,
  portableCodingAttemptFields,
  publishRunnerBasePin,
} = await import("./runner-spawn.js");

const REAL_BIN = process.env.AGENT_DEALER_RUNNER_REAL_BIN?.trim() || "agent-runner";
const REAL_ENABLED = process.env.AGENT_DEALER_RUNNER_REAL_CONTRACT === "1";
const OWNER_ID = "leader:contract";
const GRANT_ID = "grant-leader-contract-edit-1";
const DECK_ID = "deck-fixture-1";

let scratch: string;
let stateDir: string;
let stubHome: string;
let stubBin: string;
let remoteGit: string;
let cloneCwd: string;
let baseSha = "";
let endpoint = "";
let grantReference = "";
let dispatcherProc: ChildProcess | null = null;
let nodeProc: ChildProcess | null = null;
let spawned: ChildProcess[] = [];
let savedEnv: Record<string, string | undefined> = {};
const DEALER_ENV_KEYS = [
  "AGENT_DEALER_RUNNER_BIN", "AGENT_RUNNER_DISPATCHER", "AGENT_RUNNER_OWNER_ID",
  "AGENT_RUNNER_GRANT_ID", "AGENT_RUNNER_GRANT_REFERENCE", "AGENT_DEALER_RUNNER_REMOTE_URL",
  "AGENT_RUNNER_BIN",
] as const;

function gitOut(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
function remoteRefSha(ref: string): string {
  return gitOut(remoteGit, "rev-parse", ref);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as net.AddressPortInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function waitForCondition(label: string, cond: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      if (await cond()) return;
    } catch (e) {
      lastErr = String((e as Error)?.message ?? e);
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}${lastErr ? ` (last error: ${lastErr})` : ""}`);
}

function tcpConnectable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    sock.once("connect", () => { sock.destroy(); resolve(true); });
    sock.once("error", () => resolve(false));
  });
}

function findRealGit(): string {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    if (path.resolve(dir) === path.resolve(stubBin)) continue;
    const candidate = path.join(dir, "git");
    if (fs.existsSync(candidate)) return candidate;
  }
  return "/usr/bin/git";
}

function writeStubs(): void {
  fs.mkdirSync(stubBin, { recursive: true });
  const realGit = findRealGit();
  // git wrapper: rewrite the canonical GitHub clone URL to the fixture
  // bare remote, delegate everything else untouched. The node's
  // workspace git env inherits the node PATH, so this wrapper is what
  // clone/push actually run.
  fs.writeFileSync(path.join(stubBin, "git"), `#!/usr/bin/env node
"use strict";
const { spawnSync } = require("node:child_process");
const REMOTE = ${JSON.stringify(remoteGit)};
const args = process.argv.slice(2).map((a) => a === "https://github.com/acme/app.git" ? REMOTE : a);
const r = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit", env: process.env });
process.exit(r.status ?? 1);
`, { mode: 0o755 });
  // gh stub: the node credential provider requires a fine-grained PAT shape.
  fs.writeFileSync(path.join(stubBin, "gh"), `#!/usr/bin/env node
if (process.argv.includes("token")) process.stdout.write("github_pat_stubcontracttoken\\n");
`, { mode: 0o755 });
  const claudeStub = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
let input = "";
function finish() {
  const argv = process.argv.slice(2);
  const text = input + "\\n" + argv.join(" ");
  const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  emit({ type: "system", subtype: "init", session_id: "contract-stub-session" });
  if (text.includes("CONTRACT_FAIL3")) {
    process.stderr.write("contract test command failed; argv=" + argv.join(" ") + "\\n");
    process.exit(3);
  }
  if (text.includes("CONTRACT_VERDICT")) {
    emit({ type: "assistant", message: { content: [{ type: "text", text: "Review complete.\\n\\n\`\`\`json\\n{\\"verdict\\": \\"approved\\", \\"summary\\": \\"contract\\"}\\n\`\`\`" }] } });
  } else {
    emit({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
    if (text.includes("CONTRACT_COMMIT")) {
      fs.writeFileSync(path.join(process.cwd(), "runner-output.txt"), JSON.stringify(argv) + "\\n");
      execFileSync("git", ["add", "."], { stdio: "inherit" });
      execFileSync("git", ["-c", "user.email=stub@contract", "-c", "user.name=Stub", "commit", "-q", "-m", "contract commit"], { stdio: "inherit" });
    }
  }
  emit({ type: "result", subtype: "success", result: "done", session_id: "contract-stub-session" });
}
let done = false;
const go = () => { if (!done) { done = true; finish(); } };
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", go);
setTimeout(go, 400);
`;
  fs.writeFileSync(path.join(stubBin, "claude"), claudeStub, { mode: 0o755 });
  const codexStub = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
let input = "";
function finish() {
  const argv = process.argv.slice(2);
  const text = input + "\\n" + argv.join(" ");
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "contract-codex" }) + "\\n");
  if (text.includes("CONTRACT_FAIL3")) {
    process.stderr.write("codex stub invoked; contract test command failed; argv=" + argv.join(" ") + "\\n");
    process.exit(3);
  }
  if (text.includes("CONTRACT_COMMIT")) {
    fs.writeFileSync(path.join(process.cwd(), "runner-output.txt"), JSON.stringify(argv) + "\\n");
    execFileSync("git", ["add", "."], { stdio: "inherit" });
    execFileSync("git", ["-c", "user.email=stub@contract", "-c", "user.name=Stub", "commit", "-q", "-m", "contract commit"], { stdio: "inherit" });
  }
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "codex done" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
}
let done = false;
const go = () => { if (!done) { done = true; finish(); } };
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", go);
setTimeout(go, 400);
`;
  fs.writeFileSync(path.join(stubBin, "codex"), codexStub, { mode: 0o755 });
}

function stopProc(proc: ChildProcess | null): Promise<void> {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) return resolve();
    const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 3000);
    proc.once("exit", () => { clearTimeout(timer); resolve(); });
    try { proc.kill("SIGTERM"); } catch { clearTimeout(timer); resolve(); }
  });
}

beforeEach(() => {
  savedEnv = Object.fromEntries(DEALER_ENV_KEYS.map((k) => [k, process.env[k]]));
});
afterEach(async () => {
  for (const key of DEALER_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

test("NOT-1398 real Runner dispatcher+node contract (stub claude/codex, native stream-json)", { skip: !REAL_ENABLED && "real tier disabled: set AGENT_DEALER_RUNNER_REAL_CONTRACT=1 (npm run test:runner-contract)" }, async () => {
  // Pinned-version gate: when the operator/CI pins a Runner version, the
  // binary must match exactly; unpinned runs record and proceed.
  const version = execFileSync(REAL_BIN, ["--version"], { encoding: "utf8" }).trim();
  assert.match(version, /^\d+\.\d+\.\d+/, `agent-runner --version reported ${JSON.stringify(version)}`);
  const pinned = process.env.AGENT_DEALER_RUNNER_REAL_VERSION?.trim();
  if (pinned) assert.equal(version, pinned, `real Runner pinned to ${pinned}, binary reports ${version}`);

  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-real-contract-"));
  stateDir = path.join(scratch, "runner-state");
  stubHome = path.join(scratch, "home");
  stubBin = path.join(stubHome, ".local", "bin");
  const wsDir = path.join(scratch, "workspaces");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });

  // Fixture bare remote with one seed commit, as in the fake tier.
  remoteGit = path.join(scratch, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remoteGit]);
  const seed = path.join(scratch, "seed");
  fs.mkdirSync(seed, { recursive: true });
  gitOut(seed, "init", "-q", "-b", "main");
  gitOut(seed, "config", "user.email", "fixture@example.com");
  gitOut(seed, "config", "user.name", "Fixture");
  fs.writeFileSync(path.join(seed, "README.md"), "hello\n");
  gitOut(seed, "add", ".");
  gitOut(seed, "commit", "-q", "-m", "seed");
  gitOut(seed, "remote", "add", "origin", remoteGit);
  gitOut(seed, "push", "-q", "origin", "main");
  baseSha = gitOut(seed, "rev-parse", "HEAD");
  cloneCwd = path.join(scratch, "attempt-clone");
  execFileSync("git", ["clone", "-q", remoteGit, cloneCwd]);

  writeStubs();
  migrate();

  const port = await freePort();
  endpoint = `127.0.0.1:${port}`;
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_RUNNER_STATE_DIR: stateDir,
    HOME: stubHome,
    PATH: `${stubBin}${path.delimiter}${process.env.PATH ?? ""}`,
  };
  try {
    dispatcherProc = spawn(REAL_BIN, ["dispatcher", "--bind", endpoint], { env: baseEnv, stdio: ["ignore", "pipe", "pipe"] });
    spawned.push(dispatcherProc);
    await waitForCondition("dispatcher daemon to accept connections", () => tcpConnectable(port));

    const grantPath = path.join(scratch, "grant.json");
    execFileSync(REAL_BIN, ["grant", "issue", "--owner", OWNER_ID, "--deck", DECK_ID, "--out", grantPath], { env: baseEnv, encoding: "utf8" });
    grantReference = JSON.parse(fs.readFileSync(grantPath, "utf8")).reference;
    assert.ok(typeof grantReference === "string" && grantReference.length > 0, "grant issued");

    nodeProc = spawn(REAL_BIN, ["node", "--name", "contract-node", "--dispatcher", endpoint], {
      env: {
        ...baseEnv,
        RUNNER_NODE_WORKSPACES: wsDir,
        // Stub provider keys: discovery counts presence as usable auth;
        // the stub CLIs never call a provider.
        ANTHROPIC_API_KEY: "stub-anthropic-key",
        OPENAI_API_KEY: "stub-openai-key",
        META_API_KEY: "stub-meta-key",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    spawned.push(nodeProc);

    const clientEnv: NodeJS.ProcessEnv = {
      ...process.env,
      AGENT_RUNNER_OWNER_ID: OWNER_ID,
      AGENT_RUNNER_GRANT_ID: GRANT_ID,
      AGENT_RUNNER_GRANT_REFERENCE: grantReference,
      AGENT_RUNNER_DISPATCHER: endpoint,
    };
    await waitForCondition("node to advertise claude/codex availability", async () => {
      const out = execFileSync(REAL_BIN, ["fleet", "--json"], { env: clientEnv, encoding: "utf8" });
      const fleet = JSON.parse(out);
      const node = (fleet.nodes ?? []).find((n: any) => n.nodeId === "contract-node");
      return node?.runtimeCapabilities?.clients?.claude?.available === true
        && node?.runtimeCapabilities?.clients?.codex?.available === true;
    });

    // Dealer production transport against the real binary.
    process.env.AGENT_DEALER_RUNNER_BIN = REAL_BIN;
    process.env.AGENT_RUNNER_DISPATCHER = endpoint;
    process.env.AGENT_RUNNER_OWNER_ID = OWNER_ID;
    process.env.AGENT_RUNNER_GRANT_ID = GRANT_ID;
    process.env.AGENT_RUNNER_GRANT_REFERENCE = grantReference;
    process.env.AGENT_DEALER_RUNNER_REMOTE_URL = remoteGit;

    const attemptSession = (role: "developer" | "reviewer" = "developer") => {
      const issue = createIssue({
        title: "Real Runner contract fixture",
        acceptanceCriteria: "Real dispatcher and node complete Dealer attempts",
        repo: "github.com/acme/app",
        developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
        reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
        baseBranch: "main",
        maxReviewRounds: 3,
        maxInfraAttempts: 3,
        source: "manual",
      });
      const session = createWorkerSession({
        issueId: issue.id,
        role: role === "reviewer" ? "reviewer" : "developer",
        round: 1,
        agentId: role === "reviewer" ? BUILTIN_AGENT_CURSOR_ID : BUILTIN_AGENT_CLAUDE_ID,
        runtime: null,
      });
      return { issue, session };
    };
    const spawnInputFor = (sessionId: string, issueId: string, extra: Record<string, unknown> = {}) => {
      const dir = fs.mkdtempSync(path.join(scratch, "attempt-"));
      // Placement follows the box: darwin nodes label host=mac (portable
      // developer fields), linux nodes label host=vps (default pin).
      const portable = process.platform === "darwin"
        ? portableCodingAttemptFields(
            { checkoutKind: "managed", repo: "github.com/acme/app", baseSha, runtime: "claude_code" } as any,
            { AGENT_DEALER_RUNNER_PORTABLE: "1" },
          )
        : {};
      return {
        sessionId,
        runtime: "claude_code",
        policy: roleCeiling("developer"),
        model: null,
        prompt: "CONTRACT_COMMIT implement the fixture change",
        cwd: cloneCwd,
        timeoutMs: 60_000,
        deckId: DECK_ID,
        deckGrantProfile: "edit",
        role: "developer",
        issueId,
        repo: "github.com/acme/app",
        baseSha,
        realBranch: "issue/fixture-branch",
        logPath: path.join(dir, "worker.ndjson"),
        ...portable,
        ...extra,
      } as any;
    };
    const realSpawn = () => createRemoteSpawn(getRunnerJobClient(), {
      pollIntervalMs: 250,
      publishBasePin: (job: any) => publishRunnerBasePin(job, cloneCwd),
    });

    // 1. Edit with commit through the real node workspace: the stub
    // claude commits in the node's own checkout and the node
    // fenced-pushes to exactly the authorized temp branch.
    {
      const { issue, session } = attemptSession();
      const r = await realSpawn()(spawnInputFor(session.id, issue.id));
      assert.equal(r.exitCode, 0, `claude edit commit failed: ${JSON.stringify(r.runner)} transcript=${r.transcript.slice(0, 400)}`);
      assert.equal(r.runner?.status, "succeeded");
      assert.equal(r.runner?.headSha, remoteRefSha(`refs/heads/runner/${issue.id}/${session.id}`));
      assert.notEqual(r.runner?.headSha, baseSha);
      gitOut(cloneCwd, "fetch", "-q", "origin", `refs/heads/runner/${issue.id}/${session.id}`);
      const committed = gitOut(cloneCwd, "show", `${r.runner!.headSha}:runner-output.txt`);
      assert.match(committed, /stream-json/, "stub claude was launched with native stream-json output");
      assert.match(r.transcript, /working/, "native stream-json assistant text reached the Dealer transcript");
    }

    // 2. Meta profile: an Ember model pin routes to the node only when
    // it advertises Meta availability (stub META_API_KEY above).
    {
      const { issue, session } = attemptSession();
      const r = await realSpawn()(spawnInputFor(session.id, issue.id, { model: "muse-ember-1.1" }));
      assert.equal(r.exitCode, 0, `Ember edit failed: ${JSON.stringify(r.runner)}`);
      gitOut(cloneCwd, "fetch", "-q", "origin", `refs/heads/runner/${issue.id}/${session.id}`);
      const committed = gitOut(cloneCwd, "show", `${r.runner!.headSha}:runner-output.txt`);
      assert.match(committed, /muse-ember-1\.1/, "model pin reached the claude launch argv");
    }

    // 3. Codex nonzero exit: the adapter's failure tail carries the
    // stub's stderr and Dealer classifies the terminal as failed.
    {
      const { issue, session } = attemptSession();
      const r = await realSpawn()(spawnInputFor(session.id, issue.id, {
        runtime: "codex_local",
        prompt: "CONTRACT_FAIL3 run the fixture tests",
      }));
      assert.equal(r.runner?.status, "failed", `expected failed, got ${JSON.stringify(r.runner)}`);
      assert.notEqual(r.exitCode, 0);
      const failureText = `${JSON.stringify(r.runner?.failure ?? {})} ${r.transcript}`;
      assert.match(failureText, /codex stub invoked|contract test command failed/, "codex stub ran and its failure reached Dealer");
    }

    // 4. Reviewer verdict (linux/vps nodes claim host:vps reviewer work;
    // darwin nodes are host:mac and Dealer never routes reviewers there).
    if (process.platform !== "darwin") {
      const { issue, session } = attemptSession("reviewer");
      const r = await realSpawn()(spawnInputFor(session.id, issue.id, {
        role: "reviewer",
        deckGrantProfile: "readonly",
        runtime: "claude_code",
        policy: roleCeiling("reviewer"),
        prompt: "CONTRACT_VERDICT review the pinned change",
        portable: undefined,
        runnerWorkspace: undefined,
        runnerCapabilities: undefined,
      }));
      assert.equal(r.exitCode, 0, `reviewer verdict run failed: ${JSON.stringify(r.runner)} transcript=${r.transcript.slice(0, 400)}`);
      assert.equal(r.runner?.headSha, baseSha, "reviewer head is the detached reviewed pin");
      assert.match(r.transcript, /"verdict":\s*"approved"/, "fenced verdict text survived native stream-json normalization");
    }
  } finally {
    for (const proc of [...spawned].reverse()) await stopProc(proc);
    spawned = [];
    dispatcherProc = null;
    nodeProc = null;
    try { execFileSync("chmod", ["-R", "u+w", scratch]); } catch {}
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
