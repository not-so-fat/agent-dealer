// packages/server/src/coordinator/runner-dispatcher.test.ts
//
// Transport fixture matrix for the production Runner dispatcher adapter:
// `runnerCliJobClient` (the client `getRunnerJobClient()` returns with no
// test override) drives `createRemoteSpawn` against a fake `agent-runner`
// executable that speaks the real Runner wire contract — the v2 job shape
// (NOT-1414: the closed contract/ schema), the `v1.<base64url>` cursor
// encoding, sequenced events with log/status/artifact/terminal kinds, and the
// SubmitClient result shapes the CLI prints for submit /
// cancel. Since NOT-1838 the status poll is in-process HTTP, so the fake
// also serves `job.resume`/`job.status` over POST /v1/rpc from the same
// state file (the `status --cursor` RPC the CLI used to send). Terminal events carry ONLY status/reason/exitCode (the protocol's
// validateEventPayload contract); artifact events carry only artifactRef —
// never a head SHA or ref. The fake node therefore simulates the real
// workspace contract against a real local bare remote: it clones the
// authorized `workspace.ref` branch at the pinned `workspace.sha`, commits
// as the agent, and fenced-pushes HEAD only to that authorized branch, so
// the adapter can only learn the pushed head by resolving the temp ref on
// the remote, exactly as in production. The fake also runs the real
// Runner placement + adapter-selection contract at submit: advertised
// nodes carry only `read`/`write` capabilities (as the production node
// service enrolls), a job is claimable only when its placement matches
// the node (a self-contained job's {remote: true} placement makes it
// eligible on any capable node; tailnet nodes additionally require the
// remote opt-in), and the node's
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
// placement matrix (self-contained developer/reviewer attempts ->
// placement {remote: true} with no host; operator rounds, local-path
// checkouts and muse_code -> no placement; a self-contained prompt
// naming a coordinator-local directory rejected before submission), an
// `unschedulable` submit rejection surfacing Runner's reason exactly once
// (NOT-1414), and that only the fenced temp ref
// `refs/heads/runner/<issue>/<attempt>` is returned for coordinator import.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { roleCeiling, BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } from "@agent-dealer/shared";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-dispatcher-"));
process.env.AGENT_DEALER_RUNNER_ENABLED = "1";

const { migrate } = await import("../db/index.js");
const { createIssue } = await import("../repository/issues.js");
const { createWorkerSession, getWorkerSession } = await import("../repository/worker-sessions.js");
const {
  DEFAULT_RUNNER_POLL_INTERVAL_MS,
  RUNNER_POLL_INTERVAL_ENV,
  RunnerConfigError,
  RunnerTransientError,
  RunnerUnknownStatusError,
  RunnerUnschedulableError,
  clearSubmittedRunnerJobsForTests,
  createRemoteSpawn,
  encodeRunnerCursor,
  getRunnerJobClient,
  publishRunnerBasePin,
  readRunnerState,
  resolveRunnerPollIntervalMs,
  setRunnerPollClientFactoryForTests,
  toRunnerWireJob,
} = await import("./runner-spawn.js");
const { runVerificationCommands, getVerificationRunnerClient } = await import("./verification-runner.js");
const { PushHookRefusedError } = await import("../adapters/git-worktree.js");

let BASE_SHA = "a".repeat(40);
const OWNER_ID = "owner-dealer-fixture-1";
const GRANT_ID = "grant-dealer-fixture-1";
const GRANT_REFERENCE = "fixture-grant-reference-do-not-log";
const SENTINEL_SECRET = "fixture-ambient-secret-do-not-forward";

