// packages/server/src/coordinator/reviewer-effect.test.ts
//
// NOT-62 acceptance test: a real Git repository (temp repo + bare "origin" remote) drives
// the reviewer's detached-HEAD worktree, diff computation, and stale-head re-verification,
// while the agent session itself and GitHub publication are faked — the same confirmed
// scope as NOT-61 (no paid CLI spawn, no real GitHub calls). The developer half runs for
// real too (fake spawn, fake GitHub) so each test reaches a genuine coordinator-verified
// head SHA the reviewer is pinned to, exactly as it would end to end.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GithubAdapter, ReviewEvent } from "../adapters/github.js";
import type { EffectContext } from "./effect-registry.js";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-reveff-home-"));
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
const { listWorkerSessionsForIssue } = await import("../repository/worker-sessions.js");
const { listWorkItemsForIssue, cancelWorkItem } = await import("../repository/work-items.js");
const { createIssueArtifact, latestIssueArtifact } = await import("../repository/artifacts.js");
const { listArtifactsForIssue } = await import("../repository/artifacts-for-issue.js");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { listFindingsForIssue } = await import("../repository/findings.js");
const { listUsageEventsForIssue } = await import("../repository/usage-events.js");
const { getActiveWorkflowInstance } = await import("../repository/workflow-events.js");
const { createWorkerSession } = await import("../repository/worker-sessions.js");
const { claimReviewPublication, recordReviewPublishFailed } = await import("../repository/review-publications.js");
const { startWorkflow } = await import("./commands.js");
const { registerEffectHandler, resetEffectHandlers } = await import("./effect-registry.js");
const { runCoordinatorTick, drainCoordinator } = await import("./worker-loop.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import(
  "../capacity/live-probe.js"
);

/** NOT-733: stored caps are re-checked live — default to unknown (honor the row). */
function stubUnknownLiveProbe(): void {
  resetLiveProbeStateForTests();
  setLiveProbeForTests(async () => ({
    status: "unknown",
    accountId: null,
    resetAt: null,
    providerMessage: "default test stub",
    observedAt: new Date().toISOString(),
  }));
}
const { runDeveloperEffect } = await import("./developer-effect.js");
const { runReviewerEffect, buildReviewerVerdictFollowUpPrompt } = await import("./reviewer-effect.js");
const { routeReviewerOutcome } = await import("./routing.js");
const { realDeveloperSpawn, localReviewerSpawn } = await import("./spawn.js");
const { realGithubAdapter } = await import("../adapters/github.js");
type SpawnFn = typeof realDeveloperSpawn;
type ReviewerSpawnFn = typeof localReviewerSpawn;
type GithubFn = typeof realGithubAdapter;

before(() => migrate());
// review_publications rows FK-reference work_items — deleted first, or the delete below
// (needed between tests since each makes its own issue/work items) fails the constraint.
beforeEach(() => {
  getDb().exec("DELETE FROM review_publications; DELETE FROM work_items;");
  stubUnknownLiveProbe();
});
after(() => {
  resetEffectHandlers();
  setLiveProbeForTests(null);
  resetLiveProbeStateForTests();
});

let repo: string;
let remote: string;
/** NOT-1117: clone template built once in before() and copied per test
 * (freshOtherClone) instead of a fresh clone+config per race setup. */
let otherTemplate: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-reveff-repo-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  fs.mkdirSync(path.join(repo, ".github/workflows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github/workflows/ci.yml"), `on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
jobs:
  test:
    if: github.event.pull_request.draft != true
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");

  remote = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-reveff-remote-"));
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");

  otherTemplate = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-reveff-other-template-"));
  execFileSync("git", ["clone", "-q", remote, otherTemplate]);
  git(otherTemplate, "config", "user.email", "test@example.com");
  git(otherTemplate, "config", "user.name", "Test");
});

after(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(remote, { recursive: true, force: true });
  fs.rmSync(otherTemplate, { recursive: true, force: true });
});

/** NOT-1117: a fresh copy of the once-built clone template (origin = the
 * shared bare remote, test user config already set). Callers fetch the
 * branch they need (pushed during the test) before checkout. */
function freshOtherClone(prefix: string): string {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.cpSync(otherTemplate, other, { recursive: true });
  return other;
}

function issueBranchName(issueId: string): string {
  return `issue-${issueId}`;
}


/** NOT-149: agents always carry a deckId; effect tests that do not exercise Deck failures
 * inject a get_bound_deck stub that reports the test deck as bound. */
const TEST_DECK_ID = "00000000-0000-4000-a000-000000000099";

/** NOT-1117: one shared dev/reviewer agent pair for the plain makeIssue path
 * (created once, reused by every test — agents are read-only during a run).
 * The reviewerDeck variant below still creates fresh agents because it pins
 * a custom deckId/playbooks on the reviewer row. */
let sharedDevId: string | undefined;
let sharedRevId: string | undefined;
function sharedAgentPair(): { devId: string; revId: string } {
  sharedDevId ??= createAgent({ name: "dev-reveff-shared", runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099" }).id;
  sharedRevId ??= createAgent({ name: "rev-reveff-shared", runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099" }).id;
  return { devId: sharedDevId, revId: sharedRevId };
}

async function makeIssue(opts: {
  maxInfraAttempts?: number;
  reviewerDeck?: { deckId: string; playbookIds?: string[] };
  autoMerge?: boolean;
  description?: string;
  acceptanceCriteria?: string;
} = {}): Promise<string> {
  let dev: { id: string };
  let rev: { id: string };
  if (opts.reviewerDeck) {
    dev = createAgent({ name: `dev-${Math.random()}`, runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099" });
    rev = createAgent({
      name: `rev-${Math.random()}`,
      runtime: "claude_code",
      deckId: opts.reviewerDeck.deckId,
    });
    if (opts.reviewerDeck.playbookIds?.length) {
      getDb()
        .prepare("UPDATE agents SET playbook_ids_json = ? WHERE id = ?")
        .run(JSON.stringify(opts.reviewerDeck.playbookIds), rev.id);
    }
  } else {
    const pair = sharedAgentPair();
    dev = { id: pair.devId };
    rev = { id: pair.revId };
  }
  return createIssue({
    title: "Add widget",
    description: opts.description ?? "Build the widget.",
    acceptanceCriteria: opts.acceptanceCriteria ?? "Widget renders.",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 3,
    maxInfraAttempts: opts.maxInfraAttempts ?? 3,
    // NOT-489: omitted now means auto-merge; this suite exercises final human review.
    autoMerge: opts.autoMerge ?? false,
    source: "manual"}).id;
}

/**
 * Directly manipulates the work item's live lease, simulating what claim/recovery would
 * otherwise do. `expiresInMs` defaults far enough in the future for a live lease; pass a
 * negative value to simulate one that has expired but recovery hasn't swept yet — same
 * `status = 'leased'`, same token, just past its `lease_expires_at`.
 */
function setWorkItemLease(workItemId: string, leaseToken: string, expiresInMs = 60_000): void {
  const expiresAt = new Date(Date.now() + expiresInMs).toISOString();
  getDb()
    .prepare("UPDATE work_items SET lease_token = ?, status = 'leased', lease_expires_at = ? WHERE id = ?")
    .run(leaseToken, expiresAt, workItemId);
}

async function pump(max = 20): Promise<void> {
  for (let i = 0; i < max; i++) {
    const started = await runCoordinatorTick({ leaseOwner: "pump" });
    await drainCoordinator();
    if (started === 0) return;
  }
}

/** Commits a file in the developer worktree — the "agent implemented the task" fake. */
const commitingSpawn: SpawnFn = async (input) => {
  fs.writeFileSync(path.join(input.cwd, "feature.txt"), "implemented\n");
  git(input.cwd, "add", ".");
  git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "implement");
  return { exitCode: 0, transcript: "Implementation conclusion: added the widget.", logPath: "/dev/null", timedOut: false };
};

type Verdict = "approved" | "changes_requested" | "escalated";

interface VerdictOpts {
  verdict: Verdict;
  findings?: Array<{
    fingerprint: string;
    severity: "blocking" | "non_blocking";
    title: string;
    rationale: string;
    basis?: "regression" | "mandatory_gate";
    criterionRef?: string;
    diffEvidence?: string;
    failedBehavior?: string;
    contractGate?: string;
  }>;
  frozenDispositions?: Array<{
    fingerprint: string;
    disposition: "resolved" | "unresolved";
    evidence: string;
    failedBehavior?: string;
  }>;
  productScopeQuestion?: string;
}

function reviewerTranscript(opts: VerdictOpts & { baseSha: string; headSha: string }): string {
  const body = {
    verdict: opts.verdict,
    baseSha: opts.baseSha,
    headSha: opts.headSha,
    acceptanceCriteriaAssessment: "Assessed.",
    evidenceAssessment: "Evidence checked.",
    findings: opts.findings ?? [],
    risks: [],
    ...(opts.frozenDispositions ? { frozenDispositions: opts.frozenDispositions } : {}),
    ...(opts.productScopeQuestion ? { productScopeQuestion: opts.productScopeQuestion } : {})};
  return `Some preamble.\n\`\`\`json\n${JSON.stringify(body)}\n\`\`\`\n`;
}

/** The reviewer prompt echoes the exact SHAs it must report (prompts.ts) — pulling them
 * back out of the prompt keeps this fake honest against reviewer-effect.ts's own SHA
 * validation, instead of hardcoding values that would now be rejected. */
function shasFromPrompt(prompt: string): { baseSha: string; headSha: string } {
  const baseSha = prompt.match(/"baseSha" to exactly "([0-9a-f]+)"/)?.[1];
  const headSha = prompt.match(/"headSha" to exactly "([0-9a-f]+)"/)?.[1];
  if (!baseSha || !headSha) throw new Error("could not extract SHAs from reviewer prompt");
  return { baseSha, headSha };
}

function verdictSpawn(opts: VerdictOpts): ReviewerSpawnFn {
  return async (input) => {
    const { baseSha, headSha } = shasFromPrompt(input.prompt);
    return { exitCode: 0, transcript: reviewerTranscript({ ...opts, baseSha, headSha }), logPath: "/dev/null", timedOut: false };
  };
}

/** Reports SHAs that do not match what the coordinator actually pinned/verified. */
const wrongShaSpawn: ReviewerSpawnFn = async () => ({
  exitCode: 0,
  transcript: reviewerTranscript({ verdict: "approved", baseSha: "0".repeat(40), headSha: "1".repeat(40) }),
  logPath: "/dev/null",
  timedOut: false});

const garbageSpawn: ReviewerSpawnFn = async () => ({ exitCode: 0, transcript: "not json at all", logPath: "/dev/null", timedOut: false });
const crashingReviewerSpawn: ReviewerSpawnFn = async () => ({ exitCode: 1, transcript: "boom", logPath: "/dev/null", timedOut: false });
const timedOutReviewerSpawn: ReviewerSpawnFn = async () => ({ exitCode: 1, transcript: "", logPath: "/dev/null", timedOut: true });

interface FakeGithubOpts {
  checks?: "success" | "failure" | "pending" | "skipped" | "none";
  publishFails?: boolean;
  rejectSelfReview?: boolean;
  /** NOT-1825: trusted-base workflow scan for the reviewer ready-head gate. */
  baseWorkflowScan?: { workflowCount: number; hasPullRequestWorkflow: boolean } | null;
  /** NOT-1890: pending-check phase detail for the reviewer ready-head gate. */
  pendingDetail?: { phase: "queued_for_runner" | "running"; startedAt: string | null } | null;
}

/**
 * In-memory PR store — real git tells it the branch/head, nothing hits real GitHub.
 *
 * `publishReview` always actually "submits" (increments `publishCallCount()`) — it does
 * NOT deduplicate on its own. That's deliberate: the real duplicate-submission guard now
 * lives entirely in `reviewer-effect.ts` (the durable `review_publications` claim,
 * gating entry before `publishReview` is ever called), not in the adapter — matching
 * round 3's fix removing the GitHub-side existence check from `github.ts` altogether.
 * Keeping the fake this simple means a test asserting `publishCallCount() === 1` after
 * two effect runs is actually exercising the caller's claim, not a dedup the fake would
 * have papered over on its own.
 */
function fakeGithub(opts: FakeGithubOpts = {}): GithubFn & { publishCallCount(): number; publishedBodies(): string[] } {
  const prsByBranch = new Map<string, { number: number; url: string; base: string }>();
  const branchByNumber = new Map<number, string>();
  let nextNumber = 100;
  let publishCalls = 0;
  const bodies: string[] = [];
  const currentBranch = (cwd: string) => git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
  const remoteHead = (branch: string) => git(remote, "rev-parse", branch);
  const adapter: GithubAdapter = {
    async viewPr({ cwd, number }) {
      const branch = number != null ? branchByNumber.get(number) : currentBranch(cwd);
      if (!branch) return null;
      const pr = prsByBranch.get(branch);
      if (!pr) return null;
      return { number: pr.number, url: pr.url, baseRefName: pr.base, headRefName: branch, headRefOid: remoteHead(branch), isDraft: true };
    },
    async createDraftPr({ cwd, base }) {
      const branch = currentBranch(cwd);
      const number = nextNumber++;
      const url = `https://github.com/o/r/pull/${number}`;
      prsByBranch.set(branch, { number, url, base });
      branchByNumber.set(number, branch);
      return { ok: true, number, url };
    },
    async checksSnapshot() {
      return opts.checks ?? "success";
    },
    async checksPendingDetail() {
      return opts.pendingDetail ?? null;
    },
    async baseWorkflowScan() {
      return opts.baseWorkflowScan ?? null;
    },
    async publishReview({ event, bodyFilePath }) {
      publishCalls++;
      bodies.push(fs.readFileSync(bodyFilePath, "utf8"));
      if (opts.publishFails) return { ok: false, reason: "boom" };
      const finalEvent: ReviewEvent = opts.rejectSelfReview && event !== "COMMENT" ? "COMMENT" : event;
      return { ok: true, event: finalEvent, usedCommentFallback: finalEvent !== event };
    }};
  return Object.assign(adapter, { publishCallCount: () => publishCalls, publishedBodies: () => [...bodies] });
}

/** Advances the issue to "reviewing" with a real coordinator-verified head SHA. */
async function advanceToReviewing(issueId: string, github: GithubFn): Promise<void> {
  registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: commitingSpawn, github }));
  startWorkflow(issueId);
  await pump(1);
  assert.equal(getIssue(issueId)!.status, "reviewing", "test setup: developer stage did not reach reviewing");
}

/** Builds an EffectContext for the pending reviewer work item with a specific (possibly stale) leaseToken, mimicking what worker-loop.ts's processWorkItem does per attempt. */
function reviewerCtxFactory(issueId: string) {
  const issue = getIssue(issueId)!;
  const instance = getActiveWorkflowInstance(issueId)!;
  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const profileSnapshotJson = (() => {
    try {
      return (JSON.parse(workItem.payloadJson ?? "{}") as { profileSnapshot?: string }).profileSnapshot;
    } catch {
      return undefined;
    }
  })();
  return (leaseToken: string): EffectContext => {
    const session = createWorkerSession({
      issueId: issue.id,
      role: "reviewer",
      round: workItem.round,
      agentId: issue.reviewerAgentId,
      runtime: "claude_code",
      profileSnapshotJson});
    return {
      workItem: { ...workItem, workerSessionId: session.id, leaseToken },
      issue,
      instance,
      signal: new AbortController().signal};
  };
}

test("approved: the coordinator verifies the pinned SHA, publishes the review, and opens final_review", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  let spawnInput: Parameters<ReviewerSpawnFn>[0] | undefined;
  const spawn: ReviewerSpawnFn = async (input) => {
    spawnInput = input;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn, github }));
  await pump(1);
  // Agent Deck 4.0.0 (NOT-1393): Dealer does no Deck authorization. The
  // reviewer job carries only the profile deckId (the Runner job binds it by
  // the local MCP header) — no coordinator preflight, grant or MCP config.
  assert.ok(spawnInput, "the reviewer job reaches spawn with no coordinator-side Deck call");
  assert.equal(spawnInput.deckId, TEST_DECK_ID, "the reviewer job carries the profile deckId");
  assert.equal(spawnInput.mcpConfigPath, undefined, "no MCP config material on the reviewer spawn");
  assert.equal(spawnInput.mcpEnv, undefined, "no MCP env material on the reviewer spawn");
  assert.equal("deckGrant" in spawnInput, false, "no grant on the reviewer spawn");

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "final_review");
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "final_review");
  assert.ok(action, "expected a final_review human action");

  const revSession = listWorkerSessionsForIssue(issueId).find((s) => s.role === "reviewer")!;
  assert.equal(revSession.status, "done");

  const kinds = listArtifactsForIssue(issueId).map((a) => a.kind);
  assert.ok(kinds.includes("reviewer_transcript"));
  const published = listArtifactsForIssue(issueId).find((a) => a.kind === "review_published");
  assert.ok(published);
  assert.equal(JSON.parse(published!.contentJson!).event, "APPROVE");

  const usage = listUsageEventsForIssue(issueId).filter((u) => u.role === "reviewer");
  assert.equal(usage.length, 1);
  assert.equal(usage[0].workerSessionId, revSession.id);
});

