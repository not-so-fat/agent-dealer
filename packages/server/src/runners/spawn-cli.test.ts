// Regression test for a crash discovered live on the very first real (non-fixture) dev
// session: `finish()` called `logStream.end()` and then, if the child produced any
// stderr, `logStream.write(...)` on the now-ended stream -- ERR_STREAM_WRITE_AFTER_END,
// an unhandled stream 'error' event, which crashes the entire coordinator process (every
// fixture-based test's fake spawn never wrote real stderr, so this path was never
// exercised until a real CLI invocation hit it).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeArgv, spawnCli } from "./spawn-cli.js";
import { buildEmberClaudeEnv } from "./ember-claude.js";
import {
  DEALER_WORKER_GUARD_BIN_ENV,
  DEALER_WORKER_SANDBOX_ENV,
  workerGuardBinDir,
} from "../worker/production-deck-guard.js";
import { removeSessionScratchDir, sessionScratchDir } from "../session-scratch.js";

test("spawnCli does not crash when the child process writes to stderr", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");

  const result = await spawnCli(
    "test-run-stderr",
    "sh",
    ["-c", "echo out-line; echo err-line 1>&2"],
    process.cwd(),
    { logPath, timeoutMs: 5000 }
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.match(result.transcript, /out-line/);

  // The stderr section was actually appended to the log file, not lost -- proves the
  // write happened before end(), not just that it failed to throw.
  const logged = fs.readFileSync(logPath, "utf8");
  assert.match(logged, /out-line/);
  assert.match(logged, /--- stderr ---/);
  assert.match(logged, /err-line/);
});

test("spawnCli does not crash when the child writes only stdout (no stderr)", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");

  const result = await spawnCli("test-run-nostderr", "sh", ["-c", "echo out-only"], process.cwd(), {
    logPath,
    timeoutMs: 5000,
  });

  assert.equal(result.exitCode, 0);
  assert.match(result.transcript, /out-only/);
  const logged = fs.readFileSync(logPath, "utf8");
  assert.doesNotMatch(logged, /--- stderr ---/);
});

// PR #27 review, round 2: waiting for finish()/error on the write stream only helps if
// those listeners are attached before the stream already failed. A stream that errors
// (and self-destroys) BEFORE the child closes -- e.g. ENOENT opening the log file --
// never emits either event again once end() is called, so a naive wait-then-resolve
// would hang forever, leaking the spawn slot. Set a short per-test timeout so a
// regression fails fast instead of hanging the whole suite.
test(
  "spawnCli still resolves (does not hang) when the log stream already errored before the child closed",
  { timeout: 5000 },
  async () => {
    // A path whose parent directory doesn't exist -- fs.createWriteStream fails with
    // ENOENT almost immediately, well before this "sleep" child exits.
    const logPath = path.join(os.tmpdir(), `dealer-spawn-cli-missing-${Date.now()}`, "nested", "out.ndjson");

    const result = await spawnCli("test-run-stream-error", "sh", ["-c", "sleep 0.2; echo done"], process.cwd(), {
      logPath,
      timeoutMs: 5000,
    });

    assert.equal(result.exitCode, 0);
    assert.match(result.transcript, /done/, "the in-memory transcript is unaffected by the log file write failing");
  }
);

// NOT-126: an attempt that loses its lease aborts, but the abort used to stop at the
// handler -- the spawned CLI kept running, kept editing the worktree, and the successor
// attempt was then handed that same worktree, so two live agents shared one tree. These
// use `process.execPath` rather than `sh -c '... sleep 30'` deliberately: a shell's
// orphaned grandchild inherits the stdout pipe and holds it open, so 'close' would not
// fire promptly and the test would pass for the wrong reason.
const nodeChild = (body: string) => ({ cmd: process.execPath, args: ["-e", body] });

async function waitForStart(logPath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (fs.readFileSync(logPath, "utf8").includes("started")) return;
    } catch {
      // The log file is created asynchronously by the write stream -- keep polling.
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("child never reported that it had started");
}

test("spawnCli terminates the child when the attempt is aborted", { timeout: 15_000 }, async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const { cmd, args } = nodeChild("console.log('started'); setInterval(() => {}, 1000);");
  const controller = new AbortController();

  const startedAt = Date.now();
  // timeoutMs is deliberately far longer than the test timeout: if the abort does not
  // kill the child, nothing else will, and this test fails by timing out.
  const promise = spawnCli("test-run-abort", cmd, args, process.cwd(), {
    logPath,
    timeoutMs: 600_000,
    signal: controller.signal,
  });

  await waitForStart(logPath);
  controller.abort();
  const result = await promise;

  assert.ok(Date.now() - startedAt < 15_000, "resolved on the abort, not on the 10-minute timeout");
  assert.equal(result.timedOut, false, "an abort is a lost lease, not a wall-clock timeout");
  assert.match(result.transcript, /started/, "output produced before the abort is still returned");
});

