// packages/server/src/coordinator/restart-recovery.integration.test.ts
//
// NOT-131: a coordinator RESTART must not kill live workers.
//
// NOT-124 made lease expiry a liveness check, but scoped the evidence to the process that
// produced it — so every restart (`tsx watch` reload, crash, operator restart, deploy)
// regenerated COORDINATOR_PROCESS_OWNER, every in-flight session read "unknown", and the
// guard could never fire. Observed 2026-09-16: four developer attempts in 22 minutes, each
// failed "presumed dead" by a different coordinator owner, each leaving its CLI running —
// at peak three `claude -p` processes implementing one ticket in three worktrees. One was
// failed 13 seconds after an operator restart, heartbeating up to the moment the old
// process went away.
//
// These are that run's acceptance scenarios. The restart is simulated the way it actually
// happens: the session row carries a process_owner from a coordinator that is gone, while
// the child it names is still running.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-restart-"));
process.env.COORDINATOR_FAIL_BACKOFF_MS = "0";
process.env.COORDINATOR_LEASE_MS = "60000";

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue } = await import("../repository/issues.js");
const {
  createWorkerSession,
  startSession,
  recordSessionProcess,
  listWorkerSessionsForIssue,
  getWorkerSession,
  patchRunningSession,
} = await import("../repository/worker-sessions.js");
const { getWorkItem, listWorkItemsForIssue, claimWorkItem, bindWorkItemSession } = await import(
  "../repository/work-items.js"
);
const { startWorkflow } = await import("./commands.js");
const { enqueueIssue, getQueuedEntryForIssue } = await import("../repository/queue-entries.js");
const { recoverCoordinator } = await import("./recovery.js");
const {
  COORDINATOR_PROCESS_OWNER,
  inspectWorkerProcess,
  processLiveness,
  readProcessStartTime,
  terminateWorkerProcess} = await import("./process-liveness.js");

const LEASE_MS = 60_000;
/** A clock far enough past any lease that timestamp-only recovery would always reclaim. */
const LONG_AFTER = () => Date.now() + 3_600_000;

/**
 * A process_owner naming a coordinator that no longer exists, on THIS host — exactly what a
 * session row holds a moment after a restart. The pid it names is irrelevant; what matters
 * is that it is not COORDINATOR_PROCESS_OWNER.
 */
const DEAD_COORDINATOR = `${os.hostname()}:999999:0badc0de`;
/** The other machine case, where no local probe is meaningful at all. */
const OTHER_HOST = "some-other-host:999:abcd1234";

before(() => migrate());
beforeEach(() => {
  getDb().exec("DELETE FROM work_items");
});

interface LiveChild {
  pid: number;
  startTime: string;
  exited: Promise<"exited">;
  kill: () => void;
}

const spawnedChildren: LiveChild[] = [];

/** A genuinely alive, same-user process standing in for a spawned agent CLI. */
function spawnLiveChild(): LiveChild {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const pid = child.pid!;
  const startTime = readProcessStartTime(pid)!;
  assert.ok(startTime, "ps must report a start time for a process we just spawned");
  const live: LiveChild = {
    pid,
    startTime,
    exited: new Promise<"exited">((resolve) => child.once("exit", () => resolve("exited"))),
    kill: () => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }};
  spawnedChildren.push(live);
  return live;
}

/** Resolves "exited" or "still-running" — never hangs the runner on a process that lives. */
function exitedWithin(child: LiveChild, ms: number): Promise<"exited" | "still-running"> {
  return Promise.race([
    child.exited,
    new Promise<"still-running">((resolve) => {
      const t = setTimeout(() => resolve("still-running"), ms);
      t.unref?.();
    }),
  ]);
}

after(async () => {
  for (const child of spawnedChildren) child.kill();
  await Promise.all(spawnedChildren.map((c) => exitedWithin(c, 2_000)));
});

/** A pid that certainly no longer exists: spawn a process, then wait for it to exit. */
async function deadPid(): Promise<{ pid: number; startTime: string }> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid!;
  const startTime = readProcessStartTime(pid) ?? "Thu Jan  1 00:00:00 1970";
  await new Promise<void>((resolve) => child.on("close", () => resolve()));
  return { pid, startTime };
}