test("Runner-capped reviewer client: Dealer cancels the queued job and takes the usage-cap path with Runner's reset", async (t) => {
  // NOT-1419 evidence: Runner queued every Codex job with "usage limited
  // (capped) until …" while Dealer's own probe said the client was
  // available, so the reviewer job sat queued ~20 h. Runner owns capacity.
  const { createRemoteSpawn } = await import("./runner-spawn.js");
  const { resolveRuntimeAvailability } = await import("../capacity/live-probe.js");
  const { clearRuntimeAvailability } = await import("../repository/runtime-availability.js");
  // The recorded cap row and probe stub must not leak into later tests.
  t.after(() => {
    clearRuntimeAvailability("claude_code");
    stubUnknownLiveProbe();
  });
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const reviewerBefore = getIssue(issueId)!.reviewerAgentId;

  // Dealer's local probe disagrees with Runner: it reports the client available.
  resetLiveProbeStateForTests();
  setLiveProbeForTests(async () => ({
    status: "available",
    accountId: null,
    resetAt: null,
    providerMessage: null,
    observedAt: new Date().toISOString(),
  }));
  const until = new Date(Date.now() + 20 * 60 * 60_000).toISOString();
  const runnerReason = `waiting: vps: claude: usage limited (capped) until ${until}`;
  const cancels: string[] = [];
  let gets = 0;
  const queued = (jobId: string) => ({
    jobId,
    status: "queued" as const,
    cursor: 0,
    events: [],
    queuedAtRunner: new Date().toISOString(),
    queuedReason: runnerReason,
    result: null,
    error: runnerReason,
  });
  const remote = createRemoteSpawn(
    {
      async submit(job) {
        return queued(job.jobId);
      },
      async get(jobId) {
        // Bounded stand-in for "stays queued until the reset".
        if (++gets > 20) throw new Error("job still queued at Runner after 20 polls");
        return queued(jobId);
      },
      async cancel(jobId) {
        cancels.push(jobId);
      },
    },
    { pollIntervalMs: 1 }
  );
  const spawn: ReviewerSpawnFn = (input) => remote({ ...input, role: "reviewer" });
  let outcome: Awaited<ReturnType<typeof runReviewerEffect>> | undefined;
  let effectError: unknown;
  registerEffectHandler("reviewer", async (ctx) => {
    try {
      outcome = await runReviewerEffect(ctx, { spawn, github });
      return outcome;
    } catch (err) {
      effectError = err;
      throw err;
    }
  });
  await pump(1);

  assert.equal(effectError, undefined, `reviewer effect must not wait out the Runner queue: ${String(effectError)}`);
  assert.equal(outcome?.kind, "usage_capped", "a Runner-capped client is a usage cap, not a queued wait");
  assert.equal((outcome as { until?: string }).until, until, "the hold lasts until Runner's reset");
  assert.match((outcome as { reason?: string }).reason ?? "", /usage limited \(capped\) until/, "Runner's reason is shown");
  assert.equal(cancels.length, 1, "the never-started Runner job is cancelled, not left queued");
  const avail = await resolveRuntimeAvailability("claude_code");
  assert.equal(avail.available, false, "Dealer's capacity read follows Runner, not the local probe");
  assert.equal(avail.until, until);
  // Existing NOT-1257 behaviour: rerouted to a fallback reviewer or parked visibly.
  const after = getIssue(issueId)!;
  const rerouted = after.reviewerAgentId !== reviewerBefore;
  assert.ok(
    rerouted || after.status === "needs_human",
    `expected NOT-1257 fallback or a visible park, got status=${after.status} reviewer unchanged`
  );
});

test("NOT-575: the reviewer prompt carries the PR's live body as evidence", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  github.prBody = async () => "Implementation conclusion.\n\nProbe output:\n```\nSSO login OK\n```";
  await advanceToReviewing(issueId, github);
  let captured = "";
  const capturing: ReviewerSpawnFn = async (input) => {
    captured = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: capturing, github }));
  await pump(1);

  assert.match(captured, /## PR body \(live — evidence pasted there counts\)/);
  assert.match(captured, /SSO login OK/);
  assert.match(captured, /never escalate only because it lives here instead of in the diff/);
  assert.equal(getIssue(issueId)!.status, "final_review");
});

const NOT1251_FEATURE_DESCRIPTION = [
  "Build the widget.",
  "",
  "## Builder execution mode",
  "feature",
  "",
  "## Non-goals",
  "- Changing unrelated areas",
  "",
  "## Exit predicate",
  "The widget renders observably in the app.",
  "",
  "## One-PR stopping point",
  "Stop after the widget renders with its test.",
  "",
  "## Acceptance criteria",
  "- [ ] Widget renders",
  "",
].join("\n");

/** NOT-1251: the latest `red_first_proof` artifact (canonical NOT-1250 shape:
 * state/headSha at the artifact level, nested preFix/head, `exempt`) reaches
 * the reviewer prompt through `readRedFirstProof` — never a duplicate schema. */
test("NOT-1251: reviewer-effect passes the latest red_first_proof artifact into the prompt", async () => {
  const issueId = await makeIssue({ description: NOT1251_FEATURE_DESCRIPTION });
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const headSha = getIssue(issueId)!.headSha!;
  createIssueArtifact({
    issueId,
    kind: "red_first_proof",
    author: "system",
    content: {
      state: "present",
      headSha,
      proof: {
        entries: [
          {
            criterion: "Widget renders",
            test: "packages/server/src/coordinator/reviewer-effect.test.ts::widget renders red-first test",
            command: "node scripts/run-test-suite.mjs packages/server/src/coordinator/reviewer-effect.test.ts",
            preFix: { result: "fail", excerpt: "AssertionError: widget missing" },
            head: { result: "pass" },
          },
        ],
        exempt: [{ criterion: "Docs updated", reason: "docs-only change" }],
      },
    },
  });
  let captured = "";
  const capturing: ReviewerSpawnFn = async (input) => {
    captured = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: capturing, github }));
  await pump(1);

  assert.match(captured, /## Red-first proof/);
  assert.ok(captured.includes("widget renders red-first test"));
  assert.ok(captured.includes("AssertionError: widget missing"));
  assert.ok(captured.includes("docs-only change"));
  assert.ok(captured.includes(headSha));
  assert.ok(captured.includes("red-first-proof-missing"));
  assert.ok(captured.includes("red-first-proof-weak"));
  assert.equal(getIssue(issueId)!.status, "final_review");
});

/** NOT-1251 repair: when the recorded head differs from the reviewed head,
 * reviewer-effect computes the recorded..reviewed changed files itself
 * and the prompt renders that evidence —
 * here the entry's listed file changed after the proof was recorded. */
test("NOT-1251: reviewer-effect renders coordinator-verified changed files for a stale proof", async () => {
  const issueId = await makeIssue({ description: NOT1251_FEATURE_DESCRIPTION });
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const issue = getIssue(issueId)!;
  const headSha = issue.headSha!;
  const recordedSha = issue.baseSha!;
  assert.ok(recordedSha && recordedSha !== headSha, "test setup: recorded base must differ from head");
  createIssueArtifact({
    issueId,
    kind: "red_first_proof",
    author: "system",
    content: {
      state: "present",
      headSha: recordedSha,
      proof: {
        entries: [
          {
            criterion: "Widget renders",
            test: "feature.txt::widget renders red-first test",
            command: "node scripts/run-test-suite.mjs packages/server/src/coordinator/reviewer-effect.test.ts",
            preFix: { result: "fail", excerpt: "AssertionError: widget missing" },
            head: { result: "pass" },
          },
        ],
        exempt: [],
      },
    },
  });
  let captured = "";
  const capturing: ReviewerSpawnFn = async (input) => {
    captured = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: capturing, github }));
  await pump(1);

  assert.match(captured, /## Red-first proof/);
  assert.ok(captured.includes(recordedSha), "recorded head SHA must render");
  assert.ok(captured.includes(headSha), "reviewed head SHA must render");
  assert.match(captured, /Coordinator-verified/);
  assert.ok(captured.includes("feature.txt"), "changed file since the recorded head must render");
  assert.match(captured, /CHANGED since the recorded head/);
  assert.equal(getIssue(issueId)!.status, "final_review");
});

test("NOT-575: the reviewer prompt carries recorded operator attestations as evidence", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const headSha = getIssue(issueId)!.headSha!;
  createIssueArtifact({
    issueId,
    kind: "operator_verification",
    author: "human",
    content: {
      headSha,
      note: "SSO login OK — dashboard shown.",
      verifiedBy: "op",
      verifiedAt: new Date().toISOString(),
      criteria: ["Operator signs in with SSO [operator]"],
    },
  });
  let captured = "";
  const capturing: ReviewerSpawnFn = async (input) => {
    captured = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: capturing, github }));
  await pump(1);

  assert.match(captured, /## Operator attestations \(recorded results count as evidence\)/);
  assert.match(captured, /SSO login OK — dashboard shown/);
  assert.match(captured, /never escalate for evidence an attestation below already provides/);
  assert.match(captured, /this head/);
  assert.equal(getIssue(issueId)!.status, "final_review");
});

test("draft-skip CI runs before review and the reviewer sees the result for the published head", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  const { createGithubAdapter } = await import("../adapters/github.js");
  let draft = true;
  const cli = createGithubAdapter(async (args) => {
    if (args[1] === "create") {
      draft = args.includes("--draft");
      return { stdout: "https://github.com/o/r/pull/100" };
    }
    assert.equal(args[1], "view");
    return { stdout: JSON.stringify({ number: 100, url: "https://github.com/o/r/pull/100" }) };
  });
  const recordPr = github.createDraftPr;
  github.createDraftPr = async (input) => {
    const result = await cli.createDraftPr(input);
    assert.ok(result.ok);
    return recordPr(input);
  };
  const view = github.viewPr;
  github.viewPr = async (input) => {
    const pr = await view(input);
    return pr && { ...pr, isDraft: draft };
  };
  github.checksSnapshot = async () => draft ? "skipped" : "success";
  await advanceToReviewing(issueId, github);

  let captured = "";
  const capturing: ReviewerSpawnFn = async (input) => {
    captured = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: capturing, github }));
  await pump(1);
  const head = getIssue(issueId)!.headSha!.slice(0, 8);
  assert.ok(captured.includes(`success (at ${head})`), `expected CI success for ${head}, draft=${draft}`);
  assert.equal(getIssue(issueId)!.status, "final_review");
});

test("NOT-1403: an existing draft PR is marked ready before review and the reviewer sees completed checks for the final head", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  // Existing-draft fixture: unlike the create-time path above, this PR was
  // opened as a draft (fakeGithub always drafts) and its checks read
  // "skipped" while draft. The coordinator must mark it ready itself and
  // wait for the ready-head run — never hand skipped evidence to review,
  // and never raise an operator_verification action asking a human to.
  let draft = true;
  let markReadyCalls = 0;
  const view = github.viewPr;
  github.viewPr = async (input) => {
    const pr = await view(input);
    return pr && { ...pr, isDraft: draft };
  };
  github.markPrReady = async () => {
    markReadyCalls++;
    draft = false;
  };
  github.checksSnapshot = async () => (draft ? "skipped" : "success");
  await advanceToReviewing(issueId, github);

  assert.equal(markReadyCalls, 1, "coordinator marked the existing draft ready at publish");
  assert.equal(draft, false);
  const headSha = getIssue(issueId)!.headSha!;
  const evidence = listArtifactsForIssue(issueId).find((a) => a.kind === "checks_evidence");
  assert.ok(evidence, "the ready-head poll persists checks_evidence");
  assert.equal(JSON.parse(evidence!.contentJson!).snapshot, "success");
  assert.equal(JSON.parse(evidence!.contentJson!).headSha, headSha, "evidence is pinned to the final head");
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.actionType === "operator_verification").length,
    0,
    "skipped-on-draft CI raises no operator_verification action"
  );

  let captured = "";
  const capturing: ReviewerSpawnFn = async (input) => {
    captured = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: capturing, github }));
  await pump(1);

  assert.ok(
    captured.includes(`success (at ${headSha.slice(0, 8)})`),
    `expected completed CI for the final head in the reviewer prompt, draft=${draft}`
  );
  assert.ok(!captured.includes("skipped (at"), "the reviewer never receives the stale skipped draft snapshot");
  assert.equal(markReadyCalls, 1, "promotion happens once, before review");
  assert.equal(getIssue(issueId)!.status, "final_review");
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.actionType === "operator_verification").length,
    0
  );
});

