#!/usr/bin/env node
// NOT-181: a fake `muse` for tests and CI — never calls the paid service. Point MUSE_CLI at this
// file. It speaks just enough of the pinned `muse exec --json` contract (NOT-177): one JSON envelope
// per stdout line, a session log with `model_completed` usage under $XDG_DATA_HOME, exit codes.
//
// FAKE_MUSE_SCENARIO picks the behaviour (default `success`); FAKE_MUSE_RECORD, when set, is a file
// the invocation (argv, cwd, XDG dirs, the settings.json it found) is written to.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);

// NOT-270: the real `muse` binary also serves a long-lived JSON-RPC `serve` host (a completely
// different stdio protocol this fixture never implements). Without this guard, a background
// capacity-host spawn racing a real developer session would run the `exec`-shaped scenario below
// under `serve` argv, clobbering FAKE_MUSE_RECORD non-deterministically. Fail fast and cleanly
// instead, exactly like a real host this fixture can't speak to — callers already treat that as a
// normal pre-admission failure and fall back to the `exec` lane.
if (argv[0] === "serve") {
  process.stderr.write("fake-muse: serve not implemented by this exec-only fixture\n");
  process.exit(1);
}

// NOT-277: `muse --version`. FAKE_MUSE_VERSION_FILE (when set) is read on every call, so a test can
// "update" the binary between the probe session and the version re-read.
if (argv[0] === "--version") {
  const file = process.env.FAKE_MUSE_VERSION_FILE;
  const version = file ? fs.readFileSync(file, "utf8").trim() : (process.env.FAKE_MUSE_VERSION ?? "0.0.0-R0.1");
  process.stdout.write(`Muse Code ${version.split("-")[0]} (${version})\n`);
  process.exit(0);
}

const flag = (name) => argv[argv.indexOf(name) + 1];
const sessionId = flag("--session-id");
const model = flag("--model");
const scenario = process.env.FAKE_MUSE_SCENARIO ?? "success";
const RUN = "run-primary";

if (process.env.FAKE_MUSE_RECORD) {
  const cfg = process.env.XDG_CONFIG_HOME;
  const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
  // NOT-278: stdin is drained to a length only (an API key delivered via --api-key-stdin must
  // never land in the record), and ambient env is recorded as presence booleans — the exec lane
  // passes the exact attempt env, so sentinel vars set by the test must be absent here.
  let stdinBytes = 0;
  try {
    stdinBytes = process.stdin.isTTY ? 0 : fs.readFileSync(0, "utf8").length;
  } catch {
    stdinBytes = 0;
  }
  const authPath = cfg ? path.join(cfg, "muse", "auth.json") : null;
  let authSymlink = false;
  try {
    authSymlink = authPath ? fs.lstatSync(authPath).isSymbolicLink() : false;
  } catch {
    authSymlink = false;
  }
  fs.writeFileSync(
    process.env.FAKE_MUSE_RECORD,
    JSON.stringify({
      argv,
      cwd: process.cwd(),
      // The coordinator removes the worktree after the turn, so resolve the real path now,
      // while it still exists — assertions run after cleanup.
      cwdReal: fs.realpathSync(process.cwd()),
      xdgConfigHome: cfg,
      xdgDataHome: process.env.XDG_DATA_HOME,
      noAutoUpdate: process.env.MUSE_NO_AUTO_UPDATE,
      settings: cfg ? read(path.join(cfg, "muse", "settings.json")) : null,
      authLinked: authPath ? fs.existsSync(authPath) : false,
      authSymlink,
      apiKeyStdin: argv.includes("--api-key-stdin"),
      stdinBytes,
      envLeak: {
        META_API_KEY: "META_API_KEY" in process.env,
        MUSE_SENTINEL: "MUSE_SENTINEL" in process.env,
        CODEX_HOME: "CODEX_HOME" in process.env,
        DEALER_MUSE_SENTINEL: "DEALER_MUSE_SENTINEL" in process.env,
      },
      porcelain: execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }),
    })
  );
}

const envelope = (payloadType, payload) =>
  JSON.stringify({
    schema_version: 1,
    stream: { kind: "session", id: sessionId },
    payload_type: payloadType,
    payload: { run_stream: { kind: "run", id: RUN }, ...payload },
  });
