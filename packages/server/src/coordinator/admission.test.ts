// packages/server/src/coordinator/admission.test.ts
//
// NOT-103 acceptance: occupancy, skip-ahead, manual-start counting, level-trigger
// restart, readiness-before-start, no duplicate admission across ticks.

import { test, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-admit-"));

const { migrate, getDb } = await import("../db/index.js");
const { createAgent } = await import("../repository/agents.js");
const { createIssue, getIssue, recordIssuePublication, updateIssue } = await import("../repository/issues.js");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { getActiveWorkflowInstance } = await import("../repository/workflow-events.js");
const { recordRuntimeAvailability, clearAllRuntimeAvailability } = await import(
  "../repository/runtime-availability.js"
);
const { recordCapacitySnapshots, clearAllCapacitySnapshots } = await import(
  "../repository/runtime-capacity.js"
);
const {
  enqueueIssue,
  enqueueIssueWithOutcome,
  dequeueIssue,
  listQueuedEntries,
  getQueuedEntryForIssue,
  setQueueWaitReason} = await import("../repository/queue-entries.js");
const { startWorkflow } = await import("./commands.js");
const {
  sequentialCapacityPolicy,
  occupyingStatuses,
  countOccupyingIssues,
  admitNext,
  checkRoleAgentHealthy,
  getAdmissionStatus,
  listQueuedEntriesForRead,
  queueStatusForIssue,
  refreshQueueWaitReasonForIssue,
  setAdmissionHealthCheckerForTests,
  setCapacityPolicyForTests,
  resetCapacityPolicyForTests,
  resetEligibilityRulesForTests,
  startIssueViaQueue,
  incrementalStartRoom,
  executeIssueNow} = await import("./admission.js");
const {
  getMaxActiveIssues,
  setMaxActiveIssues,
  getEffectiveMaxActiveIssues,
  admissionLimitOptions,
  workerSpawnCeiling,
} = await import("../repository/admission-settings.js");
const {
  setBlockersProviderForTests,
  setLinearBlockerFetcherForTests,
  resetDependenciesForTests,
} = await import("./dependencies.js");
const { setPrStateReaderForTests, resetExternalMergeForTests } = await import(
  "./external-merge.js"
);
const {
  setLiveProbeForTests,
  resetLiveProbeStateForTests,
  mapFreshPairToProbe,
  availabilityBlocksRouting,
  resolveRuntimeAvailability,
} = await import("../capacity/live-probe.js");
const { setAccountIdentityForTests } = await import("../capacity/account-identity.js");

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

before(() => migrate());

beforeEach(() => {
  getDb().exec(`
    DELETE FROM review_publications;
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM findings;
    DELETE FROM worker_sessions;
    DELETE FROM artifacts;
    DELETE FROM usage_events;
    DELETE FROM workflow_instances;
    DELETE FROM queue_entries;
    DELETE FROM issues;
    DELETE FROM runtime_availability;
  `);
  // NOT-215: the persisted concurrency setting must not leak between tests.
  getDb().prepare("DELETE FROM intake_settings WHERE key = 'admission.maxActiveIssues'").run();
  clearAllRuntimeAvailability();
  clearAllCapacitySnapshots();
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  resetCapacityPolicyForTests();
  resetEligibilityRulesForTests();
  resetDependenciesForTests();
  stubUnknownLiveProbe();
});

afterEach(() => {
  setAdmissionHealthCheckerForTests(null);
  resetCapacityPolicyForTests();
  resetEligibilityRulesForTests();
  resetDependenciesForTests();
  resetExternalMergeForTests();
  setLiveProbeForTests(null);
  resetLiveProbeStateForTests();
  getDb().prepare("DELETE FROM intake_settings WHERE key = 'admission.maxActiveIssues'").run();
});

function seedAgents(
  suffix: string,
  runtimes: {
    dev: "claude_code" | "codex_local" | "cursor_local" | "muse_code";
    rev: "claude_code" | "codex_local" | "cursor_local" | "muse_code";
  } = { dev: "claude_code", rev: "claude_code" }
) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `dealer-admit-repo-${suffix}-`));
  const dev = createAgent({ name: `dev-${suffix}`, runtime: runtimes.dev, deckId: "00000000-0000-4000-a000-000000000099"});
  const rev = createAgent({ name: `rev-${suffix}`, runtime: runtimes.rev, deckId: "00000000-0000-4000-a000-000000000099"});
  return { repo, dev, rev };
}

function readyIssue(
  suffix: string,
  opts: {
    acceptanceCriteria?: string | null;
    runtimes?: {
      dev: "claude_code" | "codex_local" | "cursor_local" | "muse_code";
      rev: "claude_code" | "codex_local" | "cursor_local" | "muse_code";
    };
  } = {}
) {
  const { repo, dev, rev } = seedAgents(suffix, opts.runtimes);
  const issue = createIssue({
    title: `Issue ${suffix}`,
    description: "d",
    acceptanceCriteria:
      opts.acceptanceCriteria === undefined ? "It works" : (opts.acceptanceCriteria ?? undefined),
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 2,
    source: "manual"});
  if (opts.acceptanceCriteria === null) {
    updateIssue(issue.id, { acceptanceCriteria: null });
  }
  return issue;
}

test("sequential CapacityPolicy returns 1 free slot when empty, 0 when any occupying", () => {
  assert.equal(sequentialCapacityPolicy([]), 1);
  assert.equal(sequentialCapacityPolicy([{ id: "a", status: "developing" }]), 0);
  assert.deepEqual([...occupyingStatuses].sort(), ["developing", "repairing", "reviewing"].sort());
});

test("occupancy: only developing|reviewing|repairing count; needs_human/final_review/done/closed release", () => {
  const a = readyIssue("occ-a");
  const b = readyIssue("occ-b");
  const c = readyIssue("occ-c");
  assert.equal(countOccupyingIssues(), 0);

  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("developing", a.id);
  assert.equal(countOccupyingIssues(), 1);

  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("needs_human", a.id);
  assert.equal(countOccupyingIssues(), 0);

  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("reviewing", b.id);
  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("final_review", c.id);
  assert.equal(countOccupyingIssues(), 1);

  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("done", b.id);
  assert.equal(countOccupyingIssues(), 0);

  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("repairing", c.id);
  assert.equal(countOccupyingIssues(), 1);
  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("closed", c.id);
  assert.equal(countOccupyingIssues(), 0);
});

test("enqueue / dequeue / list expose order and wait_reason", () => {
  const a = readyIssue("q1");
  const b = readyIssue("q2");
  enqueueIssue(a.id);
  enqueueIssue(b.id);
  const listed = listQueuedEntries();
  assert.equal(listed.length, 2);
  assert.equal(listed[0]!.issueId, a.id);
  assert.equal(listed[1]!.issueId, b.id);
  assert.equal(listed[0]!.state, "queued");
  assert.equal(listed[0]!.waitReason, null);
  assert.ok(listed[0]!.title);

  dequeueIssue(a.id);
  assert.equal(listQueuedEntries().map((e) => e.issueId).join(","), b.id);
});

test("NOT-141: enqueue reports whether it actually queued the issue or found it queued already", () => {
  const issue = readyIssue("q-outcome");
  const first = enqueueIssueWithOutcome(issue.id);
  assert.equal(first.created, true);

  // Idempotent: the same entry comes back, and the caller can see nothing changed — the
  // difference `POST /api/issues` needs so it never reports a queue action that did not happen.
  const second = enqueueIssueWithOutcome(issue.id);
  assert.equal(second.created, false);
  assert.deepEqual(second.entry, first.entry);

  dequeueIssue(issue.id);
  assert.equal(enqueueIssueWithOutcome(issue.id).created, true, "a gone entry is a real enqueue");
});

test("admitNext starts the head eligible entry when a slot is free", async () => {
  const a = readyIssue("admit-head");
  enqueueIssue(a.id);
  const result = await admitNext();
  assert.equal(result?.issueId, a.id);
  assert.equal(getIssue(a.id)!.status, "developing");
  assert.ok(getActiveWorkflowInstance(a.id));
  assert.equal(getQueuedEntryForIssue(a.id), null);
});

test("capacity gate: no evaluation while an occupying issue is active", async () => {
  const active = readyIssue("cap-active");
  const waiting = readyIssue("cap-wait");
  enqueueIssue(waiting.id);
  assert.equal(startWorkflow(active.id).ok, true);
  assert.equal(getIssue(active.id)!.status, "developing");

  const result = await admitNext();
  assert.equal(result, null);
  assert.equal(getIssue(waiting.id)!.status, "ready");
  assert.equal(getQueuedEntryForIssue(waiting.id)?.state, "queued");
  // NOT-168: capacity-full time is persisted (once per transition), not just a read overlay.
  assert.match(getQueuedEntryForIssue(waiting.id)?.waitReason ?? "", /Waiting for slot/);
});

test("slot release: needs_human frees capacity so next entry admits on the next tick", async () => {
  const first = readyIssue("rel-1");
  const second = readyIssue("rel-2");
  enqueueIssue(first.id);
  enqueueIssue(second.id);
  await admitNext();
  assert.equal(getIssue(first.id)!.status, "developing");

  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("needs_human", first.id);
  getDb()
    .prepare(
      "UPDATE workflow_instances SET completed_at = ? WHERE issue_id = ? AND completed_at IS NULL"
    )
    .run(new Date().toISOString(), first.id);

  const result = await admitNext();
  assert.equal(result?.issueId, second.id);
  assert.equal(getIssue(second.id)!.status, "developing");
});

test("skip-ahead: capped/unhealthy entry records wait_reason; later eligible entry admits", async () => {
  const capped = readyIssue("skip-cap", { runtimes: { dev: "claude_code", rev: "claude_code" } });
  const ok = readyIssue("skip-ok", { runtimes: { dev: "codex_local", rev: "codex_local" } });
  enqueueIssue(capped.id);
  enqueueIssue(ok.id);

  recordRuntimeAvailability({
    runtime: "claude_code",
    unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
    reason: "claude_code usage capped"});

  const result = await admitNext();
  assert.equal(result?.issueId, ok.id);
  assert.equal(getIssue(ok.id)!.status, "developing");
  assert.equal(getIssue(capped.id)!.status, "ready");
  const cappedEntry = getQueuedEntryForIssue(capped.id)!;
  assert.equal(cappedEntry.state, "queued");
  assert.match(cappedEntry.waitReason ?? "", /capped|unhealthy|claude/i);
});

test("manual Start via startWorkflow marks queued entry admitted and blocks next admission", async () => {
  const queued = readyIssue("force-q");
  const other = readyIssue("force-other");
  enqueueIssue(queued.id);
  enqueueIssue(other.id);

  assert.equal(startWorkflow(queued.id).ok, true);
  assert.equal(getQueuedEntryForIssue(queued.id), null);

  const result = await admitNext();
  assert.equal(result, null);
  assert.equal(getIssue(other.id)!.status, "ready");
});

test("restart / level-trigger: empty occupancy + queued ready issue admits without prior events", async () => {
  const issue = readyIssue("restart");
  enqueueIssue(issue.id);
  const result = await admitNext();
  assert.equal(result?.issueId, issue.id);
  assert.equal(getIssue(issue.id)!.status, "developing");
});

test("readiness-before-start: missing AC becomes wait_reason; no product_scope_decision", async () => {
  const issue = readyIssue("no-ac", { acceptanceCriteria: null });
  enqueueIssue(issue.id);
  const result = await admitNext();
  assert.equal(result, null);
  assert.equal(getIssue(issue.id)!.status, "ready");
  const entry = getQueuedEntryForIssue(issue.id)!;
  assert.match(entry.waitReason ?? "", /acceptance criteria/i);
  assert.equal(listHumanActionsForIssue(issue.id).length, 0);
  assert.equal(getActiveWorkflowInstance(issue.id), null);
});