test("NOT-1403 repair: ready-head checks that never complete defer review instead of spawning on stale evidence", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  let draft = false;
  let markReadyCalls = 0;
  const view = github.viewPr;
  github.viewPr = async (input) => {
    const pr = await view(input);
    return pr && { ...pr, isDraft: draft };
  };
  github.markPrReady = async () => {
    markReadyCalls++;
    draft = false;
  };
  await advanceToReviewing(issueId, github);
  const headSha = getIssue(issueId)!.headSha!;
  const item = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxFactory = reviewerCtxFactory(issueId);
  setWorkItemLease(item.id, "token-checks-wait");

  let spawnCalls = 0;
  const spySpawn: ReviewerSpawnFn = async (input) => {
    spawnCalls++;
    return verdictSpawn({ verdict: "approved" })(input);
  };

  // The PR was re-drafted by hand after the developer handoff, and marking
  // it ready itself fails: review must wait (checks_pending deferral),
  // never spawn on the previously recorded evidence.
  draft = true;
  github.markPrReady = async () => {
    markReadyCalls++;
    throw new Error("gh pr ready failed");
  };
  const failedReady = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: spySpawn,
    github,
  });
  assert.equal(failedReady.kind, "checks_pending", "a failed ready operation defers review");
  assert.equal(spawnCalls, 0, "reviewer must not spawn when ready-head checks are unproven");
  if (failedReady.kind === "checks_pending") {
    assert.deepEqual(
      routeReviewerOutcome(failedReady, { currentRound: 1, maxReviewRounds: 3, infraAttempts: 0, maxInfraAttempts: 3 }, headSha),
      { next: "defer_work", reason: failedReady.reason }
    );
  }

  // Ready promotion succeeds but no ready-head run ever starts (the rollup
  // keeps showing the stale skipped draft snapshot): still no spawn.
  github.markPrReady = async () => {
    markReadyCalls++;
    draft = false;
  };
  github.checksSnapshot = async () => "skipped";
  const skippedWait = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: spySpawn,
    github,
  });
  assert.equal(skippedWait.kind, "checks_pending", "a persistent skipped snapshot after ready defers review");
  assert.equal(spawnCalls, 0, "reviewer must not spawn on a stale skipped snapshot");
  assert.ok(markReadyCalls >= 2, "coordinator attempted the draft→ready promotion");

  // Unpinned terminal evidence (a legacy/malformed artifact with no headSha)
  // is not proof for the pinned head: if the live PR read then fails, review
  // must defer instead of proceeding to final review on that evidence.
  const wrappedView = github.viewPr;
  createIssueArtifact({
    issueId,
    kind: "checks_evidence",
    author: "system",
    content: { snapshot: "success", prNumber: getIssue(issueId)!.prNumber },
  });
  github.viewPr = async () => {
    throw new Error("gh pr view failed");
  };
  const unpinnedWait = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: spySpawn,
    github,
  });
  assert.equal(unpinnedWait.kind, "checks_pending", "unpinned terminal evidence defers review when the PR cannot be read");
  assert.equal(spawnCalls, 0, "reviewer must not spawn on unpinned terminal evidence");
  github.viewPr = wrappedView;

  // The deferred retry (payload carries checksWaitStartedAt) re-polls the
  // now-ready PR and only then spawns, with completed checks for the
  // pinned head in the prompt.
  github.checksSnapshot = async () => "success";
  let captured = "";
  const capturing: ReviewerSpawnFn = async (input) => {
    captured = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  const retryCtx = ctxFactory("token-checks-wait");
  const waitStartedAt = skippedWait.kind === "checks_pending" ? skippedWait.waitStartedAt : new Date().toISOString();
  retryCtx.workItem = {
    ...retryCtx.workItem,
    payloadJson: JSON.stringify({
      ...(JSON.parse(retryCtx.workItem.payloadJson ?? "{}") as Record<string, unknown>),
      checksWaitStartedAt: waitStartedAt,
    }),
  };
  const retried = await runReviewerEffect(retryCtx, { spawn: capturing, github });
  assert.equal(retried.kind, "verdict");
  assert.ok(
    captured.includes(`success (at ${headSha.slice(0, 8)})`),
    "the deferred retry reviews only with completed checks for the pinned head"
  );
  assert.equal(
    listHumanActionsForIssue(issueId).filter((a) => a.actionType === "operator_verification").length,
    0,
    "waiting for ready-head CI never raises an operator_verification action"
  );

  // Readable, already-ready PR with an unpinned legacy success artifact as
  // the latest evidence: the summary path must not present that artifact as
  // this head's CI, and the gate must not wave it through — it re-polls the
  // ready PR and only then spawns, with checks pinned to the reviewed head.
  draft = false;
  github.checksSnapshot = async () => "success";
  createIssueArtifact({
    issueId,
    kind: "checks_evidence",
    author: "system",
    content: { snapshot: "success", prNumber: getIssue(issueId)!.prNumber },
  });
  const evidenceCountBeforeReadyPoll = listArtifactsForIssue(issueId).filter((a) => a.kind === "checks_evidence").length;
  let capturedReady = "";
  const capturingReady: ReviewerSpawnFn = async (input) => {
    capturedReady = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  const readyOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: capturingReady,
    github,
  });
  assert.equal(readyOutcome.kind, "verdict", "already-ready PR reviews only after a fresh ready-head poll replaces unpinned evidence");
  assert.ok(
    !capturedReady.includes("## CI checks\nsuccess\n"),
    "unpinned legacy success is never presented as the reviewed head's CI"
  );
  assert.ok(
    capturedReady.includes(`success (at ${headSha.slice(0, 8)})`),
    "final review receives checks pinned to the reviewed head"
  );
  assert.equal(
    listArtifactsForIssue(issueId).filter((a) => a.kind === "checks_evidence").length,
    evidenceCountBeforeReadyPoll + 1,
    "the ready-head poll persists fresh pinned evidence"
  );

  // NOT-1403 repair round 4: the same readable, already-ready PR with an
  // unpinned legacy success artifact, but now the ready-head poll never
  // completes (the rollup stays "skipped"). The gate must NOT proceed on
  // the unpinned artifact — review defers as checks_pending without ever
  // spawning, so the bare `{snapshot: "success"}` artifact can never reach
  // the reviewer prompt as this head's CI proof. (On the pre-repair gate
  // this segment spawned immediately with a plain "success" summary.)
  draft = false;
  github.checksSnapshot = async () => "skipped";
  createIssueArtifact({
    issueId,
    kind: "checks_evidence",
    author: "system",
    content: { snapshot: "success", prNumber: getIssue(issueId)!.prNumber },
  });
  let readySpawnCalls = 0;
  const spyReadySpawn: ReviewerSpawnFn = async (input) => {
    readySpawnCalls++;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  const unpinnedReadyOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: spyReadySpawn,
    github,
  });
  assert.equal(
    unpinnedReadyOutcome.kind,
    "checks_pending",
    "already-ready PR with only unpinned evidence and an incomplete ready-head poll defers review"
  );
  assert.equal(
    readySpawnCalls,
    0,
    "reviewer must not spawn on unpinned evidence presented as this head's CI"
  );

  // Once the ready-head poll completes, the deferred retry spawns only
  // with checks pinned by exact headSha to the reviewed head — never the
  // bare unpinned "success".
  github.checksSnapshot = async () => "success";
  let capturedReadyRetry = "";
  const capturingReadyRetry: ReviewerSpawnFn = async (input) => {
    capturedReadyRetry = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  const readyRetryOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: capturingReadyRetry,
    github,
  });
  assert.equal(readyRetryOutcome.kind, "verdict", "already-ready PR reviews after the ready-head poll completes");
  assert.ok(
    !capturedReadyRetry.includes("## CI checks\nsuccess\n"),
    "unpinned legacy success is never presented as the reviewed head's CI"
  );
  assert.ok(
    capturedReadyRetry.includes(`success (at ${headSha.slice(0, 8)})`),
    "final review receives checks pinned to the reviewed head"
  );

  // NOT-1403 repair round 5: the same readable, already-ready PR, but now
  // the latest evidence is PINNED skipped for the reviewed head
  // ({snapshot: "skipped", headSha}). A pin alone is not terminal proof:
  // skipped checks never ran, so the gate must re-poll the ready PR instead
  // of proceeding straight to final review on the pinned skipped snapshot.
  // While the poll still reads "skipped" review defers without spawning;
  // once the poll completes, review spawns with the completed success for
  // the pinned head — never the stale skipped snapshot.
  draft = false;
  github.checksSnapshot = async () => "skipped";
  createIssueArtifact({
    issueId,
    kind: "checks_evidence",
    author: "system",
    content: { snapshot: "skipped", prNumber: getIssue(issueId)!.prNumber, headSha },
  });
  let pinnedSkippedSpawnCalls = 0;
  const spyPinnedSkippedSpawn: ReviewerSpawnFn = async (input) => {
    pinnedSkippedSpawnCalls++;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  const pinnedSkippedOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: spyPinnedSkippedSpawn,
    github,
  });
  assert.equal(
    pinnedSkippedOutcome.kind,
    "checks_pending",
    "already-ready PR with pinned skipped evidence polls instead of proceeding to review"
  );
  assert.equal(pinnedSkippedSpawnCalls, 0, "reviewer must not spawn on pinned skipped evidence");

  github.checksSnapshot = async () => "success";
  let capturedPinnedSkipped = "";
  const capturingPinnedSkipped: ReviewerSpawnFn = async (input) => {
    capturedPinnedSkipped = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  const pinnedSkippedRetryOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: capturingPinnedSkipped,
    github,
  });
  assert.equal(pinnedSkippedRetryOutcome.kind, "verdict", "already-ready PR reviews after the ready-head poll completes");
  assert.ok(
    capturedPinnedSkipped.includes(`success (at ${headSha.slice(0, 8)})`),
    "final review receives checks pinned to the reviewed head"
  );
  assert.ok(!capturedPinnedSkipped.includes("skipped (at"), "the reviewer never receives the pinned skipped snapshot");

  // NOT-1825: a workflow-bearing base with pending checks still defers
  // review — the zero-workflow completion below must never wave pending CI
  // through. Pinned `none` evidence forces the ready-head poll on this
  // already-ready PR (none is non-terminal, like skipped above).
  draft = false;
  createIssueArtifact({
    issueId,
    kind: "checks_evidence",
    author: "system",
    content: { snapshot: "none", prNumber: getIssue(issueId)!.prNumber, headSha },
  });
  github.checksSnapshot = async () => "pending";
  github.baseWorkflowScan = async () => ({ workflowCount: 1, hasPullRequestWorkflow: true });
  let pendingSpawnCalls = 0;
  const pendingOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: async (input) => {
      pendingSpawnCalls++;
      return verdictSpawn({ verdict: "approved" })(input);
    },
    github,
  });
  assert.equal(pendingOutcome.kind, "checks_pending", "pending checks on a workflow-bearing base defer review");
  assert.equal(pendingSpawnCalls, 0, "reviewer must not spawn while checks are pending");
  if (pendingOutcome.kind === "checks_pending") {
    assert.deepEqual(
      routeReviewerOutcome(pendingOutcome, { currentRound: 1, maxReviewRounds: 3, infraAttempts: 0, maxInfraAttempts: 3 }, headSha),
      { next: "defer_work", reason: pendingOutcome.reason }
    );
  }

  // NOT-1825 regression: zero workflow YAML files confirmed on the trusted
  // base plus a `none` rollup starts review on the FIRST gate evaluation —
  // no checks_pending deferral and no cap wait — with complete-with-none
  // evidence pinned to the reviewed head. Merge stays gated on approval:
  // before any verdict the pending outcome defers, and the approved verdict
  // routes to final_review (manual merge) or auto_merge (opted-in) only.
  github.baseWorkflowScan = async () => ({ workflowCount: 0, hasPullRequestWorkflow: false });
  github.checksSnapshot = async () => "none";
  let capturedNone = "";
  const noneOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: async (input) => {
      capturedNone = input.prompt;
      return verdictSpawn({ verdict: "approved" })(input);
    },
    github,
  });
  assert.equal(noneOutcome.kind, "verdict", "zero workflows + none starts review on the first gate evaluation");
  assert.ok(
    capturedNone.includes(`none (at ${headSha.slice(0, 8)})`) && capturedNone.includes("checks complete with none"),
    "reviewer receives complete-with-none evidence for the pinned head"
  );
  const noneEvidence = latestIssueArtifact(issueId, "checks_evidence");
  assert.ok(noneEvidence, "zero-workflow completion persists checks_evidence");
  const noneEvidenceBody = JSON.parse(noneEvidence.contentJson!);
  assert.equal(noneEvidenceBody.snapshot, "none");
  assert.equal(noneEvidenceBody.headSha, headSha, "complete-with-none evidence is pinned to the reviewed head");
  assert.equal(noneEvidenceBody.baseWorkflowCount, 0);
  if (noneOutcome.kind === "verdict") {
    assert.deepEqual(
      routeReviewerOutcome(
        noneOutcome,
        { currentRound: 1, maxReviewRounds: 3, infraAttempts: 0, maxInfraAttempts: 3, autoMerge: false },
        headSha
      ),
      { next: "final_review" },
      "approved + none evidence still requires the final human approval before merge"
    );
    assert.deepEqual(
      routeReviewerOutcome(
        noneOutcome,
        { currentRound: 1, maxReviewRounds: 3, infraAttempts: 0, maxInfraAttempts: 3, autoMerge: true },
        headSha
      ),
      { next: "auto_merge" },
      "after approval, an auto-merge issue can proceed to merge (other safeguards unchanged)"
    );
  }

  // NOT-1825: the same zero-workflow completion when the poll times out
  // with `none` as its last snapshot (streak not yet confirmed).
  const prevPollTimeout = process.env.CHECKS_POLL_TIMEOUT_MS;
  process.env.CHECKS_POLL_TIMEOUT_MS = "0";
  try {
    let capturedTimeoutNone = "";
    const timeoutNoneOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
      spawn: async (input) => {
        capturedTimeoutNone = input.prompt;
        return verdictSpawn({ verdict: "approved" })(input);
      },
      github,
    });
    assert.equal(timeoutNoneOutcome.kind, "verdict", "timeout with last snapshot none + zero workflows starts review");
    assert.ok(capturedTimeoutNone.includes("checks complete with none"), "timeout-none completion also presents complete-with-none evidence");
  } finally {
    if (prevPollTimeout === undefined) delete process.env.CHECKS_POLL_TIMEOUT_MS;
    else process.env.CHECKS_POLL_TIMEOUT_MS = prevPollTimeout;
  }

  // NOT-1825: a failed poll is unchanged by the zero-workflow scan — it
  // still proceeds on terminal failure evidence, never on none.
  github.checksSnapshot = async () => "failure";
  let capturedFailure = "";
  const failureOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: async (input) => {
      capturedFailure = input.prompt;
      return verdictSpawn({ verdict: "approved" })(input);
    },
    github,
  });
  assert.equal(failureOutcome.kind, "verdict", "failed checks still proceed on terminal failure evidence");
  assert.ok(capturedFailure.includes(`failure (at ${headSha.slice(0, 8)})`), "reviewer receives the failure evidence for the pinned head");

  // NOT-1825: workflows exist on the trusted base but none triggers on
  // pull_request (hasPullRequestWorkflow=false alone covers this case as
  // well as zero workflows) — checks can never arrive, so the wait stands
  // and its reason, carried into the cap escalation, names that evidenced
  // cause with the PR and head (the end-to-end cap assertion is in the
  // dedicated NOT-1825 ceiling test below). Pinned `none` evidence forces
  // the ready-head poll (the failure segment above left terminal evidence).
  createIssueArtifact({
    issueId,
    kind: "checks_evidence",
    author: "system",
    content: { snapshot: "none", prNumber: getIssue(issueId)!.prNumber, headSha },
  });
  github.checksSnapshot = async () => "none";
  github.baseWorkflowScan = async () => ({ workflowCount: 2, hasPullRequestWorkflow: false });
  let nonPrSpawnCalls = 0;
  const nonPrOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: async (input) => {
      nonPrSpawnCalls++;
      return verdictSpawn({ verdict: "approved" })(input);
    },
    github,
  });
  assert.equal(nonPrOutcome.kind, "checks_pending", "workflows without a pull_request trigger still wait, never spawn");
  assert.equal(nonPrSpawnCalls, 0);
  if (nonPrOutcome.kind === "checks_pending") {
    assert.match(nonPrOutcome.reason, /none trigger on pull_request/);
    assert.match(nonPrOutcome.reason, /last snapshot: none/);
    assert.ok(nonPrOutcome.reason.includes(`PR #${nonPrOutcome.prNumber}`), "the wait names the PR");
    assert.ok(nonPrOutcome.reason.includes(headSha), "the wait names the head");
    // The cap escalation carrying this reason is asserted end-to-end in
    // "NOT-1825: at the checks-wait ceiling ..." below.
  }

  // NOT-1825: an unknown/failed base scan waits fail-closed and reports
  // only the last observation — no guessed workflow cause.
  github.baseWorkflowScan = async () => {
    throw new Error("git ls-tree failed");
  };
  let unknownSpawnCalls = 0;
  const unknownOutcome = await runReviewerEffect(ctxFactory("token-checks-wait"), {
    spawn: async (input) => {
      unknownSpawnCalls++;
      return verdictSpawn({ verdict: "approved" })(input);
    },
    github,
  });
  assert.equal(unknownOutcome.kind, "checks_pending", "unknown workflow scan waits fail-closed");
  assert.equal(unknownSpawnCalls, 0);
  if (unknownOutcome.kind === "checks_pending") {
    assert.match(unknownOutcome.reason, /last snapshot: none/, "unknown scan reports the last observation");
    assert.doesNotMatch(unknownOutcome.reason, /none trigger on pull_request|zero workflows|no workflows/i, "unknown scan never guesses a cause");
  }
});

test("NOT-1890 repair: a resumed queued reviewer wait first seen running anchors running time at first observation, not the queued anchor", async () => {
  // The wait was deferred while queued for a runner (persisted
  // checksWaitStartedAt/checksQueuedSince anchors, 2 h 10 min ago — past the
  // 2 h running ceiling). Now the check is running but reports no started
  // time. The running anchor must be this first running observation — the
  // delayed detail observation below, not the poll start and never the
  // resumed queued anchor: reusing either would let the shared
  // deferral escalate `pending_ceiling` moments after the check started,
  // counting the whole queue as running time.
  const issueId = await makeIssue();
  let detailObservedMs = 0;
  const github = fakeGithub({ pendingDetail: { phase: "running", startedAt: null } });
  // Simulate the job leaving the runner queue near the END of a long poll
  // (up to CHECKS_POLL_TIMEOUT_MS, 10 min in production; 800 ms here): the
  // running detail is only observed after that delay, so an anchor taken at
  // poll start would retro-charge the queued interval to the running clock.
  github.checksPendingDetail = async () => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    detailObservedMs = Date.now();
    return { phase: "running" as const, startedAt: null };
  };
  await advanceToReviewing(issueId, github);
  github.checksSnapshot = async () => "pending";
  const item = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxFactory = reviewerCtxFactory(issueId);
  setWorkItemLease(item.id, "token-queued-then-running");

  let spawnCalls = 0;
  const spySpawn: ReviewerSpawnFn = async (input) => {
    spawnCalls++;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  const queuedSince = new Date(Date.now() - 130 * 60_000).toISOString();
  const ctx = ctxFactory("token-queued-then-running");
  ctx.workItem = {
    ...ctx.workItem,
    payloadJson: JSON.stringify({
      ...(JSON.parse(ctx.workItem.payloadJson ?? "{}") as Record<string, unknown>),
      checksWaitStartedAt: queuedSince,
      checksQueuedSince: queuedSince,
    }),
  };
  const beforeMs = Date.now();
  const outcome = await runReviewerEffect(ctx, { spawn: spySpawn, github });
  assert.equal(outcome.kind, "checks_pending", "a just-started check defers the review again, no spawn");
  assert.equal(spawnCalls, 0, "reviewer must not spawn while ready-head checks are running");
  if (outcome.kind === "checks_pending") {
    assert.equal(outcome.pendingPhase, "running");
    const pendingSinceMs = Date.parse(outcome.pendingSince ?? "");
    assert.ok(Number.isFinite(pendingSinceMs), "the running outcome carries a parseable pendingSince");
    assert.ok(
      detailObservedMs > 0 && pendingSinceMs >= detailObservedMs - 50,
      `pendingSince ${outcome.pendingSince} must be at/after the running-detail observation ` +
        `(${new Date(detailObservedMs).toISOString()}), not the poll start (~${new Date(beforeMs).toISOString()}) ` +
        `or the queued anchor ${queuedSince}`
    );
    assert.notEqual(outcome.pendingSince, queuedSince, "queue time is not retro-counted as running time");
  }
});

