// NOT-802 R1 acceptance: Dealer Deck isolation at every automated test entry point.
//
// Unit half (no network): the guard blocks production loopback spellings
// (including hostname forms), blocks undeclared non-loopback endpoints, honors
// only explicitly declared test-owned endpoints, treats inherited flags as
// untrusted, and refuses redirect targets without connecting.
//
// Integration half (requires loopback listen; skipped when the sandbox forbids
// it): synthetic production listeners record zero connections while the guard
// is active, a redirect to production is refused before connecting, and the
// health call succeeds against an ephemeral fixture — both via direct guard
// calls and by executing every automated entry point (direct command,
// baseline-verifier per-file shape, focused admission test, suite runner,
// workspace runner) as child processes with polluted parent env.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEALER_TEST_DEFAULT_DECK_API,
  ProductionDeckEndpointError,
  allowProductionDeckEndpointsInTest,
  assertDeckEndpointAllowedForTests,
  clearRegisteredTestOwnedDeckUrlsForTests,
  deckGuardedFetch,
  fetchDeckAllowed,
  isDeckGuardActive,
  isTestOwnedDeckEndpoint,
  optInProductionDeckEndpointsForThisProcess,
  registerTestOwnedDeckUrl,
} from "./deck-isolation.js";
import {
  DEALER_WORKER_SANDBOX_ENV,
  REFUSE_AGENT_DECK_STOP_MESSAGE,
  REFUSE_KILL_DECK_LISTENER_MESSAGE,
  isDealerWorkerSandbox,
  pidHoldsProductionDeckPorts,
  refuseAgentDeckStopArgv,
  refuseKillProductionDeckPid,
  workerGuardBinDir,
  workerSandboxEnvVars,
} from "../worker/production-deck-guard.js";
import { allowlistedChildEnv } from "../runners/spawn-cli.js";

const {
  attachToActiveProductionSentinel,
  PRODUCTION_SENTINEL_BLOCKED_ENV,
  PRODUCTION_SENTINEL_LOG_ENV,
  assertProductionPortSentinelQuiet,
  isProductionPortIsolationBlocked,
  startProductionPortSentinel,
  stopProductionPortSentinel,
} = await import("../../../../scripts/test/production-port-sentinel.mjs");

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

test("NOT-1168: production port sentinel never instructs stopping Agent Deck", () => {
  const sentinel = fs.readFileSync(path.join(repoRoot, "scripts/test/production-port-sentinel.mjs"), "utf8");
  assert.doesNotMatch(sentinel, /Stop the developer Deck/i);
  assert.doesNotMatch(sentinel, /agent-deck stop/i);
});

