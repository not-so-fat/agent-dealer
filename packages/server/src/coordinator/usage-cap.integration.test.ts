// packages/server/src/coordinator/usage-cap.integration.test.ts
//
// NOT-111 acceptance: cap detection → deferral without spending attempt/infra budgets.

import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DeveloperOutcome, ReviewerOutcome } from "./routing.js";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-int-"));
process.env.MAX_COORDINATOR_CONCURRENCY = "1";
process.env.COORDINATOR_HEARTBEAT_MS = "20";
process.env.COORDINATOR_FAIL_BACKOFF_MS = "0";
process.env.COORDINATOR_POLL_INTERVAL_MS = "50";
process.env.USAGE_CAP_FALLBACK_COOLDOWN_MS = "60000";

const fixturePath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../runners/fixtures/claude-rate-limit-rejected.ndjson"
);

const { migrate, getDb } = await import("../db/index.js");
const { createAgent } = await import("../repository/agents.js");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { listWorkItemsForIssue, cancelWorkItem } = await import("../repository/work-items.js");
const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
const { recordRuntimeAvailability, clearRuntimeAvailability } = await import("../repository/runtime-availability.js");
const { startWorkflow, resolveHumanActionAndAdvance, capWaitForIssue } = await import("./commands.js");
const { listHumanActionsForIssue } = await import("../repository/human-actions.js");
const { registerEffectHandler, resetEffectHandlers } = await import("./effect-registry.js");
const { runCoordinatorTick, drainCoordinator } = await import("./worker-loop.js");
const { recordUsageCapFromLog } = await import("../runners/usage-cap.js");
const { setLiveProbeForTests, resetLiveProbeStateForTests } = await import(
  "../capacity/live-probe.js"
);
const { setAdmissionHealthCheckerForTests } = await import("./admission.js");

before(() => migrate());
beforeEach(() => {
  setAdmissionHealthCheckerForTests(null);
  getDb().exec(`
    DELETE FROM review_publications;
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM findings;
    DELETE FROM artifacts;
    DELETE FROM worker_sessions;
    DELETE FROM usage_events;
    DELETE FROM workflow_instances;
    DELETE FROM issues;
    DELETE FROM runtime_availability;
  `);
  // NOT-733: stored caps are re-checked live — default to unknown (honor the row).
  resetLiveProbeStateForTests();
  setLiveProbeForTests(async () => ({
    status: "unknown",
    accountId: null,
    resetAt: null,
    providerMessage: "default test stub",
    observedAt: new Date().toISOString(),
  }));
});
after(() => {
  setAdmissionHealthCheckerForTests(null);
  resetEffectHandlers();
  setLiveProbeForTests(null);
  resetLiveProbeStateForTests();
});

async function pump(max = 10): Promise<void> {
  for (let i = 0; i < max; i++) {
    await runCoordinatorTick();
    await drainCoordinator();
    await new Promise((r) => setTimeout(r, 30));
  }
}

