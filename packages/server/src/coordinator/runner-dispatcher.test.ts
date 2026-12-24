// packages/server/src/coordinator/runner-dispatcher.test.ts
//
// Transport fixture matrix for the production Runner dispatcher adapter:
// `runnerCliJobClient` (the client `getRunnerJobClient()` returns with no
// test override) drives `createRemoteSpawn` against a fake `agent-runner`
// executable that speaks the real Runner wire contract — the v2 job shape
// (NOT-1414: the closed contract/ schema), the `v1.<base64url>` cursor
// encoding, sequenced events with log/status/artifact/terminal kinds, and the
// SubmitClient result shapes the CLI prints for submit / status --cursor /
// cancel. Terminal events carry ONLY status/reason/exitCode (the protocol's
// validateEventPayload contract); artifact events carry only artifactRef —
// never a head SHA or ref. The fake node therefore simulates the real
// workspace contract against a real local bare remote: it clones the
// authorized `workspace.ref` branch at the pinned `workspace.sha`, commits
// as the agent, and fenced-pushes HEAD only to that authorized branch, so
// the adapter can only learn the pushed head by resolving the temp ref on
// the remote, exactly as in production. The fake also runs the real
// Runner placement + adapter-selection contract at submit: advertised
// nodes carry only `read`/`write` capabilities (as the production node
// service enrolls), a job is claimable only when its host placement
// matches the node's (absent placement defaults to vps; tailnet
// Mac nodes additionally require the remote opt-in), and the node's
// launch adapter is selected from `job.clientId` when it names a launch
// runtime (`claude`/`codex`/`cursor`/`muse`), otherwise the node default
// (`claude`). There is NO verification special case: like the real node,
// the fake launches a simulated agent from `job.prompt` and never reads
// verification commands — so a verification job can never produce trusted
// per-command outcomes over this transport (see the fail-closed test).
// The real dispatcher binary and any live service are never used:
// the fake is a short Node script in a temp dir, selected through
// AGENT_DEALER_RUNNER_BIN exactly like a production install would select
// the installed CLI.
//
// Asserted here: stable attempt identity + idempotency across a simulated
// restart (no duplicate submission, cursor resumes without replay), cancel
// forwarding, bounded lost-lease / terminal-failure handling (one submit,
// terminal result, no resubmit loop), unavailable-dispatcher behaviour
// (transient submit retries on the persisted job id, abort-bounded, never a
// local fallback), missing-auth fail-closed, authentication (the fake
// rejects submissions when the grant-reference env is absent, and
// the adapter never forwards ambient secret env to the CLI child), the
// placement matrix (explicit portable coding attempts -> placement
// host:mac; control, role-pinned and local-path work -> no placement;
// unsafe portable inputs rejected before any submission), an
// `unschedulable` submit rejection surfacing Runner's reason exactly once
// (NOT-1414), and that only the fenced temp ref
// `refs/heads/runner/<issue>/<attempt>` is returned for coordinator import.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, before, beforeEach, test } from "node:test";
import { roleCeiling, BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } from "@agent-dealer/shared";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-dispatcher-"));
process.env.AGENT_DEALER_RUNNER_ENABLED = "1";

const { migrate } = await import("../db/index.js");
const { createIssue } = await import("../repository/issues.js");
const { createWorkerSession, getWorkerSession } = await import("../repository/worker-sessions.js");
const {
  DEFAULT_RUNNER_POLL_INTERVAL_MS,
  PORTABLE_RUNNER_CAPABILITIES,
  RUNNER_POLL_INTERVAL_ENV,
  RunnerConfigError,
  RunnerTransientError,
  RunnerUnknownStatusError,
  RunnerUnschedulableError,
  clearSubmittedRunnerJobsForTests,
  createRemoteSpawn,
  getRunnerJobClient,
  portableCodingAttemptFields,
  publishRunnerBasePin,
  readRunnerState,
  resolveRunnerPlacement,
  resolveRunnerPollIntervalMs,
  toRunnerWireJob,
} = await import("./runner-spawn.js");
const { runVerificationCommands } = await import("./verification-runner.js");
const { importRunnerAttemptForCheckout } = await import("../adapters/managed-repo.js");

let BASE_SHA = "a".repeat(40);
/** Commit on a side branch whose tree carries unresolved conflict markers
 * (NOT-1398 conflict-repair / unresolved-marker cases pin their base here). */
let MARKER_SHA = "b".repeat(40);
const OWNER_ID = "owner-dealer-fixture-1";
const GRANT_ID = "grant-dealer-fixture-1";
const GRANT_REFERENCE = "fixture-grant-reference-do-not-log";
const SENTINEL_SECRET = "fixture-ambient-secret-do-not-forward";

const RUNNER_ENV_KEYS = [
  "AGENT_DEALER_RUNNER_BIN",
  "AGENT_DEALER_RUNNER_POLL_INTERVAL_MS",
  "AGENT_DEALER_RUNNER_PORTABLE",
  "AGENT_DEALER_RUNNER_REMOTE_URL",
  "AGENT_RUNNER_OWNER_ID",
  "AGENT_RUNNER_GRANT_ID",
  "AGENT_RUNNER_GRANT_REFERENCE",
  "AGENT_RUNNER_ACCOUNT_ID",
  "AGENT_RUNNER_DISPATCHER",
  "AGENT_RUNNER_LEADERS",
  "META_API_KEY",
] as const;

let savedEnv: Record<string, string | undefined> = {};
let stateDir: string;
let fakeBin: string;
/** Directory holding the stub `claude`/`codex` executables (NOT-1398). */
let stubBin: string;
let scratch: string;
/** Local bare remote standing in for github.com/<repo> in the fixture. */
let remoteGit: string;
/** Clone of the fixture remote used as the attempt cwd (pin pushes). */
let cloneCwd: string;