test("NOT-1168: EADDRINUSE with foreign listener blocks port-isolation proof instead of failing", async (t) => {
  if (!(await canListen())) {
    t.skip("loopback listen() is forbidden in this sandbox (EPERM) — CI runs this");
    return;
  }
  if (attachToActiveProductionSentinel()) {
    t.skip("suite runner already owns a sentinel — blocked-deck case needs a foreign listener");
    return;
  }
  const foreignServers: net.Server[] = [];
  const tryListen = (host: string, port: number): Promise<boolean> =>
    new Promise((resolve) => {
      const server = net.createServer();
      server.once("error", () => resolve(false));
      server.listen({ port, host, ipv6Only: host === "::1" }, () => {
        foreignServers.push(server);
        resolve(true);
      });
    });
  const closeForeign = async (): Promise<void> => {
    await Promise.all(foreignServers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
  };
  t.after(closeForeign);
  const bound: boolean[] = [];
  for (const port of [1111, 1110]) {
    for (const host of ["127.0.0.1", "::1"]) {
      bound.push(await tryListen(host, port));
    }
  }
  if (!bound.every(Boolean)) {
    await closeForeign();
    t.skip("could not bind all four deck ports (live Deck may hold them) — blocked path covered by skip semantics elsewhere");
    return;
  }
  const prior = process.env[PRODUCTION_SENTINEL_BLOCKED_ENV];
  delete process.env[PRODUCTION_SENTINEL_BLOCKED_ENV];
  t.after(async () => {
    await stopProductionPortSentinel();
    if (prior === undefined) delete process.env[PRODUCTION_SENTINEL_BLOCKED_ENV];
    else process.env[PRODUCTION_SENTINEL_BLOCKED_ENV] = prior;
  });
  await startProductionPortSentinel();
  assert.equal(isProductionPortIsolationBlocked(), true, "foreign listener → blocked");
  assert.equal(process.env[PRODUCTION_SENTINEL_BLOCKED_ENV], "1");
  assert.doesNotThrow(() => assertProductionPortSentinelQuiet(), "blocked runs skip the assertion");
  await stopProductionPortSentinel();
  assert.equal(isProductionPortIsolationBlocked(), false, "stopProductionPortSentinel clears blocked module state");
  assert.equal(process.env[PRODUCTION_SENTINEL_BLOCKED_ENV], undefined);
});

test("NOT-1168: worker sandbox refuses agent-deck stop and killing Deck listeners", async (t) => {
  // Build the env the way spawnCli does (allowlisted ambient + sandbox vars),
  // not a raw copy of this process's env: a host that exports POSIXLY_CORRECT
  // or a posix SHELLOPTS puts bash in POSIX mode, which ignores BASH_ENV, so
  // the `bash -c kill` proof below would test the host shell, not the guard.
  const workerEnv: NodeJS.ProcessEnv = {
    ...allowlistedChildEnv(process.env),
    AGENT_DEALER_TEST_ISOLATION: "1",
    ...workerSandboxEnvVars(process.env.PATH),
  };
  assert.equal(isDealerWorkerSandbox(workerEnv), true);
  assert.equal(refuseAgentDeckStopArgv(["status"], workerEnv), null);
  assert.equal(refuseAgentDeckStopArgv(["stop"], workerEnv), REFUSE_AGENT_DECK_STOP_MESSAGE);
  assert.equal(refuseAgentDeckStopArgv(["--json", "stop"], workerEnv), REFUSE_AGENT_DECK_STOP_MESSAGE);

  const stop = spawnSync(path.join(workerGuardBinDir(), "agent-deck"), ["stop"], {
    env: workerEnv,
    encoding: "utf8",
  });
  assert.notEqual(stop.status, 0, "wrapped agent-deck stop must fail");
  assert.match(stop.stderr ?? "", /Refusing `agent-deck stop`/);

  let deckPid: number | null = null;
  const ss = spawnSync("ss", ["-ltnp"], { encoding: "utf8" });
  if (ss.status === 0 && typeof ss.stdout === "string") {
    const line = ss.stdout.split("\n").find((l) => /:1110\b/.test(l));
    const m = line?.match(/pid=(\d+)/);
    if (m) deckPid = Number(m[1]);
  }
  if (deckPid === null || !pidHoldsProductionDeckPorts(deckPid)) {
    t.skip("no identifiable production Deck pid on 1110 — live-host proof skipped");
    return;
  }
  assert.equal(refuseKillProductionDeckPid(deckPid, workerEnv), REFUSE_KILL_DECK_LISTENER_MESSAGE);
  // Use kill -0 only: proves refusal without signaling a live production Deck if the guard regresses.
  const kill = spawnSync(path.join(workerGuardBinDir(), "kill"), ["-0", String(deckPid)], {
    env: workerEnv,
    encoding: "utf8",
  });
  assert.notEqual(kill.status, 0, "wrapped kill -0 of Deck listener must be refused");
  assert.match(kill.stderr ?? "", /Refusing to signal/);

  const bashKill = spawnSync("bash", ["-c", `kill -0 ${deckPid}`], { env: workerEnv, encoding: "utf8" });
  assert.notEqual(bashKill.status, 0, "bash kill -0 must route through the guard and be refused");
  assert.match(`${bashKill.stderr ?? ""}${bashKill.stdout ?? ""}`, /Refusing to signal/);
});

test("R1: every automated entry point routes through the same guard", () => {
  // Static proof (complemented by the entry-point execution integration test
  // below, which spawns each shape as a child): the baseline verifier, the
  // suite runner, the workspace runner, and the documented direct command all
  // import the same preload.
  const verifier = fs.readFileSync(path.join(repoRoot, "scripts/verify-baseline-failures.sh"), "utf8");
  assert.match(verifier, /scripts\/test\/preload\.mjs/, "baseline verifier uses the shared preload");
  const suite = fs.readFileSync(path.join(repoRoot, "scripts/run-test-suite.mjs"), "utf8");
  assert.match(suite, /test-isolation\.mjs/, "suite runner uses the shared guard");
  const workspace = fs.readFileSync(path.join(repoRoot, "scripts/run-workspace-tests.mjs"), "utf8");
  assert.match(workspace, /test-isolation\.mjs/, "workspace runner uses the shared guard");
  const preload = fs.readFileSync(path.join(repoRoot, "scripts/test/preload.mjs"), "utf8");
  assert.match(preload, /applyDealerTestIsolation/, "preload applies the shared guard");
  const isolation = fs.readFileSync(path.join(repoRoot, "scripts/test/test-isolation.mjs"), "utf8");
  assert.match(isolation, /AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS/, "guard strips the inherited escape hatch");
  assert.match(isolation, /TMUX_TMPDIR/, "guard pins tmux selection to the suite");
});

test("R1: guard is active under test isolation and fail-closed on NODE_ENV=test", () => {
  withEnv({ AGENT_DEALER_TEST_ISOLATION: "1", NODE_ENV: "test" }, () => {
    assert.equal(isDeckGuardActive(), true);
  });
  // Direct command without the preload: NODE_ENV=test alone still guards.
  withEnv(
    { AGENT_DEALER_TEST_ISOLATION: undefined, NODE_ENV: "test", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined },
    () => {
      assert.equal(isDeckGuardActive(), true);
      assert.throws(
        () => assertDeckEndpointAllowedForTests("http://127.0.0.1:1111"),
        ProductionDeckEndpointError,
      );
    },
  );
});

test("R1: an inherited escape-hatch flag cannot unguard a direct command without the preload", () => {
  // A parent that exports AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS=1 and
  // NODE_ENV=test: the env value is ignored (in-process opt-in only).
  withEnv(
    { AGENT_DEALER_TEST_ISOLATION: undefined, NODE_ENV: "test", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: "1" },
    () => {
      assert.equal(allowProductionDeckEndpointsInTest(), false);
      for (const raw of ["http://127.0.0.1:1111", "http://localhost:1110/mcp"]) {
        assert.throws(() => assertDeckEndpointAllowedForTests(raw), ProductionDeckEndpointError, raw);
      }
    },
  );
  // A separate process with no preload at all proves the inheritance path:
  // the child receives the flag through its environment and still refuses.
  const deckIsolationTs = path.join(repoRoot, "packages/server/src/test-support/deck-isolation.ts");
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      [
        `const m = await import(${JSON.stringify(deckIsolationTs)});`,
        "let refused = 0;",
        "for (const raw of ['http://127.0.0.1:1111', 'http://[::1]:1110/mcp']) {",
        "  try { m.assertDeckEndpointAllowedForTests(raw); } catch (e) { if (e instanceof m.ProductionDeckEndpointError) refused += 1; }",
        "}",
        "console.log(JSON.stringify({ refused, allowed: m.allowProductionDeckEndpointsInTest() }));",
      ].join("\n"),
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "test",
        AGENT_DEALER_TEST_ISOLATION: "",
        AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: "1",
        NODE_OPTIONS: "",
      },
    },
  );
  assert.equal(child.status, 0, `no-preload child exits 0:\n${child.stderr}`);
  const report = JSON.parse(child.stdout.trim().split("\n").pop() ?? "{}");
  assert.deepEqual(report, { refused: 2, allowed: false });
  // The in-process opt-in still works for a test body that needs it, and is
  // scoped to this process.
  withEnv({ AGENT_DEALER_TEST_ISOLATION: "1", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined }, () => {
    optInProductionDeckEndpointsForThisProcess();
    try {
      assert.doesNotThrow(() => assertDeckEndpointAllowedForTests("http://127.0.0.1:1111"));
    } finally {
      optInProductionDeckEndpointsForThisProcess(false);
    }
    assert.throws(() => assertDeckEndpointAllowedForTests("http://127.0.0.1:1111"), ProductionDeckEndpointError);
  });
});