test("NOT-1890 repair: a reviewer wait first seen running on its FIRST poll anchors running time at the detail observation, not the poll start", async () => {
  // The first-poll case, reviewer side: no resumed payload, so no queued or
  // running anchor exists and `waitStartedAt` is only the gate-entry time.
  // The poll runs long (800 ms here for the production 10 min bound; the job
  // leaves the queue near its end) and the running detail reports no started
  // time. Anchoring at the gate-entry/poll-start time would charge the
  // in-poll queue interval to the running ceiling, escalating up to one poll
  // before two hours of actual running; the anchor must be the detail
  // observation.
  const issueId = await makeIssue();
  let detailObservedMs = 0;
  const github = fakeGithub({ pendingDetail: { phase: "running", startedAt: null } });
  await advanceToReviewing(issueId, github);
  github.checksPendingDetail = async () => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    detailObservedMs = Date.now();
    return { phase: "running" as const, startedAt: null };
  };
  github.checksSnapshot = async () => "pending";
  // The fake PR is a draft; with a promotion method present the gate engages
  // the ready-head poll on this first wait (a legacy adapter without
  // `markPrReady` and no resumed wait would proceed exactly as before).
  github.markPrReady = async () => {};
  // Pinned `none` evidence is non-terminal, so the ready-head gate polls on
  // this first wait (no resumed payload anchors to fall back on).
  const headSha = getIssue(issueId)!.headSha!;
  createIssueArtifact({
    issueId,
    kind: "checks_evidence",
    author: "system",
    content: { snapshot: "none", prNumber: getIssue(issueId)!.prNumber, headSha },
  });
  const item = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxFactory = reviewerCtxFactory(issueId);
  setWorkItemLease(item.id, "token-first-poll-running");

  let spawnCalls = 0;
  const spySpawn: ReviewerSpawnFn = async (input) => {
    spawnCalls++;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  const ctx = ctxFactory("token-first-poll-running");
  const payload = JSON.parse(ctx.workItem.payloadJson ?? "{}") as Record<string, unknown>;
  delete payload.checksWaitStartedAt;
  delete payload.checksQueuedSince;
  delete payload.checksRunningSince;
  ctx.workItem = { ...ctx.workItem, payloadJson: JSON.stringify(payload) };
  const beforeMs = Date.now();
  const outcome = await runReviewerEffect(ctx, { spawn: spySpawn, github });
  assert.equal(outcome.kind, "checks_pending", "a just-started check defers the review, no spawn");
  assert.equal(spawnCalls, 0, "reviewer must not spawn while ready-head checks are running");
  if (outcome.kind === "checks_pending") {
    assert.equal(outcome.pendingPhase, "running");
    const pendingSinceMs = Date.parse(outcome.pendingSince ?? "");
    assert.ok(Number.isFinite(pendingSinceMs), "the running outcome carries a parseable pendingSince");
    assert.ok(
      detailObservedMs > 0 && pendingSinceMs >= detailObservedMs - 50,
      `pendingSince ${outcome.pendingSince} must be at/after the running-detail observation ` +
        `(${new Date(detailObservedMs).toISOString()}), not the first poll's start (~${new Date(beforeMs).toISOString()})`
    );
  }
});

test("NOT-1825: at the checks-wait ceiling the policy_escalation action names why checks cannot arrive, the PR and the head", async () => {
  // A zero ceiling makes the very first checks wait already past the cap
  // (the NOT-311 developer pattern): the deferral reports escalated and
  // routeChecksWaitEscalation raises the policy_escalation human action.
  // Drive the real reviewer through pump() that far — asserting only the
  // formatter's string would not prove the action the operator sees
  // carries the evidenced cause.
  const prevCeiling = process.env.CHECKS_WAIT_CEILING_MS;
  process.env.CHECKS_WAIT_CEILING_MS = "0";
  try {
    const issueId = await makeIssue();
    const github = fakeGithub();
    let draft = false;
    const view = github.viewPr;
    github.viewPr = async (input) => {
      const pr = await view(input);
      return pr && { ...pr, isDraft: draft };
    };
    github.markPrReady = async () => {
      draft = false;
    };
    await advanceToReviewing(issueId, github);
    const headSha = getIssue(issueId)!.headSha!;
    const prNumber = getIssue(issueId)!.prNumber!;

    // Workflows exist on the trusted base but none triggers on
    // pull_request, and the rollup is none: checks can never arrive.
    // Pinned `none` evidence forces the ready-head poll on this
    // already-ready PR (none is non-terminal, like skipped above).
    createIssueArtifact({
      issueId,
      kind: "checks_evidence",
      author: "system",
      content: { snapshot: "none", prNumber, headSha },
    });
    github.checksSnapshot = async () => "none";
    github.baseWorkflowScan = async () => ({ workflowCount: 2, hasPullRequestWorkflow: false });
    let spawnCalls = 0;
    registerEffectHandler("reviewer", (ctx) =>
      runReviewerEffect(ctx, {
        spawn: async (input) => {
          spawnCalls++;
          return verdictSpawn({ verdict: "approved" })(input);
        },
        github,
      })
    );
    await pump(1);

    assert.equal(spawnCalls, 0, "reviewer must not spawn while checks can never arrive");
    assert.equal(getIssue(issueId)!.status, "needs_human", "the wait escalates at the ceiling");
    assert.equal(getIssue(issueId)!.infraAttempts, 0, "a ceiling escalation spends no infra attempt");
    const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation" && a.status === "open");
    assert.ok(action, "expected an open policy_escalation human action at the cap");
    assert.match(
      action!.reason,
      /none trigger on pull_request/,
      "the policy_escalation message names the evidenced reason checks cannot arrive"
    );
    assert.ok(action!.reason.includes(`PR #${prNumber}`), "the policy_escalation message names the PR");
    assert.ok(action!.reason.includes(headSha), "the policy_escalation message names the head");
  } finally {
    if (prevCeiling === undefined) delete process.env.CHECKS_WAIT_CEILING_MS;
    else process.env.CHECKS_WAIT_CEILING_MS = prevCeiling;
  }
});

test("NOT-1106: a skipped-on-draft checks poll hands off to review and the reviewer prompt says CI did not run", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub({ checks: "skipped" });
  // advanceToReviewing asserts the developer stage reached "reviewing": a skipped
  // poll hands the PR to review exactly as success did (no wait, no repair round).
  await advanceToReviewing(issueId, github);

  const evidence = listArtifactsForIssue(issueId).find((a) => a.kind === "checks_evidence");
  assert.ok(evidence, "the skipped poll still persists checks_evidence");
  assert.equal(JSON.parse(evidence!.contentJson!).snapshot, "skipped");

  const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
  const completed = listWorkflowEventsForIssue(issueId).find((e) => e.type === "checks.completed");
  assert.ok(completed, "the skipped poll still records the checks.completed milestone");
  assert.equal(JSON.parse(completed!.payloadJson ?? "{}").snapshot, "skipped");

  let captured = "";
  const capturing: ReviewerSpawnFn = async (input) => {
    captured = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: capturing, github }));
  await pump(1);

  const headSha = getIssue(issueId)!.headSha!;
  assert.match(
    captured,
    new RegExp(
      `skipped \\(at ${headSha.slice(0, 8)}\\) — CI did not run on this head; a skipped check never satisfies \\[ci\\] criteria`
    )
  );
  assert.equal(getIssue(issueId)!.status, "final_review");
});

test("same-identity fallback: GitHub rejecting APPROVE as a self-review still records the internal verdict and moves to final_review", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub({ rejectSelfReview: true });
  await advanceToReviewing(issueId, github);
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: verdictSpawn({ verdict: "approved" }), github }));
  await pump(1);

  assert.equal(getIssue(issueId)!.status, "final_review", "the internal verdict is the workflow authority, not the GitHub event");
  const published = listArtifactsForIssue(issueId).find((a) => a.kind === "review_published");
  assert.equal(JSON.parse(published!.contentJson!).event, "COMMENT");
  assert.equal(JSON.parse(published!.contentJson!).usedCommentFallback, true);
});

test("session_failed: a verdict reporting SHAs that don't match the coordinator-verified revision is rejected, not accepted", async () => {
  const issueId = await makeIssue({ maxInfraAttempts: 0 });
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: wrongShaSpawn, github }));
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human", "a wrong-SHA verdict must never reach final_review");
  assert.equal(issue.currentRound, 1, "a rejected verdict never consumes a round");
  assert.equal(github.publishCallCount(), 0, "a rejected verdict is never published");
});

test("session_failed: bounded infra retry re-queues a fresh reviewer session at the SAME pinned head before any escalation", async () => {
  const issueId = await makeIssue(); // default maxInfraAttempts: 3
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const before = getIssue(issueId)!;
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: garbageSpawn, github }));
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "reviewing", "one infra failure with attempts left retries, it does not escalate");
  assert.equal(issue.infraAttempts, 1);
  assert.equal(issue.currentRound, before.currentRound, "an infra retry never spends a review round");
  assert.equal(issue.headSha, before.headSha, "the retry is pinned to the SAME head, not a new one");
  assert.equal(
    listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer" && i.status === "pending").length,
    1
  );

  // Cost is incurred the moment the process runs — recorded even though the transcript
  // could not be parsed as a verdict (see reviewer-effect.ts: recorded before that check).
  // NOT-1548: both the first turn and its one verdict follow-up ran, so both turns'
  // cost is recorded (2 reviewer usage events for the one infra attempt).
  assert.equal(listUsageEventsForIssue(issueId).filter((u) => u.role === "reviewer").length, 2);
});

test("publish is idempotent: re-running the effect for the same PR/head (simulating a crash before the work item's completion CAS, then recovery) does not submit a second review", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);

  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease = reviewerCtxFactory(issueId);

  // Realistic: the first attempt holds "token-1" while it actually runs; recovery only
  // reclaims to "token-2" for the retry afterward (simulating the crash-and-recover).
  setWorkItemLease(workItem.id, "token-1");
  const first = await runReviewerEffect(ctxWithLease("token-1"), { spawn: verdictSpawn({ verdict: "approved" }), github });

  setWorkItemLease(workItem.id, "token-2");
  // Two genuinely independent reviewer sessions can disagree (they're two separate model
  // calls over the same diff) — this is exactly what round 3 found unhandled: the loser
  // must report what the winner actually published, not its own different verdict.
  const second = await runReviewerEffect(ctxWithLease("token-2"), {
    spawn: verdictSpawn({
      verdict: "changes_requested",
      findings: [{ fingerprint: "disagreement", severity: "blocking", title: "Second session found this", rationale: "..." }]}),
    github});

  assert.equal(first.kind, "verdict");
  assert.equal(second.kind, "verdict");
  assert.equal(github.publishCallCount(), 1, "GitHub must only actually be mutated once");
  if (first.kind === "verdict" && second.kind === "verdict") {
    assert.equal(second.result.verdict, first.result.verdict, "the loser must report the winner's verdict, not its own conflicting one");
    assert.deepEqual(second.result.findings, first.result.findings, "the loser must report the winner's findings, not its own");
  }
});

test("publish claim: a zombie holding a stale lease token can never win the publication claim — only the current lease holder can", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease = reviewerCtxFactory(issueId);

  // The zombie held "old-token" when its session started, but recovery has already
  // reclaimed the lease to "new-token" (the current holder) by the time the zombie
  // — delayed, e.g. a slow `gh` call earlier in its own flow — reaches the publish step.
  setWorkItemLease(workItem.id, "old-token");
  const zombieCtx = ctxWithLease("old-token");
  setWorkItemLease(workItem.id, "new-token");

  const zombieOutcome = await runReviewerEffect(zombieCtx, { spawn: verdictSpawn({ verdict: "approved" }), github });
  assert.equal(zombieOutcome.kind, "publish_failed", "a zombie whose lease was already reclaimed must never win the claim");
  assert.equal(github.publishCallCount(), 0, "the zombie must never actually call gh, no matter how the wall-clock timing falls");

  const currentOutcome = await runReviewerEffect(ctxWithLease("new-token"), { spawn: verdictSpawn({ verdict: "approved" }), github });
  assert.equal(currentOutcome.kind, "verdict", "the current lease holder — not the zombie — is the one that actually publishes");
  assert.equal(github.publishCallCount(), 1);
});

test("publish claim: a lease that has expired but recovery hasn't swept yet is not \"live\" just because status still says leased", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease = reviewerCtxFactory(issueId);

  // Same token, status still 'leased' — but lease_expires_at is already in the past.
  // Recovery's sweep hasn't run yet, so nothing has moved this row off 'leased', but the
  // lease itself is no longer actually held by anyone.
  setWorkItemLease(workItem.id, "expired-token", -60_000);
  const outcome = await runReviewerEffect(ctxWithLease("expired-token"), { spawn: verdictSpawn({ verdict: "approved" }), github });

  assert.equal(outcome.kind, "publish_failed", "an expired lease must never be treated as live, even with a matching token and status");
  assert.equal(github.publishCallCount(), 0, "an attempt resuming on an expired lease must never actually call gh");
});

test("publish claim: a stuck in-flight claim (prior holder never settles) is waited on, then given up on as publish_failed", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease = reviewerCtxFactory(issueId);

  // Simulates a prior lease holder that claimed publication and then never recorded any
  // outcome (crashed mid-flight, before ever calling `gh`) — the current holder must
  // wait, not immediately assume failure, but ultimately escalate rather than guess.
  setWorkItemLease(workItem.id, "old-token");
  assert.equal(claimReviewPublication(workItem.id, "old-token"), true);
  setWorkItemLease(workItem.id, "new-token");

  const outcome = await runReviewerEffect(ctxWithLease("new-token"), { spawn: verdictSpawn({ verdict: "approved" }), github });
  assert.equal(outcome.kind, "publish_failed", "a claim that never settles must escalate, never silently approve");
  assert.equal(github.publishCallCount(), 0, "this attempt must never call gh while the claim is held elsewhere");
});

test("publish claim: a prior claimant that recorded failure is safely reclaimed by the current lease holder and the review is published normally", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease = reviewerCtxFactory(issueId);

  // Simulates a prior lease holder that claimed publication and genuinely failed (its
  // own `gh` call errored) — the current holder taking over the lease must be able to
  // reclaim from `failed` and publish normally.
  setWorkItemLease(workItem.id, "old-token");
  assert.equal(claimReviewPublication(workItem.id, "old-token"), true);
  recordReviewPublishFailed(workItem.id);
  setWorkItemLease(workItem.id, "new-token");

  const outcome = await runReviewerEffect(ctxWithLease("new-token"), { spawn: verdictSpawn({ verdict: "approved" }), github });
  assert.equal(outcome.kind, "verdict", "reclaiming a failed prior claim must let publication proceed normally");
  assert.equal(github.publishCallCount(), 1);
});

