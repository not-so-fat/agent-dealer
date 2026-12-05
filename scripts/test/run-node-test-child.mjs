import { spawn } from "node:child_process";

/**
 * Run a Node test child with inherited stdio. Unlike spawnSync, the parent event loop
 * stays live so production-port sentinel connection handlers can run while tests execute.
 */
export function runNodeTestChild(argv, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { cwd, env, stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (status, signal) => {
      resolve({ status: status ?? (signal ? 1 : 0), signal });
    });
  });
}