test("R1: production loopback spellings are blocked, including hostname forms", () => {
  withEnv({ AGENT_DEALER_TEST_ISOLATION: "1", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined }, () => {
    for (const raw of [
      "http://127.0.0.1:1111",
      "http://127.0.0.1:1110/mcp",
      "http://localhost:1111",
      "http://localhost:1110/mcp",
      "http://localhost.:1111",
      "http://[::1]:1111",
      "http://127.0.0.2:1111",
      "http://[::ffff:127.0.0.1]:1110",
    ]) {
      assert.throws(() => assertDeckEndpointAllowedForTests(raw), ProductionDeckEndpointError, raw);
    }
  });
});

test("R1: only declared test-owned endpoints are permitted", () => {
  withEnv(
    {
      AGENT_DEALER_TEST_ISOLATION: "1",
      AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined,
      AGENT_DEALER_TEST_ALLOWED_DECK_URLS: undefined,
    },
    () => {
      clearRegisteredTestOwnedDeckUrlsForTests();
      // Either suite default always survives.
      assert.doesNotThrow(() => assertDeckEndpointAllowedForTests(DEALER_TEST_DEFAULT_DECK_API));
      assert.equal(isTestOwnedDeckEndpoint(DEALER_TEST_DEFAULT_DECK_API), true);
      assert.doesNotThrow(() =>
        assertDeckEndpointAllowedForTests("http://127.0.0.1:42220/mcp"),
      );
      assert.equal(isTestOwnedDeckEndpoint("http://127.0.0.1:42220/mcp"), true);
      // Undeclared loopback on a non-production port is refused — there is no
      // implicit loopback allow. An allowed fixture that redirects to such a
      // service must be refused before connecting.
      assert.throws(
        () => assertDeckEndpointAllowedForTests("http://127.0.0.1:54321/mcp"),
        ProductionDeckEndpointError,
      );
      assert.throws(
        () => assertDeckEndpointAllowedForTests("http://localhost:54321/health"),
        ProductionDeckEndpointError,
      );
      // Declaring the loopback fixture explicitly permits it.
      registerTestOwnedDeckUrl("http://127.0.0.1:54321");
      assert.doesNotThrow(() => assertDeckEndpointAllowedForTests("http://127.0.0.1:54321/mcp"));
      assert.equal(isTestOwnedDeckEndpoint("http://127.0.0.1:54321"), true);
      clearRegisteredTestOwnedDeckUrlsForTests();
      // Undeclared non-loopback is refused.
      assert.throws(
        () => assertDeckEndpointAllowedForTests("http://example.com:8080"),
        ProductionDeckEndpointError,
      );
      // Declaring it explicitly permits it.
      process.env.AGENT_DEALER_TEST_ALLOWED_DECK_URLS = "http://example.com:8080";
      assert.doesNotThrow(() => assertDeckEndpointAllowedForTests("http://example.com:8080"));
      assert.equal(isTestOwnedDeckEndpoint("http://example.com:8080"), true);
      // In-process registration works too.
      registerTestOwnedDeckUrl("http://127.0.0.1:59999");
      assert.equal(isTestOwnedDeckEndpoint("http://127.0.0.1:59999"), true);
      // Production can never be declared test-owned.
      assert.throws(() => registerTestOwnedDeckUrl("http://127.0.0.1:1111"), ProductionDeckEndpointError);
      clearRegisteredTestOwnedDeckUrlsForTests();
    },
  );
});

