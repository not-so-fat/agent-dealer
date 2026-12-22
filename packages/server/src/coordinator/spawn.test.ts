// packages/server/src/coordinator/spawn.test.ts
//
// NOT-1315 migration: production attempts no longer launch local CLIs, so the
// local-launch fixtures (fake worker bins recording argv/stdin/env) are gone.
// The same contracts are now asserted at the Runner boundary with a job-client
// double: the full prompt reaches the leased Runner job byte-for-byte, the
// per-job profile (runtime / readonly-or-edit grant / permission ceiling /
// repo fence) matches the frozen snapshot, no ambient credential material
// rides the job, and attempt evidence lands at the session log with a
// persisted runner cursor. Per-runtime argv/stdin/scratch-env transport is
// Runner-side execution detail (spawnCli covers the generic mechanism).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, beforeEach, test } from "node:test";
import { roleCeiling } from "@agent-dealer/shared";
import type { RunnerJobClient, RunnerJobV1 } from "./runner-spawn.js";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-spawn-remote-"));
process.env.AGENT_DEALER_RUNNER_ENABLED = "1";

const { migrate } = await import("../db/index.js");
const { createIssue } = await import("../repository/issues.js");
const { createWorkerSession } = await import("../repository/worker-sessions.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { realDeveloperSpawn, realReviewerSpawn } = await import("./spawn.js");
const { setRunnerJobClientForTests, readRunnerState } = await import("./runner-spawn.js");
const { getWorkerSession } = await import("../repository/worker-sessions.js");

before(() => migrate());

interface Captured {
  jobs: RunnerJobV1[];
  cancels: string[];
}

/** Runner double: records the submitted job, streams one chunk, succeeds. */
function installRunnerDouble(): Captured {
  const captured: Captured = { jobs: [], cancels: [] };
  const headSha = "b".repeat(40);
  const client: RunnerJobClient = {
    async submit(job) {
      captured.jobs.push(job);
      return {
        jobId: job.jobId,
        status: "succeeded",
        cursor: 1,
        events: [{ seq: 1, chunk: "runner-output-line\n" }],
        queuedAtRunner: null,
        result: { ref: job.ref, headSha, baseSha: job.baseSha, exitCode: 0 },
        error: null,
      };
    },
    async get(jobId, cursor) {
      return { jobId, status: "succeeded", cursor, events: [], queuedAtRunner: null, result: null, error: null };
    },
    async cancel(jobId) {
      captured.cancels.push(jobId);
    },
  };
  setRunnerJobClientForTests(client);
  return captured;
}

beforeEach(() => {
  setRunnerJobClientForTests(null);
});

/** A persisted issue + running session row, as the effects create before spawning. */
function attemptSession(role: "developer" | "reviewer") {
  const issue = createIssue({
    title: "Remote spawn fixture",
    acceptanceCriteria: "Job carries the attempt contract",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  });
  const session = createWorkerSession({
    issueId: issue.id,
    role,
    round: 1,
    agentId: role === "developer" ? BUILTIN_AGENT_CLAUDE_ID : BUILTIN_AGENT_CURSOR_ID,
    runtime: null,
  });
  return { issue, session };
}

const RUNTIMES = ["codex_local", "claude_code", "cursor_local", "muse_code"] as const;

for (const runtime of RUNTIMES) {
  for (const role of runtime === "muse_code" ? ["developer"] as const : ["developer", "reviewer"] as const) {
    test(`${runtime} ${role} submits the full large prompt as a leased Runner job`, async (t) => {
      const captured = installRunnerDouble();
      t.after(() => setRunnerJobClientForTests(null));
      const { issue, session } = attemptSession(role);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), ".dealer-worker-spawn-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      // Worktree-shaped cwd (NOT-273 guard still runs before dispatch).
      const cwd = path.join(dir, "worktrees", `${session.id}-${role}`);
      fs.mkdirSync(cwd, { recursive: true });
      const logPath = path.join(dir, "worker.ndjson");
      // Ambient credential present in the coordinator env must never ride the job.
      const previousMeta = process.env.META_API_KEY;
      process.env.META_API_KEY = "test-key";
      t.after(() => {
        if (previousMeta === undefined) delete process.env.META_API_KEY;
        else process.env.META_API_KEY = previousMeta;
      });

      const prompt = "sentinel worker prompt\n" + "é".repeat(100 * 1024) + "\n";
      const spawn = role === "reviewer" ? realReviewerSpawn : realDeveloperSpawn;
      const result = await spawn({
        runtime, cwd, sessionId: session.id, prompt, policy: roleCeiling(role), model: null,
        logPath, timeoutMs: 5000, deckId: "test-deck",
        role, issueId: issue.id, repo: issue.repo, baseSha: "a".repeat(40), realBranch: `issue-${issue.id}`,
      });

      assert.equal(result.timedOut, false);
      assert.equal(result.exitCode, 0);
      assert.equal(result.runner?.headSha, "b".repeat(40));
      assert.equal(captured.jobs.length, 1);
      const job = captured.jobs[0]!;
      // Full prompt intact on the job (bytes + digest), and nowhere else on it.
      assert.equal(Buffer.byteLength(job.prompt), Buffer.byteLength(prompt));
      assert.equal(createHash("sha256").update(job.prompt).digest("hex"), createHash("sha256").update(prompt).digest("hex"));
      const wireWithoutPrompt = JSON.stringify({ ...job, prompt: "" });
      assert.ok(!wireWithoutPrompt.includes("sentinel worker prompt"), "prompt travels only as the job prompt");
      assert.ok(!JSON.stringify(job).includes("test-key"), "no ambient credential material on the wire");
      // Per-job profile from the frozen snapshot.
      assert.equal(job.runtime, runtime);
      assert.equal(job.role, role);
      assert.equal(job.deckGrantProfile, role === "reviewer" ? "readonly" : "edit");
      assert.deepEqual(job.permissionPolicy, roleCeiling(role));
      assert.equal(job.repo, issue.repo);
      assert.equal(job.ref, `refs/heads/runner/${issue.id}/${session.id}`);
      assert.equal(job.baseSha, "a".repeat(40));
      // Evidence lands coordinator-side: streamed chunk in the log, cursor persisted.
      assert.match(fs.readFileSync(logPath, "utf8"), /runner-output-line/);
      assert.equal(readRunnerState(session.id)?.jobId, job.jobId);
      assert.equal(readRunnerState(session.id)?.cursor, 1);
      assert.equal(getWorkerSession(session.id)?.processPid ?? null, null, "no local pid exists for a Runner attempt");
    });
  }
}

