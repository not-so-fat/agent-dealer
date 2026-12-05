import net from "node:net";

import { PRODUCTION_DECK_API_PORT, PRODUCTION_DECK_MCP_PORT } from "./deck-default-ports.mjs";

/** @type {net.Server[]} */
const servers = [];
let connectionCount = 0;

function listenSentinel(port, label) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      connectionCount += 1;
      socket.destroy();
    });
    server.on("error", () => {
      // Port already in use (developer's deck is up) — the runtime fail-fast guard must block connects.
      resolve(null);
    });
    server.listen(port, "127.0.0.1", () => {
      servers.push(server);
      resolve(server);
    });
  });
}

/** Best-effort listeners on the shipped Deck ports; counts stray connections. */
export async function startProductionPortSentinel() {
  connectionCount = 0;
  await listenSentinel(PRODUCTION_DECK_API_PORT, "api");
  await listenSentinel(PRODUCTION_DECK_MCP_PORT, "mcp");
}

export function getProductionPortSentinelConnectionCount() {
  return connectionCount;
}

export async function stopProductionPortSentinel() {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  servers.length = 0;
}

export function assertProductionPortSentinelQuiet() {
  if (connectionCount > 0) {
    throw new Error(
      `Production Deck port sentinel recorded ${connectionCount} connection(s) to ` +
        `${PRODUCTION_DECK_API_PORT}/${PRODUCTION_DECK_MCP_PORT}. ` +
        "A test reached the developer's loopback Deck ports.",
    );
  }
}