test("R1: redirect targets are checked without connecting to production", async () => {
  // Pure proof that redirect hops are refused: resolving the Location against
  // the fixture URL yields the next hop, and the guard throws on it before any
  // connection exists. No network is opened. Production and undeclared
  // loopback are both refused — only declared test-owned targets survive.
  withEnv({ AGENT_DEALER_TEST_ISOLATION: "1", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined }, () => {
    clearRegisteredTestOwnedDeckUrlsForTests();
    const fixture = "http://127.0.0.1:42221/start";
    const location = "http://127.0.0.1:1111/health";
    const next = new URL(location, fixture).toString();
    assert.throws(() => assertDeckEndpointAllowedForTests(next, "redirect hop"), ProductionDeckEndpointError);
    const relative = new URL("/health", "http://localhost:1110/base").toString();
    assert.throws(() => assertDeckEndpointAllowedForTests(relative, "redirect hop"), ProductionDeckEndpointError);
    // An allowed fixture redirecting to an arbitrary undeclared localhost
    // service is refused just the same.
    const undeclaredLoopback = new URL("http://127.0.0.1:54321/other").toString();
    assert.throws(
      () => assertDeckEndpointAllowedForTests(undeclaredLoopback, "redirect hop"),
      ProductionDeckEndpointError,
    );
    const hostnameLoopback = new URL("http://localhost:54321/other", fixture).toString();
    assert.throws(
      () => assertDeckEndpointAllowedForTests(hostnameLoopback, "redirect hop"),
      ProductionDeckEndpointError,
    );
    clearRegisteredTestOwnedDeckUrlsForTests();
  });
  // fetchDeckAllowed refuses a blocked first hop before opening any socket.
  await withEnvAsync({ AGENT_DEALER_TEST_ISOLATION: "1", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined }, async () => {
    await assert.rejects(
      () => fetchDeckAllowed("http://127.0.0.1:1111/health"),
      ProductionDeckEndpointError,
    );
    await assert.rejects(
      () => fetchDeckAllowed("http://127.0.0.1:54321/health"),
      ProductionDeckEndpointError,
    );
  });
});