function gitOut(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
function remoteRefSha(ref: string): string {
  return gitOut(remoteGit, "rev-parse", ref);
}

function readState(): any {
  return JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8"));
}
function writeScripts(scripts: Record<string, string>): void {
  fs.writeFileSync(path.join(stateDir, "scripts.json"), JSON.stringify(scripts));
}
function setDown(down: boolean): void {
  const flag = path.join(stateDir, "DOWN");
  if (down) fs.writeFileSync(flag, "1");
  else fs.rmSync(flag, { force: true });
}

/** The fake `agent-runner` CLI. State lives beside the script. */
function writeFakeCli(): string {
  const script = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const STATE_DIR = ${JSON.stringify(stateDir)};
const REMOTE = ${JSON.stringify(remoteGit)};
const { execFileSync: xe } = require("node:child_process");
function xgit(args, cwd) { return xe("git", args, { cwd, encoding: "utf8" }).trim(); }
function isSha40(v) { return /^[0-9a-f]{40}$/i.test(v || ""); }
// Simulate the Runner node's workspace preparer + fenced push against the
// fixture bare remote: workspace.ref is the exact credential/publish scope
// (a branch checks out that branch; a SHA is a detached checkout with NO
// authorized branch) and workspace.sha pins the checkout.
function nodePrepare(job) {
  const ws = job.workspace || {};
  const dir = fs.mkdtempSync(path.join(STATE_DIR, "node-ws-"));
  const checkout = path.join(dir, "checkout");
  if (isSha40(ws.ref)) {
    xgit(["clone", "-q", REMOTE, checkout]);
    xgit(["checkout", "-q", "--detach", ws.ref], checkout);
  } else {
    xgit(["clone", "-q", "--single-branch", "--branch", ws.ref, REMOTE, checkout]);
  }
  const head = xgit(["rev-parse", "HEAD"], checkout);
  if (ws.sha && head.toLowerCase() !== String(ws.sha).toLowerCase()) throw new Error("workspace_ref_drift: checkout " + head + " != pinned " + ws.sha);
  return { checkout, branch: isSha40(ws.ref) ? null : ws.ref, head };
}
function nodePush(prep) {
  if (!prep.branch) throw new Error("workspace_push_denied: detached workspace has no authorized branch");
  xgit(["push", "-q", "origin", "HEAD:refs/heads/" + prep.branch], prep.checkout);
}
// NOT-1398: the node ALSO runs the real stub agent executable for
// "agent:<case>" scripts (claude/codex on PATH, native stream-json) and
// decodes its records the way the production adapter does: assistant /
// agent_message text and successful result text become log events, error
// records and a nonzero exit become a failed terminal with the agent's
// stderr tail, and records wrapped one level deep ({record} / {data})
// are unwrapped first. A committed HEAD ahead of the checkout pin is
// fenced-pushed; an unchanged HEAD publishes nothing new (the exported
// base pin stays). Readonly jobs never push. Argv mirrors the production
// runner adapter tables (claude edit: acceptEdits + write built-ins;
// claude readonly: dontAsk + read-only tools with Edit disallowed;
// codex: exec --json with the mode sandbox), and a Meta-served claude
// model gets the node-local Meta profile (base URL + node key in env,
// isolated CLAUDE_CONFIG_DIR, no operator Anthropic key).
const CLAUDE_EDIT_TOOLS = "Read,Write,Edit,Glob,Grep,Bash,Skill";
const CLAUDE_READONLY_BUILTINS = "Read,Glob,Grep,Skill,Bash";
const CLAUDE_DECK_READ = ["bind_workspace", "get_playbook", "get_bound_deck", "list_service_tools", "get_session_context"].map((t) => "mcp__agent-deck__" + t).join(",");
function agentArgv(runtime, job, prep) {
  if (runtime === "codex") {
    const a = ["exec", "--json", "--skip-git-repo-check"];
    if (job.model) a.push("--model", job.model);
    a.push("--sandbox", job.mode === "edit" ? "workspace-write" : "read-only", "-C", prep.checkout, "-");
    return a;
  }
  const a = ["--print", "--output-format", "stream-json", "--verbose"];
  if (job.model) a.push("--model", job.model);
  if (job.mode === "readonly") {
    a.push("--permission-mode", "dontAsk", "--tools", CLAUDE_READONLY_BUILTINS, "--allowedTools", "Read,Glob,Grep,Skill,Bash(git status:*)", "--disallowedTools", "Edit,Write,NotebookEdit,mcp__agent-deck__call_service_tool");
  } else {
    a.push("--permission-mode", "acceptEdits", "--tools", CLAUDE_EDIT_TOOLS, "--allowedTools", CLAUDE_EDIT_TOOLS + "," + CLAUDE_DECK_READ);
  }
  return a;
}
function agentEnv(runtime, job, prep, caseName) {
  const env = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: process.env.HOME || "/tmp",
    STUB_CASE: caseName,
    AGENT_RUNNER_STUB_JOB_ID: job.id,
    STUB_OBSERVED_PATH: path.join(STATE_DIR, "observed", String(job.id).replace(/[^A-Za-z0-9_-]/g, "_") + ".json"),
  };
  if (runtime === "claude" && /^muse-ember-/.test(job.model || "")) {
    // Node-local Meta credential: simulated here because the fake CLI
    // process IS the node; Dealer never forwards META_API_KEY to it.
    env.ANTHROPIC_BASE_URL = "https://api.meta.ai";
    env.ANTHROPIC_AUTH_TOKEN = "fixture-meta-key-node-local";
    env.CLAUDE_CONFIG_DIR = path.join(path.dirname(prep.checkout), ".claude-meta");
  }
  return env;
}
function unwrapRecord(rec) {
  if (rec && typeof rec === "object") {
    if (rec.record && typeof rec.record === "object") return rec.record;
    if (rec.data && typeof rec.data === "object" && (rec.data.type || rec.data.item || rec.data.message)) return rec.data;
  }
  return rec;
}
function decodeAgentStdout(stdout) {
  const texts = [];
  let errorText = null;
  for (const line of String(stdout || "").split("\\n")) {
    if (!line.trim()) continue;
    let rec;
    try { rec = unwrapRecord(JSON.parse(line)); } catch { texts.push(line + "\\n"); continue; }
    if (rec.type === "assistant") {
      const content = rec.message && rec.message.content;
      if (Array.isArray(content)) for (const b of content) { if (b && b.type === "text" && typeof b.text === "string" && b.text) texts.push(b.text.endsWith("\\n") ? b.text : b.text + "\\n"); }
    } else if (rec.type === "result") {
      if (rec.is_error || rec.subtype !== "success") errorText = String(rec.result || rec.subtype || "agent error");
      else if (typeof rec.result === "string" && rec.result) texts.push(rec.result.endsWith("\\n") ? rec.result : rec.result + "\\n");
    } else if (rec.type === "item.completed" && rec.item && rec.item.type === "agent_message" && typeof rec.item.text === "string") {
      texts.push(rec.item.text.endsWith("\\n") ? rec.item.text : rec.item.text + "\\n");
    } else if (rec.type === "turn.failed") {
      errorText = String(rec.error && rec.error.message || "turn failed");
    }
  }
  return { texts, errorText };
}
function agentEvents(job, caseName, adapterRuntime, queued, running, mk) {
  let prep;
  try { prep = nodePrepare(job); } catch (e) { return [queued, running, mk(3, "terminal", { status: "failed", reason: String(e && e.message || e), exitCode: 1 })]; }
  const stub = adapterRuntime === "codex" ? "codex" : "claude";
  if (caseName === "e2big") {
    try {
      xe(stub, Array.from({ length: 2000 }, () => "y".repeat(2000)), { encoding: "utf8", cwd: prep.checkout, env: agentEnv(adapterRuntime, job, prep, caseName) });
      return [queued, running, mk(3, "terminal", { status: "failed", reason: "agent spawn unexpectedly succeeded", exitCode: 1 })];
    } catch (e) {
      return [queued, running, mk(3, "terminal", { status: "failed", reason: "agent spawn failed: " + (e.code || e.message), exitCode: 1 })];
    }
  }
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    stdout = xe(stub, agentArgv(adapterRuntime, job, prep), { cwd: prep.checkout, env: agentEnv(adapterRuntime, job, prep, caseName), input: job.prompt || "", encoding: "utf8", timeout: 20000 });
  } catch (e) {
    if (e.code === "E2BIG" || e.code === "ENOMEM") return [queued, running, mk(3, "terminal", { status: "failed", reason: "agent spawn failed: " + e.code, exitCode: 1 })];
    exitCode = typeof e.status === "number" ? e.status : 1;
    stdout = String(e.stdout || "");
    stderr = String(e.stderr || "");
  }
  const decoded = decodeAgentStdout(stdout);
  const ev = [queued, running];
  let seq = 3;
  for (const t of decoded.texts) ev.push(mk(seq++, "log", { stream: "stdout", text: t }));
  if (stderr) ev.push(mk(seq++, "log", { stream: "stderr", text: stderr }));
  if (exitCode !== 0) {
    const detail = String(stderr || decoded.errorText || "").split("\\n").filter(Boolean)[0] || "no output";
    ev.push(mk(seq++, "terminal", { status: "failed", reason: "agent exited " + exitCode + ": " + detail, exitCode, failure: { stderrTail: detail } }));
    return ev;
  }
  if (job.mode === "edit") {
    let head;
    try { head = xgit(["rev-parse", "HEAD"], prep.checkout); } catch (e) { ev.push(mk(seq++, "terminal", { status: "failed", reason: String(e && e.message || e), exitCode: 1 })); return ev; }
    if (head.toLowerCase() !== prep.head.toLowerCase()) {
      try { nodePush(prep); } catch (e) { ev.push(mk(seq++, "terminal", { status: "failed", reason: String(e && e.message || e), exitCode: 1 })); return ev; }
    }
  }
  ev.push(mk(seq, "terminal", { status: "completed", exitCode: 0 }));
  return ev;
}
// Advertised fleet, mirroring the production node service enrolment plus
// the NOT-1400 live capability contract: capabilities read+write only, the
// Mac nodes are tailnet nodes, and each node advertises the launch clients
// and models it can actually run (models: [null] = CLI default only).
// node-mac-1 has no Meta credentials, so it can run supported (default
// model) work but never an Ember-pinned job; node-mac-meta can. The VPS
// node advertises Ember too, but its host label keeps it out of host:mac
// placement. A test may drop a fleet.json beside the fake to simulate a
// live capability refresh (same nodes, new advertisements) with no Dealer
// config change.
const FLEET_NODES = [
  { nodeId: "node-mac-1", capabilities: ["read", "write"], labels: { host: "mac" }, tailnet: true, clients: ["claude", "codex", "cursor", "muse"], models: [null] },
  { nodeId: "node-mac-meta", capabilities: ["read", "write"], labels: { host: "mac" }, tailnet: true, clients: ["claude", "codex", "cursor", "muse"], models: [null, "muse-ember-1.1"] },
  { nodeId: "node-vps-1", capabilities: ["read", "write"], labels: { host: "vps" }, tailnet: false, clients: ["claude", "codex", "cursor", "muse"], models: [null, "muse-ember-1.1", "gpt-5.6-sol"] },
];
function fleetNodes() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(STATE_DIR, "fleet.json"), "utf8"));
    if (Array.isArray(raw) && raw.length) return raw;
  } catch { /* default fleet */ }
  return FLEET_NODES;
}
const LAUNCH_RUNTIMES = ["claude", "codex", "cursor", "muse"];
// Runner placement evaluator (jobs.js claim): a node may claim a job only
// when it advertises every requested capability AND the job's launch
// client + model (NOT-1400 live capabilities; an absent job model is the
// CLI default, advertised as null); tailnet nodes also require the remote
// opt-in and an exact effective-label match (job labels over the
// host:vps default) — explicit host labels are never broadened, so a
// model-capable VPS node never claims a host:mac job. Returns the claiming
// node id or null.
function evaluatePlacement(job) {
  // v2 (NOT-1414): placement is the only routing label; capabilities ride
  // no longer (every fixture node advertises read/write). The effective
  // host defaults to vps when placement is absent — explicit host labels
  // are never broadened.
  const jobHost = job.placement && job.placement.host ? job.placement.host : "vps";
  const jobModel = job.model === undefined ? null : job.model;
  for (const node of fleetNodes()) {
    if (node.clients && !node.clients.includes(job.clientId)) continue;
    if (node.models && !node.models.includes(jobModel)) continue;
    if (node.tailnet && !(job.placement && job.placement.remote === true)) continue;
    if (node.labels.host !== jobHost) continue;
    return node.nodeId;
  }
  return null;
}
// Node adapter selection (service.js): the launch runtime named by
// job.clientId wins; anything else falls back to the node default.
function adapterRuntimeFor(job) { return LAUNCH_RUNTIMES.includes(job.clientId) ? job.clientId : "claude"; }
const REQUIRED_JOB_FIELDS = ["contractVersion","id","clientId","prompt","mode","deckId","workspace"];
const V2_JOB_FIELDS = new Set([...REQUIRED_JOB_FIELDS, "model", "effort", "wakeTarget", "result", "placement", "outboxReturn", "resumeSessionId", "audit"]);
function load(name, fallback) { try { return JSON.parse(fs.readFileSync(path.join(STATE_DIR, name), "utf8")); } catch { return fallback; } }
function save(state) { fs.writeFileSync(path.join(STATE_DIR, "state.json"), JSON.stringify(state, null, 2)); }
function fail(code, message) { process.stderr.write(JSON.stringify({ error: { code, message } }) + "\\n"); process.exit(1); }
function encodeCursor(jobId, afterSeq) { return "v1." + Buffer.from(JSON.stringify({ jobId, afterSeq }), "utf8").toString("base64url"); }
function decodeCursor(encoded) { const body = String(encoded).split(".").slice(1).join("."); return JSON.parse(Buffer.from(body, "base64url").toString("utf8")); }
function snapshot(jobId, run, visible) {
  const events = visible ?? run.events;
  const last = events[events.length - 1];
  let status = run.status;
  let reason = null;
  if (!status) {
    for (const e of events) { if (e.kind === "status" || e.kind === "terminal") { status = e.payload.status === "completed" ? "completed" : e.payload.status; reason = e.payload.reason ?? null; } }
  }
  return { contractVersion: "1.0.0", jobId, status: status ?? "queued", reason: status === "queued" ? (reason ?? "awaiting-capacity") : reason, seq: last ? last.seq : 1, ts: last ? last.ts : 1700000000000, cursor: encodeCursor(jobId, last ? last.seq : 0) };
}
function eventsFor(job, script, placedNodeId, adapterRuntime) {
  const mk = (seq, kind, payload) => ({ contractVersion: "1.0.0", eventId: "evt-" + job.id + "-" + seq, jobId: job.id, attemptId: "attempt-fixture-1", nodeId: "node-fixture-1", seq, ts: 1700000000000 + seq * 1000, fencingToken: 1, kind, payload });
  const queued = mk(1, "status", { status: "queued", reason: String(script).startsWith("agent:capped") ? "runner-capacity-cap" : "awaiting-capacity" });
  const running = mk(2, "status", { status: "running" });
  // Unclaimable placement: the job stays queued forever (no node ran it).
  if (!placedNodeId) return [queued];
  // Real terminal contract: status/reason/exitCode ONLY. No headSha, no ref.
  if (script === "lost") return [queued, running, mk(3, "terminal", { status: "lost", reason: "node heartbeat expired" })];
  if (script === "failed") {
    // NOT-1390: a failing edit node may already have fenced-pushed committed
    // WIP before the failure — publish like the completed edit path, then
    // report the terminal failure (still no head/ref on the wire).
    if (job.mode === "edit") {
      try {
        const prep = nodePrepare(job);
        fs.writeFileSync(path.join(prep.checkout, "runner-output.txt"), job.id + "\\n");
        xgit(["add", "."], prep.checkout);
        xgit(["-c", "user.email=node@fixture", "-c", "user.name=Node", "commit", "-q", "-m", "runner attempt"], prep.checkout);
        nodePush(prep);
      } catch {}
    }
    return [queued, running, mk(3, "log", { stream: "stdout", text: "boom\\n" }), mk(4, "terminal", { status: "failed", reason: "handler exited 1", exitCode: 1, failure: { stderrTail: "bad model" } })];
  }
  // NOT-1398: "agent:<case>" runs the real stub agent on PATH through the
  // node simulator above instead of the canned edit simulation below.
  if (String(script).startsWith("agent:")) return agentEvents(job, String(script).slice("agent:".length), adapterRuntime, queued, running, mk);
  // No verification special case: the node launches an agent from
  // job.prompt (simulated here) and never executes verification commands.
  if (job.mode === "edit") {
    let prep;
    try { prep = nodePrepare(job); } catch (e) { return [queued, running, mk(3, "terminal", { status: "failed", reason: String(e && e.message || e), exitCode: 1 })]; }
    fs.writeFileSync(path.join(prep.checkout, "runner-output.txt"), job.id + "\\n");
    xgit(["add", "."], prep.checkout);
    xgit(["-c", "user.email=node@fixture", "-c", "user.name=Node", "commit", "-q", "-m", "runner attempt"], prep.checkout);
    const ev = [queued, running, mk(3, "log", { stream: "stdout", text: adapterRuntime === "claude" ? "hello from runner" : "hello from runner (" + adapterRuntime + ")\\n" }), mk(4, "log", { stream: "stdout", text: "second chunk\\n" })];
    try { nodePush(prep); } catch (e) { ev.push(mk(5, "terminal", { status: "failed", reason: String(e && e.message || e), exitCode: 1 })); return ev; }
    ev.push(mk(5, "terminal", { status: "completed", exitCode: 0 }));
    return ev;
  }
  // readonly (reviewer): detached/pinned checkout, publishes nothing.
  try { nodePrepare(job); } catch (e) { return [queued, running, mk(3, "terminal", { status: "failed", reason: String(e && e.message || e), exitCode: 1 })]; }
  return [queued, running, mk(3, "log", { stream: "stdout", text: "reviewed\\n" }), mk(4, "terminal", { status: "completed", exitCode: 0 })];
}
const state = load("state.json", { runs: {}, calls: [] });
const argv = process.argv.slice(2);
state.calls.push({ argv, envKeys: Object.keys(process.env).sort(), hasGrantReference: typeof process.env.AGENT_RUNNER_GRANT_REFERENCE === "string" && process.env.AGENT_RUNNER_GRANT_REFERENCE.length > 0 });
save(state);
if (fs.existsSync(path.join(STATE_DIR, "DOWN"))) fail("transport_error", "transport request failed");
const command = argv[0];
if (command === "submit") {
  const jobFlag = argv.indexOf("--job");
  const jobPath = jobFlag >= 0 ? argv[jobFlag + 1] : undefined;
  const job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
  for (const field of REQUIRED_JOB_FIELDS) { if (!(field in job)) fail("invalid_job", "job missing field " + field); }
  for (const field of Object.keys(job)) { if (!V2_JOB_FIELDS.has(field)) fail("invalid_job", "unknown top-level job field: " + field); }
  if (job.contractVersion !== "2.0.0") fail("invalid_job", "contractVersion must be 2.0.0");
  // Runner's published v2 job contract: an optional top-level
  // model must be a non-empty string when present. null is "present".
  if (job.model !== undefined && (typeof job.model !== "string" || job.model.length === 0)) fail("invalid_job", "model must be a non-empty string when present");
  // Same contract for effort: whenever present it must be a non-empty
  // string; null/blank is invalid_job, so an unset effort must be omitted.
  if (job.effort !== undefined && (typeof job.effort !== "string" || !job.effort.trim())) fail("invalid_job", "effort must be a non-empty string when present");
  if (!process.env.AGENT_RUNNER_GRANT_REFERENCE) fail("owner_unauthorized", "owner authentication failed");
  // NOT-1398: the grant is bound to exactly one deck (the fixture deck);
  // a job naming any other deck is refused at the submit door, like the
  // production grant's deck binding.
  if (job.deckId !== "deck-fixture-1") fail("owner_unauthorized", "deck " + job.deckId + " is not bound to this grant");
  const scripts = load("scripts.json", {});
  const script = scripts[job.id] ?? scripts.default ?? "success";
  if (script === "unschedulable") {
    state.unschedulableSubmits = (state.unschedulableSubmits ?? 0) + 1;
    save(state);
    fail("unschedulable", "no node can run " + job.clientId + " with model " + (job.model ?? "default"));
  }
  const placedNodeId = evaluatePlacement(job);
  const adapterRuntime = adapterRuntimeFor(job);
  let run = Object.values(state.runs).find((r) => r.job.id === job.id);
  if (!run) {
    run = { job, script, placedNodeId, adapterRuntime, events: eventsFor(job, script, placedNodeId, adapterRuntime), calls: 0 };
    state.runs[job.id] = run;
  }
  run.calls += 1;
  run.submitAttempts = (run.submitAttempts ?? 0) + 1;
  run.cancelled = run.cancelled ?? false;
  save(state);
  const snap = snapshot(job.id, run.cancelled ? { ...run, status: "canceled" } : run);
  process.stdout.write(JSON.stringify({ jobId: job.id, runId: job.id, status: "queued", reason: "awaiting-capacity", seq: 1, cursor: encodeCursor(job.id, 0), wakeTarget: job.wakeTarget }) + "\\n");
} else if (command === "status") {
  const jobId = argv[1];
  const run = state.runs[jobId];
  if (!run) fail("job_not_found", "job not found");
  if (!process.env.AGENT_RUNNER_GRANT_REFERENCE) fail("owner_unauthorized", "owner authentication failed");
  const cursorFlag = argv.indexOf("--cursor");
  let afterSeq = 0;
  if (cursorFlag >= 0) { const decoded = decodeCursor(argv[cursorFlag + 1]); if (decoded.jobId !== jobId) fail("invalid_job", "cursor job mismatch"); afterSeq = decoded.afterSeq; }
  // "staged" scripts reveal events progressively across status polls, so
  // restart/cancel interleavings are deterministic.
  let visible = run.events;
  // NOT-1398 cap/reset: a capped job stays queued (capacity reason) for
  // the first polls, then the cap resets and the full stream appears.
  if (String(run.script).startsWith("agent:capped")) {
    run.capPolls = (run.capPolls ?? 0) + 1;
    if (run.capPolls <= 2) {
      run.sawCap = true;
      visible = run.events.filter((e) => e.seq <= 1);
    }
    save(state);
  }
  if (run.script === "staged") {
    run.polls = (run.polls ?? 0) + 1;
    const cap = [2, 4, 5][Math.min(run.polls - 1, 2)];
    visible = run.events.filter((e) => e.seq <= cap);
    save(state);
  }
  const events = visible.filter((e) => e.seq > afterSeq);
  const snap = snapshot(jobId, run.cancelled ? { ...run, status: "canceled" } : (!run.cancelled && run.script === "staged" ? { ...run, status: undefined } : run), visible);
  const body = cursorFlag >= 0 ? { ...snap, events, cursor: encodeCursor(jobId, events.length ? events[events.length - 1].seq : afterSeq) } : snap;
  process.stdout.write(JSON.stringify(body) + "\\n");
} else if (command === "cancel") {
  const jobId = argv[1];
  const run = state.runs[jobId];
  if (!run) fail("job_not_found", "job not found");
  if (!process.env.AGENT_RUNNER_GRANT_REFERENCE) fail("owner_unauthorized", "owner authentication failed");
  run.cancelled = true;
  run.cancelCalls = (run.cancelCalls ?? 0) + 1;
  save(state);
  const snap = snapshot(jobId, { ...run, status: "canceled" });
  process.stdout.write(JSON.stringify({ jobId, runId: jobId, status: "canceled", reason: null, seq: snap.seq, cursor: snap.cursor }) + "\\n");
} else {
  fail("unsupported_type", "unknown command " + command);
}
`;
  fakeBin = path.join(stateDir, "agent-runner-fake");
  fs.writeFileSync(fakeBin, script, { mode: 0o755 });
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ runs: {}, calls: [] }));
  return fakeBin;
}

/**
 * NOT-1398: stub `claude`/`codex` executables placed on PATH for the real
 * node simulator in the fake dispatcher. Each stub reads its prompt from
 * stdin, snapshots its argv + selected env to STUB_OBSERVED_PATH (the
 * node harness's own scratch — never the repo), performs the case's edit
 * or failure inside the node-prepared checkout, and emits the runtime's
 * NATIVE stream-json records on stdout:
 *   claude: system/assistant{message.content[]}/result records
 *   codex:  thread.started/item.completed{agent_message}/turn.completed
 * The `wrapped` case wraps every record one level deep ({record:…} for
 * claude, {data:…} for codex) so the node decoder's unwrap path is the
 * only way the text can reach Dealer's transcript.
 */
function writeStubAgents(): void {
  stubBin = path.join(stateDir, "stub-bin");
  fs.mkdirSync(stubBin, { recursive: true });
  const script = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const CASE = process.env.STUB_CASE || "commit";
const JOB_ID = process.env.AGENT_RUNNER_STUB_JOB_ID || "unknown";
const isCodex = process.argv[2] === "exec";
const WRAPPED = CASE === "wrapped";
try { fs.readFileSync(0, "utf8"); } catch { /* prompt is data; stubs ignore its shape */ }
try {
  const p = process.env.STUB_OBSERVED_PATH;
  if (p) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({
      argv: process.argv.slice(2),
      anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL || null,
      hasAnthropicApiKey: Boolean(process.env.ANTHROPIC_API_KEY),
      hasAuthToken: Boolean(process.env.ANTHROPIC_AUTH_TOKEN),
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || null,
    }));
  }
} catch { /* observation is fixture plumbing, never the behaviour under test */ }
function emit(obj) {
  const wrapped = WRAPPED ? (isCodex ? { data: obj } : { record: obj }) : obj;
  process.stdout.write(JSON.stringify(wrapped) + "\\n");
}
function emitText(text) {
  if (isCodex) emit({ type: "item.completed", item: { type: "agent_message", text } });
  else emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
}
function succeed(finalText) {
  if (isCodex) emit({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } });
  else emit({ type: "result", subtype: "success", is_error: false, result: finalText, session_id: "stub-session-1" });
}
function git(args) {
  return execFileSync("git", ["-c", "user.email=stub@fixture", "-c", "user.name=Stub", ...args], { cwd: process.cwd(), encoding: "utf8" });
}
function commitAll(message) { git(["add", "-A"]); git(["commit", "-q", "-m", message]); }
function write(name, text) { fs.writeFileSync(path.join(process.cwd(), name), text); }
if (isCodex) emit({ type: "thread.started", thread_id: "stub-thread-1" });
else emit({ type: "system", subtype: "init", session_id: "stub-session-1" });
const behaviour = CASE.startsWith("capped") ? "commit" : CASE;
switch (behaviour) {
  case "commit":
  case "wrapped":
    write("runner-output.txt", JOB_ID + "\\n");
    commitAll("stub commit");
    emitText("stub work done\\n");
    succeed("stub work done\\n");
    break;
  case "no-commit":
    emitText("no changes made\\n");
    succeed("no changes made\\n");
    break;
  case "test-command":
    execFileSync("sh", ["-c", "test -f README.md && grep -q hello README.md"], { cwd: process.cwd() });
    write("test-result.txt", "passed\\n");
    commitAll("stub test command");
    emitText("test-command passed\\n");
    succeed("test-command passed\\n");
    break;
  case "nonzero-exit":
    process.stderr.write("stub model exploded\\n");
    if (isCodex) emit({ type: "turn.failed", error: { message: "stub model exploded" } });
    else emit({ type: "result", subtype: "error_during_execution", is_error: true, result: "stub model exploded", session_id: "stub-session-1" });
    process.exit(3);
    break;
  case "conflict-repair":
    write("conflicted.txt", "resolved line\\n");
    commitAll("resolve markers");
    emitText("markers resolved\\n");
    succeed("markers resolved\\n");
    break;
  case "conflict-unresolved":
    write("conflicted.txt", "still unresolved\\n<<<<<<< HEAD\\nours\\n=======\\ntheirs\\n>>>>>>> other\\n");
    commitAll("still conflicted");
    emitText("left markers in place\\n");
    succeed("left markers in place\\n");
    break;
  case "meta-profile":
    write("stub-observed.json", JSON.stringify({ case: CASE }) + "\\n");
    commitAll("stub meta profile");
    emitText("meta profile observed\\n");
    succeed("meta profile observed\\n");
    break;
  case "reviewer-verdict": {
    const verdict = "VERDICT: approve\\nNo blocking issues at the pinned head.\\n";
    emitText(verdict);
    succeed(verdict);
    break;
  }
  case "git-permission": {
    const objects = path.join(process.cwd(), ".git", "objects");
    execFileSync("chmod", ["-R", "a-w", objects]);
    let failure = "";
    try {
      write("perm-output.txt", JOB_ID + "\\n");
      git(["add", "-A"]);
      git(["commit", "-q", "-m", "must fail"]);
    } catch (e) {
      failure = String((e.stderr && e.stderr.toString()) || e.message || e);
    } finally {
      try { execFileSync("chmod", ["-R", "u+w", objects]); } catch { /* best effort */ }
    }
    emitText("attempting commit\\n");
    process.stderr.write("git commit failed: " + failure.trim() + "\\n");
    process.exit(1);
    break;
  }
  default:
    process.stderr.write("unknown STUB_CASE " + CASE + "\\n");
    process.exit(2);
}
`;
  for (const name of ["claude", "codex"]) {
    fs.writeFileSync(path.join(stubBin, name), script, { mode: 0o755 });
  }
}

