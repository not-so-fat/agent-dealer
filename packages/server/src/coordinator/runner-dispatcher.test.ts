// packages/server/src/coordinator/runner-dispatcher.test.ts
//
// Transport fixture matrix for the production Runner dispatcher adapter:
// `runnerCliJobClient` (the client `getRunnerJobClient()` returns with no
// test override) drives `createRemoteSpawn` against a fake `agent-runner`
// executable that speaks the real Runner wire contract — the v1 job shape
// (protocol SCHEMAS.job required fields), the `v1.<base64url>` cursor
// encoding, sequenced events with log/status/terminal kinds, and the
// SubmitClient result shapes the CLI prints for submit / status --cursor /
// cancel. The real dispatcher binary and any live service are never used:
// the fake is a short Node script in a temp dir, selected through
// AGENT_DEALER_RUNNER_BIN exactly like a production install would select
// the installed CLI.
//
// Asserted here: stable attempt identity + idempotency across a simulated
// restart (no duplicate submission, cursor resumes without replay), cancel
// forwarding, bounded lost-lease / terminal-failure handling (one submit,
// terminal result, no resubmit loop), unavailable-dispatcher behaviour
// (transient submit retries on the persisted job id, abort-bounded, never a
// local fallback), missing-auth fail-closed, owner isolation (the fake
// rejects jobs whose owner/grant does not match the authenticated env, and
// the adapter never forwards ambient secret env to the CLI child), the
// placement matrix (explicit portable coding attempts -> host:mac; control,
// queue/stall, role-pinned and local-path work -> host:vps; unsafe portable
// inputs rejected before any submission), and that only the fenced temp ref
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
  RunnerConfigError,
  RunnerTransientError,
  createRemoteSpawn,
  getRunnerJobClient,
  readRunnerState,
  resolveRunnerPlacement,
} = await import("./runner-spawn.js");

const FAKE_HEAD = "d".repeat(40);
const BASE_SHA = "a".repeat(40);
const OWNER_ID = "owner-dealer-fixture-1";
const GRANT_ID = "grant-dealer-fixture-1";
const GRANT_REFERENCE = "fixture-grant-reference-do-not-log";
const SENTINEL_SECRET = "fixture-ambient-secret-do-not-forward";

const RUNNER_ENV_KEYS = [
  "AGENT_DEALER_RUNNER_BIN",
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
const HEAD = ${JSON.stringify(FAKE_HEAD)};
const REQUIRED_JOB_FIELDS = ["contractVersion","id","idempotencyKey","owner","clientId","accountId","prompt","mode","deckId","profileId","workspace","weight","constraints","resumeAffinity","outbox","callback","requiredScopes","grantId","createdAt"];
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
function eventsFor(job, script) {
  const refMatch = /refs\\/heads\\/runner\\/[^\\s"'():]+/.exec(job.prompt);
  const ref = refMatch ? refMatch[0] : job.workspace.ref;
  const mk = (seq, kind, payload) => ({ contractVersion: "1.0.0", eventId: "evt-" + job.id + "-" + seq, jobId: job.id, attemptId: "attempt-fixture-1", nodeId: "node-fixture-1", seq, ts: 1700000000000 + seq * 1000, fencingToken: 1, kind, payload });
  const queued = mk(1, "status", { status: "queued", reason: "awaiting-capacity" });
  const running = mk(2, "status", { status: "running" });
  if (script === "lost") return [queued, running, mk(3, "terminal", { status: "lost", reason: "node heartbeat expired" })];
  if (script === "failed") return [queued, running, mk(3, "log", { stream: "stdout", text: "boom\\n" }), mk(4, "terminal", { status: "failed", reason: "handler exited 1", exitCode: 1 })];
  return [queued, running, mk(3, "log", { stream: "stdout", text: "hello from runner\\n" }), mk(4, "log", { stream: "stdout", text: "second chunk\\n" }), mk(5, "terminal", { status: "completed", exitCode: 0, headSha: HEAD, ref })];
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
  if (job.contractVersion !== "1.0.0") fail("invalid_job", "contractVersion must be 1.0.0");
  if (!job.owner || job.owner.id !== process.env.AGENT_RUNNER_OWNER_ID) fail("owner_unauthorized", "owner authentication failed");
  if (process.env.AGENT_RUNNER_GRANT_ID && job.grantId !== process.env.AGENT_RUNNER_GRANT_ID) fail("owner_unauthorized", "owner authentication failed");
  const scripts = load("scripts.json", {});
  const script = scripts[job.id] ?? scripts.default ?? "success";
  let run = Object.values(state.runs).find((r) => r.job.idempotencyKey === job.idempotencyKey && r.job.owner.id === job.owner.id);
  if (!run) {
    run = { job, script, events: eventsFor(job, script), calls: 0 };
    state.runs[job.id] = run;
  }
  run.calls += 1;
  run.submitAttempts = (run.submitAttempts ?? 0) + 1;
  run.cancelled = run.cancelled ?? false;
  save(state);
  const snap = snapshot(job.id, run.cancelled ? { ...run, status: "canceled" } : run);
  process.stdout.write(JSON.stringify({ jobId: job.id, runId: job.id, status: "queued", reason: "awaiting-capacity", seq: 1, cursor: encodeCursor(job.id, 0), wakeTarget: job.callback && job.callback.ref }) + "\\n");
} else if (command === "status") {
  const jobId = argv[1];
  const run = state.runs[jobId];
  if (!run) fail("job_not_found", "job not found");
  if (run.job.owner.id !== process.env.AGENT_RUNNER_OWNER_ID) fail("owner_unauthorized", "owner authentication failed");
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
  if (run.job.owner.id !== process.env.AGENT_RUNNER_OWNER_ID) fail("owner_unauthorized", "owner authentication failed");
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
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-runner-dispatcher-case-"));
  stateDir = path.join(scratch, "fake-dispatcher");
  fs.mkdirSync(stateDir, { recursive: true });
  writeFakeCli();
});

beforeEach(() => {
  savedEnv = Object.fromEntries(RUNNER_ENV_KEYS.map((k) => [k, process.env[k]]));
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ runs: {}, calls: [] }));
  writeScripts({});
  setDown(false);
  process.env.AGENT_DEALER_RUNNER_BIN = fakeBin;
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
    cwd: dir,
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