test("R1: MCP clients use the redirect-aware guard (no direct transport)", async () => {
  // Every MCP call site constructs its transport through createDeckMcpTransport,
  // which injects deckGuardedFetch — a direct `new StreamableHTTPClientTransport`
  // would follow a fixture redirect to production without re-checking.
  for (const rel of [
    "packages/server/src/adapters/reflect-authority.ts",
    "packages/server/src/adapters/outbound-delivery.ts",
    "packages/server/src/adapters/agent-deck-bind.ts",
  ]) {
    const text = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.match(text, /createDeckMcpTransport/, `${rel} uses the guarded transport`);
    assert.doesNotMatch(text, /new StreamableHTTPClientTransport/, `${rel} has no direct transport`);
  }
  const factory = fs.readFileSync(path.join(repoRoot, "packages/server/src/adapters/agent-deck.ts"), "utf8");
  assert.match(factory, /deckGuardedFetch/, "transport factory injects the guarded fetch");
  // The guarded fetch refuses blocked first hops before opening any socket —
  // the same redirect-aware enforcement fetchDeckAllowed provides.
  await withEnvAsync(
    { AGENT_DEALER_TEST_ISOLATION: "1", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined },
    async () => {
      await assert.rejects(
        () => deckGuardedFetch("http://127.0.0.1:1110/mcp"),
        ProductionDeckEndpointError,
      );
      await assert.rejects(
        () => deckGuardedFetch(new URL("http://localhost:1111/health")),
        ProductionDeckEndpointError,
      );
      await assert.rejects(
        () => deckGuardedFetch("http://127.0.0.1:54321/mcp"),
        ProductionDeckEndpointError,
      );
    },
  );
});

async function withEnvAsync(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key]!;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function canListen(): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ port: 0, host: "127.0.0.1" }, () => {
      server.close(() => resolve(true));
    });
  });
}

interface ProductionListeners {
  /** Connections recorded on the synthetic production listeners so far. */
  connections: () => number;
  /** True when this test bound the listeners itself (vs the runner's sentinel). */
  owned: boolean;
  /** Close own listeners (no-op when attached to the runner's sentinel). */
  release: () => Promise<void>;
}

/**
 * Synthetic production Deck listeners on 1111/1110 (IPv4 and IPv6 loopback).
 * Under `npm run test:unit` the suite runner's sentinel already holds those
 * ports; then this attaches to it (ownership-checked: the sentinel must belong
 * to an ancestor runner) instead of skipping, so the proof runs in CI. Returns
 * null only when neither is possible (e.g. the developer Deck holds the ports
 * and no runner sentinel is ours).
 */
async function productionListeners(t: { after: (fn: () => Promise<void>) => void }): Promise<ProductionListeners | null> {
  const servers: net.Server[] = [];
  let own = 0;
  const tryListen = (host: string, port: number): Promise<boolean> =>
    new Promise((resolve) => {
      const server = net.createServer((socket) => {
        own += 1;
        socket.destroy();
      });
      server.once("error", () => resolve(false));
      server.listen({ port, host, ipv6Only: host === "::1" }, () => {
        servers.push(server);
        resolve(true);
      });
    });
  const close = async (): Promise<void> => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
  };
  t.after(close);
  const bound: boolean[] = [];
  for (const port of [1111, 1110]) {
    for (const host of ["127.0.0.1", "::1"]) {
      bound.push(await tryListen(host, port));
    }
  }
  if (bound.every(Boolean)) {
    return { connections: () => own, owned: true, release: close };
  }
  await close();
  const attached = attachToActiveProductionSentinel();
  if (!attached) return null;
  return { connections: attached.connections, owned: false, release: async () => {} };
}

/** Env for spawned entry points: no inherited node:test context (it would skip files). */
function entryEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

