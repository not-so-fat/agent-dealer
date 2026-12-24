// packages/server/src/coordinator/deck-outage.integration.test.ts
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeveloperOutcome } from "./routing.js";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-deckout-int-"));
process.env.MAX_COORDINATOR_CONCURRENCY = "1";
process.env.COORDINATOR_HEARTBEAT_MS = "20";
process.env.COORDINATOR_FAIL_BACKOFF_MS = "0";
process.env.COORDINATOR_POLL_INTERVAL_MS = "50";

const { migrate, getDb } = await import("../db/index.js");
const { createAgent } = await import("../repository/agents.js");
const { createIssue, getIssue } = await import("../repository/issues.js");
const { listWorkflowEventsForIssue } = await import("../repository/workflow-events.js");
const { startWorkflow } = await import("./commands.js");
const { registerEffectHandler, resetEffectHandlers } = await import("./effect-registry.js");
const { runCoordinatorTick, drainCoordinator } = await import("./worker-loop.js");

before(() => migrate());
beforeEach(() => {
  // NOT-305: session-linked playbook_use_receipt artifacts reference worker_sessions,
  // so child rows (artifacts, usage_events) go before their parents.
  getDb().exec(`
    DELETE FROM review_publications;
    DELETE FROM artifacts;
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM findings;
    DELETE FROM usage_events;
    DELETE FROM worker_sessions;
    DELETE FROM workflow_instances;
    DELETE FROM issues;
    DELETE FROM runtime_availability;
  `);
});
after(() => resetEffectHandlers());

async function pump(max = 10): Promise<void> {
  for (let i = 0; i < max; i++) {
    await runCoordinatorTick();
    await drainCoordinator();
    await new Promise((r) => setTimeout(r, 30));
  }
}

function makeIssue(name: string, maxInfraAttempts = 3): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `dealer-deckout-${name}-`));
  const dev = createAgent({ name: `dev-${name}`, runtime: "codex_local", deckId: "00000000-0000-4000-a000-000000000099"});
  const rev = createAgent({ name: `rev-${name}`, runtime: "codex_local", deckId: "00000000-0000-4000-a000-000000000099"});
  return createIssue({
    title: `Deck outage ${name}`,
    description: "d",
    acceptanceCriteria: "ac",
    repo,
    baseBranch: "main",
    developerAgentId: dev.id,
    reviewerAgentId: rev.id,
    maxReviewRounds: 2,
    maxInfraAttempts,
    source: "manual"}).id;
}

test("a deck that is reachable but answers with an error still fails the attempt", async () => {
  const issueId = makeIssue("realerror", 1);

  registerEffectHandler("developer", async () => {
    return {
      kind: "deck_failure",
      reason: "preflight failed: get_playbook(pb-x) returned an error: missing"} satisfies DeveloperOutcome;
  });

  assert.equal(startWorkflow(issueId).ok, true);
  await pump();

  const issue = getIssue(issueId)!;
  assert.equal(issue.infraAttempts, 1, "a real deck error still spends the infra budget");
  assert.equal(issue.status, "needs_human");
  const events = listWorkflowEventsForIssue(issueId);
  assert.ok(events.some((e) => e.type === "worker.failed"));
  assert.equal(events.some((e) => e.type === "worker.deferred"), false);

  // NOT-171: the same classifier records an Agent Deck cause for the attempt.
  const { listFailureCausesForIssue } = await import("../repository/failure-causes.js");
  const causes = listFailureCausesForIssue(issueId);
  assert.ok(causes.length >= 1);
  assert.equal(causes.find((c) => c.primary)?.code, "agent_deck_unavailable");
});
