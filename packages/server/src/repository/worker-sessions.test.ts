// packages/server/src/repository/worker-sessions.test.ts
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-sessions-"));

import { SESSION_SCRATCH_KEEP_ENV, removeSessionScratchDir, sessionScratchDir } from "../session-scratch.js";

const { migrate } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue } = await import("./issues.js");
const { createWorkerSession, getWorkerSession, listWorkerSessionsForIssue, startSession, completeSession } =
  await import("./worker-sessions.js");

let issueId: string;

before(() => {
  migrate();
  issueId = createIssue({
    title: "Session host issue",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual"}).id;
});

test("creates a queued session", () => {
  const session = createWorkerSession({
    issueId,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: "claude_code"});
  assert.equal(session.status, "queued");
  assert.deepStrictEqual(getWorkerSession(session.id), session);
});

test("lists sessions for an issue in creation order", () => {
  const s1 = createWorkerSession({ issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
  const s2 = createWorkerSession({ issueId, role: "reviewer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
  const ids = listWorkerSessionsForIssue(issueId).map((s) => s.id);
  assert.ok(ids.indexOf(s1.id) < ids.indexOf(s2.id));
});

test("a fresh session starts queued with no worktree path", () => {
  const session = createWorkerSession({ issueId, role: "reviewer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
  assert.equal(session.status, "queued");
  assert.equal(session.worktreePath, null);
  assert.equal(session.startedAt, null);
});

test("completeSession does not overwrite an already-terminal session", () => {
  const session = createWorkerSession({ issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
  startSession(session.id);
  const failed = completeSession(session.id, { status: "failed", errorJson: JSON.stringify({ reason: "recovered" }) });
  assert.equal(failed.status, "failed");
  const firstCompletedAt = failed.completedAt;

  // a zombie worker's late completion is a no-op — recovery's evidence stands
  const again = completeSession(session.id, { status: "cancelled", errorJson: JSON.stringify({ reason: "late" }) });
  assert.equal(again.status, "failed");
  assert.equal(again.completedAt, firstCompletedAt);
  assert.match(again.errorJson ?? "", /recovered/);
});

test("late completion clears scratch recreated while an aborted worker exits", (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-tmpdir-"));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = tmpRoot;
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const { id } = createWorkerSession({
    issueId,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: "claude_code",
  });
  startSession(id);
  const scratch = sessionScratchDir(id);
  assert.ok(fs.existsSync(scratch));
  const aborted = completeSession(id, { status: "cancelled", errorJson: '{"reason":"aborted"}' });
  assert.equal(fs.existsSync(scratch), false);

  fs.mkdirSync(scratch, { mode: 0o700 });
  fs.writeFileSync(path.join(scratch, "late-output"), "output during shutdown");

  const completed = completeSession(id, { status: "done", exitCode: 0 });
  assert.deepEqual(completed, aborted);
  assert.equal(fs.existsSync(scratch), false);
});

// NOT-728: the session scratch lifecycle, under an overridden os.tmpdir() so no
// production /tmp path is touched. Every terminal status removes the dir.
for (const status of ["done", "failed", "timed_out", "cancelled"] as const) {
  test(`startSession creates and completeSession(${status}) removes the session scratch dir`, (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-tmpdir-"));
    t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = tmpRoot;
    t.after(() => {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
    });

    const session = createWorkerSession({ issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
    startSession(session.id);
    const dir = sessionScratchDir(session.id);
    assert.equal(dir, path.join(tmpRoot, `agent-dealer-session-${session.id}`));
    assert.ok(fs.statSync(dir).isDirectory());
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);

    // A symlink inside pointing outside is removed without touching its target,
    // and the session worktree is untouched.
    const outside = path.join(tmpRoot, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "target.txt"), "target");
    fs.symlinkSync(path.join(outside, "target.txt"), path.join(dir, "escape.txt"));
    const worktree = path.join(tmpRoot, "worktree");
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(worktree, "deliverable.txt"), "ship");

    completeSession(session.id, { status, worktreePath: worktree });
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.readFileSync(path.join(outside, "target.txt"), "utf8"), "target");
    assert.equal(fs.readFileSync(path.join(worktree, "deliverable.txt"), "utf8"), "ship");
  });
}

test("AGENT_DEALER_KEEP_SESSION_SCRATCH=1 keeps the scratch dir on completeSession", (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-tmpdir-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const previousTmpdir = process.env.TMPDIR;
  const previousKeep = process.env[SESSION_SCRATCH_KEEP_ENV];
  process.env.TMPDIR = tmpRoot;
  process.env[SESSION_SCRATCH_KEEP_ENV] = "1";
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    if (previousKeep === undefined) delete process.env[SESSION_SCRATCH_KEEP_ENV];
    else process.env[SESSION_SCRATCH_KEEP_ENV] = previousKeep;
  });

  const session = createWorkerSession({ issueId, role: "developer", round: 1, agentId: BUILTIN_AGENT_CLAUDE_ID, runtime: "claude_code" });
  startSession(session.id);
  completeSession(session.id, { status: "done" });
  const dir = sessionScratchDir(session.id);
  assert.ok(fs.existsSync(dir), "keep-flag must spare the dir");

  delete process.env[SESSION_SCRATCH_KEEP_ENV];
  assert.equal(removeSessionScratchDir(session.id), true);
  assert.equal(fs.existsSync(dir), false);
});
