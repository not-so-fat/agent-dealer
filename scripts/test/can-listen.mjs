// scripts/test/can-listen.mjs
//
// Shared probe for tests that need a real loopback listen (an HTTP server in
// the test process, a spawned server child, or a tsx child — tsx's own IPC
// pipe binds a unix socket through the same denied listen()). Sandboxes that
// forbid listen() fail those tests with EPERM or a never-resolving promise;
// CI and dev hosts allow it and the tests run in full. The result is cached
// per process so a file probes once. Mirrors the canListen() precedent in
// deck-guard-acceptance.test.ts.
import net from "node:net";

let cached = null;

/** True when this process may bind a loopback port. */
export async function canListenOnLoopback() {
  if (cached !== null) return cached;
  cached = await new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ port: 0, host: "127.0.0.1" }, () => {
      server.close(() => resolve(true));
    });
  });
  return cached;
}

/**
 * Skip the calling test when loopback listen is forbidden here. Returns
 * true when the test was skipped (caller should return immediately).
 */
export async function skipIfListenBlocked(t) {
  if (await canListenOnLoopback()) return false;
  t.skip("loopback listen() is forbidden in this sandbox (EPERM) — CI runs this");
  return true;
}