test("in-flight cap reroutes once to fallback or parks visibly when exhausted (NOT-1257)", async () => {
  const deckId = "00000000-0000-4000-a000-000000000099";
  const capReason = "claude_code usage capped — five_hour limit rejected";
  const capUntil = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
  const snapshotRuntime = (payloadJson: string | null): string | null => {
    if (!payloadJson) return null;
    try {
      const snap = (JSON.parse(payloadJson) as { profileSnapshot?: string }).profileSnapshot;
      return snap ? ((JSON.parse(snap) as { runtime?: string }).runtime ?? null) : null;
    } catch {
      return null;
    }
  };
  const snapshotModel = (payloadJson: string | null): string | null => {
    if (!payloadJson) return null;
    try {
      const snap = (JSON.parse(payloadJson) as { profileSnapshot?: string }).profileSnapshot;
      return snap ? ((JSON.parse(snap) as { model?: string | null }).model ?? null) : null;
    } catch {
      return null;
    }
  };
  const capRetryReason = "usage cap after local commits — continue preserved branch dealer-cap-reroute";
  // Simulated five-hour rejection: a Claude session exits capped; any other
  // runtime completes cleanly so the continuation's routing is observable.
  registerEffectHandler("developer", async ({ workItem }) => {
    if (snapshotRuntime(workItem.payloadJson) === "claude_code") {
      recordRuntimeAvailability({
        runtime: "claude_code",
        unavailableUntil: capUntil,
        reason: capReason,
        evidence: { test: true }});
      return {
        kind: "usage_capped",
        until: capUntil,
        reason: capReason,
        resume: { retryReason: capRetryReason }} satisfies DeveloperOutcome;
    }
    return {
      kind: "clean_handoff",
      branch: "dealer-cap-reroute",
      headSha: "abc123",
      baseSha: "base1",
      prNumber: 7,
      prUrl: "https://example.test/pr/7"};
  });

  // Phase A — the first fallback candidate in listAgents order is unhealthy
  // (invalid auth): it must be skipped for the next healthy profile, never
  // rerouted onto (the worker loop would defer it agent_unhealthy behind an
  // idle developing status). The healthy fallback reroutes once, same round.
  const devCapped = createAgent({ name: "aaa-dev-capped", runtime: "claude_code", deckId });
  const devUnhealthy = createAgent({ name: "aab-dev-unhealthy", runtime: "codex_local", deckId });
  const devFallback = createAgent({ name: "bbb-dev-fallback", runtime: "cursor_local", deckId });
  setAdmissionHealthCheckerForTests(async (agent) =>
    agent.id === devUnhealthy.id
      ? { ok: false, reason: `developer unhealthy: ${agent.name} — invalid auth (test)` }
      : { ok: true });
  const rev = createAgent({ name: "ccc-rev", runtime: "claude_code", deckId });
  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-repo-"));
  const issueA = createIssue({
    title: "Cap reroute",
    description: "d",
    acceptanceCriteria: "ac",
    repo: repoA,
    baseBranch: "main",
    developerAgentId: devCapped.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 1,
    source: "manual"}).id;
  assert.equal(startWorkflow(issueA).ok, true);
  await pump(2);

  const issueAfterA = getIssue(issueA)!;
  assert.equal(issueAfterA.infraAttempts, 0, "the cap exit spends no infra attempt");
  assert.equal(issueAfterA.developerAgentId, devFallback.id, "unhealthy first candidate skipped; same role rerouted to the next healthy profile");
  assert.equal(issueAfterA.reviewerAgentId, rev.id, "opposite assignment preserved");
  assert.notEqual(issueAfterA.status, "needs_human");
  const itemsA = listWorkItemsForIssue(issueA);
  const continuation = itemsA.find((i) => i.kind === "developer" && i.id !== itemsA[0]!.id)!;
  assert.equal(continuation.round, 1, "continuation preserves the round");
  assert.equal(snapshotRuntime(continuation.payloadJson), "cursor_local");
  const continuationPayload = JSON.parse(continuation.payloadJson!) as { retryReason?: string };
  assert.equal(continuationPayload.retryReason, capRetryReason, "the NOT-117 retry framing rides the reroute");
  const eventsA = listWorkflowEventsForIssue(issueA);
  const deferredA = eventsA.find((e) => e.type === "worker.deferred")!;
  assert.ok(deferredA, "cap evidence is on the timeline");
  const deferredPayload = deferredA.payloadJson ? (JSON.parse(deferredA.payloadJson) as Record<string, unknown>) : {};
  assert.equal(deferredPayload.until, capUntil);
  assert.equal(deferredPayload.reason, capReason);
  assert.equal(deferredPayload.provider, "claude_code");
  assert.ok(
    eventsA.some((e) => e.type === "issue.reassigned"),
    "the reassignment is audited and the deferred evidence is retained",
  );

  // Phase B — every other profile is capped: park immediately, visibly.
  // Phase A's queued reviewer must not claim phase B's ticks, and its recorded
  // Claude cap is cleared so phase B's session actually spawns and exits capped.
  for (const item of listWorkItemsForIssue(issueA)) {
    if (item.status === "pending") cancelWorkItem(item.id);
  }
  clearRuntimeAvailability("claude_code");
  recordRuntimeAvailability({ runtime: "codex_local", unavailableUntil: capUntil, reason: "codex_local usage capped — test" });
  recordRuntimeAvailability({ runtime: "cursor_local", unavailableUntil: capUntil, reason: "cursor_local usage capped — test" });
  const dev2 = createAgent({ name: "ddd-dev-capped", runtime: "claude_code", deckId });
  const rev2 = createAgent({ name: "eee-rev", runtime: "claude_code", deckId });
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-repo-b-"));
  const issueB = createIssue({
    title: "Cap exhausted",
    description: "d",
    acceptanceCriteria: "ac",
    repo: repoB,
    baseBranch: "main",
    developerAgentId: dev2.id,
    reviewerAgentId: rev2.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 1,
    source: "manual"}).id;
  assert.equal(startWorkflow(issueB).ok, true);
  await pump(2);

  const issueAfterB = getIssue(issueB)!;
  assert.equal(issueAfterB.status, "needs_human", "no idle active status behind a cap wait");
  assert.equal(issueAfterB.currentOwner, "human");
  assert.match(issueAfterB.currentIntent ?? "", new RegExp(`^developer usage-capped until ${capUntil.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(issueAfterB.infraAttempts, 0);
  assert.equal(issueAfterB.developerAgentId, dev2.id, "assignment is unchanged while parked");
  const itemsB = listWorkItemsForIssue(issueB);
  assert.ok(!itemsB.some((i) => i.status === "pending" || i.status === "leased"), "exactly one continuation or a park — never a silent pending item");
  assert.deepEqual(capWaitForIssue(issueB), { kind: "usage_capped", until: capUntil, reason: capReason }, "the API exposes the wait while parked");
  const open = listHumanActionsForIssue(issueB).filter((a) => a.status === "open");
  assert.equal(open.length, 1);
  assert.equal(open[0]!.actionType, "policy_escalation");
  assert.match(open[0]!.reason, /usage-capped until/);
  assert.ok(listWorkflowEventsForIssue(issueB).some((e) => e.type === "worker.deferred"));
  const parkPreview = open[0]!.continuationPreviewJson
    ? (JSON.parse(open[0]!.continuationPreviewJson) as {
        resumeRole?: string;
        developerPayload?: { retryReason?: string } } )
    : null;
  assert.equal(parkPreview?.resumeRole, "developer", "the park names the developer continuation");
  assert.equal(
    parkPreview?.developerPayload?.retryReason,
    capRetryReason,
    "committed-work retry context is persisted on the human action",
  );

  const resumed = resolveHumanActionAndAdvance(open[0]!.id, "op", "resume");
  assert.equal(resumed.ok, true);
  if (resumed.ok !== true) return;
  assert.equal(resumed.issueStatus, "developing");
  const resumedItem = listWorkItemsForIssue(issueB).find((i) => i.status === "pending")!;
  assert.equal(resumedItem.kind, "developer");
  assert.equal(resumedItem.round, 1, "resume preserves the round");
  const resumedPayload = JSON.parse(resumedItem.payloadJson!) as { retryReason?: string };
  assert.equal(
    resumedPayload.retryReason,
    capRetryReason,
    "resume restores the retry framing so the next worker continues the preserved branch",
  );

  // Phase C — a reviewer exit parks the same way, pinned head preserved.
  // Clear the Cursor/Codex caps so the developer round runs; Claude stays
  // capped, and the unhealthy Codex profile must not receive the reroute.
  // Round 4: the opposite (Cursor developer) profile is no longer excluded
  // from fallback by assignment alone, so gate it reviewer-unhealthy here —
  // with the Codex profile unhealthy and every Claude profile on the capped
  // Anthropic account, no eligible alternative remains and the park holds.
  clearRuntimeAvailability("cursor_local");
  clearRuntimeAvailability("codex_local");
  clearRuntimeAvailability("claude_code");
  registerEffectHandler("developer", async ({ workItem }) => {
    if (snapshotRuntime(workItem.payloadJson) === "claude_code") {
      return { kind: "usage_capped", until: capUntil, reason: capReason } satisfies DeveloperOutcome;
    }
    return {
      kind: "clean_handoff",
      branch: "dealer-cap-reroute",
      headSha: "abc123",
      baseSha: "base1",
      prNumber: 7,
      prUrl: "https://example.test/pr/7"};
  });
  setAdmissionHealthCheckerForTests(async (agent, role) =>
    agent.id === devUnhealthy.id
      ? { ok: false, reason: `developer unhealthy: ${agent.name} — invalid auth (test)` }
      : role === "reviewer" && agent.id === devFallback.id
        ? { ok: false, reason: `reviewer unhealthy: ${agent.name} — cannot review (phase C test gate)` }
        : { ok: true });
  const repoC = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-repo-c-"));
  const issueC = createIssue({
    title: "Reviewer cap exhausted",
    description: "d",
    acceptanceCriteria: "ac",
    repo: repoC,
    baseBranch: "main",
    developerAgentId: devFallback.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 1,
    source: "manual"}).id;
  registerEffectHandler("reviewer", async () => {
    recordRuntimeAvailability({ runtime: "claude_code", unavailableUntil: capUntil, reason: capReason, evidence: { test: true } });
    return { kind: "usage_capped", until: capUntil, reason: capReason } satisfies ReviewerOutcome;
  });
  assert.equal(startWorkflow(issueC).ok, true);
  const parkDeadline = Date.now() + 10_000;
  while (getIssue(issueC)!.status !== "needs_human") {
    assert.ok(
      Date.now() < parkDeadline,
      `timed out waiting for the reviewer cap park; last status=${getIssue(issueC)!.status}`,
    );
    await runCoordinatorTick();
    await drainCoordinator();
    await new Promise((r) => setTimeout(r, 10));
  }

  const issueAfterC = getIssue(issueC)!;
  assert.equal(issueAfterC.status, "needs_human", "reviewer cap parks visibly, never idle reviewing");
  assert.match(issueAfterC.currentIntent ?? "", new RegExp(`^reviewer usage-capped until ${capUntil.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(issueAfterC.developerAgentId, devFallback.id, "opposite assignment preserved");
  assert.deepEqual(capWaitForIssue(issueC), { kind: "usage_capped", until: capUntil, reason: capReason });
  const revOpen = listHumanActionsForIssue(issueC).filter((a) => a.status === "open");
  assert.equal(revOpen.length, 1);
  const preview = revOpen[0]!.continuationPreviewJson
    ? (JSON.parse(revOpen[0]!.continuationPreviewJson) as { resumeRole?: string; resumeHeadSha?: string })
    : null;
  assert.equal(preview?.resumeRole, "reviewer");
  assert.equal(preview?.resumeHeadSha, "abc123", "the reviewed head is pinned for resume");

  const revResumed = resolveHumanActionAndAdvance(revOpen[0]!.id, "op", "resume");
  assert.equal(revResumed.ok, true);
  if (revResumed.ok !== true) return;
  assert.equal(revResumed.issueStatus, "reviewing");
  const revItem = listWorkItemsForIssue(issueC).find((i) => i.kind === "reviewer" && i.status === "pending")!;
  const revPayload = JSON.parse(revItem.payloadJson!) as { inputSha?: string };
  assert.equal(revPayload.inputSha, "abc123", "resume re-queues the reviewer at the same head");

  // Phase D — slow fallback probing must not outlive the lease. Production
  // health probes can take seconds each; with the heartbeat stopped at the
  // effect boundary the lease expires mid-selection, recovery reclaims and
  // defers the original item behind `developing`, and the late completion
  // loses its CAS. A recovery tick during the held probe must find the
  // item still leased, and the reroute must still land exactly once.
  clearRuntimeAvailability("claude_code");
  clearRuntimeAvailability("codex_local");
  clearRuntimeAvailability("cursor_local");
  // Prior phases' resumed items must not claim phase D's ticks (claim order
  // is oldest-first) — cancel their pending rows like phase B does.
  for (const prior of [issueB, issueC]) {
    for (const item of listWorkItemsForIssue(prior)) {
      if (item.status === "pending") cancelWorkItem(item.id);
    }
  }
  const devSlow = createAgent({ name: "fff-dev-cap-slow", runtime: "claude_code", deckId });
  const fallbackSlow = createAgent({ name: "ggg-dev-fallback-slow", runtime: "cursor_local", deckId });
  const revSlow = createAgent({ name: "hhh-rev-slow", runtime: "claude_code", deckId });
  let signalProbeEntered: () => void = () => {};
  const probeEntered = new Promise<void>((resolve) => {
    signalProbeEntered = resolve;
  });
  // The probe is held on an explicit release, never a fixed timer: recovery
  // below is driven by the observable lease state (below), so the probe
  // cannot complete first and race the assertion no matter how the event
  // loop schedules the callbacks.
  let releaseProbe: () => void = () => {};
  const probeRelease = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  setAdmissionHealthCheckerForTests(async (agent) => {
    if (agent.id === fallbackSlow.id) {
      signalProbeEntered();
      await probeRelease;
      return { ok: true };
    }
    return agent.id === devSlow.id
      ? { ok: true }
      : { ok: false, reason: `developer unhealthy: ${agent.name} — phase D test gate` };
  });
  registerEffectHandler("developer", async ({ workItem }) => {
    if (snapshotRuntime(workItem.payloadJson) === "claude_code") {
      recordRuntimeAvailability({
        runtime: "claude_code",
        unavailableUntil: capUntil,
        reason: capReason,
        evidence: { test: true }});
      return {
        kind: "usage_capped",
        until: capUntil,
        reason: capReason,
        resume: { retryReason: capRetryReason }} satisfies DeveloperOutcome;
    }
    return {
      kind: "clean_handoff",
      branch: "dealer-cap-reroute",
      headSha: "abc123",
      baseSha: "base1",
      prNumber: 7,
      prUrl: "https://example.test/pr/7"};
  });
  const repoD = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-repo-d-"));
  const issueD = createIssue({
    title: "Cap reroute slow probe",
    description: "d",
    acceptanceCriteria: "ac",
    repo: repoD,
    baseBranch: "main",
    developerAgentId: devSlow.id,
    reviewerAgentId: revSlow.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 1,
    source: "manual"}).id;
  process.env.COORDINATOR_LEASE_MS = "150";
  assert.equal(startWorkflow(issueD).ok, true);
  const ticking = (async () => {
    await runCoordinatorTick();
    await drainCoordinator();
  })();
  try {
    await probeEntered;
    // Deterministic mid-probe recovery (no fixed sleeps — AGENTS.md): poll the
    // observable lease state until the heartbeat/renewal has pushed the expiry
    // past the value seen when the probe was entered, proving the lease is
    // being renewed while the probe is held. Then run recovery at that earlier
    // expiry + 1ms via its injectable clock: an item whose expiry was never
    // renewed would be expired at that instant and reclaimed/deferred behind
    // `developing`; the fenced item must stay leased under the same token.
    const atProbe = listWorkItemsForIssue(issueD).find((i) => i.kind === "developer")!;
    const baselineExpiryMs = Date.parse(atProbe.leaseExpiresAt!);
    const leaseTokenAtProbe = atProbe.leaseToken;
    let midItem = atProbe;
    const renewDeadline = Date.now() + 5_000;
    while (Date.parse(midItem.leaseExpiresAt ?? "") <= baselineExpiryMs + 1) {
      assert.ok(
        Date.now() < renewDeadline,
        `lease expiry never advanced past ${atProbe.leaseExpiresAt} while the fallback probe was held (last=${midItem.leaseExpiresAt}) — no heartbeat/renewal through probing`,
      );
      await new Promise((r) => setTimeout(r, 10));
      midItem = listWorkItemsForIssue(issueD).find((i) => i.kind === "developer")!;
    }
    await runCoordinatorTick({ now: baselineExpiryMs + 1 });
    midItem = listWorkItemsForIssue(issueD).find((i) => i.kind === "developer")!;
    assert.equal(midItem.status, "leased", "lease stayed fenced through slow fallback probing");
    assert.equal(midItem.leaseToken, leaseTokenAtProbe, "recovery did not reclaim and re-lease the item mid-probe");
    releaseProbe();
    await ticking;
    await pump(1);
    for (const item of listWorkItemsForIssue(issueD)) {
      if (item.status === "pending" && item.kind === "reviewer") cancelWorkItem(item.id);
    }
    const issueAfterD = getIssue(issueD)!;
    assert.equal(issueAfterD.developerAgentId, fallbackSlow.id, "slow-probed fallback still reroutes once");
    assert.equal(issueAfterD.reviewerAgentId, revSlow.id, "opposite assignment preserved");
    assert.equal(issueAfterD.infraAttempts, 0, "the cap exit spends no infra attempt");
    const itemsD = listWorkItemsForIssue(issueD);
    assert.equal(itemsD[0]!.status, "done", "the capped item finished; recovery did not resurrect it as pending");
    const continuationD = itemsD.find((i) => i.kind === "developer" && i.id !== itemsD[0]!.id)!;
    assert.equal(continuationD.round, 1, "continuation preserves the round");
    assert.equal(snapshotRuntime(continuationD.payloadJson), "cursor_local");
    assert.ok(
      listWorkflowEventsForIssue(issueD).some((e) => e.type === "issue.reassigned"),
      "the reassignment is audited after slow probing",
    );
  } finally {
    // Release first: a failed mid-probe assert must not leave `ticking`
    // awaiting a probe nobody will release.
    releaseProbe();
    delete process.env.COORDINATOR_LEASE_MS;
    setAdmissionHealthCheckerForTests(null);
    await ticking.catch(() => {});
  }

  // Round 4 phases E–G: capacity accounts (NOT-1256) and the opposite
  // assignment. Claude Dev and Ember Dev share runtime `claude_code` but
  // draw from independent accounts (`claude_code` vs `claude_code_meta`), so
  // fallback filtering must compare capacity accounts, not runtimes; and
  // (NOT-1454) a profile assigned to the opposite role is excluded from
  // fallback candidates — it must never review its own work. Phase G below
  // asserts the resulting park.
  const emberModel = "muse-ember-1.1"; // NOT-1256 Ember Dev model (Meta account)
  const cleanHandoff = {
    kind: "clean_handoff",
    branch: "dealer-cap-reroute",
    headSha: "abc123",
    baseSha: "base1",
    prNumber: 7,
    prUrl: "https://example.test/pr/7"} as const;
  const cancelPending = (issueId: string): void => {
    for (const item of listWorkItemsForIssue(issueId)) {
      if (item.status === "pending") cancelWorkItem(item.id);
    }
  };
  const waitForDeveloperChange = async (
    issueId: string,
    fromDeveloperId: string,
    label: string,
  ): Promise<void> => {
    const deadline = Date.now() + 10_000;
    let current = getIssue(issueId)!;
    while (current.developerAgentId === fromDeveloperId && current.status !== "needs_human") {
      assert.ok(
        Date.now() < deadline,
        `timed out waiting for ${label}; last status=${current.status} developer=${current.developerAgentId}`,
      );
      await runCoordinatorTick();
      await drainCoordinator();
      await new Promise((r) => setTimeout(r, 10));
      current = getIssue(issueId)!;
    }
  };

  // Phase E — Anthropic-capped Claude Dev reroutes to Ember Dev (Meta
  // account uncapped) despite the shared `claude_code` runtime.
  for (const prior of [issueA, issueB, issueC, issueD]) cancelPending(prior);
  clearRuntimeAvailability("claude_code");
  clearRuntimeAvailability("claude_code_meta");
  recordRuntimeAvailability({ runtime: "codex_local", unavailableUntil: capUntil, reason: "codex_local usage capped — phase E test" });
  recordRuntimeAvailability({ runtime: "cursor_local", unavailableUntil: capUntil, reason: "cursor_local usage capped — phase E test" });
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  const devAnthropicE = createAgent({ name: "iii-dev-anthropic-cap", runtime: "claude_code", deckId });
  const emberE = createAgent({ name: "000-ember-dev", runtime: "claude_code", deckId, defaultModel: emberModel });
  const revE = createAgent({ name: "jjj-rev-e", runtime: "codex_local", deckId });
  registerEffectHandler("developer", async ({ workItem }) => {
    if (snapshotRuntime(workItem.payloadJson) === "claude_code" && snapshotModel(workItem.payloadJson) !== emberModel) {
      recordRuntimeAvailability({
        runtime: "claude_code",
        unavailableUntil: capUntil,
        reason: capReason,
        evidence: { test: true }});
      return {
        kind: "usage_capped",
        until: capUntil,
        reason: capReason,
        resume: { retryReason: capRetryReason }} satisfies DeveloperOutcome;
    }
    return cleanHandoff;
  });
  const repoE = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-repo-e-"));
  const issueE = createIssue({
    title: "Anthropic cap reroutes to Ember Dev",
    description: "d",
    acceptanceCriteria: "ac",
    repo: repoE,
    baseBranch: "main",
    developerAgentId: devAnthropicE.id,
    reviewerAgentId: revE.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 1,
    source: "manual"}).id;
  assert.equal(startWorkflow(issueE).ok, true);
  await waitForDeveloperChange(issueE, devAnthropicE.id, "phase E reroute off the capped Anthropic developer");

  const issueAfterE = getIssue(issueE)!;
  assert.equal(issueAfterE.developerAgentId, emberE.id, "Anthropic cap must not exclude the uncapped Ember (Meta account) fallback");
  assert.equal(issueAfterE.reviewerAgentId, revE.id, "opposite assignment preserved");
  assert.equal(issueAfterE.status, "developing", "rerouted — no idle active status, no park");
  assert.equal(issueAfterE.infraAttempts, 0, "the cap exit spends no infra attempt");
  const itemsE = listWorkItemsForIssue(issueE);
  const continuationE = itemsE.find((i) => i.kind === "developer" && i.id !== itemsE[0]!.id)!;
  assert.equal(continuationE.round, 1, "continuation preserves the round");
  assert.equal(snapshotRuntime(continuationE.payloadJson), "claude_code");
  assert.equal(snapshotModel(continuationE.payloadJson), emberModel, "continuation runs on Ember Dev");
  const continuationEPayload = JSON.parse(continuationE.payloadJson!) as { retryReason?: string };
  assert.equal(continuationEPayload.retryReason, capRetryReason, "the NOT-117 retry framing rides the reroute");
  const deferredE = listWorkflowEventsForIssue(issueE).find((e) => e.type === "worker.deferred")!;
  assert.ok(deferredE, "cap evidence is on the timeline");
  const deferredEPayload = deferredE.payloadJson ? (JSON.parse(deferredE.payloadJson) as Record<string, unknown>) : {};
  assert.equal(deferredEPayload.until, capUntil, "absolute reset time recorded");
  assert.equal(deferredEPayload.reason, capReason);
  assert.equal(deferredEPayload.provider, "claude_code");
  cancelPending(issueE);

  // Phase F — Ember-capped developer: Meta-capped Ember candidates are
  // skipped (their cap lives under `claude_code_meta`, never `claude_code`);
  // the uncapped Anthropic Claude profile receives the role.
  clearRuntimeAvailability("claude_code");
  clearRuntimeAvailability("claude_code_meta");
  recordRuntimeAvailability({ runtime: "codex_local", unavailableUntil: capUntil, reason: "codex_local usage capped — phase F test" });
  recordRuntimeAvailability({ runtime: "cursor_local", unavailableUntil: capUntil, reason: "cursor_local usage capped — phase F test" });
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  const metaReason = "claude_code_meta usage capped — five_hour limit rejected (phase F test)";
  const devEmberF = createAgent({ name: "kkk-dev-ember-cap", runtime: "claude_code", deckId, defaultModel: emberModel });
  const emberCandidateF = createAgent({ name: "000-ember-candidate", runtime: "claude_code", deckId, defaultModel: emberModel });
  const claudeCandidateF = createAgent({ name: "001-claude-candidate", runtime: "claude_code", deckId });
  const revF = createAgent({ name: "lll-rev-f", runtime: "codex_local", deckId });
  registerEffectHandler("developer", async ({ workItem }) => {
    if (snapshotRuntime(workItem.payloadJson) === "claude_code" && snapshotModel(workItem.payloadJson) === emberModel) {
      // Phase F premise: the Anthropic account is uncapped. Stranded-reviewer
      // recovery from earlier phases can re-record an Anthropic cap (phase
      // C's reviewer handler) on an earlier tick of this phase's pump, so
      // re-assert the premise here, inside the capped session itself.
      clearRuntimeAvailability("claude_code");
      recordRuntimeAvailability({
        runtime: "claude_code_meta",
        unavailableUntil: capUntil,
        reason: metaReason,
        evidence: { test: true }});
      return {
        kind: "usage_capped",
        until: capUntil,
        reason: metaReason,
        resume: { retryReason: capRetryReason }} satisfies DeveloperOutcome;
    }
    return cleanHandoff;
  });
  const repoF = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-repo-f-"));
  const issueF = createIssue({
    title: "Ember cap reroutes to Claude Dev",
    description: "d",
    acceptanceCriteria: "ac",
    repo: repoF,
    baseBranch: "main",
    developerAgentId: devEmberF.id,
    reviewerAgentId: revF.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 1,
    source: "manual"}).id;
  assert.equal(startWorkflow(issueF).ok, true);
  await waitForDeveloperChange(issueF, devEmberF.id, "phase F reroute off the capped Ember developer");

  const issueAfterF = getIssue(issueF)!;
  assert.equal(issueAfterF.developerAgentId, claudeCandidateF.id, "Meta-capped Ember candidates are skipped; uncapped Claude receives the role");
  assert.notEqual(issueAfterF.developerAgentId, emberCandidateF.id, "the capped Ember candidate never receives the continuation");
  assert.equal(issueAfterF.reviewerAgentId, revF.id, "opposite assignment preserved");
  assert.equal(issueAfterF.status, "developing", "rerouted — no idle active status, no park");
  assert.equal(issueAfterF.infraAttempts, 0, "the cap exit spends no infra attempt");
  const itemsF = listWorkItemsForIssue(issueF);
  const continuationF = itemsF.find((i) => i.kind === "developer" && i.id !== itemsF[0]!.id)!;
  assert.equal(continuationF.round, 1, "continuation preserves the round");
  assert.equal(snapshotRuntime(continuationF.payloadJson), "claude_code");
  assert.notEqual(snapshotModel(continuationF.payloadJson), emberModel, "continuation runs on Claude Dev (Anthropic account), not Ember");
  cancelPending(issueF);

  // Phase G — NOT-1454 supersedes the original phase-G expectation: the
  // only healthy uncapped alternative is the profile already assigned to
  // the opposite role. That profile is now excluded from fallback
  // candidates (a profile must never review its own work), so the
  // in-flight cap parks visibly instead of rerouting onto the reviewer.
  clearRuntimeAvailability("claude_code");
  clearRuntimeAvailability("claude_code_meta");
  clearRuntimeAvailability("cursor_local");
  recordRuntimeAvailability({ runtime: "claude_code_meta", unavailableUntil: capUntil, reason: "claude_code_meta usage capped — phase G test" });
  recordRuntimeAvailability({ runtime: "codex_local", unavailableUntil: capUntil, reason: "codex_local usage capped — phase G test" });
  // cursor_local deliberately uncapped: the dual-use reviewer profile is
  // the only alternative on an uncapped account (prior Cursor profiles sort
  // after it by name and must not win).
  const dualUseG = createAgent({ name: "000-dual-use-rev", runtime: "cursor_local", deckId });
  const devAnthropicG = createAgent({ name: "mmm-dev-anthropic-cap", runtime: "claude_code", deckId });
  setAdmissionHealthCheckerForTests(async (agent) =>
    agent.id === dualUseG.id || agent.id === devAnthropicG.id
      ? { ok: true }
      : { ok: false, reason: `developer unhealthy: ${agent.name} — phase G test gate` });
  registerEffectHandler("developer", async ({ workItem }) => {
    if (snapshotRuntime(workItem.payloadJson) === "claude_code") {
      recordRuntimeAvailability({
        runtime: "claude_code",
        unavailableUntil: capUntil,
        reason: capReason,
        evidence: { test: true }});
      return {
        kind: "usage_capped",
        until: capUntil,
        reason: capReason,
        resume: { retryReason: capRetryReason }} satisfies DeveloperOutcome;
    }
    return cleanHandoff;
  });
  const repoG = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-repo-g-"));
  const issueG = createIssue({
    title: "Opposite-assigned only fallback reroutes",
    description: "d",
    acceptanceCriteria: "ac",
    repo: repoG,
    baseBranch: "main",
    developerAgentId: devAnthropicG.id,
    reviewerAgentId: dualUseG.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 1,
    source: "manual"}).id;
  assert.equal(startWorkflow(issueG).ok, true);
  await waitForDeveloperChange(issueG, devAnthropicG.id, "phase G park behind the excluded opposite-assigned profile");

  const issueAfterG = getIssue(issueG)!;
  assert.equal(issueAfterG.developerAgentId, devAnthropicG.id, "opposite-assigned profile is excluded — never reroute onto the reviewer");
  assert.equal(issueAfterG.reviewerAgentId, dualUseG.id, "opposite assignment preserved unchanged");
  assert.equal(issueAfterG.status, "needs_human", "parked visibly — no idle active status, no reroute onto the reviewer");
  assert.equal(issueAfterG.infraAttempts, 0, "the cap exit spends no infra attempt");
  const itemsG = listWorkItemsForIssue(issueG);
  assert.ok(!itemsG.some((i) => i.status === "pending" || i.status === "leased"), "no continuation enqueued onto the reviewer — the cap parks visibly");
  assert.ok(!listWorkflowEventsForIssue(issueG).some((e) => e.type === "issue.reassigned"), "no issue.reassigned event is written for the excluded reviewer profile");
  cancelPending(issueG);

  // Phase H — the only fallback carries an active capacity_recheck row
  // (nonblocking: unknown probe past a stored reset, NOT-789). Dealer's
  // admission/worker-loop policy resolves availability through
  // resolveCapacityAvailability + availabilityBlocksRouting, under which a
  // recheck row never blocks routing — so the reroute must still land on
  // that profile instead of parking a viable continuation. (The old
  // activeRuntimeCap filter excluded every active row and parked here.)
  clearRuntimeAvailability("claude_code");
  clearRuntimeAvailability("claude_code_meta");
  clearRuntimeAvailability("cursor_local");
  recordRuntimeAvailability({ runtime: "codex_local", unavailableUntil: capUntil, reason: "codex_local usage capped — phase H test" });
  recordRuntimeAvailability({ runtime: "claude_code_meta", unavailableUntil: capUntil, reason: "claude_code_meta usage capped — phase H test" });
  recordRuntimeAvailability({
    runtime: "cursor_local",
    unavailableUntil: capUntil,
    reason: "cursor_local capacity unknown — re-checking shortly (phase H test)"});
  const devCappedH = createAgent({ name: "nnn-dev-anthropic-cap-recheck", runtime: "claude_code", deckId });
  const fallbackH = createAgent({ name: "000-aaa-recheck-fallback", runtime: "cursor_local", deckId });
  const revH = createAgent({ name: "ooo-rev-h", runtime: "claude_code", deckId });
  setAdmissionHealthCheckerForTests(async (agent) =>
    agent.id === devCappedH.id || agent.id === fallbackH.id
      ? { ok: true }
      : { ok: false, reason: `developer unhealthy: ${agent.name} — phase H test gate` });
  registerEffectHandler("developer", async ({ workItem }) => {
    if (snapshotRuntime(workItem.payloadJson) === "claude_code" && snapshotModel(workItem.payloadJson) !== emberModel) {
      recordRuntimeAvailability({
        runtime: "claude_code",
        unavailableUntil: capUntil,
        reason: capReason,
        evidence: { test: true }});
      return {
        kind: "usage_capped",
        until: capUntil,
        reason: capReason,
        resume: { retryReason: capRetryReason }} satisfies DeveloperOutcome;
    }
    return cleanHandoff;
  });
  const repoH = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-repo-h-"));
  const issueH = createIssue({
    title: "Recheck-only fallback still reroutes",
    description: "d",
    acceptanceCriteria: "ac",
    repo: repoH,
    baseBranch: "main",
    developerAgentId: devCappedH.id,
    reviewerAgentId: revH.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 1,
    source: "manual"}).id;
  assert.equal(startWorkflow(issueH).ok, true);
  await waitForDeveloperChange(issueH, devCappedH.id, "phase H reroute onto the capacity_recheck fallback");

  const issueAfterH = getIssue(issueH)!;
  assert.equal(issueAfterH.developerAgentId, fallbackH.id, "a nonblocking capacity_recheck row must not exclude the only viable fallback");
  assert.equal(issueAfterH.reviewerAgentId, revH.id, "opposite assignment preserved");
  assert.notEqual(issueAfterH.status, "needs_human", "rerouted — no park while an eligible alternative exists");
  assert.equal(issueAfterH.infraAttempts, 0, "the cap exit spends no infra attempt");
  const itemsH = listWorkItemsForIssue(issueH);
  const continuationH = itemsH.find((i) => i.kind === "developer" && i.id !== itemsH[0]!.id)!;
  assert.equal(continuationH.round, 1, "continuation preserves the round");
  assert.equal(snapshotRuntime(continuationH.payloadJson), "cursor_local");
  const continuationHPayload = JSON.parse(continuationH.payloadJson!) as { retryReason?: string };
  assert.equal(continuationHPayload.retryReason, capRetryReason, "the NOT-117 retry framing rides the reroute");
  cancelPending(issueH);

  // Phase I — same shape, but the only healthy fallback's row is a VERIFIED
  // cap (blocking availability). The resolver policy must still skip it and
  // park visibly rather than reroute onto a capped profile.
  clearRuntimeAvailability("claude_code");
  clearRuntimeAvailability("claude_code_meta");
  clearRuntimeAvailability("cursor_local");
  recordRuntimeAvailability({ runtime: "codex_local", unavailableUntil: capUntil, reason: "codex_local usage capped — phase I test" });
  recordRuntimeAvailability({ runtime: "claude_code_meta", unavailableUntil: capUntil, reason: "claude_code_meta usage capped — phase I test" });
  recordRuntimeAvailability({ runtime: "cursor_local", unavailableUntil: capUntil, reason: "cursor_local usage capped — phase I test" });
  const devCappedI = createAgent({ name: "ppp-dev-anthropic-cap-verified", runtime: "claude_code", deckId });
  const fallbackI = createAgent({ name: "000-aaa-verified-fallback", runtime: "cursor_local", deckId });
  const revI = createAgent({ name: "qqq-rev-i", runtime: "claude_code", deckId });
  setAdmissionHealthCheckerForTests(async (agent) =>
    agent.id === devCappedI.id || agent.id === fallbackI.id
      ? { ok: true }
      : { ok: false, reason: `developer unhealthy: ${agent.name} — phase I test gate` });
  registerEffectHandler("developer", async ({ workItem }) => {
    if (snapshotRuntime(workItem.payloadJson) === "claude_code" && snapshotModel(workItem.payloadJson) !== emberModel) {
      recordRuntimeAvailability({
        runtime: "claude_code",
        unavailableUntil: capUntil,
        reason: capReason,
        evidence: { test: true }});
      return {
        kind: "usage_capped",
        until: capUntil,
        reason: capReason,
        resume: { retryReason: capRetryReason }} satisfies DeveloperOutcome;
    }
    return cleanHandoff;
  });
  const repoI = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-repo-i-"));
  const issueI = createIssue({
    title: "Verified-cap only fallback parks",
    description: "d",
    acceptanceCriteria: "ac",
    repo: repoI,
    baseBranch: "main",
    developerAgentId: devCappedI.id,
    reviewerAgentId: revI.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 1,
    source: "manual"}).id;
  assert.equal(startWorkflow(issueI).ok, true);
  await waitForDeveloperChange(issueI, devCappedI.id, "phase I park behind the verified-capped fallback");

  const issueAfterI = getIssue(issueI)!;
  assert.equal(issueAfterI.status, "needs_human", "verified-capped fallback is skipped — park visibly, never reroute onto it");
  assert.equal(issueAfterI.developerAgentId, devCappedI.id, "assignment is unchanged while parked");
  assert.equal(issueAfterI.reviewerAgentId, revI.id, "opposite assignment preserved");
  assert.match(issueAfterI.currentIntent ?? "", new RegExp(`^developer usage-capped until ${capUntil.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(issueAfterI.infraAttempts, 0, "the cap exit spends no infra attempt");
  const itemsI = listWorkItemsForIssue(issueI);
  assert.ok(!itemsI.some((i) => i.status === "pending" || i.status === "leased"), "exactly one continuation or a park — never a silent pending item");
  assert.deepEqual(capWaitForIssue(issueI), { kind: "usage_capped", until: capUntil, reason: capReason }, "the API exposes the wait while parked");
  const openI = listHumanActionsForIssue(issueI).filter((a) => a.status === "open");
  assert.equal(openI.length, 1);
  assert.match(openI[0]!.reason, /usage-capped until/);
  const parkPreviewI = openI[0]!.continuationPreviewJson
    ? (JSON.parse(openI[0]!.continuationPreviewJson) as {
        resumeRole?: string;
        developerPayload?: { retryReason?: string } } )
    : null;
  assert.equal(parkPreviewI?.resumeRole, "developer", "the park names the developer continuation");
  assert.equal(parkPreviewI?.developerPayload?.retryReason, capRetryReason, "committed-work retry context is persisted on the human action");
  setAdmissionHealthCheckerForTests(null);
});

test("pending item on capped runtime is not spawned before until (pre-spawn deferral)", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-repo2-"));
  const dev = createAgent({ name: "dev-cap2", runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099"});
  const rev = createAgent({ name: "rev-cap2", runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099"});
  const until = new Date(Date.now() + 300_000).toISOString();
  recordRuntimeAvailability({
    runtime: "claude_code",
    unavailableUntil: until,
    reason: "claude_code usage capped — test"});
  // NOT-1454: a claimed developer item on a capped runtime now tries the
  // NOT-1257 fallback first. Exhaust every other capacity account and gate
  // health to the capped developer alone, so no candidate qualifies and
  // the item defers exactly as before (spawn 0 below).
  for (const runtime of ["claude_code_meta", "codex_local", "cursor_local", "muse_code"] as const) {
    recordRuntimeAvailability({
      runtime,
      unavailableUntil: until,
      reason: `${runtime} usage capped — test`});
  }
  setAdmissionHealthCheckerForTests(async (agent) =>
    agent.id === dev.id
      ? { ok: true }
      : { ok: false, reason: `developer unhealthy: ${agent.name} — NOT-1454 pre-spawn deferral gate` });

  let spawnCalls = 0;
  registerEffectHandler("developer", async () => {
    spawnCalls++;
    return { kind: "no_pr" };
  });

  const issueId = createIssue({
    title: "Pre-spawn cap",
    description: "d",
    acceptanceCriteria: "ac",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 3,
    source: "manual"}).id;

  startWorkflow(issueId);
  await pump(3);

  assert.equal(spawnCalls, 0);
  const item = listWorkItemsForIssue(issueId)[0]!;
  assert.equal(item.status, "pending");
  assert.equal(item.attemptCount, 0);
  assert.ok(Date.parse(item.availableAt) > Date.now());
  assert.ok(listWorkflowEventsForIssue(issueId).some((e) => e.type === "worker.deferred"));
});

test("in-flight cap with no fallback parks immediately instead of deferring to the ceiling (NOT-1257)", async () => {
  const capUntil = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
  // Exhaust every other runtime so no fallback profile can continue the role.
  // Round 4: include the Meta capacity account — Ember profiles from the
  // reroute test above share this test's database and are legitimate
  // fallbacks unless their account is capped too.
  recordRuntimeAvailability({ runtime: "codex_local", unavailableUntil: capUntil, reason: "codex_local usage capped — test" });
  recordRuntimeAvailability({ runtime: "cursor_local", unavailableUntil: capUntil, reason: "cursor_local usage capped — test" });
  recordRuntimeAvailability({ runtime: "claude_code_meta", unavailableUntil: capUntil, reason: "claude_code_meta usage capped — test" });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-ceiling-"));
  const dev = createAgent({ name: "dev-ceiling", runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099"});
  const rev = createAgent({ name: "rev-ceiling", runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099"});
  const issueId = createIssue({
    title: "Ceiling test",
    description: "d",
    acceptanceCriteria: "ac",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 3,
    source: "manual"}).id;

  registerEffectHandler("developer", async () => {
    recordRuntimeAvailability({
      runtime: "claude_code",
      unavailableUntil: capUntil,
      reason: "claude_code usage capped — five_hour limit rejected"});
    return {
      kind: "usage_capped",
      until: capUntil,
      reason: "claude_code usage capped — five_hour limit rejected"} satisfies DeveloperOutcome;
  });

  const started = startWorkflow(issueId);
  assert.equal(started.ok, true);

  await pump(1); // first cap observation — parks now, no ceiling wait

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human");
  assert.equal(issue.infraAttempts, 0);
  const escalation = listHumanActionsForIssue(issueId).find((a) => a.status === "open");
  assert.equal(escalation?.actionType, "policy_escalation");

  const items = listWorkItemsForIssue(issueId);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.status, "done", "the park finishes the capped item rather than deferring it");

  const events = listWorkflowEventsForIssue(issueId);
  assert.equal(events.filter((e) => e.type === "worker.deferred").length, 1, "exactly one deferred record");
});

test("in-flight cap never automatically falls back to Muse Dev — it parks visibly (NOT-1466)", async () => {
  const capUntil = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
  // Exhaust every other account (Claude Code is capped by the handler below,
  // as in the ceiling test above); a healthy Muse Dev profile with a Deck is
  // the only remaining fallback candidate and must never be selected.
  recordRuntimeAvailability({ runtime: "codex_local", unavailableUntil: capUntil, reason: "codex_local usage capped — test" });
  recordRuntimeAvailability({ runtime: "cursor_local", unavailableUntil: capUntil, reason: "cursor_local usage capped — test" });
  recordRuntimeAvailability({ runtime: "claude_code_meta", unavailableUntil: capUntil, reason: "claude_code_meta usage capped — test" });
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-muse-"));
  const dev = createAgent({ name: "dev-not1466", runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099"});
  const rev = createAgent({ name: "rev-not1466", runtime: "claude_code", deckId: "00000000-0000-4000-a000-000000000099"});
  const museDev = createAgent({ name: "zzz-muse-dev-not1466", runtime: "muse_code", deckId: "00000000-0000-4000-a000-000000000099"});
  const issueId = createIssue({
    title: "Cap muse fallback",
    description: "d",
    acceptanceCriteria: "ac",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 3,
    source: "manual"}).id;

  registerEffectHandler("developer", async () => {
    recordRuntimeAvailability({
      runtime: "claude_code",
      unavailableUntil: capUntil,
      reason: "claude_code usage capped — five_hour limit rejected"});
    return {
      kind: "usage_capped",
      until: capUntil,
      reason: "claude_code usage capped — five_hour limit rejected"} satisfies DeveloperOutcome;
  });

  const started = startWorkflow(issueId);
  assert.equal(started.ok, true);

  await pump(1); // first cap observation — parks now, never onto Muse Dev

  const issue = getIssue(issueId)!;
  assert.equal(issue.status, "needs_human", "no idle active status behind a cap wait");
  assert.equal(issue.currentOwner, "human");
  assert.match(issue.currentIntent ?? "", new RegExp(`^developer usage-capped until ${capUntil.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(issue.infraAttempts, 0);
  assert.equal(issue.developerAgentId, dev.id, "developer is not reassigned to Muse Dev");
  assert.notEqual(issue.developerAgentId, museDev.id);
  const escalation = listHumanActionsForIssue(issueId).find((a) => a.status === "open");
  assert.equal(escalation?.actionType, "policy_escalation");

  const items = listWorkItemsForIssue(issueId);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.status, "done", "the park finishes the capped item rather than deferring it");
  assert.deepEqual(capWaitForIssue(issueId), { kind: "usage_capped", until: capUntil, reason: "claude_code usage capped — five_hour limit rejected" }, "the API exposes the wait while parked");

  const events = listWorkflowEventsForIssue(issueId);
  assert.equal(events.filter((e) => e.type === "worker.deferred").length, 1, "exactly one deferred record");
  assert.equal(events.filter((e) => e.type === "issue.reassigned").length, 0, "no reassignment to Muse Dev");
});

test("fixture log records runtime_availability with resetsAt", () => {
  const cap = recordUsageCapFromLog(fixturePath, "claude_code", Date.parse("2026-01-01T00:00:00.000Z"));
  assert.ok(cap);
  assert.equal(cap!.unavailableUntil, new Date(1784283600 * 1000).toISOString());
});

// NOT-1780: an operator hold stacks on a cap park without disturbing it —
// the cap evidence, the open policy_escalation and the agent assignments
// survive, and the existing action Resume is the one release that clears
// the hold and queues exactly one continuation.
test("operator park over a cap wait preserves the cap park; action resume releases both holds once", async () => {
  const { parkIssueWithReason, resumeParkedIssue } = await import("./commands.js");
  const capUntil = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
  recordRuntimeAvailability({ runtime: "codex_local", unavailableUntil: capUntil, reason: "codex_local usage capped — test" });
  recordRuntimeAvailability({ runtime: "cursor_local", unavailableUntil: capUntil, reason: "cursor_local usage capped — test" });
  recordRuntimeAvailability({ runtime: "claude_code_meta", unavailableUntil: capUntil, reason: "claude_code_meta usage capped — test" });
  setAdmissionHealthCheckerForTests(async () => ({ ok: true }));
  const deckId = "00000000-0000-4000-a000-000000000099";
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-cap-park-"));
  const dev = createAgent({ name: "dev-cap-park", runtime: "claude_code", deckId });
  const rev = createAgent({ name: "rev-cap-park", runtime: "claude_code", deckId });
  const issueId = createIssue({
    title: "Cap park then operator park",
    description: "d",
    acceptanceCriteria: "ac",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts: 3,
    source: "manual",
  }).id;

  registerEffectHandler("developer", async () => {
    recordRuntimeAvailability({
      runtime: "claude_code",
      unavailableUntil: capUntil,
      reason: "claude_code usage capped — five_hour limit rejected",
    });
    return {
      kind: "usage_capped",
      until: capUntil,
      reason: "claude_code usage capped — five_hour limit rejected",
      resume: { retryReason: "continue preserved branch after cap" },
    } satisfies DeveloperOutcome;
  });

  assert.equal(startWorkflow(issueId).ok, true);
  await pump(1);

  // The NOT-358 cap park: needs_human, one open policy_escalation, capWait read.
  assert.equal(getIssue(issueId)!.status, "needs_human");
  assert.deepEqual(capWaitForIssue(issueId), {
    kind: "usage_capped",
    until: capUntil,
    reason: "claude_code usage capped — five_hour limit rejected",
  });
  const action = listHumanActionsForIssue(issueId).find((a) => a.status === "open")!;
  assert.equal(action.actionType, "policy_escalation");

  // Operator park stacks on top: reason persisted, cap park untouched.
  const parked = parkIssueWithReason(issueId, "Waiting for upstream fix", "operator");
  assert.equal(parked.ok, true);
  assert.equal(getIssue(issueId)!.operatorPauseReason, "Waiting for upstream fix");
  assert.equal(getIssue(issueId)!.status, "needs_human", "status unchanged by the operator hold");
  assert.deepEqual(capWaitForIssue(issueId), {
    kind: "usage_capped",
    until: capUntil,
    reason: "claude_code usage capped — five_hour limit rejected",
  });
  assert.equal(
    listHumanActionsForIssue(issueId).find((a) => a.id === action.id)?.status,
    "open",
    "the cap-park action is preserved"
  );
  const pendingWhilePaused = listWorkItemsForIssue(issueId).filter((w) => w.status === "pending").length;

  // The existing action Resume clears the operator hold and continues the
  // cap park's saved step exactly once, retry framing intact.
  const resolved = resolveHumanActionAndAdvance(action.id, "operator", "resume");
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.equal(getIssue(issueId)!.operatorPauseReason ?? null, null, "hold cleared by action resume");
  assert.equal(getIssue(issueId)!.status, "developing");
  const pending = listWorkItemsForIssue(issueId).filter((w) => w.status === "pending");
  assert.equal(pending.length, pendingWhilePaused + 1, "exactly one continuation queued");
  const payload = JSON.parse(pending[pending.length - 1]!.payloadJson!) as { retryReason?: string };
  assert.equal(payload.retryReason, "continue preserved branch after cap");

  // A second operator resume is a no-op: no second clear event, no new item.
  const again = resumeParkedIssue(issueId, "operator");
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.clearedReason, null);
  assert.equal(
    listWorkflowEventsForIssue(issueId).filter((e) => e.type === "issue.operator_resumed").length,
    1
  );
});