const emit = (payloadType, payload) => process.stdout.write(`${envelope(payloadType, payload)}\n`);
const tool = (name, callId) => {
  emit("task.lifecycle.side_effect_intent", {
    event: { operation: `tool:${name}`, idempotency_key: `tool:${callId}`, task_id: `task-${callId}` },
  });
  emit("tool.result", { call_id: callId, correlation_facts: { outcome: "success", tool_name: name } });
};
const completed = (text) => emit("run.terminal.completed", { terminal: "completed", text, reason: null });
const failed = (reason) => emit("run.terminal.failed", { terminal: "failed", text: "", reason });

/** The session log is where Muse keeps usage and the server-confirmed model. */
function writeSessionLog({ usage, confirmedModel = model } = {}) {
  const dir = path.join(process.env.XDG_DATA_HOME, "muse", "sessions", "2026", "09", "20", sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const event = { kind: "model_completed", duration_ms: 1500, ...(confirmedModel ? { model: confirmedModel } : {}) };
  if (usage) event.usage = usage;
  fs.writeFileSync(
    path.join(dir, "session.jsonl"),
    `${JSON.stringify({
      schema_version: 1,
      stream: { kind: "session", id: sessionId },
      payload_type: "runtime.session",
      payload: { kind: "run", run_id: RUN, event },
    })}\n`
  );
}

const USAGE = { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 50, cache_write_tokens: 0, reasoning_tokens: 10 };

function commitFeature() {
  fs.writeFileSync(path.join(process.cwd(), "feature.txt"), "implemented\n");
  // `add .` would stage the per-attempt config dir if the coordinator had not excluded it.
  execFileSync("git", ["add", "."]);
  execFileSync("git", ["-c", "user.email=muse@test", "-c", "user.name=Muse", "commit", "-q", "-m", "implement"]);
}

switch (scenario) {
  case "success":
  case "success-no-usage": {
    tool("bash", "call-1");
    commitFeature();
    writeSessionLog({ usage: scenario === "success" ? USAGE : undefined });
    completed("Implementation conclusion: added the widget.");
    break;
  }
  case "smoke": {
    // What scripts/muse-smoke.mts asks for, so the smoke script itself can be checked without Meta.
    tool("bash", "call-1");
    fs.writeFileSync(path.join(process.cwd(), "hello.txt"), "hello from muse\n");
    execFileSync("git", ["add", "."]);
    execFileSync("git", ["-c", "user.email=muse@test", "-c", "user.name=Muse", "commit", "-q", "-m", "hello"]);
    writeSessionLog({ usage: USAGE });
    completed("Created hello.txt.");
    break;
  }
  case "capability-shell-then-hang":
  case "capability-shell-then-fail": {
    // NOT-277: the shell ran (result.txt is correct) but the session never completes cleanly.
    tool("bash", "call-1");
    execFileSync("sh", ["probe.sh"]);
    if (scenario === "capability-shell-then-hang") {
      setInterval(() => {}, 1000);
      break;
    }
    writeSessionLog({ usage: USAGE });
    failed("provider error after tool call");
    process.exit(1);
    break;
  }
  case "capability-shell":
  case "capability-no-shell": {
    // NOT-277: the developer-capability probe (adapters/muse-capability.ts). A capable build runs
    // its shell command; a build that lost shell access just answers without a tool call.
    if (scenario === "capability-shell") {
      tool("bash", "call-1");
      execFileSync("sh", ["probe.sh"]);
    }
    if (process.env.FAKE_MUSE_UPDATE_TO && process.env.FAKE_MUSE_VERSION_FILE) {
      fs.writeFileSync(process.env.FAKE_MUSE_VERSION_FILE, process.env.FAKE_MUSE_UPDATE_TO);
    }
    writeSessionLog({ usage: USAGE });
    completed("DONE");
    break;
  }
  case "capability-sandbox-failure": {
    // NOT-641: the host cannot start Muse's sandbox (e.g. AppArmor blocking unprivileged
    // user namespaces). The model attempts the shell, the sandbox fails, result.txt is
    // never written, and the session still completes cleanly. The bwrap error lives in
    // the tool output only (stdout envelope text) — never stderr — so the probe must
    // read the raw session log to classify it as a host problem, not `missing`.
    emit("task.lifecycle.side_effect_intent", {
      event: { operation: "tool:bash", idempotency_key: "tool:call-1", task_id: "task-call-1" },
    });
    emit("tool.result", {
      call_id: "call-1",
      text: JSON.stringify({
        chunk_id: "exec-1-1",
        command: "sh probe.sh",
        description: "Run probe shell command",
        exit_code: 1,
        terminal_status: "failed",
        terminal_reason: "process exited with status 1",
        output: "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n",
        original_output_bytes: 62,
        original_output_tokens: 16,
        truncated: false,
      }),
      correlation_facts: { outcome: "failure", tool_name: "bash" },
    });
    writeSessionLog({ usage: USAGE });
    completed("DONE");
    break;
  }
  case "capability-model-access": {
    // NOT-1191: Muse refuses the requested model ("does not exist or you lack access") —
    // the run fails before any shell call, no session log names a confirmed model, and the
    // refusal text lives in the failed terminal's reason. The probe must classify this as
    // a model availability/access problem, never `missing` (a shell regression).
    failed(`model ${model} does not exist or you lack access`);
    process.exit(1);
    break;
  }
  case "cron": {
    tool("cron_create", "call-1");
    commitFeature();
    writeSessionLog({ usage: USAGE });
    completed("Scheduled a job.");
    break;
  }
  case "cron-list": {
    tool("cron_list", "call-1");
    writeSessionLog({ usage: USAGE });
    completed("Listed jobs.");
    break;
  }
  case "wrong-model": {
    tool("bash", "call-1");
    commitFeature();
    // NOT-919: FAKE_MUSE_CONFIRMED_MODEL picks which other model the runtime "confirms".
    writeSessionLog({ usage: USAGE, confirmedModel: process.env.FAKE_MUSE_CONFIRMED_MODEL ?? "some-other-model" });
    completed("Implementation conclusion: added the widget.");
    break;
  }
  case "unconfirmed-model": {
    // NOT-919: the run completes but the session log never names the model that served it.
    tool("bash", "call-1");
    commitFeature();
    writeSessionLog({ usage: USAGE, confirmedModel: null });
    completed("Implementation conclusion: added the widget.");
    break;
  }
  case "auth": {
    // Startup failure: stderr only, empty stdout (NOT-177 probe 10, cold catalog).
    process.stderr.write("missing meta credentials: run muse login or set META_API_KEY\n");
    process.exit(1);
    break;
  }
  case "usage-cap": {
    writeSessionLog({ usage: USAGE });
    failed("usage limit reached for this account");
    process.exit(1);
    break;
  }
  case "hang": {
    setInterval(() => {}, 1000);
    break;
  }
  case "transport-linger": {
    // NOT-342: the run already failed (provider transport) but the process stays alive.
    failed("transport error [net-timeout]: timed out waiting for response data (meta stream)");
    setInterval(() => {}, 1000);
    break;
  }
  case "completed-linger": {
    writeSessionLog({ usage: USAGE });
    completed("Implementation conclusion: added the widget.");
    setInterval(() => {}, 1000);
    break;
  }
  case "cron-terminal-then-primary-linger": {
    // NOT-342 repair: a cron run can terminal before the primary. The primary's
    // terminal must arm the grace — not the cron's. Emit primary link, cron link,
    // cron completed, then keep the process alive with no primary terminal.
    const cronRun = "run-cron";
    const envFor = (runId, payloadType, payload) =>
      JSON.stringify({
        schema_version: 1,
        stream: { kind: "session", id: sessionId },
        payload_type: payloadType,
        payload: { run_stream: { kind: "run", id: runId }, ...payload },
      });
    process.stdout.write(`${envFor(RUN, "session.run.linked", {})}\n`);
    process.stdout.write(`${envFor(cronRun, "session.run.linked", {})}\n`);
    process.stdout.write(
      `${envFor(cronRun, "run.terminal.completed", { terminal: "completed", text: "cron done", reason: null })}\n`
    );
    setInterval(() => {}, 1000);
    break;
  }
  default:
    process.stderr.write(`fake-muse: unknown scenario ${scenario}\n`);
    process.exit(2);
}