test("R1: a nested runner attaches only to the log its verified sentinel owner holds open", async (t) => {
  if (!(await canListen())) {
    t.skip("loopback listen() is forbidden in this sandbox (EPERM) — CI runs this");
    return;
  }
  // An owner that holds all four listeners: the runner's sentinel when this
  // file runs under it, else one started here (this process is then the
  // spawned children's ancestor).
  if (!attachToActiveProductionSentinel()) {
    await startProductionPortSentinel();
    if (isProductionPortIsolationBlocked()) {
      t.skip(
        "port-isolation blocked (live Deck or foreign holder on 1110/1111) — nested sentinel attach needs a verified owner",
      );
      return;
    }
    t.after(() => stopProductionPortSentinel());
  }
  const realLog = process.env[PRODUCTION_SENTINEL_LOG_ENV];
  assert.ok(realLog, "an active sentinel publishes its log");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r1-forged-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Same contents, same live owner pid that holds every socket — but a file the
  // owner never writes: a nested run counting it would see zero forever.
  const forged = path.join(dir, "production-sentinel-forged.log");
  fs.copyFileSync(realLog, forged);
  const sentinelModule = path.join(repoRoot, "scripts/test/production-port-sentinel.mjs");
  const attachFrom = (log: string): string => {
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${JSON.stringify(sentinelModule)}); console.log(m.attachToActiveProductionSentinel() ? "attached" : "refused");`,
      ],
      { env: entryEnv({ [PRODUCTION_SENTINEL_LOG_ENV]: log }), encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  assert.equal(attachFrom(realLog), "attached", "positive control: the owner's own log attaches");
  assert.equal(attachFrom(forged), "refused", "a copied log naming the same owner pid is refused");
});

test("R1 [integration]: zero connections to synthetic production listeners; health succeeds on ephemeral", async (t) => {
  if (!(await canListen())) {
    t.skip("loopback listen() is forbidden in this sandbox (EPERM) — CI runs this");
    return;
  }
  const { startEphemeralDeck } = await import("./ephemeral-deck.js");
  const listeners = await productionListeners(t);
  if (!listeners) {
    t.skip("another program holds a shipped Deck port and no runner sentinel is ours — cannot prove zero connections");
    return;
  }

  withEnv({ AGENT_DEALER_TEST_ISOLATION: "1", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined }, () => {
    // Every production spelling (IP + hostname) is refused before connecting.
    for (const raw of [
      "http://127.0.0.1:1111/health",
      "http://localhost:1111/health",
      "http://[::1]:1110/mcp",
      "http://localhost:1110/mcp",
    ]) {
      assert.throws(() => assertDeckEndpointAllowedForTests(raw), ProductionDeckEndpointError, raw);
    }
  });
  await withEnvAsync(
    { AGENT_DEALER_TEST_ISOLATION: "1", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined },
    async () => {
      await assert.rejects(() => fetchDeckAllowed("http://localhost:1111/health"), ProductionDeckEndpointError);
    },
  );
  // A real HTTP redirect from an allowed fixture to production (hostname
  // form) is refused before the second connection.
  {
    const http = await import("node:http");
    const redirector = http.createServer((_req, res) => {
      res.writeHead(302, { location: "http://localhost:1111/health" });
      res.end();
    });
    await new Promise<void>((resolve, reject) => {
      redirector.once("error", reject);
      redirector.listen(0, "127.0.0.1", () => resolve());
    });
    const address = redirector.address();
    const port = typeof address === "object" && address ? address.port : 0;
    registerTestOwnedDeckUrl(`http://127.0.0.1:${port}`);
    t.after(async () => {
      await new Promise<void>((r) => redirector.close(() => r()));
      clearRegisteredTestOwnedDeckUrlsForTests();
    });
    await withEnvAsync(
      { AGENT_DEALER_TEST_ISOLATION: "1", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined },
      async () => {
        await assert.rejects(
          () => fetchDeckAllowed(`http://127.0.0.1:${port}/start`),
          ProductionDeckEndpointError,
          "redirect to production via hostname is refused",
        );
      },
    );
  }
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(listeners.connections(), 0, "zero connections to synthetic production listeners");

  // The health call succeeds against an ephemeral fixture.
  const deck = await startEphemeralDeck();
  try {
    const res = await fetchDeckAllowed(`${deck.apiUrl}/health`);
    assert.equal(res.ok, true);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    await deck.close();
  }
  assert.equal(listeners.connections(), 0, "ephemeral health check touched no production listener");
});