test("no duplicate admission across two ticks", async () => {
  const issue = readyIssue("dup");
  enqueueIssue(issue.id);
  const first = await admitNext();
  assert.equal(first?.issueId, issue.id);
  const second = await admitNext();
  assert.equal(second, null);
  assert.equal(listQueuedEntries().length, 0);
  const instances = getDb()
    .prepare("SELECT COUNT(*) AS n FROM workflow_instances WHERE issue_id = ?")
    .get(issue.id) as { n: number };
  assert.equal(instances.n, 1);
});

test("wait_reason write only when the reason changes", async () => {
  const issue = readyIssue("churn", { acceptanceCriteria: null });
  enqueueIssue(issue.id);
  await admitNext();
  const afterFirst = getQueuedEntryForIssue(issue.id)!;
  assert.ok(afterFirst.waitReason);
  const at1 = afterFirst.waitReasonAt;
  await admitNext();
  const afterSecond = getQueuedEntryForIssue(issue.id)!;
  assert.equal(afterSecond.waitReason, afterFirst.waitReason);
  assert.equal(afterSecond.waitReasonAt, at1);
});

test("CapacityPolicy is the only capacity gate (sequential wired)", async () => {
  const a = readyIssue("cap-pol-a");
  const b = readyIssue("cap-pol-b");
  enqueueIssue(a.id);
  enqueueIssue(b.id);

  setCapacityPolicyForTests(() => 0);
  assert.equal(await admitNext(), null);

  resetCapacityPolicyForTests();
  const admitted = await admitNext();
  assert.equal(admitted?.issueId, a.id);
});

test("product_scope_decision resolve force-admits a queued issue (start-path-queue-sync)", async () => {
  const { createHumanAction, listHumanActionsForIssue: listActions } = await import(
    "../repository/human-actions.js"
  );
  const { resolveHumanActionAndAdvance } = await import("./commands.js");

  const issue = readyIssue("scope-q", { acceptanceCriteria: null });
  enqueueIssue(issue.id);
  // Open the scope gate the way startWorkflow would when AC is missing.
  const action = createHumanAction({
    issueId: issue.id,
    actionType: "product_scope_decision",
    reason: "no AC",
    question: "Add AC",
    responseOptions: [{ choice: "resume", label: "Start" }]});
  updateIssue(issue.id, { acceptanceCriteria: "now has AC" });

  const resolved = resolveHumanActionAndAdvance(action.id, "test", "resume");
  assert.equal(resolved.ok, true);
  assert.equal(getIssue(issue.id)!.status, "developing");
  assert.equal(getQueuedEntryForIssue(issue.id), null);
  assert.equal(listActions(issue.id).filter((a) => a.status === "open").length, 0);
});

test("admitNext closes a stale product_scope_decision when AC was added after the gate opened", async () => {
  const { createHumanAction, listHumanActionsForIssue: listActions } = await import(
    "../repository/human-actions.js"
  );
  const { listWorkItemsForIssue } = await import("../repository/work-items.js");

  const issue = readyIssue("stale-scope", { acceptanceCriteria: null });
  enqueueIssue(issue.id);
  // A reviewer-escalated scope gate (routing.ts) left open while the issue sat queued.
  const actionId = createHumanAction({
    issueId: issue.id,
    actionType: "product_scope_decision",
    reason: "no acceptance criteria",
    question: "Add acceptance criteria",
    responseOptions: [{ choice: "resume", label: "Added — start" }]}).id;

  updateIssue(issue.id, { acceptanceCriteria: "AC added via PATCH" });
  const admitted = await admitNext();
  assert.equal(admitted?.issueId, issue.id);
  assert.equal(getIssue(issue.id)!.status, "developing");
  assert.equal(listActions(issue.id).find((a) => a.id === actionId)?.status, "resolved");
  assert.equal(listActions(issue.id).filter((a) => a.status === "open").length, 0);
  // One round-1 developer item only — resolving the stale gate later must not double-enqueue.
  assert.equal(listWorkItemsForIssue(issue.id).filter((w) => w.kind === "developer").length, 1);
});

test("housekeeping admits stale queued+active rows even when capacity is full", async () => {
  const running = readyIssue("hk-run");
  const waiting = readyIssue("hk-wait");
  enqueueIssue(running.id);
  enqueueIssue(waiting.id);
  assert.equal(startWorkflow(running.id).ok, true);
  // Simulate a stale queued row left behind a start path that forgot to force-admit.
  getDb()
    .prepare(
      `INSERT INTO queue_entries (id, issue_id, position, enqueued_at, state, wait_reason, wait_reason_at)
       VALUES (?, ?, 0, ?, 'queued', NULL, NULL)`
    )
    .run(`stale-${running.id}`, running.id, new Date().toISOString());

  assert.equal(await admitNext(), null); // capacity full — no new admission
  assert.equal(getQueuedEntryForIssue(running.id), null); // stale row cleaned
  assert.equal(getQueuedEntryForIssue(waiting.id)?.state, "queued");
});

// NOT-133 acceptance: with Cursor logged out, a cursor_local issue must wait with an auth
// reason instead of being admitted and burning its infra attempts on ~1s dead sessions.
// The stub replays the verbatim `cursor-agent status` capture (shared/src/fixtures/
// runtime-auth/README.md) through the *real* admission health checker — no injected result.
test("NOT-133: a logged-out Cursor runtime is not admitted; it waits with an auth reason", async () => {
  const { clearAgentHealthCaches } = await import("../adapters/agent-health.js");
  const fixture = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../shared/src/fixtures/runtime-auth/cursor-agent-status-logged-out.txt"
  );
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cursor-stub-"));
  const stub = path.join(stubDir, "cursor-agent");
  // `cursor-agent status` exits 0 when logged out — the stub must too, or the test would
  // pass on the exit code rather than on the classification under test.
  fs.writeFileSync(stub, `#!/bin/sh\ncat ${JSON.stringify(fixture)}\nexit 0\n`);
  fs.chmodSync(stub, 0o755);

  const prev = process.env.CURSOR_CLI;
  const prevSkipHealth = process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
  process.env.CURSOR_CLI = stub;
  // Real classifier path — must not short-circuit via the unit-test skip.
  delete process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
  setAdmissionHealthCheckerForTests(null);
  clearAgentHealthCaches();
  try {
    const issue = readyIssue("cursor-logged-out", {
      runtimes: { dev: "cursor_local", rev: "cursor_local" }});
    enqueueIssue(issue.id);

    assert.equal(await admitNext(), null);
    assert.equal(getIssue(issue.id)!.status, "ready");
    assert.equal(getActiveWorkflowInstance(issue.id), null);

    const entry = getQueuedEntryForIssue(issue.id);
    assert.equal(entry?.state, "queued");
    assert.match(entry!.waitReason!, /developer unhealthy/);
    assert.match(entry!.waitReason!, /not authenticated/i);
    assert.match(entry!.waitReason!, /cursor-agent login/);
  } finally {
    if (prev === undefined) delete process.env.CURSOR_CLI;
    else process.env.CURSOR_CLI = prev;
    if (prevSkipHealth === undefined) delete process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
    else process.env.AGENT_DEALER_SKIP_AGENT_HEALTH = prevSkipHealth;
    clearAgentHealthCaches();
    setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  }
});

