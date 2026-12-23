// packages/server/src/repository/admission-settings.test.ts
//
// NOT-215: validation and persistence of `maxActiveIssues` (the owner WIP bound).
// NOT-1305: no hard maximum and no worker/spawn-ceiling rejection — live Runner
// capacity clamps incremental starts in coordinator admission instead.

import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-admission-settings-"));

const { migrate, getDb } = await import("../db/index.js");
const {
  ADMISSION_MAX_ACTIVE_ISSUES_KEY,
  DEFAULT_MAX_ACTIVE_ISSUES,
  getMaxActiveIssues,
  setMaxActiveIssues,
  getEffectiveMaxActiveIssues,
  admissionLimitOptions,
  workerSpawnCeiling,
} = await import("./admission-settings.js");
const { coordinatorConfig } = await import("../coordinator/worker-loop.js");
const { maxConcurrentSpawns } = await import("../runners/process-registry.js");

before(() => migrate());

const savedEnv = {
  MAX_COORDINATOR_CONCURRENCY: process.env.MAX_COORDINATOR_CONCURRENCY,
  MAX_CONCURRENT_RUNS: process.env.MAX_CONCURRENT_RUNS,
};

beforeEach(() => {
  getDb().prepare("DELETE FROM intake_settings WHERE key = ?").run(ADMISSION_MAX_ACTIVE_ISSUES_KEY);
  delete process.env.MAX_COORDINATOR_CONCURRENCY;
  delete process.env.MAX_CONCURRENT_RUNS;
});

