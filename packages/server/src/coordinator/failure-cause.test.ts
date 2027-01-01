// packages/server/src/coordinator/failure-cause.test.ts
//
// NOT-171: table-driven classifier coverage. Every taxonomy code has a positive
// fixture and a near-miss fixture that must remain unknown, plus ordering,
// domain, recovery, and raw-evidence rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FailureCauseCode } from "@agent-dealer/shared";
import {
  backfillCausesForSession,
  classifyAttemptFailure,
  museStallFromMetadata,
  orderAttemptCauses,
  type AttemptFailureInput,
} from "./failure-cause.js";
import { PRESUMED_DEAD_REASON, outcomeShouldRecordError } from "./failure-reason.js";
import { routeDeveloperOutcome } from "./routing.js";

function writeLog(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-failure-cause-"));
  const logPath = path.join(dir, "session.ndjson");
  fs.writeFileSync(logPath, body);
  return logPath;
}

const CURSOR_LOGGED_OUT_STDERR = `Authentication required. Set CURSOR_API_KEY environment variable or run \`cursor-agent login\`.`;

const primary = (causes: ReturnType<typeof classifyAttemptFailure>) =>
  causes.find((c) => c.primary)!;

test("taxonomy fixtures: each code classifies, each near-miss stays unknown", () => {
  const providerLog = () =>
    writeLog(
      `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } })}\n` +
        `\n--- stderr ---\nError: 429 rate limit exceeded, try again later\n`
    );
  const authLog = () =>
    writeLog(
      `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } })}\n` +
        `\n--- stderr ---\n${CURSOR_LOGGED_OUT_STDERR}\n`
    );

  const cases: Array<{
    code: FailureCauseCode;
    positive: AttemptFailureInput;
    nearMiss: AttemptFailureInput;
  }> = [
    {
      code: "authentication_configuration",
      positive: { outcomeKind: "session_failed", logPath: authLog(), runtime: "cursor_local" },
      // Transcript prose quoting auth output is not failure evidence (NOT-133).
      nearMiss: {
        outcomeKind: "session_failed",
        logPath: writeLog(
          `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: CURSOR_LOGGED_OUT_STDERR }] } })}\n` +
            `${JSON.stringify({ type: "result", is_error: false, result: "done" })}\n`
        ),
        runtime: "cursor_local",
      },
    },
    {
      code: "provider_capacity_rate_limit",
      positive: { outcomeKind: "session_failed", logPath: providerLog() },
      // A budget limit is not provider capacity.
      nearMiss: {
        outcomeKind: "session_failed",
        routeReason: "Developer session failed or crashed. (infra-attempt limit reached).",
      },
    },
    {
      code: "agent_cli_crash",
      positive: { outcomeKind: "session_failed", exitCode: 1 },
      nearMiss: { outcomeKind: "session_failed", exitCode: null },
    },
    {
      code: "tool_test_timeout",
      positive: { outcomeKind: "timed_out", toolInFlight: true },
      // Ambiguous timeout stays unknown — never promoted.
      nearMiss: { outcomeKind: "timed_out" },
    },
    {
      code: "coordinator_crash",
      positive: {
        outcomeKind: "session_failed",
        outcomeReason: PRESUMED_DEAD_REASON,
        recovery: "rerun",
      },
      // Looks like a recovery reason but is not the recorded marker.
      nearMiss: { outcomeKind: "session_failed", outcomeReason: "worker process presumed dead" },
    },
    {
      code: "validation_failure",
      positive: { outcomeKind: "checks_failed", outcomeReason: "Developer's PR checks failed." },
      // A checks-poll timeout is a timeout, not a validation verdict.
      nearMiss: { outcomeKind: "timed_out", outcomeReason: "waiting on checks timed out" },
    },
    {
      code: "publish_git_failure",
      positive: {
        outcomeKind: "adapter_failure",
        outcomeReason: "Git/GitHub verification failed: push rejected (non-fast-forward)",
      },
      // Mentioning a PR is not a publish failure.
      nearMiss: { outcomeKind: "no_pr", outcomeReason: "Developer session produced no PR." },
    },
    {
      code: "agent_deck_unavailable",
      positive: { outcomeKind: "deck_failure", outcomeReason: "Agent Deck is unreachable — fetch failed" },
      // A Deck mention inside transcript prose is not Deck evidence.
      nearMiss: {
        outcomeKind: "session_failed",
        logPath: writeLog(
          `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Agent Deck docs say to retry" }] } })}\n` +
            `${JSON.stringify({ type: "result", is_error: false, result: "done" })}\n`
        ),
      },
    },
    {
      code: "host_sleep_liveness",
      positive: {
        outcomeKind: "session_failed",
        outcomeReason: PRESUMED_DEAD_REASON,
        recovery: "rerun",
        hostSuspended: true,
      },
      // Sleep words without any failure linkage are not a liveness verdict.
      nearMiss: { outcomeKind: "session_failed", outcomeReason: "host clock jumped 300s during poll" },
    },
    {
      code: "push_hook_refused",
      positive: {
        outcomeKind: "push_hook_refused",
        outcomeReason: "Pre-push hook refused the push: push-guard: secret detected in HEAD; push rejected.",
      },
      // A timeout is not a hook verdict.
      nearMiss: { outcomeKind: "timed_out", outcomeReason: "Developer session timed out." },
    },
    {
      code: "unknown",
      positive: {},
      nearMiss: { outcomeKind: "timed_out", outcomeReason: "Developer session timed out." },
    },
  ];

  for (const { code, positive, nearMiss } of cases) {
    const got = primary(classifyAttemptFailure({ ...positive, sessionId: `s-${code}` }));
    assert.equal(got.code, code, `positive fixture for ${code}`);
    assert.equal(got.primary, true);
    const miss = classifyAttemptFailure({ ...nearMiss, sessionId: `n-${code}` });
    for (const c of miss) {
      assert.equal(c.code, "unknown", `near-miss for ${code} must remain unknown (got ${c.code})`);
    }
  }
});