before(() => {
  migrate();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-dispatcher-case-"));
  stateDir = path.join(scratch, "fake-dispatcher");
  fs.mkdirSync(stateDir, { recursive: true });
  // Fixture bare remote with one seed commit on main; BASE_SHA is that real
  // commit (the adapter pins temp refs to it and the fake node clones it).
  remoteGit = path.join(stateDir, "remote.git");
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
  BASE_SHA = gitOut(seed, "rev-parse", "HEAD");
  // Side branch pinning a tree that still carries conflict markers: the
  // NOT-1398 repair case resolves them, the unresolved case re-commits
  // them, and the coordinator import must tell the two apart.
  gitOut(seed, "checkout", "-q", "-b", "marker-base");
  fs.writeFileSync(path.join(seed, "conflicted.txt"), "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n");
  gitOut(seed, "add", ".");
  gitOut(seed, "commit", "-q", "-m", "marked merge");
  gitOut(seed, "push", "-q", "origin", "marker-base");
  MARKER_SHA = gitOut(seed, "rev-parse", "HEAD");
  gitOut(seed, "checkout", "-q", "main");
  cloneCwd = path.join(scratch, "attempt-clone");
  execFileSync("git", ["clone", "-q", remoteGit, cloneCwd]);
  writeFakeCli();
  writeStubAgents();
});

