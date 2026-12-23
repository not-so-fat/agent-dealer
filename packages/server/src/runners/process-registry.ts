import type { ChildProcess } from "node:child_process";

const activeChildren = new Map<string, ChildProcess>();
const activeLogPaths = new Map<string, string>();

let activeSpawnCount = 0;
const spawnWaiters: Array<() => void> = [];

/** Local CLI spawn bound: none by default (2026-12-22); `MAX_CONCURRENT_RUNS` opts in. */
export function maxConcurrentSpawns(): number {
  return Number(process.env.MAX_CONCURRENT_RUNS ?? Infinity);
}

/** NOT-1305: live local spawn occupancy, for admission's default free-weight reading. */
export function currentActiveSpawnCount(): number {
  return activeSpawnCount;
}

export async function acquireSpawnSlot(): Promise<void> {
  const max = maxConcurrentSpawns();
  if (activeSpawnCount < max) {
    activeSpawnCount++;
    return;
  }
  await new Promise<void>((resolve) => spawnWaiters.push(resolve));
  activeSpawnCount++;
}

export function releaseSpawnSlot(): void {
  activeSpawnCount = Math.max(0, activeSpawnCount - 1);
  const next = spawnWaiters.shift();
  if (next) next();
}

// Per-repository serialization for `git worktree add/remove/prune`. Two coordinator
// sessions on the same repo must never touch that repo's `.git` worktree metadata
// concurrently (design §"Worktree lifecycle and concurrency"). Keyed by repo path;
// a rejected task still releases the lock for the next waiter.
const repoLocks = new Map<string, Promise<unknown>>();

export function withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const prior = repoLocks.get(repo) ?? Promise.resolve();
  const next = prior.then(fn, fn);
  repoLocks.set(
    repo,
    next.catch(() => undefined)
  );
  return next;
}

export function registerChild(runId: string, child: ChildProcess, logPath?: string): void {
  activeChildren.set(runId, child);
  if (logPath) activeLogPaths.set(runId, logPath);
}

export function unregisterChild(runId: string): void {
  activeChildren.delete(runId);
  activeLogPaths.delete(runId);
}

/** NOT-1305: whether a local spawn is registered (its slot is in the live count). */
export function hasActiveSpawn(runId: string): boolean {
  return activeChildren.has(runId);
}

export function getActiveLogPath(runId: string): string | undefined {
  return activeLogPaths.get(runId);
}

export function killRunProcess(runId: string): boolean {
  const child = activeChildren.get(runId);
  if (!child?.pid) return false;
  try {
    child.kill("SIGTERM");
    return true;
  } catch {
    return false;
  }
}