// NOT-178: an unhealthy Muse Code developer profile waits with a Muse-specific reason and
// spends nothing — status stays ready, no workflow instance, no attempt. Runs the *real*
// health checker against a stub CLI and an empty config home (no META_API_KEY, no auth.json).
test("NOT-178: a Muse Code developer without credentials is refused at admission", async () => {
  const { clearAgentHealthCaches } = await import("../adapters/agent-health.js");
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-stub-"));
  const stub = path.join(stubDir, "muse");
  fs.writeFileSync(stub, "#!/bin/sh\necho 'Muse Code 1.3.0 (1.3.0-R3401.1)'\n");
  fs.chmodSync(stub, 0o755);

  const saved = {
    MUSE_CLI: process.env.MUSE_CLI,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    META_API_KEY: process.env.META_API_KEY,
    SKIP: process.env.AGENT_DEALER_SKIP_AGENT_HEALTH,
  };
  process.env.MUSE_CLI = stub;
  process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-cfg-"));
  delete process.env.META_API_KEY;
  delete process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
  setAdmissionHealthCheckerForTests(null);
  clearAgentHealthCaches();
  try {
    const issue = readyIssue("muse-logged-out", {
      runtimes: { dev: "muse_code", rev: "codex_local" },
    });
    enqueueIssue(issue.id);

    assert.equal(await admitNext(), null);
    assert.equal(getIssue(issue.id)!.status, "ready");
    assert.equal(getActiveWorkflowInstance(issue.id), null);

    const entry = getQueuedEntryForIssue(issue.id);
    assert.equal(entry?.state, "queued");
    assert.match(entry!.waitReason!, /developer unhealthy/);
    assert.match(entry!.waitReason!, /muse login/);
  } finally {
    for (const [key, value] of Object.entries({
      MUSE_CLI: saved.MUSE_CLI,
      XDG_CONFIG_HOME: saved.XDG_CONFIG_HOME,
      META_API_KEY: saved.META_API_KEY,
      AGENT_DEALER_SKIP_AGENT_HEALTH: saved.SKIP,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearAgentHealthCaches();
    setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  }
});

// NOT-277: a Muse Code auto-update is re-validated automatically. A version whose developer
// shell/write check passes is admitted with no manual step; one that lost it is refused with the
// versions and capability named.
// NOT-308: an inconclusive check never blocks on a confirmed baseline (admitted, retried in
// the background); a confirmed loss escalates exactly one human action, and acknowledging
// it lifts the block.
test("NOT-277: a Muse Code update is admitted when capable, refused by name when not", async () => {
  const { clearAgentHealthCaches, runtimeIssuesUncached } = await import("../adapters/agent-health.js");
  const { setMuseCapabilityProbeForTests, settleMuseCapabilityCheckForTests } = await import(
    "../adapters/muse-capability.js"
  );
  const OLD = "1.3.0-R3401.1";
  const NEW = "1.4.0-R4161.1";
  const BROKEN = "1.4.0-R4302.1";
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-stub-"));
  const versionFile = path.join(stubDir, "version");
  const stub = path.join(stubDir, "muse");
  fs.writeFileSync(stub, `#!/bin/sh\ncat ${JSON.stringify(versionFile)}\n`);
  fs.chmodSync(stub, 0o755);
  // The real checker's async path runs `gh auth status` too; CI runners have no gh login,
  // so a logged-in stub keeps the `ok: true` assertions about Muse alone.
  const ghStub = path.join(stubDir, "gh");
  fs.writeFileSync(ghStub, "#!/bin/sh\necho 'Logged in to github.com account dealer-test'\nexit 0\n");
  fs.chmodSync(ghStub, 0o755);
  const probed: string[] = [];
  setMuseCapabilityProbeForTests(async (version) => {
    probed.push(version);
    if (version === BROKEN) return { status: "missing", detail: "probe session completed without running its shell command" };
    if (version === "9.9.9-R1") throw new Error("probe session timed out");
    return { status: "capable" };
  });

  const saved = {
    MUSE_CLI: process.env.MUSE_CLI,
    META_API_KEY: process.env.META_API_KEY,
    SKIP: process.env.AGENT_DEALER_SKIP_AGENT_HEALTH,
    PATH: process.env.PATH,
  };
  process.env.MUSE_CLI = stub;
  process.env.PATH = `${stubDir}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.META_API_KEY = "k";
  delete process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
  setAdmissionHealthCheckerForTests(null);
  clearAgentHealthCaches();
  /** Muse reports `version`; the next health read sees it and its one-time check settles. */
  const museReports = async (version: string) => {
    fs.writeFileSync(versionFile, `Muse Code ${version.split("-")[0]} (${version})\n`);
    await runtimeIssuesUncached("muse_code");
    await settleMuseCapabilityCheckForTests();
  };
  try {
    const issue = readyIssue("muse-updated", { runtimes: { dev: "muse_code", rev: "codex_local" } });
    const developerHealth = () => checkRoleAgentHealthy(issue, "developer", { deckOnline: true });

    await museReports(OLD);
    assert.deepEqual(await developerHealth(), { ok: true });
    await museReports(NEW);
    assert.deepEqual(await developerHealth(), { ok: true });
    assert.deepEqual(probed, [OLD, NEW]);

    await museReports(BROKEN);
    enqueueIssue(issue.id);
    assert.equal(await admitNext(), null);
    assert.equal(getIssue(issue.id)!.status, "ready");
    assert.equal(getActiveWorkflowInstance(issue.id), null);
    const reason = getQueuedEntryForIssue(issue.id)!.waitReason!;
    assert.match(reason, /developer unhealthy/);
    assert.match(
      reason,
      new RegExp(`Muse Code updated ${NEW} → ${BROKEN}: developer sessions no longer get shell/write access`)
    );

    // NOT-308: the confirmed loss escalates exactly one human action naming the update
    // and the capability — and acknowledging it lifts the admission block.
    const { listHumanActionsByRequestId } = await import("../repository/human-actions.js");
    const { museCapabilityRequestId } = await import("../adapters/muse-capability.js");
    const { resolveHumanActionAndAdvance } = await import("./commands.js");
    const escalated = listHumanActionsByRequestId("muse_capability", museCapabilityRequestId(BROKEN, "missing"));
    assert.equal(escalated.filter((a) => a.status === "open").length, 1);
    assert.match(
      escalated[0]!.reason,
      new RegExp(`Muse Code updated ${NEW} → ${BROKEN}: developer sessions no longer get shell/write access`)
    );
    const acknowledged = resolveHumanActionAndAdvance(escalated[0]!.id, "test", "acknowledge");
    assert.equal(acknowledged.ok, true);
    assert.deepEqual(await developerHealth(), { ok: true }, "acknowledge lifts the block");

    // NOT-308: an inconclusive check (the probe throws) does NOT block on the baseline.
    await museReports("9.9.9-R1");
    assert.deepEqual(await developerHealth(), { ok: true });
    assert.deepEqual(probed, [OLD, NEW, BROKEN, "9.9.9-R1"]);
    assert.equal(
      listHumanActionsByRequestId("muse_capability", museCapabilityRequestId("9.9.9-R1", "unverified")).length,
      0,
      "a first inconclusive result escalates nothing"
    );
  } finally {
    for (const [key, value] of Object.entries({
      MUSE_CLI: saved.MUSE_CLI,
      META_API_KEY: saved.META_API_KEY,
      AGENT_DEALER_SKIP_AGENT_HEALTH: saved.SKIP,
      PATH: saved.PATH,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setMuseCapabilityProbeForTests(null);
    clearAgentHealthCaches();
    setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  }
});

// NOT-308: real-checker Muse harness — stub `muse --version`, stub gh login, stub the
// capability probe. Restores every override so later tests keep the unit-test skip.
async function withMuseHarness(
  probe: (version: string) => Promise<
    | { status: "capable" }
    | { status: "missing"; detail: string }
    | { status: "error"; detail: string }
  >,
  fn: (api: {
    /** Report `version` and let its check settle (like the NOT-277 test's museReports). */
    report: (version: string) => Promise<void>;
    /** Report `version` without settling — for asserting on the in-flight state. */
    reportUnsettled: (version: string) => Promise<import("@agent-dealer/shared").AgentHealthIssue[]>;
    /** Just point the stub at `version` (the next health read observes it). */
    show: (version: string) => void;
    versionFile: string;
  }) => Promise<void>
): Promise<void> {
  const { clearAgentHealthCaches, invalidateMuseHealthCache, runtimeIssuesUncached } = await import(
    "../adapters/agent-health.js"
  );
  const cap = await import("../adapters/muse-capability.js");
  cap.resetMuseCapabilityStateForTests();
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-muse-stub-"));
  const versionFile = path.join(stubDir, "version");
  const stub = path.join(stubDir, "muse");
  fs.writeFileSync(stub, `#!/bin/sh\ncat ${JSON.stringify(versionFile)}\n`);
  fs.chmodSync(stub, 0o755);
  const ghStub = path.join(stubDir, "gh");
  fs.writeFileSync(ghStub, "#!/bin/sh\necho 'Logged in to github.com account dealer-test'\nexit 0\n");
  fs.chmodSync(ghStub, 0o755);
  cap.setMuseCapabilityProbeForTests(probe);
  const saved = {
    MUSE_CLI: process.env.MUSE_CLI,
    META_API_KEY: process.env.META_API_KEY,
    SKIP: process.env.AGENT_DEALER_SKIP_AGENT_HEALTH,
    PATH: process.env.PATH,
  };
  process.env.MUSE_CLI = stub;
  process.env.PATH = `${stubDir}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.META_API_KEY = "k";
  delete process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
  setAdmissionHealthCheckerForTests(null);
  clearAgentHealthCaches();
  const writeVersion = (version: string) => {
    fs.writeFileSync(versionFile, `Muse Code ${version.split("-")[0]} (${version})\n`);
  };
  try {
    await fn({
      versionFile,
      show: writeVersion,
      report: async (version: string) => {
        writeVersion(version);
        await runtimeIssuesUncached("muse_code");
        await cap.settleMuseCapabilityCheckForTests();
      },
      reportUnsettled: async (version: string) => {
        writeVersion(version);
        // Targeted invalidation only: clearAgentHealthCaches would also reset the
        // capability state under test.
        invalidateMuseHealthCache();
        return runtimeIssuesUncached("muse_code");
      },
    });
  } finally {
    for (const [key, value] of Object.entries({
      MUSE_CLI: saved.MUSE_CLI,
      META_API_KEY: saved.META_API_KEY,
      AGENT_DEALER_SKIP_AGENT_HEALTH: saved.SKIP,
      PATH: saved.PATH,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cap.setMuseCapabilityProbeForTests(null);
    clearAgentHealthCaches();
    setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  }
}

// NOT-308: while the new version is still being verified, developer admission is allowed
// on the confirmed baseline — no `runtime_capability` block while the check is in flight.
test("NOT-308: developer admission is allowed while the new version check is in flight", async () => {
  const cap = await import("../adapters/muse-capability.js");
  const OLD = "1.3.0-R3401.1";
  const NEW = "1.4.0-R4161.1";
  let release!: () => void;
  await withMuseHarness(
    async (version) => {
      if (version === NEW) {
        return new Promise((resolve) => {
          release = () => resolve({ status: "capable" });
        });
      }
      return { status: "capable" };
    },
    async ({ report, reportUnsettled }) => {
      await report(OLD);
      const issues = await reportUnsettled(NEW);
      assert.deepEqual(
        issues.filter((i) => i.code === "runtime_capability"),
        [],
        "no runtime_capability block while verifying on a baseline"
      );
      assert.equal(cap.museCapabilityCheckInFlight(), true);

      // The admission gate agrees: healthy, with the check still running.
      const issue = readyIssue("muse-inflight", { runtimes: { dev: "muse_code", rev: "codex_local" } });
      const { invalidateMuseHealthCache } = await import("../adapters/agent-health.js");
      invalidateMuseHealthCache();
      assert.deepEqual(await checkRoleAgentHealthy(issue, "developer", { deckOnline: true }), {
        ok: true,
      });
      assert.equal(cap.museCapabilityCheckInFlight(), true);

      release();
      await cap.settleMuseCapabilityCheckForTests();
      invalidateMuseHealthCache();
      assert.deepEqual(await checkRoleAgentHealthy(issue, "developer", { deckOnline: true }), {
        ok: true,
      });
    }
  );
});

// NOT-308: three inconclusive polls escalate exactly one "could not verify" action and stop
// probing — admission never blocks.
test("NOT-308: three inconclusive polls escalate once, then stop probing, never blocking", async () => {
  const cap = await import("../adapters/muse-capability.js");
  const { invalidateMuseHealthCache } = await import("../adapters/agent-health.js");
  const { listHumanActionsByRequestId } = await import("../repository/human-actions.js");
  const OLD = "1.3.0-R3401.1";
  const NEW = "1.4.0-R4161.1";
  const probed: string[] = [];
  await withMuseHarness(
    async (version) => {
      probed.push(version);
      if (version === NEW) return { status: "error", detail: "probe session timed out" };
      return { status: "capable" };
    },
    async ({ report, show }) => {
      await report(OLD);
      show(NEW);
      const issue = readyIssue("muse-unverified", {
        runtimes: { dev: "muse_code", rev: "codex_local" },
      });
      const poll = async () => {
        // Targeted invalidation only: clearAgentHealthCaches would also reset the
        // capability attempts under test.
        invalidateMuseHealthCache();
        const health = await checkRoleAgentHealthy(issue, "developer", { deckOnline: true });
        await cap.settleMuseCapabilityCheckForTests();
        return health;
      };
      const { ageMuseCapabilityCheckForTests } = await import("../adapters/muse-capability.js");
      assert.deepEqual(await poll(), { ok: true }, "attempt 1: allowed");
      ageMuseCapabilityCheckForTests(61_000);
      assert.deepEqual(await poll(), { ok: true }, "attempt 2: allowed");
      ageMuseCapabilityCheckForTests(122_000);
      assert.deepEqual(await poll(), { ok: true }, "attempt 3: allowed");
      assert.deepEqual(probed, [OLD, NEW, NEW, NEW]);

      // The third poll settles exhausted, so the next polls escalate — exactly once.
      assert.deepEqual(await poll(), { ok: true }, "exhausted: still allowed");
      assert.deepEqual(await poll(), { ok: true }, "second post-exhaustion poll: still allowed");
      const actions = listHumanActionsByRequestId("muse_capability", cap.museCapabilityRequestId(NEW, "unverified"));
      assert.equal(actions.filter((a) => a.status === "open").length, 1);
      assert.match(actions[0]!.reason, /Could not verify Muse Code developer shell\/write access/);
      assert.match(actions[0]!.reason, new RegExp(`for ${NEW} after 3 inconclusive checks`));

      // No fourth probe ever, however long the wait.
      ageMuseCapabilityCheckForTests(10 * 60_000);
      invalidateMuseHealthCache();
      assert.deepEqual(await checkRoleAgentHealthy(issue, "developer", { deckOnline: true }), {
        ok: true,
      });
      assert.deepEqual(probed, [OLD, NEW, NEW, NEW], "no further probes after exhaustion");
    }
  );
});

// NOT-308: with no confirmed baseline ever (fresh install), the unknown still fails
// closed — in flight and errored alike.
test("NOT-308: with no confirmed baseline, admission stays blocked while unconfirmed", async () => {
  const cap = await import("../adapters/muse-capability.js");
  const NEW = "1.4.0-R4161.1";
  let release!: () => void;
  let calls = 0;
  await withMuseHarness(
    async () => {
      calls += 1;
      return new Promise((resolve) => {
        release = () => resolve({ status: "error", detail: "timed out" });
      });
    },
    async ({ reportUnsettled }) => {
      const issue = readyIssue("muse-fresh", { runtimes: { dev: "muse_code", rev: "codex_local" } });
      const health = (i: typeof issue) => checkRoleAgentHealthy(i, "developer", { deckOnline: true });

      await reportUnsettled(NEW);
      assert.equal(cap.museCapabilityCheckInFlight(), true);
      const blocked = await health(issue);
      assert.equal(blocked.ok, false);
      assert.match((blocked as { reason: string }).reason, /verifying developer shell\/write access/);

      release();
      await cap.settleMuseCapabilityCheckForTests();
      const errored = await health(issue);
      assert.equal(errored.ok, false);
      assert.match((errored as { reason: string }).reason, /Could not verify Muse Code/);
      assert.equal(calls, 1);
    }
  );
});

// NOT-178: Muse Code is developer-only, so it is never a healthy reviewer — even with the
// unit-test health skip on, and without probing the CLI.
test("NOT-178: a Muse Code reviewer is refused regardless of CLI health", async () => {
  const issue = readyIssue("muse-reviewer", { runtimes: { dev: "claude_code", rev: "muse_code" } });
  setAdmissionHealthCheckerForTests(null);
  try {
    const result = await checkRoleAgentHealthy(getIssue(issue.id)!, "reviewer", { deckOnline: true });
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, /reviewer unhealthy.*developer role only/);
  } finally {
    setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  }
});

// NOT-156: reviewer health must not block developer admit; developer health still fails closed.
test("NOT-156: developer healthy + reviewer unhealthy still admits and leases developer work", async () => {
  const { listWorkItemsForIssue } = await import("../repository/work-items.js");
  const issue = readyIssue("rev-unhealthy");
  setAdmissionHealthCheckerForTests(async (_agent, role) => {
    if (role === "reviewer") {
      return {
        ok: false,
        reason: `reviewer unhealthy: ${_agent.name} — Run agent-deck setup --client claude --start (Claude MCP not registered)`,
      };
    }
    return { ok: true };
  });
  enqueueIssue(issue.id);

  const result = await admitNext();
  assert.equal(result?.issueId, issue.id);
  assert.equal(getIssue(issue.id)!.status, "developing");
  assert.ok(getActiveWorkflowInstance(issue.id));
  const developerItems = listWorkItemsForIssue(issue.id).filter((w) => w.kind === "developer");
  assert.equal(developerItems.length, 1);
  assert.equal(developerItems[0]!.status, "pending");
});

test("NOT-156: developer unhealthy + reviewer healthy parks with a developer-named wait_reason", async () => {
  const issue = readyIssue("dev-unhealthy");
  setAdmissionHealthCheckerForTests(async (_agent, role) => {
    if (role === "developer") {
      return {
        ok: false,
        reason: `developer unhealthy: ${_agent.name} — not authenticated — run cursor-agent login`,
      };
    }
    return { ok: true };
  });
  enqueueIssue(issue.id);

  assert.equal(await admitNext(), null);
  assert.equal(getIssue(issue.id)!.status, "ready");
  assert.equal(getActiveWorkflowInstance(issue.id), null);
  const entry = getQueuedEntryForIssue(issue.id)!;
  assert.equal(entry.state, "queued");
  assert.match(entry.waitReason ?? "", /developer unhealthy/);
  assert.doesNotMatch(entry.waitReason ?? "", /reviewer unhealthy/);
});

// ---------------------------------------------------------------------------
// NOT-215: configurable active-issue admission concurrency (fixed-N + per-repo).
// ---------------------------------------------------------------------------

/** Two ready issues sharing one repository path (seedAgents makes a fresh repo per call). */
function readyIssueInRepo(suffix: string, repo: string) {
  const { dev, rev } = seedAgents(`repo-${suffix}`);
  return createIssue({
    title: `Issue ${suffix}`,
    description: "d",
    acceptanceCriteria: "It works",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 2,
    source: "manual"});
}

function linearIssue(
  suffix: string,
  externalId: string,
  runtimes: {
    dev: "claude_code" | "codex_local" | "cursor_local" | "muse_code";
    rev: "claude_code" | "codex_local" | "cursor_local" | "muse_code";
  } = { dev: "codex_local", rev: "codex_local" }
) {
  const { repo, dev, rev } = seedAgents(`lin-${suffix}`, runtimes);
  return createIssue({
    title: `Linear ${suffix}`,
    description: "d",
    acceptanceCriteria: "It works",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 2,
    source: "linear",
    externalId,
    externalLabel: `NOT-${suffix}`});
}

/** NOT-371: a Linear-tracked issue pinned to a shared repository (blocker tests). */
function linearIssueInRepo(suffix: string, externalId: string, repo: string) {
  const { dev, rev } = seedAgents(`linrepo-${suffix}`);
  return createIssue({
    title: `Linear ${suffix}`,
    description: "d",
    acceptanceCriteria: "It works",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 2,
    source: "linear",
    externalId,
    externalLabel: `NOT-${suffix}`});
}

function instanceCount(issueId: string): number {
  return (
    getDb().prepare("SELECT COUNT(*) AS n FROM workflow_instances WHERE issue_id = ?").get(issueId) as {
      n: number;
    }
  ).n;
}

function releaseToNeedsHuman(issueId: string): void {
  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run("needs_human", issueId);
  getDb()
    .prepare(
      "UPDATE workflow_instances SET completed_at = ? WHERE issue_id = ? AND completed_at IS NULL"
    )
    .run(new Date().toISOString(), issueId);
}

test("NOT-215: default is sequential (limit 1); raising to 2 fills the new slot on the next tick", async () => {
  assert.equal(getMaxActiveIssues(), 1);
  const a = readyIssue("raise-a");
  const b = readyIssue("raise-b");
  enqueueIssue(a.id);
  enqueueIssue(b.id);

  assert.equal((await admitNext())?.issueId, a.id);
  assert.equal(getIssue(b.id)!.status, "ready", "limit 1 still admits one per tick");

  assert.equal(setMaxActiveIssues(2), 2);
  assert.equal((await admitNext())?.issueId, b.id);
  assert.equal(getIssue(b.id)!.status, "developing");
  assert.equal(listQueuedEntries().length, 0);
});

test("NOT-215: fixed capacity 2 admits two eligible different-repository issues in one tick", async () => {
  setMaxActiveIssues(2);
  const a = readyIssue("par-a");
  const b = readyIssue("par-b");
  enqueueIssue(a.id);
  enqueueIssue(b.id);

  const first = await admitNext();
  assert.equal(first?.issueId, a.id);
  assert.equal(getIssue(a.id)!.status, "developing");
  assert.equal(getIssue(b.id)!.status, "developing");
  assert.equal(listQueuedEntries().length, 0);
  assert.equal(instanceCount(a.id), 1);
  assert.equal(instanceCount(b.id), 1);

  // Second tick admits nothing new and duplicates nothing.
  assert.equal(await admitNext(), null);
  assert.equal(instanceCount(a.id), 1);
  assert.equal(instanceCount(b.id), 1);

  // NOT-1305: the ceiling is live capacity — 2 occupying plus the
  // reservation-adjusted local free weight room (5 free − 2 reserved for the
  // two admissions above, no spawns running in this fixture), so the raw
  // reading's unspent units are not advertised twice.
  const expectedCeiling = workerSpawnCeiling();
  assert.deepEqual(getAdmissionStatus(), {
    active: 2,
    waiting: 0,
    limit: 2,
    maxActiveIssues: 2,
    ceiling: expectedCeiling,
    options: Array.from({ length: expectedCeiling }, (_, i) => i + 1),
    overCap: false,
  });
});

test("NOT-371: fixed capacity 2 admits two independent same-repository issues in one tick", async () => {
  setMaxActiveIssues(2);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-admit-samerepo-"));
  const a = readyIssueInRepo("same-a", repo);
  const b = readyIssueInRepo("same-b", repo);
  enqueueIssue(a.id);
  enqueueIssue(b.id);

  const first = await admitNext();
  assert.equal(first?.issueId, a.id);
  assert.equal(getIssue(a.id)!.status, "developing");
  assert.equal(getIssue(b.id)!.status, "developing");
  assert.equal(listQueuedEntries().length, 0);
  assert.equal(instanceCount(a.id), 1);
  assert.equal(instanceCount(b.id), 1);
  assert.notEqual(
    getActiveWorkflowInstance(a.id)!.id,
    getActiveWorkflowInstance(b.id)!.id,
    "each issue gets its own active workflow instance"
  );

  // No repository-slot wait reason anywhere — neither persisted nor on read.
  for (const read of listQueuedEntriesForRead()) {
    assert.doesNotMatch(read.waitReason ?? "", /repository slot/);
  }

  // Second tick admits nothing new and duplicates nothing.
  assert.equal(await admitNext(), null);
  assert.equal(instanceCount(a.id), 1);
  assert.equal(instanceCount(b.id), 1);
});

test("NOT-371: an explicitly blocked same-repository issue waits while a later independent sibling skips ahead", async () => {
  setMaxActiveIssues(2);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-admit-blockedrepo-"));
  const blocked = linearIssueInRepo("blk", "lin-371-blk", repo);
  const free = readyIssueInRepo("free", repo);
  setBlockersProviderForTests(
    async (issues) =>
      new Map(
        issues.map((i) => [
          i.externalId!,
          i.externalId === "lin-371-blk"
            ? [{ id: "", identifier: "NOT-1", stateName: "In Progress", stateType: "started" }]
            : [],
        ])
      )
  );
  enqueueIssue(blocked.id);
  enqueueIssue(free.id);

  // The free slot goes to the later independent sibling, not the blocked head.
  assert.equal((await admitNext())?.issueId, free.id);
  assert.equal(getIssue(free.id)!.status, "developing");
  assert.equal(getIssue(blocked.id)!.status, "ready");
  assert.equal(getActiveWorkflowInstance(blocked.id), null);
  assert.equal(instanceCount(blocked.id), 0);
  const entry = getQueuedEntryForIssue(blocked.id)!;
  assert.equal(entry.state, "queued");
  assert.match(entry.waitReason ?? "", /Blocked by NOT-1/);
  assert.doesNotMatch(entry.waitReason ?? "", /repository slot/);

  // The declared blocker is satisfied and a slot frees — the next tick admits the waiter.
  setBlockersProviderForTests(async (issues) => new Map(issues.map((i) => [i.externalId!, []])));
  releaseToNeedsHuman(free.id);
  assert.equal((await admitNext())?.issueId, blocked.id);
  assert.equal(getIssue(blocked.id)!.status, "developing");
});

test("NOT-371: a stale persisted repository-slot reason never surfaces and clears on refresh", async () => {
  setMaxActiveIssues(2);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-admit-stalerepo-"));
  const a = readyIssueInRepo("stale-a", repo);
  const b = readyIssueInRepo("stale-b", repo);
  enqueueIssue(a.id);
  enqueueIssue(b.id);

  // Simulate a row persisted under the removed NOT-215 exclusion.
  const stale = `waiting for repository slot — ${repo} already active (Issue stale-a)`;
  setQueueWaitReason(getQueuedEntryForIssue(b.id)!.id, stale);

  // Read model: the dead reason clears to "next up" while a slot is free.
  assert.equal(queueStatusForIssue(b.id)?.waitReason, null);
  assert.equal(listQueuedEntriesForRead().find((e) => e.issueId === b.id)?.waitReason, null);

  // Refresh: the persisted row is overwritten with the current real reason (none — admittable).
  const refreshed = await refreshQueueWaitReasonForIssue(b.id);
  assert.equal(refreshed?.waitReason, null);
  assert.equal(refreshed?.position, 2);
  assert.equal(getQueuedEntryForIssue(b.id)?.waitReason, null);

  // And the issue itself admits alongside its same-repo sibling.
  assert.equal((await admitNext())?.issueId, a.id);
  assert.equal(getIssue(b.id)!.status, "developing");
});

test("NOT-371: a stale repository-slot row under a full system reads as the live capacity reason", async () => {
  const a = readyIssue("stalefull-a");
  const b = readyIssue("stalefull-b");
  enqueueIssue(a.id);
  enqueueIssue(b.id);
  await admitNext();
  assert.equal(getIssue(a.id)!.status, "developing");

  // Default limit 1: the system is full; overwrite b's persisted reason with the dead text.
  setQueueWaitReason(
    getQueuedEntryForIssue(b.id)!.id,
    "waiting for repository slot — acme/old already active (Issue stalefull-a)"
  );
  const read = queueStatusForIssue(b.id)?.waitReason ?? "";
  assert.match(read, /Waiting for slot/);
  assert.doesNotMatch(read, /repository slot/);
});

test("NOT-215: blocked/capped entries stay queued while later eligible different-repo entries fill both slots", async () => {
  setMaxActiveIssues(2);
  const blocked = linearIssue("blk", "lin-blk");
  setBlockersProviderForTests(
    async (issues) =>
      new Map(
        issues.map((i) => [
          i.externalId!,
          i.externalId === "lin-blk"
            ? [{ id: "", identifier: "NOT-1", stateName: "In Progress", stateType: "started" }]
            : [],
        ])
      )
  );
  const capped = readyIssue("sk-cap", { runtimes: { dev: "claude_code", rev: "claude_code" } });
  recordRuntimeAvailability({
    runtime: "claude_code",
    unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
    reason: "claude_code usage capped"});
  const okA = readyIssue("sk-a", { runtimes: { dev: "codex_local", rev: "codex_local" } });
  const okB = readyIssue("sk-b", { runtimes: { dev: "codex_local", rev: "codex_local" } });
  enqueueIssue(blocked.id);
  enqueueIssue(capped.id);
  enqueueIssue(okA.id);
  enqueueIssue(okB.id);

  assert.equal((await admitNext())?.issueId, okA.id);
  assert.equal(getIssue(okA.id)!.status, "developing");
  assert.equal(getIssue(okB.id)!.status, "developing");
  assert.equal(getIssue(blocked.id)!.status, "ready");
  assert.equal(getIssue(capped.id)!.status, "ready");
  assert.match(getQueuedEntryForIssue(blocked.id)?.waitReason ?? "", /Blocked by NOT-1/);
  assert.match(getQueuedEntryForIssue(capped.id)?.waitReason ?? "", /capped/i);
});

test("NOT-215: lowering 2 → 1 never preempts; admission pauses until occupancy drops below 1", async () => {
  setMaxActiveIssues(2);
  const a = readyIssue("low-a");
  const b = readyIssue("low-b");
  enqueueIssue(a.id);
  enqueueIssue(b.id);
  await admitNext();
  assert.equal(getIssue(a.id)!.status, "developing");
  assert.equal(getIssue(b.id)!.status, "developing");

  setMaxActiveIssues(1);
  const c = readyIssue("low-c");
  enqueueIssue(c.id);
  assert.equal(await admitNext(), null);
  assert.equal(getIssue(a.id)!.status, "developing", "lowering never stops running work");
  assert.equal(getIssue(b.id)!.status, "developing", "lowering never stops running work");
  assert.equal(getIssue(c.id)!.status, "ready");
  assert.match(getQueuedEntryForIssue(c.id)?.waitReason ?? "", /Waiting for slot/);

  const over = getAdmissionStatus();
  assert.equal(over.active, 2);
  assert.equal(over.limit, 1);
  assert.equal(over.overCap, true);

  // One release is not enough — occupancy must fall *below* the new limit.
  releaseToNeedsHuman(a.id);
  assert.equal(await admitNext(), null);
  assert.equal(getIssue(c.id)!.status, "ready");
  assert.equal(getAdmissionStatus().overCap, false);

  releaseToNeedsHuman(b.id);
  assert.equal((await admitNext())?.issueId, c.id);
  assert.equal(getIssue(c.id)!.status, "developing");
});

test("NOT-378: limit 5 fills all five slots in one tick across same and different repositories; a sixth waits on global capacity", async () => {
  setMaxActiveIssues(5);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-admit-five-"));
  const same1 = readyIssueInRepo("five-s1", repo);
  const same2 = readyIssueInRepo("five-s2", repo);
  const same3 = readyIssueInRepo("five-s3", repo);
  const diff1 = readyIssue("five-d1");
  const diff2 = readyIssue("five-d2");
  const sixth = readyIssue("five-d3");
  enqueueIssue(same1.id);
  enqueueIssue(same2.id);
  enqueueIssue(same3.id);
  enqueueIssue(diff1.id);
  enqueueIssue(diff2.id);
  enqueueIssue(sixth.id);

  const first = await admitNext();
  assert.equal(first?.issueId, same1.id);
  for (const issue of [same1, same2, same3, diff1, diff2]) {
    assert.equal(getIssue(issue.id)!.status, "developing");
    assert.equal(instanceCount(issue.id), 1);
  }
  const instanceIds = new Set(
    [same1, same2, same3, diff1, diff2].map((issue) => getActiveWorkflowInstance(issue.id)!.id)
  );
  assert.equal(instanceIds.size, 5, "each issue gets its own active workflow instance");

  assert.equal(getIssue(sixth.id)!.status, "ready");
  assert.equal(getActiveWorkflowInstance(sixth.id), null);
  assert.equal(instanceCount(sixth.id), 0);
  // Live global wait reason on read — never a repository-slot reason anywhere.
  const live = queueStatusForIssue(sixth.id)?.waitReason ?? "";
  assert.match(live, /Waiting for slot/);
  assert.doesNotMatch(live, /repository slot/);
  for (const read of listQueuedEntriesForRead()) {
    assert.doesNotMatch(read.waitReason ?? "", /repository slot/);
  }

  // A second tick persists the slot reason and admits nothing new.
  assert.equal(await admitNext(), null);
  assert.match(getQueuedEntryForIssue(sixth.id)?.waitReason ?? "", /Waiting for slot/);
  assert.equal(instanceCount(sixth.id), 0);
});

test("NOT-378: declared blockers skip ahead correctly with five slots; the waiter admits once its blocker clears", async () => {
  setMaxActiveIssues(5);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-admit-fiveblk-"));
  const blocked = linearIssueInRepo("fblk", "lin-378-blk", repo);
  setBlockersProviderForTests(
    async (issues) =>
      new Map(
        issues.map((i) => [
          i.externalId!,
          i.externalId === "lin-378-blk"
            ? [{ id: "", identifier: "NOT-1", stateName: "In Progress", stateType: "started" }]
            : [],
        ])
      )
  );
  const free = [
    readyIssueInRepo("fblk-f1", repo),
    readyIssueInRepo("fblk-f2", repo),
    readyIssue("fblk-f3"),
    readyIssue("fblk-f4"),
    readyIssue("fblk-f5"),
  ];
  enqueueIssue(blocked.id);
  for (const issue of free) enqueueIssue(issue.id);

  assert.equal((await admitNext())?.issueId, free[0]!.id);
  for (const issue of free) {
    assert.equal(getIssue(issue.id)!.status, "developing");
    assert.equal(instanceCount(issue.id), 1);
  }
  assert.equal(getIssue(blocked.id)!.status, "ready");
  assert.equal(getActiveWorkflowInstance(blocked.id), null);
  assert.equal(instanceCount(blocked.id), 0);
  const entry = getQueuedEntryForIssue(blocked.id)!;
  assert.equal(entry.state, "queued");
  assert.match(entry.waitReason ?? "", /Blocked by NOT-1/);
  assert.doesNotMatch(entry.waitReason ?? "", /repository slot/);

  // The declared blocker is satisfied and a slot frees — the next tick admits the waiter.
  setBlockersProviderForTests(async (issues) => new Map(issues.map((i) => [i.externalId!, []])));
  releaseToNeedsHuman(free[0]!.id);
  assert.equal((await admitNext())?.issueId, blocked.id);
  assert.equal(getIssue(blocked.id)!.status, "developing");
});

test("NOT-378: lowering 5 → 2 never preempts; admission pauses until occupancy drops below 2", async () => {
  setMaxActiveIssues(5);
  const active = [
    readyIssue("low5-a"),
    readyIssue("low5-b"),
    readyIssue("low5-c"),
    readyIssue("low5-d"),
    readyIssue("low5-e"),
  ];
  for (const issue of active) enqueueIssue(issue.id);
  await admitNext();
  for (const issue of active) {
    assert.equal(getIssue(issue.id)!.status, "developing");
  }

  setMaxActiveIssues(2);
  const waiter = readyIssue("low5-w");
  enqueueIssue(waiter.id);
  assert.equal(await admitNext(), null);
  for (const issue of active) {
    assert.equal(getIssue(issue.id)!.status, "developing", "lowering never stops running work");
  }
  assert.equal(getIssue(waiter.id)!.status, "ready");
  assert.match(getQueuedEntryForIssue(waiter.id)?.waitReason ?? "", /Waiting for slot/);

  const over = getAdmissionStatus();
  assert.equal(over.active, 5);
  assert.equal(over.limit, 2);
  assert.equal(over.overCap, true);

  // Occupancy at the new limit is still not enough — it must fall *below* 2.
  releaseToNeedsHuman(active[0]!.id);
  releaseToNeedsHuman(active[1]!.id);
  releaseToNeedsHuman(active[2]!.id);
  assert.equal(await admitNext(), null);
  assert.equal(getIssue(waiter.id)!.status, "ready");
  assert.equal(getAdmissionStatus().overCap, false);

  releaseToNeedsHuman(active[3]!.id);
  assert.equal((await admitNext())?.issueId, waiter.id);
  assert.equal(getIssue(waiter.id)!.status, "developing");
});

test("NOT-215: restart recovery observes the persisted setting without duplicate admission", async () => {
  setMaxActiveIssues(2);
  const a = readyIssue("rs-a");
  enqueueIssue(a.id);
  await admitNext();
  assert.equal(getIssue(a.id)!.status, "developing");

  const b = readyIssue("rs-b");
  enqueueIssue(b.id);

  // A restart re-reads everything from the DB: the persisted setting, the occupying
  // issues, and the queue. There is no in-memory admission state to go stale.
  assert.equal(getMaxActiveIssues(), 2);
  assert.equal(getEffectiveMaxActiveIssues(), 2);
  assert.equal((await admitNext())?.issueId, b.id);
  assert.equal(getIssue(b.id)!.status, "developing");
  assert.equal(instanceCount(a.id), 1, "no duplicate admission of the pre-restart issue");
  assert.equal(instanceCount(b.id), 1);
});

test("NOT-215: ungated human resume may exceed the limit; status reports over-cap, admission pauses", async () => {
  const { createHumanAction } = await import("../repository/human-actions.js");
  const { resolveHumanActionAndAdvance } = await import("./commands.js");

  assert.equal(getMaxActiveIssues(), 1);
  const a = readyIssue("oc-a");
  enqueueIssue(a.id);
  await admitNext();
  assert.equal(getIssue(a.id)!.status, "developing");

  const b = readyIssue("oc-b", { acceptanceCriteria: null });
  enqueueIssue(b.id);
  const action = createHumanAction({
    issueId: b.id,
    actionType: "product_scope_decision",
    reason: "no AC",
    question: "Add AC",
    responseOptions: [{ choice: "resume", label: "Start" }]});
  updateIssue(b.id, { acceptanceCriteria: "now has AC" });
  const resolved = resolveHumanActionAndAdvance(action.id, "test", "resume");
  assert.equal(resolved.ok, true);
  assert.equal(getIssue(b.id)!.status, "developing");

  const status = getAdmissionStatus();
  assert.equal(status.active, 2);
  assert.equal(status.limit, 1);
  assert.equal(status.maxActiveIssues, 1);
  assert.equal(status.overCap, true);

  const c = readyIssue("oc-c");
  enqueueIssue(c.id);
  assert.equal(await admitNext(), null);
  assert.equal(getIssue(c.id)!.status, "ready");
  assert.match(getQueuedEntryForIssue(c.id)?.waitReason ?? "", /Waiting for slot/);
  assert.equal(getIssue(a.id)!.status, "developing", "over-cap never preempts running work");
  assert.equal(getIssue(b.id)!.status, "developing", "over-cap never preempts running work");
});

// NOT-157: soft probe failure wait_reason must name the probe, not "not authenticated".
test("NOT-157: soft Cursor probe timeout waits with probe-timeout reason, not logged-out copy", async () => {
  const {
    clearAgentHealthCaches,
    setCursorProbeTimingForTests,
  } = await import("../adapters/agent-health.js");

  // Real hang stub (same style as NOT-133) so this file does not share runCommand inject
  // state with agent-health.test.ts when the suite runs files in parallel.
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cursor-timeout-"));
  const stub = path.join(stubDir, "cursor-agent");
  fs.writeFileSync(stub, "#!/bin/sh\nsleep 30\n");
  fs.chmodSync(stub, 0o755);

  const prev = process.env.CURSOR_CLI;
  const prevSkipHealth = process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
  process.env.CURSOR_CLI = stub;
  delete process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
  setCursorProbeTimingForTests({ timeoutMs: 150, retryBackoffsMs: [20] });
  setAdmissionHealthCheckerForTests(null);
  clearAgentHealthCaches();
  try {
    const issue = readyIssue("cursor-probe-timeout", {
      runtimes: { dev: "cursor_local", rev: "cursor_local" },
    });
    enqueueIssue(issue.id);

    assert.equal(await admitNext(), null);
    const entry = getQueuedEntryForIssue(issue.id);
    assert.equal(entry?.state, "queued");
    assert.match(entry!.waitReason!, /developer unhealthy/);
    assert.match(entry!.waitReason!, /probe timed out/i);
    assert.doesNotMatch(entry!.waitReason!, /not authenticated/i);
  } finally {
    if (prev === undefined) delete process.env.CURSOR_CLI;
    else process.env.CURSOR_CLI = prev;
    if (prevSkipHealth === undefined) delete process.env.AGENT_DEALER_SKIP_AGENT_HEALTH;
    else process.env.AGENT_DEALER_SKIP_AGENT_HEALTH = prevSkipHealth;
    setCursorProbeTimingForTests(null);
    clearAgentHealthCaches();
    setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  }
});

// ---------------------------------------------------------------------------
// NOT-239: Close issue vs the admission tick — exactly one terminal outcome.
// ---------------------------------------------------------------------------

test("NOT-239: closing the queue head lets the next tick admit the following issue", async () => {
  const { closeReadyIssue } = await import("./commands.js");
  const head = readyIssue("close-head");
  const next = readyIssue("close-next");
  enqueueIssue(head.id);
  enqueueIssue(next.id);

  // Close wins the race: the head retires without ever starting.
  assert.deepEqual(closeReadyIssue(head.id, "web"), {
    ok: true,
    issueStatus: "closed",
    alreadyClosed: false,
  });

  const admitted = await admitNext();
  assert.equal(admitted?.issueId, next.id, "the tick fills the freed slot with the next issue");
  assert.equal(getIssue(next.id)!.status, "developing");
  assert.equal(getIssue(head.id)!.status, "closed");
  assert.equal(instanceCount(head.id), 0, "close created no workflow instance");
  assert.equal(instanceCount(next.id), 1);
});

test("NOT-239: a tick that admitted first makes a late close refuse", async () => {
  const { closeReadyIssue } = await import("./commands.js");
  const issue = readyIssue("close-late");
  enqueueIssue(issue.id);

  const admitted = await admitNext();
  assert.equal(admitted?.issueId, issue.id);

  const late = closeReadyIssue(issue.id, "web");
  assert.equal(late.ok, false);
  if (late.ok) throw new Error("expected the late close to refuse");
  assert.equal(late.code, 409);
  assert.equal(getIssue(issue.id)!.status, "developing");
});

function not733Probe(status: "available" | "capped" | "unknown", resetAt: string | null = null) {
  return async () => ({
    status,
    accountId: "o***@example.com",
    resetAt,
    providerMessage: status === "capped" ? "primary window exhausted" : null,
    observedAt: new Date().toISOString(),
  });
}

// NOT-1305 supersedes the NOT-733 live re-check at admission: admission reads
// the stored cap and starts no local probe. A stored verified cap therefore
// parks the issue visibly even when a probe double would call it available —
// lease-time gates keep their live re-check (NOT-1257 reroute unchanged).
test("NOT-1305: stored cap parks admission without starting a local probe", async () => {
  setAccountIdentityForTests({ codex_local: "o***@example.com" });
  let probeCalls = 0;
  setLiveProbeForTests(async () => {
    probeCalls += 1;
    return not733Probe("available")();
  });
  try {
    const issue = readyIssue("recheck-admit", { runtimes: { dev: "codex_local", rev: "codex_local" } });
    enqueueIssue(issue.id);
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
      reason: "codex_local usage capped — stale",
      accountId: "o***@example.com",
    });
    assert.equal(await admitNext(), null);
    assert.equal(getIssue(issue.id)!.status, "ready");
    assert.equal(getActiveWorkflowInstance(issue.id), null);
    assert.match(getQueuedEntryForIssue(issue.id)?.waitReason ?? "", /runtime capped/);
    assert.equal(probeCalls, 0, "admission must not start a local probe");
  } finally {
    setAccountIdentityForTests(null);
  }
});

test("NOT-733: stored cap + capped probe parks with the fresh reset", async () => {
  setAccountIdentityForTests({ codex_local: "o***@example.com" });
  const resetAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  setLiveProbeForTests(not733Probe("capped", resetAt));
  try {
    const issue = readyIssue("recheck-park", { runtimes: { dev: "codex_local", rev: "codex_local" } });
    enqueueIssue(issue.id);
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
      reason: "codex_local usage capped — stale",
      accountId: "o***@example.com",
    });
    assert.equal(await admitNext(), null);
    assert.equal(getIssue(issue.id)!.status, "ready");
    assert.match(getQueuedEntryForIssue(issue.id)?.waitReason ?? "", /runtime capped/);
  } finally {
    setAccountIdentityForTests(null);
  }
});

test("NOT-789: expired cap + unknown recheck admits without a verified provider cap block", async () => {
  setAccountIdentityForTests({ codex_local: "o***@example.com" });
  setLiveProbeForTests(async () => ({
    status: "unknown",
    accountId: "o***@example.com",
    resetAt: null,
    providerMessage: "timed out",
    observedAt: new Date().toISOString(),
  }));
  try {
    const issue = readyIssue("recheck-unknown-admit", { runtimes: { dev: "codex_local", rev: "codex_local" } });
    enqueueIssue(issue.id);
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() - 60_000).toISOString(),
      reason: "codex_local usage capped — stale",
      accountId: "o***@example.com",
    });
    const admitted = await admitNext();
    assert.equal(admitted?.issueId, issue.id);
    assert.equal(getIssue(issue.id)!.status, "developing");
  } finally {
    setAccountIdentityForTests(null);
  }
});

test("NOT-789: parsed muse weekly exhaustion renews a verified cap and defers admission", async () => {
  const { readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { parseMuseRun } = await import("../runners/muse-code-jsonl.js");
  const { recordMuseUsageCap } = await import("../runners/usage-cap.js");
  const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "../runners/fixtures/muse-code");
  const manifest = JSON.parse(readFileSync(join(fixtureDir, "manifest.json"), "utf8")) as {
    probes: Array<{ fixture: string; stderr?: string; exit_code: string }>;
  };
  const cold429 = manifest.probes.find((p) => p.fixture === "10-rate-limit-429-mock-cold.jsonl");
  assert.ok(cold429);
  const now = Date.now();
  const weeklyReset = new Date(now + 7 * 24 * 3600_000).toISOString();
  const parsed = parseMuseRun({
    stdout: "",
    stderr: `${cold429.stderr} weekly quota exhausted. Usage resets at ${weeklyReset}`,
    exitCode: Number(cold429.exit_code),
    expectedModel: "muse-spark-1.3-contributor",
  });
  assert.equal(parsed.failure?.kind, "usage_cap");
  setAccountIdentityForTests({ muse_code: "o***@example.com" });
  const cap = recordMuseUsageCap(parsed.failure, now, { observedAccountKey: "o***@example.com" });
  assert.ok(cap);
  assert.equal(cap!.providerResetAt, weeklyReset);
  const snapObservedAt = new Date(now - 2 * 3600_000).toISOString();
  const freshUntil = new Date(now + 3600_000).toISOString();
  recordCapacitySnapshots("muse_code", [
    {
      windowKey: "rolling_all_models",
      providerBucket: "all_models",
      displayLabel: "5H",
      remainingPercent: 99,
      observedAt: snapObservedAt,
      freshUntil,
      resetAt: weeklyReset,
      source: "supported_protocol",
      evidenceRef: "muse-serve:usage/read",
      criticalRole: "five_hour",
      accountId: "o***@example.com",
    },
    {
      windowKey: "weekly_all_models",
      providerBucket: "all_models",
      displayLabel: "1W",
      remainingPercent: 98,
      observedAt: snapObservedAt,
      freshUntil,
      resetAt: weeklyReset,
      source: "supported_protocol",
      evidenceRef: "muse-serve:usage/read",
      criticalRole: "weekly",
      accountId: "o***@example.com",
    },
  ]);
  setLiveProbeForTests(async () => ({
    status: "unknown",
    accountId: "o***@example.com",
    resetAt: null,
    providerMessage: "no muse capacity observation on this host",
    observedAt: new Date(now).toISOString(),
  }));
  try {
    const issue = readyIssue("muse-weekly-429-defer", { runtimes: { dev: "muse_code", rev: "codex_local" } });
    enqueueIssue(issue.id);
    const avail = await resolveRuntimeAvailability("muse_code", { nowMs: now });
    assert.equal(avail.available, false);
    assert.equal(availabilityBlocksRouting(avail), true);
    assert.equal(avail.providerResetAt, weeklyReset);
    assert.match(avail.providerMessage ?? "", /quota exceeded|rate limit exceeded/i);
    assert.equal(await admitNext(), null);
    assert.equal(getIssue(issue.id)!.status, "ready");
    assert.match(getQueuedEntryForIssue(issue.id)?.waitReason ?? "", /runtime capped/);
  } finally {
    setLiveProbeForTests(null);
    setAccountIdentityForTests(null);
    resetLiveProbeStateForTests();
    clearAllCapacitySnapshots();
    clearAllRuntimeAvailability();
  }
});

test("NOT-789: muse admits when fallback snapshots prove capacity but the free gate probe is unknown", async () => {
  setAccountIdentityForTests({ muse_code: "o***@example.com" });
  setLiveProbeForTests(async () => ({
    status: "unknown",
    accountId: "o***@example.com",
    resetAt: null,
    providerMessage: "no muse capacity observation on this host",
    observedAt: new Date().toISOString(),
  }));
  const now = Date.now();
  const freshUntil = new Date(now + 3600_000).toISOString();
  const reset = new Date(now + 7 * 24 * 3600_000).toISOString();
  try {
    const issue = readyIssue("muse-fallback-admit", { runtimes: { dev: "muse_code", rev: "codex_local" } });
    enqueueIssue(issue.id);
    recordRuntimeAvailability({
      runtime: "muse_code",
      unavailableUntil: new Date(now - 60_000).toISOString(),
      reason: "muse_code usage capped — synthetic",
      accountId: "o***@example.com",
    });
    recordCapacitySnapshots("muse_code", [
      {
        windowKey: "rolling_all_models",
        providerBucket: "all_models",
        displayLabel: "5H",
        remainingPercent: 99,
        observedAt: new Date(now).toISOString(),
        freshUntil,
        resetAt: reset,
        source: "supported_protocol",
        criticalRole: "five_hour",
      },
      {
        windowKey: "weekly_all_models",
        providerBucket: "all_models",
        displayLabel: "1W",
        remainingPercent: 98,
        observedAt: new Date(now).toISOString(),
        freshUntil,
        resetAt: reset,
        source: "supported_protocol",
        criticalRole: "weekly",
      },
    ]);
    const admitted = await admitNext();
    assert.equal(admitted?.issueId, issue.id);
    assert.equal(getIssue(issue.id)!.status, "developing");
  } finally {
    setAccountIdentityForTests(null);
  }
});

test("NOT-733: account switch admits past the previous account's cap", async () => {
  setAccountIdentityForTests({ codex_local: "n***@new.example" });
  let calls = 0;
  setLiveProbeForTests(async () => {
    calls += 1;
    return not733Probe("capped")();
  });
  try {
    const issue = readyIssue("recheck-switch", { runtimes: { dev: "codex_local", rev: "codex_local" } });
    enqueueIssue(issue.id);
    recordRuntimeAvailability({
      runtime: "codex_local",
      unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
      reason: "codex_local usage capped — old account",
      accountId: "o***@old.example",
    });
    const admitted = await admitNext();
    assert.equal(admitted?.issueId, issue.id);
    assert.equal(calls, 0, "invalidation needs no probe");
  } finally {
    setAccountIdentityForTests(null);
  }
});

test("NOT-921: wait reasons compose slot and unresolved Linear IDs without titles or states", async () => {
  const { formatQueueWaitReason, blockedByIdsFromWaitReason } = await import("./admission.js");
  const { unsatisfiedBlockerIds, unsatisfiedBlockerReason } = await import("./dependencies.js");

  // Two unresolved blockers; a resolved third (completed) is excluded everywhere below.
  const blockers = [
    { id: "", identifier: "NOT-904", stateName: "In Progress", stateType: "started" },
    { id: "", identifier: "NOT-910", stateName: "Todo", stateType: "unstarted" },
    { id: "", identifier: "NOT-911", stateName: "Done", stateType: "completed" },
  ];
  assert.deepEqual(unsatisfiedBlockerIds(blockers), ["NOT-904", "NOT-910"]);
  assert.equal(unsatisfiedBlockerReason(blockers), "Blocked by NOT-904, NOT-910");

  const cases: Array<{ waitingForSlot: boolean; blockedByIds: string[]; expected: string }> = [
    { waitingForSlot: true, blockedByIds: [], expected: "Waiting for slot" },
    {
      waitingForSlot: false,
      blockedByIds: ["NOT-904", "NOT-910"],
      expected: "Blocked by NOT-904, NOT-910",
    },
    {
      waitingForSlot: true,
      blockedByIds: ["NOT-904", "NOT-910"],
      expected: "Waiting for slot · Blocked by NOT-904, NOT-910",
    },
  ];
  for (const { waitingForSlot, blockedByIds, expected } of cases) {
    const actual = formatQueueWaitReason({ waitingForSlot, blockedByIds });
    assert.equal(actual, expected);
    // No running titles, counts, or parenthesized states leak into the shared vocabulary.
    assert.doesNotMatch(actual ?? "", /running:/);
    assert.doesNotMatch(actual ?? "", /\(.*\)/);
  }

  // Clearing either condition leaves only the other reason.
  assert.equal(
    formatQueueWaitReason({ waitingForSlot: false, blockedByIds: ["NOT-904", "NOT-910"] }),
    "Blocked by NOT-904, NOT-910"
  );
  assert.equal(formatQueueWaitReason({ waitingForSlot: true, blockedByIds: [] }), "Waiting for slot");

  // The read model recomposes from persisted prose — new and legacy alike.
  assert.deepEqual(blockedByIdsFromWaitReason("Blocked by NOT-904, NOT-910"), ["NOT-904", "NOT-910"]);
  assert.deepEqual(
    blockedByIdsFromWaitReason("Waiting for slot · Blocked by NOT-904, NOT-910"),
    ["NOT-904", "NOT-910"]
  );
  assert.deepEqual(blockedByIdsFromWaitReason("waiting on NOT-904 (In Progress), NOT-910 (Todo)"), [
    "NOT-904",
    "NOT-910",
  ]);
  assert.deepEqual(blockedByIdsFromWaitReason("Waiting for slot"), []);
  assert.deepEqual(blockedByIdsFromWaitReason(null), []);
});

// No Runner capacity gate (2026-12-22): Dealer 1.6.0 clamped admission to
// a live Runner weight read from Deck's `/api/runner/capacity`, a route no
// Deck serves, so production admitted zero and queued issues sat on
// `Waiting for slot`. Admission is now bounded only by the owner WIP
// setting and stored developer-account caps: with the Runner enabled and
// no capacity reading at all, every uncapped issue up to the owner WIP
// admits in one tick, a capped head reroutes, and the next waits on WIP.
test("no Runner capacity gate: owner WIP and stored caps alone bound admission", async () => {
  // Pure clamp: min(remaining owner WIP, uncapped eligible runtimes).
  assert.equal(incrementalStartRoom({ remainingOwnerWip: 6, uncappedEligibleRuntimes: 7 }), 6);
  assert.equal(incrementalStartRoom({ remainingOwnerWip: 0, uncappedEligibleRuntimes: 7 }), 0, "full owner WIP admits zero");
  assert.equal(incrementalStartRoom({ remainingOwnerWip: 6, uncappedEligibleRuntimes: 0 }), 0, "all-capped admits zero");
  const priorRunnerEnv = process.env.AGENT_DEALER_RUNNER_ENABLED;
  process.env.AGENT_DEALER_RUNNER_ENABLED = "1";
  try {
    assert.equal(setMaxActiveIssues(7), 7);
    let probeCalls = 0;
    setLiveProbeForTests(async () => {
      probeCalls += 1;
      return not733Probe("available")();
    });
    const capped = readyIssue("no-gate-capped", { runtimes: { dev: "claude_code", rev: "claude_code" } });
    recordRuntimeAvailability({
      runtime: "claude_code",
      unavailableUntil: new Date(Date.now() + 3600_000).toISOString(),
      reason: "claude_code usage capped",
    });
    const seven = Array.from({ length: 7 }, (_, i) =>
      readyIssue(`no-gate-${i}`, { runtimes: { dev: "codex_local", rev: "codex_local" } })
    );
    const eighth = readyIssue("no-gate-eighth", { runtimes: { dev: "codex_local", rev: "codex_local" } });
    enqueueIssue(capped.id);
    for (const issue of [...seven, eighth]) enqueueIssue(issue.id);

    const first = await admitNext();
    assert.equal(first?.issueId, seven[0]!.id, "eligible work reroutes around the capped head");
    for (const issue of seven) {
      assert.equal(getIssue(issue.id)!.status, "developing", "seven admit: only owner WIP bounds them");
      assert.equal(instanceCount(issue.id), 1);
    }
    assert.equal(getIssue(eighth.id)!.status, "ready", "the eighth waits on owner WIP");
    assert.equal(getIssue(capped.id)!.status, "ready");
    assert.match(getQueuedEntryForIssue(capped.id)?.waitReason ?? "", /runtime capped/);
    const status = getAdmissionStatus();
    assert.equal(status.active, 7);
    assert.equal(status.limit, 7, "the limit is the owner WIP setting");
    assert.equal(queueStatusForIssue(eighth.id)?.waitReason, "Waiting for slot");

    // A finished issue frees owner WIP and the eighth admits next tick.
    releaseToNeedsHuman(seven[0]!.id);
    assert.equal((await admitNext())?.issueId, eighth.id);
    assert.equal(getIssue(eighth.id)!.status, "developing");
    assert.equal(probeCalls, 0, "admission starts no local probe for cap decisions");
  } finally {
    if (priorRunnerEnv === undefined) delete process.env.AGENT_DEALER_RUNNER_ENABLED;
    else process.env.AGENT_DEALER_RUNNER_ENABLED = priorRunnerEnv;
  }
});

// ---------------------------------------------------------------------------
// NOT-1816: recheck closed blockers at admission and clear stale warnings.
// A blocker Dealer recorded `closed` while its PR merged outside Dealer (or
// Linear moved it to Done) must release its dependent on the next tick; a
// warning naming a blocker Linear no longer declares must be resolved; a
// genuinely dead blocker keeps exactly one warning.
// ---------------------------------------------------------------------------

function setIssueStatusRaw(issueId: string, status: string): void {
  getDb().prepare("UPDATE issues SET status = ? WHERE id = ?").run(status, issueId);
}

function openDeadBlockerActions(issueId: string) {
  return listHumanActionsForIssue(issueId).filter(
    (a) => a.actionType === "blocked_by_closed_blocker" && a.status === "open"
  );
}

/**
 * One closed-blocker fixture: B is a dealer issue ending `closed`, A is its
 * queued Linear dependent. `world` is what the next tick observes — the
 * Linear blocker state and the recorded PR's GitHub state — flipped between
 * ticks to prove admission re-reads current facts, not a historical pass.
 */
function closedBlockerFixture(suffix: string) {
  const blockerExternalId = `lin-1816-b-${suffix}`;
  const dependentExternalId = `lin-1816-a-${suffix}`;
  const blockerIssue = linearIssue(`1816b-${suffix}`, blockerExternalId);
  recordIssuePublication(blockerIssue.id, { branch: "not-1816-blocker", prNumber: 42 });
  setIssueStatusRaw(blockerIssue.id, "closed");
  const dependent = linearIssue(`1816a-${suffix}`, dependentExternalId);
  enqueueIssue(dependent.id);

  const world = {
    stateName: "In Progress",
    stateType: "started",
    prState: "OPEN",
  };
  setPrStateReaderForTests(async () => world.prState);
  setBlockersProviderForTests(
    async (issues) =>
      new Map(
        issues.map((i) => [
          i.externalId!,
          i.externalId === dependentExternalId
            ? [
                {
                  id: blockerExternalId,
                  identifier: "NOT-1816B",
                  stateName: world.stateName,
                  stateType: world.stateType,
                },
              ]
            : [],
        ])
      )
  );
  return { blockerIssue, dependent, world };
}

test("NOT-1816: a closed blocker whose linked PR merged outside Dealer admits the dependent and resolves the warning", async () => {
  const { dependent, world } = closedBlockerFixture("merged");

  // First tick: B is closed, its PR is still open — genuinely dead for now.
  assert.equal(await admitNext(), null);
  const opened = openDeadBlockerActions(dependent.id);
  assert.equal(opened.length, 1, "the dead blocker raises one warning");
  assert.match(opened[0]!.reason, /NOT-1816B/);

  // The PR lands outside Dealer (Linear still says In Progress); next tick
  // rechecks the recorded PR and admits A, resolving the stale warning.
  world.prState = "MERGED";
  assert.equal((await admitNext())?.issueId, dependent.id);
  assert.equal(getIssue(dependent.id)!.status, "developing");
  assert.equal(openDeadBlockerActions(dependent.id).length, 0, "zero open warnings after admission");
  assert.equal(
    listHumanActionsForIssue(dependent.id).find((a) => a.id === opened[0]!.id)?.status,
    "resolved",
    "the original warning is resolved, not just hidden"
  );
});

test("NOT-1816: a closed blocker marked Done in Linear admits the dependent and resolves the warning", async () => {
  const { dependent, world } = closedBlockerFixture("done");

  assert.equal(await admitNext(), null);
  const opened = openDeadBlockerActions(dependent.id);
  assert.equal(opened.length, 1, "the dead blocker raises one warning");

  // Linear moves B to Done while its PR is still recorded OPEN (unmerged per
  // GitHub); for an already-closed blocker that Done alone releases A.
  world.stateName = "Done";
  world.stateType = "completed";
  assert.equal((await admitNext())?.issueId, dependent.id);
  assert.equal(getIssue(dependent.id)!.status, "developing");
  assert.equal(openDeadBlockerActions(dependent.id).length, 0, "zero open warnings after admission");
  assert.equal(
    listHumanActionsForIssue(dependent.id).find((a) => a.id === opened[0]!.id)?.status,
    "resolved",
    "the original warning is resolved, not just hidden"
  );
});

test("NOT-1816: a closed blocker with both an external merge and Linear Done admits the dependent and resolves the warning", async () => {
  const { dependent, world } = closedBlockerFixture("both");

  assert.equal(await admitNext(), null);
  const opened = openDeadBlockerActions(dependent.id);
  assert.equal(opened.length, 1, "the dead blocker raises one warning");

  world.prState = "MERGED";
  world.stateName = "Done";
  world.stateType = "completed";
  assert.equal((await admitNext())?.issueId, dependent.id);
  assert.equal(getIssue(dependent.id)!.status, "developing");
  assert.equal(openDeadBlockerActions(dependent.id).length, 0, "zero open warnings after admission");
  assert.equal(
    listHumanActionsForIssue(dependent.id).find((a) => a.id === opened[0]!.id)?.status,
    "resolved",
    "the original warning is resolved, not just hidden"
  );
});

test("NOT-1816: replacing canceled B with active C resolves B's warning, keeps A queued on C, and never reopens B's warning", async () => {
  const bExternalId = "lin-1816-repl-b";
  const cExternalId = "lin-1816-repl-c";
  const aExternalId = "lin-1816-repl-a";
  const b = linearIssue("1816repl-b", bExternalId);
  setIssueStatusRaw(b.id, "closed");
  const c = linearIssue("1816repl-c", cExternalId);
  const a = linearIssue("1816repl-a", aExternalId);
  enqueueIssue(a.id);

  let declared: Array<{ id: string; identifier: string; stateName: string; stateType: string }> = [
    { id: bExternalId, identifier: "NOT-1816B", stateName: "Canceled", stateType: "canceled" },
  ];
  setBlockersProviderForTests(
    async (issues) =>
      new Map(issues.map((i) => [i.externalId!, i.externalId === aExternalId ? declared : []]))
  );

  // B closed without merging: A parks with exactly one warning naming B.
  assert.equal(await admitNext(), null);
  const opened = openDeadBlockerActions(a.id);
  assert.equal(opened.length, 1);
  assert.match(opened[0]!.reason, /NOT-1816B/);

  // Linear now declares active C in place of canceled B. The next tick
  // resolves B's action, keeps A waiting on C, and opens nothing for C
  // (C is live work, not a dead blocker).
  declared = [
    { id: cExternalId, identifier: "NOT-1816C", stateName: "In Progress", stateType: "started" },
  ];
  assert.equal(await admitNext(), null, "A still waits on C");
  assert.equal(getIssue(a.id)!.status, "ready");
  assert.equal(
    listHumanActionsForIssue(a.id).find((x) => x.id === opened[0]!.id)?.status,
    "resolved",
    "B's original action is resolved"
  );
  assert.equal(openDeadBlockerActions(a.id).length, 0, "zero open warnings while waiting on C");
  assert.match(getQueuedEntryForIssue(a.id)?.waitReason ?? "", /Blocked by NOT-1816C/);

  // A repeat tick never reopens B's warning.
  assert.equal(await admitNext(), null, "A stays queued for a second tick on C");
  assert.equal(openDeadBlockerActions(a.id).length, 0);
  assert.equal(listHumanActionsForIssue(a.id).length, 1, "no new action for the replaced blocker");

  // C finishes (dealer done): A is admitted on the next tick.
  setIssueStatusRaw(c.id, "done");
  assert.equal((await admitNext())?.issueId, a.id);
  assert.equal(getIssue(a.id)!.status, "developing");
  assert.equal(openDeadBlockerActions(a.id).length, 0);
});

test("NOT-1816: an unchanged closed blocker with no merge and no Linear Done still blocks with exactly one warning across repeat ticks", async () => {
  const bExternalId = "lin-1816-dead-b";
  const aExternalId = "lin-1816-dead-a";
  const b = linearIssue("1816dead-b", bExternalId);
  setIssueStatusRaw(b.id, "closed");
  const a = linearIssue("1816dead-a", aExternalId);
  enqueueIssue(a.id);
  setBlockersProviderForTests(
    async (issues) =>
      new Map(
        issues.map((i) => [
          i.externalId!,
          i.externalId === aExternalId
            ? [
                {
                  id: bExternalId,
                  identifier: "NOT-1816B",
                  stateName: "In Progress",
                  stateType: "started",
                },
              ]
            : [],
        ])
      )
  );

  assert.equal(await admitNext(), null, "first tick: still blocked");
  assert.equal(await admitNext(), null, "second tick: still blocked");
  assert.equal(getIssue(a.id)!.status, "ready");
  assert.equal(getActiveWorkflowInstance(a.id), null);
  const open = openDeadBlockerActions(a.id);
  assert.equal(open.length, 1, "exactly one open warning across repeated ticks");
  assert.match(`${open[0]!.reason} ${open[0]!.question}`, /NOT-1816B/, "the warning names the current blocker");
  assert.equal(listHumanActionsForIssue(a.id).length, 1, "no duplicate warnings pile up");
  assert.match(getQueuedEntryForIssue(a.id)?.waitReason ?? "", /Blocked by NOT-1816B/);
});

test("NOT-1816: a stale warning past the slot-filling entry is still reconciled on the same tick", async () => {
  const bExternalId = "lin-1816-slot-b";
  const cExternalId = "lin-1816-slot-c";
  const aExternalId = "lin-1816-slot-a";
  const xExternalId = "lin-1816-slot-x";
  const b = linearIssue("1816slot-b", bExternalId);
  setIssueStatusRaw(b.id, "closed");
  const c = linearIssue("1816slot-c", cExternalId);
  const a = linearIssue("1816slot-a", aExternalId);
  enqueueIssue(a.id);

  let declared: Array<{ id: string; identifier: string; stateName: string; stateType: string }> = [
    { id: bExternalId, identifier: "NOT-1816B", stateName: "Canceled", stateType: "canceled" },
  ];
  setBlockersProviderForTests(
    async (issues) =>
      new Map(issues.map((i) => [i.externalId!, i.externalId === aExternalId ? declared : []]))
  );

  // A alone parks on dead B with exactly one warning naming it.
  assert.equal(await admitNext(), null);
  const opened = openDeadBlockerActions(a.id);
  assert.equal(opened.length, 1);
  assert.match(opened[0]!.reason, /NOT-1816B/);

  // Put an eligible X (no blockers) ahead of A in the queue: with the default
  // single free slot, X's admission fills the tick before the walk reaches A.
  const x = linearIssue("1816slot-x", xExternalId);
  enqueueIssue(x.id);
  dequeueIssue(a.id);
  enqueueIssue(a.id);
  assert.deepEqual(
    listQueuedEntries().map((e) => e.issueId),
    [x.id, a.id],
    "X walks before A"
  );

  // Linear replaces canceled B with active C. One tick admits X into the only
  // slot, and must still resolve A's obsolete B warning on that same tick —
  // the exit predicate allows no tick where only the slot-filling prefix was
  // reconciled.
  declared = [
    { id: cExternalId, identifier: "NOT-1816C", stateName: "In Progress", stateType: "started" },
  ];
  assert.equal((await admitNext())?.issueId, x.id, "X takes the only slot");
  assert.equal(getIssue(a.id)!.status, "ready", "A stays queued behind C");
  assert.equal(
    listHumanActionsForIssue(a.id).find((act) => act.id === opened[0]!.id)?.status,
    "resolved",
    "A's obsolete warning is resolved even though the walk stopped at X"
  );
  assert.equal(openDeadBlockerActions(a.id).length, 0, "zero open warnings for A after the tick");
});

// NOT-1816 (cache-seam regression): the provider-injected tests above cannot
// see the production 60s TTL cache in `blockersFor`. Through the
// cache-preserving fetcher seam, a Linear change made just after a fetch —
// replacing canceled B with active C, then marking C Done — must still be
// seen on the next admission tick, while an ordinary tick with no dead
// blocker and no open warning keeps serving the cache.
test("NOT-1816: through the TTL cache, replacing B with C then marking C Done releases A on the next tick", async () => {
  const bExternalId = "lin-1816-cache-b";
  const cExternalId = "lin-1816-cache-c";
  const aExternalId = "lin-1816-cache-a";
  const b = linearIssue("1816cache-b", bExternalId);
  setIssueStatusRaw(b.id, "closed");
  const c = linearIssue("1816cache-c", cExternalId);
  const a = linearIssue("1816cache-a", aExternalId);
  enqueueIssue(a.id);

  let declared: Array<{ id: string; identifier: string; stateName: string; stateType: string }> = [
    { id: bExternalId, identifier: "NOT-1816B", stateName: "Canceled", stateType: "canceled" },
  ];
  const fetches: string[][] = [];
  setLinearBlockerFetcherForTests(async (ids) => {
    fetches.push([...ids]);
    return new Map(ids.map((id) => [id, id === aExternalId ? declared : []]));
  });

  // First tick fetches and caches B; A parks with one warning naming B.
  assert.equal(await admitNext(), null);
  assert.deepEqual(fetches, [[aExternalId]], "first tick fetches A's blockers once");
  const opened = openDeadBlockerActions(a.id);
  assert.equal(opened.length, 1);
  assert.match(opened[0]!.reason, /NOT-1816B/);

  // Linear replaces canceled B with active C just after that fetch. The very
  // next tick — well inside the 60s TTL — must re-fetch A, resolve B's
  // warning, and keep A waiting on C instead of serving cached B.
  declared = [
    { id: cExternalId, identifier: "NOT-1816C", stateName: "In Progress", stateType: "started" },
  ];
  assert.equal(await admitNext(), null, "A still waits on C");
  assert.deepEqual(
    fetches,
    [[aExternalId], [aExternalId]],
    "the tick after B was replaced re-fetches despite the unexpired TTL cache"
  );
  assert.equal(
    listHumanActionsForIssue(a.id).find((x) => x.id === opened[0]!.id)?.status,
    "resolved",
    "B's original action is resolved through the cache seam"
  );
  assert.equal(openDeadBlockerActions(a.id).length, 0, "zero open warnings while waiting on C");
  assert.match(getQueuedEntryForIssue(a.id)?.waitReason ?? "", /Blocked by NOT-1816C/);

  // A repeat tick with C simply active serves the cache again: no re-fetch,
  // and B's warning never reopens.
  assert.equal(await admitNext(), null, "A stays queued on active C");
  assert.equal(fetches.length, 2, "no re-fetch while C is ordinary active work");
  assert.equal(openDeadBlockerActions(a.id).length, 0);
  assert.equal(listHumanActionsForIssue(a.id).length, 1, "no new action for the replaced blocker");

  // C ends closed in Dealer and Linear marks it Done just after the last
  // fetch: the next tick re-fetches and admits A (closed-blocker Done rule).
  setIssueStatusRaw(c.id, "closed");
  declared = [
    { id: cExternalId, identifier: "NOT-1816C", stateName: "Done", stateType: "completed" },
  ];
  assert.equal((await admitNext())?.issueId, a.id, "A is admitted when C is Done");
  assert.equal(getIssue(a.id)!.status, "developing");
  assert.equal(openDeadBlockerActions(a.id).length, 0, "zero open warnings after admission");
});

// NOT-1816 (repair): two failure paths the queued-only reconciliation missed.
// (1) An unreadable external-merge recheck (gh/checkout failure) must fail
// closed but log its cause — silently reading as "unmerged" every tick hides
// a GitHub outage behind a genuine-looking dead blocker. (2) A warning whose
// dependent leaves the queue (dequeued here) must still reconcile on the
// next tick when the blocker fact changes — the exit predicate covers every
// open warning, not only queued dependents.
test("NOT-1816: a failed external-merge recheck logs its cause, and a dequeued dependent's warning still reconciles next tick", async () => {
  const { dependent, world } = closedBlockerFixture("orphan");

  // The recorded-PR read fails (gh error). Fail closed: A stays blocked with
  // one warning — but the cause reaches the log naming blocker, pass and PR.
  setPrStateReaderForTests(async () => {
    throw new Error("gh auth exploded (fixture)");
  });
  const logged: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  try {
    assert.equal(await admitNext(), null, "unreadable PR state fails closed: A is not admitted");
  } finally {
    console.error = originalConsoleError;
  }
  assert.ok(
    logged.some(
      (line) =>
        line.includes("external merge recheck") &&
        line.includes("lin-1816-b-orphan") &&
        line.includes("PR #42") &&
        line.includes("gh auth exploded (fixture)")
    ),
    "the recheck failure is logged with its cause, blocker, pass and PR"
  );
  const opened = openDeadBlockerActions(dependent.id);
  assert.equal(opened.length, 1, "the still-dead blocker keeps exactly one warning");

  // A leaves the queue (operator dequeue). The PR then merges outside Dealer;
  // the next tick must resolve A's warning even though A is no longer queued
  // and this tick admits nothing.
  dequeueIssue(dependent.id);
  assert.equal(getQueuedEntryForIssue(dependent.id), null, "A is outside the queue");
  setPrStateReaderForTests(async () => world.prState);
  world.prState = "MERGED";
  assert.equal(await admitNext(), null, "no queued issue on this tick");
  assert.equal(
    listHumanActionsForIssue(dependent.id).find((a) => a.id === opened[0]!.id)?.status,
    "resolved",
    "the dequeued dependent's obsolete warning is resolved on the next tick"
  );
  assert.equal(openDeadBlockerActions(dependent.id).length, 0, "zero open warnings for A");
});