test("worker-auth prose inside a transcript never becomes an auth failure", () => {
  const logPath = writeLog(
    `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `saw 401 Unauthorized from api.example.com, not logged in?` }] } })}\n` +
      `${JSON.stringify({ type: "result", is_error: true, result: "exit 1" })}\n`
  );
  const causes = classifyAttemptFailure({ outcomeKind: "session_failed", logPath });
  assert.ok(causes.every((c) => c.code !== "authentication_configuration"));
});

test("the same auth prose in a terminal error result IS an auth failure", () => {
  const logPath = writeLog(
    `${JSON.stringify({ type: "result", is_error: true, result: CURSOR_LOGGED_OUT_STDERR })}\n`
  );
  assert.equal(primary(classifyAttemptFailure({ outcomeKind: "session_failed", logPath })).code,
    "authentication_configuration");
});

test("provider error followed by validation/publish fallout keeps provider primary", () => {
  const providerLog = writeLog(`\n--- stderr ---\nError: 429 rate limit exceeded\n`);
  const earlier = classifyAttemptFailure({
    outcomeKind: "session_failed",
    logPath: providerLog,
    occurredAt: "2026-09-20T10:00:00.000Z",
    eventCursor: 5,
    sessionId: "s-1",
  });
  const later = classifyAttemptFailure({
    outcomeKind: "checks_failed",
    outcomeReason: "Developer's PR checks failed.",
    occurredAt: "2026-09-20T10:05:00.000Z",
    eventCursor: 9,
    sessionId: "s-1",
  });
  const ordered = orderAttemptCauses([...later, ...earlier]);
  assert.equal(ordered[0]!.code, "provider_capacity_rate_limit");
  assert.equal(ordered[0]!.primary, true);
  assert.equal(ordered[1]!.code, "validation_failure");
  assert.equal(ordered[1]!.primary, false);
});

test("one observation records both the crash and its validation consequence", () => {
  const authLog = writeLog(`\n--- stderr ---\n${CURSOR_LOGGED_OUT_STDERR}\n`);
  const causes = classifyAttemptFailure({
    outcomeKind: "checks_failed",
    outcomeReason: "Developer's PR checks failed.",
    logPath: authLog,
    runtime: "cursor_local",
    sessionId: "s-1",
  });
  assert.equal(causes[0]!.code, "authentication_configuration");
  assert.equal(causes[0]!.primary, true);
  assert.equal(causes[1]!.code, "validation_failure");
  assert.equal(causes[1]!.primary, false);
});

