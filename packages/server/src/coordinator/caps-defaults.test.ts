// 2026-12-22 owner rule: no hidden concurrency caps and no session wall clock
// that kills healthy runs. With the env knobs unset, the coordinator and the
// local spawn bound are unlimited and the session wall clocks are a 6-hour
// hang guard; the admission UI still offers a finite range.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-caps-defaults-"));
for (const name of [
  "MAX_COORDINATOR_CONCURRENCY",
  "MAX_CONCURRENT_RUNS",
  "DEVELOPER_TIMEOUT_MS",
  "REVIEWER_TIMEOUT_MS",
  "COORDINATOR_MAX_ALIVE_HOLD_MS",
]) {
  delete process.env[name];
}

const {
  developerSessionTimeoutMs,
  reviewerSessionTimeoutMs,
  maxAliveHoldMsFor,
  DEFAULT_SESSION_HANG_GUARD_MS,
} = await import("./session-timeouts.js");
const { maxConcurrentSpawns, acquireSpawnSlot, releaseSpawnSlot, currentActiveSpawnCount } = await import(
  "../runners/process-registry.js"
);
const { workerSpawnCeiling, admissionLimitOptions, DEFAULT_ADMISSION_OFFER_MAX } = await import(
  "../repository/admission-settings.js"
);

test("session wall clocks default to a 6-hour hang guard, not a work limit", () => {
  assert.equal(DEFAULT_SESSION_HANG_GUARD_MS, 6 * 60 * 60_000);
  assert.equal(developerSessionTimeoutMs(), 6 * 60 * 60_000);
  assert.equal(reviewerSessionTimeoutMs(), 6 * 60 * 60_000);
  assert.equal(maxAliveHoldMsFor("developer"), 12 * 60 * 60_000);
  process.env.DEVELOPER_TIMEOUT_MS = "120000";
  try {
    assert.equal(developerSessionTimeoutMs(), 120_000, "an explicit env value still opts in");
  } finally {
    delete process.env.DEVELOPER_TIMEOUT_MS;
  }
});

test("local spawns have no default cap", async () => {
  assert.equal(maxConcurrentSpawns(), Infinity);
  for (let i = 0; i < 12; i += 1) await acquireSpawnSlot();
  assert.equal(currentActiveSpawnCount(), 12, "twelve spawns run at once without waiting");
  for (let i = 0; i < 12; i += 1) releaseSpawnSlot();
  assert.equal(currentActiveSpawnCount(), 0);
});

test("admission UI offers a finite range when no local bound is set", () => {
  assert.equal(workerSpawnCeiling(), DEFAULT_ADMISSION_OFFER_MAX);
  assert.equal(admissionLimitOptions().length, DEFAULT_ADMISSION_OFFER_MAX);
  process.env.MAX_CONCURRENT_RUNS = "3";
  try {
    assert.equal(workerSpawnCeiling(), 3, "an explicit bound still narrows the offer range");
  } finally {
    delete process.env.MAX_CONCURRENT_RUNS;
  }
});
