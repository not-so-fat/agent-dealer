// packages/server/src/coordinator/visual-qa-collection.test.ts
//
// NOT-381: coordinator-side visual-QA collection — artifact persistence, safe
// screenshot storage, transient-dir removal, rejection evidence, and the
// developer-to-reviewer handoff of the validated receipt.
//
// Direct `collectDeveloperVisualQa` tests use synthetic issue/session ids (the
// artifacts table carries no FKs); the closing integration test drives a real
// git repository + bare remote end to end through the coordinator.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visqa-home-"));
process.env.MAX_COORDINATOR_CONCURRENCY = "2";
process.env.COORDINATOR_HEARTBEAT_MS = "20";
process.env.COORDINATOR_FAIL_BACKOFF_MS = "0";
process.env.CHECKS_POLL_TIMEOUT_MS = "60";
process.env.CHECKS_POLL_INTERVAL_MS = "10";
process.env.REVIEWER_TIMEOUT_MS = "5000";
process.env.REVIEWER_PUBLISH_WAIT_ATTEMPTS = "3";
process.env.REVIEWER_PUBLISH_WAIT_INTERVAL_MS = "10";

const { migrate, getDb } = await import("../db/index.js");
const { createAgent } = await import("../repository/agents.js");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { createWorkerSession } = await import("../repository/worker-sessions.js");
const { listArtifactsForIssue } = await import("../repository/artifacts-for-issue.js");
const { latestIssueArtifact } = await import("../repository/artifacts.js");
const { startWorkflow } = await import("./commands.js");
const { registerEffectHandler, resetEffectHandlers } = await import("./effect-registry.js");
const { runCoordinatorTick, drainCoordinator } = await import("./worker-loop.js");
const { runDeveloperEffect } = await import("./developer-effect.js");
const { runReviewerEffect } = await import("./reviewer-effect.js");
const { realDeveloperSpawn, realReviewerSpawn } = await import("./spawn.js");
// NOT-1822 (repair): the remote-attempt integration drives the production
// developer effect through `createRemoteSpawn` over a Runner client double
// whose node works in its own checkout and returns only the temp git ref.
const {
  createLocalRunnerJobClient,
  createRemoteSpawn,
  developerSpawnDispatcher,
  importSpawnedRunnerRef,
  setRunnerJobClientForTests,
  clearSubmittedRunnerJobsForTests,
} = await import("./runner-spawn.js");
const { managedRepoPath } = await import("../adapters/managed-repo.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import("../capacity/live-probe.js");
type RunnerJobClient = import("./runner-spawn.js").RunnerJobClient;
type RunnerJobView = import("./runner-spawn.js").RunnerJobView;
const { realGithubAdapter } = await import("../adapters/github.js");
const {
  VISUAL_QA_DIR_NAME,
  VISUAL_QA_RECEIPT_KIND,
  VISUAL_QA_REJECTED_KIND,
  collectDeveloperVisualQa,
  readLatestVisualQa,
  visualQaReviewerSection,
} = await import("./visual-qa.js");
type SpawnFn = typeof realDeveloperSpawn;
type ReviewerSpawnFn = typeof realReviewerSpawn;
type GithubFn = typeof realGithubAdapter;

before(() => migrate());
beforeEach(() => getDb().exec("DELETE FROM review_publications; DELETE FROM work_items"));
after(() => resetEffectHandlers());

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const TEST_DECK_ID = "00000000-0000-4000-a000-000000000099";

function writeWorktree(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visqa-wt-"));
  for (const [rel, content] of Object.entries(files)) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  return dir;
}

function verifiedConclusion(head: string): string {
  return [
    `Implemented the widget.`,
    ``,
    `Visual QA: verified`,
    `head: ${head}`,
    `app: real (no mocks)`,
    `scenario: /widgets/new — fill the form and submit`,
    `viewports: 1440x900, 390x800`,
    `commands: npm run dev; capture via chromium headless screenshot`,
    `screenshots: ${VISUAL_QA_DIR_NAME}/desktop-1440x900.png, ${VISUAL_QA_DIR_NAME}/mobile-390x800.png`,
    ``,
  ].join("\n");
}

// Artifacts FK-reference issues + worker_sessions, so direct collection tests
// build real rows (synthetic UUIDs violate the constraint).
function freshIds(): { issueId: string; sessionId: string } {
  const dev = createAgent({ name: `dev-${randomUUID()}`, runtime: "claude_code", deckId: TEST_DECK_ID });
  const rev = createAgent({ name: `rev-${randomUUID()}`, runtime: "claude_code", deckId: TEST_DECK_ID });
  const issueId = createIssue({
    title: "t",
    description: "d",
    acceptanceCriteria: "a",
    repo: "github.com/acme/app",
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 1,
    maxInfraAttempts: 1,
    source: "manual",
  }).id;
  const sessionId = createWorkerSession({
    issueId,
    role: "developer",
    round: 1,
    agentId: dev.id,
    runtime: "claude_code",
  }).id;
  return { issueId, sessionId };
}

function receiptContent(issueId: string) {
  const art = latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND);
  assert.ok(art?.contentJson, "expected a visual_qa_receipt artifact");
  return JSON.parse(art.contentJson!) as {
    status: string;
    headSha: string | null;
    screenshots: Array<{ fileName: string; blobPath: string; sizeBytes: number; sha256: string }>;
    capability: string | null;
  };
}

function rejectedContent(issueId: string) {
  const art = latestIssueArtifact(issueId, VISUAL_QA_REJECTED_KIND);
  assert.ok(art?.contentJson, "expected a visual_qa_rejected artifact");
  return JSON.parse(art.contentJson!) as { status: string | null; reason: string; expectedHeadSha: string };
}

// Direct collection: acceptance.

test("NOT-381: verified receipt copies screenshots to issue storage, persists blob refs, removes the worktree dir", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({
    [`${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`]: "desktop-bytes",
    [`${VISUAL_QA_DIR_NAME}/mobile-390x800.png`]: "mobile-bytes",
    "feature.txt": "implemented",
  });
  try {
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: verifiedConclusion(HEAD_A),
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "receipt");
    assert.equal((result as { status: string }).status, "verified");

    const content = receiptContent(issueId);
    assert.equal(content.status, "verified");
    assert.equal(content.headSha, HEAD_A);
    assert.equal(content.screenshots.length, 2);
    for (const ref of content.screenshots) {
      assert.ok(fs.existsSync(ref.blobPath), `blob must exist: ${ref.blobPath}`);
      assert.ok(ref.blobPath.includes(issueId), "blob is namespaced to the issue");
      assert.ok(ref.sizeBytes > 0);
      assert.match(ref.sha256, /^[0-9a-f]{64}$/);
    }
    assert.equal(fs.readFileSync(content.screenshots[0]!.blobPath, "utf8"), "desktop-bytes");
    assert.equal(fs.readFileSync(content.screenshots[1]!.blobPath, "utf8"), "mobile-bytes");

    // The transient directory is gone; the rest of the worktree is untouched.
    assert.equal(fs.existsSync(path.join(dir, VISUAL_QA_DIR_NAME)), false);
    assert.equal(fs.readFileSync(path.join(dir, "feature.txt"), "utf8"), "implemented");

    // The reviewer read path surfaces the same receipt.
    const latest = readLatestVisualQa(issueId);
    assert.ok(latest && latest.kind === "receipt");
    assert.equal(latest.content.headSha, HEAD_A);

    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_REJECTED_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NOT-381: no Visual QA line collects nothing and persists nothing", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({});
  try {
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: "Implemented the widget, no screenshots.",
      expectedHeadSha: HEAD_A,
    });
    assert.deepEqual(result, { kind: "none" });
    assert.equal(listArtifactsForIssue(issueId).length, 0);
    assert.equal(readLatestVisualQa(issueId), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Direct collection: every rejection fails loudly.

test("NOT-381: SHA mismatch rejects loudly and keeps the files for inspection", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({ [`${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`]: "x" });
  try {
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: verifiedConclusion(HEAD_B),
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "rejected");
    assert.match((result as { reason: string }).reason, /bound to bbbbbbbb but the developer handoff is aaaaaaaa/);
    const rejected = rejectedContent(issueId);
    assert.equal(rejected.status, "verified");
    assert.match(rejected.reason, /bound to bbbbbbbb but the developer handoff is aaaaaaaa/);
    assert.equal(rejected.expectedHeadSha, HEAD_A);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND), null);
    // Rejected files stay put for inspection (the dir is git-excluded upstream).
    assert.equal(fs.existsSync(path.join(dir, VISUAL_QA_DIR_NAME, "desktop-1440x900.png")), true);
    const latest = readLatestVisualQa(issueId);
    assert.ok(latest && latest.kind === "rejected");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NOT-381: missing screenshot file rejects loudly", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({ [`${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`]: "x" });
  try {
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: verifiedConclusion(HEAD_A),
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "rejected");
    assert.match((result as { reason: string }).reason, /screenshot is missing/);
    assert.match((result as { reason: string }).reason, /mobile-390x800\.png/);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// NOT-1822: a remote Runner attempt's screenshots stay on the node — only the