test("spawnCli escalates to SIGKILL when the child ignores SIGTERM", { timeout: 15_000 }, async () => {
  const previous = process.env.SPAWN_ABORT_KILL_GRACE_MS;
  process.env.SPAWN_ABORT_KILL_GRACE_MS = "250";
  try {
    const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
    const { cmd, args } = nodeChild(
      "process.on('SIGTERM', () => {}); console.log('started'); setInterval(() => {}, 1000);"
    );
    const controller = new AbortController();

    const promise = spawnCli("test-run-abort-sigkill", cmd, args, process.cwd(), {
      logPath,
      timeoutMs: 600_000,
      signal: controller.signal,
    });

    await waitForStart(logPath);
    controller.abort();
    // Only the SIGKILL backstop can end this child -- it swallows SIGTERM outright.
    const result = await promise;
    assert.equal(result.timedOut, false);
  } finally {
    if (previous === undefined) delete process.env.SPAWN_ABORT_KILL_GRACE_MS;
    else process.env.SPAWN_ABORT_KILL_GRACE_MS = previous;
  }
});

// NOT-225: a NUL byte in any argv entry used to make spawn() throw
// ERR_INVALID_ARG_VALUE synchronously (no process, no pid, no log), which killed
// every reviewer session whose prompt embedded a PR diff containing a raw NUL.
// spawnCli must start anyway, with the visible six-character `\u0000` text where
// the byte was.
test("spawnCli starts when an arg contains a NUL byte, with the escaped text in the transcript", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");

  const result = await spawnCli(
    "test-run-nul",
    process.execPath,
    ["-e", "console.log(process.argv[1])", "a\0b"],
    process.cwd(),
    { logPath, timeoutMs: 5000 }
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.ok(result.transcript.includes("a\\u0000b"), `expected the escaped text, got: ${JSON.stringify(result.transcript)}`);
  assert.ok(!result.transcript.includes("\0"), "no raw NUL may reach the child or the transcript");
});

test("sanitizeArgv leaves NUL-free args byte-identical (no re-encoding)", () => {
  const args = ["-p", "plain", "", "héllo😀", "--max-model-steps=10"];
  const out = sanitizeArgv(args);
  assert.deepEqual(out, args);
  assert.notStrictEqual(out, args, "a new array is returned");
  for (let i = 0; i < args.length; i++) {
    assert.strictEqual(out[i], args[i], `arg ${i} must be the identical string, not a copy`);
  }
  assert.deepEqual(sanitizeArgv([]), []);
});

test("sanitizeArgv replaces every NUL with the visible six-character escape", () => {
  assert.deepEqual(sanitizeArgv(["a\0b"]), ["a\\u0000b"]);
  assert.deepEqual(sanitizeArgv(["a\0b\0c"]), ["a\\u0000b\\u0000c"]);
  assert.deepEqual(sanitizeArgv(["\0"]), ["\\u0000"]);
  assert.deepEqual(sanitizeArgv(["ok", "x\0y", "ok"]), ["ok", "x\\u0000y", "ok"]);
});

test("spawnCli runs normally when an un-aborted signal is supplied", { timeout: 10_000 }, async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const controller = new AbortController();

  const result = await spawnCli("test-run-abort-unused", "sh", ["-c", "echo untouched"], process.cwd(), {
    logPath,
    timeoutMs: 5000,
    signal: controller.signal,
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.match(result.transcript, /untouched/);
});

// NOT-278: the Muse exec lane passes the approved attempt.env exactly — ambient
// META_API_KEY, MUSE_*, CODEX_HOME, and unrelated variables must not reach the child.
test("spawnCli exactEnv delivers only the supplied environment", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-"));
  const logPath = path.join(dir, "out.ndjson");
  process.env.DEALER_SPAWN_CLI_AMBIENT_PROBE = "ambient-leaks";
  process.env.MUSE_PROBE_SHOULD_NOT_ARRIVE = "1";
  try {
    const result = await spawnCli(
      "test-run-exact-env",
      process.execPath,
      ["-e", "console.log(JSON.stringify(process.env))"],
      process.cwd(),
      { logPath, timeoutMs: 5000, env: { EXACT_ONLY: "yes" }, exactEnv: true }
    );
    assert.equal(result.exitCode, 0);
    const childEnv = JSON.parse(result.transcript) as Record<string, string>;
    assert.equal(childEnv.EXACT_ONLY, "yes");
    assert.equal("DEALER_SPAWN_CLI_AMBIENT_PROBE" in childEnv, false);
    assert.equal("MUSE_PROBE_SHOULD_NOT_ARRIVE" in childEnv, false);
    assert.equal("META_API_KEY" in childEnv, false);
    for (const key of Object.keys(childEnv)) {
      assert.equal(key.startsWith("MUSE_"), false, key);
      assert.equal(key.startsWith("CODEX_"), false, key);
    }
  } finally {
    delete process.env.DEALER_SPAWN_CLI_AMBIENT_PROBE;
    delete process.env.MUSE_PROBE_SHOULD_NOT_ARRIVE;
  }
});

