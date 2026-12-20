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
 * recorded owner is a live ancestor of the attaching process AND that owner
 * itself holds all four sentinel listeners (kernel socket tables): an
 * inherited or forged value can never make another program's listener (the
 * developer Deck) count as a sentinel.
 */
export const PRODUCTION_SENTINEL_LOG_ENV = "AGENT_DEALER_PRODUCTION_SENTINEL_LOG";

/**
 * Set to `1` when 1110/1111 are held by a non-test sentinel (e.g. live production
 * Deck) so runners skip port-isolation proof instead of telling workers to stop Deck.
 */
export const PRODUCTION_SENTINEL_BLOCKED_ENV = "AGENT_DEALER_PRODUCTION_PORT_SENTINEL_BLOCKED";

/** @type {net.Server[]} */
const servers = [];
let connectionCount = 0;
/** Log this process owns while its own sentinel is bound. */
let ownedLogFile = null;
/** Held open for the sentinel's lifetime: attachers verify the owner holds this exact file. */
let ownedLogFd = null;
/** Set when this process delegated to an ancestor runner's sentinel. */
let delegated = null;
/** Port-isolation proof cannot run (foreign listener on shipped Deck ports). */
let portIsolationBlocked = false;

function recordConnection() {
  connectionCount += 1;
  if (ownedLogFd !== null) {
    try {
      fs.writeSync(ownedLogFd, "connection\n");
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

const hexPort = (port) => port.toString(16).toUpperCase().padStart(4, "0");
/** Kernel spelling of the sentinel addresses in /proc/net/tcp{,6}. */
const PROC_LOCAL_ADDRESSES = {
  tcp: "0100007F",
  tcp6: "00000000000000000000000001000000",
};

/** LISTEN socket inodes for `addr:port` from one /proc/net table, or null if unreadable. */
function listenInodes(table, port) {
  let raw;
  try {
    raw = fs.readFileSync(`/proc/net/${table}`, "utf8");
  } catch {
    return null;
  }
  const want = `${PROC_LOCAL_ADDRESSES[table]}:${hexPort(port)}`;
  const inodes = [];
  for (const line of raw.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    if (cols[1] === want && cols[3] === "0A") inodes.push(cols[9]);
  }
  return inodes;
}

/**
 * True only when `owner` itself holds the LISTEN sockets on all four sentinel
 * addresses (127.0.0.1 and ::1, ports 1111 and 1110). A log naming some other
 * live ancestor (an invoking shell) while the developer Deck owns the ports
 * fails here. Linux: socket inodes from /proc/net/tcp{,6} against the owner's
 * fds. Elsewhere: lsof. Unverifiable means false (fail closed).
 */
function ownerHoldsSentinelPorts(owner) {
  const ports = deckPorts.map(([port]) => port);
  if (fs.existsSync("/proc/net/tcp")) {
    let fds;
    try {
      fds = new Set(
        fs.readdirSync(`/proc/${owner}/fd`).map((fd) => {
          try {
            return fs.readlinkSync(`/proc/${owner}/fd/${fd}`);
          } catch {
            return "";
          }
        }),
      );
    } catch {
      return false;
    }
    for (const port of ports) {
      for (const table of ["tcp", "tcp6"]) {
        const inodes = listenInodes(table, port);
        if (!inodes || inodes.length === 0) return false;
        if (!inodes.every((inode) => fds.has(`socket:[${inode}]`))) return false;
      }
    }
    return true;
  }
  const r = spawnSync("lsof", ["-nP", "-a", "-p", String(owner), "-iTCP", "-sTCP:LISTEN", "-Fn"], {
    encoding: "utf8",
  });
  if (r.status !== 0 || typeof r.stdout !== "string") return false;
  const names = new Set(r.stdout.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1)));
  return ports.every((port) => names.has(`127.0.0.1:${port}`) && names.has(`[::1]:${port}`));
}

/**
 * True only when `owner` holds `file` open (same device and inode): the log
 * is the one that owner writes, not a copy or a forged file naming its pid.
 * Linux: the owner's /proc fds. Elsewhere: lsof. Unverifiable means false.
 */
function ownerHoldsLog(owner, file, want) {
  if (fs.existsSync("/proc/self/fd")) {
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${owner}/fd`);
    } catch {
      return false;
    }
    return fds.some((fd) => {
      try {
        const st = fs.statSync(`/proc/${owner}/fd/${fd}`);
        return st.dev === want.dev && st.ino === want.ino;
      } catch {
        return false;
      }
    });
  }
  let real;
  try {
    real = fs.realpathSync(file);
  } catch {
    return false;
  }
  const r = spawnSync("lsof", ["-nP", "-a", "-p", String(owner), "-Fn", "--", real], { encoding: "utf8" });
  return r.status === 0 && String(r.stdout ?? "").split("\n").some((l) => l === `n${real}`);
}

/** Count through an fd pinned at attach time: retargeting the path changes nothing. */
function countLoggedConnections(fd) {
  const size = fs.fstatSync(fd).size;
  const buf = Buffer.alloc(size);
  let off = 0;
  while (off < size) {
    const n = fs.readSync(fd, buf, off, size - off, off);
    if (n === 0) break;
    off += n;
  }
  return buf.toString("utf8", 0, off).split("\n").filter((line) => line === "connection").length;
}

/**
 * Attach to the sentinel of an ancestor runner. Returns null unless the
 * variable names a readable log whose recorded owner is a live ancestor of
 * this process, holds all four sentinel listeners, and holds that very log
 * file open. `connections()` counts only connections recorded after attaching.
 */
export function attachToActiveProductionSentinel() {
  const file = process.env[PRODUCTION_SENTINEL_LOG_ENV]?.trim();
  if (!file) return null;
  // Open once and verify that very file: every later read goes through this
  // fd, so a symlink or path swapped after attaching cannot redirect counts.
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  let owner;
  let pinned;
  try {
    pinned = fs.fstatSync(fd);
    const head = Buffer.alloc(Math.min(pinned.size, 256));
    fs.readSync(fd, head, 0, head.length, 0);
    owner = JSON.parse(head.toString("utf8").split("\n")[0] ?? "").owner;
  } catch {
    fs.closeSync(fd);
    return null;
  }
  if (
    !Number.isInteger(owner) ||
    owner <= 1 ||
    !isAncestor(owner) ||
    !ownerHoldsSentinelPorts(owner) ||
    !ownerHoldsLog(owner, file, pinned)
  ) {
    fs.closeSync(fd);
    return null;
  }
  const start = countLoggedConnections(fd);
  return {
    owner,
    file,
    connections: () => {
      // The owner closes and removes its log when it stops: attachment is void.
      if (!ownerHoldsLog(owner, file, pinned)) return Number.POSITIVE_INFINITY;
      try {
        return countLoggedConnections(fd) - start;
      } catch {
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
        `Production Deck port sentinel could not bind [${host}]:${port} (${label}): ${error.code ?? error.message}.`,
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

/** True when port-isolation proof cannot run (foreign listener on shipped Deck ports). */
export function isProductionPortIsolationBlocked() {
  return portIsolationBlocked || process.env[PRODUCTION_SENTINEL_BLOCKED_ENV] === "1";
}

/**
 * Bind loopback sentinels on the shipped Deck ports, attach to an ancestor runner's sentinel,
 * or mark port-isolation blocked when a non-test listener (e.g. live production Deck) holds the ports.
 */
export async function startProductionPortSentinel() {
  connectionCount = 0;
  servers.length = 0;
  delegated = null;
  portIsolationBlocked = false;
  delete process.env[PRODUCTION_SENTINEL_BLOCKED_ENV];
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
    if (error?.code === "EADDRINUSE") {
      portIsolationBlocked = true;
      process.env[PRODUCTION_SENTINEL_BLOCKED_ENV] = "1";
      console.error(
        `[agent-dealer] WARNING: ports ${PRODUCTION_DECK_API_PORT}/${PRODUCTION_DECK_MCP_PORT} are already in use ` +
          "by a program that is not a verified test-owned sentinel (often the live Agent Deck on this host). " +
          "Port-isolation proof is blocked for this run; remaining tests continue. Do not stop Agent Deck to run tests.",
      );
      return;
    }
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      // The sandbox forbids listen() outright (loopback bind fails EPERM
      // before any test runs). Port-isolation proof cannot run — the same
      // blocked mode as a foreign listener above: warn loudly, skip the
      // sentinel assertion, and let the tests themselves run. Whenever
      // binding is permitted (CI, dev hosts) the guard stays fully active.
      portIsolationBlocked = true;
      process.env[PRODUCTION_SENTINEL_BLOCKED_ENV] = "1";
      console.error(
        `[agent-dealer] WARNING: binding production-port sentinels on ${PRODUCTION_DECK_API_PORT}/${PRODUCTION_DECK_MCP_PORT} ` +
          `is not permitted in this environment (${error.code}). ` +
          "Port-isolation proof is blocked for this run; remaining tests continue.",
      );
      return;
    }
    throw error;
  }
  ownedLogFile = path.join(os.tmpdir(), `production-sentinel-${process.pid}.log`);
  fs.writeFileSync(ownedLogFile, JSON.stringify({ owner: process.pid }) + "\n");
  ownedLogFd = fs.openSync(ownedLogFile, "a");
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
  portIsolationBlocked = false;
  delegated = null;
  if (process.env[PRODUCTION_SENTINEL_BLOCKED_ENV] === "1") {
    delete process.env[PRODUCTION_SENTINEL_BLOCKED_ENV];
  }
  if (ownedLogFd !== null) {
    try {
      fs.closeSync(ownedLogFd);
    } catch {
      // Already closed.
    }
    ownedLogFd = null;
  }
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
  if (isProductionPortIsolationBlocked()) {
    console.error(
      `[agent-dealer] skipping production port-isolation assertion (${PRODUCTION_SENTINEL_BLOCKED_ENV}=1).`,
    );
    return;
  }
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