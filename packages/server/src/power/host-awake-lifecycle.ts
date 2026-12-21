// NOT-369: production lifecycle seam for host-awake holds.
//
// NOT-1315: worker-loop attempts no longer hold (workers run on the Runner);
// auto-merge calls `runHeldWork` for its coordinator-local git/PR work.
// Server startup calls `registerHostAwakeShutdownCleanup`. Lifecycle tests
// drive those same entry points (via finalizeAutoMerge / a fake process /
// processWorkItem-for-tests, which must now observe NO hold for attempts)
// so a removed finally or an unwired shutdown handler fails the suite.

import { releaseAllHostAwake, withHostAwakeHold } from "./host-awake.js";

/** Acquire → work → release. Used by auto-merge (NOT-1315: not worker attempts). */
export async function runHeldWork<T>(work: () => Promise<T>): Promise<T> {
  return withHostAwakeHold(work);
}

/** Minimal process surface so tests can emit SIGINT/SIGTERM/exit without touching the real process. */
export type ShutdownEventTarget = {
  on(event: "SIGINT" | "SIGTERM" | "exit", listener: () => void): unknown;
};

/**
 * Register releaseAll on SIGINT, SIGTERM, and exit — the same events index.ts
 * must cover so a clean server stop does not leave caffeinate behind.
 * Returns the cleanup function (idempotent; safe to invoke more than once).
 */
export function registerHostAwakeShutdownCleanup(
  target: ShutdownEventTarget = process
): () => void {
  const cleanup = (): void => {
    try {
      releaseAllHostAwake();
    } catch {
      // Best-effort — never block process exit.
    }
  };
  target.on("SIGINT", cleanup);
  target.on("SIGTERM", cleanup);
  target.on("exit", cleanup);
  return cleanup;
}