test("task and infrastructure failures are distinguishable", () => {
  const task = primary(classifyAttemptFailure({ outcomeKind: "checks_failed" }));
  assert.equal(task.code, "validation_failure");
  assert.equal(task.domain, "task");
  const infra = primary(
    classifyAttemptFailure({ outcomeKind: "session_failed", exitCode: 1 })
  );
  assert.equal(infra.code, "agent_cli_crash");
  assert.equal(infra.domain, "infrastructure");
  const ambiguous = classifyAttemptFailure({ outcomeKind: "timed_out" });
  assert.equal(ambiguous.length, 1);
  assert.equal(ambiguous[0]!.code, "unknown");
  assert.equal(ambiguous[0]!.domain, "unknown");
});

test("ordering uses durable cursors, not insertion order", () => {
  const late = {
    code: "publish_git_failure" as const,
    domain: "infrastructure" as const,
    primary: false,
    confidence: "high" as const,
    evidenceSource: "outcome_kind" as const,
    occurredAt: "2026-09-20T10:05:00.000Z",
    eventCursor: 9,
    rawReason: "push failed",
    sessionId: "s-1",
    logPath: null,
    eventId: "e-9",
    eventType: "worker.failed",
    quality: "exact" as const,
  };
  const early = { ...late, code: "provider_capacity_rate_limit" as const, eventCursor: 5, eventId: "e-5" };
  const ordered = orderAttemptCauses([late, early]);
  assert.equal(ordered[0]!.code, "provider_capacity_rate_limit");
  assert.equal(ordered[0]!.primary, true);
  assert.equal(ordered[1]!.primary, false);
});

test("recovery, deck, unknown, and incomplete-metadata cases", () => {
  const reclaim = primary(
    classifyAttemptFailure({
      outcomeKind: "session_failed",
      outcomeReason: `${PRESUMED_DEAD_REASON} — nothing on the branch to publish, re-running the developer`,
      recovery: "rerun",
    })
  );
  assert.equal(reclaim.code, "coordinator_crash");
  assert.equal(reclaim.domain, "infrastructure");

  const sleep = primary(
    classifyAttemptFailure({
      outcomeKind: "session_failed",
      outcomeReason: PRESUMED_DEAD_REASON,
      recovery: "rerun",
      hostSuspended: true,
    })
  );
  assert.equal(sleep.code, "host_sleep_liveness");
  assert.equal(sleep.confidence, "high");

  const deck = primary(
    classifyAttemptFailure({ outcomeKind: "deck_failure", outcomeReason: "Agent Deck preflight failed: boom" })
  );
  assert.equal(deck.code, "agent_deck_unavailable");

  const empty = classifyAttemptFailure({});
  assert.equal(empty.length, 1);
  assert.equal(empty[0]!.code, "unknown");
  assert.equal(empty[0]!.domain, "unknown");
  assert.equal(empty[0]!.confidence, "low");
  assert.equal(empty[0]!.primary, true);
  assert.equal(empty[0]!.rawReason, "no failure evidence recorded");
});

test("recovery flag alone without the presumed-dead marker classifies no reclaim", () => {
  // Publish-only observed failures pass recovery: null today, but even a stale
  // "republish" flag must not invent a coordinator_crash primary: the real
  // publish cause stays primary and no recovery consequence is recorded.
  const publishLog = writeLog(`\n--- stderr ---\nError: 429 rate limit exceeded\n`);
  const causes = classifyAttemptFailure({
    outcomeKind: "publish_failed",
    outcomeReason: "Review publication to GitHub failed: push rejected",
    logPath: publishLog,
    recovery: "republish",
    sessionId: "s-publish-only",
  });
  assert.equal(primary(causes).code, "provider_capacity_rate_limit");
  assert.ok(causes.every((c) => c.code !== "coordinator_crash"));
  assert.ok(causes.every((c) => c.code !== "host_sleep_liveness"));

  const bareFlag = classifyAttemptFailure({
    outcomeKind: "publish_failed",
    outcomeReason: "Review publication to GitHub failed: push rejected",
    recovery: "republish",
    sessionId: "s-bare-flag",
  });
  assert.equal(primary(bareFlag).code, "publish_git_failure");
  assert.ok(bareFlag.every((c) => c.code !== "coordinator_crash"));
});

