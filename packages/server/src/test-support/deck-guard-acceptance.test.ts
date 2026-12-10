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
  assertDeckEndpointAllowedForTests,
  clearRegisteredTestOwnedDeckUrlsForTests,
  deckGuardedFetch,
  fetchDeckAllowed,
  isDeckGuardActive,
  isTestOwnedDeckEndpoint,
  registerTestOwnedDeckUrl,
} from "./deck-isolation.js";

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

test("R1 [integration]: zero connections to synthetic production listeners; health succeeds on ephemeral", async (t) => {
  if (!(await canListen())) {
    t.skip("loopback listen() is forbidden in this sandbox (EPERM) — CI runs this");
    return;
  }
  const { startEphemeralDeck } = await import("./ephemeral-deck.js");
  // Synthetic production listeners on the shipped ports (all loopback spellings
  // the guard must block). When the operator Deck already holds a port the
  // proof cannot run here — skip loudly instead of asserting a vacuous zero.
  const servers: net.Server[] = [];
  let connections = 0;
  const tryListen = (host: string, port: number): Promise<boolean> =>
    new Promise((resolve) => {
      const server = net.createServer((socket) => {
        connections += 1;
        socket.destroy();
      });
      server.once("error", () => resolve(false));
      server.listen({ port, host, ipv6Only: host === "::1" }, () => {
        servers.push(server);
        resolve(true);
      });
    });
  const bound: boolean[] = [];
  for (const port of [1111, 1110]) {
    for (const host of ["127.0.0.1", "::1"]) {
      bound.push(await tryListen(host, port));
    }
  }
  t.after(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  });
  if (bound.some((b) => !b)) {
    t.skip("a shipped Deck port is already bound here — cannot prove zero connections");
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
  // A redirect hop to production is refused before the second connection.
  await withEnvAsync(
    { AGENT_DEALER_TEST_ISOLATION: "1", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined },
    async () => {
      await assert.rejects(() => fetchDeckAllowed("http://localhost:1111/health"), ProductionDeckEndpointError);
    },
  );
  // A real HTTP redirect from an allowed fixture to production (hostname
  // form) is refused before the second connection: the fixture answers 302
  // with Location pointing at the synthetic listener, and fetchDeckAllowed
  // throws on the redirect hop without connecting.
  {
    const http = await import("node:http");
    const { registerTestOwnedDeckUrl: register } = await import("./deck-isolation.js");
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
    const redirectorUrl = `http://127.0.0.1:${port}/start`;
    register(`http://127.0.0.1:${port}`);
    t.after(async () => {
      await new Promise<void>((r) => redirector.close(() => r()));
      clearRegisteredTestOwnedDeckUrlsForTests();
    });
    await withEnvAsync(
      { AGENT_DEALER_TEST_ISOLATION: "1", AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: undefined },
      async () => {
        await assert.rejects(
          () => fetchDeckAllowed(redirectorUrl),
          ProductionDeckEndpointError,
          "redirect to production via hostname is refused",
        );
      },
    );
  }
  // Give refused connections no time to arrive — the guard throws before
  // connect, so the count must already be zero.
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(connections, 0, "zero connections to synthetic production listeners");

  // The health call succeeds against an ephemeral fixture.
  const deck = await startEphemeralDeck();
  try {
    const res = await fetchDeckAllowed(`${deck.apiUrl}/health`);
    assert.equal(res.ok, true);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    await deck.close();
  }
  assert.equal(connections, 0, "ephemeral health check touched no production listener");
});