test("large change follows normal approval without an operator hold", async () => {
  const issueId = await makeIssue({ autoMerge: true });
  const github = fakeGithub();

  const bigFileSpawn: SpawnFn = async (input) => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i} of a very large generated file`);
    fs.writeFileSync(path.join(input.cwd, "big.txt"), `${lines.join("\n")}\n`);
    git(input.cwd, "add", ".");
    git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "add a big file");
    return { exitCode: 0, transcript: "Implementation conclusion: added a big file.", logPath: "/dev/null", timedOut: false };
  };
  registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: bigFileSpawn, github }));
  startWorkflow(issueId);
  await pump(1);
  assert.equal(getIssue(issueId)!.status, "reviewing", "test setup: developer stage did not reach reviewing");

  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: verdictSpawn({ verdict: "approved" }), github }));
  await pump(1);

  assert.notEqual(getIssue(issueId)!.status, "final_review");
  const published = listArtifactsForIssue(issueId).find((a) => a.kind === "review_published");
  assert.equal(JSON.parse(published!.contentJson!).event, "APPROVE");
  assert.ok(!listArtifactsForIssue(issueId).some((a) => a.kind.includes("truncat")));
  assert.ok(!listHumanActionsForIssue(issueId).some((a) => a.actionType === "final_review"));
});

// NOT-1779 follow-up (1.11.1) regression: Dealer 1.11.0 failed every large
// review with "coverage gap: <path> lines 1-N (missing coverage ledger)" —
// a verdict without a "coverage" object was forced to changes_requested,
// its findings dropped and nothing published. The ledger gate is removed:
// a hunk-reviewed verdict with no coverage object is accepted and
// published, on the main turn and on the one verdict follow-up turn, and
// the review body discloses the coordinator-known scope.
for (const via of ["main turn", "verdict follow-up turn"] as const) {
  test(`NOT-1779 follow-up: a large-file review verdict with no coverage object is accepted and published (${via})`, async () => {
    const issueId = await makeIssue();
    const github = fakeGithub();
    const largeSpawn: SpawnFn = async (input) => {
      const lines = Array.from({ length: 7_500 }, (_, i) => `export const v${i} = ${i};`);
      fs.mkdirSync(path.join(input.cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(input.cwd, "src", "big.ts"), `${lines.join("\n")}\n`);
      fs.writeFileSync(path.join(input.cwd, "package-lock.json"), `{"lockfileVersion": 3}\n`);
      git(input.cwd, "add", ".");
      git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "add a large source file");
      return { exitCode: 0, transcript: "Implementation conclusion: added a large source file.", logPath: "/dev/null", timedOut: false };
    };
    registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: largeSpawn, github }));
    startWorkflow(issueId);
    await pump(1);
    assert.equal(getIssue(issueId)!.status, "reviewing", "test setup: developer stage did not reach reviewing");

    const prompts: string[] = [];
    const spawn: ReviewerSpawnFn = async (input) => {
      prompts.push(input.prompt);
      if (via === "verdict follow-up turn" && prompts.length === 1) {
        return { exitCode: 0, transcript: "Reviewed the hunks of src/big.ts; writing the verdict next.", logPath: "/dev/null", timedOut: false };
      }
      return verdictSpawn({ verdict: "approved" })(input);
    };
    registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn, github }));
    await pump(1);

    assert.equal(prompts.length, via === "main turn" ? 1 : 2);
    assert.equal(github.publishCallCount(), 1, "the verdict is published");
    const published = listArtifactsForIssue(issueId).find((a) => a.kind === "review_published");
    assert.equal(JSON.parse(published!.contentJson!).event, "APPROVE");
    const body = github.publishedBodies()[0]!;
    assert.doesNotMatch(body, /coverage gap|missing coverage ledger|incomplete review/);
    assert.match(body, /Paths in scope \(1\):\n- `src\/big\.ts`/);
    assert.match(body, /Exempt — generated, lock or vendored, skimmed by stat \(1\):\n- `package-lock\.json`/);
    assert.doesNotMatch(prompts[0]!, /Read every changed file in full/);
    assert.doesNotMatch(prompts[0]!, /checkout-coverage/);
    assert.match(prompts[0]!, /Review every changed hunk/);
    assert.equal(getIssue(issueId)!.status, "final_review");
  });
}

test("large change with a blocking finding still goes to repair", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();

  const bigFileSpawn: SpawnFn = async (input) => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i} of a very large generated file`);
    fs.writeFileSync(path.join(input.cwd, "big.txt"), `${lines.join("\n")}\n`);
    git(input.cwd, "add", ".");
    git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "add a big file");
    return { exitCode: 0, transcript: "Implementation conclusion: added a big file.", logPath: "/dev/null", timedOut: false };
  };
  registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: bigFileSpawn, github }));
  startWorkflow(issueId);
  await pump(1);

  const finding = {
    fingerprint: "missing-schema",
    severity: "blocking" as const,
    title: "Shared schema omitted",
    rationale: "The required shared schema is missing.",
  };
  // Fixture B: model reported approved despite blocking.
  registerEffectHandler("reviewer", (ctx) =>
    runReviewerEffect(ctx, {
      spawn: verdictSpawn({ verdict: "approved", findings: [finding] }),
      github,
    })
  );
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "repairing", "Fixture B: blocking finding → automatic repair");
  assert.equal(issue.currentRound, 2);
  const findings = listFindingsForIssue(issueId);
  assert.deepEqual(
    findings.map(({ fingerprint, severity, title, rationale }) => ({ fingerprint, severity, title, rationale })),
    [finding]
  );
  assert.ok(!listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation"));
});

test("NOT-1377: a checkout failure retries without publishing a change request", async () => {
  const issueId = await makeIssue({ maxInfraAttempts: 3 });
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const spawn: ReviewerSpawnFn = async (input) => {
    const response = await verdictSpawn({ verdict: "escalated" })(input);
    response.transcript = response.transcript.replace("Assessed.", "not reviewed: checkout failure — wrong HEAD");
    return response;
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn, github }));
  await pump(1);
  assert.equal(github.publishCallCount(), 0);
  assert.equal(getIssue(issueId)!.infraAttempts, 1);
  assert.equal(getIssue(issueId)!.currentRound, 1);
  assert.ok(listWorkItemsForIssue(issueId).some((i) => i.kind === "reviewer" && i.status === "pending"));
});

for (const operation of ["listChangedFiles", "diffShortstat"] as const) {
  test(`NOT-1377: ${operation} failure ends the session before reviewer dispatch`, async () => {
    const issueId = await makeIssue();
    const github = fakeGithub();
    await advanceToReviewing(issueId, github);
    const item = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
    const ctx = reviewerCtxFactory(issueId);
    setWorkItemLease(item.id, "change-set");
    let spawned = false;
    const outcome = await runReviewerEffect(ctx("change-set"), {
      github,
      [operation]: async () => { throw new Error("git failed"); },
      spawn: async () => { spawned = true; throw new Error("unexpected spawn"); },
    });
    assert.equal(spawned, false);
    assert.deepEqual(outcome, { kind: "session_failed", reason: "reviewer change set could not be computed: git failed" });
  });
}

test("changes_requested: findings thread onto the issue and a fresh developer repair round is queued", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const finding = { fingerprint: "missing-test", severity: "blocking" as const, title: "No test", rationale: "Add one." };
  const spawn: ReviewerSpawnFn = async (input) => {
    const shas = shasFromPrompt(input.prompt);
    const events = [
      { kind: "workspace", status: "prepared" },
      { kind: "message", text: "Reviewing }{ the change." },
      { kind: "message", text: reviewerTranscript({ ...shas, verdict: "changes_requested", findings: [finding] }) },
      { kind: "result" },
      { kind: "tool", text: reviewerTranscript({ ...shas, verdict: "approved" }) },
      { kind: "log", text: "Finished with result: success" },
    ];
    // Existing Runner session logs have no separators, even across polls.
    const transcript = events.map((event) => JSON.stringify({ runtime: "codex", ...event })).join("");
    return { exitCode: 0, transcript, logPath: "/dev/null", timedOut: false };
  };
  registerEffectHandler("reviewer", async (ctx) => {
    const outcome = await runReviewerEffect(ctx, { spawn, github });
    assert.equal(outcome.kind, "verdict");
    if (outcome.kind === "verdict") assert.equal(outcome.result.verdict, "changes_requested");
    return outcome;
  });
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "repairing");
  assert.equal(issue.currentRound, 2);
  assert.equal(listWorkItemsForIssue(issueId).filter((i) => i.kind === "developer" && i.round === 2).length, 1);

  const findings = listFindingsForIssue(issueId);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].fingerprint, "missing-test");
  assert.equal(findings[0].status, "open");
});

test("escalated with a product scope question opens product_scope_decision", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  registerEffectHandler("reviewer", (ctx) =>
    runReviewerEffect(ctx, { spawn: verdictSpawn({ verdict: "escalated", productScopeQuestion: "Should this support X?" }), github })
  );
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "product_scope_decision");
  assert.ok(action);
  assert.equal(action!.reason, "Should this support X?");
});

test("escalated with no product scope question remaps to automatic repair (NOT-150)", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: verdictSpawn({ verdict: "escalated" }), github }));
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "repairing");
  assert.ok(!listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation"));
});

test("stale: a head that moved since the reviewer was queued is re-reviewed at the new head, not silently published against the old one", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const branch = issueBranchName(issueId);

  // Simulate a race: another push lands on the branch after this reviewer item was
  // enqueued (pinned to the old head) but before its session runs.
  const other = freshOtherClone("dealer-reveff-race-");
  git(other, "fetch", "-q", "origin", branch);
  git(other, "checkout", "-q", branch);
  fs.writeFileSync(path.join(other, "race.txt"), "x");
  git(other, "add", ".");
  git(other, "-c", "user.email=race@test", "-c", "user.name=Race", "commit", "-q", "-m", "concurrent push");
  git(other, "push", "-q", "origin", branch);
  const newHead = git(other, "rev-parse", "HEAD");
  fs.rmSync(other, { recursive: true, force: true });

  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: verdictSpawn({ verdict: "approved" }), github }));
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "reviewing", "a stale re-review stays in reviewing, not final_review");
  assert.equal(issue.headSha, newHead);
  const items = listWorkItemsForIssue(issueId).filter((i) => i.kind === "reviewer");
  assert.equal(items.filter((i) => i.status === "pending").length, 1, "a fresh reviewer item is queued at the new head");
  assert.ok(listArtifactsForIssue(issueId).find((a) => a.kind === "stale_review_evidence"));
});

test("session_failed: an unparseable transcript escalates without consuming a round", async () => {
  const issueId = await makeIssue({ maxInfraAttempts: 0 });
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: garbageSpawn, github }));
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  assert.equal(issue.currentRound, 1, "a failed reviewer session never consumes a round");
  assert.ok(listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation"));
  const rev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "reviewer")!;
  assert.equal(rev.status, "failed");
});

test("NOT-1548: a clean-exit turn holding a createPlanRequestQuery call and prose but no JSON verdict gets exactly one verdict follow-up; its verdict publishes with infraAttempts unchanged", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const infraBefore = getIssue(issueId)!.infraAttempts;
  const prompts: string[] = [];
  let calls = 0;
  const planThenVerdict: ReviewerSpawnFn = async (input) => {
    calls++;
    prompts.push(input.prompt);
    if (calls === 1) {
      // Modelled on the NOT-1545 Cursor NDJSON: the model called the plan
      // tool, ended its turn with prose, and printed no JSON verdict.
      const transcript =
        [
          JSON.stringify({ type: "system", subtype: "init", sessionId: "chat-not1548-fixture" }),
          JSON.stringify({
            type: "tool_call",
            tool: { name: "createPlanRequestQuery", parameters: { title: "Review plan" } },
          }),
          JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: "Here is my review plan. I will inspect the diff next." }] },
          }),
          JSON.stringify({ type: "result", subtype: "success", result: "Plan created — reviewing the change now." }),
        ].join("\n") + "\n";
      return { exitCode: 0, transcript, logPath: "/dev/null", timedOut: false };
    }
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: planThenVerdict, github }));
  await pump(1);

  assert.equal(calls, 2, "exactly one follow-up turn follows the no-verdict first turn");
  assert.match(prompts[1]!, /JSON verdict/, "the follow-up asks only for the JSON verdict");
  assert.match(prompts[1]!, /createPlanRequestQuery/, "the follow-up carries the first turn's output");
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "final_review", "the issue advances on the follow-up verdict");
  assert.equal(issue.infraAttempts, infraBefore, "the follow-up spends no infra attempt");
  assert.equal(github.publishCallCount(), 1, "the follow-up verdict is published once");
});

test("NOT-1548: a follow-up that also has no verdict ends session_failed with reason reviewer_no_verdict; a follow-up verdict with wrong SHAs is still rejected", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease = reviewerCtxFactory(issueId);
  setWorkItemLease(workItem.id, "token-1548a");
  let calls = 0;
  const proseSpawn: ReviewerSpawnFn = async () => {
    calls++;
    return { exitCode: 0, transcript: "I reviewed it; here are my thoughts in prose.", logPath: "/dev/null", timedOut: false };
  };
  const outcome = await runReviewerEffect(ctxWithLease("token-1548a"), { spawn: proseSpawn, github });
  assert.equal(calls, 2, "exactly one follow-up turn");
  assert.equal(outcome.kind, "session_failed");
  assert.equal(
    (outcome as { reason?: string }).reason,
    "reviewer_no_verdict",
    "the double no-verdict attempt is classified reviewer_no_verdict, spending one infra attempt and no review round"
  );

  const issueId2 = await makeIssue();
  const github2 = fakeGithub();
  await advanceToReviewing(issueId2, github2);
  const workItem2 = listWorkItemsForIssue(issueId2).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease2 = reviewerCtxFactory(issueId2);
  setWorkItemLease(workItem2.id, "token-1548b");
  let calls2 = 0;
  const wrongShaFollowUp: ReviewerSpawnFn = async (input) => {
    calls2++;
    if (calls2 === 1) return { exitCode: 0, transcript: "prose only, no verdict", logPath: "/dev/null", timedOut: false };
    return wrongShaSpawn(input);
  };
  const outcome2 = await runReviewerEffect(ctxWithLease2("token-1548b"), { spawn: wrongShaFollowUp, github: github2 });
  assert.equal(calls2, 2, "exactly one follow-up turn");
  assert.equal(outcome2.kind, "session_failed");
  assert.notEqual(
    (outcome2 as { reason?: string }).reason,
    "reviewer_no_verdict",
    "a parsed follow-up verdict with wrong SHAs is rejected as a SHA mismatch, not a no-verdict"
  );
});

test("Runner below-minimum version rejection defers the reviewer without needs_human or an infra attempt, then reviews once a node is compatible", async () => {
  const prevBase = process.env.DECK_OUTAGE_BACKOFF_BASE_MS;
  const prevMax = process.env.DECK_OUTAGE_BACKOFF_MAX_MS;
  process.env.DECK_OUTAGE_BACKOFF_BASE_MS = "10";
  process.env.DECK_OUTAGE_BACKOFF_MAX_MS = "10";
  try {
    const issueId = await makeIssue({ maxInfraAttempts: 3 });
    const github = fakeGithub();
    await advanceToReviewing(issueId, github);
    let compatible = false;
    let spawns = 0;
    const spawn: ReviewerSpawnFn = async (input) => {
      spawns += 1;
      if (!compatible) throw new Error("unschedulable: runnerVersion 0.14.0 below minimum 0.15.0");
      return verdictSpawn({ verdict: "approved" })(input);
    };
    registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn, github }));
    await pump(1);

    const waiting = getIssue(issueId)!;
    assert.equal(waiting.status, "reviewing", "a below-minimum fleet must not park the review on needs_human");
    assert.equal(waiting.infraAttempts, 0, "the transient rejection burns no infra attempt");
    assert.match(waiting.currentIntent ?? "", /Waiting for a Runner node at >= 0\.15\.0/, "the waiting reason names the minimum version");
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.actionType === "policy_escalation").length,
      0,
      "no needs_human hold is opened"
    );
    assert.ok(
      listWorkItemsForIssue(issueId).some((i) => i.kind === "reviewer" && i.status === "pending"),
      "the same reviewer item is requeued for a backoff retry"
    );

    compatible = true;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && getIssue(issueId)!.status !== "final_review") {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await pump(1);
    }

    const reviewed = getIssue(issueId)!;
    assert.ok(spawns >= 2, "the reviewer submit is retried after the deferral");
    assert.equal(reviewed.status, "final_review", "the reviewer session starts once the fleet is compatible");
    assert.equal(reviewed.infraAttempts, 0, "still no infra attempt spent after the successful review");
    assert.equal(
      listHumanActionsForIssue(issueId).filter((a) => a.actionType === "policy_escalation").length,
      0,
      "the issue never reached needs_human"
    );
  } finally {
    if (prevBase === undefined) delete process.env.DECK_OUTAGE_BACKOFF_BASE_MS;
    else process.env.DECK_OUTAGE_BACKOFF_BASE_MS = prevBase;
    if (prevMax === undefined) delete process.env.DECK_OUTAGE_BACKOFF_MAX_MS;
    else process.env.DECK_OUTAGE_BACKOFF_MAX_MS = prevMax;
  }
});

test("session_failed: the reviewer process exits non-zero", async () => {
  const issueId = await makeIssue({ maxInfraAttempts: 0 });
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: crashingReviewerSpawn, github }));
  await pump(1);

  assert.equal(getIssue(issueId)!.status, "needs_human");
});

test("NOT-733 round 7: an old-account cap result after a mid-session switch is dropped, not persisted", async () => {
  const { fileURLToPath } = await import("node:url");
  const { clearAllRuntimeAvailability, readRuntimeCapRow } = await import(
    "../repository/runtime-availability.js"
  );
  const { setAccountIdentityForTests } = await import("../capacity/account-identity.js");
  clearAllRuntimeAvailability();
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);

  const capLog = path.join(process.env.AGENT_DEALER_HOME!, `round7-reviewer-race-${issueId}.ndjson`);
  const fixture = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../runners/fixtures/claude-rate-limit-rejected.ndjson"
  );
  fs.copyFileSync(fixture, capLog);

  setAccountIdentityForTests({ claude_code: "old-operator@example.com" });
  try {
    const switchThenCapCrash: ReviewerSpawnFn = async () => {
      // The operator switches accounts while the old session is still
      // running; its capped result is handled only after the switch.
      setAccountIdentityForTests({ claude_code: "new-operator@example.com" });
      return { exitCode: 1, transcript: "boom", logPath: capLog, timedOut: false };
    };
    registerEffectHandler("reviewer", (ctx) =>
      runReviewerEffect(ctx, { spawn: switchThenCapCrash, github })
    );
    await pump(1);

    assert.equal(
      readRuntimeCapRow("claude_code"),
      null,
      "old-account cap must not persist against the new login"
    );
    const rev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "reviewer")!;
    assert.equal(rev.status, "failed", "stale cap must not divert the crash path into a cap deferral");
  } finally {
    setAccountIdentityForTests(null);
    clearAllRuntimeAvailability();
  }
});

