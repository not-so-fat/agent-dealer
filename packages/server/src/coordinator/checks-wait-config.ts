// packages/server/src/coordinator/checks-wait-config.ts
//
// NOT-311: how long one work item may wait on CI before the wait itself escalates.
// The per-poll bound (CHECKS_POLL_TIMEOUT_MS, default 10 min) only ends a single
// poll with a `checks_pending` deferral; this ceiling bounds the whole wait measured
// from the first poll, across deferrals. Past it the item stops re-queueing and a
// human is asked to look at the stuck CI run instead of waiting forever.
//
// NOT-1890: the running ceiling counts only time CI was actually running. A check
// still queued for a runner (a busy self-hosted runner can hold it for hours —
// NOT-1870 waited 2 h 13 min in queue for 74 s of work) has not started, so its
// queue time runs on its own longer bound instead of spending the running ceiling.

/** Overall CI-wait ceiling measured from when the pending checks started running (default 2 h). */
export function checksWaitCeilingMs(): number {
  const parsed = Number(process.env.CHECKS_WAIT_CEILING_MS ?? 2 * 60 * 60_000);
  return Number.isFinite(parsed) ? parsed : 2 * 60 * 60_000;
}

/** NOT-1890: bound on time spent only queued for a runner, never started (default 6 h). */
export function checksQueuedWaitCeilingMs(): number {
  const parsed = Number(process.env.CHECKS_QUEUED_WAIT_CEILING_MS ?? 6 * 60 * 60_000);
  return Number.isFinite(parsed) ? parsed : 6 * 60 * 60_000;
}

/** True once `nowMs` is at or past the ceiling after the first wait started. */
export function checksWaitCeilingExceeded(firstWaitStartedAt: string, nowMs = Date.now()): boolean {
  const start = Date.parse(firstWaitStartedAt);
  if (!Number.isFinite(start)) return false;
  return nowMs - start >= checksWaitCeilingMs();
}

/** NOT-1890: which clock a pending CI wait is on. */
export type ChecksWaitPhase = "queued_for_runner" | "running";

/**
 * NOT-1890: the anchors `checksPendingCeiling` measures from. `queuedSince` is
 * when the wait was first observed queued-only; `runningSince` is when the
 * pending checks started running (GitHub-reported, else first observed
 * running); `waitStartedAt` is the overall first-poll anchor and the fallback
 * for both — an unknown phase keeps the pre-NOT-1890 wall-clock behavior.
 */
export interface ChecksWaitAnchors {
  phase?: ChecksWaitPhase;
  queuedSince?: string | null;
  runningSince?: string | null;
  waitStartedAt: string;
}

/**
 * NOT-1890: has the pending wait spent its phase's bound? Queued-only time is
 * measured against the queued bound from `queuedSince`; running (or unknown)
 * time against the running ceiling from `runningSince`. The returned reason
 * is the `checks.completed` milestone vocabulary: `queued_ceiling` when the
 * check never started, `pending_ceiling` otherwise.
 */
export function checksPendingCeiling(
  anchors: ChecksWaitAnchors,
  nowMs = Date.now()
): { exceeded: boolean; reason?: "pending_ceiling" | "queued_ceiling" } {
  if (anchors.phase === "queued_for_runner") {
    const start = Date.parse(anchors.queuedSince ?? anchors.waitStartedAt);
    const exceeded = Number.isFinite(start) && nowMs - start >= checksQueuedWaitCeilingMs();
    return exceeded ? { exceeded, reason: "queued_ceiling" } : { exceeded };
  }
  const start = Date.parse(anchors.runningSince ?? anchors.waitStartedAt);
  const exceeded = Number.isFinite(start) && nowMs - start >= checksWaitCeilingMs();
  return exceeded ? { exceeded, reason: "pending_ceiling" } : { exceeded };
}
