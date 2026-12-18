import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-stale-base-hold-"));
process.env.AGENT_DEALER_SKIP_GITHUB_HEALTH = "1";
process.env.AGENT_DEALER_SKIP_AGENT_HEALTH = "1";

const { migrate } = await import("../db/index.js");
const {
  mergeFailureResponseOptionsFor,
  isPureStaleBaseMergeFailureHold,
  STALE_BASE_BUDGET_SPENT_MERGE_FAILURE_OPTIONS,
  SYNC_BASE_RESPONSE_OPTION,
} = await import("./stale-base-merge-hold.js");

before(() => {
  migrate();
});

test("pure stale-base merge failure without spent budget offers sync_base, not repair", () => {
  const reason = "Auto-merge held: latest main tip abc (stale base).";
  const options = mergeFailureResponseOptionsFor("issue-1", "inst-1", reason, { mergeFailure: true });
  assert.deepEqual(options, [
    SYNC_BASE_RESPONSE_OPTION,
    { choice: "retry_merge", label: "Retry merge" },
    { choice: "close", label: "Close" },
  ]);
});

test("stale-base with conflicting files keeps full merge-failure options", () => {
  const reason = "still conflicting (stale base)";
  const options = mergeFailureResponseOptionsFor("issue-1", "inst-1", reason, {
    mergeFailure: true,
    conflictingFiles: ["a.txt"],
  });
  assert.ok(options.some((o) => o.choice === "repair"));
});

test("isPureStaleBaseMergeFailureHold rejects conflicting-file evidence", () => {
  assert.equal(
    isPureStaleBaseMergeFailureHold({
      reason: "held (stale base)",
      evidenceJson: JSON.stringify({ mergeFailure: true, conflictingFiles: ["x.ts"] }),
    }),
    false
  );
  assert.equal(
    isPureStaleBaseMergeFailureHold({
      reason: "held (stale base)",
      evidenceJson: JSON.stringify({ mergeFailure: true }),
    }),
    true
  );
});

test("spent budget options omit repair", () => {
  assert.deepEqual(STALE_BASE_BUDGET_SPENT_MERGE_FAILURE_OPTIONS.map((o) => o.choice), [
    "retry_merge",
    "close",
  ]);
});