// NOT-1335: the default merge is a positive allowlist, not the daemon's whole
// env — login/path keys (PATH/HOME) and LC_* pass, daemon secrets and
// unrelated sentinels do not, and the caller overlay always lands.
test("spawnCli inherits only the allowlisted ambient env by default (NOT-1335)", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const saved: Record<string, string | undefined> = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    LC_DEALER_PROBE: process.env.LC_DEALER_PROBE,
  };
  process.env.HOME = "/dealer-home-probe-1335";
  process.env.PATH = "/dealer-path-probe-1335";
  process.env.LC_DEALER_PROBE = "locale-ok";
  process.env.DEALER_SPAWN_CLI_AMBIENT_PROBE = "ambient-present";
  process.env.LINEAR_API_KEY = "lin-sentinel-1335";
  process.env.AGENT_DEALER_API_TOKEN = "admin-sentinel-1335";
  try {
    const result = await spawnCli(
      "test-run-merged-env",
      process.execPath,
      ["-e", "console.log(JSON.stringify(process.env))"],
      process.cwd(),
      { logPath, timeoutMs: 5000, env: { MERGED_ONLY: "yes" } }
    );
    assert.equal(result.exitCode, 0);
    const childEnv = JSON.parse(result.transcript) as Record<string, string>;
    assert.equal(childEnv.HOME, "/dealer-home-probe-1335", "allowlisted HOME (login path) survives");
    assert.equal(childEnv.PATH, "/dealer-path-probe-1335", "allowlisted PATH survives");
    assert.equal(childEnv.LC_DEALER_PROBE, "locale-ok", "allowlisted LC_* locale var survives");
    assert.equal(childEnv.MERGED_ONLY, "yes", "explicit caller overlay survives");
    assert.equal("DEALER_SPAWN_CLI_AMBIENT_PROBE" in childEnv, false, "unrelated ambient var is dropped");
    assert.equal("LINEAR_API_KEY" in childEnv, false, "daemon credential is dropped");
    assert.equal("AGENT_DEALER_API_TOKEN" in childEnv, false, "admin credential is dropped");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete process.env.DEALER_SPAWN_CLI_AMBIENT_PROBE;
    delete process.env.LINEAR_API_KEY;
    delete process.env.AGENT_DEALER_API_TOKEN;
  }
});

