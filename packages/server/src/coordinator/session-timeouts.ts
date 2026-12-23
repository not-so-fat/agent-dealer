/** Shared silence window. Keep the former Muse variable as a migration fallback. */
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;

export function sessionIdleTimeoutMs(): number | undefined {
  const raw = process.env.SESSION_IDLE_TIMEOUT_MS ?? process.env.MUSE_IDLE_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_IDLE_TIMEOUT_MS;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed === 0) return undefined;
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.warn(
      `[dealer] ignoring invalid SESSION_IDLE_TIMEOUT_MS or MUSE_IDLE_TIMEOUT_MS=${JSON.stringify(raw)} — using default ${DEFAULT_IDLE_TIMEOUT_MS}`
    );
    return DEFAULT_IDLE_TIMEOUT_MS;
  }
  return parsed;
}

/**
 * NOT-342: how long Muse may linger after a `run.terminal` envelope before Dealer
 * SIGTERMs it. Ships ENABLED at 30 seconds: long enough for a clean self-exit,
 * short enough to report a terminal provider error promptly.
 * `0` disables. A non-numeric or
 * negative value falls back to the default with a logged warning, matching
 * `sessionIdleTimeoutMs`.
 */
export const DEFAULT_MUSE_TERMINAL_GRACE_MS = 30_000;

export function museTerminalGraceMs(): number | undefined {
  const raw = process.env.MUSE_TERMINAL_GRACE_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_MUSE_TERMINAL_GRACE_MS;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed === 0) return undefined;
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.warn(
      `[dealer] ignoring invalid MUSE_TERMINAL_GRACE_MS=${JSON.stringify(raw)} — using default ${DEFAULT_MUSE_TERMINAL_GRACE_MS}`
    );
    return DEFAULT_MUSE_TERMINAL_GRACE_MS;
  }
  return parsed;
}

/** A cursor replay or status heartbeat is not new output. Queue time never counts. */
export class RunnerSilence {
  private lastOutput?: number;
  private seq = -1;

  expired(events: readonly { seq: number; chunk: string }[], idleMs = sessionIdleTimeoutMs(), now = Date.now()): boolean {
    this.lastOutput ??= now;
    for (const event of events) {
      if (event.chunk && event.seq > this.seq) {
        this.seq = event.seq;
        this.lastOutput = now;
      }
    }
    return !!idleMs && now - this.lastOutput >= idleMs;
  }
}