// NOT-728 successor: session scratch env is Runner-side execution detail now.
// The coordinator-side contract that survives: a large-prompt attempt still
// completes end-to-end (job accepted, transcript composed at logPath, runner
// state persisted) for every runtime/role.
for (const runtime of RUNTIMES) {
  for (const role of runtime === "muse_code" ? ["developer"] as const : ["developer", "reviewer"] as const) {
    test(`${runtime} ${role} attempt evidence lands at the log with a persisted runner cursor (remote)`, async (t) => {
      const captured = installRunnerDouble();
      t.after(() => setRunnerJobClientForTests(null));
      const { issue, session } = attemptSession(role);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), ".dealer-worker-spawn-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const cwd = path.join(dir, "worktrees", `${session.id}-${role}`);
      fs.mkdirSync(cwd, { recursive: true });
      const logPath = path.join(dir, "worker.ndjson");

      const spawn = role === "reviewer" ? realReviewerSpawn : realDeveloperSpawn;
      const result = await spawn({
        runtime, cwd, sessionId: session.id, prompt: "scratch probe", policy: roleCeiling(role), model: null,
        logPath, timeoutMs: 5000, deckId: "test-deck",
        role, issueId: issue.id, repo: issue.repo, baseSha: "a".repeat(40), realBranch: `issue-${issue.id}`,
      });
      assert.equal(result.exitCode, 0);
      assert.equal(captured.jobs.length, 1);
      assert.match(fs.readFileSync(logPath, "utf8"), /runner-output-line/);
      assert.equal(result.logPath, logPath);
      assert.deepEqual(readRunnerState(session.id), {
        jobId: captured.jobs[0]!.jobId,
        cursor: 1,
        state: "succeeded",
        ref: captured.jobs[0]!.ref,
        baseSha: "a".repeat(40),
      });
    });
  }
}
