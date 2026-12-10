// NOT-802 R2 acceptance: suite-owned HOME/data roots and explicit live Muse probes.
//
// - Automated fixtures resolve every user-writable root under the suite
//   scratch root, never under the outer HOME. An outer fake HOME holding
//   dotenv, auth, and configuration canaries stays unread and unchanged.
// - An unconfigured smoke (`muse-smoke.mts` without MUSE_SMOKE_AGENT_DECK_URL)
//   exits before spawning Muse.
// - An explicitly configured isolated stand-in (`MUSE_CLI` stub +
//   `AGENT_DEALER_MUSE_PROBE_ENDPOINT`) receives only expected requests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveMuseAuthFile, resolveMuseBin } from "../cli-env.js";
import { getDataDir } from "../db/index.js";
import { assertSuiteHomeIsolated, getSuiteHome } from "./suite-home.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key]!;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("R2: automated fixtures resolve every owned root under suite scratch", () => {
  assertSuiteHomeIsolated();
  const suite = getSuiteHome();
  const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT!;
  // Dealer data dir follows the suite AGENT_DEALER_HOME, never ~/.agent-dealer.
  const dataDir = getDataDir();
  assert.ok(
    path.relative(scratch, dataDir).startsWith("..") === false,
    `getDataDir()=${dataDir} escapes suite scratch ${scratch}`,
  );
  // Muse auth file follows suite XDG_CONFIG_HOME, never the outer config.
  const authFile = resolveMuseAuthFile();
  assert.ok(
    path.relative(scratch, authFile).startsWith("..") === false,
    `resolveMuseAuthFile()=${authFile} escapes suite scratch ${scratch}`,
  );
  // Suite HOME differs from the preserved outer HOME.
  assert.notEqual(path.resolve(suite.home), path.resolve(suite.outerHome));
  // Private HOME: the suite root, HOME, and every configuration/data root is
  // mode 0700 regardless of the process umask.
  const privateDirs: Record<string, string> = {
    suiteRoot: scratch,
    HOME: suite.home,
    XDG_CONFIG_HOME: suite.configHome,
    XDG_DATA_HOME: suite.dataHome,
    XDG_STATE_HOME: suite.stateHome,
    XDG_CACHE_HOME: suite.cacheHome,
    AGENT_DEALER_HOME: suite.dealerHome,
    AGENT_DECK_HOME: suite.deckHome,
    CODEX_HOME: suite.codexHome,
    CURSOR_INDIVIDUAL_HOME: suite.cursorHome,
  };
  for (const [name, dir] of Object.entries(privateDirs)) {
    const mode = fs.statSync(dir).mode & 0o777;
    assert.equal(mode, 0o700, `${name}=${dir} is not private (mode ${mode.toString(8)})`);
  }
});

