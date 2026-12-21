// packages/server/src/coordinator/session-activity-sampler.test.ts
//
// NOT-170 persistence contract, NOT-1315 consumption shape: the one-shot flush writes
// one row per new structured event, repeated flushes create no duplicates, a later
// flush resumes from the durable byte offset, and events written after a previous
// flush persist on the next one. Parallel blocks on one line share the offset with
// distinct seqs; multibyte content tracks byte offsets; oversized lines are skipped.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-sampler-"));

const { migrate } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue } = await import("../repository/issues.js");
const { listSessionActivityEvents } = await import("../repository/session-activity.js");
const { flushSessionActivity } = await import("./session-progress.js");

let issueId: string;

before(() => {
  migrate();
  issueId = createIssue({
    title: "Sampler host issue",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  }).id;
});

function makeLog(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-sampler-log-"));
  return path.join(dir, "session.ndjson");
}

test("flush persists new structured events and ignores repeat flushes", () => {
  const logPath = makeLog();
  const sessionId = `sess-${Date.now()}-a`;
  fs.writeFileSync(
    logPath,
    [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "npm test" } }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Running the test suite now" }] } }),
      "this line is not json",
    ].join("\n") + "\n"
  );
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath, workerSessionId: sessionId });
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath, workerSessionId: sessionId });
  const rows = listSessionActivityEvents(sessionId);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.activityKind), ["tool_started", "assistant_output"]);
  assert.equal(rows[0]!.callId, "tu_1");
  assert.ok(rows[0]!.summary && rows[0]!.summary.length <= 120);
  assert.ok(rows.every((r) => r.rawEvidence?.includes("#offset=")));
});

test("restart resumes from the durable offset without duplicates", () => {
  const logPath = makeLog();
  const sessionId = `sess-${Date.now()}-b`;
  const line1 = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name: "Bash" }] } }) + "\n";
  fs.writeFileSync(logPath, line1);
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath, workerSessionId: sessionId });
  assert.equal(listSessionActivityEvents(sessionId).length, 1);

  // Restart after a Claude tool_result line was appended: only the completion is new.
  fs.appendFileSync(
    logPath,
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok" }] } }) + "\n"
  );
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath, workerSessionId: sessionId });
  const rows = listSessionActivityEvents(sessionId);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.activityKind), ["tool_started", "tool_completed"]);
  assert.equal(rows[1]!.callId, "tu_1");
});

test("flush persists events written after the previous flush", () => {
  const logPath = makeLog();
  const sessionId = `sess-${Date.now()}-c`;
  fs.writeFileSync(logPath, "");
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath, workerSessionId: sessionId });
  assert.equal(listSessionActivityEvents(sessionId).length, 0, "empty log persists nothing");
  fs.writeFileSync(
    logPath,
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_7", name: "Read" }] } }) + "\n"
  );
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath, workerSessionId: sessionId });
  const rows = listSessionActivityEvents(sessionId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.activityKind, "tool_started");
});

test("flush without a session id only refreshes intent and persists nothing", async () => {
  const { getDb } = await import("../db/index.js");
  const beforeCount = (getDb().prepare("SELECT COUNT(*) AS c FROM session_activity_events").get() as { c: number }).c;
  const logPath = makeLog();
  fs.writeFileSync(
    logPath,
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hello world, this is long enough to persist" }] } }) + "\n"
  );
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath });
  // The flush ran (the log holds a persistable event) but no row may exist
  // for it: without a session id nothing is persisted anywhere in the table.
  const afterCount = (getDb().prepare("SELECT COUNT(*) AS c FROM session_activity_events").get() as { c: number }).c;
  assert.equal(afterCount, beforeCount);
});

test("parallel tool blocks on one line persist as distinct rows sharing the offset", () => {
  const logPath = makeLog();
  const sessionId = `sess-${Date.now()}-d`;
  const line = JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "tool_use", id: "tu_p1", name: "Read" },
        { type: "tool_use", id: "tu_p2", name: "Bash" },
      ],
    },
  });
  fs.writeFileSync(logPath, line + "\n");
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath, workerSessionId: sessionId });
  const rows = listSessionActivityEvents(sessionId);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.callId), ["tu_p1", "tu_p2"]);
  assert.deepEqual(rows.map((r) => r.sourceSeq), [0, 1]);
  // Both entries share the line's end byte offset.
  assert.equal(rows[0]!.sourceOffset, rows[1]!.sourceOffset);
  assert.equal(rows[0]!.sourceOffset, Buffer.byteLength(line, "utf8") + 1);
});

test("multibyte content resumes restarts at byte offsets without duplicates", () => {
  const logPath = makeLog();
  const sessionId = `sess-${Date.now()}-e`;
  const line1 = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "日本語の進捗メモ 🎉 working through the failing tests now" }] },
  });
  fs.writeFileSync(logPath, line1 + "\n");
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath, workerSessionId: sessionId });
  let rows = listSessionActivityEvents(sessionId);
  assert.equal(rows.length, 1);
  const line1Bytes = Buffer.byteLength(line1, "utf8") + 1;
  assert.ok(line1Bytes > line1.length + 1, "fixture must actually be multibyte");
  assert.equal(rows[0]!.sourceOffset, line1Bytes);

  // Append a completion after multibyte content: restart must resume mid-file by
  // bytes, not characters, and persist exactly one new row.
  const line2 = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_m1", name: "Bash" }] } });
  fs.appendFileSync(logPath, line2 + "\n");
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath, workerSessionId: sessionId });
  rows = listSessionActivityEvents(sessionId);
  assert.equal(rows.length, 2);
  assert.equal(rows[1]!.activityKind, "tool_started");
  assert.equal(rows[1]!.sourceOffset, line1Bytes + Buffer.byteLength(line2, "utf8") + 1);
});

test("a single line over the read cap is skipped so later events still persist", () => {
  const logPath = makeLog();
  const sessionId = `sess-${Date.now()}-f`;
  const giant = JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "tu_big", content: "x".repeat(4_500_000) }] },
  });
  const after = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_after", name: "Bash" }] } });
  fs.writeFileSync(logPath, giant + "\n" + after + "\n");
  flushSessionActivity({ issueId, role: "developer", round: 1, logPath, workerSessionId: sessionId });
  const rows = listSessionActivityEvents(sessionId);
  // The oversized line never stalls the offset: the event after it is persisted.
  assert.ok(rows.some((r) => r.callId === "tu_after"), `expected tu_after among ${JSON.stringify(rows.map((r) => r.callId))}`);
  assert.ok(!rows.some((r) => r.callId === "tu_big"), "oversized line must not be parsed or stored");
});