// fenced temp git ref returns, and `.agent-dealer-visual-qa/` is git-excluded,
// so a verified receipt naming PNGs that never reach Dealer degrades to an
// explicit `unavailable` receipt (never a rejection blaming the worker, never
// a silent pass). The opts ride a variable so this compiles against the
// pre-fix signature and fails on the assertion, not the type checker.
test("NOT-1822: remote attempt verified receipt with locally-absent screenshots degrades to unavailable", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({ "feature.txt": "implemented" });
  try {
    const opts = {
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: verifiedConclusion(HEAD_A),
      expectedHeadSha: HEAD_A,
      remoteAttempt: true,
    };
    const result = collectDeveloperVisualQa(opts);
    assert.equal(result.kind, "receipt");
    assert.equal((result as { status: string }).status, "unavailable");
    const content = receiptContent(issueId);
    assert.equal(content.status, "unavailable");
    assert.equal(content.headSha, HEAD_A);
    assert.deepEqual(content.screenshots, []);
    assert.match(content.capability ?? "", /remote Runner attempt/);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_REJECTED_KIND), null);
    const latest = readLatestVisualQa(issueId);
    assert.ok(latest && latest.kind === "receipt" && latest.content.status === "unavailable");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NOT-1822: remote attempt verified receipt with screenshots present still verifies", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({
    [`${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`]: "desktop-bytes",
    [`${VISUAL_QA_DIR_NAME}/mobile-390x800.png`]: "mobile-bytes",
  });
  try {
    const opts = {
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: verifiedConclusion(HEAD_A),
      expectedHeadSha: HEAD_A,
      remoteAttempt: true,
    };
    const result = collectDeveloperVisualQa(opts);
    assert.equal(result.kind, "receipt");
    assert.equal((result as { status: string }).status, "verified");
    const content = receiptContent(issueId);
    assert.equal(content.status, "verified");
    assert.equal(content.screenshots.length, 2);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_REJECTED_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NOT-381: screenshot symlink rejects loudly", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({
    [`${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`]: "x",
    "real.png": "x",
  });
  fs.symlinkSync(path.join(dir, "real.png"), path.join(dir, VISUAL_QA_DIR_NAME, "mobile-390x800.png"));
  try {
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: verifiedConclusion(HEAD_A),
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "rejected");
    assert.match((result as { reason: string }).reason, /is a symlink, refusing/);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NOT-381: symlinked artifact directory rejects loudly and stores no blobs", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({ "keep.txt": "x" });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visqa-out-"));
  try {
    fs.writeFileSync(path.join(outside, "desktop-1440x900.png"), "outside-bytes");
    fs.writeFileSync(path.join(outside, "mobile-390x800.png"), "outside-bytes");
    fs.symlinkSync(outside, path.join(dir, VISUAL_QA_DIR_NAME));
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: verifiedConclusion(HEAD_A),
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "rejected");
    assert.match((result as { reason: string }).reason, /visual-artifact directory is a symlink, refusing/);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("NOT-381: symlinked subdirectory rejects loudly and stores no blobs", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({ [`${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`]: "x" });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visqa-out-"));
  try {
    fs.writeFileSync(path.join(outside, "mobile-390x800.png"), "outside-bytes");
    fs.symlinkSync(outside, path.join(dir, VISUAL_QA_DIR_NAME, "sub"));
    const conclusion = verifiedConclusion(HEAD_A).replace(
      `${VISUAL_QA_DIR_NAME}/mobile-390x800.png`,
      `${VISUAL_QA_DIR_NAME}/sub/mobile-390x800.png`
    );
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion,
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "rejected");
    assert.match((result as { reason: string }).reason, /traverses a symlink, refusing/);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("NOT-381: screenshot path traversal rejects loudly", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({ "evil.png": "x", [`${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`]: "x" });
  try {
    const conclusion = verifiedConclusion(HEAD_A).replace(
      `${VISUAL_QA_DIR_NAME}/mobile-390x800.png`,
      "../evil.png"
    );
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion,
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "rejected");
    assert.match((result as { reason: string }).reason, /escapes the visual-artifact directory/);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NOT-381: missing required verified fields reject loudly", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({});
  try {
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: `Visual QA: verified\nhead: ${HEAD_A}\napp: real\n`,
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "rejected");
    assert.match((result as { reason: string }).reason, /scenario\/path/);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NOT-381: unknown status rejects loudly", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({});
  try {
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: "Done.\n\nVisual QA: done\n",
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "rejected");
    assert.match((result as { reason: string }).reason, /unknown Visual QA status/);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Direct collection: unavailable / not_required states.

test("NOT-381: unavailable persists the concrete failed capability with no screenshot artifacts", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({});
  try {
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: `Tried the probe.\n\nVisual QA: unavailable\nhead: ${HEAD_A}\ncapability: browser launch: chromium binary not found\n`,
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "receipt");
    assert.equal((result as { status: string }).status, "unavailable");
    const content = receiptContent(issueId);
    assert.equal(content.status, "unavailable");
    assert.equal(content.capability, "browser launch: chromium binary not found");
    assert.deepEqual(content.screenshots, []);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_REJECTED_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NOT-381: unavailable without a capability rejects loudly (never normalized into a pass)", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({});
  try {
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: "Visual QA: not run\n",
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "rejected");
    assert.match((result as { reason: string }).reason, /names no failed capability/);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NOT-381: not_required persists with no screenshot artifacts even when the worker names files", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({ [`${VISUAL_QA_DIR_NAME}/stray.png`]: "x" });
  try {
    const result = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: `No UI changed.\n\nVisual QA: not_required\nscreenshots: ${VISUAL_QA_DIR_NAME}/stray.png\n`,
      expectedHeadSha: HEAD_A,
    });
    assert.equal(result.kind, "receipt");
    assert.equal((result as { status: string }).status, "not_required");
    const content = receiptContent(issueId);
    assert.deepEqual(content.screenshots, []);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_REJECTED_KIND), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("NOT-381: readLatestVisualQa prefers the newest record across kinds (tie prefers the rejection)", () => {
  const { issueId, sessionId } = freshIds();
  const dir = writeWorktree({});
  try {
    // Receipt first, then a newer rejection for a later attempt.
    collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: "Visual QA: not_required\n",
      expectedHeadSha: HEAD_A,
    });
    const first = readLatestVisualQa(issueId);
    assert.ok(first && first.kind === "receipt");
    collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dir,
      conclusion: `Visual QA: verified\nhead: ${HEAD_B}\napp: real\nscenario: x\nviewports: 1440x900\ncommands: y\nscreenshots: ${VISUAL_QA_DIR_NAME}/a.png\n`,
      expectedHeadSha: HEAD_A,
    });
    const second = readLatestVisualQa(issueId);
    assert.ok(second && second.kind === "rejected");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Developer-to-reviewer integration: the exact branch's real head, desktop +
// mobile screenshots, a validated receipt bound to the published PR head, a
// clean worktree (no committed screenshots), and the receipt in the reviewer
// input.

let repo: string;
let remote: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visqa-repo-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");

  remote = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visqa-remote-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
});

after(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(remote, { recursive: true, force: true });
});


async function makeIssue(): Promise<string> {
  const dev = createAgent({ name: `dev-${Math.random()}`, runtime: "claude_code", deckId: TEST_DECK_ID });
  const rev = createAgent({ name: `rev-${Math.random()}`, runtime: "claude_code", deckId: TEST_DECK_ID });
  return createIssue({
    title: "Add widget",
    description: "Build the widget.",
    acceptanceCriteria: "Widget renders at 1440x900 and 390x800 in a browser.",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
  }).id;
}

async function pump(max = 20): Promise<void> {
  for (let i = 0; i < max; i++) {
    const started = await runCoordinatorTick({ leaseOwner: "pump" });
    await drainCoordinator();
    if (started === 0) return;
  }
}

function fakeGithub(): GithubFn {
  const prsByBranch = new Map<string, { number: number; url: string; base: string }>();
  const branchByNumber = new Map<number, string>();
  let nextNumber = 100;
  const remoteHead = (branch: string) => git(remote, "rev-parse", branch);
  const adapter: GithubFn = {
    async viewPr({ branch, number }) {
      const resolved = branch ?? (number != null ? branchByNumber.get(number) : undefined);
      if (!resolved) return null;
      const pr = prsByBranch.get(resolved);
      if (!pr) return null;
      if (number != null && number !== pr.number) return null;
      return { number: pr.number, url: pr.url, baseRefName: pr.base, headRefName: resolved, headRefOid: remoteHead(resolved), isDraft: true };
    },
    async createDraftPr({ base, head }) {
      if (!head) throw new Error("fakeGithub.createDraftPr requires an explicit --head");
      const number = nextNumber++;
      const url = `https://github.com/o/r/pull/${number}`;
      prsByBranch.set(head, { number, url, base });
      branchByNumber.set(number, head);
      return { ok: true, number, url };
    },
    async checksSnapshot() {
      return "success";
    },
    async publishReview() {
      return { ok: true, event: "APPROVE" as const, usedCommentFallback: false };
    },
  };
  return adapter;
}

/** The worker implements, captures desktop + mobile at the final HEAD, and
 * closes with a structured receipt naming that exact SHA. */
const developerSpawnInputs: Array<{ prompt: string; requires?: string[] }> = [];
const visualSpawn: SpawnFn = async (input) => {
  developerSpawnInputs.push({ prompt: input.prompt, requires: input.requires });
  fs.writeFileSync(path.join(input.cwd, "feature.txt"), "implemented\n");
  git(input.cwd, "add", ".");
  git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "implement");
  const head = git(input.cwd, "rev-parse", "HEAD");
  const visualDir = path.join(input.cwd, VISUAL_QA_DIR_NAME);
  fs.mkdirSync(visualDir, { recursive: true });
  fs.writeFileSync(path.join(visualDir, "desktop-1440x900.png"), "desktop-bytes");
  fs.writeFileSync(path.join(visualDir, "mobile-390x800.png"), "mobile-bytes");
  const transcript = [
    `Implemented the widget with real-app visual verification.`,
    ``,
    `Visual QA: verified`,
    `head: ${head}`,
    `app: real (no mocks)`,
    `scenario: /widgets/new — fill the form and submit`,
    `viewports: 1440x900, 390x800`,
    `commands: npm run dev:api & npm run dev:web -- --port 4321; capture via chromium headless screenshot`,
    `screenshots: ${VISUAL_QA_DIR_NAME}/desktop-1440x900.png, ${VISUAL_QA_DIR_NAME}/mobile-390x800.png`,
    ``,
  ].join("\n");
  return { exitCode: 0, transcript, logPath: "/dev/null", timedOut: false };
};

function shasFromPrompt(prompt: string): { baseSha: string; headSha: string } {
  const baseSha = prompt.match(/"baseSha" to exactly "([0-9a-f]+)"/)?.[1];
  const headSha = prompt.match(/"headSha" to exactly "([0-9a-f]+)"/)?.[1];
  if (!baseSha || !headSha) throw new Error("could not extract SHAs from reviewer prompt");
  return { baseSha, headSha };
}