test("reclaimed session with provider/auth log evidence keeps it primary", () => {
  const providerLog = writeLog(`\n--- stderr ---\nError: 429 rate limit exceeded, try again later\n`);
  const reclaimed = classifyAttemptFailure({
    outcomeKind: "session_failed",
    outcomeReason: `${PRESUMED_DEAD_REASON} — re-running the developer`,
    recovery: "rerun",
    logPath: providerLog,
    sessionId: "s-reclaim-429",
  });
  assert.equal(reclaimed[0]!.code, "provider_capacity_rate_limit");
  assert.equal(reclaimed[0]!.primary, true);
  const crash = reclaimed.find((c) => c.code === "coordinator_crash")!;
  assert.ok(crash, "recovery failure recorded as a consequence");
  assert.equal(crash.primary, false);

  const authLog = writeLog(`\n--- stderr ---\n${CURSOR_LOGGED_OUT_STDERR}\n`);
  const reclaimedAuth = classifyAttemptFailure({
    outcomeKind: "session_failed",
    outcomeReason: PRESUMED_DEAD_REASON,
    recovery: "rerun",
    logPath: authLog,
    runtime: "cursor_local",
    sessionId: "s-reclaim-auth",
  });
  assert.equal(reclaimedAuth[0]!.code, "authentication_configuration");
  assert.equal(reclaimedAuth[0]!.primary, true);
  assert.equal(
    reclaimedAuth.find((c) => c.code === "coordinator_crash")?.primary,
    false
  );
});

// NOT-307: an idle-watchdog kill classifies as muse_no_progress (infrastructure,
// high confidence) instead of unknown — with the idle minutes and last tool name
// in the raw reason — even when a tool was in flight (a hung tool is still a stall).
test("idle-watchdog kill classifies as muse_no_progress, not unknown", () => {
  const idle = primary(
    classifyAttemptFailure({
      outcomeKind: "timed_out",
      outcomeReason:
        "Developer session made no progress for 20 minutes. (last tool: npm_test) Killed on the idle timeout.",
      timedOut: true,
      idleTimedOut: true,
      idleForMs: 20 * 60_000,
      lastToolName: "npm_test",
    })
  );
  assert.equal(idle.code, "muse_no_progress");
  assert.equal(idle.domain, "infrastructure");
  assert.equal(idle.confidence, "high");
  assert.match(idle.rawReason, /20 minutes/);
  assert.match(idle.rawReason, /npm_test/);
});

test("idle kill beats the tool_test_timeout guess and the unknown fallback", () => {
  // A hung test in flight plus an idle kill: still the stall, not the tool timeout.
  const hungTool = primary(
    classifyAttemptFailure({
      outcomeKind: "timed_out",
      outcomeReason: "vitest run timed out after 30000ms",
      timedOut: true,
      toolInFlight: true,
      idleTimedOut: true,
      idleForMs: 21 * 60_000,
      lastToolName: "vitest",
    })
  );
  assert.equal(hungTool.code, "muse_no_progress");

  // A bare timed_out with no idle evidence still classifies as before (unknown here).
  const plain = primary(classifyAttemptFailure({ outcomeKind: "timed_out", timedOut: true }));
  assert.equal(plain.code, "unknown");
});

test("idle kill composes the reason when the recorded text lacks minutes and tool", () => {
  const composed = primary(
    classifyAttemptFailure({
      outcomeKind: "timed_out",
      outcomeReason: "Developer session timed out.",
      timedOut: true,
      idleTimedOut: true,
      idleForMs: 22 * 60_000,
      lastToolName: null,
    })
  );
  assert.equal(composed.code, "muse_no_progress");
  assert.match(composed.rawReason, /22 minutes/);
  assert.match(composed.rawReason, /last tool: none/);
  assert.match(composed.rawReason, /Developer session timed out\./);
});