// NOT-1335: actual child environments across the runtime profile spawn shapes
// funnelled through spawnCli — the ordinary merged path (claude/codex/cursor
// developer spawns), the Ember overlay shape (claude_code + Meta env), and
// the Muse exactEnv shape (approved attempt.env only). Daemon sentinels
// never arrive in any shape; approved login (`HOME`), deck (`CODEX_HOME`),
// Ember (`ANTHROPIC_*` overlay) and sandbox inputs survive; the session
// scratch root wins over a stale caller TMPDIR in both modes.
// Assertion order is deliberate: every preservation check (criterion 2:
// approved inputs survive, scratch wins, exactEnv stays exact) runs before
// the sentinel-absence checks (criterion 1), so a pre-fix run exercises the
// preservation block first — it passed before the fix (whole-env merge and
// already-exact exactEnv) and guards the allowlist against regressions.
test("spawnCli child env across runtime profiles: sentinels absent, approved inputs survive, scratch wins, exactEnv stays exact (NOT-1335)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-1335-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionId = "00000000-0000-4000-8000-000000001335";
  t.after(() => removeSessionScratchDir(sessionId));
  const scratch = sessionScratchDir(sessionId);

  const SENTINELS = [
    "LINEAR_API_KEY",
    "AGENT_DEALER_DAEMON_SECRET",
    "AGENT_DEALER_API_TOKEN",
    "META_API_KEY",
    "GITHUB_TOKEN",
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of [...SENTINELS, "ANTHROPIC_API_KEY", "LC_DEALER_PROBE"]) saved.set(key, process.env[key]);
  for (const key of SENTINELS) process.env[key] = `${key.toLowerCase()}-sentinel-1335`;
  process.env.ANTHROPIC_API_KEY = "anthropic-ambient-sentinel-1335";
  process.env.LC_DEALER_PROBE = "locale-ok";
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  let seq = 0;
  const childEnvFor = async (opts: {
    sessionId?: string;
    exactEnv?: boolean;
    env?: Record<string, string | undefined>;
  }): Promise<Record<string, string>> => {
    seq += 1;
    const result = await spawnCli(
      `test-run-1335-${seq}`,
      process.execPath,
      ["-e", "console.log(JSON.stringify(process.env))"],
      process.cwd(),
      { logPath: path.join(dir, `out-${seq}.ndjson`), timeoutMs: 5000, ...opts }
    );
    assert.equal(result.exitCode, 0);
    return JSON.parse(result.transcript) as Record<string, string>;
  };
  const assertSentinelsAbsent = (env: Record<string, string>, label: string) => {
    for (const key of SENTINELS) assert.equal(key in env, false, `${label}: ${key} must not reach the child`);
  };

  // Criterion 2 (preservation) first, all profiles: approved inputs survive,
  // session scratch wins, exactEnv stays exact. Criterion 1 sentinel checks
  // are grouped at the end of this test.
  // Ordinary merged path with a session: explicit deck CODEX_HOME and the
  // Dealer sandbox/scratch overlay arrive.
  const merged = await childEnvFor({
    sessionId,
    env: { CODEX_HOME: "/attempt/codex-home", TMPDIR: "/stale-tmpdir" },
  });
  assert.equal(merged.CODEX_HOME, "/attempt/codex-home", "merged: explicit deck CODEX_HOME survives");
  assert.equal(merged.HOME, process.env.HOME, "merged: HOME login path survives");
  assert.equal(merged.LC_DEALER_PROBE, "locale-ok", "merged: LC_* locale var survives");
  assert.equal(merged.TMPDIR, scratch, "merged: session scratch wins over a stale caller TMPDIR");
  assert.equal(merged.TMP, scratch, "merged: session scratch TMP wins");
  assert.equal(merged.TEMP, scratch, "merged: session scratch TEMP wins");
  assert.equal(merged[DEALER_WORKER_SANDBOX_ENV], "1", "merged: worker sandbox flag survives");
  assert.equal(merged[DEALER_WORKER_GUARD_BIN_ENV], workerGuardBinDir(), "merged: guard bin survives");
  assert.ok(
    merged.BASH_ENV?.endsWith("bash-env-guard.sh"),
    `merged: BASH_ENV sandbox hook survives, got ${merged.BASH_ENV}`
  );
  assert.ok(
    merged.PATH?.startsWith(`${workerGuardBinDir()}${path.delimiter}`),
    `merged: PATH carries the guard prepend, got ${merged.PATH}`
  );
  assert.ok(
    merged.PATH?.includes(process.env.PATH ?? "/usr/bin"),
    "merged: PATH retains the ambient tail under the guard prepend"
  );

  // Ember Dev shape: the real overlay builder's values and deletions ride
  // the same merged path — the Meta token lands, the ambient Anthropic key
  // and META_API_KEY are gone (overlay `undefined` deletion preserved).
  const ember = await childEnvFor({
    sessionId,
    env: buildEmberClaudeEnv({ apiKey: "meta-token-probe-1335", claudeConfigDir: "/attempt/claude-config" }),
  });

  assert.equal(ember.ANTHROPIC_AUTH_TOKEN, "meta-token-probe-1335", "ember: explicit Meta token overlay survives");
  assert.equal(ember.CLAUDE_CONFIG_DIR, "/attempt/claude-config", "ember: disposable config dir survives");
  assert.equal(ember.ANTHROPIC_BASE_URL, "https://api.meta.ai", "ember: base URL overlay survives");
  assert.equal("ANTHROPIC_API_KEY" in ember, false, "ember: overlay deletion drops the ambient Anthropic key");
  assert.equal(ember.TMPDIR, scratch, "ember: session scratch wins");

  // Muse exactEnv shape: exactly the approved attempt env plus Dealer's
  // scratch/sandbox vars — no ambient key (allowlisted or sentinel) is
  // merged back in.
  const exact = await childEnvFor({
    sessionId,
    exactEnv: true,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: "/attempt/home",
      XDG_CONFIG_HOME: "/attempt/config",
      XDG_DATA_HOME: "/attempt/data",
      MUSE_NO_AUTO_UPDATE: "1",
    },
  });

  assert.equal("LC_DEALER_PROBE" in exact, false, "exactEnv: allowlisted ambient keys are not merged back");
  assert.equal("ANTHROPIC_API_KEY" in exact, false, "exactEnv: ambient Anthropic key absent");
  assert.equal(exact.HOME, "/attempt/home", "exactEnv: approved attempt HOME, not the daemon's");
  assert.equal(exact.XDG_DATA_HOME, "/attempt/data", "exactEnv: approved XDG_DATA_HOME survives");
  assert.equal(exact.MUSE_NO_AUTO_UPDATE, "1", "exactEnv: approved Muse flag survives");
  assert.equal(exact.TMPDIR, scratch, "exactEnv: session scratch still wins");
  assert.ok(
    exact.PATH?.startsWith(`${workerGuardBinDir()}${path.delimiter}`) && exact.PATH?.endsWith("/usr/bin:/bin"),
    `exactEnv: sandbox PATH prepend over the approved PATH, got ${exact.PATH}`
  );
  assert.deepEqual(
    Object.keys(exact).sort(),
    [
      "PATH",
      "HOME",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "MUSE_NO_AUTO_UPDATE",
      "TMPDIR",
      "TMP",
      "TEMP",
      DEALER_WORKER_SANDBOX_ENV,
      DEALER_WORKER_GUARD_BIN_ENV,
      "BASH_ENV",
    ].sort(),
    "exactEnv: child gains only the approved env plus Dealer scratch/sandbox vars"
  );

  // Criterion 1 (leak): daemon sentinels and the ambient Anthropic key never
  // reach the child in any profile shape. This block is the pre-fix defect:
  // on the base merge the first check fails here, after every preservation
  // assertion above has already passed.
  assertSentinelsAbsent(merged, "merged");
  assert.equal("ANTHROPIC_API_KEY" in merged, false, "merged: ambient Anthropic key is not allowlisted");
  assertSentinelsAbsent(ember, "ember");
  assertSentinelsAbsent(exact, "exactEnv");
});