test("NOT-381: developer screenshots hand off a validated receipt bound to the PR head into the reviewer input", async () => {
  // NOT-1822: a browser provider is offered here, so the UI developer payload
  // must request the node browser and its prompt must name the six tools.
  const savedBrowserProvider = process.env.AGENT_DEALER_BROWSER_PROVIDER;
  process.env.AGENT_DEALER_BROWSER_PROVIDER = "1";
  developerSpawnInputs.length = 0;
  const stagedPngContents: string[] = [];
  try {
      const issueId = await makeIssue();
    const reviewerPrompts: string[] = [];
    const approvingSpawn: ReviewerSpawnFn = async (input) => {
      reviewerPrompts.push(input.prompt);
      // NOT-1822/1087: the receipt PNGs must already be staged read-only inside
      // this reviewer worktree by the time the reviewer session starts.
      const stagedDir = path.join(input.cwd, ".agent-dealer-visual", "developer-screenshots");
      if (fs.existsSync(stagedDir)) {
        for (const name of fs.readdirSync(stagedDir)) {
          stagedPngContents.push(fs.readFileSync(path.join(stagedDir, name), "utf8"));
        }
      }
      const { baseSha, headSha } = shasFromPrompt(input.prompt);
      const body = {
        verdict: "approved",
        baseSha,
        headSha,
        acceptanceCriteriaAssessment: "Met.",
        evidenceAssessment: "Visual receipt bound to this head; code reviewed.",
        findings: [],
        risks: [],
      };
      return { exitCode: 0, transcript: `Review done.\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\`\n`, logPath: "/dev/null", timedOut: false };
    };
    // One shared in-memory PR store across both handlers — the reviewer looks
    // the PR up by number, so a second store would miss.
    const github = fakeGithub();
    registerEffectHandler("developer", (ctx) =>
      runDeveloperEffect(ctx, { spawn: visualSpawn, github })
    );
    registerEffectHandler("reviewer", (ctx) =>
      runReviewerEffect(ctx, { spawn: approvingSpawn, github })
    );
    startWorkflow(issueId);
    await pump(1);

    // Developer handed off cleanly at the published PR head.
    const afterDev = getIssue(issueId)!;
    assert.equal(afterDev.status, "reviewing");
    assert.ok(afterDev.headSha);
    const prHead = afterDev.headSha!;
    assert.ok(afterDev.prNumber);

    // The receipt names the exact PR head and both screenshot blob references
    // exist in Dealer storage.
    const content = receiptContent(issueId);
    assert.equal(content.status, "verified");
    assert.equal(content.headSha, prHead);
    assert.equal(content.screenshots.length, 2);
    const blobBytes = content.screenshots.map((s) => {
      assert.ok(fs.existsSync(s.blobPath), `blob must exist: ${s.blobPath}`);
      return fs.readFileSync(s.blobPath, "utf8");
    });
    assert.deepEqual(blobBytes.sort(), ["desktop-bytes", "mobile-bytes"]);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_REJECTED_KIND), null);

    // Clean worktree state: screenshots were never committed — the pushed branch
    // tree carries no visual-artifact directory.
    const branch = `issue-${issueId}`;
    const tree = git(repo, "ls-tree", "-r", branch, "--name-only");
    assert.doesNotMatch(tree, new RegExp(VISUAL_QA_DIR_NAME));
    assert.match(tree, /feature\.txt/);
    assert.equal(git(remote, "rev-parse", branch), prHead);

    await pump(1);
    assert.equal(reviewerPrompts.length, 1, "reviewer ran exactly once");
    const reviewerPrompt = reviewerPrompts[0]!;
    assert.match(reviewerPrompt, /## Visual QA \(developer receipt — SHA-bound to this head\)/);
    assert.ok(reviewerPrompt.includes(prHead), "reviewer input names the exact PR head");
    assert.match(reviewerPrompt, /desktop-1440x900\.png/);
    assert.match(reviewerPrompt, /mobile-390x800\.png/);
    assert.match(reviewerPrompt, /real \(no mocks\)/);
    assert.match(reviewerPrompt, /1440x900, 390x800/);

    // NOT-1822: the UI developer payload requested the node browser and its
    // prompt prescribed the six browser tools (no shell-launch probe).
    assert.equal(developerSpawnInputs.length, 1, "developer ran exactly once");
    assert.deepEqual(developerSpawnInputs[0]!.requires, ["tool:browser"]);
    for (const tool of [
      "browser_navigate",
      "browser_resize",
      "browser_wait_for",
      "browser_take_screenshot",
      "browser_snapshot",
      "browser_close",
    ]) {
      assert.ok(developerSpawnInputs[0]!.prompt.includes(tool), `developer prompt names ${tool}`);
    }
    assert.doesNotMatch(developerSpawnInputs[0]!.prompt, /chromium --headless/);

    // NOT-1822/1087: both receipt PNGs reached reviewer staging in the
    // reviewer's own worktree before its session started.
    assert.deepEqual([...stagedPngContents].sort(), ["desktop-bytes", "mobile-bytes"]);
  } finally {
    if (savedBrowserProvider === undefined) delete process.env.AGENT_DEALER_BROWSER_PROVIDER;
    else process.env.AGENT_DEALER_BROWSER_PROVIDER = savedBrowserProvider;
  }
});

// NOT-1847: end-to-end through the Runner client with a remote worktree.
// The fake node works in its OWN clone, captures screenshots there after
// its final code commit, and returns them on the fenced temp git ref as
// one transport commit containing only `.agent-dealer-visual-qa/` PNGs
// (the receipt names the code HEAD beneath it). The coordinator strips
// that transport commit at import — the pushed PR head is the code HEAD,
// its tree carries no visual path — and the extracted PNGs flow through
// the ordinary verified collection into reviewer staging.
test("NOT-1847: remote Runner attempt returns screenshots on the temp ref transport commit into reviewer staging", async () => {
  const savedBrowserProvider = process.env.AGENT_DEALER_BROWSER_PROVIDER;
  process.env.AGENT_DEALER_BROWSER_PROVIDER = "1";
  const submittedJobs: Array<{ prompt: string; requires?: string[] }> = [];
  const nodeDirs: string[] = [];
  try {
    const client: RunnerJobClient = {
      async submit(job) {
        submittedJobs.push({ prompt: job.prompt, requires: job.requires });
        const nodeDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visqa-node-"));
        nodeDirs.push(nodeDir);
        execFileSync("git", ["clone", "-q", remote, nodeDir]);
        git(nodeDir, "config", "user.email", "agent@test");
        git(nodeDir, "config", "user.name", "Agent");
        if (job.baseSha) git(nodeDir, "checkout", "-q", job.baseSha);
        fs.writeFileSync(path.join(nodeDir, "feature.txt"), "implemented\n");
        git(nodeDir, "add", ".");
        git(nodeDir, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "implement");
        const headSha = git(nodeDir, "rev-parse", "HEAD");
        // The builder really captured both PNGs — on the node, at the code HEAD.
        const visualDir = path.join(nodeDir, VISUAL_QA_DIR_NAME);
        fs.mkdirSync(visualDir, { recursive: true });
        fs.writeFileSync(path.join(visualDir, "desktop-1440x900.png"), "desktop-bytes");
        fs.writeFileSync(path.join(visualDir, "mobile-390x800.png"), "mobile-bytes");
        // NOT-1847 transport: one commit on top carrying ONLY the PNGs, so
        // the fenced temp ref (the channel that returns) carries them. The
        // receipt names the code HEAD beneath it; the coordinator strips
        // this commit before push.
        git(nodeDir, "add", "-f", `${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`, `${VISUAL_QA_DIR_NAME}/mobile-390x800.png`);
        git(nodeDir, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "visual QA transport");
        const transportHeadSha = git(nodeDir, "rev-parse", "HEAD");
        // The only return channel: committed HEAD to the fenced temp ref.
        git(nodeDir, "push", "-q", "origin", `HEAD:${job.ref}`);
        const transcript = [
          `Implemented the widget with real-app visual verification.`,
          ``,
          `Visual QA: verified`,
          `head: ${headSha}`,
          `app: real (no mocks)`,
          `scenario: /widgets/new — fill the form and submit`,
          `viewports: 1440x900, 390x800`,
          `commands: npm run dev; capture via browser_take_screenshot`,
          `screenshots: ${VISUAL_QA_DIR_NAME}/desktop-1440x900.png, ${VISUAL_QA_DIR_NAME}/mobile-390x800.png`,
          ``,
        ].join("\n");
        const view: RunnerJobView = {
          jobId: job.jobId,
          status: "succeeded",
          cursor: 1,
          events: [{ seq: 1, chunk: transcript }],
          queuedAtRunner: null,
          result: { ref: job.ref, headSha: transportHeadSha, baseSha: job.baseSha, exitCode: 0 },
          error: null,
        };
        return view;
      },
      async get(jobId, cursor) {
        return { jobId, status: "succeeded", cursor, events: [], queuedAtRunner: null, result: null, error: null };
      },
      async cancel() {},
    };
    const remoteSpawn = createRemoteSpawn(client, { pollIntervalMs: 5 });
    const reviewerPrompts: string[] = [];
    const stagedPngContents: string[] = [];
    const approvingSpawn: ReviewerSpawnFn = async (input) => {
      reviewerPrompts.push(input.prompt);
      const stagedDir = path.join(input.cwd, ".agent-dealer-visual", "developer-screenshots");
      if (fs.existsSync(stagedDir)) {
        for (const name of fs.readdirSync(stagedDir)) {
          stagedPngContents.push(fs.readFileSync(path.join(stagedDir, name), "utf8"));
        }
      }
      const { baseSha, headSha } = shasFromPrompt(input.prompt);
      const body = {
        verdict: "approved",
        baseSha,
        headSha,
        acceptanceCriteriaAssessment: "Met.",
        evidenceAssessment: "Remote visual receipt verified via transport commit; code reviewed.",
        findings: [],
        risks: [],
      };
      return { exitCode: 0, transcript: `Review done.\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\`\n`, logPath: "/dev/null", timedOut: false };
    };
    const github = fakeGithub();
    registerEffectHandler("developer", (ctx) =>
      runDeveloperEffect(ctx, { spawn: remoteSpawn as SpawnFn, github })
    );
    registerEffectHandler("reviewer", (ctx) =>
      runReviewerEffect(ctx, { spawn: approvingSpawn, github })
    );
    const issueId = await makeIssue();
    startWorkflow(issueId);
    await pump(1);

    // The Runner job carried the browser request and the six-tool prompt.
    assert.equal(submittedJobs.length, 1, "exactly one Runner submit");
    assert.deepEqual(submittedJobs[0]!.requires, ["tool:browser"]);
    for (const tool of [
      "browser_navigate",
      "browser_resize",
      "browser_wait_for",
      "browser_take_screenshot",
      "browser_snapshot",
      "browser_close",
    ]) {
      assert.ok(submittedJobs[0]!.prompt.includes(tool), `developer prompt names ${tool}`);
    }

    // The handoff completed through temp-ref import — no stuck job.
    const afterDev = getIssue(issueId)!;
    assert.equal(afterDev.status, "reviewing");
    assert.ok(afterDev.headSha);
    const prHead = afterDev.headSha!;

    // The PNGs exist on the node in its own checkout (never Dealer's).
    assert.equal(nodeDirs.length, 1);
    assert.ok(
      fs.existsSync(path.join(nodeDirs[0]!, VISUAL_QA_DIR_NAME, "desktop-1440x900.png")),
      "node captured the desktop PNG"
    );

    // …and the coordinator stripped the transport commit: the pushed head
    // is the receipt's code HEAD and its tree carries no visual path.
    const branch = `issue-${issueId}`;
    assert.doesNotMatch(git(repo, "ls-tree", "-r", branch, "--name-only"), new RegExp(VISUAL_QA_DIR_NAME));
    assert.equal(git(remote, "rev-parse", branch), prHead);

    // The persisted receipt is verified, bound to the pushed code head,
    // with both blobs in Dealer storage at the captured bytes.
    const content = receiptContent(issueId);
    assert.equal(content.status, "verified");
    assert.equal(content.headSha, prHead);
    assert.equal(content.screenshots.length, 2);
    assert.deepEqual(
      content.screenshots.map((s) => fs.readFileSync(s.blobPath, "utf8")).sort(),
      ["desktop-bytes", "mobile-bytes"]
    );
    assert.equal(content.capability, null);
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_REJECTED_KIND), null);

    await pump(1);
    assert.equal(reviewerPrompts.length, 1, "reviewer ran exactly once");
    const reviewerPrompt = reviewerPrompts[0]!;
    assert.match(reviewerPrompt, /## Visual QA \(developer receipt — SHA-bound to this head\)/);
    assert.doesNotMatch(reviewerPrompt, /Visual QA: unavailable/);
    assert.doesNotMatch(reviewerPrompt, /UNAVAILABLE — not verified/);
    assert.deepEqual([...stagedPngContents].sort(), ["desktop-bytes", "mobile-bytes"]);
  } finally {
    if (savedBrowserProvider === undefined) delete process.env.AGENT_DEALER_BROWSER_PROVIDER;
    else process.env.AGENT_DEALER_BROWSER_PROVIDER = savedBrowserProvider;
    for (const d of nodeDirs) fs.rmSync(d, { recursive: true, force: true });
  }
});