function newIssue(): string {
  return createIssue({
    title: "Survive the restart",
    acceptanceCriteria: "It survives",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual"}).id;
}

/** A leased developer work item with a running session bound to it, as a live attempt has. */
function leasedAttempt(leaseMs = LEASE_MS): { issueId: string; itemId: string; sessionId: string } {
  const issueId = newIssue();
  startWorkflow(issueId);
  const item = listWorkItemsForIssue(issueId).find((i) => i.kind === "developer")!;
  const claimed = claimWorkItem("loop-test", { leaseMs })!;
  const session = createWorkerSession({
    issueId,
    role: "developer",
    round: 1,
    agentId: BUILTIN_AGENT_CLAUDE_ID,
    runtime: null});
  startSession(session.id);
  assert.equal(bindWorkItemSession(item.id, session.id, claimed.leaseToken!), true);
  return { issueId, itemId: item.id, sessionId: session.id };
}

// ------------------------------------------------- the ticket's headline acceptance case

test("NOT-1315: a restart reclaims a legacy local attempt instead of pid-holding it", async () => {
  // The row names a dead coordinator and a still-running local CLI — the old
  // NOT-131 headline case. Local execution is gone: the attempt has no Runner
  // job, so lease expiry reclaims it visibly and the pid is never signalled.
  const { itemId, sessionId, issueId } = leasedAttempt();
  const child = spawnLiveChild();
  recordSessionProcess(sessionId, child.pid, DEAD_COORDINATOR, child.startTime);

  const res = await recoverCoordinator({ now: LONG_AFTER(), clockJump: null });

  assert.deepEqual(res.reclaimed, [itemId], "a legacy attempt is reclaimed on lease expiry, not held on pid evidence");
  assert.deepEqual(res.deadLettered, []);
  assert.deepEqual(res.heldAlive, []);
  assert.equal(getWorkItem(itemId)!.status, "pending");
  assert.match(listWorkerSessionsForIssue(issueId)[0].errorJson ?? "", /presumed dead/);
  assert.equal(await exitedWithin(child, 200), "still-running", "and the recorded pid is never signalled");
});

test("NOT-1315: a legacy expired lease reclaims exactly once and stops re-raising", async () => {
  const { itemId, sessionId } = leasedAttempt(0);
  const child = spawnLiveChild();
  recordSessionProcess(sessionId, child.pid, DEAD_COORDINATOR, child.startTime);

  const first = await recoverCoordinator({ now: Date.now() + 1_000, clockJump: null });
  assert.deepEqual(first.reclaimed, [itemId]);
  assert.deepEqual(first.heldAlive, []);
  assert.equal(getWorkItem(itemId)!.status, "pending");

  const second = await recoverCoordinator({ now: Date.now() + 1_000, clockJump: null });
  assert.deepEqual(second.heldAlive, []);
  assert.deepEqual(second.reclaimed, [], "already reclaimed — the item is pending, not leased");
  assert.equal(await exitedWithin(child, 200), "still-running", "the legacy pid is never signalled");
});

// ------------------------------------------------------------- NOT-116 must not regress

test("NOT-116: a restart still reclaims a lease whose CLI really exited", async () => {
  const { itemId, sessionId, issueId } = leasedAttempt();
  const { pid, startTime } = await deadPid();
  recordSessionProcess(sessionId, pid, DEAD_COORDINATOR, startTime);

  const res = await recoverCoordinator({ now: LONG_AFTER(), clockJump: null });

  assert.deepEqual(res.reclaimed, [itemId], "a genuinely dead worker is still reclaimed");
  assert.deepEqual(res.heldAlive, []);
  assert.equal(getWorkItem(itemId)!.status, "pending");
  assert.match(listWorkerSessionsForIssue(issueId)[0].errorJson ?? "", /presumed dead/);
});

test("NOT-131: a recycled pid is not mistaken for the worker that recorded it", async () => {
  // The hazard the owner-scoping existed to prevent, and the reason a bare pid is not
  // portable evidence: this pid is alive, but it is not the process the session spawned.
  const { itemId, sessionId } = leasedAttempt();
  const stranger = spawnLiveChild();
  recordSessionProcess(sessionId, stranger.pid, DEAD_COORDINATOR, "Thu Jan  1 00:00:00 1970");

  const res = await recoverCoordinator({ now: LONG_AFTER(), clockJump: null });

  assert.deepEqual(res.reclaimed, [itemId], "a start-time mismatch is positive evidence of death");
  assert.deepEqual(res.heldAlive, []);
  assert.equal(
    await exitedWithin(stranger, 200),
    "still-running",
    "and the unrelated program that inherited the pid is never signalled"
  );
});

// --------------------------------------------------- the cases that stay "unknown" (AC 2)

test("NOT-131: a pre-upgrade row is never read as alive, and never signalled", async () => {
  // A session in flight across the upgrade: NOT-124 wrote a pid and an owner, the
  // start-time column is NULL. Reading that as evidence would be strictly wrong in both
  // directions — so it degrades to timestamp-only, and the pid is left untouched because
  // nothing here identifies it.
  const { itemId, sessionId } = leasedAttempt();
  const child = spawnLiveChild();
  recordSessionProcess(sessionId, child.pid, DEAD_COORDINATOR, null);

  assert.equal(processLiveness(child.pid, DEAD_COORDINATOR, null), "unknown");
  const res = await recoverCoordinator({ now: LONG_AFTER(), clockJump: null });

  assert.deepEqual(res.reclaimed, [itemId]);
  assert.equal(await exitedWithin(child, 200), "still-running", "an unidentifiable pid is not killed");
});

test("NOT-131: another host's pid is neither probed nor signalled", async () => {
  const { itemId, sessionId } = leasedAttempt();
  const child = spawnLiveChild();
  recordSessionProcess(sessionId, child.pid, OTHER_HOST, child.startTime);

  assert.equal(processLiveness(child.pid, OTHER_HOST, child.startTime), "unknown");
  const res = await recoverCoordinator({ now: LONG_AFTER(), clockJump: null });

  assert.deepEqual(res.reclaimed, [itemId]);
  assert.equal(await exitedWithin(child, 200), "still-running");
});

// ------------------------------------------- the bound that keeps "alive" from stalling

test("NOT-1315: a legacy attempt past any ceiling is reclaimed, never killed by pid", async () => {
  // The old ceiling test killed a verified-alive CLI before reclaiming. With
  // pid polling deleted, reclaim needs no kill: the item returns to pending
  // and the recorded local pid is left entirely alone.
  const { itemId, sessionId, issueId } = leasedAttempt();
  const child = spawnLiveChild();
  recordSessionProcess(sessionId, child.pid, DEAD_COORDINATOR, child.startTime);

  const res = await recoverCoordinator({ now: Date.now() + 60_000, clockJump: null });

  assert.deepEqual(res.heldAlive, []);
  assert.deepEqual(res.reclaimed, [itemId]);
  assert.equal(getWorkItem(itemId)!.status, "pending");
  assert.match(listWorkerSessionsForIssue(issueId)[0].errorJson ?? "", /presumed dead/);
  assert.equal(await exitedWithin(child, 200), "still-running", "no successor-race kill: recovery never signals a pid");
});

test("NOT-131: a sleep grace still protects a lease the ceiling would otherwise reclaim", async () => {
  // A host that slept burned the session's wall-clock budget without the CLI running for
  // any of it, so the ceiling can fire on a perfectly healthy run. NOT-125's window must
  // still win, and the CLI must survive it.
  const { itemId, sessionId } = leasedAttempt();
  const child = spawnLiveChild();
  recordSessionProcess(sessionId, child.pid, DEAD_COORDINATOR, child.startTime);

  const now = Date.now() + 60_000;
  const res = await recoverCoordinator({
    now,
    clockJump: { detectedAt: now, graceUntil: now + 60_000, wallGapMs: 0, unelapsedMs: 0, unobservedMs: 0 }});

  assert.deepEqual(res.reclaimed, []);
  assert.deepEqual(res.heldAcrossClockJump, [itemId]);
  assert.equal(await exitedWithin(child, 200), "still-running");
});

// ------------------------------------------------------------------------ unit coverage

test("readProcessStartTime identifies a process and distinguishes the next one", async () => {
  const child = spawnLiveChild();
  assert.equal(readProcessStartTime(child.pid), child.startTime, "stable for one process");
  const gone = await deadPid();
  assert.equal(readProcessStartTime(gone.pid), null, "null once the process is gone");
  assert.equal(readProcessStartTime(0), null);
  assert.equal(readProcessStartTime(null), null);
});

test("PR #50 [P1]: a current-owner pid is corroborated too, not trusted on the owner alone", () => {
  // `COORDINATOR_PROCESS_OWNER` proves which coordinator wrote the row, not that the pid
  // still belongs to the child it named. This module keeps no `ChildProcess` handle, so a
  // child that exited while its row stayed `running` can have its pid recycled under a
  // coordinator that is still alive — and before this, that recycled stranger read "alive"
  // AND was authorized for a SIGKILL purely because the owner string matched.
  const child = spawnLiveChild();

  const recycled = inspectWorkerProcess(child.pid, COORDINATOR_PROCESS_OWNER, "Thu Jan  1 00:00:00 1970");
  assert.equal(recycled.verdict, "dead", "a start-time mismatch is not our worker");
  assert.equal(recycled.signalable, false, "and must never authorize a kill");

  const real = inspectWorkerProcess(child.pid, COORDINATOR_PROCESS_OWNER, child.startTime);
  assert.equal(real.verdict, "alive");
  assert.equal(real.signalable, true);
});

test("a current-owner pid with no recorded start time keeps NOT-124's verdict, without the kill", () => {
  // `ps` can fail at spawn time, leaving the column null. The verdict must stay "alive" —
  // downgrading it would re-expose the sleeping-laptop teardown NOT-124 fixed — but with
  // nothing to corroborate, signalling is still refused.
  const child = spawnLiveChild();
  const check = inspectWorkerProcess(child.pid, COORDINATOR_PROCESS_OWNER, null);
  assert.equal(check.verdict, "alive");
  assert.equal(check.signalable, false);
  assert.equal(processLiveness(process.pid, COORDINATOR_PROCESS_OWNER), "alive");
});

/**
 * A `ps` that fails its FIRST invocation and then works normally — the transient failure
 * that made the old two-probe design kill a healthy worker. Prepended to PATH so
 * `readProcessStartTime`'s `execFileSync("ps", ...)` resolves to it.
 */
function installFlakyPs(): { dir: string; restore: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-flaky-ps-"));
  const state = path.join(dir, "used");
  fs.writeFileSync(
    path.join(dir, "ps"),
    `#!/bin/sh\nif [ ! -f "${state}" ]; then : > "${state}"; exit 1; fi\nexec /bin/ps "$@"\n`,
    { mode: 0o755 }
  );
  const realPath = process.env.PATH;
  process.env.PATH = `${dir}:${realPath ?? ""}`;
  return { dir, restore: () => { process.env.PATH = realPath; } };
}

test("NOT-1315: recovery never probes ps and never kills — a legacy attempt reclaims with its pid untouched", async () => {
  // The PR #50 interleaving (flaky first ps, successful second ps authorizing
  // a kill) cannot recur: recovery no longer probes or signals pids at all.
  // The single-observation invariant itself stays covered by the
  // inspectWorkerProcess unit tests above (the module remains for the
  // coordinator-local browser probe / legacy evidence).
  const { itemId, sessionId } = leasedAttempt();
  const child = spawnLiveChild();
  recordSessionProcess(sessionId, child.pid, DEAD_COORDINATOR, child.startTime);

  const ps = installFlakyPs();
  let res;
  try {
    res = await recoverCoordinator({ now: LONG_AFTER(), clockJump: null });
  } finally {
    ps.restore();
  }

  assert.deepEqual(res.reclaimed, [itemId]);
  assert.equal(await exitedWithin(child, 200), "still-running", "recovery never signals a recorded pid");
});

test("a host with no usable ps reaches no verdict, and signals nothing", async () => {
  // The permanent version (BusyBox has no `lstart`): every cross-owner pid degrades to the
  // timestamp-only behaviour NOT-116 shipped, rather than every live worker being reclaimed.
  const child = spawnLiveChild();
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-no-ps-"));
  const realPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    assert.equal(readProcessStartTime(child.pid), null, "ps is genuinely unavailable here");

    const foreign = inspectWorkerProcess(child.pid, DEAD_COORDINATOR, child.startTime);
    assert.equal(foreign.verdict, "unknown");
    assert.equal(foreign.signalable, false);

    // Our own child still holds — a `ps` outage must not re-expose the NOT-124 teardown.
    const ours = inspectWorkerProcess(child.pid, COORDINATOR_PROCESS_OWNER, child.startTime);
    assert.equal(ours.verdict, "alive");
    assert.equal(ours.signalable, false, "but still nothing to corroborate a kill with");
  } finally {
    process.env.PATH = realPath;
  }
});

test("terminateWorkerProcess declines a pid the caller could not identify", async () => {
  const child = spawnLiveChild();
  assert.equal(await terminateWorkerProcess(child.pid, false), "unverified");
  assert.equal(await exitedWithin(child, 200), "still-running");
});

test("terminateWorkerProcess stops an identified process and reports an already-dead one", async () => {
  const child = spawnLiveChild();
  assert.equal(await terminateWorkerProcess(child.pid, true), "stopped");
  assert.equal(await exitedWithin(child, 5_000), "exited");

  const gone = await deadPid();
  assert.equal(await terminateWorkerProcess(gone.pid, true), "stopped");
  assert.equal(await terminateWorkerProcess(null, true), "stopped");
});

// =====================================================================================
// NOT-779: reconcile every in-flight issue after a restart, against a reopened database.
//
// Each fixture is written, the DB handle is closed (the old coordinator is gone), and the
// reconciliation runs against a fresh connection — exactly what startup sees. GitHub is a
// fake that counts every read and offers no write at all, and the merge seam counts calls,
// so "no duplicate branch/PR" and "no merge" are asserted as effect counts, not inferred.
// =====================================================================================

const { closeDb } = await import("../db/index.js");
const { getIssue, transitionIssue } = await import("../repository/issues.js");
const { enqueueWorkItem, cancelWorkItem } = await import("../repository/work-items.js");
const { createHumanAction, listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { getActiveWorkflowInstance, listWorkflowEventsForIssue } = await import(
  "../repository/workflow-events.js"
);
const {
  parkUnverifiableStartupWorkers,
  reconcileInFlightIssues,
  setRecoveryRemoteForTests,
  stopAllHeldWorkerReattach,
} = await import("./recovery.js");
const { deriveLiveProgressFromLog } = await import("./session-progress.js");
// NOT-1315: the "live" fixture is a Runner attempt (persisted job id), so its
// lease is held on Runner evidence; the dead/unknown fixtures stay legacy.
const { persistRunnerState, setRunnerJobClientForTests } = await import("./runner-spawn.js");
const { AUTO_MERGE_INTENT, setMergePrForTests } = await import("./auto-merge.js");
const { deferLeasedWorkItemForChecksPending } = await import("./usage-cap-defer.js");
type RemotePr = import("./recovery.js").RecoveryRemotePr;

interface FakeGitHub {
  /** PR by number. A function value throws to simulate an unreadable GitHub. */
  prs: Map<number, RemotePr | (() => never)>;
  /** PRs listed for a head branch. */
  byBranch: Map<string, RemotePr[]>;
  views: number[];
  lists: string[];
}

function installFakeGitHub(): FakeGitHub {
  const gh: FakeGitHub = { prs: new Map(), byBranch: new Map(), views: [], lists: [] };
  setRecoveryRemoteForTests({
    async viewPr(_issue, number) {
      gh.views.push(number);
      const pr = gh.prs.get(number);
      if (!pr) throw new Error(`no such PR #${number}`);
      if (typeof pr === "function") pr();
      return pr as RemotePr;
    },
    async listBranchPrs(_issue, branch) {
      gh.lists.push(branch);
      return gh.byBranch.get(branch) ?? [];
    },
  });
  return gh;
}

let mergeCalls = 0;

/** Park every issue from earlier tests so each NOT-779 case reconciles only its own. */
function isolate(): FakeGitHub {
  getDb().exec("UPDATE issues SET status = 'closed' WHERE status NOT IN ('done', 'closed')");
  mergeCalls = 0;
  setMergePrForTests(async () => {
    mergeCalls += 1;
    return { ok: false, reason: "merge must never be reached from restart recovery" } as never;
  });
  return installFakeGitHub();
}

/** The restart: drop the connection the old coordinator held; the next read reopens it. */
function restart(): void {
  closeDb();
}

const branchOf = (issueId: string) => getIssue(issueId)!.branch ?? `issue-${issueId}`;
const openPr = (number: number, branch: string): RemotePr => ({
  number,
  state: "OPEN",
  headRefName: branch,
  headRefOid: "a".repeat(40),
});

function activeItems(issueId: string) {
  return listWorkItemsForIssue(issueId).filter((w) => w.status === "pending" || w.status === "leased");
}

/** A started workflow whose only developer item is cancelled — nothing queued, nothing leased. */
function strandedDeveloping(): string {
  const issueId = newIssue();
  startWorkflow(issueId);
  for (const item of listWorkItemsForIssue(issueId)) cancelWorkItem(item.id);
  return issueId;
}

/** An issue moved to `to` via legal transitions, carrying a persisted PR, with no queued work. */
function issueAt(
  to: "reviewing" | "repairing" | "final_review" | "needs_human",
  prNumber: number,
  patch: { currentOwner?: "system" | "human"; currentIntent?: string } = {}
): string {
  const issueId = strandedDeveloping();
  const branch = `issue-${issueId}`;
  transitionIssue(issueId, "reviewing", { branch, prNumber, headSha: "a".repeat(40) });
  if (to === "repairing") transitionIssue(issueId, "repairing");
  if (to === "final_review") transitionIssue(issueId, "final_review", patch);
  if (to === "needs_human") transitionIssue(issueId, "needs_human", { currentOwner: "human", ...patch });
  return issueId;
}

function pendingReviewer(issueId: string) {
  const instance = getActiveWorkflowInstance(issueId)!;
  return enqueueWorkItem({
    issueId,
    workflowInstanceId: instance.id,
    kind: "reviewer",
    round: getIssue(issueId)!.currentRound,
    payload: { inputSha: "a".repeat(40) },
    idempotencyKey: `${instance.id}:reviewer:fixture`,
  });
}

function pendingDeveloper(issueId: string, payload: Record<string, unknown>) {
  const instance = getActiveWorkflowInstance(issueId)!;
  return enqueueWorkItem({
    issueId,
    workflowInstanceId: instance.id,
    kind: "developer",
    round: getIssue(issueId)!.currentRound,
    payload,
    idempotencyKey: `${instance.id}:developer:fixture`,
  });
}

function verdictFor(results: Awaited<ReturnType<typeof reconcileInFlightIssues>>, issueId: string) {
  return results.find((r) => r.issueId === issueId)?.verdict;
}

const reconciledEvents = (issueId: string) =>
  listWorkflowEventsForIssue(issueId).filter((e) => e.type === "recovery.reconciled");

test("NOT-779: every in-flight stage survives a reopened database on a worker, a next step, a wait, or a human action", async () => {
  const gh = isolate();

  // Leased attempts first: claimWorkItem takes the oldest pending item in the queue.
  const live = leasedAttempt();
  const liveChild = spawnLiveChild();
  recordSessionProcess(live.sessionId, liveChild.pid, DEAD_COORDINATOR, liveChild.startTime);
  persistRunnerState(live.sessionId, { jobId: `dealer:${live.sessionId}`, cursor: 0, state: "running" });
  setRunnerJobClientForTests({
    async submit() { throw new Error("no submit in reconcile fixture"); },
    async get(jobId, cursor) {
      return { jobId, status: "running" as const, cursor, events: [], queuedAtRunner: null, result: null, error: null };
    },
    async cancel() {},
  });

  const dead = leasedAttempt();
  const gone = await deadPid();
  recordSessionProcess(dead.sessionId, gone.pid, DEAD_COORDINATOR, gone.startTime);

  const unknown = leasedAttempt();
  const otherHostChild = spawnLiveChild();
  recordSessionProcess(unknown.sessionId, otherHostChild.pid, OTHER_HOST, otherHostChild.startTime);

  // admitted: created, never enqueued, never started — a draft the admitter never
  // sees, so recovery admits it (NOT-1195) instead of only logging not_queued.
  const admitted = newIssue();

  // queued: created and enqueued, not yet admitted.
  const enqueued = newIssue();
  enqueueIssue(enqueued);

  // reviewing: a reviewer queued at the current head of an open PR.
  const reviewing = issueAt("reviewing", 101);
  gh.prs.set(101, openPr(101, branchOf(reviewing)));
  const reviewerItem = pendingReviewer(reviewing);

  // CI-waiting: a publish-only developer item deferred on pending CI for an open PR.
  const ciWait = issueAt("repairing", 102);
  gh.prs.set(102, openPr(102, branchOf(ciWait)));
  const ciItem = pendingDeveloper(ciWait, { publishOnly: true, branch: branchOf(ciWait), checksWaitDeferrals: 1 });

  // merge: parked for the auto-merge finalizer (which owns the reviewed-head + CI gates).
  const merging = issueAt("final_review", 103, { currentOwner: "system", currentIntent: AUTO_MERGE_INTENT });
  gh.prs.set(103, openPr(103, branchOf(merging)));

  // needs_human: an existing operator action.
  const parked = issueAt("needs_human", 104);
  gh.prs.set(104, openPr(104, branchOf(parked)));
  const existingAction = createHumanAction({
    issueId: parked,
    workflowInstanceId: getActiveWorkflowInstance(parked)!.id,
    actionType: "policy_escalation",
    reason: "fixture escalation",
    question: "Resume development, or close the issue?",
    responseOptions: [
      { choice: "resume", label: "Resume development" },
      { choice: "close", label: "Close" },
    ],
  });

  restart();
  parkUnverifiableStartupWorkers();
  const first = await reconcileInFlightIssues({ startupId: "boot-1" });

  assert.equal(verdictFor(first, live.issueId), "held_worker");
  assert.equal(getWorkItem(live.itemId)!.status, "leased", "a live worker keeps its lease");
  assert.equal(await exitedWithin(liveChild, 200), "still-running", "and its CLI is left alone");

  // NOT-1315: a legacy leased attempt (dead pid or not) is rejected at startup.
  assert.equal(verdictFor(first, dead.issueId), "human_wait");
  assert.equal(getIssue(dead.issueId)!.status, "needs_human");
  assert.equal(getWorkItem(dead.itemId)!.status, "dead");
  assert.equal(verdictFor(first, unknown.issueId), "human_wait");
  assert.equal(getIssue(unknown.issueId)!.status, "needs_human");
  assert.match(getIssue(unknown.issueId)!.currentIntent!, /legacy local worker attempt rejected/);
  assert.equal(getWorkItem(unknown.itemId)!.status, "dead");
  assert.equal(await exitedWithin(otherHostChild, 200), "still-running", "do not signal an unknown process");

  assert.equal(verdictFor(first, admitted), "queued", "NOT-1195: recovery admits it, so a live row backs queued");
  assert.ok(getQueuedEntryForIssue(admitted), "recovery created the queue row through the existing mechanism");
  assert.equal(verdictFor(first, enqueued), "queued");
  assert.equal(verdictFor(first, reviewing), "pending_next_step");
  assert.equal(getWorkItem(reviewerItem.id)!.status, "pending", "the required review on this head stands");
  assert.equal(verdictFor(first, ciWait), "pending_next_step");
  assert.equal(getWorkItem(ciItem.id)!.status, "pending", "the pending-CI wait stands");
  assert.equal(verdictFor(first, merging), "auto_merge_wait");
  assert.equal(getIssue(merging)!.status, "final_review");
  assert.equal(verdictFor(first, parked), "human_wait");
  const parkedActions = listHumanActionsForIssue(parked).filter((a) => a.status === "open");
  assert.deepEqual(parkedActions.map((a) => a.id), [existingAction.id], "the existing action stays actionable");
  assert.equal(getIssue(parked)!.status, "needs_human");

  // The Runner-backed live worker is held on Runner evidence; both legacy
  // attempts were already rejected (dead) at startup, so reclaim takes neither.
  const reclaim = await recoverCoordinator({ now: LONG_AFTER(), clockJump: null });
  assert.ok(!reclaim.reclaimed.includes(dead.itemId), "the legacy dead attempt was rejected at startup, not reclaimed");
  assert.equal(getWorkItem(dead.itemId)!.status, "dead");
  assert.ok(reclaim.heldAlive.includes(live.itemId));
  assert.equal(activeItems(unknown.issueId).length, 0, "no replacement may race an unverifiable worker");

  restart();
  const second = await reconcileInFlightIssues({ startupId: "boot-1" });
  assert.equal(verdictFor(second, dead.issueId), "human_wait", "still parked on the legacy rejection");
  for (const id of [live.issueId, dead.issueId, unknown.issueId, reviewing, ciWait]) {
    assert.ok(activeItems(id).length <= 1, `no duplicate active work for ${id}`);
  }
  assert.equal(activeItems(dead.issueId).length, 0, "no replacement races a rejected legacy attempt");
  assert.equal(reconciledEvents(reviewing).length, 1, "a repeated pass in the same startup adds no duplicate evidence");
  assert.equal(reconciledEvents(admitted).length, 1, "the admitted issue is not re-evidenced on a repeat pass");
  assert.ok(getQueuedEntryForIssue(admitted), "still exactly the one row the first pass admitted");
  assert.ok(gh.lists.includes(`issue-${dead.issueId}`));
  assert.ok(!gh.lists.includes(`issue-${live.issueId}`));
  assert.equal(mergeCalls, 0, "recovery never merges");
});

test("NOT-779: a branch pushed before its PR was persisted adopts that PR — twice, without a duplicate", async () => {
  const gh = isolate();
  const issueId = strandedDeveloping();
  const branch = `issue-${issueId}`;
  gh.byBranch.set(branch, [openPr(41, branch)]);
  gh.prs.set(41, openPr(41, branch));

  restart();
  const first = await reconcileInFlightIssues({ startupId: "boot-branch" });
  assert.equal(verdictFor(first, issueId), "requeued");
  const issue = getIssue(issueId)!;
  assert.equal(issue.prNumber, 41, "the existing PR is persisted, so nothing opens another");
  assert.equal(issue.branch, branch);
  assert.equal(issue.status, "developing");
  const [next] = activeItems(issueId);
  assert.equal(next.kind, "developer");
  const payload = JSON.parse(next.payloadJson!);
  assert.equal(payload.publishOnly, true, "re-verified on the no-agent path, not redone");
  assert.equal(payload.branch, branch);

  restart();
  const second = await reconcileInFlightIssues({ startupId: "boot-branch" });
  assert.equal(verdictFor(second, issueId), "pending_next_step");
  assert.deepEqual(activeItems(issueId).map((w) => w.id), [next.id], "no duplicate active work");
  assert.deepEqual(gh.lists, [branch], "PR discovery by branch ran once; the persisted number serves after");
  assert.equal(getIssue(issueId)!.prNumber, 41);
  assert.equal(mergeCalls, 0);
});

test("NOT-779: open PRs with pending or failed checks keep their queued step; a stranded one is re-verified", async () => {
  const gh = isolate();

  // Pending CI: the deferred publish-only re-poll stands, untouched.
  const pendingCi = issueAt("repairing", 201);
  gh.prs.set(201, openPr(201, branchOf(pendingCi)));
  const poll = pendingDeveloper(pendingCi, { publishOnly: true, branch: branchOf(pendingCi), checksWaitDeferrals: 2 });

  // Failed CI: the repair round queued by the CI budget stands, untouched.
  const failedCi = issueAt("repairing", 202);
  gh.prs.set(202, openPr(202, branchOf(failedCi)));
  const repair = pendingDeveloper(failedCi, { retryReason: "checks failed on PR #202" });

  // Stranded with an open PR: one no-agent re-verify of the SAME PR.
  const stranded = issueAt("repairing", 203);
  gh.prs.set(203, openPr(203, branchOf(stranded)));

  for (const boot of ["boot-a", "boot-a"]) {
    restart();
    const res = await reconcileInFlightIssues({ startupId: boot });
    assert.equal(verdictFor(res, pendingCi), "pending_next_step");
    assert.equal(verdictFor(res, failedCi), "pending_next_step");
    assert.ok(["requeued", "pending_next_step"].includes(verdictFor(res, stranded)!));
  }
  assert.deepEqual(activeItems(pendingCi).map((w) => w.id), [poll.id]);
  assert.deepEqual(activeItems(failedCi).map((w) => w.id), [repair.id]);
  assert.equal(JSON.parse(getWorkItem(poll.id)!.payloadJson!).checksWaitDeferrals, 2, "the CI wait is not reset");
  const strandedItems = activeItems(stranded);
  assert.equal(strandedItems.length, 1, "requeued exactly once across two passes");
  assert.equal(JSON.parse(strandedItems[0].payloadJson!).publishOnly, true);
  for (const id of [pendingCi, failedCi, stranded]) {
    assert.equal(getIssue(id)!.status, "repairing");
    assert.notEqual(getIssue(id)!.prNumber, null);
  }
  assert.equal(mergeCalls, 0, "no merge without the reviewed-head and CI gates");
});

test("NOT-779: a PR merged before local completion completes the existing issue, once", async () => {
  const gh = isolate();
  const issueId = issueAt("reviewing", 301);
  gh.prs.set(301, { ...openPr(301, branchOf(issueId)), state: "MERGED" });
  const reviewer = pendingReviewer(issueId);

  restart();
  const first = await reconcileInFlightIssues({ startupId: "boot-merged" });
  assert.equal(verdictFor(first, issueId), "completed_merged");
  const done = getIssue(issueId)!;
  assert.equal(done.status, "done");
  assert.equal(done.prNumber, 301, "the same PR, not a new one");
  assert.equal(getWorkItem(reviewer.id)!.status, "cancelled", "no stale review runs after the merge");
  assert.equal(getActiveWorkflowInstance(issueId), null);
  const completed = listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.completed");
  assert.equal(completed.length, 1);
  assert.match(JSON.stringify(completed[0]), /externalMerge/);

  restart();
  const second = await reconcileInFlightIssues({ startupId: "boot-merged" });
  assert.equal(verdictFor(second, issueId), undefined, "a done issue is not reconciled again");
  assert.equal(listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.completed").length, 1);
  assert.equal(mergeCalls, 0, "Dealer did not merge anything itself");
});

test("NOT-779: an unreadable or ambiguous GitHub result never guesses — it waits or asks a human", async () => {
  const gh = isolate();
  const outage = () => {
    throw new Error("gh: HTTP 502");
  };

  // Unreadable, with a queued step: the step stands; nothing is decided from no evidence.
  const withStep = issueAt("reviewing", 401);
  gh.prs.set(401, outage);
  const reviewer = pendingReviewer(withStep);

  // Unreadable, nothing queued: a visible human action, not a blind republish.
  const stranded = issueAt("repairing", 402);
  gh.prs.set(402, outage);

  const publishWait = issueAt("repairing", 407);
  gh.prs.set(407, outage);
  pendingDeveloper(publishWait, { publishOnly: true, branch: branchOf(publishWait) });

  // Ambiguous: two PRs for this issue's branch and none persisted.
  const ambiguous = strandedDeveloping();
  const ambBranch = `issue-${ambiguous}`;
  gh.byBranch.set(ambBranch, [openPr(403, ambBranch), { ...openPr(404, ambBranch), state: "CLOSED" }]);

  // Closed without merging.
  const closedPr = issueAt("repairing", 405);
  gh.prs.set(405, { ...openPr(405, branchOf(closedPr)), state: "CLOSED" });

  // Identity mismatch: the persisted PR now heads a different branch.
  const mismatch = issueAt("repairing", 406);
  gh.prs.set(406, openPr(406, "someone-elses-branch"));

  const verdicts: string[] = [];
  for (const boot of ["boot-x", "boot-x", "boot-y"]) {
    restart();
    const res = await reconcileInFlightIssues({ startupId: boot });
    verdicts.push(String(verdictFor(res, withStep)));
  }

  assert.deepEqual(verdicts, ["remote_unknown", "remote_unknown", "remote_unknown"]);
  assert.equal(getWorkItem(reviewer.id)!.status, "pending");
  assert.equal(getIssue(withStep)!.status, "reviewing");

  for (const id of [stranded, publishWait, ambiguous, closedPr, mismatch]) {
    const issue = getIssue(id)!;
    assert.equal(issue.status, "needs_human", `${id} is handed to a human`);
    const open = listHumanActionsForIssue(id).filter((a) => a.status === "open");
    assert.equal(open.length, 1, "one visible action across three passes and two startups");
    assert.equal(open[0].actionType, "policy_escalation");
    assert.ok(issue.currentIntent && issue.currentIntent.length > 20, "with a concrete reason");
    assert.equal(activeItems(id).length, 0, "and no work races the human decision");
  }
  assert.match(getIssue(ambiguous)!.currentIntent!, /2 PRs for branch/);
  assert.equal(getIssue(ambiguous)!.prNumber, null, "an ambiguous PR is never adopted");
  assert.match(getIssue(closedPr)!.currentIntent!, /closed without merging/);
  assert.match(getIssue(mismatch)!.currentIntent!, /identity is ambiguous/);
  assert.match(getIssue(stranded)!.currentIntent!, /could not read PR #402/);
  assert.equal(mergeCalls, 0);
});

test("NOT-779: a CI wait persists the PR identity, so a restart mid-wait reconciles against PR #N", async () => {
  const gh = isolate();
  const issueId = newIssue();
  startWorkflow(issueId);
  const claimed = claimWorkItem("loop-test", { leaseMs: LEASE_MS })!;
  assert.equal(claimed.issueId, issueId);
  const branch = `issue-${issueId}`;
  const res = deferLeasedWorkItemForChecksPending(
    claimed,
    claimed.leaseToken!,
    {
      kind: "checks_pending",
      reason: "CI still running",
      branch,
      prNumber: 77,
      headSha: "b".repeat(40),
      waitStartedAt: new Date().toISOString(),
    },
    getIssue(issueId)!,
    getActiveWorkflowInstance(issueId)!
  );
  assert.equal(res.deferred, true);

  restart();
  const persisted = getIssue(issueId)!;
  assert.equal(persisted.status, "developing", "stage persisted");
  assert.equal(persisted.prNumber, 77, "PR number persisted as it advanced");
  assert.equal(persisted.branch, branch, "branch persisted as it advanced");
  assert.equal(persisted.headSha, null, "the verified head is not claimed before it is verified");

  gh.prs.set(77, openPr(77, branch));
  const out = await reconcileInFlightIssues({ startupId: "boot-ci" });
  assert.equal(verdictFor(out, issueId), "pending_next_step");
  assert.deepEqual(gh.views, [77]);
  assert.deepEqual(gh.lists, [], "no branch rediscovery needed");
  assert.equal(activeItems(issueId).length, 1);
});

// =====================================================================================
// NOT-1544: a held worker is reattached after a Dealer restart — same Runner job,
// same worker session, fresh output advancing heartbeat / liveProgress / transcript
// exactly once, with no second Runner submission, even across repeated reconciliation.
// =====================================================================================

test("NOT-1544: after restart a held Runner job's fresh output advances heartbeat, liveProgress and transcript on the original session", async () => {
  const gh = isolate();
  void gh;
  const prevPoll = process.env.AGENT_DEALER_RUNNER_POLL_INTERVAL_MS;
  process.env.AGENT_DEALER_RUNNER_POLL_INTERVAL_MS = "10";

  // --- Lifetime 1: a running Runner attempt with a persisted cursor + transcript. ---
  const { issueId, itemId, sessionId } = leasedAttempt(0);
  const jobId = `dealer:${sessionId}`;
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-held-log-"));
  const logPath = path.join(logDir, "session.ndjson");
  let toolUseSeq = 0;
  const markerLine = (marker: string) =>
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: `tu-${++toolUseSeq}`, name: "Bash", input: { command: `echo ${marker}` } },
        ],
      },
    });
  fs.writeFileSync(logPath, markerLine("marker-before-restart") + "\n");
  patchRunningSession(sessionId, { logPath });
  persistRunnerState(sessionId, { jobId, cursor: 1, state: "running" });
  // A heartbeat frozen at restart time: any advance must come from the reattach.
  getDb()
    .prepare("UPDATE worker_sessions SET heartbeat_at = ? WHERE id = ?")
    .run("2020-01-01T00:00:00.000Z", sessionId);
  const submissions = { count: 1 }; // lifetime 1 submitted the job exactly once
  const events: Array<{ seq: number; chunk: string }> = [
    { seq: 1, chunk: markerLine("marker-before-restart") },
  ];
  let nextSeq = 2;
  const emit = (marker: string) => events.push({ seq: nextSeq++, chunk: markerLine(marker) });
  setRunnerJobClientForTests({
    async submit() {
      submissions.count += 1;
      throw new Error("NOT-1544: reattach must never resubmit");
    },
    async get(id, cursor) {
      const fresh = events.filter((e) => e.seq > cursor);
      return {
        jobId: id,
        status: "running" as const,
        cursor: fresh.length ? fresh[fresh.length - 1]!.seq : cursor,
        events: fresh,
        queuedAtRunner: null,
        result: null,
        error: null,
      };
    },
    async cancel() {},
  });

  const occurrences = (marker: string) =>
    (fs.readFileSync(logPath, "utf8").match(new RegExp(marker, "g")) ?? []).length;
  const waitFor = async (cond: () => boolean, label: string): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`NOT-1544 timed out waiting for ${label}; transcript=${JSON.stringify(fs.readFileSync(logPath, "utf8"))}`);
  };

  try {
    // --- Restart Dealer: drop the DB handle; the next reads reopen persisted state. ---
    restart();
    parkUnverifiableStartupWorkers();
    const reconciled = await reconcileInFlightIssues({ startupId: "boot-1544" });
    assert.equal(verdictFor(reconciled, issueId), "held_worker", "persisted Runner job classifies as held_worker");
    assert.equal(getWorkItem(itemId)!.status, "leased");

    // Fresh output after restart, then a repeated reconciliation pass.
    emit("marker-alpha");
    await waitFor(() => occurrences("marker-alpha") === 1, "marker-alpha appended exactly once after restart");

    const again = await reconcileInFlightIssues({ startupId: "boot-1544" });
    assert.equal(verdictFor(again, issueId), "held_worker");

    const session = getWorkerSession(sessionId)!;
    assert.equal(session.status, "running");
    assert.ok(
      Date.parse(session.heartbeatAt!) > Date.parse("2020-01-01T00:00:00.000Z"),
      `heartbeatAt must advance after reattach, got ${session.heartbeatAt}`
    );
    assert.match(deriveLiveProgressFromLog(logPath) ?? "", /marker-alpha/, "liveProgress reflects the new output");
    assert.equal(occurrences("marker-alpha"), 1, "no replayed transcript entry on repeated reconciliation");
    assert.equal(occurrences("marker-before-restart"), 1, "pre-restart transcript is not replayed");
    assert.equal(readCursor(sessionId), 2);
    assert.equal(submissions.count, 1, "exactly one Runner submission across both Dealer lifetimes");
    assert.deepEqual(
      listWorkerSessionsForIssue(issueId).map((s) => s.id),
      [sessionId],
      "still exactly the original worker session"
    );
    const heartbeatAfterAlpha = session.heartbeatAt!;
    const itemAfterAlpha = getWorkItem(itemId)!;
    assert.equal(itemAfterAlpha.status, "leased");
    assert.equal(itemAfterAlpha.workerSessionId, sessionId);

    // A recovery pass over the expired lease consumes the next marker itself and
    // reattaches the consumer: stop the loop and expire the lease deterministically
    // so the recovery branch (not a background poll) is the thing under test.
    emit("marker-beta");
    stopAllHeldWorkerReattach();
    getDb()
      .prepare("UPDATE work_items SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1_000).toISOString(), itemId);
    const recovered = await recoverCoordinator({ now: Date.now() + 1_000, clockJump: null });
    assert.ok(recovered.heldAlive.includes(itemId), "repeated recovery still holds the same lease");
    assert.equal(occurrences("marker-beta"), 1, "recovery consumed marker-beta exactly once");
    assert.match(deriveLiveProgressFromLog(logPath) ?? "", /marker-beta/, "liveProgress reflects marker-beta");
    assert.equal(readCursor(sessionId), 3);
    assert.equal(submissions.count, 1, "recovery held the job without resubmitting it");
    const heartbeatAfterBeta = getWorkerSession(sessionId)!.heartbeatAt!;
    assert.ok(Date.parse(heartbeatAfterBeta) >= Date.parse(heartbeatAfterAlpha));

    // Ongoing updates: a third marker after recovery keeps advancing every observable
    // through the reattached consumer.
    emit("marker-gamma");
    await waitFor(() => occurrences("marker-gamma") === 1, "marker-gamma appended exactly once after recovery");
    assert.match(deriveLiveProgressFromLog(logPath) ?? "", /marker-gamma/, "liveProgress moves on to the newest output");
    assert.ok(
      Date.parse(getWorkerSession(sessionId)!.heartbeatAt!) >= Date.parse(heartbeatAfterBeta),
      "heartbeatAt keeps advancing (never regresses) with ongoing output"
    );
    assert.equal(occurrences("marker-alpha"), 1);
    assert.equal(occurrences("marker-beta"), 1);
    assert.equal(occurrences("marker-gamma"), 1);
    assert.equal(readCursor(sessionId), 4);
    assert.equal(submissions.count, 1, "still one total Runner submission");
    assert.deepEqual(listWorkerSessionsForIssue(issueId).map((s) => s.id), [sessionId]);

    function readCursor(id: string): number {
      const row = getWorkerSession(id)!;
      const meta = JSON.parse(row.metadataJson ?? "{}") as Record<string, unknown>;
      assert.equal(meta.runnerJobId, jobId, "same Runner job ID throughout");
      return meta.runnerCursor as number;
    }
  } finally {
    stopAllHeldWorkerReattach?.();
    setRunnerJobClientForTests(null);
    if (prevPoll === undefined) delete process.env.AGENT_DEALER_RUNNER_POLL_INTERVAL_MS;
    else process.env.AGENT_DEALER_RUNNER_POLL_INTERVAL_MS = prevPoll;
  }
});

after(() => {
  setRecoveryRemoteForTests(null);
  setMergePrForTests(null);
});