// NOT-278: the Muse API key travels on stdin only — written once, closed, never logged.
test("spawnCli stdin payload is delivered on stdin and never logged", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-"));
  const logPath = path.join(dir, "out.ndjson");
  const secret = `mk-test-secret-${Date.now()}`;
  const result = await spawnCli(
    "test-run-stdin",
    process.execPath,
    ["-e", "let b='';process.stdin.on('data',c=>b+=c).on('end',()=>console.log('got:'+b.length))"],
    process.cwd(),
    { logPath, timeoutMs: 5000, stdin: `${secret}\n` }
  );
  assert.equal(result.exitCode, 0);
  assert.match(result.transcript, new RegExp(`got:${secret.length + 1}`));
  const logged = fs.readFileSync(logPath, "utf8");
  assert.equal(logged.includes(secret), false);
  assert.equal(result.transcript.includes(secret), false);
});

test("spawnCli stdin close on an instantly-exiting child still settles", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const result = await spawnCli("test-run-stdin-early-exit", process.execPath, ["-e", "process.exit(3)"], process.cwd(), {
    logPath,
    timeoutMs: 5000,
    stdin: "payload-that-nobody-reads\n",
  });
  assert.equal(result.exitCode, 3);
  assert.equal(result.timedOut, false);
});

// NOT-307: a child that prints nothing for longer than idleTimeoutMs is killed like a
// wall-clock timeout (timedOut true) with the idle flag set — well before timeoutMs.
// Fake timers: the child is real (only the parent's clock is mocked), so the SIGTERM
// kill and the close event need real event-loop turns between mock advances.
test("spawnCli kills a silent child after idleTimeoutMs, well before timeoutMs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
    const { cmd, args } = nodeChild("setInterval(() => {}, 1000);");
    const promise = spawnCli("test-run-idle-kill", cmd, args, process.cwd(), {
      logPath,
      timeoutMs: 60_000,
      idleTimeoutMs: 250,
    });
    const flushIo = async (rounds: number) => {
      for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
    };
    t.mock.timers.tick(1000); // the 250ms idle bound fires; the 60s wall clock does not
    await flushIo(50); // let the SIGTERM kill land and the close event arrive
    t.mock.timers.tick(1000); // the finish(124) 500ms delay after the kill
    const result = await promise;
    assert.equal(result.timedOut, true, "an idle kill reads as a timeout downstream");
    assert.equal(result.idleTimedOut, true);
    assert.equal(result.transcript, "");
    assert.equal(result.firstOutputMs, null, "a silent child never produced output");
    assert.ok(
      typeof result.idleForMs === "number" && result.idleForMs >= 250,
      `idleForMs reports the observed silence, got ${result.idleForMs}`
    );
  } finally {
    t.mock.timers.reset();
  }
});

