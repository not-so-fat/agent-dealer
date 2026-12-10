import { spawn } from "node:child_process";

/**
 * Run a Node test child with inherited stdio. Unlike spawnSync, the parent event loop
 * stays live so production-port sentinel connection handlers can run while tests execute.
 *
 * NOT-802 R4: `signal` (an AbortSignal) forwards catchable interruptions to the
 * child — SIGTERM/SIGINT to the runner SIGTERMs the child, escalates to SIGKILL
 * after 5s, and resolves on the child's close so the runner tears down scratch
 * only after its child processes stop.
 */
export function runNodeTestChild(argv, { cwd, env, signal, killGraceMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { cwd, env, stdio: "inherit" });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      if (escalation) clearTimeout(escalation);
      resolve(value);
    };
    let escalation;
    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
      escalation = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }, killGraceMs);
      escalation.unref?.();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      if (escalation) clearTimeout(escalation);
      reject(err);
    });
    child.on("close", (status, sig) => {
      finish({ status: status ?? (sig ? 1 : 0), signal: sig ?? null });
    });
  });
}
