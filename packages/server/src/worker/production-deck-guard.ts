import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PRODUCTION_DECK_API_PORT, PRODUCTION_DECK_MCP_PORT } from "../test-support/deck-isolation.js";

/** Set on Dealer worker sessions (developer/reviewer CLIs and inherited shells). */
export const DEALER_WORKER_SANDBOX_ENV = "AGENT_DEALER_WORKER_SANDBOX";

/** Absolute path to guarded `agent-deck`, `kill`, and related shims (bash hook). */
export const DEALER_WORKER_GUARD_BIN_ENV = "AGENT_DEALER_WORKER_GUARD_BIN";

const SESSION_SCRATCH_INFIX = "/agent-dealer-session-";

/** Shipped worker bin shims live beside `dist/` under the server package root. */
export function workerGuardBinDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../worker-bin");
}

/**
 * True when this process is a coordinator-managed worker (explicit flag or the
 * session scratch TMPDIR Dealer injects via spawnCli).
 */
export function isDealerWorkerSandbox(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[DEALER_WORKER_SANDBOX_ENV] === "1") return true;
  const tmp = env.TMPDIR?.trim() || env.TMP?.trim() || "";
  return tmp.includes(SESSION_SCRATCH_INFIX);
}

/** PATH prepend so worker shells resolve guarded `agent-deck`, `kill`, `pkill`, and `fuser` first. */
export function workerGuardPathPrepend(existingPath: string | undefined = process.env.PATH): string {
  const guard = workerGuardBinDir();
  if (!existingPath?.trim()) return guard;
  const parts = existingPath.split(path.delimiter);
  if (parts[0] === guard) return existingPath;
  return `${guard}${path.delimiter}${existingPath}`;
}

export function workerSandboxEnvVars(existingPath: string | undefined = process.env.PATH): Record<string, string> {
  const guardDir = workerGuardBinDir();
  const bashEnv = path.join(guardDir, "bash-env-guard.sh");
  return {
    [DEALER_WORKER_SANDBOX_ENV]: "1",
    [DEALER_WORKER_GUARD_BIN_ENV]: guardDir,
    PATH: workerGuardPathPrepend(existingPath),
    BASH_ENV: bashEnv,
    // Bash skips BASH_ENV when it looks started by a remote shell daemon:
    // stdin is a socket (Node's stdio pipes are socketpairs) and the
    // incremented SHLVL is below 2. The worker env allowlist drops SHLVL, so
    // without this `bash -c "kill …"` in a worker would run the kill builtin
    // and skip the guard (NOT-1168). SHLVL=1 makes every child bash level 2+.
    SHLVL: "1",
  };
}

export const REFUSE_AGENT_DECK_STOP_MESSAGE =
  "Refusing `agent-deck stop` inside a Dealer worker sandbox — production Agent Deck on ports 1110/1111 must not be stopped from an automated worker. Ask an operator.";

export const REFUSE_KILL_DECK_LISTENER_MESSAGE =
  "Refusing to signal a process that holds the production Agent Deck ports (1110/1111) from a Dealer worker sandbox. Ask an operator.";

export const REFUSE_DECK_PORT_SIGNAL_MESSAGE =
  "Refusing to signal processes on production Agent Deck ports (1110/1111) from a Dealer worker sandbox. Ask an operator.";

/**
 * @returns refusal message, or null when allowed
 */
export function refuseAgentDeckStopArgv(argv: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isDealerWorkerSandbox(env)) return null;
  const normalized = argv.map((s) => s.trim()).filter(Boolean);
  if (normalized.includes("stop")) return REFUSE_AGENT_DECK_STOP_MESSAGE;
  return null;
}

const hexPort = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
const PROC_LOCAL: Record<string, string> = {
  tcp: "0100007F",
  tcp6: "00000000000000000000000001000000",
};

function listenInodes(table: "tcp" | "tcp6", port: number): string[] | null {
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/net/${table}`, "utf8");
  } catch {
    return null;
  }
  const want = `${PROC_LOCAL[table]}:${hexPort(port)}`;
  const inodes: string[] = [];
  for (const line of raw.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 10) continue;
    if (cols[1] === want && cols[3] === "0A") inodes.push(cols[9]!);
  }
  return inodes;
}

/** True when `pid` holds a LISTEN socket on loopback 1110 or 1111 (Linux /proc). */
export function pidHoldsProductionDeckPorts(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (!fs.existsSync("/proc/net/tcp")) return false;
  let fds: Set<string>;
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
    for (const table of ["tcp", "tcp6"] as const) {
      const inodes = listenInodes(table, port);
      if (!inodes || inodes.length === 0) continue;
      if (inodes.some((inode) => fds.has(`socket:[${inode}]`))) return true;
    }
  }
  return false;
}

export function refuseKillProductionDeckPid(pid: number, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isDealerWorkerSandbox(env)) return null;
  if (pidHoldsProductionDeckPorts(pid)) return REFUSE_KILL_DECK_LISTENER_MESSAGE;
  return null;
}

const DECK_PORT_TOKEN_RE = /(^|:|\/)1110([^0-9]|$)|(^|:|\/)1111([^0-9]|$)/;

/** Refuse `fuser -k` (or `--kill`) targeting shipped Deck ports. */
export function refuseFuserDeckPortsArgv(argv: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isDealerWorkerSandbox(env)) return null;
  const killing = argv.some((a) => a === "-k" || a === "--kill");
  if (!killing) return null;
  for (const arg of argv) {
    if (arg.startsWith("-")) continue;
    if (DECK_PORT_TOKEN_RE.test(arg)) return REFUSE_DECK_PORT_SIGNAL_MESSAGE;
  }
  return null;
}

/** Refuse `pkill` patterns that target Agent Deck or shipped ports by name. */
export function refusePkillDeckArgv(argv: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isDealerWorkerSandbox(env)) return null;
  const pattern = argv.find((a) => !a.startsWith("-"));
  if (!pattern) return null;
  const lower = pattern.toLowerCase();
  if (lower.includes("agent-deck")) return REFUSE_DECK_PORT_SIGNAL_MESSAGE;
  if (/(^|[^0-9])1110([^0-9]|$)/.test(pattern) || /(^|[^0-9])1111([^0-9]|$)/.test(pattern)) {
    return REFUSE_DECK_PORT_SIGNAL_MESSAGE;
  }
  return null;
}