// NOT-307: a progressSource that keeps reporting fresh activity holds the watchdog off.
// The child prints once then idles forever; after forty idle windows of mock time it must
// still be alive (the abort below ends it — an idle kill would have beaten the abort).
test("spawnCli does not idle-kill while the progress source reports activity", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
    const { cmd, args } = nodeChild("console.log('started'); setInterval(() => {}, 1000);");
    const controller = new AbortController();
    const promise = spawnCli("test-run-idle-source", cmd, args, process.cwd(), {
      logPath,
      timeoutMs: 3_600_000,
      idleTimeoutMs: 250,
      progressSource: () => Date.now(),
      signal: controller.signal,
    });
    // Real-time wait for the child to actually print (mock-safe: no timer calls) —
    // otherwise the abort below can race child startup and prove nothing.
    for (let i = 0; i < 20000; i++) {
      try {
        if (fs.readFileSync(logPath, "utf8").includes("started")) break;
      } catch {
        // The log file is created asynchronously by the write stream — keep polling.
      }
      if (i === 19999) throw new Error("child never reported that it had started");
      await new Promise((r) => setImmediate(r));
    }
    for (let i = 0; i < 40; i++) {
      t.mock.timers.tick(250);
      await new Promise((r) => setImmediate(r));
    }
    controller.abort();
    const result = await promise;
    assert.equal(result.timedOut, false, "the abort ends it, not any timeout");
    assert.equal(result.idleTimedOut, false, "forty idle windows passed with no idle kill");
    assert.match(result.transcript, /started/);
  } finally {
    t.mock.timers.reset();
  }
});

// NOT-307: frequent stdout (faster than idleTimeoutMs, real timers) is progress — the
// child is never killed and the timing fields are populated.
test("spawnCli does not idle-kill a child that emits output more often than idleTimeoutMs", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const { cmd, args } = nodeChild(
    "let i = 0; const t = setInterval(() => { console.log('tick-' + i++); if (i >= 8) clearInterval(t); }, 50);"
  );
  const result = await spawnCli("test-run-idle-chatty", cmd, args, process.cwd(), {
    logPath,
    timeoutMs: 30_000,
    idleTimeoutMs: 500,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.idleTimedOut, false);
  assert.equal(result.idleForMs, null);
  assert.match(result.transcript, /tick-7/);
  assert.ok(
    typeof result.firstOutputMs === "number" && result.firstOutputMs >= 0,
    `firstOutputMs is measured, got ${result.firstOutputMs}`
  );
  assert.ok(result.lastActivityAt !== null, "lastActivityAt is recorded");
});

// NOT-307: the line hook reports each stdout line with a non-decreasing arrival time —
// the arrival stamps muse-spawn joins back to stream envelopes for per-event `ts`.
test("spawnCli onStdoutLine reports every line with arrival times", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const { cmd, args } = nodeChild(
    "console.log('line-one'); setTimeout(() => console.log('line-two'), 120);"
  );
  const seen: Array<{ line: string; atMs: number }> = [];
  const startedAt = Date.now();
  const result = await spawnCli("test-run-lines", cmd, args, process.cwd(), {
    logPath,
    timeoutMs: 10_000,
    onStdoutLine: (line, atMs) => seen.push({ line, atMs }),
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    seen.map((s) => s.line),
    ["line-one", "line-two"]
  );
  assert.ok(seen[0].atMs >= startedAt && seen[0].atMs <= Date.now());
  assert.ok(seen[1].atMs >= seen[0].atMs, "arrival times never run backwards");
  assert.ok(seen[1].atMs - seen[0].atMs >= 50, `the 120ms gap is visible, got ${seen[1].atMs - seen[0].atMs}ms`);
});