const RUNNER_ENV_KEYS = [
  "AGENT_DEALER_RUNNER_BIN",
  "AGENT_DEALER_RUNNER_POLL_INTERVAL_MS",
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
let scratch: string;
/** Loopback endpoint of the fake dispatcher's HTTP RPC surface (NOT-1838:
 * the status poll is in-process HTTP, so the fake serves `job.resume` /
 * `job.status` over /v1/rpc from the same state.json the fake CLI writes
 * for submit/cancel). */
let fakeDispatcherEndpoint = "127.0.0.1:2210";
let fakeDispatcherServer: ReturnType<typeof createServer> | null = null;
let fakeProtocolVersion = "0.14.0";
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
// Advertised fleet, mirroring the production node service enrolment plus
// the NOT-1400 live capability contract: capabilities read+write only, the
// Mac nodes are tailnet nodes, and each node advertises the launch clients
// and models it can actually run (models: [null] = CLI default only).
// node-mac-1 has no Meta credentials, so it can run supported (default
// model) work but never an Ember-pinned job; node-mac-meta can. The VPS
// node advertises Ember too. A test may drop a fleet.json beside the fake to simulate a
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
// opt-in. NOT-1451: a placement host, when present, pins the job to that
// host; {remote: true} with no host — or no placement at all — makes the
// job eligible on any capable node. Returns the claiming node id or null.
function evaluatePlacement(job) {
  const pinnedHost = job.placement && job.placement.host ? job.placement.host : null;
  const jobModel = job.model === undefined ? null : job.model;
  for (const node of fleetNodes()) {
    if (node.clients && !node.clients.includes(job.clientId)) continue;
    if (node.models && !node.models.includes(jobModel)) continue;
    if (node.tailnet && !(job.placement && job.placement.remote === true)) continue;
    if (pinnedHost && node.labels.host !== pinnedHost) continue;
    return node.nodeId;
  }
  return null;
}
// Node adapter selection (service.js): the launch runtime named by
// job.clientId wins; anything else falls back to the node default.
function adapterRuntimeFor(job) { return LAUNCH_RUNTIMES.includes(job.clientId) ? job.clientId : "claude"; }
const REQUIRED_JOB_FIELDS = ["contractVersion","id","clientId","prompt","mode","deckId","workspace"];
const V2_JOB_FIELDS = new Set([...REQUIRED_JOB_FIELDS, "model", "effort", "wakeTarget", "result", "placement", "outboxReturn", "resumeSessionId", "audit", "inputFiles"]);
// NOT-1458: --input-file delivery bookkeeping, filled by eventsFor while
// the fake node prepares its checkout and read back by the submit branch.
let pendingDelivery = []; let pendingInputFileArgs = [];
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
  const queued = mk(1, "status", { status: "queued", reason: "awaiting-capacity" });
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
  // No verification special case: the node launches an agent from
  // job.prompt (simulated here) and never executes verification commands.
  if (job.mode === "edit") {
    let prep;
    try { prep = nodePrepare(job); } catch (e) { return [queued, running, mk(3, "terminal", { status: "failed", reason: String(e && e.message || e), exitCode: 1 })]; }
    // NOT-1458: deliver the job's declared input files into the node
    // checkout (the real node verifies sha256 and info/exclude's them).
    pendingDelivery = [];
    const crypto = require("node:crypto");
    for (const spec of pendingInputFileArgs) {
      const eq = spec.indexOf("=");
      const rel = spec.slice(0, eq); const local = spec.slice(eq + 1);
      const dest = path.join(prep.checkout, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const bytes = fs.readFileSync(local);
      fs.writeFileSync(dest, bytes);
      fs.appendFileSync(path.join(prep.checkout, ".git", "info", "exclude"), "/" + rel + "\\n");
      pendingDelivery.push({ path: rel, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.byteLength });
    }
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
  const scripts = load("scripts.json", {});
  const script = scripts[job.id] ?? scripts.default ?? "success";
  if (script === "invalid_spec") fail("invalid_spec", "unknown clientId");
  if (script === "unschedulable") {
    state.unschedulableSubmits = (state.unschedulableSubmits ?? 0) + 1;
    save(state);
    fail("unschedulable", "no node can run " + job.clientId + " with model " + (job.model ?? "default"));
  }
  const placedNodeId = evaluatePlacement(job);
  const adapterRuntime = adapterRuntimeFor(job);
  // NOT-1458: record the --input-file bindings Dealer passed at submit.
  pendingInputFileArgs = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === "--input-file") pendingInputFileArgs.push(argv[++i]);
  let run = Object.values(state.runs).find((r) => r.job.id === job.id);
  if (!run) {
    run = { job, script, placedNodeId, adapterRuntime, events: eventsFor(job, script, placedNodeId, adapterRuntime), calls: 0, inputFileArgs: pendingInputFileArgs, deliveredInputFiles: pendingDelivery };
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

before(() => {
  migrate();
  // The fake dispatcher's HTTP surface (NOT-1838): job.resume/job.status
  // over POST /v1/rpc, answered from the same state.json the fake CLI
  // maintains for submit/cancel, with the pinned protocol envelope the
  // in-process client validates.
  fakeDispatcherServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const reply = (payload: Record<string, unknown>) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            protocol: "agent-runner",
            version: fakeProtocolVersion,
            type: payload.error ? "job.error" : "job.result",
            id: "fake-http-resp",
            ts: Date.now(),
            payload,
          })
        );
      };
      if (fs.existsSync(path.join(stateDir, "DOWN"))) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("transport down");
        return;
      }
      let message: any = {};
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        reply({ error: { code: "service_error", message: "bad request" } });
        return;
      }
      const payload = message.payload ?? {};
      const jobId: string = payload.jobId ?? "";
      if (!process.env.AGENT_RUNNER_GRANT_REFERENCE) {
        reply({ error: { code: "owner_unauthorized", message: "owner authentication failed" }, jobId });
        return;
      }
      const state = readState();
      const run = state.runs?.[jobId];
      if (!run) {
        reply({ error: { code: "job_not_found", message: "job not found" }, jobId });
        return;
      }
      // "staged" scripts reveal events progressively across polls, so
      // restart/cancel interleavings stay deterministic (mirrors the
      // fake CLI's status branch).
      let visible = run.events;
      if (message.type === "job.resume" && run.script === "staged") {
        run.polls = (run.polls ?? 0) + 1;
        const cap = [2, 4, 5][Math.min(run.polls - 1, 2)];
        visible = run.events.filter((e: any) => e.seq <= cap);
        state.runs[jobId] = run;
        fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify(state, null, 2));
      }
      const last = visible[visible.length - 1];
      let status: string | undefined = run.cancelled ? "canceled" : undefined;
      let reason: string | null = null;
      if (!status) {
        for (const e of visible) {
          if (e.kind === "status" || e.kind === "terminal") {
            status = e.payload.status;
            reason = e.payload.reason ?? null;
          }
        }
      }
      const snapshot = {
        contractVersion: "1.0.0",
        jobId,
        status: status ?? "queued",
        reason: (status ?? "queued") === "queued" ? (reason ?? "awaiting-capacity") : reason,
        currentNodeId: null,
        seq: last ? last.seq : 1,
        ts: last ? last.ts : 1700000000000,
      };
      if (message.type === "job.resume") {
        const afterSeq = Number.isInteger(payload.cursor?.afterSeq) ? payload.cursor.afterSeq : 0;
        const events = visible.filter((e: any) => e.seq > afterSeq);
        reply({
          jobId,
          events,
          afterSeq: events.length ? events[events.length - 1].seq : afterSeq,
          status: snapshot,
        });
      } else if (message.type === "job.status") {
        reply({ jobId, status: snapshot });
      } else {
        reply({ error: { code: "unsupported_type", message: `unsupported message type: ${message.type}` }, jobId });
      }
    });
  });
  return new Promise<void>((resolve) => {
    fakeDispatcherServer!.listen(0, "127.0.0.1", async () => {
      const address = fakeDispatcherServer!.address();
      assert.ok(address && typeof address === "object");
      fakeDispatcherEndpoint = `127.0.0.1:${address.port}`;
      try {
        const protocolSpec = "@not-so-fat/agent-runner/protocol";
        const protocolMod = (await import(/* @vite-ignore */ protocolSpec)) as any;
        if (typeof protocolMod?.PROTOCOL_VERSION === "string") fakeProtocolVersion = protocolMod.PROTOCOL_VERSION;
      } catch {
        // keep the pinned-version default
      }
      resolve();
    });
  }).then(() => {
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
  cloneCwd = path.join(scratch, "attempt-clone");
  execFileSync("git", ["clone", "-q", remoteGit, cloneCwd]);
  writeFakeCli();
  });
});