test("R2: outer fake HOME canaries stay unread and unchanged", () => {
  const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT!;
  const outer = fs.mkdtempSync(path.join(scratch, "outer-home-"));
  // dotenv, auth, and configuration canaries mirroring a real operator HOME.
  const canaries: Record<string, string> = {
    ".env": "LIVE_SECRET=outer-dotenv-canary\n",
    ".config/muse/auth.json": JSON.stringify({ token: "outer-auth-canary" }),
    ".agent-deck/config.json": JSON.stringify({ live: "outer-deck-canary" }),
    ".claude.json": JSON.stringify({ outer: "claude-canary" }),
    "leaders/leader.json": JSON.stringify({ outer: "leaders-canary" }),
  };
  for (const [rel, content] of Object.entries(canaries)) {
    const full = path.join(outer, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  const snapshot = new Map<string, { content: string; mtimeMs: number }>();
  for (const rel of Object.keys(canaries)) {
    const full = path.join(outer, rel);
    snapshot.set(rel, { content: fs.readFileSync(full, "utf8"), mtimeMs: fs.statSync(full).mtimeMs });
  }

  // Fresh child starting with HOME set to the fake outer directory, through
  // the shared preload — the automated entry point. The child resolves every
  // fixture path automated tests use (suite HOME, Dealer data, Muse auth,
  // Muse binary) while tracing Node fs opens under the outer HOME, then
  // reports its resolved roots. This proves the fixtures left the outer HOME
  // unread — not merely that our own snapshot reads left bytes/mtimes alone.
  const childParent = fs.mkdtempSync(path.join(os.tmpdir(), "r2-outer-child-"));
  try {
    const stub = path.join(childParent, "muse-stub");
    fs.writeFileSync(stub, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(stub, 0o755);
    const childScript = path.join(childParent, "outer-child.mts");
    fs.writeFileSync(
      childScript,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        `import { assertSuiteHomeIsolated, getSuiteHome } from ${JSON.stringify(path.join(repoRoot, "packages/server/src/test-support/suite-home.js"))};`,
        `import { resolveMuseAuthFile, resolveMuseBin } from ${JSON.stringify(path.join(repoRoot, "packages/server/src/cli-env.js"))};`,
        `import { getDataDir } from ${JSON.stringify(path.join(repoRoot, "packages/server/src/db/index.js"))};`,
        "const outer = process.env.AGENT_DEALER_TEST_OUTER_HOME!;",
        "const opensUnderOuter: string[] = [];",
        "const isUnderOuter = (p: unknown): string | null => {",
        "  if (typeof p !== 'string') return null;",
        "  try {",
        "    const rel = path.relative(outer, path.resolve(p));",
        "    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;",
        "    return p;",
        "  } catch { return null; }",
        "};",
        "for (const name of ['readFileSync','existsSync','statSync','lstatSync','readdirSync','openSync','mkdirSync','realpathSync'] as const) {",
        "  const orig = (fs as any)[name].bind(fs);",
        "  (fs as any)[name] = (...args: any[]) => {",
        "    const hit = isUnderOuter(args[0]);",
        "    if (hit) opensUnderOuter.push(`${name}:${hit}`);",
        "    return orig(...args);",
        "  };",
        "}",
        "assertSuiteHomeIsolated();",
        "const suite = getSuiteHome();",
        "const dataDir = getDataDir();",
        "const authFile = resolveMuseAuthFile();",
        "const museBin = resolveMuseBin();",
        "console.log(JSON.stringify({ suite, dataDir, authFile, museBin, opensUnderOuter }));",
      ].join("\n"),
    );
    const preload = path.join(repoRoot, "scripts/test/preload.mjs");
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: outer,
      TMPDIR: childParent,
      TMP: childParent,
      TEMP: childParent,
      MUSE_CLI: stub,
    };
    // The child preserves HOME=outer as its own outer HOME and allocates a
    // fresh suite root — it must not inherit the parent's suite assignment.
    delete childEnv.AGENT_DEALER_TEST_OUTER_HOME;
    delete childEnv.AGENT_DEALER_TEST_SCRATCH_ROOT;
    delete childEnv.AGENT_DEALER_TEST_ISOLATION;
    const r = spawnSync(process.execPath, ["--import", preload, "--import", "tsx", childScript], {
      env: childEnv,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, `outer-HOME child exits 0: ${r.stderr}`);
    const report = JSON.parse(r.stdout.trim().split("\n").pop()!) as {
      suite: { home: string; outerHome: string };
      dataDir: string;
      authFile: string;
      museBin: string;
      opensUnderOuter: string[];
    };
    // The child started with HOME=outer and the preload preserved it as outer,
    // then redirected every owned root elsewhere.
    assert.equal(path.resolve(report.suite.outerHome), path.resolve(outer), "child outer is the fake HOME");
    assert.notEqual(path.resolve(report.suite.home), path.resolve(outer), "child suite HOME differs from outer");
    for (const [name, value] of Object.entries({
      "suite.home": report.suite.home,
      dataDir: report.dataDir,
      authFile: report.authFile,
      museBin: report.museBin,
    })) {
      const rel = path.relative(outer, path.resolve(value));
      assert.ok(
        rel.startsWith("..") || path.isAbsolute(rel),
        `${name}=${value} escapes the fake outer HOME`,
      );
    }
    assert.equal(report.museBin, stub, "child resolves the isolated stub, not outer");
    assert.deepEqual(report.opensUnderOuter, [], "child fs never opened the outer HOME");
  } finally {
    fs.rmSync(childParent, { recursive: true, force: true });
  }

  // The outer tree is unchanged: same files, same bytes, same mtimes, nothing added.
  for (const [rel, before] of snapshot) {
    const full = path.join(outer, rel);
    assert.equal(fs.readFileSync(full, "utf8"), before.content, `${rel} content changed`);
    assert.equal(fs.statSync(full).mtimeMs, before.mtimeMs, `${rel} mtime changed`);
  }
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? walk(full) : [path.relative(outer, full)];
    });
  assert.deepEqual(new Set(walk(outer)), new Set(Object.keys(canaries)), "outer HOME gained or lost files");
  fs.rmSync(outer, { recursive: true, force: true });
});