/** Probe tests exercising the guard through a real entry point. */
function probeSource(intentionalFailure: boolean): string {
  const deckIsolationJs = path.join(repoRoot, "packages/server/src/test-support/deck-isolation.js");
  const ephemeralDeckJs = path.join(repoRoot, "packages/server/src/test-support/ephemeral-deck.js");
  return [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import http from 'node:http';",
    `import { ProductionDeckEndpointError, assertDeckEndpointAllowedForTests, clearRegisteredTestOwnedDeckUrlsForTests, fetchDeckAllowed, registerTestOwnedDeckUrl } from ${JSON.stringify(deckIsolationJs)};`,
    `import { startEphemeralDeck } from ${JSON.stringify(ephemeralDeckJs)};`,
    "test('probe: ambient production URLs stripped, escape hatch deleted', () => {",
    "  assert.ok(process.env.AGENT_DECK_API_URL);",
    "  assert.doesNotMatch(process.env.AGENT_DECK_API_URL!, /:111[01]/, 'ambient production URL stripped');",
    "  assert.equal(process.env.AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS, undefined, 'inherited escape hatch deleted');",
    "});",
    "test('probe: the ambient Deck URL the entry point hands over is not production', async () => {",
    "  // A plain fetch (no guard): only the entry point's isolation keeps this",
    "  // off the production listeners.",
    "  await fetch(`${process.env.AGENT_DECK_API_URL}/health`).catch(() => undefined);",
    "});",
    "test('probe: production spellings refused (IP + hostname)', () => {",
    "  for (const raw of ['http://127.0.0.1:1111/health','http://localhost:1111/health','http://[::1]:1110/mcp','http://localhost:1110/mcp']) {",
    "    assert.throws(() => assertDeckEndpointAllowedForTests(raw), ProductionDeckEndpointError, raw);",
    "  }",
    "});",
    "test('probe: redirect to production refused', async () => {",
    "  const redirector = http.createServer((_req, res) => {",
    "    res.writeHead(302, { location: 'http://localhost:1111/health' });",
    "    res.end();",
    "  });",
    "  await new Promise((resolve, reject) => { redirector.once('error', reject); redirector.listen(0, '127.0.0.1', () => resolve(undefined)); });",
    "  const address = redirector.address();",
    "  const port = typeof address === 'object' && address ? address.port : 0;",
    "  registerTestOwnedDeckUrl(`http://127.0.0.1:${port}`);",
    "  try {",
    "    await assert.rejects(() => fetchDeckAllowed(`http://127.0.0.1:${port}/start`), ProductionDeckEndpointError);",
    "  } finally {",
    "    await new Promise((r) => redirector.close(() => r(undefined)));",
    "    clearRegisteredTestOwnedDeckUrlsForTests();",
    "  }",
    "});",
    "test('probe: health succeeds on ephemeral', async () => {",
    "  const deck = await startEphemeralDeck();",
    "  try {",
    "    const res = await fetchDeckAllowed(`${deck.apiUrl}/health`);",
    "    assert.equal(res.ok, true);",
    "    assert.deepEqual(await res.json(), { ok: true });",
    "  } finally { await deck.close(); }",
    "});",
    ...(intentionalFailure
      ? [
          "// The baseline verifier only replays failing files: this pre-existing",
          "// failure (present at the baseline commit too) makes it run the probe",
          "// on HEAD and in the baseline worktree.",
          "test('probe: intentional pre-existing failure', () => {",
          "  assert.fail('fixture failure present at baseline');",
          "});",
        ]
      : []),
  ].join("\n");
}

