import net from "node:net";

import { PRODUCTION_DECK_API_PORT, PRODUCTION_DECK_MCP_PORT } from "./deck-default-ports.mjs";

/** @type {net.Server[]} */
const servers = [];
let connectionCount = 0;

const EXPECTED_SENTINEL_COUNT = 2;

function listenSentinel(port, label) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      connectionCount += 1;
      socket.destroy();
    });
    server.on("error", (error) => {
      reject(
        new Error(
          `Production Deck port sentinel could not bind 127.0.0.1:${port} (${label}): ${error.code ?? error.message}. ` +
            "Stop the developer Deck on ports 1111/1110 or run tests on a host without it — the suite cannot prove isolation otherwise.",
        ),
      );
    });
    server.listen(port, "127.0.0.1", () => {
      servers.push(server);
      resolve(server);
    });
  });
}

/** Listeners on the shipped Deck ports; counts stray connections. Fails if either port is in use. */
export async function startProductionPortSentinel() {
  connectionCount = 0;
  servers.length = 0;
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
  if (servers.length !== EXPECTED_SENTINEL_COUNT) {
    throw new Error(
      `Production Deck port sentinel is inactive (bound ${servers.length}/${EXPECTED_SENTINEL_COUNT} ports). ` +
        "Test runs must bind sentinels on 1111 and 1110 before executing.",
    );
  }
  if (connectionCount > 0) {
    throw new Error(
      `Production Deck port sentinel recorded ${connectionCount} connection(s) to ` +
        `${PRODUCTION_DECK_API_PORT}/${PRODUCTION_DECK_MCP_PORT}. ` +
        "A test reached the developer's loopback Deck ports.",
    );
  }
}