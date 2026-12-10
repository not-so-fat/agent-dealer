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
// health call succeeds against an ephemeral fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEALER_TEST_DEFAULT_DECK_API,
  ProductionDeckEndpointError,
  assertDeckEndpointAllowedForTests,
  clearRegisteredTestOwnedDeckUrlsForTests,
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
  // Static proof: the baseline verifier, the suite runner, the workspace
  // runner, and the documented direct command all import the same preload.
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
