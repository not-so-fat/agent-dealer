// packages/server/src/repository/admission-settings.ts
//
// NOT-215: persisted operator setting for active-issue admission concurrency
// (`maxActiveIssues`, default 1). Stored in intake_settings so it survives
// server restart; read fresh from the DB on every tick so restart recovery
// and the coordinator loop observe it without any in-memory reload.
//
// NOT-1305: this setting is the owner's WIP bound only — any positive
// integer. The former five-issue hard maximum and the worker/spawn-ceiling
// rejection are gone, and there is no Runner capacity clamp: this setting
// (with stored developer-account caps) is the only bound on admission;
// Agent Runner queues its own jobs.

import { DEFAULT_MAX_ACTIVE_ISSUES } from "@agent-dealer/shared";
import { getDb } from "../db/index.js";

export const ADMISSION_MAX_ACTIVE_ISSUES_KEY = "admission.maxActiveIssues";

export { DEFAULT_MAX_ACTIVE_ISSUES };

const num = (name: string, dflt: number): number => Number(process.env[name] ?? dflt);

/**
 * UI offer range when neither local spawn bound is set (both are unlimited
 * by default since 2026-12-22). Display only: the setting itself accepts
 * any positive integer.
 */
export const DEFAULT_ADMISSION_OFFER_MAX = 10;

/**
 * Local spawn bound: the lower of the coordinator dispatcher bound
 * (worker-loop `coordinatorConfig.maxConcurrency`) and the process-spawn
 * bound (process-registry `maxConcurrentSpawns`). Retained for the
 * coordinator-local spawn lanes only (browser probe / reflect, whose slots
 * `spawnCli` still bounds). NOT an admission ceiling (NOT-1305) and no
 * longer a capacity source at all (NOT-1315); it only seeds the UI offer
 * range.
 */
export function workerSpawnCeiling(): number {
  const coordinator = num("MAX_COORDINATOR_CONCURRENCY", Infinity);
  const spawns = num("MAX_CONCURRENT_RUNS", Infinity);
  const safe = (n: number): number =>
    n === Infinity ? Infinity : Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  const ceiling = Math.min(safe(coordinator), safe(spawns));
  return Number.isFinite(ceiling) ? ceiling : DEFAULT_ADMISSION_OFFER_MAX;
}

/** Local-mode UI offer range (1..local spawn bound); live status options come from admission. */
export function admissionLimitOptions(): number[] {
  const ceiling = workerSpawnCeiling();
  const options: number[] = [];
  for (let v = 1; v <= ceiling; v++) {
    options.push(v);
  }
  return options;
}

/** Raw persisted operator setting (owner WIP bound); falls back to the default when missing/invalid. */
export function getMaxActiveIssues(): number {
  const row = getDb()
    .prepare("SELECT value_json FROM intake_settings WHERE key = ?")
    .get(ADMISSION_MAX_ACTIVE_ISSUES_KEY) as { value_json: string } | undefined;
  if (!row) return DEFAULT_MAX_ACTIVE_ISSUES;
  try {
    const value = JSON.parse(row.value_json) as unknown;
    if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
      return value;
    }
    return DEFAULT_MAX_ACTIVE_ISSUES;
  } catch {
    return DEFAULT_MAX_ACTIVE_ISSUES;
  }
}

/**
 * Owner WIP bound: the effective admission limit (no Runner capacity
 * clamp). Lowering it never preempts or interrupts running work.
 */
export function getEffectiveMaxActiveIssues(): number {
  return getMaxActiveIssues();
}

/**
 * Persist a new operator WIP bound. Rejects only non-integers and values
 * below 1; there is no hard maximum (NOT-1305) — this setting is the
 * executable bound. Throws `{ code: 400 }` for routes.
 */
export function setMaxActiveIssues(value: unknown): number {
  const parsed =
    typeof value === "string" && value.trim() !== "" ? Number(value) : (value as number);
  if (typeof parsed !== "number" || !Number.isInteger(parsed)) {
    throw Object.assign(new Error("maxActiveIssues must be an integer"), { code: 400 });
  }
  if (parsed < 1) {
    throw Object.assign(new Error(`maxActiveIssues must be at least 1`), { code: 400 });
  }
  getDb()
    .prepare(
      "INSERT INTO intake_settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json"
    )
    .run(ADMISSION_MAX_ACTIVE_ISSUES_KEY, JSON.stringify(parsed));
  return parsed;
}