// NOT-307: stall evidence round-trips through worker_sessions.metadata_json —
// the record/backfill paths read the same five fields the developer effect wrote.
test("museStallFromMetadata reads idle evidence, and ignores anything else", () => {
  const at = Date.parse("2026-10-01T19:40:00.000Z");
  const stall = museStallFromMetadata(
    JSON.stringify({
      lastActivityAt: "2026-10-01T19:20:00.000Z",
      toolCallCount: 24,
      lastToolName: "npm_test",
      firstOutputMs: 900,
      idleTimedOut: true,
    }),
    at
  );
  assert.equal(stall.idleTimedOut, true);
  assert.equal(stall.idleForMs, 20 * 60_000);
  assert.equal(stall.lastToolName, "npm_test");

  assert.deepEqual(museStallFromMetadata(null, at).idleTimedOut, false);
  assert.deepEqual(museStallFromMetadata("not-json{", at).idleTimedOut, false);
  assert.deepEqual(
    museStallFromMetadata(JSON.stringify({ idleTimedOut: false }), at).idleTimedOut,
    false,
    "a clean session's metadata is not idle evidence"
  );
  assert.deepEqual(
    museStallFromMetadata(JSON.stringify({ idleTimedOut: true }), null).idleForMs,
    null,
    "no kill time means no measured silence"
  );
});

test("backfill over an idle-kill row classifies muse_no_progress", () => {
  const causes = backfillCausesForSession(
    {
      id: "s-idle-backfill",
      errorJson: JSON.stringify({
        reason:
          "Developer session made no progress for 20 minutes. (last tool: npm_test) Killed on the idle timeout.",
      }),
      logPath: null,
      runtime: "muse_code",
      exitCode: 124,
      completedAt: "2026-10-01T19:40:00.000Z",
      updatedAt: "2026-10-01T19:40:00.000Z",
      metadataJson: JSON.stringify({
        lastActivityAt: "2026-10-01T19:20:00.000Z",
        toolCallCount: 24,
        lastToolName: "npm_test",
        firstOutputMs: 900,
        idleTimedOut: true,
      }),
    },
    { outcomeKind: "timed_out" }
  );
  const found = primary(causes);
  assert.equal(found.code, "muse_no_progress");
  assert.equal(found.quality, "inferred");
  assert.match(found.rawReason, /20 minutes/);
});

test("usage-capped and tool-timeout evidence map to capacity/task", () => {
  const capped = primary(
    classifyAttemptFailure({ outcomeKind: "usage_capped", outcomeReason: "claude_code usage capped — plan limit rejected" })
  );
  assert.equal(capped.code, "provider_capacity_rate_limit");
  assert.equal(capped.domain, "infrastructure");

  const toolTimeout = primary(
    classifyAttemptFailure({
      outcomeKind: "timed_out",
      outcomeReason: "vitest run timed out after 30000ms",
    })
  );
  assert.equal(toolTimeout.code, "tool_test_timeout");
  assert.equal(toolTimeout.domain, "task");
});

// ---------------------------------------------------------------- NOT-917: sandbox blocker

/** Synthetic replay of the NOT-914 Codex `exec --json -s workspace-write` run: the
 * sandbox denied the fetch and the shared ORIG_HEAD.lock write, the unattended
 * escalation was rejected, and Codex still exited 0 with no diff and no PR. */