test("R2: unconfigured smoke exits before spawning Muse", () => {
  const smoke = path.join(repoRoot, "scripts/muse-smoke.mts");
  // Without MUSE_SMOKE=1 it refuses (paid-session gate).
  let r = spawnSync(process.execPath, ["--import", "tsx", smoke], {
    env: { ...process.env, MUSE_SMOKE: undefined, MUSE_CLI: "/nonexistent-muse-standin" },
    encoding: "utf8",
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /MUSE_SMOKE=1/);
  // With MUSE_SMOKE=1 and a deck id but no explicit endpoint it still refuses —
  // before any git work, before spawning Muse.
  r = spawnSync(process.execPath, ["--import", "tsx", smoke], {
    env: {
      ...process.env,
      MUSE_SMOKE: "1",
      MUSE_SMOKE_DECK_ID: "test-deck",
      MUSE_SMOKE_AGENT_DECK_URL: undefined,
      MUSE_CLI: "/nonexistent-muse-standin",
    },
    encoding: "utf8",
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /MUSE_SMOKE_AGENT_DECK_URL/);
});

test("R2: live Muse probe requires an explicit endpoint under isolation", async () => {
  const { assertMuseProbeAllowed, MuseProbeSkippedError } = await import("../capacity/muse-probe.js");
  const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT!;
  const validStubDir = fs.mkdtempSync(path.join(scratch, "muse-endpoint-valid-"));
  const validStub = path.join(validStubDir, "muse");
  fs.writeFileSync(validStub, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(validStub, 0o755);
  const savedSkip = process.env.AGENT_DEALER_SKIP_LIVE_PROBE;
  const savedEndpoint = process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT;
  const savedIsolation = process.env.AGENT_DEALER_TEST_ISOLATION;
  try {
    process.env.AGENT_DEALER_TEST_ISOLATION = "1";
    delete process.env.AGENT_DEALER_SKIP_LIVE_PROBE;
    delete process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT;
    assert.throws(() => assertMuseProbeAllowed(), /AGENT_DEALER_MUSE_PROBE_ENDPOINT/);
    // SKIP short-circuits with a distinct skipped error (no spawn).
    process.env.AGENT_DEALER_SKIP_LIVE_PROBE = "1";
    assert.throws(() => assertMuseProbeAllowed(), MuseProbeSkippedError);
    delete process.env.AGENT_DEALER_SKIP_LIVE_PROBE;
    // A URL or bare word must never authorize the ambient binary.
    process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT = "http://127.0.0.1:45999/stand-in";
    assert.throws(() => assertMuseProbeAllowed(), /absolute.*stand-in binary/);
    process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT = "muse";
    assert.throws(() => assertMuseProbeAllowed(), /absolute.*stand-in binary/);
    // A missing file is refused.
    process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT = path.join(scratch, "no-such-muse-standin");
    assert.throws(() => assertMuseProbeAllowed(), /existing stand-in binary/);
    // A file outside the suite root is refused. (os.tmpdir() is the suite root
    // itself under isolation, so use a sibling under the supplied parent.)
    const outside = path.join(
      path.dirname(scratch),
      `muse-outside-${process.pid}-${Date.now()}`,
    );
    fs.writeFileSync(outside, "#!/bin/sh\nexit 0\n");
    try {
      process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT = outside;
      assert.throws(() => assertMuseProbeAllowed(), /escapes the suite/);
    } finally {
      fs.rmSync(outside, { force: true });
    }
    // An explicit isolated stand-in path permits the probe and routes it.
    process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT = validStub;
    assert.equal(assertMuseProbeAllowed(), validStub);
  } finally {
    if (savedSkip === undefined) delete process.env.AGENT_DEALER_SKIP_LIVE_PROBE;
    else process.env.AGENT_DEALER_SKIP_LIVE_PROBE = savedSkip;
    if (savedEndpoint === undefined) delete process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT;
    else process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT = savedEndpoint;
    if (savedIsolation === undefined) delete process.env.AGENT_DEALER_TEST_ISOLATION;
    else process.env.AGENT_DEALER_TEST_ISOLATION = savedIsolation;
    fs.rmSync(validStubDir, { recursive: true, force: true });
  }
});

test("R2: explicitly configured isolated stand-in receives only expected requests", async () => {
  const { runMuseCapacityProbe, MUSE_CAPACITY_PROBE_SERVE_ARGV } = await import(
    "../capacity/muse-probe.js"
  );
  const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT!;
  const binDir = fs.mkdtempSync(path.join(scratch, "muse-standin-"));
  const callsLog = path.join(binDir, "calls.ndjson");
  // Stand-in `muse`: records argv (one line per invocation), then exits without
  // speaking the serve protocol — the probe is unadmitted, but the argv log
  // proves the probe's spawn reached exactly this binary.
  const stub = path.join(binDir, "muse");
  fs.writeFileSync(
    stub,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(callsLog)}\nexit 3\n`,
  );
  fs.chmodSync(stub, 0o755);
  const savedSkip = process.env.AGENT_DEALER_SKIP_LIVE_PROBE;
  const savedEndpoint = process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT;
  const savedMuseCli = process.env.MUSE_CLI;
  const savedApiKey = process.env.META_API_KEY;
  const savedIsolation = process.env.AGENT_DEALER_TEST_ISOLATION;
  try {
    process.env.AGENT_DEALER_TEST_ISOLATION = "1";
    delete process.env.AGENT_DEALER_SKIP_LIVE_PROBE;
    // MUSE_CLI points at a missing binary: if the probe used it (or the
    // ambient `muse`) instead of the endpoint, the stand-in would stay silent.
    process.env.MUSE_CLI = "/nonexistent-muse-standin";
    process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT = stub;
    // Fake credential so the host attempts the spawn (isolated, never real).
    process.env.META_API_KEY = "test-fake-muse-probe-key";
    const result = await runMuseCapacityProbe(Date.now(), { timeoutMs: 5000 });
    // The stub speaks no serve protocol, so the turn is never admitted — but
    // the spawn itself must have reached the stand-in.
    assert.equal(result.admitted, false);
    assert.equal(result.failureKind, "unadmitted");
  } finally {
    if (savedSkip === undefined) delete process.env.AGENT_DEALER_SKIP_LIVE_PROBE;
    else process.env.AGENT_DEALER_SKIP_LIVE_PROBE = savedSkip;
    if (savedEndpoint === undefined) delete process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT;
    else process.env.AGENT_DEALER_MUSE_PROBE_ENDPOINT = savedEndpoint;
    if (savedMuseCli === undefined) delete process.env.MUSE_CLI;
    else process.env.MUSE_CLI = savedMuseCli;
    if (savedApiKey === undefined) delete process.env.META_API_KEY;
    else process.env.META_API_KEY = savedApiKey;
    if (savedIsolation === undefined) delete process.env.AGENT_DEALER_TEST_ISOLATION;
    else process.env.AGENT_DEALER_TEST_ISOLATION = savedIsolation;
  }
  const calls = fs
    .readFileSync(callsLog, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const expected = [...MUSE_CAPACITY_PROBE_SERVE_ARGV].join(" ");
  assert.deepEqual(calls, [expected], "stand-in received only the probe's serve invocation");
  fs.rmSync(binDir, { recursive: true, force: true });
});

test("R2: reusable fixture templates use the test endpoint placeholder", () => {
  // No reusable template may name the shipped Deck ports — the only fixture
  // that names a live endpoint is the intentional live-smoke configuration
  // (scripts/muse-smoke.mts, which takes its URL from MUSE_SMOKE_AGENT_DECK_URL
  // and never hardcodes one). Historical probe logs under
  // runners/fixtures/muse-code/manifest.json record the live port from real
  // runs and are data, not reusable templates — out of scope here.
  const offenders: string[] = [];
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return walk(full);
      return [full];
    });
  const roots = [
    path.join(repoRoot, "packages/server/src/coordinator"),
    path.join(repoRoot, "packages/server/src/runners"),
  ];
  for (const root of roots) {
    for (const full of walk(root)) {
      // Recursive: immediate *.test.ts only would miss nested tests and every
      // reusable template under runners/fixtures.
      if (!full.endsWith(".test.ts") && !full.endsWith(".template.json")) continue;
      if (full.endsWith("manifest.json")) continue;
      const text = fs.readFileSync(full, "utf8");
      // Config-shape URLs (http…:1110/1111…) are banned; bare port strings in
      // fake error text or UUIDs are out of scope for this check.
      for (const m of text.matchAll(/https?:\/\/[^\s"']*?:111[01][^\s"']*/g)) {
        offenders.push(`${path.relative(repoRoot, full)}: ${m[0]}`);
      }
    }
  }
  // The reusable isolated settings template pins the suite placeholder.
  const template = path.join(
    repoRoot,
    "packages/server/src/runners/fixtures/muse-code/settings/recommended.settings.template.json",
  );
  const templateText = fs.readFileSync(template, "utf8");
  assert.match(templateText, /127\.0\.0\.1:42220\/mcp/, "reusable template uses the 42220 placeholder");
  assert.deepEqual(offenders, [], "fixture templates must use the 42221/42220 placeholder");
  void os;
});
