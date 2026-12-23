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
  "SESSION_IDLE_TIMEOUT_MS",
  "MUSE_IDLE_TIMEOUT_MS",
]) {
  delete process.env[name];
}

const { sessionIdleTimeoutMs, RunnerSilence } = await import("./session-timeouts.js");
const { acquireSpawnSlot, releaseSpawnSlot, currentActiveSpawnCount } = await import(
  "../runners/process-registry.js"
);
const { workerSpawnCeiling, admissionLimitOptions, DEFAULT_ADMISSION_OFFER_MAX } = await import(
  "../repository/admission-settings.js"
);

test("Runner recovery counts silence from fresh output, ignoring replay and status", () => {
  assert.equal(sessionIdleTimeoutMs(), 30 * 60_000);
  const guard = new RunnerSilence();
  const log = [{ seq: 1, chunk: "progress" }];
  assert.equal(guard.expired([], 100, 0), false);
  assert.equal(guard.expired(log, 100, 90), false);
  assert.equal(guard.expired(log, 100, 180), false);
  assert.equal(guard.expired([...log, { seq: 2, chunk: "" }], 100, 190), true);
  assert.equal(guard.expired([], 0, 999999), false);
});

test("local spawns have no default cap", async () => {
  process.env.MAX_CONCURRENT_RUNS = "1";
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
    assert.equal(workerSpawnCeiling(), 10, "legacy settings are ignored");
  } finally {
    delete process.env.MAX_CONCURRENT_RUNS;
  }
});