test(
  "R1 [integration]: entry points make zero production connections (baseline, admission, npm)",
  { timeout: 180_000 },
  async (t) => {
    if (!(await canListen())) {
      t.skip("loopback listen() is forbidden in this sandbox (EPERM) — CI runs this");
      return;
    }
    const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT;
    assert.ok(scratch, "suite scratch is set under the test runner");
    // Probe file exercising the guard through a real entry point: ambient
    // stripping, production refusal (IP + hostname), redirect refusal, and
    // ephemeral health success. Written under the suite scratch so normal
    // discovery (find packages) never picks it up.
    const probeFile = path.join(scratch!, `r1-entry-probe-${process.pid}.test.ts`);
    const deckIsolationJs = path.join(repoRoot, "packages/server/src/test-support/deck-isolation.js");
    const ephemeralDeckJs = path.join(repoRoot, "packages/server/src/test-support/ephemeral-deck.js");
    fs.writeFileSync(
      probeFile,
      [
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
      ].join("\n"),
    );
    t.after(() => {
      fs.rmSync(probeFile, { force: true });
    });

    const preload = path.join(repoRoot, "scripts/test/preload.mjs");
    // Polluted parent env: ambient production Deck URLs and an inherited
    // escape-hatch flag. Every entry point must strip/reject these (preload
    // ordering + propagation proof), never trust them.
    const pollutedEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
      ...process.env,
      AGENT_DECK_API_URL: "http://127.0.0.1:1111",
      AGENT_DECK_MCP_URL: "http://127.0.0.1:1110/mcp",
      AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS: "1",
      ...extra,
    });
    const runEntry = (
      label: string,
      args: string[],
      env: NodeJS.ProcessEnv,
      cwd = repoRoot,
    ): void => {
      const r = spawnSync(process.execPath, args, { env, cwd, encoding: "utf8" });
      assert.equal(r.status, 0, `${label} exits 0:\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
    };

    // Phase A + D: parent holds synthetic production listeners while the
    // direct command, the baseline-verifier per-file shape, and a focused
    // admission test run. Zero connections proves environment propagation,
    // preload ordering, and child-process isolation at those entry points.
    const servers: net.Server[] = [];
    let connections = 0;
    const tryListen = (host: string, port: number): Promise<boolean> =>
      new Promise((resolve) => {
        const server = net.createServer((socket) => {
          connections += 1;
          socket.destroy();
        });
        server.once("error", () => resolve(false));
        server.listen({ port, host, ipv6Only: host === "::1" }, () => {
          servers.push(server);
          resolve(true);
        });
      });
    const bound: boolean[] = [];
    for (const port of [1111, 1110]) {
      for (const host of ["127.0.0.1", "::1"]) {
        bound.push(await tryListen(host, port));
      }
    }
    const closeServers = async (): Promise<void> => {
      await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
      servers.length = 0;
    };
    t.after(closeServers);
    if (bound.some((b) => !b)) {
      t.skip("a shipped Deck port is already bound here — cannot prove zero connections");
      return;
    }
    // Direct command (documented shape).
    runEntry(
      "direct command",
      ["--import", preload, "--import", "tsx", "--test", probeFile],
      pollutedEnv(),
    );
    assert.equal(connections, 0, "direct command made zero production connections");
    // Baseline verifier per-file shape (run_suite_file in
    // scripts/verify-baseline-failures.sh: same preload plus SKIP gates).
    runEntry(
      "baseline-verifier shape",
      ["--import", preload, "--import", "tsx", "--test", probeFile],
      pollutedEnv({
        AGENT_DEALER_SKIP_GITHUB_HEALTH: "1",
        AGENT_DEALER_SKIP_AGENT_HEALTH: "1",
        AGENT_DEALER_SKIP_LIVE_PROBE: "1",
      }),
    );
    assert.equal(connections, 0, "baseline-verifier shape made zero production connections");
    // Focused admission test: one pure unit test from the real admission
    // suite, run through the direct command with the polluted env.
    const admissionFile = path.join(repoRoot, "packages/server/src/coordinator/admission.test.ts");
    runEntry(
      "focused admission test",
      [
        "--import",
        preload,
        "--import",
        "tsx",
        "--test",
        "--test-name-pattern=sequential CapacityPolicy returns 1 free slot",
        admissionFile,
      ],
      pollutedEnv(),
    );
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(connections, 0, "focused admission test made zero production connections");
    await closeServers();

    // Phase B + C: normal npm paths via the suite runners, which bind their
    // own production-port sentinels and fail on any connection. Exit 0 proves
    // zero connections plus ephemeral health success at those entry points.
    // A sibling TMPDIR keeps runner scratch out of this suite's tree.
    const runnerParent = fs.mkdtempSync(path.join(os.tmpdir(), "r1-runner-"));
    t.after(() => fs.rmSync(runnerParent, { recursive: true, force: true }));
    const runnerEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
      ...pollutedEnv({
        AGENT_DEALER_SKIP_GITHUB_HEALTH: "1",
        AGENT_DEALER_SKIP_AGENT_HEALTH: "1",
        AGENT_DEALER_SKIP_LIVE_PROBE: "1",
        ...extra,
      }),
      TMPDIR: runnerParent,
      TMP: runnerParent,
      TEMP: runnerParent,
    });
    // Suite runner (npm run test:unit path).
    runEntry(
      "suite runner",
      [path.join(repoRoot, "scripts/run-test-suite.mjs"), probeFile],
      runnerEnv(),
    );
    // Workspace runner (npm test -w path).
    runEntry(
      "workspace runner",
      [path.join(repoRoot, "scripts/run-workspace-tests.mjs"), probeFile],
      runnerEnv(),
    );
  },
);