function codexSandboxReplayLog(opts: { proseOnly?: boolean } = {}): string {
  const ev = (o: unknown) => JSON.stringify(o);
  const commands = opts.proseOnly
    ? []
    : [
        ev({
          type: "item.completed",
          item: {
            id: "item_4",
            type: "command_execution",
            command: "bash -lc 'git fetch origin main'",
            aggregated_output: "fatal: unable to access 'https://github.com/not-so-fat/agent-dealer/': Could not resolve host: github.com\n",
            exit_code: 128,
            status: "failed",
          },
        }),
        ev({
          type: "item.completed",
          item: {
            id: "item_5",
            type: "command_execution",
            command: "bash -lc 'git merge --ff-only origin/main'",
            aggregated_output: "fatal: Unable to create '/home/agent/clone/.git/ORIG_HEAD.lock': Read-only file system\n",
            exit_code: 128,
            status: "failed",
          },
        }),
        ev({
          type: "item.completed",
          item: {
            id: "item_6",
            type: "command_execution",
            command: "bash -lc 'git merge --ff-only origin/main'",
            aggregated_output: "exec command rejected by user",
            exit_code: null,
            status: "declined",
          },
        }),
      ];
  return writeLog(
    [
      ev({ type: "thread.started", thread_id: "0199a213-81c0-7800-8aa1-bbab2a035a53" }),
      ev({ type: "turn.started" }),
      // Successful command output naming a denial is never evidence.
      ev({
        type: "item.completed",
        item: { id: "item_2", type: "command_execution", command: "bash -lc 'cat notes.md'", aggregated_output: "Permission denied is a common git error\n", exit_code: 0, status: "completed" },
      }),
      ...commands,
      ev({
        type: "item.completed",
        item: {
          id: "item_7",
          type: "agent_message",
          text: "The checkout lacks PR #185. git fetch failed: Could not resolve host, and elevation was rejected, so I stopped without changes.",
        },
      }),
      ev({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
    ].join("\n") + "\n\n--- stderr ---\nReading prompt from stdin...\n"
  );
}

test("NOT-917: a completed Codex run with rejected elevation, exit 0, no diff and no PR is a sandbox blocker, not agent_cli_crash", () => {
  const causes = classifyAttemptFailure({
    outcomeKind: "no_pr",
    runtime: "codex_local",
    exitCode: 0,
    logPath: codexSandboxReplayLog(),
  });
  const p = primary(causes);
  assert.equal(p.code, "sandbox_blocker");
  assert.equal(p.domain, "infrastructure");
  assert.equal(p.confidence, "high");
  assert.equal(p.evidenceSource, "spawn_log");
  assert.match(p.rawReason, /elevation was rejected/);
  assert.match(p.rawReason, /Could not resolve host: github\.com/);
  assert.match(p.rawReason, /ORIG_HEAD\.lock': Read-only file system/);
  assert.ok(!causes.some((c) => c.code === "agent_cli_crash"), "no generic crash fallback alongside the blocker");
});

test("NOT-917: worker prose about denials is not evidence, a genuine crash stays agent_cli_crash, and a successful diff stays successful", () => {
  // Only the agent message (and a successful cat) mention denials: the pre-existing
  // low-confidence fallback is unchanged.
  const prose = primary(
    classifyAttemptFailure({ outcomeKind: "no_pr", runtime: "codex_local", exitCode: 0, logPath: codexSandboxReplayLog({ proseOnly: true }) })
  );
  assert.equal(prose.code, "agent_cli_crash");
  assert.equal(prose.confidence, "low");

  // Same denials, but the CLI itself crashed: the crash keeps its classification.
  const crash = classifyAttemptFailure({ outcomeKind: "no_pr", runtime: "codex_local", exitCode: 1, logPath: codexSandboxReplayLog() });
  assert.equal(primary(crash).code, "agent_cli_crash");
  assert.ok(!crash.some((c) => c.code === "sandbox_blocker"));

  // A run that produced its diff/PR despite an earlier denial is a clean handoff: it is
  // routed to review, records no error, and is never read as a sandbox blocker.
  const handoff = {
    kind: "clean_handoff" as const,
    branch: "issue-917",
    headSha: "h",
    baseSha: "b",
    prNumber: 1,
    prUrl: "https://example.invalid/pr/1",
  };
  assert.equal(outcomeShouldRecordError(handoff), false);
  assert.equal(
    routeDeveloperOutcome(handoff, { currentRound: 1, maxReviewRounds: 3, infraAttempts: 0, maxInfraAttempts: 3 }).next,
    "spawn_reviewer"
  );
  const success = classifyAttemptFailure({ outcomeKind: "clean_handoff", runtime: "codex_local", exitCode: 0, logPath: codexSandboxReplayLog() });
  assert.ok(!success.some((c) => c.code === "sandbox_blocker"));
});