// NOT-307: with idleTimeoutMs unset the watchdog is disabled — a silent child runs to
// the wall clock exactly as before, and idleTimedOut reads false.
test("spawnCli without idleTimeoutMs times out on the wall clock with idleTimedOut false", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const { cmd, args } = nodeChild("setInterval(() => {}, 1000);");
  const result = await spawnCli("test-run-no-idle", cmd, args, process.cwd(), {
    logPath,
    timeoutMs: 400,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.idleTimedOut, false);
  assert.equal(result.lingeredAfterTerminal, false);
});

const terminalFailedLine = JSON.stringify({
  payload_type: "run.terminal.failed",
  payload: { terminal: "failed", reason: "transport error [net-timeout]: timed out waiting for response data (meta stream)" },
});
const isTerminalLine = (line: string) => line.includes("run.terminal.failed") || line.includes("run.terminal.completed");

// NOT-342: a child that has already printed its terminal envelope but does not exit
// is SIGTERM'd after the grace — well before the wall clock — and is not a timeout.
test("spawnCli kills a lingering child after terminalGrace without timing out", { timeout: 10_000 }, async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const { cmd, args } = nodeChild(`console.log(${JSON.stringify(terminalFailedLine)}); setInterval(() => {}, 1000);`);
  const startedAt = Date.now();
  const result = await spawnCli("test-run-terminal-linger", cmd, args, process.cwd(), {
    logPath,
    timeoutMs: 30_000,
    terminalGrace: { isTerminalLine, graceMs: 200 },
  });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 5_000, `settled on the grace, not the wall clock, took ${elapsed}ms`);
  assert.equal(result.lingeredAfterTerminal, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.idleTimedOut, false);
  assert.match(result.transcript, /transport error/);
});

// NOT-342: exiting on its own inside the grace is the child's own close — no linger kill.
test("spawnCli does not linger-kill a child that exits inside the terminal grace", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const { cmd, args } = nodeChild(`console.log(${JSON.stringify(terminalFailedLine)}); process.exit(0);`);
  const result = await spawnCli("test-run-terminal-exits", cmd, args, process.cwd(), {
    logPath,
    timeoutMs: 10_000,
    terminalGrace: { isTerminalLine, graceMs: 2_000 },
  });
  assert.equal(result.lingeredAfterTerminal, false);
  assert.equal(result.timedOut, false);
  assert.equal(result.idleTimedOut, false);
  assert.equal(result.exitCode, 0);
});

test("spawnCli delivers all 200 KiB of a UTF-8 prompt on stdin", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-stdin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prompt = "é".repeat(100 * 1024);
  const result = await spawnCli(
    "large-stdin",
    process.execPath,
    ["-e", "const fs = require('node:fs'); fs.writeFileSync('received-bytes', String(fs.readFileSync(0).length))"],
    dir,
    { logPath: path.join(dir, "stdout.log"), timeoutMs: 5000, stdin: prompt }
  );
  assert.equal(result.exitCode, 0);
  assert.equal(Number(fs.readFileSync(path.join(dir, "received-bytes"), "utf8")), Buffer.byteLength(prompt));
});

test("spawnCli rejects an oversized worker argument before spawning", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-argv-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logPath = path.join(dir, "stdout.log");
  await assert.rejects(
    spawnCli("large-argv", "nonexistent-binary", ["é".repeat(65_537)], dir, {
      logPath,
      runtime: "codex_local",
      timeoutMs: 5000,
    }),
    { code: "prompt_too_large_for_argv", message: /prompt_too_large_for_argv: codex_local/ }
  );
  assert.equal(fs.existsSync(logPath), false);
});

// NOT-728: a session spawn gives its child TMPDIR/TMP/TEMP = the session scratch dir.
test("spawnCli with sessionId sets TMPDIR/TMP/TEMP to the session scratch dir", async (t) => {
  const sessionId = "00000000-0000-4000-8000-000000000728";
  t.after(() => removeSessionScratchDir(sessionId));
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");

  const result = await spawnCli(
    "test-run-scratch",
    "sh",
    ["-c", "echo \"TMPDIR=$TMPDIR TMP=$TMP TEMP=$TEMP\""],
    process.cwd(),
    { logPath, timeoutMs: 5000, sessionId }
  );

  const expected = sessionScratchDir(sessionId);
  assert.equal(result.exitCode, 0);
  assert.ok(
    result.transcript.includes(`TMPDIR=${expected} TMP=${expected} TEMP=${expected}`),
    `child env was: ${result.transcript}`
  );
  assert.ok(fs.statSync(expected).isDirectory());
  assert.equal(fs.statSync(expected).mode & 0o777, 0o700);
});

