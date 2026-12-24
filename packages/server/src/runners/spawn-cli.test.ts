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
      "SHLVL",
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
      timeoutMs: 250,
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

test("spawnCli treats timeoutMs as a silence window for every runtime", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  const { cmd, args } = nodeChild("setInterval(() => {}, 1000);");
  const result = await spawnCli("test-run-no-idle", cmd, args, process.cwd(), {
    logPath,
    timeoutMs: 400,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.idleTimedOut, true);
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

// NOT-1338: one boundary scenario over the REAL runtime profile materializers
// and the spawnCli gate. Absent/mismatched grants prevent spawn (no child, no
// log); every runtime config (claude `--mcp-config`, codex `CODEX_HOME`
// config.toml, cursor `.cursor/mcp.json`, Muse settings.json) carries the
// authority-issued scoped grant and omits Authorization/admin; a scoped grant
// spawns exactly once with no admin/unrelated env reaching the child;
// terminal reuse (consumed, then revoked) fails. Structural casts keep the
// pre-fix run failing on assertions, not types/imports.
test("spawnCli scoped Deck grant boundary across runtime configs incl Muse (NOT-1338)", async (t) => {
  const fakeMod = await import("../test-support/worker-grant-fake.js").catch((err) => {
    assert.fail(`worker grant fake must exist for the NOT-1338 boundary: ${(err as Error).message}`);
  });
  const { createFakeWorkerDeckGrantIssuer } = fakeMod as unknown as {
    createFakeWorkerDeckGrantIssuer: (opts?: { failRevoke?: boolean }) => Record<string, never>;
  };
  const loose = (v: unknown): never => v as never;
  const grants = createFakeWorkerDeckGrantIssuer() as unknown as {
    issueLocal: (scope: Record<string, unknown>) => Promise<{
      id: string; token: string; expiresAtMs: number; grant: { id: string; token: string };
      revoke: () => Promise<unknown>;
    }>;
    cleanupIds: string[];
    issuedIds: string[];
  };
  const { prepareWorkerDeckConnection, releaseWorkerDeckConnection } = await import("../adapters/agent-deck-bind.js");
  const { prepareMuseAttempt } = await import("./muse-config.js");
  const { createMuseFixtureScratchDir } = await import("../test-support/muse-fixture-scratch.js");
  const { execFileSync } = await import("node:child_process");
  const { roleCeiling } = await import("@agent-dealer/shared");

  const DECK = "7eb62206-f3a3-44d1-99e5-8f40b39be084";
  const SESSION = "11111111-2222-4333-8444-555555555555";
  const OTHER_SESSION = "22222222-3333-4444-8555-666666666666";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-grant-1338-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sentinels = ["LINEAR_API_KEY", "AGENT_DEALER_API_TOKEN", "META_API_KEY"] as const;
  const saved = new Map(sentinels.map((k) => [k, process.env[k]]));
  for (const k of sentinels) process.env[k] = `${k.toLowerCase()}-sentinel-1338`;
  t.after(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const okTool = async (name: string) =>
    name === "get_bound_deck"
      ? { content: [{ type: "text", text: JSON.stringify({ id: DECK }) }] }
      : { content: [{ type: "text", text: JSON.stringify({ id: "pb-1" }) }] };

  // (a) Absent grant prevents spawn: no child, no log file.
  const absentLog = path.join(dir, "absent.ndjson");
  await assert.rejects(
    spawnCli("grant-absent", process.execPath, ["-e", "process.exit(0)"], process.cwd(),
      loose({ logPath: absentLog, timeoutMs: 5000, runtime: "claude_code", sessionId: SESSION, requireDeckGrant: true })),
    /deck_job_grant_missing/,
    "absent grant must prevent spawn",
  );
  assert.equal(fs.existsSync(absentLog), false, "absent grant: no log/child was created");

  // (b) Real runtime configs carry the grant as Authorization: Bearer (Deck 4.0.0), never admin.
  const claudePrepared = await prepareWorkerDeckConnection(loose({
    deckId: DECK, worktreePath: dir, runtime: "claude_code", policy: roleCeiling("developer"),
    profile: "edit", sessionId: SESSION, grantIssuer: grants, verifyCallTool: okTool,
  }));
  assert.equal(claudePrepared.ok, true, "claude prepare succeeds under a scoped grant");
  if (claudePrepared.ok) {
    const headers = JSON.parse(fs.readFileSync(claudePrepared.mcpConfigPath, "utf8")).mcpServers["agent-deck"].headers;
    assert.equal(headers.Authorization, `Bearer ${claudePrepared.deckGrant.token}`, "claude config carries the grant bearer");
    assert.equal(headers["x-agent-deck-grant"], undefined, "claude config carries no retired grant header");
    await releaseWorkerDeckConnection({ mcpConfigPath: claudePrepared.mcpConfigPath, deckGrant: claudePrepared.deckGrant });
    assert.ok(grants.cleanupIds.includes(claudePrepared.deckGrant.id), "claude release revokes");
  }
  const codexPrepared = await prepareWorkerDeckConnection(loose({
    deckId: DECK, worktreePath: dir, runtime: "codex_local", policy: roleCeiling("developer"),
    profile: "edit", sessionId: SESSION, grantIssuer: grants, verifyCallTool: okTool,
  }));
  assert.equal(codexPrepared.ok, true, "codex prepare succeeds under a scoped grant");
  if (codexPrepared.ok) {
    const toml = fs.readFileSync(path.join(codexPrepared.mcpConfigPath, "config.toml"), "utf8");
    assert.match(toml, /Authorization = "Bearer adg_/, "codex config carries the grant bearer");
    assert.doesNotMatch(toml, /x-agent-deck-grant/, "codex config carries no retired grant header");
    await releaseWorkerDeckConnection({ mcpConfigPath: codexPrepared.mcpConfigPath, deckGrant: codexPrepared.deckGrant });
  }
  const cursorRepo = path.join(dir, "cursor-wt");
  fs.mkdirSync(cursorRepo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: cursorRepo });
  const cursorPrepared = await prepareWorkerDeckConnection(loose({
    deckId: DECK, worktreePath: cursorRepo, runtime: "cursor_local", policy: roleCeiling("reviewer"),
    profile: "readonly", sessionId: SESSION, grantIssuer: grants, verifyCallTool: okTool,
  }));
  assert.equal(cursorPrepared.ok, true, "cursor prepare succeeds under a scoped grant");
  if (cursorPrepared.ok) {
    const headers = JSON.parse(fs.readFileSync(cursorPrepared.mcpConfigPath, "utf8")).mcpServers["agent-deck"].headers;
    assert.equal(headers.Authorization, `Bearer ${cursorPrepared.deckGrant.token}`, "cursor config carries the grant bearer");
    assert.equal(headers["x-agent-deck-grant"], undefined, "cursor config carries no retired grant header");
    await releaseWorkerDeckConnection({ mcpConfigPath: cursorPrepared.mcpConfigPath, deckGrant: cursorPrepared.deckGrant });
  }
  const museRoot = createMuseFixtureScratchDir(path.resolve(import.meta.dirname, "../../.."), ".dealer-grant-muse-");
  t.after(() => fs.rmSync(museRoot, { recursive: true, force: true }));
  const museWt = path.join(museRoot, "wt");
  fs.mkdirSync(museWt, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: museWt });
  const museBase = path.join(museRoot, "attempt-base");
  fs.mkdirSync(museBase, { recursive: true });
  const museGrant = await grants.issueLocal({
    deckId: DECK, workspaceRoot: museWt, runtime: "muse_code", sessionId: SESSION, profile: "edit",
  });
  const attempt = prepareMuseAttempt(loose({
    role: "developer", worktreePath: museWt, baseDir: museBase,
    agentDeck: { url: "http://127.0.0.1:42220/mcp", deckId: DECK, workspace: museWt, grantToken: museGrant.token },
    credential: { kind: "api-key", apiKey: "mk-grant-fixture-key-0123456789" },
    sessionId: SESSION, prompt: "grant boundary fixture", maxModelSteps: 5, model: "muse-spark-1.3-contributor",
  }));
  try {
    const mcp = (attempt.settings as { mcpServers: Record<string, { headers: Record<string, string> }> }).mcpServers["agent-deck"]!;
    assert.equal(mcp.headers.Authorization, `Bearer ${museGrant.token}`, "Muse settings carry the grant bearer");
    assert.equal(mcp.headers["x-agent-deck-grant"], undefined, "Muse settings carry no retired grant header");
  } finally {
    attempt.cleanup();
    await museGrant.revoke();
  }
  assert.ok(grants.cleanupIds.includes(museGrant.id), "Muse grant revoked after probe settings");

  // (c) A scoped grant spawns exactly once; no admin/unrelated env reaches the child.
  // Advance time across the await in acquireSpawnSlot, before its continuation runs.
  const expiring = await grants.issueLocal({
    deckId: DECK, workspaceRoot: process.cwd(), runtime: "claude_code", sessionId: SESSION, profile: "edit",
  });
  const expiredLog = path.join(dir, "expired.ndjson");
  const pending = spawnCli("grant-expiring", process.execPath, ["-e", "process.exit(0)"], process.cwd(),
    loose({ logPath: expiredLog, timeoutMs: 5000, runtime: "claude_code", sessionId: SESSION,
      deckGrant: expiring, requireDeckGrant: true }));
  const clock = t.mock.method(Date, "now", () => expiring.expiresAtMs);
  try {
    await assert.rejects(pending, /expired/, "grant expiring during slot acquisition must prevent spawn");
    assert.equal(fs.existsSync(expiredLog), false, "expired grant must not open a log");
  } finally {
    clock.mock.restore();
    await expiring.revoke();
  }

  const spawnGrant = await grants.issueLocal({
    deckId: DECK, workspaceRoot: process.cwd(), runtime: "claude_code", sessionId: SESSION, profile: "edit",
  });
  const ok = await spawnCli("grant-ok", process.execPath,
    ["-e", "console.log(JSON.stringify(process.env))"], process.cwd(),
    loose({
      logPath: path.join(dir, "ok.ndjson"), timeoutMs: 5000, runtime: "claude_code", sessionId: SESSION,
      deckGrant: spawnGrant, requireDeckGrant: true,
      deckGrantExpected: { deckId: DECK, workspaceRoot: process.cwd(), profile: "edit" },
    }));
  assert.equal(ok.exitCode, 0, "scoped grant spawns");
  const childEnv = JSON.parse(ok.transcript) as Record<string, string>;
  for (const k of sentinels) assert.equal(k in childEnv, false, `${k} must not reach the child`);
  assert.equal(JSON.stringify(childEnv).includes(spawnGrant.token), false, "grant token stays in config headers, never env/log env dump");

  // (d) Terminal reuse fails: consumed grant, then revoked grant.
  await assert.rejects(
    spawnCli("grant-reuse", process.execPath, ["-e", "process.exit(0)"], process.cwd(),
      loose({
        logPath: path.join(dir, "reuse.ndjson"), timeoutMs: 5000, runtime: "claude_code", sessionId: SESSION,
        deckGrant: spawnGrant, requireDeckGrant: true,
        deckGrantExpected: { deckId: DECK, workspaceRoot: process.cwd(), profile: "edit" },
      })),
    /already consumed/, "consumed grant cannot authorize a second spawn",
  );
  await spawnGrant.revoke();
  await assert.rejects(
    spawnCli("grant-revoked", process.execPath, ["-e", "process.exit(0)"], process.cwd(),
      loose({
        logPath: path.join(dir, "revoked.ndjson"), timeoutMs: 5000, runtime: "claude_code", sessionId: SESSION,
        deckGrant: spawnGrant, requireDeckGrant: true,
        deckGrantExpected: { deckId: DECK, workspaceRoot: process.cwd(), profile: "edit" },
      })),
    /revoked/, "revoked grant cannot authorize a spawn",
  );

  // (e) Mismatched grant (other session) prevents spawn.
  const wrongGrant = await grants.issueLocal({
    deckId: DECK, workspaceRoot: process.cwd(), runtime: "claude_code", sessionId: OTHER_SESSION, profile: "edit",
  });
  await assert.rejects(
    spawnCli("grant-mismatch", process.execPath, ["-e", "process.exit(0)"], process.cwd(),
      loose({
        logPath: path.join(dir, "mismatch.ndjson"), timeoutMs: 5000, runtime: "claude_code", sessionId: SESSION,
        deckGrant: wrongGrant, requireDeckGrant: true,
        deckGrantExpected: { deckId: DECK, workspaceRoot: process.cwd(), profile: "edit" },
      })),
    /does not match/, "mismatched grant must prevent spawn",
  );
  await wrongGrant.revoke();
});

// NOT-1315: local worker execution is removed. One boundary scenario over the
// production dispatch seams (doubles + a gated virtual poll scheduler, no
// live service, no wall-clock waits): (1) with the Runner disabled, dispatch
// fails closed `runner_required` — no Runner contact, no local child, no
// pid; (2) during a Runner outage the attempt stays queued/recoverable on
// its persisted job id (transient submit retries driven step-by-step through
// the injected `pollSleep` gate, cancel forwarded on abort, resume polls
// the same job without resubmitting) still with no local child; (3) the
// drained startup migration rejects an active legacy attempt visibly while
// a Runner-backed leased attempt — and a pre-submit attempt whose durable
// Runner-placement marker was stamped at session creation but which crashed
// before any job was persisted — are untouched; (4) a Runner success
// imports through the coordinator's fenced-ref path onto the real branch
// AND drives the real developer effect through that import to branch push
// and draft-PR creation (`clean_handoff`); (5) stale/lost lease completions
// cannot publish — import rejects and the branch does not move; (6) a real
// lease-loss drive over runDeveloperEffect: the item is requeued and
// reclaimed under a successor token while the Runner job runs, and the
// effect's publication fences (import, push, PR) stop the zombie; (7) the
// expired-before-reclaim window (same token, expiry already past) likewise
// cannot publish and the refused fence never resurrects the lease. New
// exports are accessed defensively so this compiles against the pre-fix
// base and fails there behaviorally (local spawn / no legacy rejection),
// not with a compile error.
test("NOT-1315: Runner outage queues without a local child, drained migration rejects legacy attempts, Runner success imports and stale lease completion cannot publish", async (t) => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const runGit = promisify(execFile);
  const savedHome = process.env.AGENT_DEALER_HOME;
  const savedRunner = process.env.AGENT_DEALER_RUNNER_ENABLED;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not1315-"));
  process.env.AGENT_DEALER_HOME = home;
  t.after(() => {
    if (savedHome === undefined) delete process.env.AGENT_DEALER_HOME;
    else process.env.AGENT_DEALER_HOME = savedHome;
    if (savedRunner === undefined) delete process.env.AGENT_DEALER_RUNNER_ENABLED;
    else process.env.AGENT_DEALER_RUNNER_ENABLED = savedRunner;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const { migrate, getDb } = await import("../db/index.js");
  const { listSessionActivityEvents } = await import("../repository/session-activity.js");
  migrate();
  const { createIssue } = await import("../repository/issues.js");
  const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID, roleCeiling } = await import("@agent-dealer/shared");
  const { createWorkerSession, startSession, recordSessionProcess, getWorkerSession, mergeSessionMetadata, completeSession, patchRunningSession } = await import("../repository/worker-sessions.js");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const workerSessionsMod = (await import("../repository/worker-sessions.js")) as any;
  const { listWorkItemsForIssue, claimWorkItem, bindWorkItemSession, getWorkItem } = await import("../repository/work-items.js");
  const { startWorkflow } = await import("../coordinator/commands.js");
  const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const runnerMod = (await import("../coordinator/runner-spawn.js")) as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const recoveryMod = (await import("../coordinator/recovery.js")) as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const spawnMod = (await import("../coordinator/spawn.js")) as any;

  const issue = createIssue({
    title: "NOT-1315 boundary",
    acceptanceCriteria: "Runner-required boundaries hold",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  });
  const session = createWorkerSession({
    issueId: issue.id, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code",
  });
  startSession(session.id);
  const workDir = path.join(home, "worktrees", `${session.id}-developer`);
  fs.mkdirSync(workDir, { recursive: true });
  const logPath = path.join(home, "attempt.ndjson");
  const baseInput = {
    sessionId: session.id,
    runtime: "claude_code" as const,
    policy: roleCeiling("developer"),
    model: null,
    prompt: "boundary prompt",
    cwd: workDir,
    timeoutMs: 5_000,
    logPath,
    role: "developer" as const,
    issueId: issue.id,
    repo: issue.repo,
    baseSha: "a".repeat(40),
    realBranch: `issue-${issue.id}`,
  };

  // (1) Runner disabled: fail closed, no contact, no child, no pid.
  delete process.env.AGENT_DEALER_RUNNER_ENABLED;
  let submitCalls = 0;
  const recordingClient = {
    async submit() { submitCalls += 1; throw new Error("must not be contacted while disabled"); },
    async get() { throw new Error("must not be contacted while disabled"); },
    async cancel() {},
  };
  runnerMod.setRunnerJobClientForTests(recordingClient);
  t.after(() => runnerMod.setRunnerJobClientForTests(null));
  await assert.rejects(spawnMod.realDeveloperSpawn({ ...baseInput }), /runner_required/, "disabled Runner rejects instead of spawning locally");
  assert.equal(submitCalls, 0, "no Runner contact while disabled (remote access stays off by default)");
  assert.equal(getWorkerSession(session.id)?.processPid ?? null, null, "no local pid was recorded");

  // (2) Runner outage: transient retries keep the attempt queued on its
  // persisted job id; abort forwards cancel; resume polls the same job.
  process.env.AGENT_DEALER_RUNNER_ENABLED = "1";
  let outageSubmits = 0;
  let cancels = 0;
  // Virtual scheduler: the injected `pollSleep` is a gate this test opens by
  // hand, so each outage retry is driven deterministically — no wall-clock
  // waits and no scheduling dependence. The first retry races the gate
  // against the third submit purely so a build without the seam fails fast
  // (and settles via the abort below) instead of parking forever.
  const sleepCalls: number[] = [];
  const sleepReleases: Array<() => void> = [];
  let sleepsSeen = 0;
  let sleepWaiter: (() => void) | null = null;
  const gatedSleep = (ms: number): Promise<void> => {
    sleepCalls.push(ms);
    const waiter = sleepWaiter;
    sleepWaiter = null;
    waiter?.();
    return new Promise<void>((resolve) => { sleepReleases.push(resolve); });
  };
  const waitForNextSleep = async (): Promise<void> => {
    const target = sleepsSeen + 1;
    while (sleepCalls.length < target) {
      await new Promise<void>((resolve) => { sleepWaiter = resolve; });
    }
    sleepsSeen = target;
  };
  let notifyThirdSubmit: (() => void) | null = null;
  const thirdSubmit = new Promise<void>((resolve) => { notifyThirdSubmit = resolve; });
  const gatedOutageClient = {
    async submit() {
      outageSubmits += 1;
      if (outageSubmits === 3) notifyThirdSubmit?.();
      throw new runnerMod.RunnerTransientError("runner outage");
    },
    async get() { throw new runnerMod.RunnerTransientError("runner outage"); },
    async cancel() { cancels += 1; },
  };
  const controller = new AbortController();
  const outagePromise = runnerMod.createRemoteSpawn(gatedOutageClient, { pollIntervalMs: 1, pollSleep: gatedSleep })({
    ...baseInput, signal: controller.signal,
  });
  const firstWinner = await Promise.race([
    waitForNextSleep().then(() => "sleep" as const),
    thirdSubmit.then(() => "submit" as const),
  ]);
  const schedulerDriven = firstWinner === "sleep";
  if (schedulerDriven) {
    for (let expected = 1; expected <= 3; expected++) {
      if (expected > 1) await waitForNextSleep();
      assert.equal(outageSubmits, expected, `outage attempt ${expected} is parked in the gated retry sleep`);
      assert.equal(sleepCalls[expected - 1], 1, "configured poll interval handed to the virtual scheduler");
      if (expected < 3) {
        const release = sleepReleases.shift();
        assert.ok(release, "a parked retry sleep to release");
        release();
      }
    }
  }
  controller.abort();
  sleepReleases.shift()?.();
  const outageResult = await outagePromise;
  assert.equal(schedulerDriven, true, "outage retries are driven by the injected pollSleep scheduler (virtual time, no wall-clock waits)");
  assert.ok(outageSubmits >= 3, `outage retries the same job instead of failing local (submits=${outageSubmits})`);
  assert.equal(outageResult.runner?.cancelled, true, "abort reaches the Runner as a cancellation");
  assert.ok(cancels >= 1, "cancellation was forwarded");
  assert.equal(runnerMod.readRunnerState(session.id)?.jobId, `dealer:${session.id}`, "job id persisted before dispatch — recoverable");
  assert.equal(getWorkerSession(session.id)?.processPid ?? null, null, "still no local child during the outage");

  let resumeSubmits = 0;
  const healthyClient = {
    async submit() { resumeSubmits += 1; throw new Error("resume must not resubmit"); },
    async get(jobId: string, cursor: number) {
      return {
        jobId, status: "succeeded", cursor: 5,
        events: [{ seq: 5, chunk: "recovered-output\n" }],
        queuedAtRunner: null,
        result: { ref: `refs/heads/runner/${issue.id}/${session.id}`, headSha: "d".repeat(40), baseSha: "a".repeat(40), exitCode: 0 },
        error: null,
      };
    },
    async cancel() {},
  };
  const resumed = await runnerMod.createRemoteSpawn(healthyClient, { pollIntervalMs: 1 })({ ...baseInput, logPath });
  assert.equal(resumeSubmits, 0, "resume polls the persisted job without resubmitting");
  assert.equal(resumed.exitCode, 0);
  assert.equal(resumed.runner?.headSha, "d".repeat(40));
  assert.match(fs.readFileSync(logPath, "utf8"), /recovered-output/);

  // (3) Drained migration rejects an active legacy attempt; a Runner-backed
  // leased attempt at the same startup is untouched — and so is a current
  // pre-submit attempt (placement marker stamped at session creation, crash
  // before any Runner job was persisted), which lease recovery reclaims
  // instead of the startup migration dead-lettering it as legacy.
  function leasedSession(mode: "legacy" | "runner" | "preSubmit") {
    const i = createIssue({
      title: mode === "runner" ? "Runner leased" : mode === "preSubmit" ? "Pre-submit leased" : "Legacy leased",
      acceptanceCriteria: "boundary",
      repo: "acme/app",
      developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
      reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
      baseBranch: "main",
      maxReviewRounds: 3,
      maxInfraAttempts: 3,
      source: "manual",
    });
    startWorkflow(i.id);
    const item = listWorkItemsForIssue(i.id).find((w) => w.kind === "developer")!;
    const claimed = claimWorkItem("not1315-boundary", { leaseMs: 60_000 })!;
    const s = createWorkerSession({
      issueId: i.id, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code",
    });
    startSession(s.id);
    assert.equal(bindWorkItemSession(item.id, s.id, claimed.leaseToken!), true);
    if (mode === "runner") {
      runnerMod.persistRunnerState(s.id, { jobId: `dealer:${s.id}`, cursor: 0, state: "running" });
    } else if (mode === "legacy") {
      // A pre-NOT-1315 row: a recorded local pid, no placement marker, no job.
      recordSessionProcess(s.id, 424242, "dead-host:999:deadbeef", "some start time");
    } else {
      // Simulate the worker-loop crash window: the session was created,
      // bound, started and stamped with the durable Runner-placement
      // marker, then the coordinator died before health checks / worktree
      // setup / the Runner submit could persist any job id.
      const stampPlacement = workerSessionsMod.stampRunnerRequiredPlacement
        ?? ((id: string) => mergeSessionMetadata(id, { runnerPlacement: "required" }));
      stampPlacement(s.id);
      assert.equal(runnerMod.readRunnerState(s.id), null, "pre-submit crash window: placement stamped but no Runner job persisted yet");
      assert.equal(
        (JSON.parse(getWorkerSession(s.id)!.metadataJson!) as { runnerPlacement?: string }).runnerPlacement,
        "required",
        "durable Runner-placement marker stamped at session creation"
      );
    }
    return { issueId: i.id, itemId: item.id, sessionId: s.id };
  }
  const legacy = leasedSession("legacy");
  const runnerBacked = leasedSession("runner");
  const preSubmit = leasedSession("preSubmit");
  const rejectLegacy = recoveryMod.rejectLegacyStartupWorkers;
  assert.equal(typeof rejectLegacy, "function", "drained migration entry point exists");
  rejectLegacy();
  assert.equal(getWorkItem(legacy.itemId)!.status, "dead", "active legacy attempt is rejected at startup");
  const legacyActions = listHumanActionsForIssue(legacy.issueId);
  assert.ok(
    legacyActions.some((a) => /legacy local worker attempt rejected/.test(a.reason)),
    "legacy rejection is visible as a human action with its reason"
  );
  assert.equal(getWorkItem(runnerBacked.itemId)!.status, "leased", "Runner-backed attempt survives the drain untouched");
  assert.equal(getWorkItem(preSubmit.itemId)!.status, "leased", "crash-before-submit Runner-required attempt is not startup-rejected as legacy — lease recovery reclaims it instead");
  assert.ok(
    !listHumanActionsForIssue(preSubmit.issueId).some((a) => /legacy local worker attempt rejected/.test(a.reason)),
    "no legacy escalation for the pre-submit attempt"
  );
  // Owner liveness never polls a local pid: a terminal session is dead even
  // when its recorded pid (this very process) is demonstrably alive.
  {
    const { checkDeveloperWorktreeOwnerLiveness } = await import("../coordinator/worktree-owner-liveness.js");
    const { COORDINATOR_PROCESS_OWNER, readProcessStartTime } = await import("../coordinator/process-liveness.js");
    const probe = createWorkerSession({
      issueId: runnerBacked.issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code",
    });
    startSession(probe.id);
    const probeWt = path.join(home, "worktrees", `${probe.id}-developer`);
    patchRunningSession(probe.id, { worktreePath: probeWt });
    recordSessionProcess(probe.id, process.pid, COORDINATOR_PROCESS_OWNER, readProcessStartTime(process.pid));
    completeSession(probe.id, { status: "failed", errorJson: JSON.stringify({ reason: "presumed dead" }) });
    assert.equal(
      checkDeveloperWorktreeOwnerLiveness(probeWt).state,
      "dead",
      "terminal session is dead regardless of live legacy pid evidence (no pid polling)"
    );
  }

  // (4)+(5) Coordinator import boundary over real git: success advances the
  // real branch; stale/lost completions cannot publish.
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "boundary", GIT_AUTHOR_EMAIL: "boundary@example.com",
    GIT_COMMITTER_NAME: "boundary", GIT_COMMITTER_EMAIL: "boundary@example.com",
  };
  const git = async (cwd: string, ...args: string[]) =>
    (await runGit("git", args, { cwd, env: gitEnv, encoding: "utf8" })).stdout.trim();
  const origin = path.join(home, "origin.git");
  fs.mkdirSync(origin, { recursive: true });
  await git(origin, "init", "--bare", "-b", "main");
  const seed = path.join(home, "seed");
  await git(home, "clone", origin, seed);
  await git(seed, "config", "user.email", "boundary@example.com");
  await git(seed, "config", "user.name", "boundary");
  fs.writeFileSync(path.join(seed, "base.txt"), "base\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-m", "base");
  const baseSha = await git(seed, "rev-parse", "HEAD");
  await git(seed, "push", "origin", "HEAD:main");
  const runnerRef = `refs/heads/runner/${issue.id}/${session.id}`;
  const runnerClone = path.join(home, "runner");
  await git(home, "clone", origin, runnerClone);
  await git(runnerClone, "config", "user.email", "boundary@example.com");
  await git(runnerClone, "config", "user.name", "boundary");
  fs.writeFileSync(path.join(runnerClone, "attempt.txt"), "attempt\n");
  await git(runnerClone, "add", ".");
  await git(runnerClone, "commit", "-m", "attempt");
  const attemptSha = await git(runnerClone, "rev-parse", "HEAD");
  await git(runnerClone, "push", "origin", `HEAD:${runnerRef}`);
  const coordClone = path.join(home, "coord");
  await git(home, "clone", origin, coordClone);
  const realBranch = `issue-${issue.id}`;
  await git(coordClone, "checkout", "-b", realBranch, "origin/main");
  const checkout = { kind: "legacy_local", repoPath: coordClone, identity: null };
  const spawnedOk = {
    exitCode: 0, transcript: "", logPath, timedOut: false,
    runner: { status: "succeeded" as const, jobId: `dealer:${session.id}`, ref: runnerRef, headSha: attemptSha, baseSha },
  };
  const imported = await runnerMod.importSpawnedRunnerRef({
    checkout, spawned: spawnedOk, issueId: issue.id, sessionId: session.id, realBranch,
  });
  assert.equal(imported.ok, true, `verified Runner success imports (${JSON.stringify(imported)})`);
  assert.equal(await git(coordClone, "rev-parse", realBranch), attemptSha, "real branch advanced to the verified Runner head");

  // (4b) The same Runner success through the REAL developer effect — the
  // existing review/PR handoff boundary, not just the import helper: the
  // effect must import the fenced Runner ref (temp ref cleaned up), push
  // the real branch to origin at the verified head, open exactly one
  // draft PR, and return `clean_handoff` naming that head/PR. Drives
  // runDeveloperEffect end-to-end (worktree, deck double, fake GitHub)
  // with a Runner-shaped spawn double, mirroring the lease-loss drive in
  // (6) below but on the success path.
  const { createAgent } = await import("../repository/agents.js");
  const { getIssue: getIssue1315 } = await import("../repository/issues.js");
  const { requeueWorkItem } = await import("../repository/work-items.js");
  const { getActiveWorkflowInstance } = await import("../repository/workflow-events.js");
  const { buildProfileSnapshot, serializeProfileSnapshot } = await import("../coordinator/profile-snapshot.js");
  const { runDeveloperEffect } = await import("../coordinator/developer-effect.js");
  const { withDeckGrantChannel } = await import("../test-support/deck-grant-channel.js");
  const succDeckId = "00000000-0000-4000-a000-000000001315";
  const succAgent = createAgent({ name: "not1315-success-dev", runtime: "claude_code", deckId: succDeckId });
  const succIssue = createIssue({
    title: "NOT-1315 Runner success handoff",
    description: "Runner success must reach the review/PR path.",
    acceptanceCriteria: "Runner success reaches the existing review/PR path",
    repo: coordClone,
    developerAgentId: succAgent.id,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  });
  startWorkflow(succIssue.id);
  const succClaimed = claimWorkItem("not1315-success", { leaseMs: 60_000 })!;
  assert.equal(succClaimed.issueId, succIssue.id, "success drive claimed the new issue's developer item");
  const succSession = createWorkerSession({
    issueId: succIssue.id, role: "developer", round: succClaimed.round, agentId: succAgent.id, runtime: "claude_code",
    profileSnapshotJson: serializeProfileSnapshot(buildProfileSnapshot(succAgent, "developer")),
  });
  assert.equal(bindWorkItemSession(succClaimed.id, succSession.id, succClaimed.leaseToken!), true);
  startSession(succSession.id);
  let succPrCreates = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let succPrCreateArgs: any = null;
  let succAttemptSha = "";
  let succRunnerRef = "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const succSpawn = async (input: any) => {
    // Even if the seam fires, the effect must persist no local pid: Runner
    // attempts have no local child whose pid could be recorded or polled.
    input.onSpawn?.(process.pid);
    assert.ok(input.baseSha, "success spawn carries the attempt base SHA");
    fs.writeFileSync(path.join(input.cwd, "success.txt"), "runner success attempt\n");
    await git(input.cwd, "add", ".");
    await git(input.cwd, "commit", "-m", "runner success attempt");
    succAttemptSha = await git(input.cwd, "rev-parse", "HEAD");
    succRunnerRef = `refs/heads/runner/${succIssue.id}/${succSession.id}`;
    await git(input.cwd, "push", "origin", `HEAD:${succRunnerRef}`);
    // NDJSON tool event in the transcript: the one-shot post-spawn flush must
    // persist it as structured activity with no polling loop involved.
    fs.writeFileSync(
      input.logPath,
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_succ", name: "Bash", input: { command: "npm test" } }] } }) + "\n"
    );
    return {
      exitCode: 0, transcript: "runner success transcript\n", logPath: input.logPath, timedOut: false,
      runner: { status: "succeeded" as const, jobId: `dealer:${succSession.id}`, ref: succRunnerRef, headSha: succAttemptSha, baseSha: input.baseSha },
    };
  };
  const succGithub = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async viewPr({ branch }: any) {
      if (succPrCreates === 0) return null;
      return { number: 132, url: "https://github.com/o/r/pull/132", baseRefName: "main", headRefName: branch, headRefOid: succAttemptSha, isDraft: true };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async createDraftPr(args: any) {
      succPrCreates += 1;
      succPrCreateArgs = args;
      return { ok: true, number: 132, url: "https://github.com/o/r/pull/132" };
    },
    async checksSnapshot() { return "success" as const; },
    async publishReview() { throw new Error("unused by the developer effect"); },
  };
  const succDeckCallTool = withDeckGrantChannel(async (_name: string, _args: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify({ id: succDeckId, name: "test-deck" }) }],
  }));
  const succCtx = {
    workItem: { ...succClaimed, workerSessionId: succSession.id },
    issue: getIssue1315(succIssue.id)!,
    instance: getActiveWorkflowInstance(succIssue.id)!,
    signal: new AbortController().signal,
  };
  // Count polling intervals installed during the drive: the deleted legacy
  // log sampler installed a recurring interval per attempt; a Runner-backed
  // attempt must install none (transcript consumed once, after spawn).
  const realSetInterval = globalThis.setInterval;
  let intervalsCreated = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  globalThis.setInterval = ((...args: any[]) => { intervalsCreated += 1; return (realSetInterval as any)(...args); }) as typeof setInterval;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let succOutcome: any;
  try {
    succOutcome = await runDeveloperEffect(succCtx as any, { spawn: succSpawn as any, github: succGithub as any });
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  assert.equal(intervalsCreated, 0, "developer effect installed no polling interval for the Runner attempt");
  assert.equal(succOutcome.kind, "clean_handoff", `Runner success must reach the review/PR handoff (${JSON.stringify(succOutcome)})`);
  assert.equal(succOutcome.headSha, succAttemptSha, "handoff names the verified Runner head");
  assert.equal(succOutcome.prNumber, 132, "handoff names the PR the coordinator opened");
  assert.equal(succOutcome.prUrl, "https://github.com/o/r/pull/132");
  assert.equal(succOutcome.branch, `issue-${succIssue.id}`);
  assert.equal(succPrCreates, 1, "coordinator opened exactly one draft PR");
  assert.equal(succPrCreateArgs?.head, `issue-${succIssue.id}`, "draft PR head is the issue branch");
  assert.equal(succPrCreateArgs?.base, "main", "draft PR base is the issue base branch");
  assert.equal(
    (await git(origin, "rev-parse", `refs/heads/issue-${succIssue.id}`)).trim(),
    succAttemptSha,
    "real branch was pushed to origin at the verified Runner head"
  );
  assert.equal(
    (await git(origin, "rev-parse", succRunnerRef).catch(() => "")).trim(),
    "",
    "effect import cleaned the fenced temp ref up after importing"
  );
  assert.equal(JSON.parse(getWorkerSession(succSession.id)!.metadataJson!).runnerImportedSha, succAttemptSha);
  assert.equal(getWorkerSession(succSession.id)?.processPid ?? null, null, "effect recorded no local pid for the Runner attempt");
  assert.ok(
    listSessionActivityEvents(succSession.id).some((r) => r.callId === "tu_succ"),
    "Runner transcript activity persisted by the one-shot flush (no polling loop)"
  );

  // Stale lease completion: the ref still carries attemptSha, but the stale
  // result claims the superseded base as its head — import must reject.
  await git(runnerClone, "push", "origin", `HEAD:${runnerRef}`);
  const stale = await runnerMod.importSpawnedRunnerRef({
    checkout,
    spawned: { ...spawnedOk, runner: { ...spawnedOk.runner, headSha: baseSha } },
    issueId: issue.id, sessionId: session.id, realBranch,
  });
  assert.equal(stale.ok, false, "stale head cannot publish");
  assert.equal(await git(coordClone, "rev-parse", realBranch), attemptSha, "branch unmoved by stale completion");
  // Lost lease: no head at all — likewise cannot publish.
  const lost = await runnerMod.importSpawnedRunnerRef({
    checkout,
    spawned: { ...spawnedOk, runner: { ...spawnedOk.runner, headSha: null, lost: true } },
    issueId: issue.id, sessionId: session.id, realBranch,
  });
  assert.equal(lost.ok, false, "lost lease cannot publish");
  assert.equal(await git(coordClone, "rev-parse", realBranch), attemptSha, "branch unmoved by lost lease");

  // (6) Real lease-loss boundary over the developer effect (repair): the
  // Runner job succeeds, but its Dealer lease was lost and reclaimed under a
  // successor token while the job ran — before the heartbeat abort could
  // fire. The effect must fence publication on the CURRENT lease token:
  // no ref import onto the real branch, no push, no PR — even though the
  // completion CAS (which runs only after these effects) would reject the
  // outcome anyway. Drives runDeveloperEffect end-to-end (worktree, deck
  // double, fake GitHub) with the lease loss injected mid-spawn. (Effect
  // imports hoisted to the (4b) success drive above.)
  const effDeckId = "00000000-0000-4000-a000-000000000131";
  const effAgent = createAgent({ name: "not1315-dev", runtime: "claude_code", deckId: effDeckId });
  const effIssue = createIssue({
    title: "NOT-1315 lease-loss boundary",
    description: "Lease loss during the Runner job must not publish.",
    acceptanceCriteria: "Stale Runner completion cannot publish",
    repo: coordClone,
    developerAgentId: effAgent.id,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  });
  startWorkflow(effIssue.id);
  const effClaimed = claimWorkItem("not1315-effect", { leaseMs: 60_000 })!;
  assert.equal(effClaimed.issueId, effIssue.id, "effect drive claimed the new issue's developer item");
  const effSession = createWorkerSession({
    issueId: effIssue.id, role: "developer", round: effClaimed.round, agentId: effAgent.id, runtime: "claude_code",
    profileSnapshotJson: serializeProfileSnapshot(buildProfileSnapshot(effAgent, "developer")),
  });
  assert.equal(bindWorkItemSession(effClaimed.id, effSession.id, effClaimed.leaseToken!), true);
  startSession(effSession.id);
  let effPrCreates = 0;
  let effAttemptSha = "";
  let effBaseSha = "";
  let effRunnerRef = "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const effSpawn = async (input: any) => {
    effBaseSha = input.baseSha ?? "";
    assert.ok(effBaseSha, "effect spawn carries the attempt base SHA");
    fs.writeFileSync(path.join(input.cwd, "effect.txt"), "effect attempt\n");
    await git(input.cwd, "add", ".");
    await git(input.cwd, "commit", "-m", "effect attempt");
    effAttemptSha = await git(input.cwd, "rev-parse", "HEAD");
    effRunnerRef = `refs/heads/runner/${effIssue.id}/${effSession.id}`;
    await git(input.cwd, "push", "origin", `HEAD:${effRunnerRef}`);
    // Lease lost + reclaimed while the zombie job is still "running": the
    // heartbeat abort has not fired (direct effect call, no heartbeat), so
    // only a token fence at publication can stop this completion.
    assert.equal(
      requeueWorkItem(effClaimed.id, effClaimed.leaseToken!, { reason: "lease expired" }, { backoffMs: 0 }),
      true,
      "recovery requeues on expiry"
    );
    const successor = claimWorkItem("not1315-successor", { leaseMs: 60_000 })!;
    assert.equal(successor.id, effClaimed.id, "successor reclaims the same item");
    assert.notEqual(successor.leaseToken, effClaimed.leaseToken, "reclaim mints a fresh token");
    fs.writeFileSync(input.logPath, "effect transcript\n");
    return {
      exitCode: 0, transcript: "effect transcript\n", logPath: input.logPath, timedOut: false,
      runner: { status: "succeeded" as const, jobId: `dealer:${effSession.id}`, ref: effRunnerRef, headSha: effAttemptSha, baseSha: input.baseSha },
    };
  };
  const effGithub = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async viewPr({ branch }: any) {
      if (effPrCreates === 0) return null;
      return { number: 131, url: "https://github.com/o/r/pull/131", baseRefName: "main", headRefName: branch, headRefOid: effAttemptSha, isDraft: true };
    },
    async createDraftPr() {
      effPrCreates += 1;
      return { ok: true, number: 131, url: "https://github.com/o/r/pull/131" };
    },
    async checksSnapshot() { return "success" as const; },
    async publishReview() { throw new Error("unused by the developer effect"); },
  };
  const okDeckCallTool = withDeckGrantChannel(async (_name: string, _args: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify({ id: effDeckId, name: "test-deck" }) }],
  }));
  const effCtx = {
    workItem: { ...effClaimed, workerSessionId: effSession.id },
    issue: getIssue1315(effIssue.id)!,
    instance: getActiveWorkflowInstance(effIssue.id)!,
    signal: new AbortController().signal,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const effOutcome = await runDeveloperEffect(effCtx as any, { spawn: effSpawn as any, github: effGithub as any });
  assert.equal(effCtx.signal.aborted, false, "heartbeat abort never fired — the token fence, not the abort, stopped publication");
  assert.equal(effOutcome.kind, "session_failed", `stale Runner completion must not reach handoff (${JSON.stringify(effOutcome)})`);
  assert.match((effOutcome as { reason?: string }).reason ?? "", /lease/i, "rejection names the lost lease");
  assert.equal(effPrCreates, 0, "zombie attempt opened no PR");
  const effBranch = `issue-${effIssue.id}`;
  assert.equal((await git(origin, "branch", "--list", effBranch)).trim(), "", "zombie attempt pushed nothing to origin");
  // Import never ran: a successful import cleans the temp ref up, so the
  // preserved ref at the attempt head proves the fence fired before import.
  // (The local branch ref following the worktree commit is not publication —
  // only the origin push/PR above are, and neither happened.)
  assert.equal(
    (await git(origin, "rev-parse", effRunnerRef).catch(() => "")).trim(),
    effAttemptSha,
    "fenced temp ref preserved intact for inspection (import never ran)"
  );
  assert.ok(effBaseSha && effBaseSha !== effAttemptSha, "attempt advanced past its base in the worktree only");

  // (7) Expired-before-reclaim boundary: the lease expires while the Runner
  // job runs but recovery has not swept it yet — the item still sits
  // `leased` under the SAME token. Status+token checks pass there; only an
  // unexpired-lease fence (atomically extended by the reviewer publication
  // pattern) stops this completion. The fence must also not resurrect the
  // expired lease.
  const expDeckId = "00000000-0000-4000-a000-000000000132";
  const expAgent = createAgent({ name: "not1315-expired-dev", runtime: "claude_code", deckId: expDeckId });
  const expIssue = createIssue({
    title: "NOT-1315 expired-before-reclaim boundary",
    description: "An expired-but-not-reclaimed lease must not publish.",
    acceptanceCriteria: "Stale Runner completion cannot publish",
    repo: coordClone,
    developerAgentId: expAgent.id,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  });
  startWorkflow(expIssue.id);
  const expClaimed = claimWorkItem("not1315-expired", { leaseMs: 60_000 })!;
  assert.equal(expClaimed.issueId, expIssue.id, "expired drive claimed the new issue's developer item");
  const expSession = createWorkerSession({
    issueId: expIssue.id, role: "developer", round: expClaimed.round, agentId: expAgent.id, runtime: "claude_code",
    profileSnapshotJson: serializeProfileSnapshot(buildProfileSnapshot(expAgent, "developer")),
  });
  assert.equal(bindWorkItemSession(expClaimed.id, expSession.id, expClaimed.leaseToken!), true);
  startSession(expSession.id);
  let expPrCreates = 0;
  let expAttemptSha = "";
  let expRunnerRef = "";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const expSpawn = async (input: any) => {
    fs.writeFileSync(path.join(input.cwd, "expired.txt"), "expired attempt\n");
    await git(input.cwd, "add", ".");
    await git(input.cwd, "commit", "-m", "expired attempt");
    expAttemptSha = await git(input.cwd, "rev-parse", "HEAD");
    expRunnerRef = `refs/heads/runner/${expIssue.id}/${expSession.id}`;
    await git(input.cwd, "push", "origin", `HEAD:${expRunnerRef}`);
    // Lease expires mid-job WITHOUT recovery reclaiming it: status stays
    // `leased` and the token is unchanged — only the expiry has passed.
    const past = new Date(Date.now() - 1_000).toISOString();
    getDb().prepare("UPDATE work_items SET lease_expires_at = ? WHERE id = ?").run(past, expClaimed.id);
    const lapsed = getWorkItem(expClaimed.id)!;
    assert.equal(lapsed.status, "leased", "expired window: still leased (recovery has not swept)");
    assert.equal(lapsed.leaseToken, expClaimed.leaseToken, "expired window: token unchanged (not yet reclaimed)");
    assert.ok(lapsed.leaseExpiresAt! < new Date().toISOString(), "expired window: expiry in the past");
    fs.writeFileSync(input.logPath, "expired transcript\n");
    return {
      exitCode: 0, transcript: "expired transcript\n", logPath: input.logPath, timedOut: false,
      runner: { status: "succeeded" as const, jobId: `dealer:${expSession.id}`, ref: expRunnerRef, headSha: expAttemptSha, baseSha: input.baseSha },
    };
  };
  const expGithub = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async viewPr({ branch }: any) {
      if (expPrCreates === 0) return null;
      return { number: 131, url: "https://github.com/o/r/pull/131", baseRefName: "main", headRefName: branch, headRefOid: expAttemptSha, isDraft: true };
    },
    async createDraftPr() {
      expPrCreates += 1;
      return { ok: true, number: 131, url: "https://github.com/o/r/pull/131" };
    },
    async checksSnapshot() { return "success" as const; },
    async publishReview() { throw new Error("unused by the developer effect"); },
  };
  const expDeckCallTool = withDeckGrantChannel(async (_name: string, _args: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify({ id: expDeckId, name: "test-deck" }) }],
  }));
  const expCtx = {
    workItem: { ...expClaimed, workerSessionId: expSession.id },
    issue: getIssue1315(expIssue.id)!,
    instance: getActiveWorkflowInstance(expIssue.id)!,
    signal: new AbortController().signal,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const expOutcome = await runDeveloperEffect(expCtx as any, { spawn: expSpawn as any, github: expGithub as any });
  assert.equal(expOutcome.kind, "session_failed", `expired-before-reclaim completion must not reach handoff (${JSON.stringify(expOutcome)})`);
  assert.match((expOutcome as { reason?: string }).reason ?? "", /lease/i, "rejection names the lost lease");
  assert.equal(expPrCreates, 0, "expired-lease completion opened no PR");
  assert.equal((await git(origin, "branch", "--list", `issue-${expIssue.id}`)).trim(), "", "expired-lease completion pushed nothing to origin");
  assert.equal(
    (await git(origin, "rev-parse", expRunnerRef).catch(() => "")).trim(),
    expAttemptSha,
    "fenced temp ref preserved intact for inspection (import never ran)"
  );
  const afterFence = getWorkItem(expClaimed.id)!;
  assert.equal(afterFence.leaseToken, expClaimed.leaseToken, "failed fence did not resurrect or extend the expired lease");
  assert.ok(afterFence.leaseExpiresAt! < new Date().toISOString(), "expiry still in the past after the refused fence");
});
