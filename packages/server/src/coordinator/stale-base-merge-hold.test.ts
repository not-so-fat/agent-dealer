import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mergeFailureResponseOptionsFor,
  isPureStaleBaseMergeFailureHold,
  STALE_BASE_BUDGET_SPENT_MERGE_FAILURE_OPTIONS,
  SYNC_BASE_RESPONSE_OPTION,
} from "./stale-base-merge-hold.js";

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