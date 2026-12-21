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
import { execFileSync } from "node:child_process";
import { sanitizeArgv, spawnCli } from "./spawn-cli.js";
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

// NOT-1300: the default merge is now the allowlist — login paths (PATH/HOME)
// pass, unrelated ambient vars do not, and the caller overlay always lands.
test("spawnCli inherits only the allowlisted ambient env by default (NOT-1300)", async () => {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-")), "out.ndjson");
  process.env.DEALER_SPAWN_CLI_AMBIENT_PROBE = "ambient-present";
  try {
    const result = await spawnCli(
      "test-run-merged-env",
      process.execPath,
      [
        "-e",
        "console.log(`${'DEALER_SPAWN_CLI_AMBIENT_PROBE' in process.env}|${process.env.MERGED_ONLY}|${process.env.PATH ? 'path-ok' : 'path-missing'}|${process.env.HOME ? 'home-ok' : 'home-missing'}`)",
      ],
      process.cwd(),
      { logPath, timeoutMs: 5000, env: { MERGED_ONLY: "yes" } }
    );
    assert.equal(result.exitCode, 0);
    assert.match(result.transcript, /false\|yes\|path-ok\|home-ok/);
  } finally {
    delete process.env.DEALER_SPAWN_CLI_AMBIENT_PROBE;
  }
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

// NOT-1300: one boundary scenario over the fixture worker, extended through
// the REAL runtime profile materializers. Sentinel daemon secrets never reach
// the child; every runtime profile (claude `--mcp-config`, codex `CODEX_HOME`
// config.toml, cursor `.cursor/mcp.json`, Muse settings.json) is produced by
// its production materializer carrying the authority-issued scoped grant and
// omitting Authorization/admin; an absent grant prevents spawn; terminal
// consumption and revocation prevent reuse — revocation at the grant
// authority (its registry file is what the Deck double consults, so direct
// presentation of a revoked token is refused there too) and in Dealer's
// persisted tombstones (a fresh issuer — daemon restart — still refuses a
// re-presented Runner payload). The fixture worker makes a real JSON-RPC
// `tools/call` to a Deck double process over stdio; `skill-ok` in the receipt
// is the double's answer under the presented headers, not a printed literal.
// Grants here are issued by the in-test authority double (the NOT-1268 issuer
// interface): Dealer code under test never fabricates token material.
test("NOT-1300 allowlisted env + scoped grant gate: real runtime profiles carry authority-issued grants; absent/revoked/consumed prevent spawn", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-cli-1300-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessionId = "00000000-0000-4000-8000-000000001300";
  t.after(() => removeSessionScratchDir(sessionId));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });

  // Real production materializers, loaded through indirect specifiers with
  // local structural types: at the issue base the scoped-grant module and the
  // grant-carrying materializer surface do not exist (bare headers only), so
  // a literal typed import would fail the base `tsc` build before any
  // assertion ran. Indirect loading keeps the pre-fix run behavioral: the
  // first profile assertion fails because no authority-issued grant exists.
  type GrantLike = {
    token: string;
    expiresAt: number;
    revoke: () => Promise<void>;
    assertUsable: (expected?: unknown) => void;
  };
  type IssuerLike = {
    issueLocal: (scope: { deckId: string; workspace: string; runtime: string; sessionId?: string | null }) => Promise<GrantLike>;
    authorityRevocationPending?: (token: string) => boolean;
  };
  type PreparedLike =
    | { ok: true; mcpConfigPath: string; mcpEnv?: Record<string, string>; deckGrant?: GrantLike }
    | { ok: false; kind: string; reason: string };
  type VerifiedLike =
    | { ok: true; deckGrant?: GrantLike }
    | { ok: false; kind: string; reason: string };
  type DeckGrantIssuerCtor = new (opts: { authority?: unknown; tombstoneDir?: string }) => IssuerLike;
  const bindSpecifier: string = "../adapters/agent-deck-bind.js";
  const bindMod = (await import(bindSpecifier)) as unknown as {
    prepareWorkerDeckConnection: (opts: Record<string, unknown>) => Promise<PreparedLike>;
    releaseWorkerDeckConnection: (opts: { mcpConfigPath: string; deckGrant?: GrantLike }) => Promise<void>;
    verifyWorkerDeckConnection: (opts: Record<string, unknown>) => Promise<VerifiedLike>;
  };
  const { prepareWorkerDeckConnection, releaseWorkerDeckConnection, verifyWorkerDeckConnection } = bindMod;
  const sharedSpecifier: string = "@agent-dealer/shared";
  const { roleCeiling } = (await import(sharedSpecifier)) as unknown as {
    roleCeiling: (role: string) => Record<string, unknown>;
  };
  const museSpecifier: string = "./muse-config.js";
  const { prepareMuseAttempt } = (await import(museSpecifier)) as unknown as {
    prepareMuseAttempt: (input: Record<string, unknown>) => {
      settings: { mcpServers: Record<string, { headers: Record<string, string> }> };
      settingsPath: string;
      cleanup: () => void;
    };
  };
  const tomlSpecifier: string = "smol-toml";
  const { parse: parseToml } = (await import(tomlSpecifier)) as unknown as {
    parse: (text: string) => unknown;
  };
  const grantSpecifier: string = "./scoped-grant.js";
  const grantModule = (await import(grantSpecifier).catch(() => null)) as unknown as {
    DeckGrantIssuer?: DeckGrantIssuerCtor;
    adoptRemoteDeckGrant?: (payload: Record<string, unknown>, issuer: IssuerLike) => GrantLike;
  } | null;
  const DeckGrantIssuer = grantModule?.DeckGrantIssuer;
  const adoptRemoteDeckGrant = grantModule?.adoptRemoteDeckGrant;

  // Grant authority double: owns the token registry (file-backed, like Deck's
  // own store). It *issues* tokens and records revocations; the Deck double
  // below consults this same registry per request.
  const authorityStatePath = path.join(dir, "authority-state.json");
  type AuthorityRecord = {
    state: "active" | "revoked";
    deckId: string;
    workspace: string;
    runtime: string;
    sessionId: string | null;
  };
  const readAuthority = (): Record<string, AuthorityRecord> => {
    try {
      return JSON.parse(fs.readFileSync(authorityStatePath, "utf8")) as Record<string, AuthorityRecord>;
    } catch {
      return {};
    }
  };
  let authSeq = 0;
  const authority = {
    issue: async (scope: { deckId: string; workspace: string; runtime: string; sessionId?: string | null }) => {
      const token = `dgr_authority_${++authSeq}`;
      const records = readAuthority();
      records[token] = {
        state: "active",
        deckId: scope.deckId,
        workspace: scope.workspace,
        runtime: scope.runtime,
        sessionId: scope.sessionId ?? null,
      };
      fs.writeFileSync(authorityStatePath, JSON.stringify(records));
      return {
        token,
        deckId: scope.deckId,
        workspace: scope.workspace,
        runtime: scope.runtime,
        sessionId: scope.sessionId ?? null,
        binding: "worker" as const,
        expiresAt: Date.now() + 3_600_000,
      };
    },
    revoke: async (token: string) => {
      const records = readAuthority();
      if (records[token]) {
        records[token] = { ...records[token], state: "revoked" };
        fs.writeFileSync(authorityStatePath, JSON.stringify(records));
      }
    },
  };
  const tombstoneDir = path.join(dir, "grant-tombstones");
  const issuer = DeckGrantIssuer
    ? new DeckGrantIssuer({ authority, tombstoneDir })
    : (authority as never);

  // Deck preflight channel double: answers the bound-deck/playbook verifies.
  // (Issuance goes through the injected issuer's authority above — the same
  // `DeckGrantAuthority` interface the production HTTP/MCP adapters serve.)
  const channelDouble = async (name: string, args: Record<string, unknown>) => {
    if (name === "get_bound_deck") {
      return { content: [{ type: "text" as const, text: JSON.stringify({ id: "deck-1300", name: "fixture-deck" }) }] };
    }
    if (name === "get_playbook") {
      return { content: [{ type: "text" as const, text: JSON.stringify({ id: args.playbook_id }) }] };
    }
    throw new Error(`unexpected deck channel call ${name}`);
  };
  const policy = roleCeiling("reviewer");
  const spawnCliStructural = spawnCli as unknown as (
    runId: string,
    cmd: string,
    args: string[],
    cwd: string,
    opts: Record<string, unknown>
  ) => Promise<{ exitCode: number; transcript: string }>;

  // Deck double: line-delimited JSON-RPC over stdio. Validates the presented
  // grant headers against the AUTHORITY's registry file on every request
  // (active token, scope match; Authorization/admin refused), then answers
  // MCP `initialize` and the `fixture_skill` tools/call.
  const doublePath = path.join(dir, "deck-double.cjs");
  fs.writeFileSync(
    doublePath,
    [
      'const fs = require("node:fs");',
      'const statePath = process.argv[2];',
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      "  let msg; try { msg = JSON.parse(line); } catch { return; }",
      "  const h = (msg.params && msg.params.headers) || {};",
      "  const keys = Object.keys(h).map((k) => k.toLowerCase());",
      '  const registry = JSON.parse(fs.readFileSync(statePath, "utf8"));',
      '  const rec = registry[h["x-agent-deck-grant"]] || {};',
      '  const bad = rec.state !== "active" || h["x-agent-deck-deck-id"] !== rec.deckId || h["x-agent-deck-workspace"] !== rec.workspace || keys.includes("authorization") || keys.some((k) => k.includes("admin"));',
      '  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
      '  const replyErr = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message } }) + "\\n");',
      '  if (bad) return replyErr("grant rejected");',
      '  if (msg.method === "initialize") return reply({ protocolVersion: "2024-11-05", serverInfo: { name: "agent-deck-double" } });',
      '  if (msg.method === "tools/call" && msg.params.name === "fixture_skill") return reply({ content: [{ type: "text", text: JSON.stringify({ skill: "skill-ok", binding: "worker", deckId: h["x-agent-deck-deck-id"] }) }] });',
      '  return replyErr("unknown method");',
      "});",
      "",
    ].join("\n"),
    { mode: 0o700 }
  );
  // Fixture worker: reads the profile headers the test extracted from the real
  // materialized config, connects to the Deck double, invokes the fixture
  // skill over JSON-RPC, and records what it actually presented plus its env.
  const worker = path.join(dir, "worker.cjs");
  fs.writeFileSync(
    worker,
    [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      'const profile = JSON.parse(fs.readFileSync(process.env.FIXTURE_DECK_PROFILE, "utf8"));',
      "const child = spawn(process.execPath, [profile.doublePath, profile.statePath], { stdio: [\"pipe\", \"pipe\", \"inherit\"] });",
      'let buf = ""; const pending = new Map();',
      'child.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; const m = JSON.parse(line); const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); } } });',
      'function call(id, method, params) { return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n"); }); }',
      "(async () => {",
      "  const headers = profile.headers;",
      '  const init = await call(1, "initialize", { headers });',
      '  const res = await call(2, "tools/call", { headers, name: "fixture_skill", arguments: {} });',
      "  const payload = JSON.parse(res.content[0].text);",
      '  fs.writeFileSync("receipt.json", JSON.stringify({ linear: "LINEAR_API_KEY" in process.env, daemon: "AGENT_DEALER_DAEMON_SECRET" in process.env, pathOk: Boolean(process.env.PATH), homeOk: Boolean(process.env.HOME), skill: payload.skill, binding: payload.binding, deckId: payload.deckId, grantHeader: headers["x-agent-deck-grant"] ?? null, hasAuth: "Authorization" in headers, hasAdmin: Object.keys(headers).some((k) => k.toLowerCase().includes("admin")), server: init.serverInfo.name }));',
      '  console.log("skill:" + payload.skill + ":" + payload.binding);',
      "  child.kill(); process.exit(0);",
      '})().catch((e) => { console.error("skill-call-failed: " + e.message); process.exit(3); });',
      "",
    ].join("\n"),
    { mode: 0o700 }
  );
  const profilePath = path.join(dir, "profile.json");
  const scope = { deckId: "deck-1300", workspace: dir, runtime: "claude_code", sessionId };

  process.env.LINEAR_API_KEY = "lin-sentinel-1300";
  process.env.AGENT_DEALER_DAEMON_SECRET = "daemon-sentinel-1300";
  t.after(() => {
    delete process.env.LINEAR_API_KEY;
    delete process.env.AGENT_DEALER_DAEMON_SECRET;
  });

  const assertWorkerHeaders = (
    headers: Record<string, string>,
    grant: GrantLike | undefined,
    workspace: string,
    runtime: string
  ) => {
    assert.ok(grant?.token, `${runtime}: preflight returns an authority-issued grant`);
    assert.equal(headers["x-agent-deck-grant"], grant.token, `${runtime}: materialized profile carries the authority-issued grant`);
    assert.equal(headers["x-agent-deck-deck-id"], "deck-1300", `${runtime}: deck scope`);
    assert.equal(headers["x-agent-deck-workspace"], workspace, `${runtime}: workspace scope`);
    assert.equal("Authorization" in headers, false, `${runtime}: no Authorization header`);
    assert.equal(
      Object.keys(headers).some((k) => /authorization|admin/i.test(k)),
      false,
      `${runtime}: no admin binding`
    );
    assert.equal(readAuthority()[grant.token]?.state, "active", `${runtime}: token issued and active at the authority`);
  };

  const spawnWithProfile = async (
    runtime: string,
    workspace: string,
    headers: Record<string, string>,
    grant: GrantLike | undefined,
    label: string
  ) => {
    fs.writeFileSync(profilePath, JSON.stringify({ headers, doublePath, statePath: authorityStatePath }));
    const receiptPath = path.join(workspace, "receipt.json");
    const res = await spawnCliStructural(`t1300-${label}`, worker, [], workspace, {
      logPath: path.join(dir, `${label}.ndjson`),
      timeoutMs: 5000,
      runtime,
      sessionId,
      requireDeckGrant: true,
      deckGrant: grant,
      env: { FIXTURE_DECK_PROFILE: profilePath },
    });
    assert.equal(res.exitCode, 0, `${runtime} fixture skill call failed: ${res.transcript}`);
    assert.match(res.transcript, /skill:skill-ok:worker/);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
    assert.equal(receipt.linear, false, "sentinel LINEAR_API_KEY never reaches the child");
    assert.equal(receipt.daemon, false, "unrelated daemon variable never reaches the child");
    assert.equal(receipt.pathOk, true, "allowlisted PATH retained");
    assert.equal(receipt.homeOk, true, "allowlisted HOME (login path) retained");
    assert.equal(receipt.skill, "skill-ok", "skill result came from the Deck double's tools/call answer");
    assert.equal(receipt.binding, "worker", "double answered under the approved worker binding");
    assert.equal(receipt.deckId, "deck-1300");
    assert.equal(receipt.grantHeader, grant?.token, "worker presented the scoped grant header to Deck");
    assert.equal(receipt.hasAuth, false, "no Authorization presented to Deck");
    assert.equal(receipt.hasAdmin, false, "no admin binding presented to Deck");
    assert.equal(receipt.server, "agent-deck-double", "worker actually connected to the Deck double");
    fs.rmSync(receiptPath, { force: true });
  };

  // Absent grant prevents spawn: no child, no receipt, no log.
  const absentLog = path.join(dir, "absent.ndjson");
  await assert.rejects(
    spawnCliStructural("t1300-absent", worker, [], dir, {
      logPath: absentLog,
      timeoutMs: 5000,
      runtime: "claude_code",
      sessionId,
      requireDeckGrant: true,
    }),
    { code: "deck_grant_missing" }
  );
  assert.equal(fs.existsSync(path.join(dir, "receipt.json")), false, "absent grant: no child ran");
  assert.equal(fs.existsSync(absentLog), false, "absent grant: no spawn started");

  // No authority configured: local issuance fails closed at the preflight —
  // Dealer never fabricates a token to fall back on.
  const noAuthorityIssuer = DeckGrantIssuer ? new DeckGrantIssuer({ tombstoneDir }) : issuer;
  const absentPrepared = await prepareWorkerDeckConnection({
    deckId: "deck-1300",
    worktreePath: dir,
    runtime: "claude_code",
    policy,
    sessionId,
    grantIssuer: noAuthorityIssuer,
    verifyCallTool: channelDouble,
  });
  assert.equal(absentPrepared.ok, false, "no authority: preflight fails closed");
  if (!absentPrepared.ok) assert.match(absentPrepared.reason, /deck_grant_missing/);

  // claude_code: real `--mcp-config` materializer.
  const preparedClaude = await prepareWorkerDeckConnection({
    deckId: "deck-1300",
    worktreePath: dir,
    runtime: "claude_code",
    policy,
    sessionId,
    grantIssuer: issuer,
    verifyCallTool: channelDouble,
  });
  assert.equal(preparedClaude.ok, true, preparedClaude.ok ? "" : preparedClaude.reason);
  if (!preparedClaude.ok) throw new Error("unreachable");
  const claudeHeaders = (
    JSON.parse(fs.readFileSync(preparedClaude.mcpConfigPath, "utf8")) as {
      mcpServers: Record<string, { headers: Record<string, string> }>;
    }
  ).mcpServers["agent-deck"].headers;
  assertWorkerHeaders(claudeHeaders, preparedClaude.deckGrant, dir, "claude_code");
  await spawnWithProfile("claude_code", dir, claudeHeaders, preparedClaude.deckGrant, "claude");

  // Terminal consumption prevents reuse of the claude grant.
  await assert.rejects(
    spawnCliStructural("t1300-reuse", worker, [], dir, {
      logPath: path.join(dir, "reuse.ndjson"),
      timeoutMs: 5000,
      runtime: "claude_code",
      sessionId,
      requireDeckGrant: true,
      deckGrant: preparedClaude.deckGrant,
    }),
    { code: "deck_grant_consumed" }
  );
  assert.equal(fs.existsSync(path.join(dir, "receipt.json")), false, "consumed grant never spawns again");
  await releaseWorkerDeckConnection({ mcpConfigPath: preparedClaude.mcpConfigPath, deckGrant: preparedClaude.deckGrant });

  // codex_local: real CODEX_HOME config.toml materializer.
  const preparedCodex = await prepareWorkerDeckConnection({
    deckId: "deck-1300",
    worktreePath: dir,
    runtime: "codex_local",
    policy,
    sessionId,
    grantIssuer: issuer,
    verifyCallTool: channelDouble,
  });
  assert.equal(preparedCodex.ok, true, preparedCodex.ok ? "" : preparedCodex.reason);
  if (!preparedCodex.ok) throw new Error("unreachable");
  const codexToml = parseToml(fs.readFileSync(path.join(preparedCodex.mcpConfigPath, "config.toml"), "utf8")) as {
    mcp_servers: Record<string, { http_headers?: Record<string, string> }>;
  };
  const codexHeaders = codexToml.mcp_servers["agent-deck"].http_headers ?? {};
  assertWorkerHeaders(codexHeaders, preparedCodex.deckGrant, dir, "codex_local");
  assert.equal(preparedCodex.mcpEnv?.CODEX_HOME, preparedCodex.mcpConfigPath);
  await spawnWithProfile("codex_local", dir, codexHeaders, preparedCodex.deckGrant, "codex");
  await releaseWorkerDeckConnection({ mcpConfigPath: preparedCodex.mcpConfigPath, deckGrant: preparedCodex.deckGrant });

  // cursor_local: real `.cursor/mcp.json` materializer (inside the git worktree).
  const preparedCursor = await prepareWorkerDeckConnection({
    deckId: "deck-1300",
    worktreePath: dir,
    runtime: "cursor_local",
    policy,
    sessionId,
    grantIssuer: issuer,
    verifyCallTool: channelDouble,
  });
  assert.equal(preparedCursor.ok, true, preparedCursor.ok ? "" : preparedCursor.reason);
  if (!preparedCursor.ok) throw new Error("unreachable");
  const cursorHeaders = (
    JSON.parse(fs.readFileSync(preparedCursor.mcpConfigPath, "utf8")) as {
      mcpServers: Record<string, { headers: Record<string, string> }>;
    }
  ).mcpServers["agent-deck"].headers;
  assertWorkerHeaders(cursorHeaders, preparedCursor.deckGrant, dir, "cursor_local");
  await spawnWithProfile("cursor_local", dir, cursorHeaders, preparedCursor.deckGrant, "cursor");
  await releaseWorkerDeckConnection({ mcpConfigPath: preparedCursor.mcpConfigPath, deckGrant: preparedCursor.deckGrant });

  // muse_code: real preflight (`verifyWorkerDeckConnection`) + real Muse
  // settings generation (`prepareMuseAttempt`).
  const museWt = path.join(dir, "muse-worktree");
  const museBaseDir = path.join(dir, "muse-attempts");
  fs.mkdirSync(museWt, { recursive: true });
  fs.mkdirSync(museBaseDir, { recursive: true });
  const verifiedMuse = await verifyWorkerDeckConnection({
    deckId: "deck-1300",
    worktreePath: museWt,
    runtime: "muse_code",
    sessionId,
    grantIssuer: issuer,
    callTool: channelDouble,
  });
  assert.equal(verifiedMuse.ok, true, verifiedMuse.ok ? "" : verifiedMuse.reason);
  if (!verifiedMuse.ok) throw new Error("unreachable");
  assert.ok(verifiedMuse.deckGrant?.token, "muse_code: preflight returns an authority-issued grant");
  const museAttempt = prepareMuseAttempt({
    role: "developer",
    worktreePath: museWt,
    baseDir: museBaseDir,
    agentDeck: {
      url: "http://127.0.0.1:42220/mcp",
      deckId: "deck-1300",
      workspace: museWt,
      grantToken: verifiedMuse.deckGrant.token,
    },
    credential: { kind: "api-key", apiKey: "mk-test-1300-fixture-key" },
    sessionId,
    prompt: "Implement the fixture skill",
    maxModelSteps: 10,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? dir },
  });
  try {
    const museHeaders = museAttempt.settings.mcpServers["agent-deck"].headers;
    const onDisk = JSON.parse(fs.readFileSync(museAttempt.settingsPath, "utf8")) as typeof museAttempt.settings;
    assert.deepEqual(onDisk.mcpServers["agent-deck"].headers, museHeaders, "muse_code: on-disk settings carry the same headers");
    assertWorkerHeaders(museHeaders, verifiedMuse.deckGrant, museWt, "muse_code");
    await spawnWithProfile("muse_code", museWt, museHeaders, verifiedMuse.deckGrant, "muse");
  } finally {
    museAttempt.cleanup();
  }

  // Revocation is terminal at the authority AND across a Dealer restart:
  // revoke reaches the authority registry, a fresh issuer (restart) still
  // refuses the re-presented Runner payload, and direct presentation of the
  // revoked token to the Deck double (bypassing Dealer's spawn gate) is
  // refused by the double consulting that same authority registry.
  assert.ok(DeckGrantIssuer && adoptRemoteDeckGrant, "scoped-grant module must exist for the revocation boundary");
  if (!DeckGrantIssuer || !adoptRemoteDeckGrant) throw new Error("unreachable");
  const revokedGrant = await issuer.issueLocal(scope);
  await revokedGrant.revoke();
  assert.equal(readAuthority()[revokedGrant.token]?.state, "revoked", "revocation reached the grant authority");
  await assert.rejects(
    spawnCliStructural("t1300-revoked", worker, [], dir, {
      logPath: path.join(dir, "revoked.ndjson"),
      timeoutMs: 5000,
      runtime: "claude_code",
      sessionId,
      requireDeckGrant: true,
      deckGrant: revokedGrant,
    }),
    { code: "deck_grant_revoked" }
  );
  const revokedPayload = {
    token: revokedGrant.token,
    deckId: scope.deckId,
    workspace: dir,
    runtime: "claude_code",
    sessionId,
    binding: "worker" as const,
    expiresAt: revokedGrant.expiresAt,
  };
  assert.throws(() => adoptRemoteDeckGrant(revokedPayload, issuer).assertUsable(scope), { code: "deck_grant_revoked" });
  const restartedIssuer = new DeckGrantIssuer({ authority, tombstoneDir });
  assert.throws(
    () => adoptRemoteDeckGrant(revokedPayload, restartedIssuer).assertUsable(scope),
    { code: "deck_grant_revoked" }
  );
  assert.equal(fs.existsSync(path.join(dir, "receipt.json")), false, "revoked grant never spawns");
  fs.writeFileSync(
    profilePath,
    JSON.stringify({
      headers: { ...claudeHeaders, "x-agent-deck-grant": revokedGrant.token },
      doublePath,
      statePath: authorityStatePath,
    })
  );
  const direct = await spawnCliStructural("t1300-direct-revoked", worker, [], dir, {
    logPath: path.join(dir, "direct-revoked.ndjson"),
    timeoutMs: 5000,
    runtime: "claude_code",
    sessionId,
    env: { FIXTURE_DECK_PROFILE: profilePath },
  });
  assert.notEqual(direct.exitCode, 0, "direct presentation of a revoked token must fail at Deck");
  assert.match(
    fs.readFileSync(path.join(dir, "direct-revoked.ndjson"), "utf8"),
    /skill-call-failed: grant rejected/,
    "the Deck double refused the revoked token (stderr lands in the spawn log)"
  );
  assert.equal(fs.existsSync(path.join(dir, "receipt.json")), false, "revoked token answered no skill call");

  // Runner-issued (typed) grant adopted remotely runs the fixture skill
  // within profile through the real claude materializer.
  const remoteIssued = await authority.issue(scope);
  const preparedRemote = await prepareWorkerDeckConnection({
    deckId: "deck-1300",
    worktreePath: dir,
    runtime: "claude_code",
    policy,
    sessionId,
    grantIssuer: issuer,
    deckGrantPayload: remoteIssued,
    verifyCallTool: channelDouble,
  });
  assert.equal(preparedRemote.ok, true, preparedRemote.ok ? "" : preparedRemote.reason);
  if (!preparedRemote.ok) throw new Error("unreachable");
  const remoteHeaders = (
    JSON.parse(fs.readFileSync(preparedRemote.mcpConfigPath, "utf8")) as {
      mcpServers: Record<string, { headers: Record<string, string> }>;
    }
  ).mcpServers["agent-deck"].headers;
  assertWorkerHeaders(remoteHeaders, preparedRemote.deckGrant, dir, "claude_code (Runner grant)");
  await spawnWithProfile("claude_code", dir, remoteHeaders, preparedRemote.deckGrant, "remote");
  await releaseWorkerDeckConnection({
    mcpConfigPath: preparedRemote.mcpConfigPath,
    deckGrant: preparedRemote.deckGrant,
  });

  // Fail-closed bindings: admin and missing-binding payloads are refused.
  assert.throws(
    () =>
      adoptRemoteDeckGrant(
        {
          token: "dgr_admin_1300",
          deckId: scope.deckId,
          workspace: dir,
          runtime: "claude_code",
          binding: "admin",
          expiresAt: Date.now() + 60_000,
        } as never,
        issuer
      ),
    { code: "deck_grant_scope_mismatch" }
  );
  assert.throws(
    () =>
      adoptRemoteDeckGrant(
        {
          token: "dgr_nobind_1300",
          deckId: scope.deckId,
          workspace: dir,
          runtime: "claude_code",
          sessionId,
          expiresAt: Date.now() + 60_000,
        } as never,
        issuer
      ),
    { code: "deck_grant_scope_mismatch" }
  );

  // Session scope is fail-closed: a grant requested for a concrete session
  // whose payload lost its binding (sessionId null) is refused at issuance,
  // at usability, and at spawn — never accepted as session-bound.
  const nullSessionIssuer = new DeckGrantIssuer({
    authority: {
      issue: async (s: { deckId: string; workspace: string; runtime: string; sessionId?: string | null }) => ({
        ...(await authority.issue(s)),
        sessionId: null,
      }),
      revoke: authority.revoke,
    },
    tombstoneDir,
  });
  await assert.rejects(nullSessionIssuer.issueLocal(scope), { code: "deck_grant_scope_mismatch" });
  const nullSessionGrant = adoptRemoteDeckGrant(
    {
      token: "dgr_nullsession_1300",
      deckId: scope.deckId,
      workspace: dir,
      runtime: "claude_code",
      sessionId: null,
      binding: "worker",
      expiresAt: Date.now() + 3_600_000,
    } as never,
    issuer
  );
  assert.throws(() => nullSessionGrant.assertUsable(scope), { code: "deck_grant_scope_mismatch" });
  await assert.rejects(
    spawnCliStructural("t1300-null-session", worker, [], dir, {
      logPath: path.join(dir, "null-session.ndjson"),
      timeoutMs: 5000,
      runtime: "claude_code",
      sessionId,
      requireDeckGrant: true,
      deckGrant: nullSessionGrant,
    }),
    { code: "deck_grant_scope_mismatch" }
  );

  // Authority revocation failure is not terminal success: revoke() rejects,
  // the local tombstone stands, the bearer stays active at the authority,
  // and a durable retry (re-revoke once the authority recovers) acks it.
  let revokeOutage = true;
  const outageAuthority = {
    issue: authority.issue,
    revoke: async (token: string) => {
      if (revokeOutage) throw new Error("authority unreachable (fixture)");
      await authority.revoke(token);
    },
  };
  const outageIssuer = new DeckGrantIssuer({ authority: outageAuthority, tombstoneDir });
  const outageGrant = await outageIssuer.issueLocal(scope);
  await assert.rejects(outageGrant.revoke(), { code: "deck_grant_revoke_failed" });
  assert.equal(
    readAuthority()[outageGrant.token]?.state,
    "active",
    "bearer still active at the authority after a failed revocation"
  );
  assert.throws(() => outageGrant.assertUsable(scope), { code: "deck_grant_revoked" });
  assert.equal(outageIssuer.authorityRevocationPending?.(outageGrant.token), true, "pending revocation is surfaced");
  const restartedOutageIssuer = new DeckGrantIssuer({ authority: outageAuthority, tombstoneDir });
  assert.equal(
    restartedOutageIssuer.authorityRevocationPending?.(outageGrant.token),
    true,
    "pending revocation survives a restart (persisted, not claimed terminal)"
  );
  revokeOutage = false;
  await outageGrant.revoke();
  assert.equal(readAuthority()[outageGrant.token]?.state, "revoked", "durable retry revoked the bearer at the authority");
  assert.equal(outageIssuer.authorityRevocationPending?.(outageGrant.token), false);
});