test("submit, cursor poll and success drive the production adapter with stable identity", async () => {
  const { issue, session } = attemptSession();
  const input = spawnInputFor(session.id, issue.id);
  const result = await createRemoteSpawn(getRunnerJobClient(), { pollIntervalMs: 1 })(input);

  assert.equal(result.exitCode, 0);
  assert.equal(result.runner?.jobId, `dealer:${session.id}`);
  assert.equal(result.runner?.ref, `refs/heads/runner/${issue.id}/${session.id}`);
  assert.equal(result.runner?.headSha, FAKE_HEAD);
  assert.equal(result.runner?.baseSha, BASE_SHA);
  assert.match(result.transcript, /hello from runner\nsecond chunk\n/);

  const state = readState();
  const run = state.runs[`dealer:${session.id}`];
  assert.ok(run, "fake dispatcher received the job");
  assert.equal(run.submitAttempts, 1);
  const wire = run.job;
  assert.equal(wire.id, `dealer:${session.id}`);
  assert.equal(wire.idempotencyKey, `dealer:${session.id}`);
  assert.equal(wire.owner.id, OWNER_ID);
  assert.equal(wire.grantId, GRANT_ID);
  assert.equal(wire.mode, "edit");
  assert.deepEqual(wire.requiredScopes, ["job.edit"]);
  assert.equal(wire.workspace.repository, "acme/app");
  assert.equal(wire.workspace.ref, BASE_SHA);
  assert.equal(wire.workspace.path, undefined, "no coordinator local path rides the wire job");
  assert.equal(wire.constraints.labels.host, "vps", "default attempts stay pinned to host:vps");
  assert.equal(wire.constraints.remote, undefined);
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

test("restart resumes from the persisted cursor without duplicate submission or replay", async () => {
  const { issue, session } = attemptSession();
  writeScripts({ [`dealer:${session.id}`]: "staged" });
  const input = spawnInputFor(session.id, issue.id);
  let sleeps = 0;
  const crashingSpawn = createRemoteSpawn(getRunnerJobClient(), {
    pollIntervalMs: 1,
    pollSleep: async () => {
      sleeps += 1;
      if (sleeps >= 2) throw new Error("simulated coordinator restart");
    },
  });
  await assert.rejects(crashingSpawn(input), /simulated coordinator restart/);
  const mid = readRunnerState(session.id);
  assert.equal(mid?.jobId, `dealer:${session.id}`);
  assert.ok((mid?.cursor ?? 0) >= 2, "cursor persisted before the crash");

  const resumed = await createRemoteSpawn(getRunnerJobClient(), { pollIntervalMs: 1 })(input);
  assert.equal(resumed.exitCode, 0);
  assert.equal(resumed.runner?.headSha, FAKE_HEAD);
  const run = readState().runs[`dealer:${session.id}`];
  assert.equal(run.submitAttempts, 1, "restart adopted the persisted job instead of resubmitting");
  // Log chunks appended exactly once across both invocations.
  assert.equal(resumed.transcript, "hello from runner\nsecond chunk\n");
  assert.equal(readRunnerState(session.id)?.cursor, 5);
});

test("abort forwards cancel to the dispatcher and persists cancelled state", async () => {
  const { issue, session } = attemptSession();
  writeScripts({ [`dealer:${session.id}`]: "staged" });
  const input = spawnInputFor(session.id, issue.id);
  const controller = new AbortController();
  input.signal = controller.signal;
  const spawn = createRemoteSpawn(getRunnerJobClient(), {
    pollIntervalMs: 1,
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
  const lostResult = await createRemoteSpawn(getRunnerJobClient(), { pollIntervalMs: 1 })(
    spawnInputFor(lost.session.id, lost.issue.id)
  );
  assert.equal(lostResult.exitCode, 1);
  assert.equal(lostResult.runner?.lost, true);
  assert.equal(readState().runs[`dealer:${lost.session.id}`].submitAttempts, 1);

  const failed = attemptSession();
  writeScripts({ [`dealer:${failed.session.id}`]: "failed" });
  const failedResult = await createRemoteSpawn(getRunnerJobClient(), { pollIntervalMs: 1 })(
    spawnInputFor(failed.session.id, failed.issue.id)
  );
  assert.equal(failedResult.exitCode, 1);
  assert.equal(failedResult.runner?.headSha, null);
  assert.equal(readState().runs[`dealer:${failed.session.id}`].submitAttempts, 1);
});

test("unavailable dispatcher: transient submit retry on the persisted job id, abort-bounded, no local fallback", async () => {
  const { issue, session } = attemptSession();
  setDown(true);
  const controller = new AbortController();
  const input = spawnInputFor(session.id, issue.id);
  input.signal = controller.signal;
  let sleeps = 0;
  const spawn = createRemoteSpawn(getRunnerJobClient(), {
    pollIntervalMs: 1,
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

test("placement matrix: portable coding attempt matches host:mac; control and local-path work stay host:vps", async () => {
  // Pure resolution matrix.
  const base = {
    role: "developer" as const,
    runtime: "claude_code",
    repo: "github.com/acme/app",
    baseSha: BASE_SHA,
    runnerWorkspace: "disposable-repo" as const,
    runnerCapabilities: ["agent"],
  };
  assert.equal(resolveRunnerPlacement({ ...base, portable: true }), "host:mac");
  assert.equal(resolveRunnerPlacement({ ...base }), "host:vps");
  assert.equal(resolveRunnerPlacement({ ...base, role: "reviewer" }), "host:vps");
  assert.equal(resolveRunnerPlacement({ ...base, role: "operator" }), "host:vps");
  assert.equal(resolveRunnerPlacement({ ...base, role: "verification" }), "host:vps");
  assert.equal(resolveRunnerPlacement({ ...base, runnerWorkspace: "local-path" }), "host:vps");

  // Wire-level: a portable developer attempt carries host:mac + remote opt-in.
  const portable = attemptSession();
  const portableResult = await createRemoteSpawn(getRunnerJobClient(), { pollIntervalMs: 1 })(
    spawnInputFor(portable.session.id, portable.issue.id, { portable: true, runnerCapabilities: ["agent"] })
  );
  assert.equal(portableResult.exitCode, 0);
  const portableWire = readState().runs[`dealer:${portable.session.id}`].job;
  assert.equal(portableWire.constraints.labels.host, "mac");
  assert.equal(portableWire.constraints.remote, true);
  assert.deepEqual(portableWire.constraints.capabilities, ["agent"]);

  // Wire-level: reviewer (control) work stays pinned even if portable is requested
  // through the pure resolver default path — no, portable reviewer is unsafe:
  // covered as rejection below. Operator (queue/stall control) defaults to vps.
  const operator = attemptSession("operator");
  const opInput = spawnInputFor(operator.session.id, operator.issue.id, { role: "operator", deckGrantProfile: "edit" });
  const opResult = await createRemoteSpawn(getRunnerJobClient(), { pollIntervalMs: 1 })(opInput);
  assert.equal(opResult.exitCode, 0);
  assert.equal(readState().runs[`dealer:${operator.session.id}`].job.constraints.labels.host, "vps");
});

test("unsafe portable inputs are rejected before any submission", async () => {
  const cases: Array<{ name: string; input: Record<string, unknown> }> = [
    { name: "reviewer control work", input: { role: "reviewer", deckGrantProfile: "readonly", portable: true, runnerCapabilities: ["agent"] } },
    { name: "local-path workspace", input: { portable: true, runnerWorkspace: "local-path", runnerCapabilities: ["agent"] } },
    { name: "unknown capability", input: { portable: true, runnerCapabilities: ["gpu"] } },
    { name: "missing capabilities", input: { portable: true } },
    { name: "non-repo workspace", input: { portable: true, runnerCapabilities: ["agent"], repo: "/srv/local/checkout" } },
    { name: "missing base sha", input: { portable: true, runnerCapabilities: ["agent"], baseSha: null } },
    { name: "deck-bound muse runtime", input: { portable: true, runnerCapabilities: ["agent"], runtime: "muse_code" } },
  ];
  for (const c of cases) {
    const { issue, session } = attemptSession();
    const input = spawnInputFor(session.id, issue.id, c.input);
    await assert.rejects(
      createRemoteSpawn(getRunnerJobClient(), { pollIntervalMs: 1 })(input),
      /unsafe portable/,
      c.name
    );
    assert.equal(readState().runs[`dealer:${session.id}`], undefined, `${c.name}: nothing submitted`);
  }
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