// NOT-728: exactEnv keeps its exactness (no ambient leak) and still gains the scratch root.
test("spawnCli with sessionId injects the scratch dir under exactEnv without leaking ambient vars", async (t) => {
  const sessionId = "00000000-0000-4000-8000-000000000729";
  t.after(() => removeSessionScratchDir(sessionId));
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");

  const result = await spawnCli(
    "test-run-scratch-exact",
    "sh",
    ["-c", "echo \"TMPDIR=$TMPDIR TMP=$TMP TEMP=$TEMP HOME=[$HOME]\""],
    process.cwd(),
    {
      logPath,
      timeoutMs: 5000,
      sessionId,
      exactEnv: true,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", CUSTOM_CALLER_VAR: "kept" },
    }
  );

  const expected = sessionScratchDir(sessionId);
  assert.equal(result.exitCode, 0);
  assert.ok(
    result.transcript.includes(`TMPDIR=${expected} TMP=${expected} TEMP=${expected} HOME=[]`),
    `child env was: ${result.transcript}`
  );
});

// NOT-728: the session root wins over a stale caller-supplied TMPDIR in both env modes.
test("spawnCli sessionId overrides a caller-supplied TMPDIR", async (t) => {
  const sessionId = "00000000-0000-4000-8000-000000000730";
  t.after(() => removeSessionScratchDir(sessionId));
  for (const exactEnv of [false, true]) {
    const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
    const result = await spawnCli(
      `test-run-scratch-wins-${exactEnv}`,
      "sh",
      ["-c", "echo \"TMPDIR=$TMPDIR\""],
      process.cwd(),
      {
        logPath,
        timeoutMs: 5000,
        sessionId,
        exactEnv,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: "/stale-tmpdir" },
      }
    );
    assert.equal(result.exitCode, 0);
    assert.ok(
      result.transcript.includes(`TMPDIR=${sessionScratchDir(sessionId)}`),
      `exactEnv=${exactEnv} child env was: ${result.transcript}`
    );
  }
});

// NOT-728: a scratch failure throws before any child exists — the session fails
// instead of silently running with inherited temp variables.
test("spawnCli with an unusable sessionId fails before spawning (no child, no fallback)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "worker.cjs");
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire("node:fs").writeFileSync("receipt.json", "spawned");\n`, {
    mode: 0o700,
  });
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd);
  const logPath = path.join(dir, "out.ndjson");

  await assert.rejects(
    spawnCli("test-run-scratch-fail", bin, [], cwd, { logPath, timeoutMs: 5000, sessionId: "../escape" }),
    /session scratch for \.\.\/escape failed/
  );
  assert.equal(fs.existsSync(path.join(cwd, "receipt.json")), false, "no child was spawned");
  assert.equal(fs.existsSync(logPath), false, "the spawn never started");
});

test("spawnCli fails before spawning when the scratch root cannot be created", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "worker.cjs");
  fs.writeFileSync(bin, `#!${process.execPath}\nrequire("node:fs").writeFileSync("receipt.json", "spawned");\n`, {
    mode: 0o700,
  });
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd);
  const logPath = path.join(dir, "out.ndjson");
  // A file where the temp root should be: every scratch mkdir under it fails.
  const notADir = path.join(dir, "not-a-dir");
  fs.writeFileSync(notADir, "x");

  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = notADir;
  try {
    await assert.rejects(
      spawnCli("test-run-scratch-nodir", bin, [], cwd, {
        logPath,
        timeoutMs: 5000,
        sessionId: "00000000-0000-4000-8000-000000000732",
      }),
      /session scratch for .* failed/
    );
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  }
  assert.equal(fs.existsSync(path.join(cwd, "receipt.json")), false, "no child was spawned");
});

// NOT-728: legacy callers without sessionId see byte-for-byte the old environment.
test("spawnCli without sessionId leaves the child environment unchanged", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const result = await spawnCli(
    "test-run-no-scratch",
    "sh",
    ["-c", "echo \"TMPDIR=$TMPDIR\""],
    process.cwd(),
    { logPath, timeoutMs: 5000 }
  );
  assert.equal(result.exitCode, 0);
  // Exact inheritance proves no session-scratch override was injected; a
  // substring check would false-fire when the ambient TMPDIR path itself
  // contains "agent-dealer-session" (sandbox scratch roots do).
  assert.ok(result.transcript.includes(`TMPDIR=${process.env.TMPDIR ?? ""}`));
});