beforeEach(() => {
  savedEnv = Object.fromEntries(RUNNER_ENV_KEYS.map((k) => [k, process.env[k]]));
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ runs: {}, calls: [] }));
  fs.rmSync(path.join(stateDir, "fleet.json"), { force: true });
  writeScripts({});
  setDown(false);
  process.env.AGENT_DEALER_RUNNER_BIN = fakeBin;
  delete process.env.AGENT_DEALER_RUNNER_POLL_INTERVAL_MS;
  process.env.AGENT_DEALER_RUNNER_REMOTE_URL = remoteGit;
  delete process.env.AGENT_DEALER_RUNNER_PORTABLE;
  process.env.AGENT_RUNNER_OWNER_ID = OWNER_ID;
  process.env.AGENT_RUNNER_GRANT_ID = GRANT_ID;
  process.env.AGENT_RUNNER_GRANT_REFERENCE = GRANT_REFERENCE;
  process.env.AGENT_RUNNER_DISPATCHER = "127.0.0.1:2210";
  delete process.env.AGENT_RUNNER_ACCOUNT_ID;
  delete process.env.AGENT_RUNNER_LEADERS;
  process.env.META_API_KEY = SENTINEL_SECRET;
});

afterEach(() => {
  for (const key of RUNNER_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function attemptSession(role: "developer" | "reviewer" | "operator" = "developer") {
  const issue = createIssue({
    title: "Runner dispatcher fixture",
    acceptanceCriteria: "Production adapter submits to the fake dispatcher",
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
    // Worker-session rows carry developer/reviewer only; operator attempts
    // ride developer sessions with spawn role "operator" (developer-effect).
    role: role === "reviewer" ? "reviewer" : "developer",
    round: 1,
    agentId: role === "reviewer" ? BUILTIN_AGENT_CURSOR_ID : BUILTIN_AGENT_CLAUDE_ID,
    runtime: null,
  });
  return { issue, session };
}

function spawnInputFor(
  sessionId: string,
  issueId: string,
  extra: Record<string, unknown> = {}
): any {
  const dir = fs.mkdtempSync(path.join(scratch, "attempt-"));
  return {
    sessionId,
    runtime: "claude_code",
    policy: roleCeiling("developer"),
    model: null,
    prompt: "Implement the fixture change. $(touch pwned) `touch pwned2` ; rm -rf /\n",
    cwd: cloneCwd,
    timeoutMs: 5000,
    deckId: "deck-fixture-1",
    deckGrantProfile: "edit",
    role: "developer",
    issueId,
    repo: "github.com/acme/app",
    baseSha: BASE_SHA,
    realBranch: "issue/fixture-branch",
    logPath: path.join(dir, "worker.ndjson"),
    ...extra,
  };
}

/** Production adapter spawn with the production base-pin publish (as
 * `developerSpawnDispatcher` wires it for the CLI client): the base SHA is
 * exported to the fenced temp ref before submission so the node's
 * authorized-branch checkout can clone it. */
function remoteSpawn(opts: Record<string, unknown> = {}) {
  // Bounded poll budget: an unclaimable job (queued forever) must fail the
  // test, not hang the suite. Tests that drive sleeps by hand override it.
  let polls = 0;
  return createRemoteSpawn(getRunnerJobClient(), {
    pollIntervalMs: 1,
    pollSleep: async () => {
      polls += 1;
      if (polls > 2000) throw new Error("poll budget exceeded (job never claimed?)");
    },
    publishBasePin: (job: any) => publishRunnerBasePin(job, cloneCwd),
    ...opts,
  } as any);
}

test("submit, cursor poll and success drive the production adapter with stable identity", async () => {
  const { issue, session } = attemptSession();
  const input = spawnInputFor(session.id, issue.id);
  const result = await remoteSpawn()(input);

  assert.equal(result.exitCode, 0);
  assert.equal(result.runner?.jobId, `dealer:${session.id}`);
  assert.equal(result.runner?.ref, `refs/heads/runner/${issue.id}/${session.id}`);
  assert.equal(result.runner?.headSha, remoteRefSha(`refs/heads/runner/${issue.id}/${session.id}`));
  assert.notEqual(result.runner?.headSha, BASE_SHA, "the fake node's fenced push advanced the temp ref past the base");
  assert.equal(result.runner?.baseSha, BASE_SHA);
  assert.match(result.transcript, /hello from runner\nsecond chunk\n/);

  const state = readState();
  const run = state.runs[`dealer:${session.id}`];
  assert.ok(run, "fake dispatcher received the job");
  assert.equal(run.submitAttempts, 1);
  const wire = run.job;
  assert.equal(wire.contractVersion, "2.0.0", "NOT-1414: the wire job is contract v2");
  assert.equal(wire.id, `dealer:${session.id}`);
  for (const field of ["idempotencyKey", "owner", "grantId", "accountId", "profileId", "requiredScopes", "constraints", "dealerJob"]) {
    assert.equal(field in wire, false, `v2 wire job carries no retired v1 field ${field}`);
  }
  assert.equal(wire.mode, "edit");
  // The node selects its launch adapter from clientId: a Claude attempt
  // must name the claude launch runtime there, not a Dealer catch-all.
  assert.equal(wire.clientId, "claude");
  assert.equal(run.adapterRuntime, "claude", "fake node selected the claude adapter from clientId");
  // NOT-1389: the wire job carries the attempt's real deck (never a
  // hard-coded fallback) and a top-level effort field.
  assert.equal(wire.deckId, "deck-fixture-1");
  assert.equal("effort" in wire, false, "unset effort is omitted from the wire job (agent-runner rejects effort:null)");
  assert.equal(run.placedNodeId, "node-vps-1", "placement evaluator claimed the job on the VPS node");
  assert.equal(wire.workspace.repository, "acme/app");
  // Real workspace contract: ref is the credential/publish scope (the temp
  // branch the node may push to); sha pins the checkout. Never both=base SHA.
  assert.equal(wire.workspace.ref, `runner/${issue.id}/${session.id}`);
  assert.equal(wire.workspace.sha, BASE_SHA);
  // NOT-1414: audit identity rides the wire; runtime/model/effort/policy
  // no longer have a second copy to disagree with the top-level fields.
  assert.deepEqual(wire.audit, { role: "developer", issueId: issue.id, attemptId: session.id });
  // An agent with no model (Claude Dev: CLI default) sends no top-level
  // model at all; Runner rejects a present-but-null model.
  assert.equal("model" in wire, false, "unset model is omitted, never sent as null");
  assert.equal("effort" in wire, false, "unset effort is omitted, never sent as null");
  // NOT-1392 AC1: the job builder sends no grant or MCP material — the
  // assigned deck rides as wire.deckId only. No Deck grant
  // token/payload, MCP config path, or MCP env ever reaches the wire.
  assert.equal(wire.deckId, "deck-fixture-1", "Runner passes the assigned deck directly");
  for (const key of ["deckGrant", "deckGrantPayload", "mcpConfigPath", "mcpConfig", "mcpEnv", "grantToken"]) {
    assert.equal(key in wire, false, `wire job carries no ${key}`);
    assert.equal(key in wire.audit, false, `audit carries no ${key}`);
  }
  assert.doesNotMatch(JSON.stringify(wire), /x-agent-deck-grant/, "no Deck grant header material on the wire");
  assert.equal(wire.workspace.path, undefined, "no coordinator local path rides the wire job");
  assert.equal("weight" in wire, false);
  assert.equal("placement" in wire, false, "default attempts carry no placement (Runner default host)");
  // Only the fenced temp ref is an authorized publish target in the prompt contract.
  assert.match(wire.prompt, new RegExp(`refs/heads/runner/${issue.id}/${session.id}`));
  assert.match(wire.prompt, /never push/i);
  assert.doesNotMatch(wire.prompt, /HEAD:refs\/heads\/issue\/fixture-branch/);
  // The hostile prompt text arrived verbatim as data (temp job file), never as a shell program.
  assert.ok(wire.prompt.includes("$(touch pwned)"));
  assert.equal(fs.existsSync(path.join(scratch, "pwned")), false);
  assert.equal(fs.existsSync("pwned"), false);

  // Cursor + job identity persisted on the session row.
  const persisted = readRunnerState(session.id);
  assert.equal(persisted?.jobId, `dealer:${session.id}`);
  assert.equal(persisted?.cursor, 5);
  assert.equal(persisted?.state, "succeeded");

  // Auth env forwarded allowlist-only: grant reference present, ambient secret absent.
  const submitCall = state.calls.find((c: any) => c.argv[0] === "submit");
  assert.ok(submitCall.hasGrantReference);
  assert.ok(!submitCall.envKeys.includes("META_API_KEY"), "ambient secrets never reach the CLI child");
  assert.ok(!JSON.stringify(state).includes(SENTINEL_SECRET));
  assert.ok(!JSON.stringify(state).includes(GRANT_REFERENCE), "grant reference value is never recorded by the adapter output");
});

test("an unschedulable submit rejection surfaces Runner's reason once, with no resubmit loop", async () => {
  const { issue, session } = attemptSession();
  writeScripts({ [`dealer:${session.id}`]: "unschedulable" });
  await assert.rejects(
    remoteSpawn()(spawnInputFor(session.id, issue.id)),
    (err: any) =>
      err instanceof RunnerUnschedulableError &&
      err.code === "unschedulable" &&
      /no node can run claude/.test(err.reason),
    "unschedulable surfaces as a typed error carrying Runner's reason"
  );
  const state = readState();
  assert.equal(state.unschedulableSubmits, 1, "exactly one submit — no resubmit loop");
  assert.equal(state.runs[`dealer:${session.id}`], undefined, "the rejected job was never accepted");
});

test("runtime mapping: codex, cursor and muse attempts select their node launch adapter via clientId", async () => {
  const cases: Array<{ runtime: string; launch: string }> = [
    { runtime: "codex_local", launch: "codex" },
    { runtime: "cursor_local", launch: "cursor" },
    { runtime: "muse_code", launch: "muse" },
  ];
  for (const c of cases) {
    const { issue, session } = attemptSession();
    const result = await remoteSpawn()(spawnInputFor(session.id, issue.id, { runtime: c.runtime }));
    assert.equal(result.exitCode, 0, c.runtime);
    const run = readState().runs[`dealer:${session.id}`];
    assert.equal(run.job.clientId, c.launch, `${c.runtime} names launch runtime ${c.launch} in clientId`);
    assert.equal(run.adapterRuntime, c.launch, `node selected the ${c.launch} adapter`);
    assert.equal("dealerJob" in run.job, false, "v2 carries no dealerJob runtime copy");
    assert.equal(run.placedNodeId, "node-vps-1");
  }
  // A pinned model rides the wire as the node's model pin.
  {
    const { issue, session } = attemptSession();
    const result = await remoteSpawn()(spawnInputFor(session.id, issue.id, { runtime: "codex_local", model: "gpt-5.6-sol" }));
    assert.equal(result.exitCode, 0);
    const run = readState().runs[`dealer:${session.id}`];
    assert.equal(run.job.model, "gpt-5.6-sol", "pinned model is the top-level wire model");
    assert.equal(run.job.audit.model, undefined, "model rides only at the top level, never in audit");
  }
  // A frozen-profile effort rides the top-level effort field.
  {
    const { issue, session } = attemptSession();
    const result = await remoteSpawn()(spawnInputFor(session.id, issue.id, { runtime: "codex_local", effort: "medium" }));
    assert.equal(result.exitCode, 0);
    const run = readState().runs[`dealer:${session.id}`];
    assert.equal(run.job.effort, "medium");
  }
  // An unknown runtime fails closed before submission instead of silently
  // falling through to the node default adapter.
  const { issue, session } = attemptSession();
  const before2 = readState().calls.filter((x: any) => x.argv[0] === "submit").length;
  await assert.rejects(
    getRunnerJobClient().submit({
      version: 1, jobId: "dealer:direct-bogus-runtime", issueId: issue.id, attemptId: "direct-bogus-runtime",
      role: "developer", repo: "github.com/acme/app", baseSha: BASE_SHA,
      ref: `refs/heads/runner/${issue.id}/direct-bogus-runtime`, realBranch: null,
      runtime: "bogus_runtime", model: null, effort: null, permissionPolicy: roleCeiling("developer"),
      deckId: "deck-fixture-1", deckCorrelationId: null, deckGrantProfile: "edit", prompt: "direct", timeoutMs: 5000,
    } as any),
    /unsupported runtime/
  );
  assert.equal(readState().calls.filter((x: any) => x.argv[0] === "submit").length, before2, "no submission for an unmappable runtime");
});

test("restart resumes from the persisted cursor without duplicate submission or replay", async () => {
  const { issue, session } = attemptSession();
  writeScripts({ [`dealer:${session.id}`]: "staged" });
  const input = spawnInputFor(session.id, issue.id);
  let sleeps = 0;
  const crashingSpawn = remoteSpawn({
    pollSleep: async () => {
      sleeps += 1;
      if (sleeps >= 2) throw new Error("simulated coordinator restart");
    },
  });
  await assert.rejects(crashingSpawn(input), /simulated coordinator restart/);
  const mid = readRunnerState(session.id);
  assert.equal(mid?.jobId, `dealer:${session.id}`);
  assert.ok((mid?.cursor ?? 0) >= 2, "cursor persisted before the crash");
  // Simulate a real coordinator restart: in-memory adapter state is gone;
  // only the persisted session metadata (job record + cursor) survives.
  clearSubmittedRunnerJobsForTests();

  const resumed = await remoteSpawn()(input);
  assert.equal(resumed.exitCode, 0);
  assert.equal(resumed.runner?.headSha, remoteRefSha(`refs/heads/runner/${issue.id}/${session.id}`));
  const run = readState().runs[`dealer:${session.id}`];
  assert.equal(run.submitAttempts, 1, "restart adopted the persisted job instead of resubmitting");
  // Log chunks appended exactly once across both invocations.
  assert.equal(resumed.transcript, "hello from runner\nsecond chunk\n");
  assert.equal(readRunnerState(session.id)?.cursor, 5);
});

test("restart before dispatcher acceptance resubmits the same deterministic job instead of stranding on job_not_found", async () => {
  const { issue, session: predecessor } = attemptSession();
  const predInput = spawnInputFor(predecessor.id, issue.id);
  const realClient = getRunnerJobClient();
  // Crash *before* the dispatcher is contacted: the job id is persisted
  // (durable-before-dispatch) but the fake dispatcher never accepted a job.
  const crashingClient = {
    submit: async () => {
      throw new Error("simulated coordinator crash before dispatcher acceptance");
    },
    get: (jobId: string, cursor: number) => realClient.get(jobId, cursor),
    cancel: (jobId: string) => realClient.cancel(jobId),
  };
  const crashingSpawn = createRemoteSpawn(crashingClient as any, {
    pollIntervalMs: 1,
    pollSleep: async () => {},
    publishBasePin: (job: any) => publishRunnerBasePin(job, cloneCwd),
  } as any);
  await assert.rejects(crashingSpawn(predInput), /simulated coordinator crash before dispatcher acceptance/);
  assert.equal(readRunnerState(predecessor.id)?.jobId, `dealer:${predecessor.id}`, "job identity persisted before dispatch");
  assert.equal(readState().runs[`dealer:${predecessor.id}`], undefined, "dispatcher never accepted the job before the crash");
  // Restart: in-memory adapter state is gone; only persisted session
  // metadata survives. A cross-session successor adopts the job by id.
  clearSubmittedRunnerJobsForTests();
  const successor = createWorkerSession({
    issueId: issue.id,
    role: "developer",
    round: 2,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: null,
  });
  const resumeInput = spawnInputFor(successor.id, issue.id, {
    prompt: "successor prompt must not replace the submitted job",
    runnerJobId: `dealer:${predecessor.id}`,
    runnerCursor: 0,
    runnerPriorLogPath: predInput.logPath,
  });
  const resumed = await remoteSpawn()(resumeInput);
  assert.equal(resumed.exitCode, 0, "pre-accept restart resubmits instead of stranding on job_not_found");
  assert.equal(resumed.runner?.jobId, `dealer:${predecessor.id}`, "stable attempt identity across the restart");
  assert.equal(resumed.runner?.ref, `refs/heads/runner/${issue.id}/${predecessor.id}`);
  assert.equal(resumed.runner?.headSha, remoteRefSha(`refs/heads/runner/${issue.id}/${predecessor.id}`));
  assert.equal(readState().runs[`dealer:${successor.id}`], undefined, "no fresh-identity submission for the successor");
  const run = readState().runs[`dealer:${predecessor.id}`];
  assert.ok(run, "fake dispatcher received the resubmitted job");
  assert.equal(run.submitAttempts, 1, "exactly one accepted submission, under the original deterministic id");
  assert.ok(run.job.prompt.includes("Implement the fixture change"), "the originally persisted job is resubmitted verbatim");
  assert.ok(!run.job.prompt.includes("successor prompt must not replace"), "successor input does not rewrite the submitted job");
  assert.equal(readRunnerState(successor.id)?.jobId, `dealer:${predecessor.id}`);
});

test("queue time is free, fresh logs renew the idle window and silence cancels once", async (t) => {
  const { issue, session } = attemptSession();
  const jobId = `dealer:${session.id}`;
  const input = spawnInputFor(session.id, issue.id, { timeoutMs: 100 });
  const queued = { jobId, status: "queued" as const, cursor: 0, events: [], queuedAtRunner: null, result: null, error: null };
  let polls = 0;
  let cancels = 0;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const spawn = createRemoteSpawn({
    submit: async () => queued,
    get: async () => {
      polls++;
      if (polls > 5) throw new Error("silence never cancelled");
      if (polls === 1) return queued;
      const events = polls === 3 ? [{ seq: 1, chunk: "progress" }] : [];
      return { ...queued, status: "running", cursor: polls >= 3 ? 1 : 0, events };
    },
    cancel: async () => { cancels++; },
  }, {
    pollSleep: async () => t.mock.timers.tick(polls === 1 ? 5000 : 75),
    publishBasePin: (job) => publishRunnerBasePin(job, cloneCwd),
  });
  const result = await spawn(input);
  assert.equal(polls, 5);
  assert.equal(cancels, 1);
  assert.equal(result.idleTimedOut, true);
  assert.equal(result.timedOut, true);
  // NOT-1390: the only pushed ref here is the stale base pin (publishBasePin
  // exports BASE_SHA pre-submit), so the idle-timeout path resolves to no
  // head — same stale-pin filter as every other unsuccessful terminal.
  assert.equal(result.runner?.headSha, null);
  assert.equal(readRunnerState(session.id)?.state, "timed_out");
});

test("abort forwards cancel to the dispatcher and persists cancelled state", async () => {
  const { issue, session } = attemptSession();
  writeScripts({ [`dealer:${session.id}`]: "staged" });
  const input = spawnInputFor(session.id, issue.id);
  const controller = new AbortController();
  input.signal = controller.signal;
  const spawn = remoteSpawn({
    pollSleep: async () => controller.abort(),
  });
  const result = await spawn(input);
  assert.equal(result.runner?.cancelled, true);
  const run = readState().runs[`dealer:${session.id}`];
  assert.equal(run.cancelCalls, 1);
  assert.equal(readRunnerState(session.id)?.state, "cancelled");
});

test("lost lease and terminal failure are bounded: one submit, terminal result, no resubmit loop", async () => {
  const lost = attemptSession();
  writeScripts({ [`dealer:${lost.session.id}`]: "lost" });
  const lostResult = await remoteSpawn()(
    spawnInputFor(lost.session.id, lost.issue.id)
  );
  assert.equal(lostResult.runner?.nodeId, "node-fixture-1");
  assert.equal(lostResult.exitCode, 1);
  assert.equal(lostResult.runner?.lost, true);
  assert.equal(readState().runs[`dealer:${lost.session.id}`].submitAttempts, 1);

  const failed = attemptSession();
  writeScripts({ [`dealer:${failed.session.id}`]: "failed" });
  const failedResult = await remoteSpawn()(
    spawnInputFor(failed.session.id, failed.issue.id)
  );
  assert.equal(failedResult.runner?.reason, "handler exited 1");
  assert.equal(failedResult.runner?.failure?.stderrTail, "bad model");
  assert.equal(failedResult.exitCode, 1);
  // NOT-1390: the failed edit terminal still resolves the fenced published
  // head (the node pushed before failing) — never the stale base pin.
  assert.equal(failedResult.runner?.headSha, remoteRefSha(`refs/heads/runner/${failed.issue.id}/${failed.session.id}`));
  assert.notEqual(failedResult.runner?.headSha, BASE_SHA);
  assert.equal(readState().runs[`dealer:${failed.session.id}`].submitAttempts, 1);
});

test("unavailable dispatcher: transient submit retry on the persisted job id, abort-bounded, no local fallback", async () => {
  const { issue, session } = attemptSession();
  setDown(true);
  const controller = new AbortController();
  const input = spawnInputFor(session.id, issue.id);
  input.signal = controller.signal;
  let sleeps = 0;
  const spawn = remoteSpawn({
    pollSleep: async () => {
      sleeps += 1;
      if (sleeps >= 3) controller.abort();
    },
  });
  const result = await spawn(input);
  assert.equal(result.runner?.cancelled, true, "outage ends by abort, never by local spawn");
  assert.equal(result.runner?.jobId, `dealer:${session.id}`);
  assert.equal(readRunnerState(session.id)?.jobId, `dealer:${session.id}`, "job identity persisted before dispatch");
  const submitCalls = readState().calls.filter((c: any) => c.argv[0] === "submit");
  assert.ok(submitCalls.length >= 2, "transient submit failures retry the same deterministic job");
  assert.ok(submitCalls.every((c: any) => c.argv[0] === "submit"));

  // Direct adapter surface: transport failures classify as transient.
  await assert.rejects(
    getRunnerJobClient().submit({
      version: 1,
      jobId: "dealer:direct-down",
      issueId: issue.id,
      attemptId: "direct-down",
      role: "developer",
      repo: "github.com/acme/app",
      baseSha: BASE_SHA,
      ref: `refs/heads/runner/${issue.id}/direct-down`,
      realBranch: null,
      runtime: "claude_code",
      model: null,
      effort: null,
      permissionPolicy: roleCeiling("developer"),
      deckId: "deck-fixture-1",
      deckCorrelationId: null,
      deckGrantProfile: "edit",
      prompt: "direct",
      timeoutMs: 5000,
    } as any),
    (err: any) => err instanceof RunnerTransientError
  );
});

test("missing dispatcher auth fails closed before any submission, without logging secrets", async () => {
  delete process.env.AGENT_RUNNER_OWNER_ID;
  const before2 = readState().calls.length;
  await assert.rejects(
    getRunnerJobClient().submit({
      version: 1,
      jobId: "dealer:direct-unauth",
      issueId: "issue-x",
      attemptId: "direct-unauth",
      role: "developer",
      repo: "github.com/acme/app",
      baseSha: BASE_SHA,
      ref: "refs/heads/runner/issue-x/direct-unauth",
      realBranch: null,
      runtime: "claude_code",
      model: null,
      effort: null,
      permissionPolicy: roleCeiling("developer"),
      deckId: "deck-fixture-1",
      deckCorrelationId: null,
      deckGrantProfile: "edit",
      prompt: "direct",
      timeoutMs: 5000,
    } as any),
    (err: any) => err instanceof RunnerConfigError && /AGENT_RUNNER_OWNER_ID/.test(err.message) && !err.message.includes(GRANT_REFERENCE)
  );
  assert.equal(readState().calls.length, before2, "no CLI invocation without configured auth");
});

test("missing grant reference fails closed with runner_auth_not_configured naming the variable, before any submission", async () => {
  const job: any = {
    version: 1, jobId: "dealer:direct-nograntref", issueId: "issue-x", attemptId: "direct-nograntref",
    role: "developer", repo: "github.com/acme/app", baseSha: BASE_SHA,
    ref: "refs/heads/runner/issue-x/direct-nograntref", realBranch: null,
    runtime: "claude_code", model: null, effort: null, permissionPolicy: roleCeiling("developer"),
    deckId: "deck-fixture-1", deckCorrelationId: null, deckGrantProfile: "edit", prompt: "direct", timeoutMs: 5000,
  };
  delete process.env.AGENT_RUNNER_GRANT_REFERENCE;
  let before2 = readState().calls.length;
  await assert.rejects(
    getRunnerJobClient().submit({ ...job }),
    (err: any) => err instanceof RunnerConfigError && err.code === "runner_auth_not_configured" && /AGENT_RUNNER_GRANT_REFERENCE/.test(err.message)
  );
  assert.equal(readState().calls.length, before2, "no CLI invocation without the grant reference");

  // Missing grant id for a non-leader owner is likewise named, not a generic failure.
  process.env.AGENT_RUNNER_GRANT_REFERENCE = GRANT_REFERENCE;
  delete process.env.AGENT_RUNNER_GRANT_ID;
  before2 = readState().calls.length;
  await assert.rejects(
    getRunnerJobClient().submit({ ...job, jobId: "dealer:direct-nograntid" }),
    (err: any) => err instanceof RunnerConfigError && /AGENT_RUNNER_GRANT_ID/.test(err.message)
  );
  assert.equal(readState().calls.length, before2, "no CLI invocation without a grant id");
});

const portableEnv = {
  AGENT_DEALER_RUNNER_PORTABLE: "1",
} as NodeJS.ProcessEnv;
// NOT-1401: the former static inventory must have no effect on placement.
const bogusMacModelsEnv = {
  AGENT_DEALER_RUNNER_PORTABLE: "1",
  AGENT_DEALER_RUNNER_MAC_MODELS: JSON.stringify([
    { nodeId: "node-mac-1", account: "claude_code", model: null },
    { nodeId: "ember-node", account: "claude_code_meta", model: "muse-ember-1.1" },
  ]),
} as NodeJS.ProcessEnv;

test("placement matrix: portable coding attempt matches host:mac; control and local-path work stay host:vps", async () => {
  // Pure resolution matrix. Compatible capabilities are exactly what the
  // production nodes advertise (read/write).
  const base = {
    role: "developer" as const,
    runtime: "claude_code",
    repo: "github.com/acme/app",
    baseSha: BASE_SHA,
    runnerWorkspace: "disposable-repo" as const,
    runnerCapabilities: ["read", "write"],
  };
  assert.equal(resolveRunnerPlacement({ ...base, portable: true }), "host:mac");
  assert.equal(resolveRunnerPlacement({ ...base }), "host:vps");
  assert.equal(resolveRunnerPlacement({ ...base, role: "reviewer" }), "host:vps");
  assert.equal(resolveRunnerPlacement({ ...base, role: "operator" }), "host:vps");
  assert.equal(resolveRunnerPlacement({ ...base, role: "verification" }), "host:vps");
  assert.equal(resolveRunnerPlacement({ ...base, runnerWorkspace: "local-path" }), "host:vps");
  // Portable placement requires the explicit disposable-repo marker: an
  // omitted (null) workspace must not pass on repo/SHA/capabilities alone.
  assert.throws(
    () => resolveRunnerPlacement({ ...base, portable: true, runnerWorkspace: null }),
    /unsafe portable/,
    "missing disposable-repo workspace marker is rejected"
  );

  // Production wire-level: the fields the production portable opt-in
  // supplies drive a real spawn that the fake placement evaluator claims
  // on a Mac node — capabilities are a subset of what that node
  // advertises, labels match, and the remote opt-in is present. No node
  // is pinned by Dealer (NOT-1401): Runner routes by the host label and
  // each node's live client/model capabilities (NOT-1400).
  const portable = attemptSession();
  const portableInput = { checkoutKind: "managed", repo: "github.com/acme/app", baseSha: BASE_SHA, runtime: "claude_code" } as const;
  const fields = portableCodingAttemptFields(portableInput, portableEnv);
  assert.deepEqual(fields, { portable: true, runnerWorkspace: "disposable-repo", runnerCapabilities: ["read", "write"] });
  const portableResult = await remoteSpawn()(
    spawnInputFor(portable.session.id, portable.issue.id, { ...fields })
  );
  assert.equal(portableResult.exitCode, 0);
  assert.equal(portableResult.runner?.headSha, remoteRefSha(`refs/heads/runner/${portable.issue.id}/${portable.session.id}`));
  const portableRun = readState().runs[`dealer:${portable.session.id}`];
  const portableWire = portableRun.job;
  assert.deepEqual(portableWire.placement, { host: "mac", remote: true });
  assert.equal(portableWire.placement.nodeId, undefined, "Dealer sends no static node pin");
  assert.equal("constraints" in portableWire, false, "v2 carries no constraints block");
  assert.equal(portableRun.placedNodeId, "node-mac-1", "the Mac without Meta remains eligible for supported (default-model) work");
  assert.equal(portableRun.adapterRuntime, "claude");

  // Ember work routes to the capable Mac (node-mac-meta), never to the
  // Mac without Meta credentials and never broadened onto the
  // model-capable VPS node its host label excludes.
  const ember = attemptSession();
  const emberResult = await remoteSpawn()(
    spawnInputFor(ember.session.id, ember.issue.id, { ...fields, model: "muse-ember-1.1" })
  );
  assert.equal(emberResult.exitCode, 0);
  const emberRun = readState().runs[`dealer:${ember.session.id}`];
  assert.equal(emberRun.job.placement.host, "mac");
  assert.equal(emberRun.job.model, "muse-ember-1.1");
  assert.equal(emberRun.placedNodeId, "node-mac-meta", "Runner placed Ember on the eligible Meta-capable Mac");

  // A live capability refresh (node-mac-1 now advertises Ember) enables
  // Ember on that Mac with no Dealer config change: same fields, same
  // env — only the node's advertised capabilities moved.
  fs.writeFileSync(path.join(stateDir, "fleet.json"), JSON.stringify([
    { nodeId: "node-mac-1", capabilities: ["read", "write"], labels: { host: "mac" }, tailnet: true, clients: ["claude", "codex", "cursor", "muse"], models: [null, "muse-ember-1.1"] },
    { nodeId: "node-mac-meta", capabilities: ["read", "write"], labels: { host: "mac" }, tailnet: true, clients: ["claude", "codex", "cursor", "muse"], models: [null, "muse-ember-1.1"] },
    { nodeId: "node-vps-1", capabilities: ["read", "write"], labels: { host: "vps" }, tailnet: false, clients: ["claude", "codex", "cursor", "muse"], models: [null, "muse-ember-1.1", "gpt-5.6-sol"] },
  ]));
  assert.deepEqual(portableCodingAttemptFields(portableInput, portableEnv), fields, "refresh needed no Dealer config change");
  const refreshed = attemptSession();
  const refreshedResult = await remoteSpawn()(
    spawnInputFor(refreshed.session.id, refreshed.issue.id, { ...fields, model: "muse-ember-1.1" })
  );
  assert.equal(refreshedResult.exitCode, 0);
  assert.equal(
    readState().runs[`dealer:${refreshed.session.id}`].placedNodeId,
    "node-mac-1",
    "after the capability refresh the first Mac claims Ember work"
  );
  fs.rmSync(path.join(stateDir, "fleet.json"), { force: true });

  // Wire-level: reviewer (control) work stays pinned even if portable is requested
  // through the pure resolver default path — no, portable reviewer is unsafe:
  // covered as rejection below. Operator (queue/stall control) defaults to vps.
  const operator = attemptSession("operator");
  const opInput = spawnInputFor(operator.session.id, operator.issue.id, { role: "operator", deckGrantProfile: "edit" });
  const opResult = await remoteSpawn()(opInput);
  assert.equal(opResult.exitCode, 0);
  const opRun = readState().runs[`dealer:${operator.session.id}`];
  assert.equal(opRun.job.placement, undefined, "control work carries no placement (Runner default host)");
  assert.equal(opRun.placedNodeId, "node-vps-1", "placement evaluator claimed control work on the VPS node");
});

test("unsafe portable inputs are rejected before any submission", async () => {
  const cases: Array<{ name: string; input: Record<string, unknown> }> = [
    { name: "reviewer control work", input: { role: "reviewer", deckGrantProfile: "readonly", portable: true, runnerCapabilities: ["read", "write"] } },
    { name: "local-path workspace", input: { portable: true, runnerWorkspace: "local-path", runnerCapabilities: ["read", "write"] } },
    { name: "missing disposable-repo workspace marker", input: { portable: true, runnerCapabilities: ["read", "write"] } },
    { name: "unknown capability", input: { portable: true, runnerWorkspace: "disposable-repo", runnerCapabilities: ["gpu"] } },
    { name: "capability no node advertises (agent)", input: { portable: true, runnerWorkspace: "disposable-repo", runnerCapabilities: ["agent"] } },
    { name: "capability no node advertises (shell)", input: { portable: true, runnerWorkspace: "disposable-repo", runnerCapabilities: ["read", "shell"] } },
    { name: "missing capabilities", input: { portable: true, runnerWorkspace: "disposable-repo" } },
    { name: "non-repo workspace", input: { portable: true, runnerWorkspace: "disposable-repo", runnerCapabilities: ["read", "write"], repo: "/srv/local/checkout" } },
    { name: "missing base sha", input: { portable: true, runnerWorkspace: "disposable-repo", runnerCapabilities: ["read", "write"], baseSha: null } },
    { name: "deck-bound muse runtime", input: { portable: true, runnerWorkspace: "disposable-repo", runnerCapabilities: ["read", "write"], runtime: "muse_code" } },
  ];
  for (const c of cases) {
    const { issue, session } = attemptSession();
    const input = spawnInputFor(session.id, issue.id, c.input);
    await assert.rejects(
      remoteSpawn()(input),
      /unsafe portable/,
      c.name
    );
    assert.equal(readState().runs[`dealer:${session.id}`], undefined, `${c.name}: nothing submitted`);
  }
});

test("verification over the production CLI client fails closed: agent-runner has no trusted command executor", async () => {
  // The real agent-runner node ignores the audit record and launches an
  // agent with job.prompt; it never executes verification commands itself. So a
  // verification job over this transport could only report whatever the
  // agent voluntarily emitted — never a trusted VerificationJobV1 result.
  // The production adapter therefore refuses the submission before any
  // CLI invocation, and runVerificationCommands surfaces a blocked
  // outcome (no receipt, no fabricated pass) — the fake dispatcher, which
  // likewise has no verification-income path, never sees the job.
  const { issue, session } = attemptSession();
  const commands = ["test -f README.md", "grep -q hello README.md"];
  const submitsBefore = readState().calls.filter((c: any) => c.argv[0] === "submit").length;
  const outcome: any = await runVerificationCommands({
    client: getRunnerJobClient(),
    issueId: issue.id,
    sessionId: session.id,
    repo: "github.com/acme/app",
    expectedSha: BASE_SHA,
    commands,
    cwd: cloneCwd,
    pollIntervalMs: 1,
    publishPin: (job: any) => publishRunnerBasePin(job, cloneCwd),
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "job_failed");
  assert.match(outcome.reason, /runner_verification_unsupported/);
  assert.equal(outcome.receipt ?? null, null, "no verification receipt is fabricated from an agent run");
  assert.equal(
    readState().calls.filter((c: any) => c.argv[0] === "submit").length,
    submitsBefore,
    "no verification job reached the dispatcher CLI"
  );
  assert.equal(
    readState().runs[`dealer-verify:${session.id}:${BASE_SHA.slice(0, 12)}`],
    undefined,
    "fake dispatcher never received (or executed) a verification job"
  );
  // Direct adapter surface: submitting a verification job is a terminal
  // coded refusal, not a transient retry.
  await assert.rejects(
    getRunnerJobClient().submit({
      version: 1,
      jobId: `dealer-verify:${session.id}:${BASE_SHA.slice(0, 12)}`,
      issueId: issue.id,
      attemptId: session.id,
      role: "verification",
      repo: "github.com/acme/app",
      baseSha: BASE_SHA,
      ref: `refs/heads/runner/${issue.id}/${session.id}`,
      realBranch: null,
      runtime: null,
      model: null,
      effort: null,
      permissionPolicy: roleCeiling("reviewer"),
      deckId: "deck-fixture-1",
      deckCorrelationId: null,
      deckGrantProfile: "readonly",
      prompt: "verify",
      timeoutMs: 5000,
      expectedSha: BASE_SHA,
      commands,
    } as any),
    (err: any) => /runner_verification_unsupported/.test(String(err?.message ?? err)) && !(err instanceof RunnerTransientError)
  );
});

test("production portable opt-in helper supplies fields only for eligible managed developer attempts", () => {
  const eligible = {
    checkoutKind: "managed" as const,
    repo: "github.com/acme/app",
    baseSha: BASE_SHA,
    runtime: "claude_code",
  };
  const on = portableEnv;
  // Exactly the capabilities production nodes advertise (read/write):
  // requesting more would leave the job unclaimable on every node.
  // NOT-1401: no static Mac/model inventory gates portable placement —
  // the former AGENT_DEALER_RUNNER_MAC_MODELS variable has no effect
  // (valid, invalid, or pinning values all yield the same fields, with
  // no node pin), and Dealer does not gate on the model at all: Runner
  // enforces live client/model eligibility (NOT-1400).
  const expectedFields = {
    portable: true as const,
    runnerWorkspace: "disposable-repo" as const,
    runnerCapabilities: ["read", "write"],
  };
  assert.deepEqual(portableCodingAttemptFields(eligible, { AGENT_DEALER_RUNNER_PORTABLE: "1" }), expectedFields);
  assert.deepEqual(portableCodingAttemptFields(eligible, { ...on, AGENT_DEALER_RUNNER_MAC_MODELS: "bad" }), expectedFields, "former MAC_MODELS var (invalid) has no effect");
  assert.deepEqual(portableCodingAttemptFields(eligible, bogusMacModelsEnv), expectedFields, "former MAC_MODELS var (pinning list) has no effect");
  assert.deepEqual(portableCodingAttemptFields({ ...eligible, model: "muse-ember-1.1" } as any, on), expectedFields, "Ember is routed by Runner capabilities, not a Dealer list");
  assert.deepEqual(portableCodingAttemptFields({ ...eligible, model: "unknown" } as any, on), expectedFields, "Dealer does not second-guess Runner eligibility");
  assert.deepEqual(portableCodingAttemptFields(eligible, on), expectedFields);
  assert.deepEqual([...PORTABLE_RUNNER_CAPABILITIES].sort(), ["read", "write"]);
  assert.deepEqual(portableCodingAttemptFields(eligible, {}), {}, "env opt-in off keeps host:vps");
  assert.deepEqual(portableCodingAttemptFields({ ...eligible, operatorRound: true }, on), {}, "operator/control rounds stay pinned");
  assert.deepEqual(portableCodingAttemptFields({ ...eligible, checkoutKind: "legacy_local" as const }, on), {}, "local-path work stays pinned");
  assert.deepEqual(portableCodingAttemptFields({ ...eligible, runtime: "muse_code" }, on), {}, "deck-bound muse runtime is not portable");
  assert.deepEqual(portableCodingAttemptFields({ ...eligible, baseSha: null }, on), {}, "no exact base SHA, no portable placement");
});

test("NOT-1391: Runner poll interval defaults to at least 2s and is configurable", async () => {
  assert.ok(DEFAULT_RUNNER_POLL_INTERVAL_MS >= 2000, `default poll interval ${DEFAULT_RUNNER_POLL_INTERVAL_MS}ms is at least 2000ms`);
  assert.equal(resolveRunnerPollIntervalMs({}, {}), DEFAULT_RUNNER_POLL_INTERVAL_MS);
  assert.equal(
    resolveRunnerPollIntervalMs({}, { [RUNNER_POLL_INTERVAL_ENV]: "3456" }),
    3456,
    "env configures the cadence",
  );
  assert.equal(
    resolveRunnerPollIntervalMs({ pollIntervalMs: 7 }, { [RUNNER_POLL_INTERVAL_ENV]: "3456" }),
    7,
    "an explicit interval (fixtures) wins over env",
  );
  assert.equal(
    resolveRunnerPollIntervalMs({}, { [RUNNER_POLL_INTERVAL_ENV]: "not-a-number" }),
    DEFAULT_RUNNER_POLL_INTERVAL_MS,
    "invalid env falls back to the default instead of busy-looping",
  );

  // Behavioural: with no explicit interval, the running poll waits on the
  // resolved cadence before the terminal view is delivered (cursor intact).
  const { issue, session } = attemptSession();
  const sleeps: number[] = [];
  let polls = 0;
  const jobId = `dealer:${session.id}`;
  const view = (status: "running" | "succeeded"): any => ({
    jobId,
    status,
    cursor: status === "succeeded" ? 1 : 0,
    events: status === "succeeded" ? [{ seq: 1, chunk: "done\n" }] : [],
    queuedAtRunner: null,
    result: status === "succeeded"
      ? { ref: `refs/heads/runner/${issue.id}/${session.id}`, headSha: BASE_SHA, baseSha: BASE_SHA, exitCode: 0 }
      : null,
    error: null,
  });
  const spawn = createRemoteSpawn({
    submit: async () => view("running"),
    get: async () => (++polls === 1 ? view("running") : view("succeeded")),
    cancel: async () => {},
  }, {
    pollSleep: async (ms: number) => { sleeps.push(ms); },
  });
  const result = await spawn(spawnInputFor(session.id, issue.id));
  assert.equal(result.exitCode, 0);
  assert.deepEqual(sleeps, [DEFAULT_RUNNER_POLL_INTERVAL_MS]);
  assert.equal(readRunnerState(session.id)?.cursor, 1);
});

test("NOT-1389: queued reason exposed, unknown status is a named error, wire effort is top-level and deck is required", async (t) => {
  const { issue, session } = attemptSession();
  const config = { bin: fakeBin, ownerId: OWNER_ID, grantId: GRANT_ID, accountId: OWNER_ID };
  const baseJob: any = {
    version: 1,
    jobId: `dealer:${session.id}`,
    issueId: issue.id,
    attemptId: session.id,
    role: "developer",
    repo: "github.com/acme/app",
    baseSha: BASE_SHA,
    ref: `refs/heads/runner/${issue.id}/${session.id}`,
    realBranch: null,
    runtime: "claude_code",
    model: null,
    effort: "high",
    permissionPolicy: roleCeiling("developer"),
    deckId: "deck-fixture-1",
    deckCorrelationId: null,
    deckGrantProfile: "edit",
    prompt: "direct",
    timeoutMs: 5000,
  };
  // Minimal fake CLI speaking just enough of the wire contract: submit
  // answers queued with the wait reason ONLY on the queued status event
  // (no top-level reason); status answers an unknown status string.
  // Installed per subtest because the file's beforeEach restores
  // AGENT_DEALER_RUNNER_BIN to the shared fake between tests.
  const wireClient = () => {
    const dir = fs.mkdtempSync(path.join(scratch, "wire-fake-"));
    const bin = path.join(dir, "agent-runner-wire-fake");
    const script = `#!/usr/bin/env node
const fs = require("node:fs");
function enc(jobId, afterSeq) { return "v1." + Buffer.from(JSON.stringify({ jobId, afterSeq }), "utf8").toString("base64url"); }
const argv = process.argv.slice(2);
if (argv[0] === "submit") {
  const job = JSON.parse(fs.readFileSync(argv[argv.indexOf("--job") + 1], "utf8"));
  const body = { jobId: job.id, status: "queued", seq: 1, ts: 1700000001000, cursor: enc(job.id, 1), events: [{ contractVersion: "1.0.0", eventId: "evt-wire-1", jobId: job.id, attemptId: "attempt-fixture-1", nodeId: "node-fixture-1", seq: 1, ts: 1700000001000, fencingToken: 1, kind: "status", payload: { status: "queued", reason: "awaiting-node-capacity" } }] };
  process.stdout.write(JSON.stringify(body) + "\\n");
} else if (argv[0] === "status") {
  const jobId = argv[1];
  process.stdout.write(JSON.stringify({ jobId, status: "mystery-status", seq: 1, ts: 1700000001000, cursor: enc(jobId, 0), events: [] }) + "\\n");
} else {
  process.exit(1);
}
`;
    fs.writeFileSync(bin, script, { mode: 0o755 });
    process.env.AGENT_DEALER_RUNNER_BIN = bin;
    return getRunnerJobClient();
  };

  // One logical NOT-1389 scenario, split into named subtests so each
  // acceptance criterion fails (pre-fix) and passes (at HEAD) on its own
  // assertion instead of being masked by an earlier failure.
  await t.test("queued status event reason is exposed", async () => {
    const view = await wireClient().submit(baseJob);
    assert.equal(view.status, "queued");
    assert.equal((view as any).queuedReason, "awaiting-node-capacity", "queued status event reason is exposed");
    assert.equal(view.error, "awaiting-node-capacity");
  });

  await t.test("unknown status throws a named error instead of mapping to queued", async () => {
    await assert.rejects(
      wireClient().get(baseJob.jobId, 0),
      (err: any) =>
        err instanceof RunnerUnknownStatusError &&
        err.name === "RunnerUnknownStatusError" &&
        /runner_unknown_status/.test(err.message) &&
        /mystery-status/.test(err.message),
      "unknown status throws a named error instead of mapping to queued"
    );
  });

  await t.test("wire effort is top-level and deck is required", async () => {
    // Wire mapping: top-level effort carries the frozen profile effort; the
    // deck is the attempt's real deck, never a hard-coded fallback.
    const wire = toRunnerWireJob(baseJob, config);
    assert.equal(wire.contractVersion, "2.0.0", "wire job is contract v2");
    assert.equal(wire.effort, "high", "top-level effort on the wire job");
    assert.equal("dealerJob" in wire, false, "effort has no second audit copy (NOT-1414)");
    assert.equal(wire.deckId, "deck-fixture-1");
    // Unset/blank effort is omitted entirely: agent-runner requires effort
    // to be a non-empty string whenever the property is present, so
    // serializing effort:null would turn a valid submission into an
    // invalid_job failure.
    const nullEffortWire = toRunnerWireJob({ ...baseJob, effort: null }, config);
    assert.equal("effort" in nullEffortWire, false, "null effort is omitted, not sent as effort:null");
    const blankEffortWire = toRunnerWireJob({ ...baseJob, effort: "" }, config);
    assert.equal("effort" in blankEffortWire, false, "blank effort is omitted, not sent as an empty string");
    // Whitespace-only is unset: the fake dispatcher rejects a
    // present-but-blank effort as invalid_job, so shipping "   " there
    // would fail an otherwise valid submission.
    const spaceEffortWire = toRunnerWireJob({ ...baseJob, effort: "   " }, config);
    assert.equal("effort" in spaceEffortWire, false, "whitespace-only effort is omitted from the wire job");
    assert.ok(!JSON.stringify(nullEffortWire).includes('"effort"'), "serialized wire job carries no effort key at all for null effort");
    assert.throws(() => toRunnerWireJob({ ...baseJob, deckId: null }, config), /deck/, "missing deck is a submit error");
    assert.throws(() => toRunnerWireJob({ ...baseJob, deckId: "  " }, config), /deck/, "blank deck is a submit error");
    await assert.rejects(
      wireClient().submit({ ...baseJob, jobId: "dealer:missing-deck", deckId: null }),
      /deck/,
      "submitting without a deck fails before any CLI invocation"
    );
  });
});

test("fake dispatcher rejects unknown jobs with the CLI error shape (sanity)", () => {
  const { session } = attemptSession();
  assert.equal(getWorkerSession(session.id)?.id, session.id);
  const cursor = "v1." + Buffer.from(JSON.stringify({ jobId: "dealer:missing", afterSeq: 0 })).toString("base64url");
  assert.throws(
    () => execFileSync(fakeBin, ["status", "dealer:missing", "--cursor", cursor], { encoding: "utf8", env: { ...process.env } }),
    (err: any) => typeof err?.stderr === "string" && err.stderr.includes("job_not_found")
  );
});

// NOT-1398: ONE parameterized integration scenario over the extended
// fixture. The fake dispatcher's node simulator now runs the REAL stub
// `claude`/`codex` executables on PATH (native stream-json, see
// writeStubAgents) inside a node-prepared checkout, decodes their native
// records (including one-level wrapped records), fenced-pushes only an
// advanced HEAD to the authorized temp branch, and only then reports the
// wire terminal — so every case below asserts the DEALER outcome (the
// persisted runner state + spawn result kind/reason) the real dispatcher
// and node produce, instead of the canned success path the earlier
// scripts simulated. Cases: edit with/without commit, a test command,
// cap-then-reset, nonzero agent exit, a killed node (lost lease), a
// fenced reviewer verdict, conflict repair, and the Meta tool profile —
// plus the failure modes missing checkout, git add/commit permission,
// E2BIG argv, wrong Deck binding, wrapped records and unresolved markers.
test("NOT-1398 parameterized real-node fixture: stub agents on PATH, Dealer outcome kind and reason per case", async () => {
  const prevPath = process.env.PATH;
  process.env.PATH = `${stubBin}:${prevPath ?? ""}`;
  const observedFor = (jobId: string): any =>
    JSON.parse(fs.readFileSync(path.join(stateDir, "observed", jobId.replace(/[^A-Za-z0-9_-]/g, "_") + ".json"), "utf8"));
  const tempRefSha = (ref: string): string | null => {
    try {
      return gitOut(remoteGit, "rev-parse", "--verify", "-q", ref);
    } catch {
      return null;
    }
  };
  async function importIntoFreshClone(opts: {
    ref: string;
    issueId: string;
    attemptId: string;
    baseSha: string;
    headSha: string;
  }): Promise<any> {
    const dir = fs.mkdtempSync(path.join(scratch, "import-clone-"));
    execFileSync("git", ["clone", "-q", remoteGit, dir]);
    return importRunnerAttemptForCheckout({
      checkout: { kind: "legacy_local", repoPath: dir, identity: null } as any,
      remote: remoteGit,
      ref: opts.ref,
      expectedIssueId: opts.issueId,
      expectedAttemptId: opts.attemptId,
      expectedBaseSha: opts.baseSha,
      expectedHeadSha: opts.headSha,
      realBranch: "issue/fixture-branch",
    });
  }
  try {
    interface AgentCase {
      name: string;
      stubCase: string;
      runtime?: string;
      role?: "developer" | "reviewer";
      model?: string | null;
      portable?: boolean;
      baseSha?: string;
      script?: string;
      publishPin?: boolean;
      expect: {
        state: string;
        exitCode: number;
        reason?: RegExp;
        transcript?: RegExp;
        transcriptAbsent?: RegExp;
        head: "advanced" | "base" | "absent";
        placedNodeId?: string;
        check?: (ctx: any) => void;
      };
    }
    const cases: AgentCase[] = [
      {
        name: "edit with commit (claude stub commits, node fenced-pushes)",
        stubCase: "commit",
        expect: { state: "succeeded", exitCode: 0, transcript: /stub work done/, head: "advanced" },
      },
      {
        name: "edit without commit (codex stub exits clean, HEAD stays at the pin)",
        stubCase: "no-commit",
        runtime: "codex_local",
        expect: { state: "succeeded", exitCode: 0, transcript: /no changes made/, head: "base" },
      },
      {
        name: "test command (codex stub runs the repo check in the checkout)",
        stubCase: "test-command",
        runtime: "codex_local",
        expect: { state: "succeeded", exitCode: 0, transcript: /test-command passed/, head: "advanced" },
      },
      {
        name: "cap then reset (job queues at capacity, then runs after reset)",
        stubCase: "capped-commit",
        expect: {
          state: "succeeded", exitCode: 0, transcript: /stub work done/, head: "advanced",
          check: (ctx) => assert.equal(ctx.run.sawCap, true, "dispatcher held the job queued at the cap before claiming it"),
        },
      },
      {
        name: "nonzero agent exit (claude stub exits 3, nothing published)",
        stubCase: "nonzero-exit",
        expect: { state: "failed", exitCode: 1, reason: /agent exited 3/, transcriptAbsent: /stub work done/, head: "base" },
      },
      {
        name: "wrapped records (node decoder unwraps one level before Dealer sees text)",
        stubCase: "wrapped",
        expect: { state: "succeeded", exitCode: 0, transcript: /stub work done/, transcriptAbsent: /"record"/, head: "advanced" },
      },
      {
        name: "git add/commit permission denied (stub cannot create objects)",
        stubCase: "git-permission",
        expect: { state: "failed", exitCode: 1, reason: /agent exited 1/, head: "base" },
      },
      {
        name: "E2BIG argv (node cannot spawn the agent at all)",
        stubCase: "e2big",
        expect: { state: "failed", exitCode: 1, reason: /E2BIG/, head: "base" },
      },
      {
        name: "missing checkout (temp branch never exported, node clone fails)",
        stubCase: "commit",
        publishPin: false,
        expect: { state: "failed", exitCode: 1, reason: /clone|single-branch|Remote branch/, head: "absent" },
      },
      {
        name: "fenced reviewer verdict (readonly stub, detached pin, publishes nothing)",
        stubCase: "reviewer-verdict",
        role: "reviewer",
        expect: {
          state: "succeeded", exitCode: 0, transcript: /VERDICT: approve/, head: "absent",
          check: (ctx) => {
            assert.equal(ctx.run.job.mode, "readonly", "reviewer wire job is readonly");
            assert.equal(ctx.run.job.workspace.ref, BASE_SHA, "reviewer workspace is the exact detached pin, never a branch");
            assert.equal(ctx.result.runner?.headSha, BASE_SHA, "a reviewer's head is the reviewed tip (the pin)");
            const observed = observedFor(ctx.jobId);
            const toolsIdx = observed.argv.indexOf("--tools");
            assert.ok(toolsIdx >= 0, "readonly claude argv carries --tools");
            assert.match(observed.argv[toolsIdx + 1], /Read,Glob,Grep,Skill,Bash/, "readonly tool profile has no write built-ins");
            assert.ok(observed.argv.includes("dontAsk"), "readonly runs under dontAsk");
            const disallowed = observed.argv[observed.argv.indexOf("--disallowedTools") + 1] ?? "";
            assert.match(disallowed, /Edit/, "Edit is explicitly disallowed for reviewers");
          },
        },
      },
      {
        name: "conflict repair (stub resolves the marked merge, coordinator import accepts)",
        stubCase: "conflict-repair",
        baseSha: MARKER_SHA,
        expect: {
          state: "succeeded", exitCode: 0, transcript: /markers resolved/, head: "advanced",
          check: async (ctx) => {
            const imported = await importIntoFreshClone(ctx);
            assert.equal(imported.ok, true, "repaired head imports past the marker scan");
          },
        },
      },
      {
        name: "unresolved conflict markers (node publishes, coordinator import refuses)",
        stubCase: "conflict-unresolved",
        baseSha: MARKER_SHA,
        expect: {
          state: "succeeded", exitCode: 0, head: "advanced",
          check: async (ctx) => {
            const imported = await importIntoFreshClone(ctx);
            assert.equal(imported.ok, false, "marked head must not import");
            assert.match(imported.reason, /conflict marker/i, "import refusal names the markers");
          },
        },
      },
      {
        name: "Meta tool profile (ember model routes to the Meta Mac with the isolated claude profile)",
        stubCase: "meta-profile",
        model: "muse-ember-1.1",
        portable: true,
        expect: {
          state: "succeeded", exitCode: 0, transcript: /meta profile observed/, head: "advanced", placedNodeId: "node-mac-meta",
          check: (ctx) => {
            const observed = observedFor(ctx.jobId);
            assert.equal(observed.anthropicBaseUrl, "https://api.meta.ai", "Meta-served claude launch points at the Meta base URL");
            assert.equal(observed.hasAuthToken, true, "node-local Meta key reaches only the agent child");
            assert.equal(observed.hasAnthropicApiKey, false, "operator Anthropic key never reaches a Meta launch");
            assert.match(observed.claudeConfigDir ?? "", /\.claude-meta$/, "isolated per-run claude config dir");
            assert.ok(observed.argv.includes("--model") && observed.argv[observed.argv.indexOf("--model") + 1] === "muse-ember-1.1", "ember model pin rides argv");
            const tools = observed.argv[observed.argv.indexOf("--tools") + 1] ?? "";
            assert.match(tools, /Edit/, "edit profile keeps the write built-ins");
          },
        },
      },
    ];
    for (const c of cases) {
      const { issue, session } = attemptSession(c.role ?? "developer");
      const jobId = `dealer:${session.id}`;
      writeScripts({ [jobId]: c.script ?? `agent:${c.stubCase}` });
      const baseSha = c.baseSha ?? BASE_SHA;
      const extra: Record<string, unknown> = {
        runtime: c.runtime ?? "claude_code",
        baseSha,
      };
      if (c.role === "reviewer") {
        extra.role = "reviewer";
        extra.policy = roleCeiling("reviewer");
        extra.deckGrantProfile = "readonly";
      }
      if (c.model !== undefined) extra.model = c.model;
      if (c.portable) {
        Object.assign(extra, portableCodingAttemptFields(
          { checkoutKind: "managed", repo: "github.com/acme/app", baseSha, runtime: "claude_code" } as any,
          portableEnv,
        ));
      }
      const spawn = c.publishPin === false
        ? remoteSpawn({ publishBasePin: undefined })
        : remoteSpawn();
      const result = await spawn(spawnInputFor(session.id, issue.id, extra));
      const ref = `refs/heads/runner/${issue.id}/${session.id}`;
      const run = readState().runs[jobId];
      assert.ok(run, `${c.name}: fake dispatcher accepted the job`);
      assert.equal(readRunnerState(session.id)?.state, c.expect.state, `${c.name}: Dealer persisted outcome kind (reason=${String(result.runner?.reason ?? "")})`);
      assert.equal(result.exitCode, c.expect.exitCode, `${c.name}: Dealer exit code`);
      if (c.expect.reason) {
        assert.match(String(result.runner?.reason ?? ""), c.expect.reason, `${c.name}: Dealer outcome reason`);
      }
      if (c.expect.transcript) assert.match(result.transcript, c.expect.transcript, `${c.name}: transcript`);
      if (c.expect.transcriptAbsent) assert.doesNotMatch(result.transcript, c.expect.transcriptAbsent, `${c.name}: transcript leak`);
      if (c.expect.placedNodeId) assert.equal(run.placedNodeId, c.expect.placedNodeId, `${c.name}: placement`);
      const headSha = tempRefSha(ref);
      if (c.expect.head === "advanced") {
        assert.ok(headSha && headSha !== baseSha, `${c.name}: fenced temp ref advanced past the pin`);
        assert.equal(result.runner?.headSha, headSha, `${c.name}: Dealer resolved the published head from the temp ref`);
      } else if (c.expect.head === "base") {
        assert.equal(headSha, baseSha, `${c.name}: temp ref stayed at the exported pin (nothing published)`);
      } else {
        assert.equal(headSha, null, `${c.name}: no temp ref published`);
      }
      await c.expect.check?.({ result, run, jobId, ref, issueId: issue.id, attemptId: session.id, baseSha, headSha: result.runner?.headSha ?? headSha });
    }

    // Killed node: the lease expires with the node dead — Dealer classifies
    // the terminal as lost (bounded: one submit, no resubmit loop).
    {
      const { issue, session } = attemptSession();
      writeScripts({ [`dealer:${session.id}`]: "lost" });
      const result = await remoteSpawn()(spawnInputFor(session.id, issue.id));
      assert.equal(readRunnerState(session.id)?.state, "lost", "killed node classifies as lost");
      assert.equal(result.runner?.lost, true);
      assert.match(String(result.runner?.reason ?? ""), /heartbeat expired/);
      assert.equal(readState().runs[`dealer:${session.id}`].submitAttempts, 1, "lost jobs are never resubmitted");
    }

    // Wrong Deck binding: the dispatcher's grant is bound to one deck; a
    // job naming another deck is refused at submit (owner_unauthorized),
    // once, with no run created and no retry onto another identity.
    {
      const { issue, session } = attemptSession();
      const beforeSubmits = readState().calls.filter((x: any) => x.argv[0] === "submit").length;
      await assert.rejects(
        remoteSpawn()(spawnInputFor(session.id, issue.id, { deckId: "deck-not-bound-to-grant" })),
        /owner_unauthorized|not bound|deck/i,
        "wrong deck binding is refused at the submit door"
      );
      assert.equal(readState().runs[`dealer:${session.id}`], undefined, "no run created for an unbound deck");
      assert.equal(
        readState().calls.filter((x: any) => x.argv[0] === "submit").length,
        beforeSubmits + 1,
        "exactly one refused submit — no retry loop"
      );
    }
  } finally {
    process.env.PATH = prevPath;
  }
});