test("session_failed: the reviewer's own wall-clock timeout is folded into session_failed (no separate timed_out kind for reviewers)", async () => {
  const issueId = await makeIssue({ maxInfraAttempts: 0 });
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: timedOutReviewerSpawn, github }));
  await pump(1);

  const rev = listWorkerSessionsForIssue(issueId).find((s) => s.role === "reviewer")!;
  assert.equal(rev.status, "failed");
  assert.equal(getIssue(issueId)!.status, "needs_human");
});

test("publish_failed: gh pr review itself fails — escalates as infrastructure, not a code finding", async () => {
  const issueId = await makeIssue({ maxInfraAttempts: 0 });
  const github = fakeGithub({ publishFails: true });
  await advanceToReviewing(issueId, github);
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: verdictSpawn({ verdict: "approved" }), github }));
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  assert.equal(issue.currentRound, 1, "a publish failure never consumes a round");
  assert.ok(listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation"));
});

test("publish_failed: the PR cannot be re-verified after the reviewer session ends", async () => {
  const issueId = await makeIssue({ maxInfraAttempts: 0 });
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  github.viewPr = async () => null;
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: verdictSpawn({ verdict: "approved" }), github }));
  await pump(1);

  assert.equal(getIssue(issueId)!.status, "needs_human");
});

test("NOT-83 review: a reviewer item cancelled during worktree/deck-bind setup (before spawn) is never spawned", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  // Captured before cancelling — the factory's own internal lookup requires `status ===
  // "pending"`, which cancelWorkItem below no longer satisfies.
  const ctxWithLease = reviewerCtxFactory(issueId);

  setWorkItemLease(workItem.id, "token-1");
  // Simulates an abort landing while this handler is still inside worktree/deck-bind setup
  // (reviewer-effect.ts's guard runs after that, right before spawn) — cancelWorkItem is
  // exactly what abortIssue (commands.ts) calls in that scenario.
  assert.ok(cancelWorkItem(workItem.id), "expected the leased item to still be cancellable");

  let spawnCalled = false;
  const spySpawn: ReviewerSpawnFn = async (input) => {
    spawnCalled = true;
    return verdictSpawn({ verdict: "approved" })(input);
  };

  const outcome = await runReviewerEffect(ctxWithLease("token-1"), { spawn: spySpawn, github });
  assert.equal(spawnCalled, false, "a cancelled item must never reach the real spawn");
  assert.deepEqual(outcome, { kind: "session_failed" });
});

// NOT-225: a setup/spawn throw (e.g. deps.spawn rejecting, or the NUL-byte spawn
// throw pre-sanitize) used to be swallowed by the outer catch as a reason-less
// session_failed — "Worker session failed or crashed" with no pid and no log.
// The outcome must surface the setup error instead.
test("NOT-225: a reviewer setup/spawn throw surfaces as session_failed with a 'could not start' reason", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease = reviewerCtxFactory(issueId);
  setWorkItemLease(workItem.id, "token-1");

  const throwingSpawn: ReviewerSpawnFn = async () => {
    throw new Error("boom");
  };
  const outcome = await runReviewerEffect(ctxWithLease("token-1"), { spawn: throwingSpawn, github });

  assert.equal(outcome.kind, "session_failed");
  const reason = (outcome as { reason?: string }).reason ?? "";
  assert.match(reason, /could not start/, "the reason names the setup failure");
  assert.match(reason, /boom/, "the reason carries the underlying error");
});

test("NOT-225: the worker.failed timeline event for a reviewer spawn throw carries the 'could not start' reason", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const throwingSpawn: ReviewerSpawnFn = async () => {
    throw new Error("boom");
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: throwingSpawn, github }));
  await pump(1);

  const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
  const failed = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "worker.failed");
  assert.ok(failed.length >= 1, "a failed reviewer session records a worker.failed event");
  const payload = JSON.parse(failed[failed.length - 1]!.payloadJson!) as { reason?: string };
  assert.match(payload.reason ?? "", /could not start/);
  assert.match(payload.reason ?? "", /boom/);
});

test("NOT-225 regression: an unparseable reviewer transcript keeps its session_failed (not 'could not start') with the reviewer_no_verdict reason", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease = reviewerCtxFactory(issueId);
  setWorkItemLease(workItem.id, "token-1");

  const outcome = await runReviewerEffect(ctxWithLease("token-1"), { spawn: garbageSpawn, github });
  assert.equal(outcome.kind, "session_failed");
  const parseReason = (outcome as { reason?: string }).reason ?? "";
  assert.ok(!parseReason.includes("could not start"), "a parse failure ran fine — it is not a setup failure");
  assert.equal(parseReason, "reviewer_no_verdict", "NOT-1548: a turn with no parseable verdict (after the one follow-up) is classified reviewer_no_verdict");
});

test("NOT-225 regression: a non-zero reviewer exit keeps its session_failed behavior (not 'could not start')", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease = reviewerCtxFactory(issueId);
  setWorkItemLease(workItem.id, "token-1");

  const outcome = await runReviewerEffect(ctxWithLease("token-1"), { spawn: crashingReviewerSpawn, github });
  assert.equal(outcome.kind, "session_failed");
  const crashReason = (outcome as { reason?: string }).reason ?? "";
  assert.ok(!crashReason.includes("could not start"), "a spawned-then-crashed session is not a setup failure");
});

test("NOT-1361: a failed Runner reviewer job surfaces failure.code and failure.reason on the retry, worker.failed and infra-limit human action", async () => {
  const issueId = await makeIssue({ maxInfraAttempts: 1 });
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const deckBindSpawn: ReviewerSpawnFn = async () => ({
    exitCode: 1,
    transcript: "",
    logPath: "/dev/null",
    timedOut: false,
    runner: {
      jobId: "job-deck-bind",
      status: "failed",
      ref: null,
      headSha: null,
      baseSha: null,
      reason: "run setup failed: LAUNCH_DECK_INVALID: Deck not found",
      failure: { code: "deck_bind_failed", reason: "LAUNCH_DECK_INVALID: Deck not found" },
    },
  });
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn: deckBindSpawn, github }));
  await pump(1);

  const generic = "Reviewer session failed, timed out";
  const pending = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  assert.ok(pending, "first failure queues a reviewer retry");
  assert.match(pending.payloadJson!, /deck_bind_failed/, "retry reason carries Runner's failure code");
  assert.match(pending.payloadJson!, /LAUNCH_DECK_INVALID: Deck not found/, "retry reason carries Runner's failure reason");
  assert.ok(!pending.payloadJson!.includes(generic), "retry reason is not the generic reviewer text");
  assert.equal(
    Date.parse(pending.availableAt) - Date.parse(pending.createdAt),
    15_000,
    "a coded setup failure keeps the setup-failure retry backoff"
  );
  getDb().prepare("UPDATE work_items SET available_at = ? WHERE id = ?").run(new Date(0).toISOString(), pending.id);

  await pump(1);
  assert.equal(getIssue(issueId)!.status, "needs_human", "second failure reaches the infra limit and escalates");

  const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
  const failed = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "worker.failed");
  assert.ok(failed.length >= 2, "each failed reviewer attempt records worker.failed");
  for (const f of failed) {
    const payload = JSON.parse(f.payloadJson!) as { reason?: string };
    assert.match(payload.reason ?? "", /deck_bind_failed/, "worker.failed reason carries the code");
    assert.match(payload.reason ?? "", /LAUNCH_DECK_INVALID: Deck not found/, "worker.failed reason carries the reason");
    assert.ok(!(payload.reason ?? "").includes(generic), "worker.failed reason is not the generic reviewer text");
    assert.ok(!(payload.reason ?? "").includes("Runner reviewer could not start"), "worker.failed reason is not the generic setup text");
  }
  const action = listHumanActionsForIssue(issueId).find((a) => a.actionType === "policy_escalation");
  assert.ok(action, "expected a policy_escalation human action at the infra limit");
  assert.match(action!.question, /deck_bind_failed/, "human-action question carries the code");
  assert.match(action!.question, /LAUNCH_DECK_INVALID: Deck not found/, "human-action question carries the reason");
  assert.ok(!action!.question.includes(generic), "human-action question is not the generic reviewer text");
});

test("NOT-384: available visual evidence stages CI artifacts under the reviewer worktree and cites them", async () => {
  const { isWorktreeClean } = await import("../adapters/git-worktree.js");
  const { reviewerVisualStagingDir } = await import("./reviewer-visual-evidence.js");
  const issueId = await makeIssue();
  const github = fakeGithub();
  const uiSpawn: SpawnFn = async (input) => {
    fs.mkdirSync(path.join(input.cwd, "apps", "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(input.cwd, "apps", "web", "src", "app.tsx"), "export const App = () => null;\n");
    git(input.cwd, "add", ".");
    git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "ui change");
    return { exitCode: 0, transcript: "Implementation conclusion: changed the web app.", logPath: "/dev/null", timedOut: false };
  };
  registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: uiSpawn, github }));
  startWorkflow(issueId);
  await pump(1);
  assert.equal(getIssue(issueId)!.status, "reviewing", "test setup: UI change did not reach reviewing");

  let seenPrompt = "";
  let seenCwd = "";
  let cleanDuringSpawn: boolean | null = null;
  const fetcher = {
    async findRunForHead({ headSha }: { cwd: string; headSha: string }) {
      return { databaseId: 4242, headSha, conclusion: "success", status: "completed" };
    },
    async downloadArtifact({ name, destDir }: { cwd: string; runId: number; name: string; destDir: string }) {
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, "issues-home-1440x900.png"), `png-${name}`);
      fs.writeFileSync(path.join(destDir, "issues-home-390x800.png"), `png-${name}`);
      // NOT-1087 repair round 3: a required review's pair needs exactly-375px.
      fs.writeFileSync(path.join(destDir, "issues-home-375x812.png"), `png-${name}`);
      if (name === "ui-diff") fs.writeFileSync(path.join(destDir, "SUMMARY.md"), "## UI diff\n\nhead: `h`\n");
    },
  };
  const capturingSpawn: ReviewerSpawnFn = async (input) => {
    seenPrompt = input.prompt;
    seenCwd = input.cwd;
    cleanDuringSpawn = await isWorktreeClean(input.cwd);
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) =>
    runReviewerEffect(ctx, { spawn: capturingSpawn, github, visualEvidenceFetcher: fetcher })
  );
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "final_review");
  const stagingDir = reviewerVisualStagingDir(seenCwd);
  assert.ok(stagingDir.startsWith(seenCwd + path.sep), "staging dir is inside the reviewer worktree");
  assert.ok(seenPrompt.includes(stagingDir), "reviewer input must name the staged directory");
  assert.ok(seenPrompt.includes(issue.headSha!), "reviewer input must cite the head SHA");
  assert.ok(seenPrompt.includes("## UI diff"), "reviewer input must embed the diff summary");
  assert.match(seenPrompt, /1440x900 and 390x800/);
  assert.equal(cleanDuringSpawn, true, "the worktree reports clean with staged evidence present");
  const visual = listArtifactsForIssue(issueId).find((a) => a.kind === "visual_evidence");
  assert.ok(visual, "expected a recorded visual_evidence artifact");
  assert.equal(JSON.parse(visual!.contentJson!).state, "available");
  assert.equal(fs.existsSync(stagingDir), false, "the staging directory is gone after the attempt");
  assert.equal(fs.existsSync(seenCwd), false, "the reviewer worktree is removed after the attempt");
});

// NOT-1087 repair round 3: an approved required review whose only current-head
// captures are the legacy 1440px+390px CI set (no exactly-375px shot) must
// persist an operator hold — the latest visual_evidence record is the
// unjudged-pair hold and the merge-gate reader returns it, so auto-merge
// cannot proceed on the code-only approval.
test("NOT-1087: approved required review with only 1440+390 captures persists an operator hold", async () => {
  const { readVisualEvidenceHold } = await import("./reviewer-visual-evidence.js");
  const issueId = await makeIssue();
  const github = fakeGithub();
  const uiSpawn: SpawnFn = async (input) => {
    fs.mkdirSync(path.join(input.cwd, "apps", "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(input.cwd, "apps", "web", "src", "app.tsx"), "export const App = () => null;\n");
    git(input.cwd, "add", ".");
    git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "ui change");
    return { exitCode: 0, transcript: "Implementation conclusion: changed the web app.", logPath: "/dev/null", timedOut: false };
  };
  registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: uiSpawn, github }));
  startWorkflow(issueId);
  await pump(1);
  assert.equal(getIssue(issueId)!.status, "reviewing", "test setup: UI change did not reach reviewing");
  const headSha = getIssue(issueId)!.headSha!;

  let seenPrompt = "";
  const fetcher = {
    async findRunForHead({ headSha: runHeadSha }: { cwd: string; headSha: string }) {
      return { databaseId: 4242, headSha: runHeadSha, conclusion: "success", status: "completed" };
    },
    async downloadArtifact({ name, destDir }: { cwd: string; runId: number; name: string; destDir: string }) {
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, "issues-home-1440x900.png"), `png-${name}`);
      fs.writeFileSync(path.join(destDir, "issues-home-390x800.png"), `png-${name}`);
      if (name === "ui-diff") fs.writeFileSync(path.join(destDir, "SUMMARY.md"), "## UI diff\n\nhead: `h`\n");
    },
  };
  const capturingSpawn: ReviewerSpawnFn = async (input) => {
    seenPrompt = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) =>
    runReviewerEffect(ctx, { spawn: capturingSpawn, github, visualEvidenceFetcher: fetcher })
  );
  await pump(1);

  // The prompt still requires desktop+375 judgment and names the partial shots.
  assert.match(seenPrompt, /## Visual review required/);
  assert.match(seenPrompt, /390px shot never counts as the 375px judgment/);
  assert.match(seenPrompt, /Partial staged captures exist/);
  // Code-only approval stands (final_review park; manual merge gate decides),
  // but the persisted hold blocks auto-merge at operator_verification.
  assert.equal(getIssue(issueId)!.status, "final_review");
  const visualRecords = listArtifactsForIssue(issueId).filter((a) => a.kind === "visual_evidence");
  assert.ok(visualRecords.length >= 2, "expected the resolution record plus the post-verdict hold");
  const latest = JSON.parse(visualRecords[0]!.contentJson!);
  assert.equal(latest.state, "missing");
  assert.equal(latest.visualReviewRequired, true);
  assert.equal(latest.visualReviewJudged, false);
  assert.equal(latest.hasDesktopScreenshot, true);
  assert.equal(latest.has375Screenshot, false);
  const hold = readVisualEvidenceHold(issueId, headSha);
  assert.ok(hold, "gate reader must hold the 390-only approved head");
  assert.ok(hold!.missingArtifacts.includes("375px-screenshots"));
});

// NOT-1087 operator round: the winner's unjudged-evidence hold must survive
// a slower losing attempt. The winner approves with only 1440+390 captures
// (hold persisted); the loser then resolves a pair-complete record (its own
// fetcher sees 375px) and returns the winner's published result. The loser
// path must re-persist the winner's authoritative hold record — without it
// the loser's pair-complete resolution record is latest and the merge gate
// would release an approval that never judged both widths.
test("NOT-1087 operator round: a losing attempt cannot overwrite the winner's unjudged-evidence hold", async () => {
  const { readVisualEvidenceHold } = await import("./reviewer-visual-evidence.js");
  const issueId = await makeIssue();
  const github = fakeGithub();
  const uiSpawn: SpawnFn = async (input) => {
    fs.mkdirSync(path.join(input.cwd, "apps", "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(input.cwd, "apps", "web", "src", "app.tsx"), "export const App = () => null;\n");
    git(input.cwd, "add", ".");
    git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "ui change");
    return { exitCode: 0, transcript: "Implementation conclusion: changed the web app.", logPath: "/dev/null", timedOut: false };
  };
  registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: uiSpawn, github }));
  startWorkflow(issueId);
  await pump(1);
  assert.equal(getIssue(issueId)!.status, "reviewing", "test setup: UI change did not reach reviewing");
  const headSha = getIssue(issueId)!.headSha!;

  const makeFetcher = (with375: boolean) => ({
    async findRunForHead({ headSha: runHeadSha }: { cwd: string; headSha: string }) {
      return { databaseId: 4242, headSha: runHeadSha, conclusion: "success", status: "completed" };
    },
    async downloadArtifact({ name, destDir }: { cwd: string; runId: number; name: string; destDir: string }) {
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, "issues-home-1440x900.png"), `png-${name}`);
      fs.writeFileSync(path.join(destDir, "issues-home-390x800.png"), `png-${name}`);
      if (with375) fs.writeFileSync(path.join(destDir, "issues-home-375x812.png"), `png-${name}`);
      if (name === "ui-diff") fs.writeFileSync(path.join(destDir, "SUMMARY.md"), "## UI diff\n\nhead: `h`\n");
    },
  });

  const workItem = listWorkItemsForIssue(issueId).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const ctxWithLease = reviewerCtxFactory(issueId);

  setWorkItemLease(workItem.id, "token-1");
  const first = await runReviewerEffect(ctxWithLease("token-1"), {
    spawn: verdictSpawn({ verdict: "approved" }),
    github,
    visualEvidenceFetcher: makeFetcher(false),
  });
  assert.equal(first.kind, "verdict");
  assert.ok(readVisualEvidenceHold(issueId, headSha), "winner approval without 375px must hold");

  setWorkItemLease(workItem.id, "token-2");
  const second = await runReviewerEffect(ctxWithLease("token-2"), {
    spawn: verdictSpawn({ verdict: "approved" }),
    github,
    visualEvidenceFetcher: makeFetcher(true),
  });
  assert.equal(second.kind, "verdict");
  if (second.kind === "verdict") assert.equal(second.result.verdict, "approved", "loser must report the winner's verdict");
  assert.equal(github.publishCallCount(), 1, "GitHub must only actually be mutated once");
  assert.ok(
    readVisualEvidenceHold(issueId, headSha),
    "loser pair-complete resolution record must not overwrite the winner's hold"
  );
});