test(
  "R1 [integration]: entry points make zero production connections (verifier, admission, npm)",
  { timeout: 300_000 },
  async (t) => {
    if (!(await canListen())) {
      t.skip("loopback listen() is forbidden in this sandbox (EPERM) — CI runs this");
      return;
    }
    const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT;
    assert.ok(scratch, "suite scratch is set under the test runner");
    // Written under the suite scratch so normal discovery (find packages)
    // never picks it up.
    const probeFile = path.join(scratch!, `r1-entry-probe-${process.pid}.test.ts`);
    fs.writeFileSync(probeFile, probeSource(false));
    t.after(() => {
      fs.rmSync(probeFile, { force: true });
    });

    const preload = path.join(repoRoot, "scripts/test/preload.mjs");
    // Polluted parent env: ambient production Deck URLs and an inherited
    // escape-hatch flag. Every entry point must strip/reject these.
    const pollutedEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv =>
      entryEnv({
        AGENT_DECK_API_URL: "http://127.0.0.1:1111",
        AGENT_DECK_MCP_URL: "http://127.0.0.1:1110/mcp",
        AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: "1",
        // Nested npm entry points run after CI's Build step (or an equivalent local build).
        AGENT_DEALER_SKIP_SHARED_BUILD: "1",
        AGENT_DEALER_SKIP_SERVER_BUILD: "1",
        ...extra,
      });
    const skipGates = {
      AGENT_DEALER_SKIP_GITHUB_HEALTH: "1",
      AGENT_DEALER_SKIP_AGENT_HEALTH: "1",
      AGENT_DEALER_SKIP_LIVE_PROBE: "1",
    };
    const run = (
      label: string,
      command: string,
      args: string[],
      env: NodeJS.ProcessEnv,
      cwd = repoRoot,
    ): string => {
      const r = spawnSync(command, args, { env, cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      assert.equal(r.status, 0, `${label} exits 0:\nSTDOUT:\n${r.stdout?.slice(-4000)}\nSTDERR:\n${r.stderr?.slice(-4000)}`);
      return `${r.stdout}\n${r.stderr}`;
    };

    const listeners = await productionListeners(t);
    if (!listeners) {
      t.skip("another program holds a shipped Deck port and no runner sentinel is ours — cannot prove zero connections");
      return;
    }
    const quiet = async (label: string): Promise<void> => {
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(listeners.connections(), 0, `${label} made zero production connections`);
    };

    // 1. The documented direct command.
    run("direct command", process.execPath, ["--import", preload, "--import", "tsx", "--test", probeFile], pollutedEnv());
    await quiet("direct command");

    // 2. A focused admission test from the real admission suite.
    const admissionFile = path.join(repoRoot, "packages/server/src/coordinator/admission.test.ts");
    run(
      "focused admission test",
      process.execPath,
      ["--import", preload, "--import", "tsx", "--test", "--test-name-pattern=sequential CapacityPolicy returns 1 free slot", admissionFile],
      pollutedEnv(),
    );
    await quiet("focused admission test");

    // 3. The real baseline verifier (scripts/verify-baseline-failures.sh)
    //    against a fixture repository: the probe fails on HEAD (one
    //    intentional test), so the verifier replays it on HEAD and in a real
    //    baseline worktree via its own run_suite_file. Its test hooks point it
    //    at the fixture and replace `npm ci` with linking the dependencies.
    const fixtureRepo = fs.mkdtempSync(path.join(scratch!, "r1-verifier-repo-"));
    t.after(() => {
      fs.rmSync(fixtureRepo, { recursive: true, force: true });
    });
    const relProbe = "packages/probe/r1-verifier-probe.test.ts";
    fs.mkdirSync(path.join(fixtureRepo, "packages/probe"), { recursive: true });
    fs.writeFileSync(path.join(fixtureRepo, relProbe), probeSource(true));
    fs.writeFileSync(path.join(fixtureRepo, ".gitignore"), "node_modules\n");
    const nodeModules = path.join(repoRoot, "node_modules");
    fs.symlinkSync(nodeModules, path.join(fixtureRepo, "node_modules"));
    const git = (...args: string[]): void => {
      run(`git ${args[0]}`, "git", ["-c", "user.name=r1", "-c", "user.email=r1@example.invalid", "-c", "commit.gpgsign=false", ...args], entryEnv(), fixtureRepo);
    };
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "baseline with a pre-existing failure");
    const verifierOut = run(
      "baseline verifier",
      "bash",
      [path.join(repoRoot, "scripts/verify-baseline-failures.sh"), relProbe],
      pollutedEnv({
        ...skipGates,
        AGENT_DEALER_VERIFY_BASELINE_ROOT: fixtureRepo,
        AGENT_DEALER_VERIFY_BASELINE_SETUP: `ln -s '${nodeModules}' node_modules`,
        BASELINE_REF: "HEAD",
      }),
    );
    assert.match(verifierOut, /pre-existing confirmed: packages\/probe\/r1-verifier-probe\.test\.ts/);
    assert.match(verifierOut, /OK: all failing test name\(s\) in 1 file\(s\) also fail at baseline/);
    // Only the intentional failure: an isolation regression in the verifier
    // would fail the probe's guard tests on both sides and still "confirm".
    const confirmed = verifierOut.slice(verifierOut.indexOf("Confirmed pre-existing failures"));
    assert.match(confirmed, /probe: intentional pre-existing failure/);
    assert.doesNotMatch(confirmed, /probe: (ambient|the ambient|production spellings|redirect|health)/);
    await quiet("baseline verifier (HEAD and baseline worktree replays)");

    // 4. Normal npm entry points, through real npm. `npm run test:unit` runs
    //    the shared build, scripts/run-test-suite.mjs and the web workspace
    //    runner; AGENT_DEALER_TEST_SUITE_ONLY narrows both runners' file lists
    //    to the probe (each prints a warning, asserted below). Each nested
    //    runner starts its own sentinel, or attaches to this suite's when its
    //    verified owner holds the ports, and fails on any connection.
    await listeners.release();
    const runnerParent = fs.mkdtempSync(path.join(os.tmpdir(), "r1-runner-"));
    t.after(() => fs.rmSync(runnerParent, { recursive: true, force: true }));
    const runnerEnv = pollutedEnv({ ...skipGates, TMPDIR: runnerParent, TMP: runnerParent, TEMP: runnerParent });
    const unitOut = run("npm run test:unit", "npm", ["run", "test:unit"], { ...runnerEnv, AGENT_DEALER_TEST_SUITE_ONLY: probeFile });
    assert.equal(
      unitOut.match(/WARNING: AGENT_DEALER_TEST_SUITE_ONLY set/g)?.length,
      2,
      "npm run test:unit reached both the suite runner and the web workspace runner",
    );
    run("npm test -w @agent-dealer/server", "npm", ["test", "-w", "@agent-dealer/server", "--", probeFile], runnerEnv);
    if (!listeners.owned) {
      await quiet("npm entry points");
    }
  },
);
