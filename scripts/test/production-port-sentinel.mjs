import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { PRODUCTION_DECK_API_PORT, PRODUCTION_DECK_MCP_PORT } from "./deck-default-ports.mjs";

/**
 * NOT-802 R1: an active sentinel records every stray connection in a log file
 * named by this variable, so a test running under the suite runner (whose
 * sentinel already holds 1110/1111) and nested runners can still prove zero
 * connections instead of skipping. Attaching is allowed only when the log's
 * recorded owner is a live ancestor of the attaching process: an inherited
 * value can never make another program's listener (the developer Deck) count
 * as a sentinel.
 */
export const PRODUCTION_SENTINEL_LOG_ENV = "AGENT_DEALER_PRODUCTION_SENTINEL_LOG";

/** @type {net.Server[]} */
const servers = [];
let connectionCount = 0;
/** Log this process owns while its own sentinel is bound. */
let ownedLogFile = null;
/** Set when this process delegated to an ancestor runner's sentinel. */
let delegated = null;

function recordConnection() {
  connectionCount += 1;
  if (ownedLogFile) {
    try {
      fs.appendFileSync(ownedLogFile, "connection\n");
    } catch {
      // The in-memory count still fails the run.
    }
  }
}

function parentOf(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const ppid = Number(raw.slice(raw.lastIndexOf(")") + 2).split(" ")[1]);
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    const r = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
    const ppid = Number(String(r.stdout ?? "").trim());
    return r.status === 0 && Number.isInteger(ppid) ? ppid : null;
  }
}

function isAncestor(pid) {
  for (let p = parentOf(process.pid), guard = 0; p !== null && p > 1 && guard < 256; guard++) {
    if (p === pid) return true;
    p = parentOf(p);
  }
  return false;
}

function countLoggedConnections(file) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  return lines.filter((line) => line === "connection").length;
}

/**
 * Attach to the sentinel of an ancestor runner. Returns null unless the
 * variable names a readable log whose owner is a live ancestor of this
 * process. `connections()` counts only connections recorded after attaching.
 */
export function attachToActiveProductionSentinel() {
  const file = process.env[PRODUCTION_SENTINEL_LOG_ENV]?.trim();
  if (!file) return null;
  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(file, "utf8").split("\n")[0] ?? "").owner;
  } catch {
    return null;
  }
  if (!Number.isInteger(owner) || owner <= 1 || !isAncestor(owner)) return null;
  const start = countLoggedConnections(file);
  return {
    owner,
    file,
    connections: () => {
      try {
        return countLoggedConnections(file) - start;
      } catch {
        // The owner removed its log: it stopped, so attachment is void.
        return Number.POSITIVE_INFINITY;
      }
    },
  };
}

const loopbackAddresses = ["127.0.0.1", "::1"];
const deckPorts = [
  [PRODUCTION_DECK_API_PORT, "api"],
  [PRODUCTION_DECK_MCP_PORT, "mcp"],
];
const EXPECTED_SENTINEL_COUNT = loopbackAddresses.length * deckPorts.length;

function listenSentinel(host, port, label) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      recordConnection();
      socket.destroy();
    });
    server.on("error", (error) => {
      const wrapped = new Error(
        `Production Deck port sentinel could not bind [${host}]:${port} (${label}): ${error.code ?? error.message}. ` +
          "Stop the developer Deck on ports 1111/1110 or run tests on a host without it — the suite cannot prove isolation otherwise.",
      );
      wrapped.code = error.code;
      reject(wrapped);
    });
    server.listen({ port, host, ipv6Only: host === "::1" }, () => {
      servers.push(server);
      resolve(server);
    });
  });
}

/** Listeners on the shipped Deck ports; counts stray connections. Fails if either port is in use. */
export async function startProductionPortSentinel() {
  connectionCount = 0;
  servers.length = 0;
  delegated = null;
  try {
    for (const [port, label] of deckPorts) {
      for (const host of loopbackAddresses) {
        await listenSentinel(host, port, label);
      }
    }
  } catch (error) {
    await closeServers();
    // A nested runner (an acceptance test driving `npm test`) finds the ports
    // held by its ancestor runner's sentinel: count through that one instead.
    const attached = error?.code === "EADDRINUSE" ? attachToActiveProductionSentinel() : null;
    if (attached) {
      delegated = attached;
      return;
    }
    throw error;
  }
  ownedLogFile = path.join(os.tmpdir(), `production-sentinel-${process.pid}.log`);
  fs.writeFileSync(ownedLogFile, JSON.stringify({ owner: process.pid }) + "\n");
  process.env[PRODUCTION_SENTINEL_LOG_ENV] = ownedLogFile;
}

export function getProductionPortSentinelConnectionCount() {
  return delegated ? delegated.connections() : connectionCount;
}

async function closeServers() {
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

export async function stopProductionPortSentinel() {
  await closeServers();
  if (ownedLogFile) {
    try {
      fs.rmSync(ownedLogFile, { force: true });
    } catch {
      // Scratch teardown removes it anyway.
    }
    if (process.env[PRODUCTION_SENTINEL_LOG_ENV] === ownedLogFile) {
      delete process.env[PRODUCTION_SENTINEL_LOG_ENV];
    }
    ownedLogFile = null;
  }
}

export function assertProductionPortSentinelQuiet() {
  if (delegated) {
    const count = delegated.connections();
    if (count > 0) {
      throw new Error(
        `Production Deck port sentinel (ancestor pid ${delegated.owner}) recorded ${count} connection(s) to ` +
          `${PRODUCTION_DECK_API_PORT}/${PRODUCTION_DECK_MCP_PORT} during this nested run. ` +
          "A test reached the developer's loopback Deck ports.",
      );
    }
    return;
  }
  if (servers.length !== EXPECTED_SENTINEL_COUNT) {
    throw new Error(
      `Production Deck port sentinel is inactive (bound ${servers.length}/${EXPECTED_SENTINEL_COUNT} listeners). ` +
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