// NOT-1404 repair round 2: the reviewer prompt and the post-verdict
// reconciliation must derive their visual-review requirement from the same
// UI-files-and-Visual-workflow applicability result as evidence resolution
// and the merge gate. A backend-only head (`src/index.js`) whose acceptance
// criteria mention screenshots still triggers the raw NOT-1087 requirement,
// but resolution is `not_applicable` (no UI files), so the spawned reviewer
// must receive NO mandatory desktop/375 instructions, no post-verdict hold
// record is persisted for its approval, and the merge gate does not hold.
test("NOT-1404: backend-only head with screenshots mention gets no visual-review prompt or hold", async () => {
  const { readVisualEvidenceHold } = await import("./reviewer-visual-evidence.js");
  const issueId = await makeIssue({
    acceptanceCriteria: "Runner retries on failure. Attach screenshots if the UI changes.",
  });
  const github = fakeGithub();
  const backendSpawn: SpawnFn = async (input) => {
    fs.mkdirSync(path.join(input.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(input.cwd, "src", "index.js"), "export const retry = async () => {};\n");
    git(input.cwd, "add", ".");
    git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "backend change");
    return { exitCode: 0, transcript: "Implementation conclusion: backend-only retry change.", logPath: "/dev/null", timedOut: false };
  };
  registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: backendSpawn, github }));
  startWorkflow(issueId);
  await pump(1);
  assert.equal(getIssue(issueId)!.status, "reviewing", "test setup: backend change did not reach reviewing");
  const headSha = getIssue(issueId)!.headSha!;

  let seenPrompt = "";
  const capturingSpawn: ReviewerSpawnFn = async (input) => {
    seenPrompt = input.prompt;
    return verdictSpawn({ verdict: "approved" })(input);
  };
  const fetcher = {
    async findRunForHead(): Promise<never> {
      throw new Error("gh run list failed: HTTP 404: workflow visual.yml not found on the default branch");
    },
    async downloadArtifact(): Promise<void> {},
  };
  registerEffectHandler("reviewer", (ctx) =>
    runReviewerEffect(ctx, { spawn: capturingSpawn, github, visualEvidenceFetcher: fetcher })
  );
  await pump(1);

  // The prompt carries no mandatory desktop/375 visual-review obligation:
  // neither the required-judgment section nor the verdict-contract gate.
  assert.doesNotMatch(seenPrompt, /## Visual review required/);
  assert.doesNotMatch(seenPrompt, /Visual-review gate/);
  assert.doesNotMatch(seenPrompt, /pb_ui_principle/);
  // The approval stands with no operator hold: the only visual record is the
  // `not_applicable` resolution (required=false, never judged/unjudged), and
  // the merge-gate reader releases it.
  assert.equal(getIssue(issueId)!.status, "final_review");
  const visualRecords = listArtifactsForIssue(issueId).filter((a) => a.kind === "visual_evidence");
  assert.ok(visualRecords.length >= 1, "expected the resolution record");
  for (const record of visualRecords) {
    const content = JSON.parse(record.contentJson!);
    assert.equal(content.state, "not_applicable");
    assert.equal(content.visualReviewRequired, false);
    assert.equal(content.visualReviewJudged, undefined, "no post-verdict visual hold/judged record may be persisted");
  }
  assert.equal(readVisualEvidenceHold(issueId, headSha), null);
});

// NOT-1578: a Tack-style head (src/web/pages.ts, no visual.yml) delivers the
// ci.yml `v5-shell-screenshots-<full head SHA>` bundle to the reviewer:
// prompt names run/artifact/viewports/comparison/manifest, PNG bytes are
// readable at the staged paths during the spawn, cleanup removes them after,
// and the supplemental evidence never creates a legacy 375px hold.
test("NOT-1578: Tack src/web/pages.ts head without visual.yml delivers exact-head ci.yml screenshots to the reviewer", async () => {
  const { readVisualEvidenceHold, reviewerVisualStagingDir: stagingDirFor } = await import("./reviewer-visual-evidence.js");
  const issueId = await makeIssue({ acceptanceCriteria: "Server-rendered shell matches the v5 mock references at desktop and phone widths." });
  const github = fakeGithub();
  const tackSpawn: SpawnFn = async (input) => {
    fs.mkdirSync(path.join(input.cwd, "src", "web"), { recursive: true });
    fs.writeFileSync(path.join(input.cwd, "src", "web", "pages.ts"), "export const shellPage = () => '<main>shell</main>';\n");
    const ciPath = path.join(input.cwd, ".github", "workflows", "ci.yml");
    fs.mkdirSync(path.dirname(ciPath), { recursive: true });
    fs.writeFileSync(ciPath, "on: [pull_request]\njobs:\n  test:\n    steps: [{ run: 'npm test' }]\n  visual-shell-screenshots:\n    steps:\n      - uses: actions/upload-artifact@v4\n        with:\n          name: v5-shell-screenshots-${{ github.sha }}\n");
    git(input.cwd, "add", ".");
    git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "tack shell page");
    return { exitCode: 0, transcript: "Implementation conclusion: server-rendered shell page.", logPath: "/dev/null", timedOut: false };
  };
  registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: tackSpawn, github }));
  startWorkflow(issueId);
  await pump(1);
  assert.equal(getIssue(issueId)!.status, "reviewing", "test setup: Tack change did not reach reviewing");
  const headSha = getIssue(issueId)!.headSha!;
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // Real decodable PNGs at the advertised dimensions (signature-plus-text
  // bytes are corrupt and must never again pass as capture fixtures).
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  const crcOf = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crcOf(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const png = (width: number, height: number) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
    const row = Buffer.alloc(1 + width * 3, 0);
    return Buffer.concat([PNG_MAGIC, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
  };

  let seenPrompt = "";
  let seenCwd = "";
  const spawnBytes: { desktop: Buffer | null; phone: Buffer | null } = { desktop: null, phone: null };
  const fetcher = {
    async findRunForHead(): Promise<never> {
      throw new Error("gh run list failed: HTTP 404: workflow visual.yml not found on the default branch");
    },
    async findRunForHeadForWorkflow({ headSha: runSha }: { cwd: string; workflow: string; headSha: string; repo?: string }) {
      assert.equal(runSha, headSha);
      return { databaseId: 989, headSha: runSha, conclusion: "success", status: "completed" };
    },
    async downloadArtifact({ name, destDir }: { cwd: string; runId: number; name: string; destDir: string }) {
      assert.equal(name, `v5-shell-screenshots-${headSha}`);
      fs.mkdirSync(path.join(destDir, "captures"), { recursive: true });
      fs.mkdirSync(path.join(destDir, "references"), { recursive: true });
      fs.writeFileSync(path.join(destDir, "captures", "shell-desktop-1440x900.png"), png(1440, 900));
      fs.writeFileSync(path.join(destDir, "captures", "shell-phone-390x844.png"), png(390, 844));
      fs.writeFileSync(path.join(destDir, "references", "mock-desktop-1440x900.png"), png(1440, 900));
      fs.writeFileSync(path.join(destDir, "references", "mock-phone-390x844.png"), png(390, 844));
      fs.writeFileSync(path.join(destDir, "comparison.md"), `# Comparison\nhead: ${headSha}\n`);
      fs.writeFileSync(path.join(destDir, "manifest.json"), JSON.stringify({ headSha, captures: ["captures/shell-desktop-1440x900.png"] }));
    },
  };
  const capturingSpawn: ReviewerSpawnFn = async (input) => {
    seenPrompt = input.prompt;
    seenCwd = input.cwd;
    const staged = stagingDirFor(input.cwd);
    try {
      spawnBytes.desktop = fs.readFileSync(path.join(staged, "tack-visual", "captures", "shell-desktop-1440x900.png"));
    } catch {
      spawnBytes.desktop = null;
    }
    try {
      spawnBytes.phone = fs.readFileSync(path.join(staged, "tack-visual", "captures", "shell-phone-390x844.png"));
    } catch {
      spawnBytes.phone = null;
    }
    return verdictSpawn({ verdict: "approved" })(input);
  };
  registerEffectHandler("reviewer", (ctx) =>
    runReviewerEffect(ctx, { spawn: capturingSpawn, github, visualEvidenceFetcher: fetcher })
  );
  await pump(1);

  assert.equal(getIssue(issueId)!.status, "final_review");
  const desktopBytesAtSpawn = spawnBytes.desktop;
  const phoneBytesAtSpawn = spawnBytes.phone;
  assert.ok(desktopBytesAtSpawn, "desktop PNG readable at staged path during review (pre-fix reviewer path stages no Tack bundle)");
  assert.ok(phoneBytesAtSpawn, "phone PNG readable at staged path during review (pre-fix reviewer path stages no Tack bundle)");
  assert.deepEqual([...desktopBytesAtSpawn!.subarray(0, 8)], [...PNG_MAGIC], "desktop PNG bytes readable at staged path during review");
  assert.equal(desktopBytesAtSpawn!.readUInt32BE(16), 1440, "desktop IHDR width at staged path");
  assert.equal(desktopBytesAtSpawn!.readUInt32BE(20), 900, "desktop IHDR height at staged path");
  assert.deepEqual([...phoneBytesAtSpawn!.subarray(0, 8)], [...PNG_MAGIC], "phone PNG bytes readable at staged path during review");
  assert.equal(phoneBytesAtSpawn!.readUInt32BE(16), 390, "phone IHDR width at staged path");
  assert.equal(phoneBytesAtSpawn!.readUInt32BE(20), 844, "phone IHDR height at staged path");
  for (const needle of [
    "989",
    `v5-shell-screenshots-${headSha}`,
    "1440x900",
    "390x844",
    "comparison.md",
    "manifest.json",
    path.join(seenCwd, ".agent-dealer-visual", "tack-visual"),
  ]) {
    assert.ok(seenPrompt.includes(needle), `reviewer prompt names ${needle}`);
  }
  assert.match(seenPrompt, /390x844.*375px|375px.*390x844/is);
  // Supplemental only: legacy record stays not_applicable and no legacy hold.
  const tackRecords = listArtifactsForIssue(issueId).filter((a) => a.kind === "tack_visual_evidence");
  assert.equal(tackRecords.length, 1);
  assert.equal(JSON.parse(tackRecords[0]!.contentJson!).state, "available");
  assert.equal(readVisualEvidenceHold(issueId, headSha), null, "Tack 390x844 evidence never satisfies or creates the legacy 375px gate");
  // Cleanup after review.
  assert.equal(fs.existsSync(path.join(seenCwd, ".agent-dealer-visual")), false, "staged Tack evidence cleaned up after review");
  assert.equal(fs.existsSync(seenCwd), false, "reviewer worktree removed after review");
});

// NOT-1578 repair (base-compatible behavioral seam): drives ONLY the
// pre-existing `runReviewerEffect` + `visualEvidenceFetcher` seams. On the
// pre-fix reviewer path no Tack section reaches the prompt at all, so these
// corrupt-bundle assertions fail on the original behavior — reviewers got
// no exact-head screenshots and no unavailable-evidence explanation — not
// on a missing new function. Each fault must be `unavailable` with a
// factual reason, stage nothing, and route the gap to CI/operator.
test("NOT-1578: corrupt Tack bundles reach the reviewer as unavailable evidence, never as screenshots", async () => {
  const { readVisualEvidenceHold, reviewerVisualStagingDir: stagingDirFor } = await import("./reviewer-visual-evidence.js");
  const MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  const crcOf = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crcOf(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const realPng = (width: number, height: number) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
    const row = Buffer.alloc(1 + width * 3, 0);
    return Buffer.concat([MAGIC, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
  };
  const variants: Array<{ name: string; reason: RegExp; write: (destDir: string, headSha: string) => void }> = [
    {
      name: "corrupt signature-only desktop PNG",
      reason: /not a readable PNG/i,
      write: (destDir, headSha) => {
        fs.mkdirSync(path.join(destDir, "captures"), { recursive: true });
        fs.mkdirSync(path.join(destDir, "references"), { recursive: true });
        fs.writeFileSync(path.join(destDir, "captures", "shell-desktop-1440x900.png"), Buffer.concat([MAGIC, Buffer.from("not decodable")]));
        fs.writeFileSync(path.join(destDir, "captures", "shell-phone-390x844.png"), realPng(390, 844));
        fs.writeFileSync(path.join(destDir, "references", "mock-desktop-1440x900.png"), realPng(1440, 900));
        fs.writeFileSync(path.join(destDir, "references", "mock-phone-390x844.png"), realPng(390, 844));
        fs.writeFileSync(path.join(destDir, "comparison.md"), `head: ${headSha}\n`);
        fs.writeFileSync(path.join(destDir, "manifest.json"), JSON.stringify({ headSha }));
      },
    },
    {
      name: "JPEG phone capture",
      reason: /not a readable PNG|must be PNG/i,
      write: (destDir, headSha) => {
        fs.mkdirSync(path.join(destDir, "captures"), { recursive: true });
        fs.mkdirSync(path.join(destDir, "references"), { recursive: true });
        fs.writeFileSync(path.join(destDir, "captures", "shell-desktop-1440x900.png"), realPng(1440, 900));
        fs.writeFileSync(path.join(destDir, "captures", "shell-phone-390x844.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
        fs.writeFileSync(path.join(destDir, "references", "mock-desktop-1440x900.png"), realPng(1440, 900));
        fs.writeFileSync(path.join(destDir, "references", "mock-phone-390x844.png"), realPng(390, 844));
        fs.writeFileSync(path.join(destDir, "comparison.md"), `head: ${headSha}\n`);
        fs.writeFileSync(path.join(destDir, "manifest.json"), JSON.stringify({ headSha }));
      },
    },
    {
      name: "phone-only reference bundle",
      reason: /1440x900 mock reference|incomplete/i,
      write: (destDir, headSha) => {
        fs.mkdirSync(path.join(destDir, "captures"), { recursive: true });
        fs.mkdirSync(path.join(destDir, "references"), { recursive: true });
        fs.writeFileSync(path.join(destDir, "captures", "shell-desktop-1440x900.png"), realPng(1440, 900));
        fs.writeFileSync(path.join(destDir, "captures", "shell-phone-390x844.png"), realPng(390, 844));
        fs.writeFileSync(path.join(destDir, "references", "mock-phone-390x844.png"), realPng(390, 844));
        fs.writeFileSync(path.join(destDir, "comparison.md"), `head: ${headSha}\n`);
        fs.writeFileSync(path.join(destDir, "manifest.json"), JSON.stringify({ headSha }));
      },
    },
  ];
  for (const variant of variants) {
    const issueId = await makeIssue({ acceptanceCriteria: "Server-rendered shell matches the v5 mock references at desktop and phone widths." });
    const github = fakeGithub();
    const tackSpawn: SpawnFn = async (input) => {
      fs.mkdirSync(path.join(input.cwd, "src", "web"), { recursive: true });
      fs.writeFileSync(path.join(input.cwd, "src", "web", "pages.ts"), "export const shellPage = () => '<main>shell</main>';\n");
      const ciPath = path.join(input.cwd, ".github", "workflows", "ci.yml");
      fs.mkdirSync(path.dirname(ciPath), { recursive: true });
      fs.writeFileSync(ciPath, "on: [pull_request]\njobs:\n  visual-shell-screenshots:\n    steps:\n      - uses: actions/upload-artifact@v4\n        with:\n          name: v5-shell-screenshots-${{ github.sha }}\n");
      git(input.cwd, "add", ".");
      git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "tack shell page");
      return { exitCode: 0, transcript: "Implementation conclusion: server-rendered shell page.", logPath: "/dev/null", timedOut: false };
    };
    registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: tackSpawn, github }));
    startWorkflow(issueId);
    await pump(1);
    assert.equal(getIssue(issueId)!.status, "reviewing", `${variant.name}: test setup did not reach reviewing`);
    const headSha = getIssue(issueId)!.headSha!;
    const fetcher = {
      async findRunForHead(): Promise<never> {
        throw new Error("gh run list failed: HTTP 404: workflow visual.yml not found on the default branch");
      },
      async findRunForHeadForWorkflow({ headSha: runSha }: { cwd: string; workflow: string; headSha: string; repo?: string }) {
        return { databaseId: 990, headSha: runSha, conclusion: "success", status: "completed" };
      },
      async downloadArtifact({ destDir }: { cwd: string; runId: number; name: string; destDir: string }) {
        fs.mkdirSync(destDir, { recursive: true });
        variant.write(destDir, headSha);
      },
    };
    let seenPrompt = "";
    let stagedDuringSpawn = false;
    const capturingSpawn: ReviewerSpawnFn = async (input) => {
      seenPrompt = input.prompt;
      try {
        stagedDuringSpawn = fs.existsSync(path.join(stagingDirFor(input.cwd), "tack-visual", "captures", "shell-desktop-1440x900.png"));
      } catch {
        stagedDuringSpawn = false;
      }
      return verdictSpawn({ verdict: "approved" })(input);
    };
    registerEffectHandler("reviewer", (ctx) =>
      runReviewerEffect(ctx, { spawn: capturingSpawn, github, visualEvidenceFetcher: fetcher })
    );
    await pump(1);
    assert.match(seenPrompt, /Tack visual-shell screenshots: unavailable/, `${variant.name}: reviewer prompt explains unavailable Tack evidence (pre-fix prompt had no Tack section)`);
    assert.match(seenPrompt, variant.reason, `${variant.name}: prompt carries the factual reason`);
    assert.match(seenPrompt, /operator|CI/i, `${variant.name}: gap routed to CI/operator`);
    assert.match(seenPrompt, /do not.*speculative|never.*solely for missing|no coding round/i, `${variant.name}: no speculative code change requested`);
    assert.equal(stagedDuringSpawn, false, `${variant.name}: nothing staged for the reviewer`);
    const tackRecords = listArtifactsForIssue(issueId).filter((a) => a.kind === "tack_visual_evidence");
    assert.equal(tackRecords.length, 1, `${variant.name}: one tack_visual_evidence record`);
    const content = JSON.parse(tackRecords[0]!.contentJson!);
    assert.equal(content.state, "unavailable", `${variant.name}: recorded unavailable`);
    assert.match(content.reason ?? "", variant.reason, `${variant.name}: recorded reason`);
    assert.equal(readVisualEvidenceHold(issueId, headSha), null, `${variant.name}: no legacy 375px hold from Tack evidence`);
  }
});