afterEach(() => {
  getDb().prepare("DELETE FROM intake_settings WHERE key = ?").run(ADMISSION_MAX_ACTIVE_ISSUES_KEY);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("NOT-1305: the default WIP bound stays 1 with no hard maximum", () => {
  assert.equal(DEFAULT_MAX_ACTIVE_ISSUES, 1);
  assert.equal(getMaxActiveIssues(), 1);
  assert.equal(getEffectiveMaxActiveIssues(), 1);
});

test("persisted value survives re-read (page reload / server restart read the same DB row)", () => {
  assert.equal(setMaxActiveIssues(5), 5);
  assert.equal(getMaxActiveIssues(), 5);
  assert.equal(getEffectiveMaxActiveIssues(), 5);
  const row = getDb()
    .prepare("SELECT value_json FROM intake_settings WHERE key = ?")
    .get(ADMISSION_MAX_ACTIVE_ISSUES_KEY) as { value_json: string };
  assert.equal(row.value_json, "5");
});

test("every integer 1–6 persists and reads back (no five ceiling)", () => {
  for (const value of [1, 2, 3, 4, 5, 6]) {
    assert.equal(setMaxActiveIssues(value), value);
    assert.equal(getMaxActiveIssues(), value);
    assert.equal(getEffectiveMaxActiveIssues(), value);
  }
});

test("an existing persisted value (e.g. 2) is unchanged after upgrade", () => {
  getDb()
    .prepare(
      "INSERT INTO intake_settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json"
    )
    .run(ADMISSION_MAX_ACTIVE_ISSUES_KEY, "2");
  assert.equal(getMaxActiveIssues(), 2);
  assert.equal(getEffectiveMaxActiveIssues(), 2);
  assert.deepEqual(admissionLimitOptions(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("corrupt or out-of-range stored values fall back to the default", () => {
  const upsert = getDb().prepare(
    "INSERT INTO intake_settings (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json"
  );
  upsert.run(ADMISSION_MAX_ACTIVE_ISSUES_KEY, "not-json");
  assert.equal(getMaxActiveIssues(), 1);
  upsert.run(ADMISSION_MAX_ACTIVE_ISSUES_KEY, "0");
  assert.equal(getMaxActiveIssues(), 1);
  upsert.run(ADMISSION_MAX_ACTIVE_ISSUES_KEY, "-2");
  assert.equal(getMaxActiveIssues(), 1);
  upsert.run(ADMISSION_MAX_ACTIVE_ISSUES_KEY, "1.5");
  assert.equal(getMaxActiveIssues(), 1);
});

test("validation rejects non-integers and values below 1", () => {
  for (const bad of [0, -1, 1.5, NaN, "x", null, undefined, {}]) {
    assert.throws(() => setMaxActiveIssues(bad), /maxActiveIssues/, `rejects ${String(bad)}`);
  }
  assert.equal(getMaxActiveIssues(), 1, "a rejected write leaves the stored value alone");
});

test("range rejection names the lower bound only; six is valid WIP now", () => {
  assert.throws(
    () => setMaxActiveIssues(0),
    /maxActiveIssues must be at least 1/
  );
  assert.equal(setMaxActiveIssues(6), 6, "six exceeds the old five ceiling and now persists");
  assert.throws(
    () => setMaxActiveIssues(1.5),
    /maxActiveIssues must be an integer/
  );
});

test("NOT-1305: values above the local spawn bound persist; live capacity clamps at admission", () => {
  process.env.MAX_COORDINATOR_CONCURRENCY = "1";
  assert.equal(workerSpawnCeiling(), 1);
  assert.deepEqual(admissionLimitOptions(), [1]);
  assert.equal(setMaxActiveIssues(2), 2, "owner WIP is not rejected against the local bound");
  assert.equal(getMaxActiveIssues(), 2);
});

test("2026-12-22: with no overrides the local bounds are unlimited and the UI offers 1–10", () => {
  assert.equal(workerSpawnCeiling(), 10);
  assert.deepEqual(admissionLimitOptions(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("NOT-1305: a lower coordinator bound clamps the local bound and options to 3, not the WIP setting", () => {
  process.env.MAX_COORDINATOR_CONCURRENCY = "3";
  assert.equal(workerSpawnCeiling(), 3);
  assert.deepEqual(admissionLimitOptions(), [1, 2, 3]);
  assert.equal(setMaxActiveIssues(3), 3);
  assert.equal(setMaxActiveIssues(4), 4, "WIP above the local bound persists; admission clamps live");
  assert.equal(getMaxActiveIssues(), 4);
});

test("NOT-1305: a lower spawn bound clamps the local bound and options to 2, not the WIP setting", () => {
  process.env.MAX_CONCURRENT_RUNS = "2";
  assert.equal(workerSpawnCeiling(), 2);
  assert.deepEqual(admissionLimitOptions(), [1, 2]);
  assert.equal(setMaxActiveIssues(2), 2);
  assert.equal(setMaxActiveIssues(3), 3, "WIP above the local bound persists; admission clamps live");
  assert.equal(getMaxActiveIssues(), 3);
});

test("the ceiling is the lower of the coordinator and spawn bounds", () => {
  assert.equal(workerSpawnCeiling(), 10, "no bound set: the UI offer default");
  assert.deepEqual(admissionLimitOptions(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  process.env.MAX_COORDINATOR_CONCURRENCY = "3";
  process.env.MAX_CONCURRENT_RUNS = "2";
  assert.equal(workerSpawnCeiling(), 2, "the minimum of the two bounds wins");
  assert.deepEqual(admissionLimitOptions(), [1, 2]);
  process.env.MAX_CONCURRENT_RUNS = "4";
  assert.equal(workerSpawnCeiling(), 3);
  assert.deepEqual(admissionLimitOptions(), [1, 2, 3]);
});

test("NOT-1305: the effective WIP bound is the persisted setting even when the local bound drops", () => {
  assert.equal(setMaxActiveIssues(5), 5);
  process.env.MAX_CONCURRENT_RUNS = "1";
  assert.equal(getMaxActiveIssues(), 5, "persisted setting is untouched");
  assert.equal(getEffectiveMaxActiveIssues(), 5, "live capacity clamps starts in admission, not here");
});

test("2026-12-22: authoritative local runtime defaults carry no coordinator or spawn cap", () => {
  assert.equal(workerSpawnCeiling(), 10, "UI offer range only");
  assert.equal(coordinatorConfig.maxConcurrency, Infinity);
  assert.equal(maxConcurrentSpawns(), Infinity);
});