after(async () => {
  setRunnerPollClientFactoryForTests(null);
  if (fakeDispatcherServer) {
    await new Promise<void>((resolve) => fakeDispatcherServer!.close(() => resolve()));
  }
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
  process.env.AGENT_RUNNER_OWNER_ID = OWNER_ID;
  process.env.AGENT_RUNNER_GRANT_ID = GRANT_ID;
  process.env.AGENT_RUNNER_GRANT_REFERENCE = GRANT_REFERENCE;
  process.env.AGENT_RUNNER_DISPATCHER = fakeDispatcherEndpoint;
  delete process.env.AGENT_RUNNER_ACCOUNT_ID;
  delete process.env.AGENT_RUNNER_LEADERS;
  process.env.META_API_KEY = SENTINEL_SECRET;
});

afterEach(() => {
  setRunnerPollClientFactoryForTests(null);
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
    jobProfile: "edit",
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

test("publishRunnerBasePin surfaces a pre-push hook refusal by its redacted line, not the fixed infra message", async () => {
  const hookPath = path.join(cloneCwd, ".git", "hooks", "pre-push");
  fs.writeFileSync(
    hookPath,
    [
      "#!/bin/sh",
      'echo "push-guard: secret detected in HEAD; push rejected."',
      'echo "Authorization: Bearer hook-test-token-value" >&2',
      "exit 1",
      "",
    ].join("\n")
  );
  fs.chmodSync(hookPath, 0o755);
  try {
    await assert.rejects(
      publishRunnerBasePin(
        { baseSha: BASE_SHA, ref: "refs/heads/runner/issue-hook/attempt-hook" } as never,
        cloneCwd
      ),
      (err: unknown) => {
        assert.ok(err instanceof PushHookRefusedError, `expected PushHookRefusedError, got ${String(err)}`);
        assert.equal(err.code, "push_hook_refused");
        assert.match(err.hookReason, /push-guard: secret detected in HEAD; push rejected\./);
        assert.doesNotMatch(err.hookReason, /hook-test-token-value/, "hook output is redacted");
        assert.doesNotMatch(err.message, /runner base pin publish failed for/);
        return true;
      }
    );
  } finally {
    fs.rmSync(hookPath, { force: true });
  }
});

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
  assert.deepEqual(wire.placement, { remote: true }, "a managed-repo developer attempt is self-contained: Dealer declares {remote: true} and Runner decides where it runs");
  assert.equal(run.placedNodeId, "node-mac-1", "the first capable node claimed the self-contained job");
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

test("a refused submit includes Runner's code and message", async () => {
  const { issue, session } = attemptSession();
  writeScripts({ [`dealer:${session.id}`]: "invalid_spec" });
  await assert.rejects(
    remoteSpawn()(spawnInputFor(session.id, issue.id)),
    /runner submit failed: invalid_spec: unknown clientId/
  );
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
  const cases: Array<{ runtime: string; launch: string; placed: string }> = [
    { runtime: "codex_local", launch: "codex", placed: "node-mac-1" },
    { runtime: "cursor_local", launch: "cursor", placed: "node-mac-1" },
    { runtime: "muse_code", launch: "muse", placed: "node-vps-1" },
  ];
  for (const c of cases) {
    const { issue, session } = attemptSession();
    const result = await remoteSpawn()(spawnInputFor(session.id, issue.id, { runtime: c.runtime }));
    assert.equal(result.exitCode, 0, c.runtime);
    const run = readState().runs[`dealer:${session.id}`];
    assert.equal(run.job.clientId, c.launch, `${c.runtime} names launch runtime ${c.launch} in clientId`);
    assert.equal(run.adapterRuntime, c.launch, `node selected the ${c.launch} adapter`);
    assert.equal("dealerJob" in run.job, false, "v2 carries no dealerJob runtime copy");
    assert.equal(run.placedNodeId, c.placed, `${c.runtime} placement claim`);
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
      deckId: "deck-fixture-1", deckCorrelationId: null, jobProfile: "edit", prompt: "direct", timeoutMs: 5000,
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
      jobProfile: "edit",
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
      jobProfile: "edit",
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
    deckId: "deck-fixture-1", deckCorrelationId: null, jobProfile: "edit", prompt: "direct", timeoutMs: 5000,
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

test("placement matrix: self-contained developer/reviewer attempts carry {remote: true}; operator, local-path and muse work carry no placement", async () => {
  // NOT-1452: Dealer declares a self-contained job and Runner decides
  // where it runs. No placement setting exists: the same managed-repo
  // developer attempt is self-contained regardless of any environment.

  // Managed-repo developer coding attempt: self-contained, claimed by
  // the first capable node (the Mac without Meta credentials remains
  // eligible for supported default-model work). Dealer sends no host
  // and no node pin.
  const dev = attemptSession();
  const devResult = await remoteSpawn()(spawnInputFor(dev.session.id, dev.issue.id));
  assert.equal(devResult.exitCode, 0);
  assert.equal(devResult.runner?.headSha, remoteRefSha(`refs/heads/runner/${dev.issue.id}/${dev.session.id}`));
  const devRun = readState().runs[`dealer:${dev.session.id}`];
  assert.deepEqual(devRun.job.placement, { remote: true }, "self-contained placement is exactly {remote: true} — Dealer never sends a host");
  assert.equal("constraints" in devRun.job, false, "v2 carries no constraints block");
  assert.equal(devRun.placedNodeId, "node-mac-1", "the first capable node claimed the self-contained job");
  assert.equal(devRun.adapterRuntime, "claude");

  // Ember work routes to a capable node (node-mac-meta advertises the
  // Meta key; node-mac-1 does not). Runner enforces live client/model
  // eligibility against the job's client/model — Dealer adds nothing.
  const ember = attemptSession();
  const emberResult = await remoteSpawn()(
    spawnInputFor(ember.session.id, ember.issue.id, { model: "muse-ember-1.1" })
  );
  assert.equal(emberResult.exitCode, 0);
  const emberRun = readState().runs[`dealer:${ember.session.id}`];
  assert.deepEqual(emberRun.job.placement, { remote: true });
  assert.equal(emberRun.job.model, "muse-ember-1.1");
  assert.equal(emberRun.placedNodeId, "node-mac-meta", "Runner placed Ember on the eligible Meta-capable node");

  // A live capability refresh (node-mac-1 now advertises Ember) enables
  // Ember there with no Dealer change: only the nodes' advertised
  // capabilities moved.
  fs.writeFileSync(path.join(stateDir, "fleet.json"), JSON.stringify([
    { nodeId: "node-mac-1", capabilities: ["read", "write"], labels: { host: "mac" }, tailnet: true, clients: ["claude", "codex", "cursor", "muse"], models: [null, "muse-ember-1.1"] },
    { nodeId: "node-mac-meta", capabilities: ["read", "write"], labels: { host: "mac" }, tailnet: true, clients: ["claude", "codex", "cursor", "muse"], models: [null, "muse-ember-1.1"] },
    { nodeId: "node-vps-1", capabilities: ["read", "write"], labels: { host: "vps" }, tailnet: false, clients: ["claude", "codex", "cursor", "muse"], models: [null, "muse-ember-1.1", "gpt-5.6-sol"] },
  ]));
  const refreshed = attemptSession();
  const refreshedResult = await remoteSpawn()(
    spawnInputFor(refreshed.session.id, refreshed.issue.id, { model: "muse-ember-1.1" })
  );
  assert.equal(refreshedResult.exitCode, 0);
  assert.deepEqual(readState().runs[`dealer:${refreshed.session.id}`].job.placement, { remote: true });
  assert.equal(
    readState().runs[`dealer:${refreshed.session.id}`].placedNodeId,
    "node-mac-1",
    "after the capability refresh the first capable node claims Ember work"
  );
  fs.rmSync(path.join(stateDir, "fleet.json"), { force: true });

  // Reviewer attempt on a managed repo: also self-contained.
  const reviewer = attemptSession("reviewer");
  const revInput = spawnInputFor(reviewer.session.id, reviewer.issue.id, {
    role: "reviewer",
    jobProfile: "readonly",
    runtime: "claude_code",
    policy: roleCeiling("reviewer"),
  });
  const revResult = await remoteSpawn()(revInput);
  assert.equal(revResult.exitCode, 0);
  const revRun = readState().runs[`dealer:${reviewer.session.id}`];
  assert.deepEqual(revRun.job.placement, { remote: true }, "a managed-repo reviewer attempt is self-contained too");

  // Operator rounds are control work: no placement, claimed on the
  // non-tailnet node exactly as before.
  const operator = attemptSession("operator");
  const opInput = spawnInputFor(operator.session.id, operator.issue.id, { role: "operator", jobProfile: "edit" });
  const opResult = await remoteSpawn()(opInput);
  assert.equal(opResult.exitCode, 0);
  const opRun = readState().runs[`dealer:${operator.session.id}`];
  assert.equal("placement" in opRun.job, false, "operator rounds carry no placement key");
  assert.equal(opRun.placedNodeId, "node-vps-1", "placement evaluator claimed control work on the VPS node");

  // Local-path checkout (no canonical owner/repo): no placement.
  const local = attemptSession();
  const localResult = await remoteSpawn()(
    spawnInputFor(local.session.id, local.issue.id, { repo: "/srv/local/checkout" })
  );
  assert.equal(localResult.exitCode, 0);
  assert.equal("placement" in readState().runs[`dealer:${local.session.id}`].job, false, "local-path checkouts carry no placement key");

  // Deck-bound muse runtime: no placement.
  const muse = attemptSession();
  const museResult = await remoteSpawn()(
    spawnInputFor(muse.session.id, muse.issue.id, { runtime: "muse_code" })
  );
  assert.equal(museResult.exitCode, 0);
  assert.equal("placement" in readState().runs[`dealer:${muse.session.id}`].job, false, "muse_code attempts carry no placement key");
});

test("a self-contained job whose prompt names a coordinator-local directory fails before submit", async () => {
  let submits = 0;
  const spyClient: any = {
    async submit() {
      submits += 1;
      throw new Error("spy submit must not be called");
    },
    async get() {
      throw new Error("spy get must not be called");
    },
    async cancel() {},
  };
  const { issue, session } = attemptSession();
  for (const dir of [os.homedir(), process.env.AGENT_DEALER_HOME as string]) {
    assert.ok(dir && dir.length > 1, "guard directory fixture resolves");
    await assert.rejects(
      createRemoteSpawn(spyClient, { pollIntervalMs: 1 })(spawnInputFor(session.id, issue.id, {
        prompt: `Work in ${dir}/somewhere and implement.`,
      })),
      (err: any) => err?.code === "self_contained_prompt_local_path" && /self_contained_prompt_local_path/.test(String(err?.message ?? err)),
      `prompt naming ${dir === os.homedir() ? "the home directory" : "Dealer's data directory"} fails with the coded guard error`
    );
  }
  assert.equal(submits, 0, "the guard fires before any submission");
  assert.equal(readState().runs[`dealer:${session.id}`], undefined, "nothing reached the dispatcher");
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
  // NOT-1452 transport selection: with a Runner configured (this file
  // sets AGENT_DEALER_RUNNER_ENABLED=1) getRunnerJobClient() is the
  // production CLI client and getVerificationRunnerClient() steers to
  // that same client — never the standalone in-process local client,
  // which runs developer/reviewer attempts only. The standalone-side
  // steering assertion lives in runner-standalone.test.ts.
  assert.equal(getVerificationRunnerClient(), getRunnerJobClient(), "with a Runner configured, verification rides the production CLI client");
  assert.equal((getVerificationRunnerClient() as any).localStandalone, undefined, "verification never rides the standalone local client");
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
      jobProfile: "readonly",
      prompt: "verify",
      timeoutMs: 5000,
      expectedSha: BASE_SHA,
      commands,
    } as any),
    (err: any) => /runner_verification_unsupported/.test(String(err?.message ?? err)) && !(err instanceof RunnerTransientError)
  );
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
    jobProfile: "edit",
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
    // NOT-1838: the poll is in-process now, so the unknown status arrives
    // through the poll client's resume result (the wire fake above only
    // scripts the CLI submit). Dealer's wire mapping still throws the
    // named error with the offending status.
    setRunnerPollClientFactoryForTests(async () => ({
      expectedVersion: null,
      protocolMismatch: () => null,
      client: {
        async resume(jobId: string) {
          return {
            events: [],
            cursor: encodeRunnerCursor(jobId, 0),
            status: { jobId, status: "mystery-status", reason: null, currentNodeId: null, seq: 1 },
          };
        },
      },
    }));
    try {
      await assert.rejects(
        wireClient().get(baseJob.jobId, 0),
        (err: any) =>
          err instanceof RunnerUnknownStatusError &&
          err.name === "RunnerUnknownStatusError" &&
          /runner_unknown_status/.test(err.message) &&
          /mystery-status/.test(err.message),
        "unknown status throws a named error instead of mapping to queued"
      );
    } finally {
      setRunnerPollClientFactoryForTests(null);
    }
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

test("NOT-1458: a two-file developer attempt passes exactly two --input-file args and the node checkout receives the bytes", async () => {
  const { createHash } = await import("node:crypto");
  const { issue, session } = attemptSession();
  const blobDir = fs.mkdtempSync(path.join(scratch, "input-blobs-"));
  const mkBlob = (name: string, text: string) => {
    const p = path.join(blobDir, name);
    fs.writeFileSync(p, text);
    return { path: `.agent-dealer-inputs/linear/${name}`, sha256: createHash("sha256").update(text).digest("hex"), sizeBytes: Buffer.byteLength(text), storedPath: p };
  };
  const f1 = mkBlob("notes.txt", "ticket notes\n");
  const f2 = mkBlob("data.bin", "binary-ish data\n");
  const input = spawnInputFor(session.id, issue.id, { inputFiles: [f1, f2] });
  const result = await remoteSpawn()(input);
  assert.equal(result.exitCode, 0);

  const run = readState().runs[`dealer:${session.id}`];
  assert.ok(run, "fake dispatcher received the job");
  assert.deepEqual(
    run.inputFileArgs,
    [`${f1.path}=${f1.storedPath}`, `${f2.path}=${f2.storedPath}`],
    "exactly two --input-file arguments, each mapping a declared path to its stored file"
  );
  assert.deepEqual(
    run.job.inputFiles,
    [
      { path: f1.path, sha256: f1.sha256, sizeBytes: f1.sizeBytes },
      { path: f2.path, sha256: f2.sha256, sizeBytes: f2.sizeBytes },
    ],
    "the wire job declares both frozen files in order, without the Dealer-local storedPath"
  );
  assert.deepEqual(
    run.deliveredInputFiles,
    [
      { path: f1.path, sha256: f1.sha256, sizeBytes: f1.sizeBytes },
      { path: f2.path, sha256: f2.sha256, sizeBytes: f2.sizeBytes },
    ],
    "the fixture node's checkout received both files with the frozen SHA-256"
  );
  assert.equal(
    fs.existsSync(path.join(cloneCwd, ".agent-dealer-inputs")),
    false,
    "nothing is written under .agent-dealer-inputs/ in Dealer's own checkout"
  );
});

test("NOT-1458: an attachment-free developer attempt passes no --input-file arguments and declares none", async () => {
  const { issue, session } = attemptSession();
  const result = await remoteSpawn()(spawnInputFor(session.id, issue.id));
  assert.equal(result.exitCode, 0);
  const run = readState().runs[`dealer:${session.id}`];
  assert.ok(run, "fake dispatcher received the job");
  assert.deepEqual(run.inputFileArgs, [], "no --input-file arguments on an attachment-free submit");
  assert.equal("inputFiles" in run.job, false, "no inputFiles key on the wire job");
});