// NOT-1901: the first blocking set A is frozen from the persisted round-1
// review and recovered by the round-2 reviewer (whichever reviewer that is).
// The round-2 prompt and the one corrected-verdict follow-up both carry A,
// the last reviewed SHA, and the full verdict schema. A new nit B after A is
// fixed is corrected to advisory in the same round — zero developer rounds.
const FROZEN_A_FINDING = {
  fingerprint: "a-blocker",
  severity: "blocking" as const,
  title: "Widget drops input",
  rationale: "Empty input throws instead of rendering the placeholder.",
};
const A_RESOLVED_DISPOSITION = {
  fingerprint: "a-blocker",
  disposition: "resolved" as const,
  evidence: "empty input renders the placeholder; repair.txt covers the regression test",
};

async function seedFrozenRound(issueId: string, github: GithubFn): Promise<{ firstHeadSha: string }> {
  await advanceToReviewing(issueId, github);
  const firstHeadSha = getIssue(issueId)!.headSha!;
  registerEffectHandler("reviewer", (ctx) =>
    runReviewerEffect(ctx, {
      spawn: verdictSpawn({ verdict: "changes_requested", findings: [FROZEN_A_FINDING] }),
      github,
    })
  );
  await pump(1);
  assert.equal(getIssue(issueId)!.status, "repairing", "setup: round-1 changes_requested queues repair");
  assert.equal(getIssue(issueId)!.currentRound, 2);
  const repairSpawn: SpawnFn = async (input) => {
    fs.appendFileSync(path.join(input.cwd, "repair.txt"), `repair ${input.sessionId}\n`);
    git(input.cwd, "add", ".");
    git(input.cwd, "-c", "user.email=agent@test", "-c", "user.name=Agent", "commit", "-q", "-m", "repair A");
    return { exitCode: 0, transcript: "Repair conclusion: fixed A.", logPath: "/dev/null", timedOut: false };
  };
  registerEffectHandler("developer", (ctx) => runDeveloperEffect(ctx, { spawn: repairSpawn, github }));
  await pump(1);
  assert.equal(getIssue(issueId)!.status, "reviewing", "setup: repair hands off to round-2 review");
  return { firstHeadSha };
}

test("NOT-1901: frozen A and the verdict schema appear on the round-2 prompt and the corrected-verdict follow-up; B corrected to advisory approves with zero developer rounds", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  const { firstHeadSha } = await seedFrozenRound(issueId, github);

  const prompts: string[] = [];
  let turn = 0;
  const spawn: ReviewerSpawnFn = async (input) => {
    prompts.push(input.prompt);
    turn += 1;
    const { baseSha, headSha } = shasFromPrompt(input.prompt);
    if (turn === 1) {
      // Round-2 first turn: A fixed (dispositioned), but a brand-new nit B
      // raised as blocking with no regression/mandatory-gate evidence.
      return {
        exitCode: 0,
        timedOut: false,
        logPath: "/dev/null",
        transcript: reviewerTranscript({
          baseSha,
          headSha,
          verdict: "changes_requested",
          frozenDispositions: [A_RESOLVED_DISPOSITION],
          findings: [{ fingerprint: "b-nit", severity: "blocking", title: "Rename variable", rationale: "nicer name please" }],
        }),
      };
    }
    // Corrected verdict: explicit valid approval on the current head, B advisory.
    return {
      exitCode: 0,
      timedOut: false,
      logPath: "/dev/null",
      transcript: reviewerTranscript({
        baseSha,
        headSha,
        verdict: "approved",
        frozenDispositions: [A_RESOLVED_DISPOSITION],
        findings: [{ fingerprint: "b-nit", severity: "non_blocking", title: "Rename variable", rationale: "nicer name please" }],
      }),
    };
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn, github }));
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "final_review", "corrected approval on round two reaches final review");
  assert.equal(issue.currentRound, 2, "no further developer round was spent");
  assert.equal(
    listWorkItemsForIssue(issueId).filter((i) => i.kind === "developer" && i.round > 2).length,
    0,
    "zero developer rounds beyond the A repair"
  );
  assert.equal(prompts.length, 2, "round-2 turn plus exactly one corrected-verdict follow-up");
  for (const [label, prompt] of [["round-2 initial", prompts[0]!], ["corrected follow-up", prompts[1]!]] as const) {
    assert.match(prompt, /`a-blocker`/, `${label}: frozen fingerprint A shown`);
    assert.match(prompt, /Widget drops input/, `${label}: frozen requirement A shown`);
    assert.ok(prompt.includes(firstHeadSha), `${label}: last reviewed SHA shown`);
    assert.match(prompt, /"frozenDispositions"/, `${label}: verdict schema reused`);
    assert.match(prompt, /"diffEvidence"/, `${label}: regression evidence fields in schema`);
  }
  assert.match(prompts[1]!, /corrected/i, "follow-up is the corrected-verdict request");
  const findings = listFindingsForIssue(issueId);
  const a = findings.find((f) => f.fingerprint === "a-blocker")!;
  const b = findings.find((f) => f.fingerprint === "b-nit")!;
  assert.equal(a.status, "resolved", "A resolved by the valid approval");
  assert.equal(b.severity, "non_blocking", "B stays visible as advisory, never blocking");
  assert.equal(github.publishCallCount(), 2, "round-1 changes and round-2 approval published; the contradictory verdict never published");
});

test("NOT-1901: a corrected verdict that stays contradictory fails closed as session_failed — no approval synthesized, freeze not reset", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await seedFrozenRound(issueId, github);

  const outcomes: unknown[] = [];
  const spawn: ReviewerSpawnFn = async (input) => {
    const { baseSha, headSha } = shasFromPrompt(input.prompt);
    return {
      exitCode: 0,
      timedOut: false,
      logPath: "/dev/null",
      transcript: reviewerTranscript({
        baseSha,
        headSha,
        verdict: "changes_requested",
        frozenDispositions: [A_RESOLVED_DISPOSITION],
        findings: [{ fingerprint: "b-nit", severity: "blocking", title: "Rename variable", rationale: "nicer name please" }],
      }),
    };
  };
  registerEffectHandler("reviewer", async (ctx) => {
    const outcome = await runReviewerEffect(ctx, { spawn, github });
    outcomes.push(outcome);
    return outcome;
  });
  await pump(1);

  const failed = outcomes.find((o) => (o as { kind?: string }).kind === "session_failed") as { reason?: string } | undefined;
  assert.ok(failed, "repeated contradiction ends as session_failed (existing invalid-review handling)");
  assert.match(failed!.reason ?? "", /reviewer_contradictory_verdict/);
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "reviewing", "no approval synthesized and no developer round spent");
  assert.equal(issue.currentRound, 2);
  assert.equal(github.publishCallCount(), 1, "only the round-1 verdict was ever published");
  assert.ok(
    listWorkItemsForIssue(issueId).some((i) => i.kind === "reviewer" && i.status === "pending"),
    "the invalid verdict re-queues the reviewer; the frozen set (from persisted reviews) is unchanged"
  );
});

test("NOT-1901 repair: a raw approved verdict carrying unresolved A as blocking gets one corrected verdict — normalization must not turn it into a legitimate repair round", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await seedFrozenRound(issueId, github);

  const prompts: string[] = [];
  let turn = 0;
  const spawn: ReviewerSpawnFn = async (input) => {
    prompts.push(input.prompt);
    turn += 1;
    const { baseSha, headSha } = shasFromPrompt(input.prompt);
    if (turn === 1) {
      // The reviewer's RAW verdict approves while A is unresolved and still
      // listed blocking. Normalizing first would rewrite this to a
      // legitimate-looking changes_requested (A unresolved + failedBehavior)
      // and spend a developer round without any corrected-verdict request.
      return {
        exitCode: 0,
        timedOut: false,
        logPath: "/dev/null",
        transcript: reviewerTranscript({
          baseSha,
          headSha,
          verdict: "approved",
          frozenDispositions: [
            {
              fingerprint: "a-blocker",
              disposition: "unresolved",
              evidence: "widget.ts still throws on empty input",
              failedBehavior: "empty input throws TypeError at render",
            },
          ],
          findings: [FROZEN_A_FINDING],
        }),
      };
    }
    return {
      exitCode: 0,
      timedOut: false,
      logPath: "/dev/null",
      transcript: reviewerTranscript({
        baseSha,
        headSha,
        verdict: "approved",
        frozenDispositions: [A_RESOLVED_DISPOSITION],
        findings: [],
      }),
    };
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn, github }));
  await pump(1);

  assert.equal(prompts.length, 2, "the contradictory raw approval receives exactly one corrected-verdict request on the same head");
  assert.match(prompts[1]!, /corrected/i, "second turn is the corrected-verdict request");
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "final_review", "the corrected valid approval reaches final review on round two");
  assert.equal(issue.currentRound, 2, "no developer round was spent on the contradictory verdict");
  assert.equal(
    listWorkItemsForIssue(issueId).filter((i) => i.kind === "developer" && i.round > 2).length,
    0,
    "zero developer rounds beyond the A repair"
  );
  assert.equal(github.publishCallCount(), 2, "round-1 changes and the corrected approval published; the contradictory verdict never published");
  assert.equal(listFindingsForIssue(issueId).find((f) => f.fingerprint === "a-blocker")!.status, "resolved");
});

test("NOT-1901 repair: a stale-SHA verdict against the frozen set gets one corrected-verdict request on the same head before invalid-review handling", async () => {
  const issueId = await makeIssue();
  const github = fakeGithub();
  await seedFrozenRound(issueId, github);

  const prompts: string[] = [];
  let turn = 0;
  const spawn: ReviewerSpawnFn = async (input) => {
    prompts.push(input.prompt);
    turn += 1;
    const { baseSha, headSha } = shasFromPrompt(input.prompt);
    if (turn === 1) {
      // Stale head echo: the verdict was not produced for the pinned head.
      // It must reach the corrected-verdict request on the same head, not
      // short-circuit to session_failed before that handler.
      return {
        exitCode: 0,
        timedOut: false,
        logPath: "/dev/null",
        transcript: reviewerTranscript({
          baseSha,
          headSha: "f".repeat(40),
          verdict: "approved",
          frozenDispositions: [A_RESOLVED_DISPOSITION],
          findings: [],
        }),
      };
    }
    return {
      exitCode: 0,
      timedOut: false,
      logPath: "/dev/null",
      transcript: reviewerTranscript({
        baseSha,
        headSha,
        verdict: "approved",
        frozenDispositions: [A_RESOLVED_DISPOSITION],
        findings: [],
      }),
    };
  };
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn, github }));
  await pump(1);

  assert.equal(prompts.length, 2, "the stale verdict receives exactly one corrected-verdict request on the same head");
  assert.match(prompts[1]!, /corrected/i, "second turn is the corrected-verdict request");
  assert.match(prompts[1]!, /stale headSha/, "the correction names the stale SHA");
  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "final_review", "the corrected verdict on the pinned head reaches final review");
  assert.equal(issue.currentRound, 2, "no developer round was spent");
  assert.equal(github.publishCallCount(), 2, "only the round-1 verdict and the corrected approval were published");
});

test("NOT-1901: the verdict follow-up prompt reuses the JSON verdict schema and shows the frozen set", () => {
  const prompt = buildReviewerVerdictFollowUpPrompt({
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    priorTranscript: "prose without a verdict",
    frozenBlockers: [{ ...FROZEN_A_FINDING, firstHeadSha: "c".repeat(40), firstRound: 1 }],
    lastReviewedSha: "c".repeat(40),
  });
  assert.match(prompt, /"baseSha" to exactly "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"/);
  assert.match(prompt, /"headSha" to exactly "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"/);
  assert.match(prompt, /"frozenDispositions":\[\{"fingerprint":"\.\.\.","disposition":"resolved"\|"unresolved","evidence":"\.\.\.","failedBehavior":"\.\.\."\}\]/);
  assert.match(prompt, /`a-blocker`/);
  assert.ok(prompt.includes("c".repeat(40)), "last reviewed SHA shown");
});

// NOT-1939 (NOT-1921 replay, real reviewer path): frozen criteria are
// [agent] fixture tests only and Dealer's visual review is not required.
// The reviewer's only blocking finding asks for rendered app screenshots.
// It is recorded non_blocking, no developer round starts, and the review
// ends approved (final_review).
test("NOT-1939: NOT-1921 replay — screenshot-evidence blocker is advisory on the real path, zero developer rounds, ends approved", async () => {
  const issueId = await makeIssue({
    acceptanceCriteria: "- [ ] [agent] Fixture tests pass for the widget change.",
  });
  const github = fakeGithub();
  await advanceToReviewing(issueId, github);
  const roundBefore = getIssue(issueId)!.currentRound;
  const spawn = verdictSpawn({
    verdict: "changes_requested",
    findings: [{
      fingerprint: "orca-sessions-visual-evidence-missing",
      severity: "blocking",
      title: "Real rendered Orca / Sessions screenshots required",
      rationale: "Provide rendered app screenshots proving the Sessions surface renders correctly.",
    }],
  });
  registerEffectHandler("reviewer", (ctx) => runReviewerEffect(ctx, { spawn, github }));
  await pump(1);

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "final_review", "the review ends approved");
  assert.equal(issue.currentRound, roundBefore, "no review round spent");
  assert.equal(
    listWorkItemsForIssue(issueId).filter((i) => i.kind === "developer" && i.round > roundBefore).length,
    0,
    "zero developer rounds started"
  );
  const finding = listFindingsForIssue(issueId).find((f) => f.fingerprint === "orca-sessions-visual-evidence-missing");
  assert.ok(finding, "the finding stays visible");
  assert.equal(finding.severity, "non_blocking", "recorded as advice, not a blocker");
  const published = listArtifactsForIssue(issueId).find((a) => a.kind === "review_published");
  assert.ok(published);
  assert.equal(JSON.parse(published!.contentJson!).event, "APPROVE");
});