// NOT-1847/AC2: files that DID return from a remote attempt go through the
// same checks as local files — a symlink, an empty file, a path escaping
// the visual dir, or a mismatched head SHA rejects loudly (the remote
// degrade-to-unavailable is only for a named PNG that did not come back).
test("NOT-1847: returned remote files reject exactly as local on symlink, empty, escape, and SHA mismatch", () => {
  const cases: Array<{
    name: string;
    setup: (dir: string) => void;
    conclusion: string;
    reason: RegExp;
  }> = [
    {
      name: "symlink",
      setup: (dir) => {
        fs.writeFileSync(path.join(dir, "real.png"), "x");
        fs.mkdirSync(path.join(dir, VISUAL_QA_DIR_NAME), { recursive: true });
        fs.writeFileSync(path.join(dir, VISUAL_QA_DIR_NAME, "desktop-1440x900.png"), "x");
        fs.symlinkSync(path.join(dir, "real.png"), path.join(dir, VISUAL_QA_DIR_NAME, "mobile-390x800.png"));
      },
      conclusion: verifiedConclusion(HEAD_A),
      reason: /is a symlink, refusing/,
    },
    {
      name: "empty",
      setup: (dir) => {
        fs.mkdirSync(path.join(dir, VISUAL_QA_DIR_NAME), { recursive: true });
        fs.writeFileSync(path.join(dir, VISUAL_QA_DIR_NAME, "desktop-1440x900.png"), "x");
        fs.writeFileSync(path.join(dir, VISUAL_QA_DIR_NAME, "mobile-390x800.png"), "");
      },
      conclusion: verifiedConclusion(HEAD_A),
      reason: /is empty/,
    },
    {
      name: "escape",
      setup: (dir) => {
        fs.mkdirSync(path.join(dir, VISUAL_QA_DIR_NAME), { recursive: true });
        fs.writeFileSync(path.join(dir, VISUAL_QA_DIR_NAME, "desktop-1440x900.png"), "x");
        fs.writeFileSync(path.join(dir, "evil.png"), "x");
      },
      conclusion: verifiedConclusion(HEAD_A).replace(
        `${VISUAL_QA_DIR_NAME}/mobile-390x800.png`,
        "../evil.png"
      ),
      reason: /escapes the visual-artifact directory/,
    },
    {
      name: "sha mismatch",
      setup: (dir) => {
        fs.mkdirSync(path.join(dir, VISUAL_QA_DIR_NAME), { recursive: true });
        fs.writeFileSync(path.join(dir, VISUAL_QA_DIR_NAME, "desktop-1440x900.png"), "x");
        fs.writeFileSync(path.join(dir, VISUAL_QA_DIR_NAME, "mobile-390x800.png"), "x");
      },
      conclusion: verifiedConclusion(HEAD_B),
      reason: /bound to bbbbbbbb but the developer handoff is aaaaaaaa/,
    },
  ];
  for (const c of cases) {
    const { issueId, sessionId } = freshIds();
    const dir = writeWorktree({});
    try {
      c.setup(dir);
      const opts = {
        issueId,
        sessionId,
        worktreePath: dir,
        conclusion: c.conclusion,
        expectedHeadSha: HEAD_A,
        remoteAttempt: true,
      };
      const result = collectDeveloperVisualQa(opts);
      assert.equal(result.kind, "rejected", c.name);
      assert.match((result as { reason: string }).reason, c.reason, c.name);
      assert.equal(latestIssueArtifact(issueId, VISUAL_QA_RECEIPT_KIND), null, c.name);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// NOT-1847/AC1 (real job path): a developer attempt through the REAL
// agent-runner dispatcher + worker (the standalone in-process client —
// production `createLocalRunnerJobClient` + `developerSpawnDispatcher`),
// whose worker runs in its own scratch checkout, separate from Dealer's
// worktree. The stub `claude` CLI commits code, captures PNGs at the code
// HEAD, transport-commits only the PNGs, and names the code HEAD in a
// verified receipt. The PNGs must travel the temp-ref channel: stripped
// at import, extracted, validated, blob-stored with matching SHA-256,
// and staged for the reviewer — with no visual path in the pushed head.
test("NOT-1847: real agent-runner standalone attempt returns screenshots to reviewer staging", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visqa-realrunner-"));
  const stubBinDir = path.join(scratch, "stub-bin");
  const recordFile = path.join(scratch, "stub-invocations.ndjson");
  // The fixture browser MCP server records every tools/call it serves
  // here, so the test can prove the launched builder session listed
  // AND invoked the browser tools (not merely that a stub CLI wrote
  // screenshot-shaped bytes and claimed a verified receipt).
  const browserRecordFile = path.join(scratch, "browser-invocations.ndjson");
  fs.mkdirSync(stubBinDir, { recursive: true });
  const DESKTOP_BYTES = "desktop-png-bytes-NOT1847";
  const MOBILE_BYTES = "mobile-png-bytes-NOT1847";
  const stubScript = [
    "#!/usr/bin/env node",
    '"use strict";',
    'const fs = require("node:fs");',
    'const { execFileSync, spawn } = require("node:child_process");',
    `const RECORD_FILE = ${JSON.stringify(recordFile)};`,
    'const argv = process.argv.slice(2);',
    'function git(args) { return execFileSync("git", args, { encoding: "utf8" }).trim(); }',
    // The launched session's browser attach, exercised the way a real
    // Claude Code session consumes it: the worker's --mcp-config names
    // the node-local `browser` server; the session spawns it, lists
    // its tools, and invokes them. Screenshot bytes written below are
    // the browser_take_screenshot results, so a session with no
    // browser tools cannot produce the receipt this stub claims.
    "async function browserSession(mcpConfig) {",
    "  const entry = mcpConfig?.mcpServers?.browser;",
    '  if (!entry?.command) throw new Error("launched session has no browser MCP server in its --mcp-config");',
    '  const child = spawn(entry.command, entry.args ?? [], { stdio: ["pipe", "pipe", "pipe"] });',
    '  let buffer = ""; const pending = new Map();',
    '  child.stdout.setEncoding("utf8");',
    "  child.stdout.on(\"data\", (d) => { buffer += d; let i; while ((i = buffer.indexOf(\"\\n\")) >= 0) { const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1); if (!line) continue; const msg = JSON.parse(line); const pendingResolve = pending.get(msg.id); if (pendingResolve) { pending.delete(msg.id); pendingResolve(msg); } } });",
    "  let nextId = 1;",
    "  const rpc = (method, params) => new Promise((resolve, reject) => { const id = nextId++; pending.set(id, resolve); const timer = setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(\"browser MCP rpc timeout: \" + method)); } }, 10000); timer.unref?.(); child.stdin.write(JSON.stringify({ jsonrpc: \"2.0\", id, method, params }) + \"\\n\"); });",
    '  const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");',
    "  try {",
    '    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture-claude", version: "0" } });',
    '    notify("notifications/initialized", {});',
    '    const list = await rpc("tools/list", {});',
    "    const tools = (list.result?.tools ?? []).map((t) => t.name);",
    "    const calls = [];",
    '    const call = async (name, args) => { const r = await rpc("tools/call", { name, arguments: args }); const text = (r.result?.content ?? []).map((c) => c.text ?? "").join(""); calls.push({ name, args, resultBytes: Buffer.byteLength(text) }); return text; };',
    '    await call("browser_navigate", { url: "http://127.0.0.1:5173/widgets/new" });',
    '    const desktop = await call("browser_take_screenshot", { file: "desktop-1440x900.png" });',
    '    const mobile = await call("browser_take_screenshot", { file: "mobile-390x800.png" });',
    '    return { tools, calls, shots: { "desktop-1440x900.png": desktop, "mobile-390x800.png": mobile } };',
    "  } finally { try { child.stdin.end(); } catch {} try { child.kill(); } catch {} }",
    "}",
    "async function main() {",
    '  if (argv[0] === "auth" && argv[1] === "status") process.exit(0);',
    '  let prompt = "";',
    '  await new Promise((res) => { process.stdin.on("data", (d) => { prompt += d; }); process.stdin.on("end", res); process.stdin.resume(); });',
    '  const mcpConfigArg = argv.find((a) => a.startsWith("--mcp-config="));',
    "  let mcpConfig = null;",
    '  if (mcpConfigArg) { const p = mcpConfigArg.slice("--mcp-config=".length); mcpConfig = JSON.parse(p.startsWith("{") ? p : fs.readFileSync(p, "utf8")); }',
    "  const recordBase = { cwd: process.cwd(), promptHasTransport: prompt.includes(\"transport commit\"), argv, mcpServerNames: Object.keys(mcpConfig?.mcpServers ?? {}), browserCommand: mcpConfig?.mcpServers?.browser?.command ?? null };",
    '  if (!argv.join(" ").includes("acceptEdits")) { fs.appendFileSync(RECORD_FILE, JSON.stringify(recordBase) + "\\n"); return 0; }',
    '  fs.writeFileSync("feature.txt", "implemented\\n"); git(["add", "."]);',
    '  git(["-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "commit", "-q", "-m", "fixture implement"]);',
    '  const codeHead = git(["rev-parse", "HEAD"]);',
    "  const session = await browserSession(mcpConfig);",
    '  fs.mkdirSync(".agent-dealer-visual-qa", { recursive: true });',
    '  fs.writeFileSync(".agent-dealer-visual-qa/desktop-1440x900.png", session.shots["desktop-1440x900.png"]);',
    '  fs.writeFileSync(".agent-dealer-visual-qa/mobile-390x800.png", session.shots["mobile-390x800.png"]);',
    '  git(["add", "-f", ".agent-dealer-visual-qa/desktop-1440x900.png", ".agent-dealer-visual-qa/mobile-390x800.png"]);',
    '  git(["-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "commit", "-q", "-m", "visual QA transport"]);',
    '  fs.appendFileSync(RECORD_FILE, JSON.stringify({ ...recordBase, browserToolsListed: session.tools, browserCalls: session.calls }) + "\\n");',
    '  const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    '  say({ type: "system", subtype: "init", session_id: "not1847-fixture" });',
    "  const receipt = [\"Implemented the widget with real-app visual verification.\", \"\", \"Visual QA: verified\", \"head: \" + codeHead, \"app: real (no mocks)\", \"scenario: /widgets/new - fill the form and submit\", \"viewports: 1440x900, 390x800\", \"commands: npm run dev; capture via browser_take_screenshot\", \"screenshots: .agent-dealer-visual-qa/desktop-1440x900.png, .agent-dealer-visual-qa/mobile-390x800.png\", \"\"].join(\"\\n\");",
    '  say({ type: "assistant", message: { content: [{ type: "text", text: receipt }] }, session_id: "not1847-fixture" });',
    '  say({ type: "result", subtype: "success", result: receipt, session_id: "not1847-fixture" });',
    "  return 0; }",
    'main().then((c) => process.exit(c), (e) => { process.stderr.write(String((e && e.stack) || e) + "\\n"); process.exit(1); });',
    "",
  ].join("\n");
  fs.writeFileSync(path.join(stubBinDir, "claude"), stubScript, { mode: 0o755 });

  // Fixture Deck: loopback MCP endpoint accepting the worker bind check.
  const deckServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fixture-deck-session" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fixture-deck", version: "0" } } }));
    });
  });
  await new Promise<void>((resolve) => deckServer.listen(0, "127.0.0.1", resolve));
  const deckAddr = deckServer.address();
  assert.ok(deckAddr && typeof deckAddr === "object", "fixture Deck listened on loopback");

  const savedEnv: Record<string, string | undefined> = {};
  for (const k of ["AGENT_DEALER_BROWSER_PROVIDER", "AGENT_DEALER_RUNNER_REMOTE_URL", "AGENT_DEALER_RUNNER_ENABLED"]) {
    savedEnv[k] = process.env[k];
  }
  let client: { close(): Promise<void> } | null = null;
  try {
    process.env.AGENT_DEALER_BROWSER_PROVIDER = "1";
    process.env.AGENT_DEALER_RUNNER_REMOTE_URL = remote;
    delete process.env.AGENT_DEALER_RUNNER_ENABLED;
    setLiveProbeForTests(async () => ({
      status: "unknown",
      accountId: null,
      resetAt: null,
      providerMessage: "not1847 fixture stub",
      observedAt: new Date().toISOString(),
    }));

    // Coordinator managed checkout for github.com/acme/app (origin = fixture bare).
    const managedClone = managedRepoPath("github.com/acme/app" as never);
    if (!fs.existsSync(path.join(managedClone, ".git"))) {
      fs.mkdirSync(path.dirname(managedClone), { recursive: true });
      execFileSync("git", ["clone", "-q", remote, managedClone]);
      git(managedClone, "config", "user.email", "fixture@example.com");
      git(managedClone, "config", "user.name", "Fixture");
    }

    const workspaceSpec: string = "@not-so-fat/agent-runner/workspace";
    const workspaceMod: any = await import(/* @vite-ignore */ workspaceSpec);
    const baseGit = workspaceMod.createSpawnGitRunner();
    // The gated developer job now sends top-level `requires:
    // ["tool:browser"]`, which the real dispatcher honors at submit:
    // a node that does not advertise the browser capability answers
    // `never` and the job is unschedulable. This fixture node is a
    // browser node (the stub CLI below plays the worker), so advertise
    // through Runner's own discovery seam — the worker-MCP-servers
    // file named by RUNNER_WORKER_MCP_SERVERS_FILE, filtered by
    // RUNNER_WORKER_MCP_ALLOWED_NAMES — exactly as a provisioned node
    // presents `browser` in its capability report. The command is a
    // real (fixture) MCP stdio server: it serves initialize /
    // tools/list / tools/call for the six browser tools, records
    // every call, and returns the screenshot bytes above as the
    // browser_take_screenshot results — so the PNGs that reach the
    // reviewer exist only because the launched builder session
    // listed and invoked the browser tools through Runner's attach.
    const browserMcpStub = path.join(stubBinDir, "browser-mcp-stub");
    const browserStubScript = [
      "#!/usr/bin/env node",
      '"use strict";',
      'const fs = require("node:fs");',
      'const { createHash } = require("node:crypto");',
      `const RECORD_FILE = ${JSON.stringify(browserRecordFile)};`,
      `const SCREENSHOTS = { "desktop-1440x900.png": ${JSON.stringify(DESKTOP_BYTES)}, "mobile-390x800.png": ${JSON.stringify(MOBILE_BYTES)} };`,
      'const TOOLS = ["browser_navigate", "browser_resize", "browser_wait_for", "browser_take_screenshot", "browser_snapshot", "browser_close"];',
      "function send(obj) { process.stdout.write(JSON.stringify(obj) + \"\\n\"); }",
      "function handle(msg) {",
      "  const id = msg.id; const method = msg.method; const params = msg.params ?? {};",
      '  if (method === "initialize") { send({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture-browser", version: "0" } } }); return; }',
      '  if (id === undefined || id === null) return;',
      '  if (method === "tools/list") { send({ jsonrpc: "2.0", id, result: { tools: TOOLS.map((name) => ({ name, description: "fixture " + name, inputSchema: { type: "object", properties: {} } })) } }); return; }',
      '  if (method === "tools/call") {',
      "    const name = params.name; const args = params.arguments ?? {};",
      "    let text;",
      '    if (name === "browser_take_screenshot") text = SCREENSHOTS[args.file] ?? "";',
      '    else if (name === "browser_navigate") text = "navigated:" + String(args.url ?? "");',
      '    else text = "ok:" + name;',
      '    try { fs.appendFileSync(RECORD_FILE, JSON.stringify({ tool: name, args, resultSha256: createHash("sha256").update(text).digest("hex"), resultBytes: Buffer.byteLength(text) }) + "\\n"); } catch {}',
      '    send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } }); return; }',
      '  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found: " + method } });',
      "}",
      'let buffer = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => { buffer += chunk; let i; while ((i = buffer.indexOf("\\n")) >= 0) { const line = buffer.slice(0, i).trim(); buffer = buffer.slice(i + 1); if (!line) continue; let msg; try { msg = JSON.parse(line); } catch { continue; } handle(msg); } });',
      "",
    ].join("\n");
    fs.writeFileSync(browserMcpStub, browserStubScript, { mode: 0o755 });
    const browserMcpFile = path.join(scratch, "worker-mcp-servers.json");
    fs.writeFileSync(
      browserMcpFile,
      JSON.stringify({
        browser: {
          command: browserMcpStub,
          tools: {
            edit: [
              "browser_navigate",
              "browser_resize",
              "browser_wait_for",
              "browser_take_screenshot",
              "browser_snapshot",
              "browser_close",
            ],
            readonly: [],
          },
        },
      })
    );
    // NOT-18xx (repair) exclusion phase: the same gated job submitted
    // to a real dispatcher whose only node does NOT advertise the
    // browser capability (no worker-MCP file in its env — a conforming
    // node that simply offers no browser) must be refused at submit
    // naming the missing tool:browser requirement, and no builder CLI
    // may launch. This is Runner's own submit-time eligibility
    // (check 1c) over a real dispatcher enrolment, not a Dealer-side
    // reimplementation of the filter.
    const noBrowserEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: [stubBinDir, path.dirname(process.execPath), "/usr/bin:/bin"].join(path.delimiter),
      HOME: scratch,
      ANTHROPIC_API_KEY: "fixture-anthropic-key",
      AGENT_DEALER_DECK_KEY: "adg_fixture-not1847-deck-key",
    };
    delete noBrowserEnv.AGENT_DEALER_RUNNER_ENABLED;
    delete noBrowserEnv.RUNNER_WORKER_MCP_SERVERS_FILE;
    delete noBrowserEnv.RUNNER_WORKER_MCP_ALLOWED_NAMES;
    delete noBrowserEnv.AGENT_RUNNER_WORKER_MCP_SERVERS_FILE;
    delete noBrowserEnv.AGENT_RUNNER_WORKER_MCP_ALLOWED_NAMES;
    const noBrowserClient = createLocalRunnerJobClient({
      rootDir: path.join(scratch, "runner-local-no-browser"),
      parentEnv: noBrowserEnv,
      deckMcpUrl: `http://127.0.0.1:${(deckAddr as { port: number }).port}`,
      pollMs: 10,
      credentialProvider: async ({ repository, ref, sha, mode }: any) => {
        const canPush = mode === "edit";
        if (canPush && !/^runner\/[^/]+\/[^/]+$/.test(ref)) {
          const err = new Error("edit jobs require a runner/<issue>/<session> branch") as Error & { code?: string };
          err.code = "workspace_push_denied";
          throw err;
        }
        return { repository, ref, sha, canPush, token: "fixture-workspace-token" };
      },
      runGit: ((argv: string[], opts: unknown) =>
        baseGit(["-c", `url.${remote}.insteadOf=https://github.com/acme/app.git`, ...argv], opts)) as never,
    }) as unknown as { submit(job: any): Promise<any>; close(): Promise<void> };
    try {
      const nbIssueId = randomUUID();
      const nbAttemptId = randomUUID();
      const recordsOf = () =>
        (fs.existsSync(recordFile) ? fs.readFileSync(recordFile, "utf8").split("\n").filter(Boolean) : []).map((l) => JSON.parse(l) as any);
      const recordsBefore = recordsOf().length;
      await assert.rejects(
        noBrowserClient.submit({
          version: 1,
          jobId: `dealer:${nbAttemptId}`,
          issueId: nbIssueId,
          attemptId: nbAttemptId,
          role: "developer",
          repo: "github.com/acme/app",
          baseSha: git(remote, "rev-parse", "main"),
          ref: `refs/heads/runner/${nbIssueId}/${nbAttemptId}`,
          realBranch: "main",
          runtime: "claude_code",
          model: null,
          effort: null,
          permissionPolicy: "allow_all",
          deckId: TEST_DECK_ID,
          deckCorrelationId: null,
          jobProfile: "edit",
          prompt: "Implement the widget UI.",
          timeoutMs: 60_000,
          requires: ["tool:browser"],
        }),
        (err: any) => {
          assert.match(
            String(err?.message ?? err),
            /tool:browser/,
            `non-browser node refusal names the missing browser requirement: ${String(err?.message ?? err)}`
          );
          return true;
        },
        "a gated job is refused at submit when no enrolled node advertises tool:browser"
      );
      const newRecords = recordsOf().slice(recordsBefore);
      assert.equal(
        newRecords.some((r) => JSON.stringify(r.argv ?? []).includes("acceptEdits")),
        false,
        "no builder CLI launched for the gated job on the non-browser node"
      );
      assert.equal(fs.existsSync(browserRecordFile), false, "no browser tool was invoked on the non-browser node");
    } finally {
      await noBrowserClient.close().catch(() => undefined);
    }

    const parentEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: [stubBinDir, path.dirname(process.execPath), "/usr/bin:/bin"].join(path.delimiter),
      HOME: scratch,
      ANTHROPIC_API_KEY: "fixture-anthropic-key",
      AGENT_DEALER_DECK_KEY: "adg_fixture-not1847-deck-key",
      RUNNER_WORKER_MCP_SERVERS_FILE: browserMcpFile,
      RUNNER_WORKER_MCP_ALLOWED_NAMES: "browser",
    };
    delete parentEnv.AGENT_DEALER_RUNNER_ENABLED;
    client = createLocalRunnerJobClient({
      rootDir: path.join(scratch, "runner-local"),
      parentEnv,
      deckMcpUrl: `http://127.0.0.1:${(deckAddr as { port: number }).port}`,
      pollMs: 10,
      credentialProvider: async ({ repository, ref, sha, mode }: any) => {
        const canPush = mode === "edit";
        if (canPush && !/^runner\/[^/]+\/[^/]+$/.test(ref)) {
          const err = new Error("edit jobs require a runner/<issue>/<session> branch") as Error & { code?: string };
          err.code = "workspace_push_denied";
          throw err;
        }
        return { repository, ref, sha, canPush, token: "fixture-workspace-token" };
      },
      runGit: ((argv: string[], opts: unknown) =>
        baseGit(["-c", `url.${remote}.insteadOf=https://github.com/acme/app.git`, ...argv], opts)) as never,
    }) as unknown as { close(): Promise<void> };
    setRunnerJobClientForTests(client as never);

    const dev = createAgent({ name: `not1847-dev-${randomUUID()}`, runtime: "claude_code", deckId: TEST_DECK_ID });
    const rev = createAgent({ name: `not1847-rev-${randomUUID()}`, runtime: "claude_code", deckId: TEST_DECK_ID });
    const issueId = createIssue({
      title: "Add widget (real runner visual return)",
      description: "Build the widget UI; it renders in a browser at desktop and mobile sizes.",
      acceptanceCriteria: "Widget renders at 1440x900 and 390x800 in a browser.",
      repo: "github.com/acme/app",
      baseBranch: "main",
      developerAgentId: dev.id,
      reviewerAgentId: rev.id,
      maxReviewRounds: 3,
      maxInfraAttempts: 3,
      source: "manual",
    }).id;

    const github = fakeGithub();
    const reviewerPrompts: string[] = [];
    const stagedPngContents: string[] = [];
    const approvingSpawn: ReviewerSpawnFn = async (input) => {
      reviewerPrompts.push(input.prompt);
      const stagedDir = path.join(input.cwd, ".agent-dealer-visual", "developer-screenshots");
      if (fs.existsSync(stagedDir)) {
        for (const name of fs.readdirSync(stagedDir)) {
          stagedPngContents.push(fs.readFileSync(path.join(stagedDir, name), "utf8"));
        }
      }
      const { baseSha, headSha } = shasFromPrompt(input.prompt);
      const body = {
        verdict: "approved",
        baseSha,
        headSha,
        acceptanceCriteriaAssessment: "Met.",
        evidenceAssessment: "Real Runner visual receipt verified; code reviewed.",
        findings: [],
        risks: [],
      };
      return { exitCode: 0, transcript: `Review done.\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\`\n`, logPath: "/dev/null", timedOut: false };
    };
    registerEffectHandler("developer", (ctx) =>
      runDeveloperEffect(ctx, { spawn: developerSpawnDispatcher as never, github })
    );
    registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: approvingSpawn, github }));
    startWorkflow(issueId);
    await pump(1);

    // The stub CLI ran in the Runner node's own scratch checkout — a
    // worktree that is NOT Dealer's — and its wire prompt carried the
    // transport instruction.
    assert.ok(fs.existsSync(recordFile), "stub claude recorded its invocation");
    // The developer launch record is the one carrying the browser
    // session evidence (capability-discovery probes also invoke the
    // stub CLI and record argv-less lines, so select, don't pop).
    const allRecords = fs
      .readFileSync(recordFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as any);
    const record = allRecords.find((r) => Array.isArray(r.browserToolsListed)) as {
      cwd: string;
      promptHasTransport: boolean;
      argv: string[];
      mcpServerNames: string[];
      browserCommand: string | null;
      browserToolsListed: string[];
      browserCalls: { name: string; args: Record<string, unknown>; resultBytes: number }[];
    };
    assert.ok(record, "a developer launch record carrying browser session evidence exists");
    assert.ok(record.cwd.startsWith(fs.realpathSync(scratch)), `node cwd under runner scratch: ${record.cwd}`);
    assert.doesNotMatch(record.cwd, /worktrees/);
    assert.equal(record.promptHasTransport, true);

    // NOT-18xx (repair) browser attach in the launched builder
    // session: Runner's worker attached the node-local browser server
    // to this gated edit launch — the session's --mcp-config names it,
    // its --allowedTools pre-approve the six mcp__browser__* tools,
    // tools/list returned exactly the six browser tools, and the
    // session invoked browser_navigate + browser_take_screenshot
    // (twice). The screenshot PNGs asserted below are byte-equal to
    // what those browser_take_screenshot calls returned, and the
    // browser server's own invocation record agrees.
    assert.deepEqual(
      [...record.mcpServerNames].sort(),
      ["agent-deck", "browser"],
      "the launched session's --mcp-config carries both the Deck server and the attached browser server"
    );
    assert.equal(record.browserCommand, browserMcpStub, "the attached browser server is the node-local browser MCP command");
    const argvText = record.argv.join(" ");
    assert.match(argvText, /--strict-mcp-config/, "the launched session is pinned to its --mcp-config (strict)");
    for (const tool of [
      "browser_navigate",
      "browser_resize",
      "browser_wait_for",
      "browser_take_screenshot",
      "browser_snapshot",
      "browser_close",
    ]) {
      assert.ok(argvText.includes(`mcp__browser__${tool}`), `the launched session pre-approves mcp__browser__${tool}`);
    }
    assert.deepEqual(
      record.browserToolsListed,
      [
        "browser_navigate",
        "browser_resize",
        "browser_wait_for",
        "browser_take_screenshot",
        "browser_snapshot",
        "browser_close",
      ],
      "the launched builder session lists exactly the six browser_* tools from the attached browser server"
    );
    assert.deepEqual(
      record.browserCalls.map((c) => c.name),
      ["browser_navigate", "browser_take_screenshot", "browser_take_screenshot"],
      "the launched builder session invoked browser_navigate and browser_take_screenshot (desktop + mobile)"
    );
    const screenshotCalls = record.browserCalls.filter((c) => c.name === "browser_take_screenshot");
    assert.deepEqual(
      screenshotCalls.map((c) => String((c.args as { file?: unknown }).file)).sort(),
      ["desktop-1440x900.png", "mobile-390x800.png"],
      "browser_take_screenshot was invoked once per viewport screenshot"
    );
    assert.deepEqual(
      screenshotCalls.map((c) => c.resultBytes).sort((a, b) => a - b),
      [Buffer.byteLength(DESKTOP_BYTES), Buffer.byteLength(MOBILE_BYTES)].sort((a, b) => a - b),
      "each screenshot's bytes came back from its browser_take_screenshot call"
    );
    const browserInvocations = fs
      .readFileSync(browserRecordFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { tool: string; args: { file?: string }; resultSha256: string });
    assert.deepEqual(
      browserInvocations.map((c) => c.tool),
      ["browser_navigate", "browser_take_screenshot", "browser_take_screenshot"],
      "the browser server itself recorded the session's navigate + screenshot invocations"
    );
    for (const [file, bytes] of [
      ["desktop-1440x900.png", DESKTOP_BYTES],
      ["mobile-390x800.png", MOBILE_BYTES],
    ] as const) {
      const inv = browserInvocations.find((c) => c.args.file === file);
      assert.ok(inv, `browser server recorded a screenshot call for ${file}`);
      assert.equal(
        inv.resultSha256,
        createHash("sha256").update(bytes, "utf8").digest("hex"),
        `the ${file} bytes returned to the session hash to the bytes that reach the reviewer`
      );
    }

    const afterDev = getIssue(issueId)!;
    assert.equal(afterDev.status, "reviewing", `developer handed off (status ${afterDev.status})`);
    assert.ok(afterDev.headSha);
    const prHead = afterDev.headSha!;

    // Verified receipt bound to the pushed code head; blobs byte-equal.
    const content = receiptContent(issueId);
    assert.equal(content.status, "verified");
    assert.equal(content.headSha, prHead);
    assert.equal(content.screenshots.length, 2);
    const expectedSha = (bytes: string) => createHash("sha256").update(bytes, "utf8").digest("hex");
    const byName = new Map(content.screenshots.map((s) => [s.fileName, s]));
    for (const [name, bytes] of [
      ["desktop-1440x900.png", DESKTOP_BYTES],
      ["mobile-390x800.png", MOBILE_BYTES],
    ] as const) {
      const ref = [...byName.values()].find((s) => s.fileName.endsWith(name));
      assert.ok(ref, `blob ref for ${name}`);
      assert.equal(ref.sha256, expectedSha(bytes), `sha256 of ${name} equals bytes written`);
      assert.equal(fs.readFileSync(ref.blobPath, "utf8"), bytes);
    }
    assert.equal(latestIssueArtifact(issueId, VISUAL_QA_REJECTED_KIND), null);

    // Pushed head tree carries no screenshot path.
    const tree = git(remote, "ls-tree", "-r", "--name-only", prHead);
    assert.doesNotMatch(tree, new RegExp(VISUAL_QA_DIR_NAME));
    assert.match(tree, /feature\.txt/);

    await pump(1);
    assert.equal(reviewerPrompts.length, 1, "reviewer ran exactly once");
    const reviewerPrompt = reviewerPrompts[0]!;
    assert.match(reviewerPrompt, /## Visual QA \(developer receipt — SHA-bound to this head\)/);
    assert.doesNotMatch(reviewerPrompt, /Visual QA: unavailable/);
    assert.doesNotMatch(reviewerPrompt, /UNAVAILABLE — not verified/);
    assert.deepEqual([...stagedPngContents].sort(), [DESKTOP_BYTES, MOBILE_BYTES].sort());
  } finally {
    setRunnerJobClientForTests(null);
    await client?.close().catch(() => undefined);
    clearSubmittedRunnerJobsForTests();
    await new Promise<void>((resolve) => deckServer.close(() => resolve()));
    setLiveProbeForTests(null);
    resetLiveProbeStateForTests();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

// NOT-1847 (repair): import-boundary guarantees the fast-forward path
// cannot prove. (A) When adoption MERGES a transport head onto a diverged
// real branch, the rewritten head must not keep the transport commit as a
// parent — otherwise pushing it publishes the PNG commit in PR history even
// though the head tree is clean — AND the worker's receipt (naming the code
// commit beneath the transport) must still collect as `verified` against
// the new stripped merge head and reach the reviewer bound to it. (B) When the required visual-path tree
// inspection cannot complete (ls-tree output over the buffer limit), the
// import must fail closed and roll the branch back instead of treating the
// tree as clean and publishing the unstripped head. (C) A no-transport
// attempt that commits a PNG and deletes it in a later code commit must
// refuse the import (clean head tree, dirty history). (D) Transport
// extraction must never write through a symlinked subdirectory/file that
// pre-exists inside the git-ignored visual dir. (E) A worktree convergence
// failure after adoption advanced the branch must roll the branch back off
// the transport head.
test("NOT-1847: adopted Runner merge strips transport ancestry; failed visual inspection fails closed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visqa-adopt-"));
  const gitIn = (cwd: string, args: string[], input?: string, env?: Record<string, string>): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", input, env: { ...process.env, ...env } }).trim();
  const isAncestor = (cwd: string, anc: string, desc: string): boolean => {
    try {
      git(cwd, "merge-base", "--is-ancestor", anc, desc);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const bare = path.join(root, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    const seed = path.join(root, "seed");
    execFileSync("git", ["clone", "-q", bare, seed]);
    git(seed, "config", "user.email", "t@example.com");
    git(seed, "config", "user.name", "T");
    fs.writeFileSync(path.join(seed, "a.txt"), "base\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "base");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const baseSha = git(seed, "rev-parse", "HEAD");

    // Phase A: the real branch re-cut to a divergent descendant of base, so
    // adoption merges the transport head onto it (wrong_base -> merged).
    const { issueId, sessionId } = freshIds();
    const realBranch = `issue-adopt-${sessionId.slice(0, 8)}`;
    const ref = `refs/heads/runner/${issueId}/${sessionId}`;
    const managed = path.join(root, "managed-a");
    execFileSync("git", ["clone", "-q", bare, managed]);
    git(managed, "config", "user.email", "t@example.com");
    git(managed, "config", "user.name", "T");
    fs.writeFileSync(path.join(managed, "upstream.txt"), "upstream\n");
    git(managed, "add", ".");
    git(managed, "commit", "-q", "-m", "upstream");
    const upstreamSha = git(managed, "rev-parse", "HEAD");
    git(managed, "update-ref", `refs/heads/${realBranch}`, upstreamSha);

    const worker = path.join(root, "worker-a");
    execFileSync("git", ["clone", "-q", bare, worker]);
    git(worker, "config", "user.email", "t@example.com");
    git(worker, "config", "user.name", "T");
    fs.writeFileSync(path.join(worker, "feature.txt"), "implemented\n");
    git(worker, "add", ".");
    git(worker, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "implement");
    const codeSha = git(worker, "rev-parse", "HEAD");
    const visualDir = path.join(worker, VISUAL_QA_DIR_NAME);
    fs.mkdirSync(visualDir, { recursive: true });
    fs.writeFileSync(path.join(visualDir, "desktop-1440x900.png"), "desktop-bytes-adopt");
    fs.writeFileSync(path.join(visualDir, "mobile-390x800.png"), "mobile-bytes-adopt");
    git(worker, "add", "-f", `${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`, `${VISUAL_QA_DIR_NAME}/mobile-390x800.png`);
    git(worker, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "visual QA transport");
    const transportSha = git(worker, "rev-parse", "HEAD");
    git(worker, "push", "-q", "origin", `HEAD:${ref}`);

    const dealerWorktree = path.join(root, "dealer-wt-a");
    // A linked worktree of the managed checkout (production shape): shares
    // the object store, so commits the coordinator creates plumbing-side
    // are visible to the convergence reset.
    git(managed, "worktree", "add", "--detach", "-q", dealerWorktree, baseSha);
    const importedA = await importSpawnedRunnerRef({
      checkout: { kind: "legacy_local", repoPath: managed, identity: null } as never,
      spawned: { runner: { jobId: `dealer:${sessionId}`, ref, headSha: transportSha, baseSha } } as never,
      issueId,
      sessionId,
      realBranch,
      worktreePath: dealerWorktree,
    });
    assert.equal(importedA.ok, true, importedA.ok ? "" : importedA.reason);
    if (!importedA.ok) throw new Error("phase A import failed");
    const effectiveA = importedA.sha;
    assert.equal(git(managed, "rev-parse", `refs/heads/${realBranch}`), effectiveA);
    // The transport commit must not be reachable from the published head:
    // not an ancestor, not a parent, and no reachable commit touches the
    // visual dir since base.
    assert.equal(isAncestor(managed, transportSha, effectiveA), false, "transport commit must not be an ancestor of the adopted head");
    const parentsA = git(managed, "rev-list", "--parents", "-n", "1", effectiveA).split(/\s+/).slice(1);
    assert.deepEqual([...parentsA].sort(), [codeSha, upstreamSha].sort(), "adopted merge parents are upstream tip + code head, never the transport commit");
    assert.equal(git(managed, "rev-list", `${baseSha}..${effectiveA}`, "--", VISUAL_QA_DIR_NAME), "", "no commit since base touches the visual dir");
    const treeA = git(managed, "ls-tree", "-r", "--name-only", effectiveA);
    assert.doesNotMatch(treeA, new RegExp(VISUAL_QA_DIR_NAME));
    assert.match(treeA, /feature\.txt/);
    assert.match(treeA, /upstream\.txt/);
    assert.equal(
      fs.readFileSync(path.join(dealerWorktree, VISUAL_QA_DIR_NAME, "desktop-1440x900.png"), "utf8"),
      "desktop-bytes-adopt"
    );
    // (A cont.) The receipt names the CODE commit beneath the transport
    // commit, but the pushed head is the new stripped merge commit. The
    // import must hand back that verified code SHA as the receipt alias,
    // collection must store the receipt `verified` bound to the pushed
    // head, and the reviewer section must present it as such (never
    // `Visual QA: unavailable`, never stale/rejected).
    // Accessed through a structural cast so this test still COMPILES (and
    // therefore executes its assertions) against the pre-fix base type,
    // which has no `visualQaCodeSha`: the red-first failure is the missing
    // behavior (undefined !== codeSha), not a TypeScript error.
    assert.equal(
      (importedA as unknown as { visualQaCodeSha?: string | null }).visualQaCodeSha,
      codeSha,
      "import returns the transport code-parent SHA as the receipt alias"
    );
    assert.notEqual(effectiveA, codeSha, "adoption pushed a new stripped merge head, not the code SHA itself");
    const collectedA = collectDeveloperVisualQa({
      issueId,
      sessionId,
      worktreePath: dealerWorktree,
      conclusion: verifiedConclusion(codeSha),
      expectedHeadSha: effectiveA,
      remoteAttempt: true,
      // Cast for the same red-first reason as `visualQaCodeSha` above: on
      // the pre-fix base this option does not exist, so collection ignores
      // the alias and REJECTS the receipt at runtime — a behavioral
      // assertion failure, not a compile error.
      acceptedHeadShas: [codeSha],
    } as unknown as Parameters<typeof collectDeveloperVisualQa>[0]);
    assert.deepEqual(
      { kind: collectedA.kind, status: collectedA.kind === "receipt" ? collectedA.status : null },
      { kind: "receipt", status: "verified" },
      `adopted receipt naming the code SHA must verify against the stripped merge head: ${JSON.stringify(collectedA)}`
    );
    const recordA = readLatestVisualQa(issueId);
    assert.equal(recordA?.kind, "receipt");
    if (recordA?.kind === "receipt") {
      assert.equal(recordA.content.status, "verified");
      assert.equal(recordA.content.headSha, effectiveA, "persisted receipt is bound to the pushed merge head");
      const deskRef = recordA.content.screenshots.find((s) => s.fileName.endsWith("desktop-1440x900.png"));
      assert.equal(
        deskRef?.sha256,
        createHash("sha256").update("desktop-bytes-adopt").digest("hex"),
        "stored PNG bytes are exactly the transported bytes"
      );
    }
    const reviewerA = visualQaReviewerSection(recordA, effectiveA).join("\n");
    assert.doesNotMatch(reviewerA, /Visual QA: unavailable/);
    assert.doesNotMatch(reviewerA, /stale receipt|INVALID receipt/);
    assert.match(reviewerA, /SHA-bound to this head/);
    // Unrelated SHAs are NOT aliases: a receipt naming any other head
    // still rejects exactly as a migrated local mismatch would.
    assert.equal(git(managed, "ls-tree", "-r", "--name-only", effectiveA).includes(VISUAL_QA_DIR_NAME), false);

    // Phase C: no transport-shaped top commit; a PNG committed under the
    // visual dir in an early code commit and deleted later. The head tree
    // is clean, but pushing it would publish the PNG commit — the history
    // check must refuse the import even without a transport commit.
    const { issueId: issueIdC, sessionId: sessionIdC } = freshIds();
    const realBranchC = `issue-history-${sessionIdC.slice(0, 8)}`;
    const refC = `refs/heads/runner/${issueIdC}/${sessionIdC}`;
    const managedC = path.join(root, "managed-c");
    execFileSync("git", ["clone", "-q", bare, managedC]);
    git(managedC, "config", "user.email", "t@example.com");
    git(managedC, "config", "user.name", "T");
    git(managedC, "update-ref", `refs/heads/${realBranchC}`, baseSha);
    const workerC = path.join(root, "worker-c");
    execFileSync("git", ["clone", "-q", bare, workerC]);
    git(workerC, "config", "user.email", "t@example.com");
    git(workerC, "config", "user.name", "T");
    fs.writeFileSync(path.join(workerC, "feature.txt"), "implemented\n");
    git(workerC, "add", ".");
    git(workerC, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "implement");
    fs.mkdirSync(path.join(workerC, VISUAL_QA_DIR_NAME), { recursive: true });
    fs.writeFileSync(path.join(workerC, VISUAL_QA_DIR_NAME, "desktop-1440x900.png"), "history-png-bytes");
    git(workerC, "add", "-f", `${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`);
    git(workerC, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "commit png in code history");
    git(workerC, "rm", "-q", "-f", `${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`);
    git(workerC, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "delete png again");
    const headC = git(workerC, "rev-parse", "HEAD");
    assert.equal(git(workerC, "ls-tree", "-r", "--name-only", headC).includes(VISUAL_QA_DIR_NAME), false, "phase C head tree is clean (only history is dirty)");
    git(workerC, "push", "-q", "origin", `HEAD:${refC}`);
    const importedC = await importSpawnedRunnerRef({
      checkout: { kind: "legacy_local", repoPath: managedC, identity: null } as never,
      spawned: { runner: { jobId: `dealer:${sessionIdC}`, ref: refC, headSha: headC, baseSha } } as never,
      issueId: issueIdC,
      sessionId: sessionIdC,
      realBranch: realBranchC,
    });
    assert.equal(importedC.ok, false, "a PNG committed-then-deleted in code history must refuse the import");
    if (!importedC.ok) assert.match(importedC.reason, /visual_qa_in_head/);
    assert.equal(git(managedC, "rev-parse", `refs/heads/${realBranchC}`), baseSha, "history rejection leaves the real branch untouched");
    assert.equal(git(bare, "rev-parse", refC), headC, "history rejection preserves the temp ref");

    // Phase D: extraction must not write through pre-existing symlinks
    // inside Dealer's (git-ignored) visual dir. A symlinked subdirectory
    // and a symlinked destination file both point OUTSIDE; the transport
    // blobs must land as real files inside the visual dir and the outside
    // sentinel must be untouched.
    const { issueId: issueIdD, sessionId: sessionIdD } = freshIds();
    const realBranchD = `issue-symlink-${sessionIdD.slice(0, 8)}`;
    const refD = `refs/heads/runner/${issueIdD}/${sessionIdD}`;
    const managedD = path.join(root, "managed-d");
    execFileSync("git", ["clone", "-q", bare, managedD]);
    git(managedD, "config", "user.email", "t@example.com");
    git(managedD, "config", "user.name", "T");
    git(managedD, "update-ref", `refs/heads/${realBranchD}`, baseSha);
    const workerD = path.join(root, "worker-d");
    execFileSync("git", ["clone", "-q", bare, workerD]);
    git(workerD, "config", "user.email", "t@example.com");
    git(workerD, "config", "user.name", "T");
    fs.writeFileSync(path.join(workerD, "feature.txt"), "implemented\n");
    git(workerD, "add", ".");
    git(workerD, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "implement");
    fs.mkdirSync(path.join(workerD, VISUAL_QA_DIR_NAME, "sub"), { recursive: true });
    fs.writeFileSync(path.join(workerD, VISUAL_QA_DIR_NAME, "sub", "nested.png"), "nested-bytes-d");
    fs.writeFileSync(path.join(workerD, VISUAL_QA_DIR_NAME, "direct.png"), "direct-bytes-d");
    git(workerD, "add", "-f", `${VISUAL_QA_DIR_NAME}/sub/nested.png`, `${VISUAL_QA_DIR_NAME}/direct.png`);
    git(workerD, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "visual QA transport");
    const transportD = git(workerD, "rev-parse", "HEAD");
    git(workerD, "push", "-q", "origin", `HEAD:${refD}`);
    const dealerWorktreeD = path.join(root, "dealer-wt-d");
    git(managedD, "worktree", "add", "--detach", "-q", dealerWorktreeD, baseSha);
    const outsideD = path.join(root, "outside-d");
    fs.mkdirSync(outsideD, { recursive: true });
    fs.writeFileSync(path.join(outsideD, "sentinel.txt"), "outside-untouched");
    fs.mkdirSync(path.join(dealerWorktreeD, VISUAL_QA_DIR_NAME), { recursive: true });
    fs.symlinkSync(outsideD, path.join(dealerWorktreeD, VISUAL_QA_DIR_NAME, "sub"));
    fs.symlinkSync(path.join(outsideD, "sentinel.txt"), path.join(dealerWorktreeD, VISUAL_QA_DIR_NAME, "direct.png"));
    const importedD = await importSpawnedRunnerRef({
      checkout: { kind: "legacy_local", repoPath: managedD, identity: null } as never,
      spawned: { runner: { jobId: `dealer:${sessionIdD}`, ref: refD, headSha: transportD, baseSha } } as never,
      issueId: issueIdD,
      sessionId: sessionIdD,
      realBranch: realBranchD,
      worktreePath: dealerWorktreeD,
    });
    assert.equal(importedD.ok, true, importedD.ok ? "" : importedD.reason);
    assert.equal(fs.readFileSync(path.join(outsideD, "sentinel.txt"), "utf8"), "outside-untouched", "extraction never writes through the destination symlink");
    assert.equal(fs.existsSync(path.join(outsideD, "nested.png")), false, "extraction never writes through the symlinked subdirectory");
    const subStat = fs.lstatSync(path.join(dealerWorktreeD, VISUAL_QA_DIR_NAME, "sub"));
    assert.equal(subStat.isDirectory() && !subStat.isSymbolicLink(), true, "symlinked subdir is replaced by a real directory");
    assert.equal(fs.readFileSync(path.join(dealerWorktreeD, VISUAL_QA_DIR_NAME, "sub", "nested.png"), "utf8"), "nested-bytes-d");
    const directStat = fs.lstatSync(path.join(dealerWorktreeD, VISUAL_QA_DIR_NAME, "direct.png"));
    assert.equal(directStat.isFile() && !directStat.isSymbolicLink(), true, "symlinked destination is replaced by a real file");
    assert.equal(fs.readFileSync(path.join(dealerWorktreeD, VISUAL_QA_DIR_NAME, "direct.png"), "utf8"), "direct-bytes-d");

    // Phase B: the base tree already carries a visual listing too large for
    // the inspection buffer (built plumbing-only, one reused blob). The
    // conflict-scan range (base..head) stays tiny, so adoption succeeds and
    // only the required visual inspection overflows — it must fail closed.
    const { issueId: issueIdB, sessionId: sessionIdB } = freshIds();
    const realBranchB = `issue-inspect-${sessionIdB.slice(0, 8)}`;
    const refB = `refs/heads/runner/${issueIdB}/${sessionIdB}`;
    const seedB = path.join(root, "seed-b");
    execFileSync("git", ["clone", "-q", bare, seedB]);
    git(seedB, "config", "user.email", "t@example.com");
    git(seedB, "config", "user.name", "T");
    const pngBlob = gitIn(seedB, ["hash-object", "-w", "--stdin"], "png-bytes");
    const deep = Array.from({ length: 5 }, () => "d" + "x".repeat(199)).join("/");
    const indexLines =
      Array.from({ length: 6000 }, (_, i) =>
        `100644 ${pngBlob}\t${VISUAL_QA_DIR_NAME}/${deep}/f${String(i).padStart(6, "0")}.png`
      ).join("\n") + "\n";
    const indexB = path.join(root, "index-b");
    gitIn(seedB, ["read-tree", baseSha], undefined, { GIT_INDEX_FILE: indexB });
    gitIn(seedB, ["update-index", "--index-info"], indexLines, { GIT_INDEX_FILE: indexB });
    const hugeTree = gitIn(seedB, ["write-tree"], undefined, { GIT_INDEX_FILE: indexB });
    const hugeBase = gitIn(seedB, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit-tree", hugeTree, "-p", baseSha, "-m", "huge visual base"]);
    git(seedB, "push", "-q", "origin", `${hugeBase}:refs/heads/main`);

    const workerB = path.join(root, "worker-b");
    execFileSync("git", ["clone", "-q", "--no-checkout", bare, workerB]);
    git(workerB, "config", "user.email", "t@example.com");
    git(workerB, "config", "user.name", "T");
    const featureBlob = gitIn(workerB, ["hash-object", "-w", "--stdin"], "implemented\n");
    const indexB2 = path.join(root, "index-b2");
    gitIn(workerB, ["read-tree", hugeBase], undefined, { GIT_INDEX_FILE: indexB2 });
    gitIn(workerB, ["update-index", "--index-info"], `100644 ${featureBlob}\tfeature.txt\n`, { GIT_INDEX_FILE: indexB2 });
    const featureTree = gitIn(workerB, ["write-tree"], undefined, { GIT_INDEX_FILE: indexB2 });
    const codeShaB = gitIn(workerB, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit-tree", featureTree, "-p", hugeBase, "-m", "implement"]);
    git(workerB, "push", "-q", "origin", `${codeShaB}:${refB}`);

    const managedB = path.join(root, "managed-b");
    execFileSync("git", ["clone", "-q", "--no-checkout", bare, managedB]);
    git(managedB, "config", "user.email", "t@example.com");
    git(managedB, "config", "user.name", "T");
    git(managedB, "update-ref", `refs/heads/${realBranchB}`, hugeBase);

    const importedB = await importSpawnedRunnerRef({
      checkout: { kind: "legacy_local", repoPath: managedB, identity: null } as never,
      spawned: { runner: { jobId: `dealer:${sessionIdB}`, ref: refB, headSha: codeShaB, baseSha: hugeBase } } as never,
      issueId: issueIdB,
      sessionId: sessionIdB,
      realBranch: realBranchB,
    });
    assert.equal(importedB.ok, false, "an uninspectable visual tree must fail the import, never publish unstripped");
    if (!importedB.ok) assert.match(importedB.reason, /visual/i);
    assert.equal(git(managedB, "rev-parse", `refs/heads/${realBranchB}`), hugeBase, "failed inspection rolls the branch back");
    assert.equal(git(bare, "rev-parse", refB), codeShaB, "failed inspection preserves the temp ref");

    // Phase E: adoption advances the real branch to the transport head
    // BEFORE worktree convergence runs. If convergence then throws (here:
    // the worktree path does not exist, so the reset cannot run), the
    // import must roll the branch back — leaving it on the transport head
    // would let a later attempt inherit a branch whose history contains
    // the screenshot transport commit.
    const { issueId: issueIdE, sessionId: sessionIdE } = freshIds();
    const realBranchE = `issue-converge-${sessionIdE.slice(0, 8)}`;
    const refE = `refs/heads/runner/${issueIdE}/${sessionIdE}`;
    const managedE = path.join(root, "managed-e");
    // Own bare remote: Phase B pushed a huge visual tree onto `bare`'s
    // main, which would overflow this phase's adoption scans.
    const bareE = path.join(root, "remote-e.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bareE]);
    git(seed, "push", "-q", bareE, `${baseSha}:refs/heads/main`);
    execFileSync("git", ["clone", "-q", bareE, managedE]);
    git(managedE, "config", "user.email", "t@example.com");
    git(managedE, "config", "user.name", "T");
    git(managedE, "update-ref", `refs/heads/${realBranchE}`, baseSha);
    const workerE = path.join(root, "worker-e");
    execFileSync("git", ["clone", "-q", bareE, workerE]);
    git(workerE, "config", "user.email", "t@example.com");
    git(workerE, "config", "user.name", "T");
    fs.writeFileSync(path.join(workerE, "feature.txt"), "implemented\n");
    git(workerE, "add", ".");
    git(workerE, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "implement");
    fs.mkdirSync(path.join(workerE, VISUAL_QA_DIR_NAME), { recursive: true });
    fs.writeFileSync(path.join(workerE, VISUAL_QA_DIR_NAME, "desktop-1440x900.png"), "converge-bytes-e");
    git(workerE, "add", "-f", `${VISUAL_QA_DIR_NAME}/desktop-1440x900.png`);
    git(workerE, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "visual QA transport");
    const transportE = git(workerE, "rev-parse", "HEAD");
    git(workerE, "push", "-q", "origin", `HEAD:${refE}`);
    const importedE = await importSpawnedRunnerRef({
      checkout: { kind: "legacy_local", repoPath: managedE, identity: null } as never,
      spawned: { runner: { jobId: `dealer:${sessionIdE}`, ref: refE, headSha: transportE, baseSha } } as never,
      issueId: issueIdE,
      sessionId: sessionIdE,
      realBranch: realBranchE,
      // Nonexistent worktree: adoption succeeds (branch advances to the
      // transport head), then the convergence reset throws.
      worktreePath: path.join(root, "missing-dealer-wt-e"),
    });
    assert.equal(importedE.ok, false, "a convergence failure must fail the import");
    if (!importedE.ok) assert.match(importedE.reason, /did not converge/);
    assert.equal(
      git(managedE, "rev-parse", `refs/heads/${realBranchE}`),
      baseSha,
      "convergence failure rolls the real branch back off the transport head"
    );
    assert.notEqual(
      git(managedE, "rev-parse", `refs/heads/${realBranchE}`),
      transportE,
      "the real branch must not point at the screenshot transport commit"
    );
    assert.equal(git(bareE, "rev-parse", refE), transportE, "convergence failure preserves the temp ref");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
