import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PRODUCTION_DECK_API_PORT, PRODUCTION_DECK_MCP_PORT } from "../test/deck-default-ports.mjs";

/** Set on Dealer worker sessions (developer/reviewer CLIs and inherited shells). */
export const DEALER_WORKER_SANDBOX_ENV = "AGENT_DEALER_WORKER_SANDBOX";

const SESSION_SCRATCH_INFIX = "/agent-dealer-session-";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const workerBinDir = path.join(repoRoot, "scripts", "worker", "bin");

export function workerGuardBinDir() {
  return workerBinDir;
}

/**
 * True when this process is a coordinator-managed worker (explicit flag or the
 * session scratch TMPDIR Dealer injects via spawnCli).
 */
export function isDealerWorkerSandbox(env = process.env) {
  if (env[DEALER_WORKER_SANDBOX_ENV] === "1") return true;
  const tmp = env.TMPDIR?.trim() || env.TMP?.trim() || "";
  return tmp.includes(SESSION_SCRATCH_INFIX);
}

/** PATH prepend so worker shells resolve guarded `agent-deck` and `kill` first. */
export function workerGuardPathPrepend(existingPath = process.env.PATH) {
  const guard = workerGuardBinDir();
  if (!existingPath?.trim()) return guard;
  const parts = existingPath.split(path.delimiter);
  if (parts[0] === guard) return existingPath;
  return `${guard}${path.delimiter}${existingPath}`;
}

export function workerSandboxEnvVars(existingPath = process.env.PATH) {
  return {
    [DEALER_WORKER_SANDBOX_ENV]: "1",
    PATH: workerGuardPathPrepend(existingPath),
  };
}

export const REFUSE_AGENT_DECK_STOP_MESSAGE =
  "Refusing `agent-deck stop` inside a Dealer worker sandbox — production Agent Deck on ports 1110/1111 must not be stopped from an automated worker. Ask an operator.";

export const REFUSE_KILL_DECK_LISTENER_MESSAGE =
  "Refusing to signal a process that holds the production Agent Deck ports (1110/1111) from a Dealer worker sandbox. Ask an operator.";

/**
 * @param {string[]} argv argv after the program name (`stop`, flags, …)
 * @returns {string | null} refusal message, or null when allowed
 */
export function refuseAgentDeckStopArgv(argv, env = process.env) {
  if (!isDealerWorkerSandbox(env)) return null;
  const sub = (argv[0] ?? "").trim();
  if (sub === "stop") return REFUSE_AGENT_DECK_STOP_MESSAGE;
  return null;
}

const hexPort = (port) => port.toString(16).toUpperCase().padStart(4, "0");
const PROC_LOCAL = {
  tcp: "0100007F",
  tcp6: "00000000000000000000000001000000",
};

function listenInodes(table, port) {
  let raw;
  try {
    raw = fs.readFileSync(`/proc/net/${table}`, "utf8");
  } catch {
    return null;
  }
  const want = `${PROC_LOCAL[table]}:${hexPort(port)}`;
  const inodes = [];
  for (const line of raw.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    if (cols[1] === want && cols[3] === "0A") inodes.push(cols[9]);
  }
  return inodes;
}

/** True when `pid` holds a LISTEN socket on loopback 1110 or 1111 (Linux /proc). */
export function pidHoldsProductionDeckPorts(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (!fs.existsSync("/proc/net/tcp")) return false;
  let fds;
  try {
    fds = new Set(
      fs.readdirSync(`/proc/${pid}/fd`).map((fd) => {
        try {
          return fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
        } catch {
          return "";
        }
      }),
    );
  } catch {
    return false;
  }
  const ports = [PRODUCTION_DECK_API_PORT, PRODUCTION_DECK_MCP_PORT];
  for (const port of ports) {
    for (const table of ["tcp", "tcp6"]) {
      const inodes = listenInodes(table, port);
      if (!inodes || inodes.length === 0) continue;
      if (inodes.some((inode) => fds.has(`socket:[${inode}]`))) return true;
    }
  }
  return false;
}

/**
 * @param {number} pid
 * @returns {string | null}
 */
export function refuseKillProductionDeckPid(pid, env = process.env) {
  if (!isDealerWorkerSandbox(env)) return null;
  if (pidHoldsProductionDeckPorts(pid)) return REFUSE_KILL_DECK_LISTENER_MESSAGE;
  return null;
}