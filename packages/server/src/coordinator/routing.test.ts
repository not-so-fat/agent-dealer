// packages/server/src/coordinator/routing.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_AUTH_REMEDIATION,
  CODEX_AUTH_REMEDIATION,
  CURSOR_KEYCHAIN_REMEDIATION,
  MUSE_AUTH_REMEDIATION,
  runtimeAuthClassificationForLog,
  type Runtime,
} from "@agent-dealer/shared";
import {
  isReviewerDeckBootstrapFailureRoute,
  isReviewerNotReviewedRoute,
  routeDeveloperOutcome,
  routeReviewerOutcome,
  type DeveloperOutcome,
  type ReviewerOutcome,
  type RouteLimits,
} from "./routing.js";
import { MAX_CONSECUTIVE_AUTH_PARKS, type AuthFailureRouting } from "./runtime-auth-park.js";
import { deriveFrozenBlockersFromReviews, parseReviewerResult, type BlockingTraceContext, type ReviewerResult } from "./reviewer-result.js";
import { extractOperatorCriteria } from "./operator-criteria.js";
import { projectReviewerRoute } from "./projection.js";

const FIXTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../shared/src/fixtures/runtime-auth"
);

function fixtureText(name: string): string {
  return readFileSync(join(FIXTURE_DIR, name), "utf8");
}

/** NOT-114 keychain has no capture file — same reconstruction used by runtime-auth-health tests. */
const CURSOR_KEYCHAIN_STDERR = `Cursor couldn't save your login to the macOS keychain (errSecDuplicateItem, security exit code 45).
The keychain item is stuck. Delete it and sign in again:
  security delete-generic-password -s cursor-access-token -a cursor-user
  agent login
`;

function highConfAuthFromLog(
  runtime: Runtime,
  logText: string,
  opts: Partial<Omit<AuthFailureRouting, "confidence" | "runtime" | "remediation" | "rawCause">> & {
    remediation?: string;
  } = {}
): AuthFailureRouting {
  const classified = runtimeAuthClassificationForLog(logText, runtime);
  assert.ok(classified, `expected auth classification for ${runtime}`);
  assert.ok(classified.runtime, `expected attributed runtime for ${runtime}`);
  return {
    confidence: "high",
    runtime: classified.runtime,
    remediation: opts.remediation ?? classified.issue.message,
    rawCause: logText.trim().slice(0, 500),
    probeStillFailing: opts.probeStillFailing ?? true,
    consecutiveAuthParks: opts.consecutiveAuthParks ?? 0,
    authTransientRetrySpent: opts.authTransientRetrySpent ?? false,
  };
}

const REVIEW_ROUNDS_LEFT: RouteLimits = { currentRound: 1, maxReviewRounds: 3, infraAttempts: 0, maxInfraAttempts: 3 };
const REVIEW_AT_LIMIT: RouteLimits = { currentRound: 3, maxReviewRounds: 3, infraAttempts: 0, maxInfraAttempts: 3 };
// NOT-313: CI-repair budget fixtures — infra counters stay at 0/3 throughout so
// every CI test below also proves the infra budget is untouched, and vice versa.
const CI_BUDGET_LEFT: RouteLimits = { currentRound: 1, maxReviewRounds: 3, infraAttempts: 0, maxInfraAttempts: 3, ciAttempts: 1, maxCiAttempts: 3 };
const CI_AT_LIMIT: RouteLimits = { currentRound: 1, maxReviewRounds: 3, infraAttempts: 0, maxInfraAttempts: 3, ciAttempts: 3, maxCiAttempts: 3 };
const INFRA_ATTEMPTS_LEFT: RouteLimits = { currentRound: 1, maxReviewRounds: 3, infraAttempts: 1, maxInfraAttempts: 3 };
const INFRA_AT_LIMIT: RouteLimits = { currentRound: 1, maxReviewRounds: 3, infraAttempts: 3, maxInfraAttempts: 3 };
const PINNED_HEAD = "pinned-head-sha";

// --- Developer outcomes ---

test("clean handoff routes to spawn_reviewer", () => {
  const outcome: DeveloperOutcome = { kind: "clean_handoff", branch: "br", headSha: "h", baseSha: "b", prNumber: 1, prUrl: "u" };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, REVIEW_ROUNDS_LEFT), { next: "spawn_reviewer", headSha: "h" });
});

test("no PR with infra attempts remaining retries the developer without spending a review round", () => {
  const outcome: DeveloperOutcome = { kind: "no_pr" };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, REVIEW_AT_LIMIT), {
    next: "retry_developer",
    reason: "Developer session produced no PR.",
  });
});

test("no PR at the infra-attempt limit escalates, not attempts_exhausted (that stays pure to review rounds)", () => {
  const outcome: DeveloperOutcome = { kind: "no_pr" };
  const result = routeDeveloperOutcome(outcome, INFRA_AT_LIMIT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
});

test("session_failed with infra attempts remaining also just retries (same bucket as no_pr)", () => {
  const outcome: DeveloperOutcome = { kind: "session_failed" };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT), {
    next: "retry_developer",
    reason: "Developer session failed or crashed.",
  });
});

test("dirty worktree always escalates immediately — never retried, regardless of any budget", () => {
  const outcome: DeveloperOutcome = { kind: "dirty_worktree" };
  const result = routeDeveloperOutcome(outcome, REVIEW_ROUNDS_LEFT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
});

test("NOT-145: dirty_worktree with path/recovery folds recovery into the escalation reason like worktree_conflict", () => {
  const outcome: DeveloperOutcome = {
    kind: "dirty_worktree",
    reason: "Auto-commit salvage failed: hook rejected.",
    path: "/data/worktrees/s-dev-developer",
    recoveryCommands: ["cd /data/worktrees/s-dev-developer", "git status"],
  };
  const result = routeDeveloperOutcome(outcome, INFRA_AT_LIMIT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
  const reason = (result as { reason: string }).reason;
  assert.match(reason, /Auto-commit salvage failed/);
  assert.match(reason, /git status/);
  assert.match(reason, /s-dev-developer/);
});

test("unpushed commit always escalates immediately — never retried, regardless of any budget", () => {
  const outcome: DeveloperOutcome = { kind: "unpushed_commit", reason: "non-fast-forward" };
  const result = routeDeveloperOutcome(outcome, REVIEW_ROUNDS_LEFT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
});

test("push_hook_refused parks once naming the hook line — no infra retry even with attempts left, no divergence recovery", () => {
  const outcome: DeveloperOutcome = {
    kind: "push_hook_refused",
    reason: "Pre-push hook refused the push: push-guard: secret detected in HEAD; push rejected.",
    branch: "issue-1",
  };
  for (const limits of [REVIEW_ROUNDS_LEFT, INFRA_ATTEMPTS_LEFT, INFRA_AT_LIMIT]) {
    const result = routeDeveloperOutcome(outcome, limits);
    assert.equal(result.next, "human_action");
    assert.equal((result as { actionType: string }).actionType, "policy_escalation");
    const reason = (result as { reason: string }).reason;
    assert.match(reason, /push-guard: secret detected/);
    assert.doesNotMatch(reason, /infra-attempt limit|diverged|behind|force-with-lease|rebase/i);
    assert.equal((result as { pushDivergence?: unknown }).pushDivergence, undefined);
  }
});

test("NOT-137: unpushed_commit escalation folds divergence facts and recovery like worktree_conflict", () => {
  const localSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const remoteSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const outcome: DeveloperOutcome = {
    kind: "unpushed_commit",
    reason:
      `local and origin/issue-1 have diverged: local ${localSha.slice(0, 12)} is 2 commit(s) ahead, ` +
      `remote ${remoteSha.slice(0, 12)} is 1 commit(s) ahead. ` +
      `Do not git pull — that integrates the wrong history for a rewritten branch.`,
    recoveryCommands: [
      `# Confirm the remote tip is still ${remoteSha.slice(0, 12)}, then publish local with a lease pin:`,
      `git push --force-with-lease=refs/heads/issue-1:${remoteSha} origin ${localSha}:refs/heads/issue-1`,
    ],
  };
  const result = routeDeveloperOutcome(outcome, INFRA_AT_LIMIT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
  const reason = (result as { reason: string }).reason;
  assert.match(reason, /diverged/);
  assert.match(reason, new RegExp(localSha.slice(0, 12)));
  assert.match(reason, new RegExp(remoteSha.slice(0, 12)));
  assert.match(reason, /2 commit\(s\) ahead/);
  assert.match(reason, /1 commit\(s\) ahead/);
  assert.match(reason, /force-with-lease/);
  assert.match(reason, new RegExp(remoteSha));
  assert.doesNotMatch(reason, /use 'git pull'/i);
});

test("worktree conflict always escalates immediately — never retried, regardless of any budget, and carries path/recovery in the reason", () => {
  const outcome: DeveloperOutcome = {
    kind: "worktree_conflict",
    path: "/data/worktrees/old-session-developer",
    reason: "A previous developer worktree for branch issue-1 still holds it at /data/worktrees/old-session-developer with uncommitted or unpushed work.",
    recoveryCommands: ["cd /data/worktrees/old-session-developer", "git status"],
  };
  const result = routeDeveloperOutcome(outcome, INFRA_AT_LIMIT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
  const reason = (result as { reason: string }).reason;
  assert.match(reason, /old-session-developer/);
  assert.match(reason, /git status/);
});

test("NOT-280: worktree_conflict carries its blocker fingerprint through routing and projection to the action effect", async () => {
  const { projectDeveloperRoute } = await import("./projection.js");
  const outcome: DeveloperOutcome = {
    kind: "worktree_conflict",
    path: "/data/worktrees/old-session-developer",
    reason: "Automatic salvage failed: git commit failed: hook rejected",
    recoveryCommands: ["git status"],
    fingerprint: "fp-1",
  };
  const result = routeDeveloperOutcome(outcome, REVIEW_ROUNDS_LEFT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { blockerFingerprint?: string }).blockerFingerprint, "fp-1");
  const { effect, advance } = projectDeveloperRoute(result, "developing", 1);
  assert.equal(advance, "none", "a worktree blocker never spends any budget");
  assert.equal(effect.kind, "human_action");
  assert.equal((effect as { blockerFingerprint?: string }).blockerFingerprint, "fp-1");

  const { fingerprint: _omit, ...legacy } = outcome;
  const plain = routeDeveloperOutcome(legacy, REVIEW_ROUNDS_LEFT);
  assert.equal("blockerFingerprint" in plain, false);
});

test("NOT-127: live_owner retries on the infra budget — never escalates as worktree_conflict", () => {
  const outcome: DeveloperOutcome = {
    kind: "live_owner",
    path: "/data/worktrees/old-session-developer",
    ownerSessionId: "old-session",
    reason: "still in use by session old-session (live process)",
  };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT), {
    next: "retry_developer",
    reason: outcome.reason,
  });
  const exhausted = routeDeveloperOutcome(outcome, INFRA_AT_LIMIT);
  assert.equal(exhausted.next, "human_action");
  assert.equal((exhausted as { actionType: string }).actionType, "policy_escalation");
  assert.match((exhausted as { reason: string }).reason, /live process/);
  assert.doesNotMatch((exhausted as { reason: string }).reason, /uncommitted/);
});

test("adapter failure is bounded-retried on the infra budget (unified failure policy), not escalated on first occurrence", () => {
  const outcome: DeveloperOutcome = { kind: "adapter_failure", reason: "gh: command not found" };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT), {
    next: "retry_developer",
    reason: "Git/GitHub verification failed: gh: command not found",
  });
});

test("Agent Deck failures have a structural outcome and deck-specific label", () => {
  const outcome: DeveloperOutcome = {
    kind: "deck_failure",
    reason: "preflight failed: get_playbook(pb-x) returned an error: missing",
  };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT), {
    next: "retry_developer",
    reason: "Agent Deck preflight failed: get_playbook(pb-x) returned an error: missing",
  });
});

test("a failed base fetch defers instead of spending an infra attempt (NOT-197)", () => {
  const outcome: DeveloperOutcome = {
    kind: "base_fetch_failed",
    reason: "git fetch origin main timed out after 60000ms — network or VPN may be down",
  };
  // Even with the infra budget already exhausted it waits — no branch was created and
  // nothing spawned, so there is nothing to escalate and no stale base to fall back to.
  for (const limits of [INFRA_ATTEMPTS_LEFT, INFRA_AT_LIMIT]) {
    assert.deepStrictEqual(routeDeveloperOutcome(outcome, limits), {
      next: "defer_work",
      reason: "git fetch origin main timed out after 60000ms — network or VPN may be down",
    });
  }
});

test("pending CI defers instead of spending an infra attempt (NOT-311)", () => {
  const outcome: DeveloperOutcome = {
    kind: "checks_pending",
    reason: "Waiting for CI (running) - no attempt spent",
    branch: "issue-1",
    prNumber: 7,
    headSha: "abc123",
    waitStartedAt: new Date(0).toISOString(),
  };
  // Even with the infra budget already exhausted it waits — the session ended
  // cleanly, so there is no failure to charge and no review handoff to make.
  for (const limits of [INFRA_ATTEMPTS_LEFT, INFRA_AT_LIMIT]) {
    assert.deepStrictEqual(routeDeveloperOutcome(outcome, limits), {
      next: "defer_work",
      reason: "Waiting for CI (running) - no attempt spent",
    });
  }
});

test("adapter failure after push retries publish only (no full developer session)", () => {
  const outcome: DeveloperOutcome = {
    kind: "adapter_failure",
    reason: "Branch already pushed (issue-1); only draft PR create failed: boom",
    publishable: { branch: "issue-1" },
  };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT), {
    next: "retry_publish",
    reason: "Git/GitHub verification failed: Branch already pushed (issue-1); only draft PR create failed: boom",
    branch: "issue-1",
  });
});

test("adapter failure after push still escalates once infra attempts are exhausted", () => {
  const outcome: DeveloperOutcome = {
    kind: "adapter_failure",
    reason: "Branch already pushed (issue-1); only draft PR create failed: boom",
    publishable: { branch: "issue-1" },
  };
  const result = routeDeveloperOutcome(outcome, INFRA_AT_LIMIT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
});

test("adapter failure escalates once the infra-attempt limit is reached", () => {
  const outcome: DeveloperOutcome = { kind: "adapter_failure", reason: "gh: command not found" };
  const result = routeDeveloperOutcome(outcome, INFRA_AT_LIMIT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
});

test("NOT-670: unreadable checks escalate once with the missing-permission message, spending no infra attempt", () => {
  const outcome: DeveloperOutcome = {
    kind: "checks_unreadable",
    reason:
      "Cannot read PR checks for not-so-fat/agent-box: the GitHub token lacks Checks read, " +
      "and the fallback also failed (Actions: read / Commit statuses: read). Grant actions:read " +
      "and commit statuses:read to the fine-grained token, or use a token with Checks access.",
  };
  // Fresh budget and exhausted budget route identically — a permission problem is
  // never retried, so the infra-attempt count is untouched either way.
  for (const limits of [INFRA_ATTEMPTS_LEFT, INFRA_AT_LIMIT]) {
    assert.deepStrictEqual(routeDeveloperOutcome(outcome, limits), {
      next: "human_action",
      actionType: "policy_escalation",
      reason: outcome.reason,
    });
  }
  const result = routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT) as { reason: string };
  assert.match(result.reason, /Actions: read/);
  assert.match(result.reason, /Commit statuses: read/);
  assert.match(result.reason, /Checks/);
  assert.doesNotMatch(result.reason, /infra-attempt limit reached/);
});

test("NOT-670: a non-permission gh failure keeps the adapter_failure infra-retry path", () => {
  const outcome: DeveloperOutcome = {
    kind: "adapter_failure",
    reason: "Error: gh pr view failed: failed to connect: dial tcp: lookup api.github.com: no such host",
  };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT), {
    next: "retry_developer",
    reason: `Git/GitHub verification failed: ${outcome.reason}`,
  });
});

test("timed_out with infra attempts remaining retries (same bucket as session_failed/no_pr)", () => {
  const outcome: DeveloperOutcome = { kind: "timed_out" };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT), {
    next: "retry_developer",
    reason: "Developer session timed out.",
  });
});

test("NOT-307: an idle-watchdog timed_out routes exactly like a wall-clock timeout", () => {
  // The idle kill reads as timed_out downstream: same bounded infra retry, same
  // budget accounting — only the reason (and the failure cause) names the stall.
  const outcome: DeveloperOutcome = {
    kind: "timed_out",
    reason:
      "Developer session made no progress for 20 minutes. (last tool: npm_test) Killed on the idle timeout.",
  };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT), {
    next: "retry_developer",
    reason:
      "Developer session made no progress for 20 minutes. (last tool: npm_test) Killed on the idle timeout.",
  });
  assert.deepStrictEqual(routeDeveloperOutcome({ kind: "timed_out" }, INFRA_AT_LIMIT).next, "human_action");
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_AT_LIMIT).next, "human_action");
});

test("NOT-313: checks_failed retries on the CI budget with the attempt number, not the infra bucket", () => {
  const outcome: DeveloperOutcome = { kind: "checks_failed" };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, REVIEW_ROUNDS_LEFT), {
    next: "retry_developer",
    reason: "CI repair attempt 1 of 3: Developer's PR checks failed.",
    budget: "ci",
  });
  // One CI attempt already spent → the next retry is attempt 2, infra untouched.
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, CI_BUDGET_LEFT), {
    next: "retry_developer",
    reason: "CI repair attempt 2 of 3: Developer's PR checks failed.",
    budget: "ci",
  });
});

test("NOT-252: checks_failed with enrichment details retries with the enriched reason, not the generic one", () => {
  const details =
    "Developer's PR checks failed at abc123: build.\nFailed checks (PR #7 @ abc123):\n- build (CI · failure)";
  const outcome: DeveloperOutcome = { kind: "checks_failed", details };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, CI_BUDGET_LEFT), {
    next: "retry_developer",
    reason: `CI repair attempt 2 of 3: ${details}`,
    budget: "ci",
  });
});

test("NOT-252: checks_failed with blank details falls back to exactly the generic reason", () => {
  for (const outcome of [{ kind: "checks_failed", details: "   " } as DeveloperOutcome, { kind: "checks_failed" } as DeveloperOutcome]) {
    assert.deepStrictEqual(routeDeveloperOutcome(outcome, CI_BUDGET_LEFT), {
      next: "retry_developer",
      reason: "CI repair attempt 2 of 3: Developer's PR checks failed.",
      budget: "ci",
    });
  }
});

test("NOT-313: checks_failed at the CI limit escalates with a CI-specific reason, infra budget untouched", () => {
  const outcome: DeveloperOutcome = { kind: "checks_failed" };
  const result = routeDeveloperOutcome(outcome, CI_AT_LIMIT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
  const reason = (result as { reason: string }).reason;
  assert.match(reason, /CI checks still failing after 3 repair attempts \(limit 3\)/);
  assert.doesNotMatch(reason, /infra-attempt limit reached/);
});

test("NOT-252: checks_failed escalation at the limit carries the failing check names", () => {
  const details = "Developer's PR checks failed at abc123: build.";
  const outcome: DeveloperOutcome = { kind: "checks_failed", details };
  const result = routeDeveloperOutcome(outcome, CI_AT_LIMIT);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
  assert.match((result as { reason: string }).reason, /CI checks still failing after 3 repair attempts \(limit 3\)/);
  assert.match((result as { reason: string }).reason, /at abc123: build/);
  assert.doesNotMatch((result as { reason: string }).reason, /infra-attempt limit reached/);
});

test("NOT-313: the budgets are independent — CI failures ignore the infra limit and infra failures ignore the CI limit", () => {
  // An exhausted infra budget does not stop CI repair while CI budget remains.
  const ciRetry = routeDeveloperOutcome({ kind: "checks_failed" }, INFRA_AT_LIMIT);
  assert.equal(ciRetry.next, "retry_developer");
  // An exhausted CI budget does not stop infra retries while infra budget remains.
  for (const outcome of [{ kind: "session_failed" }, { kind: "timed_out" }, { kind: "no_pr" }] as DeveloperOutcome[]) {
    const infraRetry = routeDeveloperOutcome(outcome, { ...CI_AT_LIMIT, infraAttempts: 1 });
    assert.equal(infraRetry.next, "retry_developer", outcome.kind);
    assert.ok(!("budget" in infraRetry) || (infraRetry as { budget?: string }).budget === undefined);
  }
});

test("an infra-class developer failure never spends the review-round budget, even at the review-round limit", () => {
  const outcome: DeveloperOutcome = { kind: "session_failed" };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, REVIEW_AT_LIMIT), {
    next: "retry_developer",
    reason: "Developer session failed or crashed.",
  });
});

test("usage_capped defers instead of infra retry (NOT-111)", () => {
  const outcome: DeveloperOutcome = {
    kind: "usage_capped",
    until: "2099-01-01T00:00:00.000Z",
    reason: "claude_code usage capped",
  };
  assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_AT_LIMIT), {
    next: "defer_work",
    until: outcome.until,
    reason: outcome.reason,
  });
});

// --- Reviewer outcomes ---

test("approved verdict routes to final_review regardless of round", () => {
  const outcome: ReviewerOutcome = {
    kind: "verdict",
    result: { verdict: "approved", baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "met", evidenceAssessment: "ok", findings: [], risks: [] },
  };
  assert.deepStrictEqual(routeReviewerOutcome(outcome, REVIEW_ROUNDS_LEFT, PINNED_HEAD), { next: "final_review" });
});

test("approved verdict with autoMerge routes to auto_merge instead of final_review", () => {
  const outcome: ReviewerOutcome = {
    kind: "verdict",
    result: { verdict: "approved", baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "met", evidenceAssessment: "ok", findings: [], risks: [] },
  };
  assert.deepStrictEqual(
    routeReviewerOutcome(outcome, { ...REVIEW_ROUNDS_LEFT, autoMerge: true }, PINNED_HEAD),
    { next: "auto_merge" }
  );
});

test("approved verdict carrying a human merge choice on a Dealer base-sync head routes to auto_merge; changes_requested still repairs", () => {
  const approved: ReviewerOutcome = {
    kind: "verdict",
    result: { verdict: "approved", baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "met", evidenceAssessment: "ok", findings: [], risks: [] },
  };
  assert.deepStrictEqual(
    routeReviewerOutcome(
      approved,
      { ...REVIEW_ROUNDS_LEFT, autoMerge: false, humanMergeChoiceOnDealerSyncHead: true },
      PINNED_HEAD
    ),
    { next: "auto_merge", humanMergeChoiceCarried: true }
  );
  const changes: ReviewerOutcome = {
    kind: "verdict",
    result: { verdict: "changes_requested", baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "partial", evidenceAssessment: "ok", findings: [{ fingerprint: "f1", severity: "blocking", title: "T", rationale: "R" }], risks: [] },
  };
  assert.deepStrictEqual(
    routeReviewerOutcome(
      changes,
      { ...REVIEW_ROUNDS_LEFT, autoMerge: false, humanMergeChoiceOnDealerSyncHead: true },
      PINNED_HEAD
    ),
    { next: "retry_developer_with_findings" }
  );
});

test("changes_requested with rounds remaining retries the developer with findings", () => {
  const outcome: ReviewerOutcome = {
    kind: "verdict",
    result: { verdict: "changes_requested", baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "partial", evidenceAssessment: "ok", findings: [{ fingerprint: "f1", severity: "blocking", title: "T", rationale: "R" }], risks: [] },
  };
  assert.deepStrictEqual(routeReviewerOutcome(outcome, REVIEW_ROUNDS_LEFT, PINNED_HEAD), { next: "retry_developer_with_findings" });
});

test("changes_requested at the review-round limit exhausts attempts, even with infra attempts untouched", () => {
  const outcome: ReviewerOutcome = {
    kind: "verdict",
    result: { verdict: "changes_requested", baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "partial", evidenceAssessment: "ok", findings: [], risks: [] },
  };
  const result = routeReviewerOutcome(outcome, REVIEW_AT_LIMIT, PINNED_HEAD);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "attempts_exhausted");
});

test("escalated with a product scope question routes to product_scope_decision", () => {
  const outcome: ReviewerOutcome = {
    kind: "verdict",
    result: { verdict: "escalated", baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "unclear", evidenceAssessment: "ok", findings: [], risks: [], productScopeQuestion: "Should deleted users retain their sessions?" },
  };
  const result = routeReviewerOutcome(outcome, REVIEW_ROUNDS_LEFT, PINNED_HEAD);
  assert.equal((result as { actionType: string }).actionType, "product_scope_decision");
});

test("escalated without a product scope question remaps to automatic repair (NOT-150)", () => {
  const outcome: ReviewerOutcome = {
    kind: "verdict",
    result: { verdict: "escalated", baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "unclear", evidenceAssessment: "ok", findings: [], risks: [] },
  };
  const result = routeReviewerOutcome(outcome, REVIEW_ROUNDS_LEFT, PINNED_HEAD);
  assert.deepStrictEqual(result, { next: "retry_developer_with_findings" });
});

test("approved with blocking finding remaps to changes_requested repair (NOT-150)", () => {
  const outcome: ReviewerOutcome = {
    kind: "verdict",
    result: {
      verdict: "approved",
      baseSha: "b",
      headSha: "h",
      acceptanceCriteriaAssessment: "ok",
      evidenceAssessment: "ok",
      findings: [{ fingerprint: "f1", severity: "blocking", title: "Bug", rationale: "breaks" }],
      risks: [],
    },
  };
  assert.deepStrictEqual(routeReviewerOutcome(outcome, REVIEW_ROUNDS_LEFT, PINNED_HEAD), { next: "retry_developer_with_findings" });
});

test("stale review retries the reviewer at the freshly verified head while infra attempts remain", () => {
  const outcome: ReviewerOutcome = { kind: "stale", currentHeadSha: "new-head" };
  assert.deepStrictEqual(routeReviewerOutcome(outcome, INFRA_ATTEMPTS_LEFT, PINNED_HEAD), { next: "retry_reviewer_at_new_head", headSha: "new-head" });
});

test("a stale review never spends a review round, even at the review-round limit", () => {
  const outcome: ReviewerOutcome = { kind: "stale", currentHeadSha: "new-head" };
  assert.deepStrictEqual(routeReviewerOutcome(outcome, REVIEW_AT_LIMIT, PINNED_HEAD), { next: "retry_reviewer_at_new_head", headSha: "new-head" });
});

test("a head that keeps moving faster than the reviewer can catch up eventually escalates, bounding the retry loop", () => {
  const outcome: ReviewerOutcome = { kind: "stale", currentHeadSha: "new-head" };
  const result = routeReviewerOutcome(outcome, INFRA_AT_LIMIT, PINNED_HEAD);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
});

test("reviewer session_failed is bounded-retried at the SAME pinned head, not the developer", () => {
  const outcome: ReviewerOutcome = { kind: "session_failed" };
  assert.deepStrictEqual(routeReviewerOutcome(outcome, INFRA_ATTEMPTS_LEFT, PINNED_HEAD), {
    next: "retry_reviewer",
    headSha: PINNED_HEAD,
    reason: "Reviewer session failed, timed out, its worktree checkout failed, or its output was unparseable.",
  });
});

test("reviewer deck_failure preserves and labels the preflight reason", () => {
  const outcome: ReviewerOutcome = {
    kind: "deck_failure",
    reason: "preflight failed: get_playbook(pb-x) returned an error: missing",
  };
  assert.deepStrictEqual(routeReviewerOutcome(outcome, INFRA_ATTEMPTS_LEFT, PINNED_HEAD), {
    next: "retry_reviewer",
    headSha: PINNED_HEAD,
    reason: "Agent Deck preflight failed: get_playbook(pb-x) returned an error: missing",
  });
});

test("reviewer session_failed escalates once the infra-attempt limit is reached", () => {
  const outcome: ReviewerOutcome = { kind: "session_failed" };
  const result = routeReviewerOutcome(outcome, INFRA_AT_LIMIT, PINNED_HEAD);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
});

test("review publish_failed is bounded-retried rather than immediately confused with a code finding", () => {
  const outcome: ReviewerOutcome = { kind: "publish_failed" };
  assert.deepStrictEqual(routeReviewerOutcome(outcome, INFRA_ATTEMPTS_LEFT, PINNED_HEAD), {
    next: "retry_reviewer",
    headSha: PINNED_HEAD,
    reason: "Review publication to GitHub failed.",
  });
});

test("review publish_failed escalates once the infra-attempt limit is reached", () => {
  const outcome: ReviewerOutcome = { kind: "publish_failed" };
  const result = routeReviewerOutcome(outcome, INFRA_AT_LIMIT, PINNED_HEAD);
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
});

test("an unschedulable runnerVersion-below-minimum rejection defers for both roles", () => {
  const versionDev = routeDeveloperOutcome(
    {
      kind: "session_failed",
      reason: "run setup failed: unschedulable: runnerVersion 0.14.0 below minimum 0.15.0",
    },
    INFRA_AT_LIMIT
  );
  assert.equal(versionDev.next, "defer_work", "a below-minimum fleet during a rollout waits instead of holding");
  assert.match((versionDev as { reason: string }).reason, /Waiting for a Runner node at >= 0\.15\.0/);

  const versionRev = routeReviewerOutcome(
    {
      kind: "session_failed",
      reason: "unschedulable: runnerVersion 0.14.0 below minimum 0.15.0",
    },
    INFRA_AT_LIMIT,
    PINNED_HEAD
  );
  assert.equal(versionRev.next, "defer_work", "the reviewer submit path waits the same way");
  assert.match((versionRev as { reason: string }).reason, /Waiting for a Runner node at >= 0\.15\.0/);
});

// Regression (baseline-preserving): a non-version unschedulable reason keeps
// the NOT-1414 hold. Standalone so this criterion is proved independently of
// the below-minimum defer above — on the issue base it already holds.
test("a non-version unschedulable rejection still holds on needs_human for both roles", () => {
  for (const route of [
    routeDeveloperOutcome(
      { kind: "session_failed", reason: "run setup failed: unschedulable: no node can run claude_code with model fixture-x" },
      REVIEW_ROUNDS_LEFT
    ),
    routeReviewerOutcome(
      { kind: "session_failed", reason: "unschedulable: no node can run claude_code with model fixture-x" },
      REVIEW_ROUNDS_LEFT,
      PINNED_HEAD
    ),
  ]) {
    assert.equal(route.next, "human_action");
    assert.equal((route as { actionType: string }).actionType, "policy_escalation");
    assert.match((route as { reason: string }).reason, /unschedulable/);
  }
});

// A mixed explanation is not a pure version transient: upgrading Runner cannot
// fix the host mismatch, so it keeps the NOT-1414 hold instead of retrying
// indefinitely. Both clause orders must hold.
test("a mixed unschedulable rejection naming a host mismatch and a below-minimum version still holds", () => {
  const mixedReasons = [
    "unschedulable: no host match; runnerVersion 0.14.0 below minimum 0.15.0",
    "unschedulable: runnerVersion 0.14.0 below minimum 0.15.0; no host match",
  ];
  for (const reason of mixedReasons) {
    const dev = routeDeveloperOutcome({ kind: "session_failed", reason }, REVIEW_ROUNDS_LEFT);
    assert.equal(dev.next, "human_action", `developer: ${reason}`);
    assert.equal((dev as { actionType: string }).actionType, "policy_escalation", `developer: ${reason}`);
    assert.match((dev as { reason: string }).reason, /unschedulable/, `developer: ${reason}`);

    const rev = routeReviewerOutcome({ kind: "session_failed", reason }, REVIEW_ROUNDS_LEFT, PINNED_HEAD);
    assert.equal(rev.next, "human_action", `reviewer: ${reason}`);
    assert.equal((rev as { actionType: string }).actionType, "policy_escalation", `reviewer: ${reason}`);
    assert.match((rev as { reason: string }).reason, /unschedulable/, `reviewer: ${reason}`);
  }
});

test("a reviewer infra-class failure never spends the review-round budget, even at the review-round limit", () => {
  const outcome: ReviewerOutcome = { kind: "session_failed" };
  assert.deepStrictEqual(routeReviewerOutcome(outcome, REVIEW_AT_LIMIT, PINNED_HEAD), {
    next: "retry_reviewer",
    headSha: PINNED_HEAD,
    reason: "Reviewer session failed, timed out, its worktree checkout failed, or its output was unparseable.",
  });
});

// --- NOT-147: empty-tip no-progress gate (timeout/crash only) ---

test("NOT-147: empty tip + first timeout/crash still auto-retries once", () => {
  // infraAttempts=0 → this is failure #1; N=2 allows one retry.
  for (const outcome of [
    { kind: "timed_out" as const, commitsAhead: 0, reason: "wall clock" },
    { kind: "session_failed" as const, commitsAhead: 0, reason: "process died" },
  ]) {
    const result = routeDeveloperOutcome(outcome, REVIEW_ROUNDS_LEFT);
    assert.equal(result.next, "retry_developer", outcome.kind);
  }
});

test("NOT-147: empty tip + 2 timeout/crash failures escalates — no silent 3rd spawn", () => {
  // infraAttempts=1 means one infra retry was already spent → this is failure #2.
  for (const kind of ["timed_out", "session_failed"] as const) {
    const outcome: DeveloperOutcome = {
      kind,
      commitsAhead: 0,
      reason: kind === "timed_out" ? "Developer session timed out." : "Developer session failed or crashed.",
      worktreePath: "/data/worktrees/s-dev-developer",
      logPath: "/data/logs/s-dev.log",
    };
    const result = routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT);
    assert.equal(result.next, "human_action", kind);
    assert.equal((result as { actionType: string }).actionType, "policy_escalation", kind);
    const reason = (result as { reason: string }).reason;
    assert.match(reason, /stuck: no commits after 2 timeouts\/crashes/i, kind);
    assert.match(reason, /s-dev-developer|s-dev\.log/, kind);
  }
});

test("NOT-147: tip with commits ahead still auto-retries under existing infra budget", () => {
  for (const kind of ["timed_out", "session_failed"] as const) {
    const reason = "transient crash after commits";
    const outcome: DeveloperOutcome = { kind, commitsAhead: 2, reason };
    assert.deepStrictEqual(routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT), {
      next: "retry_developer",
      reason,
    });
  }
});

test("NOT-147: no_pr / checks_failed are unaffected by the empty-tip gate (timeout/crash only)", () => {
  // Even with attempts already spent and zero progress implied, non-crash failures
  // keep the pre-NOT-147 budget-only policy — no_pr on the infra budget,
  // checks_failed on its own CI budget (NOT-313).
  assert.equal(routeDeveloperOutcome({ kind: "no_pr" }, INFRA_ATTEMPTS_LEFT).next, "retry_developer");
  assert.equal(routeDeveloperOutcome({ kind: "checks_failed" }, CI_BUDGET_LEFT).next, "retry_developer");
});

test("NOT-147: noProgressInfraAttempts is tunable (N=1 escalates on first empty-tip crash)", () => {
  const limits: RouteLimits = { ...REVIEW_ROUNDS_LEFT, noProgressInfraAttempts: 1 };
  const result = routeDeveloperOutcome({ kind: "timed_out", commitsAhead: 0 }, limits);
  assert.equal(result.next, "human_action");
  assert.match((result as { reason: string }).reason, /stuck: no commits after 1 timeouts\/crashes/i);
});

// NOT-181: Muse cannot disable cron_*; a session that used it is escalated, never retried.
test("muse_cron_used escalates to the operator without spending any budget, even with attempts left", () => {
  const outcome: DeveloperOutcome = { kind: "muse_cron_used", reason: "muse_cron_used: the Muse session called cron_create" };
  for (const limits of [REVIEW_ROUNDS_LEFT, INFRA_ATTEMPTS_LEFT, INFRA_AT_LIMIT]) {
    assert.deepStrictEqual(routeDeveloperOutcome(outcome, limits), {
      next: "human_action",
      actionType: "policy_escalation",
      reason: "muse_cron_used: the Muse session called cron_create",
    });
  }
});

// --- NOT-368: high-confidence runtime auth park (probe tie-breaker) ---

const AUTH_PARK_CASES: Array<{
  runtime: Runtime;
  log: string;
  remediation: string;
}> = [
  {
    runtime: "muse_code",
    log: fixtureText("muse-exec-missing-credentials.txt"),
    remediation: MUSE_AUTH_REMEDIATION,
  },
  {
    runtime: "codex_local",
    log: fixtureText("codex-exec-logged-out.txt"),
    remediation: CODEX_AUTH_REMEDIATION,
  },
  {
    runtime: "claude_code",
    log: fixtureText("claude-print-logged-out.txt"),
    remediation: CLAUDE_AUTH_REMEDIATION,
  },
  {
    runtime: "cursor_local",
    log: CURSOR_KEYCHAIN_STDERR,
    remediation: CURSOR_KEYCHAIN_REMEDIATION,
  },
];

test("NOT-368: high-confidence auth + probe still failing parks with remediation; infraAttempts unchanged", () => {
  const infraBefore = INFRA_ATTEMPTS_LEFT.infraAttempts;
  for (const { runtime, log, remediation } of AUTH_PARK_CASES) {
    const authFailure = highConfAuthFromLog(runtime, log, { probeStillFailing: true });
    const outcome: DeveloperOutcome = { kind: "session_failed", reason: log.trim().slice(0, 200) };
    const result = routeDeveloperOutcome(outcome, { ...INFRA_ATTEMPTS_LEFT, authFailure });
    assert.equal(result.next, "human_action", runtime);
    assert.equal((result as { actionType: string }).actionType, "policy_escalation", runtime);
    const reason = (result as { reason: string }).reason;
    assert.match(reason, new RegExp(remediation.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), runtime);
    assert.ok((result as { runtimeAuthPark?: { remediation: string } }).runtimeAuthPark, runtime);
    assert.equal(
      (result as { runtimeAuthPark: { remediation: string } }).runtimeAuthPark.remediation,
      remediation,
      runtime
    );
    // Routing never mutates limits — park means projection advance:none (no infra charge).
    assert.equal(INFRA_ATTEMPTS_LEFT.infraAttempts, infraBefore, runtime);
  }
});

test("NOT-368: high-confidence auth + probe passing takes one infra retry; second parks even when probe passes", () => {
  const log = fixtureText("muse-exec-missing-credentials.txt");
  const outcome: DeveloperOutcome = { kind: "session_failed", reason: "missing meta credentials" };

  const first = routeDeveloperOutcome(outcome, {
    ...INFRA_ATTEMPTS_LEFT,
    authFailure: highConfAuthFromLog("muse_code", log, {
      probeStillFailing: false,
      authTransientRetrySpent: false,
    }),
  });
  assert.equal(first.next, "retry_developer");
  assert.equal((first as { authTransientRetry?: true }).authTransientRetry, true);
  // Projection would increment infraAttempts by exactly 1 on retry_developer (advance:infra).

  const second = routeDeveloperOutcome(outcome, {
    ...INFRA_ATTEMPTS_LEFT,
    infraAttempts: INFRA_ATTEMPTS_LEFT.infraAttempts + 1,
    authFailure: highConfAuthFromLog("muse_code", log, {
      probeStillFailing: false,
      authTransientRetrySpent: true,
    }),
  });
  assert.equal(second.next, "human_action");
  assert.equal((second as { actionType: string }).actionType, "policy_escalation");
  assert.ok((second as { runtimeAuthPark?: unknown }).runtimeAuthPark);
  assert.match((second as { reason: string }).reason, /muse login|META_API_KEY/i);
});

test("NOT-368: medium-confidence / unattributed auth keeps retry_developer and infra charge", () => {
  // Shared "Not logged in" with no vendor anchor and no recorded runtime → medium cause;
  // prepareAuthFailureRouting omits authFailure, so routing is unchanged from today.
  const outcome: DeveloperOutcome = { kind: "session_failed", reason: "Not logged in" };
  const result = routeDeveloperOutcome(outcome, INFRA_ATTEMPTS_LEFT);
  assert.deepStrictEqual(result, {
    next: "retry_developer",
    reason: "Not logged in",
  });
});

test("NOT-368: 4th consecutive confirmed auth park escalates as repeated login failures", () => {
  const log = fixtureText("muse-exec-missing-credentials.txt");
  const outcome: DeveloperOutcome = { kind: "session_failed", reason: "missing meta credentials" };
  const result = routeDeveloperOutcome(outcome, {
    ...INFRA_ATTEMPTS_LEFT,
    authFailure: highConfAuthFromLog("muse_code", log, {
      probeStillFailing: true,
      consecutiveAuthParks: MAX_CONSECUTIVE_AUTH_PARKS,
    }),
  });
  assert.equal(result.next, "human_action");
  assert.equal((result as { actionType: string }).actionType, "policy_escalation");
  assert.match((result as { reason: string }).reason, /Repeated .* login failures/i);
  assert.equal((result as { runtimeAuthPark?: unknown }).runtimeAuthPark, undefined);
});

test("NOT-368: reviewer high-confidence auth + probe still failing parks with remediation (no infra retry)", () => {
  for (const { runtime, log, remediation } of AUTH_PARK_CASES) {
    const authFailure = highConfAuthFromLog(runtime, log, { probeStillFailing: true });
    const outcome: ReviewerOutcome = { kind: "session_failed", reason: log.trim().slice(0, 200) };
    const result = routeReviewerOutcome(
      outcome,
      { ...INFRA_ATTEMPTS_LEFT, authFailure },
      PINNED_HEAD
    );
    assert.equal(result.next, "human_action", runtime);
    assert.equal((result as { actionType: string }).actionType, "policy_escalation", runtime);
    assert.match(
      (result as { reason: string }).reason,
      new RegExp(remediation.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      runtime
    );
    assert.ok((result as { runtimeAuthPark?: unknown }).runtimeAuthPark, runtime);
  }
});

test("NOT-368: reviewer high-confidence auth + probe passing takes one infra retry_reviewer; second parks", () => {
  const log = fixtureText("muse-exec-missing-credentials.txt");
  const outcome: ReviewerOutcome = { kind: "session_failed", reason: "missing meta credentials" };

  const first = routeReviewerOutcome(
    outcome,
    {
      ...INFRA_ATTEMPTS_LEFT,
      authFailure: highConfAuthFromLog("muse_code", log, {
        probeStillFailing: false,
        authTransientRetrySpent: false,
      }),
    },
    PINNED_HEAD
  );
  assert.equal(first.next, "retry_reviewer");
  assert.equal((first as { headSha: string }).headSha, PINNED_HEAD);
  assert.equal((first as { authTransientRetry?: true }).authTransientRetry, true);

  const second = routeReviewerOutcome(
    outcome,
    {
      ...INFRA_ATTEMPTS_LEFT,
      infraAttempts: INFRA_ATTEMPTS_LEFT.infraAttempts + 1,
      authFailure: highConfAuthFromLog("muse_code", log, {
        probeStillFailing: false,
        authTransientRetrySpent: true,
      }),
    },
    PINNED_HEAD
  );
  assert.equal(second.next, "human_action");
  assert.ok((second as { runtimeAuthPark?: unknown }).runtimeAuthPark);
});

test("NOT-368: reviewer medium-confidence / unattributed auth keeps retry_reviewer", () => {
  const outcome: ReviewerOutcome = { kind: "session_failed", reason: "Not logged in" };
  const result = routeReviewerOutcome(outcome, INFRA_ATTEMPTS_LEFT, PINNED_HEAD);
  assert.deepStrictEqual(result, {
    next: "retry_reviewer",
    headSha: PINNED_HEAD,
    reason: "Not logged in",
  });
});

// --- NOT-961: the one automatic operator round at the review limit ---

const OPERATOR_AVAILABLE_AT_LIMIT: RouteLimits = { ...REVIEW_AT_LIMIT, operatorRoundAvailable: true };
const OPERATOR_AVAILABLE_BELOW_LIMIT: RouteLimits = { ...REVIEW_ROUNDS_LEFT, operatorRoundAvailable: true };

function verdictOutcome(
  verdict: "changes_requested" | "escalated" | "approved",
  extra: { productScopeQuestion?: string } = {}
): ReviewerOutcome {
  return {
    kind: "verdict",
    result: {
      verdict,
      baseSha: "b",
      headSha: "h",
      acceptanceCriteriaAssessment: "partial",
      evidenceAssessment: "ok",
      findings: [
        { fingerprint: "regression", severity: "blocking", title: "Regression", rationale: "breaks AC1" },
        { fingerprint: "polish", severity: "non_blocking", title: "Polish", rationale: "naming" },
      ],
      risks: [],
      ...extra,
    },
  };
}

test("NOT-961: below the review limit, changes_requested and bare escalation keep the normal repair round", () => {
  for (const v of ["changes_requested", "escalated"] as const) {
    assert.deepStrictEqual(
      routeReviewerOutcome(verdictOutcome(v), OPERATOR_AVAILABLE_BELOW_LIMIT, PINNED_HEAD),
      { next: "retry_developer_with_findings" }
    );
  }
});

test("NOT-961: at the review limit an exhausted changes_requested routes to the operator round, not attempts_exhausted", () => {
  const result = routeReviewerOutcome(verdictOutcome("changes_requested"), OPERATOR_AVAILABLE_AT_LIMIT, PINNED_HEAD);
  assert.equal(result.next, "operator_round");
  assert.equal((result as { trigger: string }).trigger, "changes_requested");
});

test("NOT-961: at the review limit a bare escalation (no product question) routes to the operator round as bare_escalation", () => {
  const result = routeReviewerOutcome(verdictOutcome("escalated"), OPERATOR_AVAILABLE_AT_LIMIT, PINNED_HEAD);
  assert.equal(result.next, "operator_round");
  assert.equal((result as { trigger: string }).trigger, "bare_escalation");
});

test("NOT-961: once the operator round is spent, the limit parks on attempts_exhausted exactly as before", () => {
  for (const v of ["changes_requested", "escalated"] as const) {
    const result = routeReviewerOutcome(verdictOutcome(v), { ...REVIEW_AT_LIMIT, operatorRoundAvailable: false }, PINNED_HEAD);
    assert.equal(result.next, "human_action");
    assert.equal((result as { actionType: string }).actionType, "attempts_exhausted");
  }
});

test("NOT-961: scope, approval and infra routes are unchanged when the operator round is available", () => {
  assert.equal(
    (routeReviewerOutcome(
      verdictOutcome("escalated", { productScopeQuestion: "Keep sessions?" }),
      OPERATOR_AVAILABLE_AT_LIMIT,
      PINNED_HEAD
    ) as { actionType: string }).actionType,
    "product_scope_decision"
  );
  assert.deepStrictEqual(
    routeReviewerOutcome(
      {
        kind: "verdict",
        result: { verdict: "approved", baseSha: "b", headSha: "h", acceptanceCriteriaAssessment: "ok", evidenceAssessment: "ok", findings: [], risks: [] },
      },
      { ...OPERATOR_AVAILABLE_AT_LIMIT, autoMerge: true } as RouteLimits,
      PINNED_HEAD
    ),
    { next: "auto_merge" }
  );
  assert.deepStrictEqual(
    routeReviewerOutcome({ kind: "session_failed", reason: "boom" }, OPERATOR_AVAILABLE_AT_LIMIT, PINNED_HEAD),
    { next: "retry_reviewer", headSha: PINNED_HEAD, reason: "boom" }
  );
  assert.deepStrictEqual(
    routeReviewerOutcome({ kind: "stale", currentHeadSha: "moved" }, OPERATOR_AVAILABLE_AT_LIMIT, PINNED_HEAD),
    { next: "retry_reviewer_at_new_head", headSha: "moved" }
  );
});

test("NOT-1377: checkout failure spends only infrastructure attempts at the pinned head", () => {
  const reason = "not reviewed: checkout failure — git rev-parse HEAD showed a different commit";
  for (const verdict of ["changes_requested", "escalated", "approved"]) {
    const result = parseReviewerResult(JSON.stringify({
      verdict,
      baseSha: "b",
      headSha: PINNED_HEAD,
      acceptanceCriteriaAssessment: reason,
      evidenceAssessment: "No files read",
      findings: [],
      risks: [],
    }));
    assert.ok(result);
    const outcome: ReviewerOutcome = { kind: "verdict", result };
    const first = routeReviewerOutcome(outcome, INFRA_ATTEMPTS_LEFT, PINNED_HEAD);
    assert.equal(first.next, "retry_reviewer", verdict);
    assert.equal(first.headSha, PINNED_HEAD);
    assert.equal(first.reason, reason);
    const last = routeReviewerOutcome(outcome, INFRA_AT_LIMIT, PINNED_HEAD);
    assert.equal(last.next, "human_action");
    assert.equal(last.actionType, "policy_escalation");
    assert.ok(last.reason.includes(reason));
  }
});

// NOT-1145 case 4 (bootstrap failure → one retry → infrastructure escalation):
// two consecutive reviewer-reported deck bootstrap failures, the second phrased
// as an escalated product question. The first retries the SAME review round
// once at the pinned head; the repeat escalates as infrastructure with the
// failure reason. Neither opens product_scope_decision, and no second retry
// is offered even with infra budget and review rounds remaining.
test("reviewer deck bootstrap failure retries the same round once, then escalates as infrastructure with no product action", () => {
  const firstFailure: ReviewerOutcome = {
    kind: "verdict",
    result: {
      verdict: "escalated",
      baseSha: "b",
      headSha: "h",
      acceptanceCriteriaAssessment: "not reviewed: Agent Deck bootstrap stalled before the review",
      evidenceAssessment: "no review evidence collected",
      findings: [],
      risks: [],
      productScopeQuestion: "get_bound_deck never returned — should I review without the Agent Deck?",
    },
  };
  const first = routeReviewerOutcome(firstFailure, REVIEW_ROUNDS_LEFT, PINNED_HEAD);
  assert.deepStrictEqual(first, {
    next: "retry_reviewer",
    headSha: PINNED_HEAD,
    reason:
      "Agent Deck bootstrap failed: get_bound_deck never returned — should I review without the Agent Deck?",
    reviewerDeckBootstrapRetry: true,
  });

  // The retry attempt (its work item carries the spent marker, as commands.ts
  // sets `reviewerDeckBootstrapRetrySpent` from the payload) fails the same way.
  const secondFailure: ReviewerOutcome = {
    kind: "verdict",
    result: {
      verdict: "escalated",
      baseSha: "b",
      headSha: "h",
      acceptanceCriteriaAssessment: "not reviewed",
      evidenceAssessment: "Agent Deck bootstrap failure: get_playbook returned an error: deck unreachable",
      findings: [],
      risks: [],
      productScopeQuestion: "get_bound_deck timed out again — should I proceed without the deck?",
    },
  };
  const second = routeReviewerOutcome(
    secondFailure,
    { ...REVIEW_ROUNDS_LEFT, reviewerDeckBootstrapRetrySpent: true },
    PINNED_HEAD
  );
  assert.equal(second.next, "human_action");
  assert.notEqual(second.next, "retry_reviewer", "no further retry after the one same-round retry");
  assert.equal((second as { actionType: string }).actionType, "policy_escalation");
  assert.notEqual(
    (second as { actionType: string }).actionType,
    "product_scope_decision",
    "a bootstrap failure phrased as a question is infrastructure, never product scope"
  );
  assert.equal((second as { reviewerDeckBootstrapFailure?: true }).reviewerDeckBootstrapFailure, true);
  const reason = (second as { reason: string }).reason;
  assert.match(reason, /Agent Deck bootstrap failed after one retry/);
  assert.match(reason, /get_bound_deck timed out again/);

  // Neither failed attempt is a completed review: both project as
  // worker.failed with no review.submitted (even though they arrive in a
  // verdict envelope), and commands.ts keys finding reconcile off the same
  // predicate, so a findings-free bootstrap report resolves nothing.
  assert.equal(isReviewerDeckBootstrapFailureRoute(first), true);
  assert.equal(isReviewerDeckBootstrapFailureRoute(second), true);
  const firstProjected = projectReviewerRoute(first, 1, true);
  assert.deepStrictEqual(firstProjected.projection.events, ["worker.failed"]);
  assert.equal(firstProjected.hasVerdict, false, "a failed bootstrap is not a completed review");
  assert.deepStrictEqual(
    firstProjected.effect.kind === "enqueue" && [firstProjected.effect.workItem, firstProjected.effect.reviewerDeckBootstrapRetry],
    ["reviewer", true],
    "the one same-round retry enqueue carries the spent marker"
  );
  const secondProjected = projectReviewerRoute(second, 1, true);
  assert.deepStrictEqual(secondProjected.projection.events, ["worker.failed"], "no worker.completed / review.submitted");
  assert.equal(secondProjected.hasVerdict, false);
  assert.equal(secondProjected.effect.kind === "human_action" && secondProjected.effect.actionType, "policy_escalation");

  // Preserved behaviour inside the same case: a genuine product question still
  // opens product_scope_decision, and a successful retry review (approved)
  // uses the normal review result.
  const genuine = routeReviewerOutcome(
    {
      kind: "verdict",
      result: {
        verdict: "escalated",
        baseSha: "b",
        headSha: "h",
        acceptanceCriteriaAssessment: "unclear",
        evidenceAssessment: "ok",
        findings: [],
        risks: [],
        productScopeQuestion: "Should deleted users retain their sessions?",
      },
    },
    REVIEW_ROUNDS_LEFT,
    PINNED_HEAD
  );
  assert.equal((genuine as { actionType: string }).actionType, "product_scope_decision");

  // Repair round 2: a *completed* review whose findings discuss deck-tool
  // error handling is not a bootstrap failure — the genuine product question
  // and the developer findings keep their normal routes. Only an explicit
  // not-reviewed bootstrap signal (above) retries/escalates as infrastructure.
  const deckFinding = {
    fingerprint: "deck-errors",
    severity: "blocking" as const,
    title: "get_playbook errors are swallowed",
    rationale: "get_bound_deck failures in the diff are caught and ignored instead of surfacing",
  };
  const completedEscalated = routeReviewerOutcome(
    {
      kind: "verdict",
      result: {
        verdict: "escalated",
        baseSha: "b",
        headSha: "h",
        acceptanceCriteriaAssessment: "reviewed; criteria assessed against the diff",
        evidenceAssessment: "review evidence collected from the diff",
        findings: [deckFinding],
        risks: [],
        productScopeQuestion: "Should get_playbook errors be swallowed or surfaced to users?",
      },
    },
    REVIEW_ROUNDS_LEFT,
    PINNED_HEAD
  );
  assert.equal(
    (completedEscalated as { actionType: string }).actionType,
    "product_scope_decision",
    "completed escalated review keeps its genuine product question"
  );

  const completedChanges = routeReviewerOutcome(
    {
      kind: "verdict",
      result: {
        verdict: "changes_requested",
        baseSha: "b",
        headSha: "h",
        acceptanceCriteriaAssessment: "reviewed",
        evidenceAssessment: "review evidence collected from the diff",
        findings: [deckFinding],
        risks: ["get_playbook timeout handling is untested"],
      },
    },
    REVIEW_ROUNDS_LEFT,
    PINNED_HEAD
  );
  assert.deepStrictEqual(completedChanges, { next: "retry_developer_with_findings" });

  // A completed changes_requested verdict whose assessment merely notes a
  // coverage gap ("No review evidence covers … after get_bound_deck
  // failure") is still a completed review: the ambiguous phrase must not
  // retry it as infrastructure and drop its blocking findings.
  const coverageGap = routeReviewerOutcome(
    {
      kind: "verdict",
      result: {
        verdict: "changes_requested",
        baseSha: "b",
        headSha: "h",
        acceptanceCriteriaAssessment:
          "No review evidence covers retry behavior after get_bound_deck failure",
        evidenceAssessment: "review evidence collected from the diff and tests",
        findings: [deckFinding],
        risks: [],
      },
    },
    REVIEW_ROUNDS_LEFT,
    PINNED_HEAD
  );
  assert.deepStrictEqual(
    coverageGap,
    { next: "retry_developer_with_findings" },
    "findings-bearing verdict keeps its findings route despite deck-failure wording"
  );

  // The same ambiguous phrase on a findings-free escalated verdict with a
  // genuine product question still preserves the product question: "no
  // review evidence" about one gap is not a global not-reviewed signal.
  const coverageGapEscalated = routeReviewerOutcome(
    {
      kind: "verdict",
      result: {
        verdict: "escalated",
        baseSha: "b",
        headSha: "h",
        acceptanceCriteriaAssessment:
          "No review evidence covers retry behavior after get_bound_deck failure",
        evidenceAssessment: "review evidence collected from the diff",
        findings: [],
        risks: [],
        productScopeQuestion: "Should a stale deck session keep read-only access?",
      },
    },
    REVIEW_ROUNDS_LEFT,
    PINNED_HEAD
  );
  assert.equal(
    (coverageGapEscalated as { actionType: string }).actionType,
    "product_scope_decision",
    "ambiguous coverage-gap wording preserves the genuine product question"
  );

  const succeeded = routeReviewerOutcome(
    {
      kind: "verdict",
      result: {
        verdict: "approved",
        baseSha: "b",
        headSha: "h",
        acceptanceCriteriaAssessment: "met",
        evidenceAssessment: "ok",
        findings: [],
        risks: [],
      },
    },
    { ...REVIEW_ROUNDS_LEFT, reviewerDeckBootstrapRetrySpent: true },
    PINNED_HEAD
  );
  assert.deepStrictEqual(succeeded, { next: "final_review" });
});

// --- NOT-1714: move an unavailable review to the next healthy reviewer ---
//
// Repair round 2: these fixtures must compile against the pre-NOT-1714 API
// and fail on behavior (wrong reviewer / no persisted reassignment), not on
// missing exports. So the failover context is passed through a cast, route
// fields added by NOT-1714 are read through a cast view, and the decisive
// proof is the DB-backed applyCompletion fixture at the bottom of this
// section, which uses only APIs that existed before the fix.

const REVIEWER_A = "rev-a";
const REVIEWER_B = "rev-b";
const DEVELOPER_ID = "dev-1";

/** Structural view of the NOT-1714 failover context (absent on the old API). */
interface FailoverContextView {
  failedReviewerAgentId?: string;
  previouslyFailedReviewerIds?: string[];
  developerAgentId?: string;
  candidates?: Array<{ agentId: string; name?: string; runtime?: string; healthy?: boolean }>;
}

/** Structural view of a reviewer route including NOT-1714 failover fields. */
interface ReviewerRouteView {
  next: string;
  headSha?: string;
  reason?: string;
  actionType?: string;
  nextReviewerAgentId?: string;
  reviewerFailoverReason?: string;
  reviewerFailoverExhausted?: boolean;
  failedReviewerAgentIds?: string[];
  [key: string]: unknown;
}

function routeWithFailover(outcome: ReviewerOutcome, limits: RouteLimits, ctx: FailoverContextView): ReviewerRouteView {
  const withCtx = { ...limits, reviewerFailover: ctx } as unknown as RouteLimits;
  return routeReviewerOutcome(outcome, withCtx, PINNED_HEAD) as unknown as ReviewerRouteView;
}

/**
 * Health-refreshed candidates with every ineligible kind listed BEFORE the
 * healthy fallback: the developer's own profile, a Muse profile (never a
 * reviewer), an unhealthy profile, and only then Reviewer B.
 */
function failoverCandidates() {
  return [
    { agentId: DEVELOPER_ID, name: "Developer", runtime: "claude_code", healthy: true },
    { agentId: "rev-muse", name: "Muse Reviewer", runtime: "muse_code", healthy: true },
    { agentId: "rev-sick", name: "Sick Reviewer", runtime: "codex_local", healthy: false },
    { agentId: REVIEWER_B, name: "Reviewer B", runtime: "claude_code", healthy: true },
  ];
}

function failoverContext(overrides: Partial<FailoverContextView> = {}): FailoverContextView {
  return {
    failedReviewerAgentId: REVIEWER_A,
    previouslyFailedReviewerIds: [],
    developerAgentId: DEVELOPER_ID,
    candidates: failoverCandidates(),
    ...overrides,
  };
}

test("NOT-1714: failover selection skips failed, developer, Muse and unhealthy candidates", async () => {
  // Loaded dynamically through a cast: on the pre-fix API the selector does
  // not exist, and the assertion below fails on that fact explicitly rather
  // than as a compile/link error.
  const routingModule = (await import("./routing.js")) as unknown as Record<string, unknown>;
  const selectNext = routingModule.selectNextReviewerForFailover as
    | ((ctx: FailoverContextView) => { agentId: string } | null)
    | undefined;
  assert.equal(typeof selectNext, "function", "a next-reviewer selector exists for the failover pick");
  if (!selectNext) return;
  assert.equal(selectNext(failoverContext())?.agentId, REVIEWER_B);
  // A is previously failed and B just failed: nothing eligible remains, even
  // though A now reads healthy and the developer/Muse profiles are healthy.
  const exhausted = failoverContext({
    failedReviewerAgentId: REVIEWER_B,
    previouslyFailedReviewerIds: [REVIEWER_A],
    candidates: [
      { agentId: REVIEWER_A, name: "Reviewer A", runtime: "codex_local", healthy: true },
      { agentId: DEVELOPER_ID, name: "Developer", runtime: "claude_code", healthy: true },
      { agentId: "rev-muse", name: "Muse Reviewer", runtime: "muse_code", healthy: true },
      { agentId: "rev-sick", name: "Sick Reviewer", runtime: "cursor_local", healthy: false },
      { agentId: REVIEWER_B, name: "Reviewer B", runtime: "claude_code", healthy: true },
    ],
  });
  assert.equal(selectNext(exhausted), null);
});

test("NOT-1714: auth, cap, Deck bootstrap and unreadable verdict failures each move A to B at the identical SHA and round", () => {
  const BOOTSTRAP_VERDICT: ReviewerOutcome = {
    kind: "verdict",
    result: {
      verdict: "escalated",
      baseSha: "b",
      headSha: "h",
      acceptanceCriteriaAssessment: "not reviewed: Agent Deck bootstrap stalled before the review",
      evidenceAssessment: "no review evidence collected",
      findings: [],
      risks: [],
      productScopeQuestion: "get_bound_deck never returned — should I review without the Agent Deck?",
    },
  };
  const UNREADABLE_VERDICT: ReviewerOutcome = {
    kind: "verdict",
    result: {
      verdict: "changes_requested",
      baseSha: "b",
      headSha: "h",
      acceptanceCriteriaAssessment: "not reviewed: incomplete review — streamed verdict truncated",
      evidenceAssessment: "no review evidence collected",
      findings: [],
      risks: [],
    },
  };
  const cases: Array<{
    label: string;
    outcome: ReviewerOutcome;
    limits: RouteLimits;
    category: string;
  }> = [
    {
      label: "auth",
      outcome: { kind: "session_failed", reason: "claude_code auth failed: Not logged in" },
      limits: {
        ...INFRA_ATTEMPTS_LEFT,
        authFailure: highConfAuthFromLog("claude_code", fixtureText("claude-print-logged-out.txt"), {
          probeStillFailing: true,
        }),
      },
      category: "reviewer_auth_failure",
    },
    {
      label: "cap",
      outcome: {
        kind: "usage_capped",
        until: "2099-01-01T00:00:00.000Z",
        reason: "claude_code usage capped",
      },
      limits: { ...INFRA_ATTEMPTS_LEFT },
      category: "usage_capped",
    },
    {
      label: "deck bootstrap",
      outcome: BOOTSTRAP_VERDICT,
      limits: { ...INFRA_ATTEMPTS_LEFT },
      category: "reviewer_deck_bootstrap_failure",
    },
    {
      label: "unreadable verdict",
      outcome: UNREADABLE_VERDICT,
      limits: { ...INFRA_ATTEMPTS_LEFT },
      category: "reviewer_unreadable_verdict",
    },
  ];

  for (const { label, outcome, limits, category } of cases) {
    const route = routeWithFailover(outcome, limits, failoverContext());
    assert.equal(route.next, "retry_reviewer", label);
    if (route.next !== "retry_reviewer") continue;
    assert.equal(route.headSha, PINNED_HEAD, `${label}: identical pinned SHA`);
    assert.equal(route.nextReviewerAgentId, REVIEWER_B, `${label}: next dispatch is B`);
    assert.equal(route.reviewerFailoverReason, category, label);
    assert.deepEqual(route.failedReviewerAgentIds, [REVIEWER_A], label);
    assert.match(route.reason ?? "", /Reviewer B/, label);

    // Round and overall attempt bound are preserved: the move spends one
    // infra attempt (projection advance), never a review round. The route is
    // handed to the projection through the pre-existing API (cast view);
    // persisted reassignment + post-reload dispatch are proven by the
    // DB-backed applyCompletion fixture below, not by a JSON round-trip.
    const projected = projectReviewerRoute(
      route as unknown as Parameters<typeof projectReviewerRoute>[0],
      limits.currentRound,
      outcome.kind === "verdict"
    );
    assert.equal(projected.advance, "infra", label);
    assert.equal(projected.effect.kind, "enqueue", label);
    if (projected.effect.kind === "enqueue") {
      const effect = projected.effect as unknown as ReviewerRouteView & { workItem?: string; atHeadSha?: string };
      assert.equal(effect.workItem, "reviewer", label);
      assert.equal(effect.atHeadSha, PINNED_HEAD, label);
      assert.equal(effect.nextReviewerAgentId, REVIEWER_B, label);
      assert.equal(effect.reviewerFailoverReason, category, label);
    }
  }

  // The bootstrap and unreadable moves are not completed reviews: neither
  // may submit a verdict or resolve findings (NOT-1145/NOT-1377 contract).
  for (const outcome of [BOOTSTRAP_VERDICT, UNREADABLE_VERDICT]) {
    const route = routeWithFailover(outcome, INFRA_ATTEMPTS_LEFT, failoverContext());
    assert.equal(
      isReviewerNotReviewedRoute(route as unknown as Parameters<typeof isReviewerNotReviewedRoute>[0]),
      true
    );
    const projected = projectReviewerRoute(
      route as unknown as Parameters<typeof projectReviewerRoute>[0],
      1,
      true
    );
    assert.deepEqual(projected.projection.events, ["worker.failed"]);
    assert.equal(projected.hasVerdict, false);
  }
  const bootstrapRoute = routeWithFailover(BOOTSTRAP_VERDICT, INFRA_ATTEMPTS_LEFT, failoverContext());
  assert.equal(
    isReviewerDeckBootstrapFailureRoute(
      bootstrapRoute as unknown as Parameters<typeof isReviewerDeckBootstrapFailureRoute>[0]
    ),
    true
  );
});

test("NOT-1714: A then B failing skips failed profiles and exhausts to one actionable hold; a valid changes request still repairs", () => {
  // A fails first: the review moves to B (same SHA, same round).
  const first = routeWithFailover(
    { kind: "session_failed", reason: "Reviewer A session crashed" },
    INFRA_ATTEMPTS_LEFT,
    failoverContext()
  );
  assert.equal(first.next, "retry_reviewer");
  assert.equal(first.nextReviewerAgentId, REVIEWER_B);
  assert.deepEqual(first.failedReviewerAgentIds, [REVIEWER_A]);

  // B fails next. A (previously failed, now reading healthy), the developer,
  // Muse and unhealthy profiles are all skipped: no cycling back to A.
  const exhaustedCtx = failoverContext({
    failedReviewerAgentId: REVIEWER_B,
    previouslyFailedReviewerIds: [REVIEWER_A],
    candidates: [
      { agentId: REVIEWER_A, name: "Reviewer A", runtime: "codex_local", healthy: true },
      { agentId: DEVELOPER_ID, name: "Developer", runtime: "claude_code", healthy: true },
      { agentId: "rev-muse", name: "Muse Reviewer", runtime: "muse_code", healthy: true },
      { agentId: "rev-sick", name: "Sick Reviewer", runtime: "cursor_local", healthy: false },
      { agentId: REVIEWER_B, name: "Reviewer B", runtime: "claude_code", healthy: true },
    ],
  });
  const second = routeWithFailover(
    { kind: "session_failed", reason: "Reviewer B session crashed" },
    INFRA_ATTEMPTS_LEFT,
    exhaustedCtx
  );
  assert.equal(second.next, "human_action");
  assert.equal(second.actionType, "policy_escalation");
  assert.equal(second.reviewerFailoverExhausted, true);
  assert.match(second.reason ?? "", /no other healthy independent reviewer/i);
  assert.match(second.reason ?? "", /rev-a/);
  assert.match(second.reason ?? "", /rev-b/);
  assert.match(second.reason ?? "", /same head and round/);
  assert.match(second.reason ?? "", /assign a healthy reviewer|fix .*health/i);
  assert.doesNotMatch(second.reason ?? "", /infra-attempt limit reached/);

  // The overall infra attempt bound still caps failover moves: at the limit
  // a healthy candidate does not buy another dispatch.
  const atLimit = routeWithFailover(
    { kind: "session_failed", reason: "Reviewer A session crashed" },
    INFRA_AT_LIMIT,
    failoverContext()
  );
  assert.equal(atLimit.next, "human_action");
  assert.equal(atLimit.actionType, "policy_escalation");
  assert.match(atLimit.reason ?? "", /infra-attempt limit reached/);

  // A valid changes request from B is a completed review, not an infra
  // failure: it still routes to repair with its findings intact.
  const repair = routeReviewerOutcome(verdictOutcome("changes_requested"), REVIEW_ROUNDS_LEFT, PINNED_HEAD);
  assert.deepStrictEqual(repair, { next: "retry_developer_with_findings" });
});

// --- NOT-1714: persisted reassignment, audit, reload + dispatch (DB fixture) ---
//
// The pure tests above prove the route pick. These two fixtures prove the
// production path end to end through applyCompletion: the reassignment is
// persisted on the issue, audited, carried on the queued item's payload, and
// still dispatchable after a coordinator recovery pass — and the usage-cap
// production path (which bypasses routing) honours the same chain. Only
// pre-NOT-1714 APIs are used, so on the old code these fail on behavior
// (reviewer stays on A / no reassignment event), not on missing exports.

const FAILOVER_DECK = "00000000-0000-4000-a000-0000000001714";

interface FailoverHarness {
  reset: (healthyIds: Set<string>) => void;
  seedReviewingIssue: () => Promise<{ issueId: string; devId: string; revAId: string; revBId: string }>;
  claimForIssue: (issueId: string, label: string) => any;
  completeClaimed: (item: any, outcome: unknown) => Promise<any>;
  getIssue: (id: string) => any;
  pendingReviewer: (issueId: string) => any | undefined;
  reassignedPayloads: (issueId: string) => Array<Record<string, unknown>>;
  openHumanActions: (issueId: string) => any[];
  recover: () => Promise<unknown>;
  /** NOT-1714 repair: truly close and reopen the SQLite connection (returns
   * true when the post-reopen handle is a different object), so a "reload"
   * assertion cannot pass on the cached in-memory connection. */
  reopenDb: () => boolean;
  setInfraAttempts: (issueId: string, attempts: number) => void;
  parseVerdict: (verdict: string, findings: unknown[]) => unknown;
  findingsFor: (issueId: string) => any[];
  setHealthy: (ids: Set<string>) => void;
  cleanup: () => void;
}

let failoverHarnessPromise: Promise<FailoverHarness> | null = null;

function loadFailoverHarness(): Promise<FailoverHarness> {
  if (failoverHarnessPromise) return failoverHarnessPromise;
  failoverHarnessPromise = (async (): Promise<FailoverHarness> => {
    process.env.AGENT_DEALER_HOME = mkdtempSync(path.join(os.tmpdir(), "dealer-not1714-"));
    const db = (await import("../db/index.js")) as any;
    db.migrate();
    const agents = (await import("../repository/agents.js")) as any;
    const issues = (await import("../repository/issues.js")) as any;
    const workItems = (await import("../repository/work-items.js")) as any;
    const workflowEvents = (await import("../repository/workflow-events.js")) as any;
    const humanActions = (await import("../repository/human-actions.js")) as any;
    const findingsRepo = (await import("../repository/findings.js")) as any;
    const runtimeAvailability = (await import("../repository/runtime-availability.js")) as any;
    const commands = (await import("./commands.js")) as any;
    const admission = (await import("./admission.js")) as any;
    const liveProbe = (await import("../capacity/live-probe.js")) as any;
    const recovery = (await import("./recovery.js")) as any;
    const reviewerResult = (await import("./reviewer-result.js")) as any;

    let healthyIds = new Set<string>();

    async function seedReviewingIssue() {
      const repo = mkdtempSync(path.join(os.tmpdir(), "dealer-not1714-repo-"));
      const dev = agents.createAgent({ name: "not1714-dev", runtime: "cursor_local", deckId: FAILOVER_DECK });
      const revA = agents.createAgent({ name: "not1714-rev-a", runtime: "codex_local", deckId: FAILOVER_DECK });
      const revB = agents.createAgent({ name: "not1714-rev-b", runtime: "claude_code", deckId: FAILOVER_DECK });
      agents.createAgent({ name: "not1714-rev-muse", runtime: "muse_code", deckId: FAILOVER_DECK });
      agents.createAgent({ name: "not1714-rev-sick", runtime: "codex_local", deckId: FAILOVER_DECK });
      const issue = issues.createIssue({
        title: "NOT-1714 failover fixture",
        description: "d",
        acceptanceCriteria: "It works",
        repo,
        baseBranch: "main",
        developerAgentId: dev.id,
        reviewerAgentId: revA.id,
        maxReviewRounds: 3,
        maxInfraAttempts: 3,
        autoMerge: false,
        source: "manual",
      });
      assert.equal(commands.startWorkflow(issue.id).ok, true);
      const devItem = workItems.claimWorkItem("not1714-dev-claim", { leaseMs: 60_000 });
      assert.ok(devItem && devItem.issueId === issue.id, "developer item claimed");
      const handed = await commands.applyCompletion(devItem.id, devItem.leaseToken, {
        kind: "clean_handoff",
        branch: "dealer-not1714",
        headSha: "head-sha-1714",
        baseSha: "base1",
        prNumber: 7,
        prUrl: "https://example.test/pr/7",
      });
      assert.equal(handed.applied, true, "developer handoff reaches reviewing");
      return { issueId: issue.id, devId: dev.id, revAId: revA.id, revBId: revB.id };
    }

    return {
      reset(ids: Set<string>) {
        healthyIds = ids;
        db.getDb().exec(`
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
        runtimeAvailability.clearAllRuntimeAvailability();
        liveProbe.resetLiveProbeStateForTests();
        liveProbe.setLiveProbeForTests(async () => ({
          status: "unknown",
          accountId: null,
          resetAt: null,
          providerMessage: "NOT-1714 test stub",
          observedAt: new Date().toISOString(),
        }));
        admission.setAdmissionHealthCheckerForTests(async (agent: any) =>
          healthyIds.has(agent.id) ? { ok: true } : { ok: false, reason: `reviewer unhealthy: ${agent.name} — NOT-1714 test gate` }
        );
      },
      seedReviewingIssue,
      claimForIssue(issueId: string, label: string) {
        const claimed = workItems.claimWorkItem(`not1714-${label}`, { leaseMs: 60_000 });
        assert.ok(claimed && claimed.issueId === issueId, `claimed the pending item for ${label}`);
        return claimed;
      },
      async completeClaimed(item: any, outcome: unknown) {
        return commands.applyCompletion(item.id, item.leaseToken, outcome);
      },
      getIssue: (id: string) => issues.getIssue(id),
      pendingReviewer: (issueId: string) =>
        workItems.listWorkItemsForIssue(issueId).find((i: any) => i.kind === "reviewer" && i.status === "pending"),
      reassignedPayloads: (issueId: string) =>
        workflowEvents
          .listWorkflowEventsForIssue(issueId)
          .filter((e: any) => e.type === "issue.reassigned")
          .map((e: any) => JSON.parse(e.payloadJson ?? "{}") as Record<string, unknown>),
      openHumanActions: (issueId: string) =>
        humanActions.listHumanActionsForIssue(issueId).filter((a: any) => a.status === "open"),
      recover: () => recovery.recoverCoordinator({ now: Date.now(), clockJump: null }),
      reopenDb: () => {
        const before = db.getDb();
        db.closeDb();
        db.migrate();
        return db.getDb() !== before;
      },
      setInfraAttempts: (issueId: string, attempts: number) => {
        db.getDb().prepare("UPDATE issues SET infra_attempts = ? WHERE id = ?").run(attempts, issueId);
      },
      parseVerdict: (verdict: string, findings: unknown[]) =>
        reviewerResult.ReviewerResult.parse({
          verdict,
          baseSha: "base1",
          headSha: "head-sha-1714",
          acceptanceCriteriaAssessment: "ok",
          evidenceAssessment: "ok",
          findings,
          risks: [],
        }),
      findingsFor: (issueId: string) => findingsRepo.listFindingsForIssue(issueId),
      setHealthy: (ids: Set<string>) => {
        healthyIds = ids;
      },
      cleanup: () => {
        admission.setAdmissionHealthCheckerForTests(null);
        liveProbe.setLiveProbeForTests(null);
        liveProbe.resetLiveProbeStateForTests();
      },
    };
  })();
  return failoverHarnessPromise;
}

function payloadOf(item: any): Record<string, any> {
  return item?.payloadJson ? JSON.parse(item.payloadJson) : {};
}
function snapshotAgentIdOf(item: any): string | undefined {
  const snap = payloadOf(item).profileSnapshot;
  return typeof snap === "string" ? (JSON.parse(snap) as { agentId?: string }).agentId : undefined;
}

test("NOT-1714: A failure persists B with audit and dispatches B after reload; B cap does not cycle back to A", async () => {
  const h = await loadFailoverHarness();
  try {
    h.reset(new Set<string>());
    const { issueId, revAId, revBId } = await h.seedReviewingIssue();
    // Only B is healthy on the refresh (A just failed; developer/Muse/sick
    // profiles exist but are ineligible or unhealthy).
    h.setHealthy(new Set([revBId]));
    const roundBefore = h.getIssue(issueId).currentRound;

    const reviewerItem = h.claimForIssue(issueId, "a-fails");
    assert.equal(snapshotAgentIdOf(reviewerItem), revAId, "first review is dispatched to A");
    const failed = await h.completeClaimed(reviewerItem, {
      kind: "session_failed",
      reason: "Reviewer A session crashed",
    });
    assert.equal(failed.applied, true);

    // Persisted reassignment + audit, identical SHA and round.
    const afterA = h.getIssue(issueId);
    assert.equal(afterA.reviewerAgentId, revBId, "persisted reviewer assignment moved A → B");
    assert.equal(afterA.headSha, "head-sha-1714", "pinned head preserved");
    assert.equal(afterA.currentRound, roundBefore, "round preserved");
    assert.equal(afterA.status, "reviewing");
    const events = h.reassignedPayloads(issueId);
    assert.equal(events.length, 1, "exactly one issue.reassigned audit event");
    assert.equal(events[0]!.fromReviewerAgentId, revAId);
    assert.equal(events[0]!.toReviewerAgentId, revBId);
    assert.equal(events[0]!.headSha, "head-sha-1714");
    assert.equal(events[0]!.round, roundBefore);

    const pendingB = h.pendingReviewer(issueId);
    assert.ok(pendingB, "the retry is queued");
    assert.equal(pendingB.round, reviewerItem.round, "queued at the identical round");
    assert.equal(payloadOf(pendingB).inputSha, "head-sha-1714", "queued at the identical SHA");
    assert.equal(snapshotAgentIdOf(pendingB), revBId, "queued snapshot is B's");
    assert.deepEqual(
      payloadOf(pendingB).reviewerFailoverFailedAgentIds,
      [revAId],
      "the failed-profile chain is persisted on the queued item"
    );

    // Reload: close and REOPEN the SQLite connection (a fresh handle on the
    // same on-disk database, not the cached connection), run a coordinator
    // recovery pass, then dispatch claims B's persisted item.
    assert.equal(h.reopenDb(), true, "reload reopens the database instead of reusing the cached connection");
    await h.recover();
    assert.equal(h.getIssue(issueId).reviewerAgentId, revBId, "assignment survives a true database reload");
    const dispatchedB = h.claimForIssue(issueId, "dispatch-after-reload");
    assert.equal(dispatchedB.id, pendingB.id, "the persisted queued item is the one dispatched");
    assert.equal(snapshotAgentIdOf(dispatchedB), revBId, "after reload the dispatch still lands on B");

    // B now hits its usage cap (production path: applyCompletion →
    // applyUsageCapCompletion). A is healthy again — but A is in the
    // persisted chain, so the cap path must not cycle back to A. With no
    // other eligible reviewer the review parks once, actionably.
    h.setHealthy(new Set([revAId, revBId]));
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const capped = await h.completeClaimed(dispatchedB, {
      kind: "usage_capped",
      until,
      reason: "claude_code usage capped — NOT-1714 fixture",
    });
    assert.equal(capped.applied, true);
    const afterCap = h.getIssue(issueId);
    assert.equal(afterCap.reviewerAgentId, revBId, "cap on B does not cycle back to previously-failed A");
    assert.equal(afterCap.status, "needs_human", "exhaustion parks instead of cycling");
    assert.equal(h.openHumanActions(issueId).length, 1, "exactly one actionable hold");
    assert.equal(h.reassignedPayloads(issueId).length, 1, "no second reassignment back to A");
    assert.equal(h.pendingReviewer(issueId), undefined, "nothing re-queued behind the hold");
  } finally {
    h.cleanup();
  }
});

test("NOT-1714: A and B failing exhausts to one hold without cycling; a valid changes request still routes to repair", async () => {
  const h = await loadFailoverHarness();
  try {
    h.reset(new Set<string>());
    const { issueId, revAId, revBId } = await h.seedReviewingIssue();
    h.setHealthy(new Set([revBId]));

    const itemA = h.claimForIssue(issueId, "exhaust-a");
    await h.completeClaimed(itemA, { kind: "session_failed", reason: "Reviewer A session crashed" });
    assert.equal(h.getIssue(issueId).reviewerAgentId, revBId, "A moved to B");

    // B fails too. A reads healthy again, but A is in the persisted chain;
    // the developer, Muse and unhealthy profiles are skipped as well.
    h.setHealthy(new Set([revAId, revBId]));
    const itemB = h.claimForIssue(issueId, "exhaust-b");
    assert.equal(snapshotAgentIdOf(itemB), revBId, "second attempt is dispatched to B");
    await h.completeClaimed(itemB, { kind: "session_failed", reason: "Reviewer B session crashed" });

    const held = h.getIssue(issueId);
    assert.equal(held.reviewerAgentId, revBId, "never cycles back to A");
    assert.equal(held.status, "needs_human", "exhaustion produces a hold");
    const open = h.openHumanActions(issueId);
    assert.equal(open.length, 1, "exactly one hold, no cycling");
    assert.equal(open[0].actionType, "policy_escalation");
    assert.match(open[0].reason, /no other healthy independent reviewer/i);
    assert.equal(h.pendingReviewer(issueId), undefined, "nothing re-queued after exhaustion");
    assert.equal(h.reassignedPayloads(issueId).length, 1, "only the A → B move was audited");

    // A valid changes request is a completed review, not an infra failure:
    // on a fresh issue it still routes to repair with findings intact.
    h.reset(new Set<string>());
    const fresh = await h.seedReviewingIssue();
    const freshReviewer = h.claimForIssue(fresh.issueId, "repair-verdict");
    await h.completeClaimed(freshReviewer, {
      kind: "verdict",
      result: h.parseVerdict("changes_requested", [
        { fingerprint: "f1", severity: "blocking", title: "Bug", rationale: "why" },
      ]),
    });
    const repairing = h.getIssue(fresh.issueId);
    assert.equal(repairing.status, "repairing", "valid changes request routes to repair");
    assert.equal(h.findingsFor(fresh.issueId).length, 1, "findings survive the repair route");
  } finally {
    h.cleanup();
  }
});

test("NOT-1714 repair: in-flight usage-cap reroute charges one infra attempt and stops at the limit", async () => {
  const h = await loadFailoverHarness();
  try {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const capOutcome = { kind: "usage_capped", until, reason: "claude_code usage capped — NOT-1714 fixture" };

    // Under the bound: a capped A moves to healthy B at the identical SHA
    // and round, and the move spends exactly one infra attempt (the same
    // overall bound the direct routing failover enforces).
    h.reset(new Set<string>());
    const under = await h.seedReviewingIssue();
    h.setHealthy(new Set([under.revBId]));
    const underRound = h.getIssue(under.issueId).currentRound;
    assert.equal(h.getIssue(under.issueId).infraAttempts, 0, "fixture starts with a fresh infra budget");
    const underItem = h.claimForIssue(under.issueId, "cap-under-limit");
    assert.equal(snapshotAgentIdOf(underItem), under.revAId, "first review is dispatched to A");
    await h.completeClaimed(underItem, capOutcome);
    const moved = h.getIssue(under.issueId);
    assert.equal(moved.reviewerAgentId, under.revBId, "cap under the limit moves A → B");
    assert.equal(moved.infraAttempts, 1, "the cap failover move spends exactly one infra attempt");
    assert.equal(moved.currentRound, underRound, "round preserved across the cap move");
    assert.equal(moved.headSha, "head-sha-1714", "pinned head preserved across the cap move");
    assert.equal(moved.status, "reviewing");
    const pendingB = h.pendingReviewer(under.issueId);
    assert.ok(pendingB, "the capped review is re-queued on B");
    assert.equal(pendingB.round, underItem.round, "queued at the identical round");
    assert.equal(payloadOf(pendingB).inputSha, "head-sha-1714", "queued at the identical SHA");
    assert.equal(snapshotAgentIdOf(pendingB), under.revBId, "queued snapshot is B's");
    assert.equal(h.reassignedPayloads(under.issueId).length, 1, "exactly one issue.reassigned audit event");

    // At the bound: the same healthy B must NOT be dispatched. The cap parks
    // once, actionably, with no reassignment and no further infra spend.
    h.reset(new Set<string>());
    const atLimit = await h.seedReviewingIssue();
    h.setHealthy(new Set([atLimit.revBId]));
    h.setInfraAttempts(atLimit.issueId, 3);
    assert.equal(h.getIssue(atLimit.issueId).maxInfraAttempts, 3, "fixture bound is the seeded max");
    const limitItem = h.claimForIssue(atLimit.issueId, "cap-at-limit");
    assert.equal(snapshotAgentIdOf(limitItem), atLimit.revAId, "first review is dispatched to A");
    await h.completeClaimed(limitItem, capOutcome);
    const held = h.getIssue(atLimit.issueId);
    assert.equal(held.reviewerAgentId, atLimit.revAId, "a cap at the infra limit does not dispatch B");
    assert.equal(held.infraAttempts, 3, "the parked cap spends no further infra attempt");
    assert.equal(held.status, "needs_human", "exhaustion at the bound parks instead of dispatching");
    assert.equal(h.openHumanActions(atLimit.issueId).length, 1, "exactly one actionable hold");
    assert.equal(h.reassignedPayloads(atLimit.issueId).length, 0, "no reassignment is audited at the bound");
    assert.equal(h.pendingReviewer(atLimit.issueId), undefined, "nothing re-queued behind the hold");
  } finally {
    h.cleanup();
  }
});

// --- NOT-1901: frozen first-blocking set / convergence of repeat reviews ---

const FROZEN_A = {
  fingerprint: "a-blocker",
  severity: "blocking" as const,
  title: "Widget drops input",
  rationale: "Empty input throws instead of rendering the placeholder.",
  firstHeadSha: "first-head-sha",
  firstRound: 1,
};

function frozenLimits(overrides: Record<string, unknown> = {}): RouteLimits {
  return {
    ...REVIEW_ROUNDS_LEFT,
    frozenBlockers: [FROZEN_A],
    lastReviewedSha: "first-head-sha",
    ...overrides,
  } as unknown as RouteLimits;
}

function frozenVerdict(result: Record<string, unknown>): ReviewerOutcome {
  return {
    kind: "verdict",
    result: {
      verdict: "changes_requested",
      baseSha: "b",
      headSha: PINNED_HEAD,
      acceptanceCriteriaAssessment: "partial",
      evidenceAssessment: "ok",
      findings: [],
      risks: [],
      ...result,
    },
  } as unknown as ReviewerOutcome;
}

const A_RESOLVED = [{ fingerprint: "a-blocker", disposition: "resolved", evidence: "empty input now renders the placeholder (widget.test.ts)" }];

test("NOT-1901: freeze derives once from the first valid substantive review and survives later/invalid reviews and reviewer change", async () => {
  const mod = (await import("./reviewer-result.js")) as unknown as Record<string, unknown>;
  const derive = mod.deriveFrozenBlockersFromReviews as
    | ((reviews: Array<{ round?: number; result: unknown }>) => { blockers: Array<{ fingerprint: string; firstHeadSha: string }>; lastReviewedSha: string | null })
    | undefined;
  assert.equal(typeof derive, "function", "a frozen-set derivation from persisted reviews exists");
  if (!derive) return;
  const review = (verdict: string, findings: unknown[], headSha = "first-head-sha") => ({
    verdict, baseSha: "b", headSha, acceptanceCriteriaAssessment: "x", evidenceAssessment: "y", findings, risks: [],
  });
  const a = { fingerprint: "a-blocker", severity: "blocking", title: "A", rationale: "broken" };
  const b = { fingerprint: "b-nit", severity: "blocking", title: "B", rationale: "late nit" };
  // First valid substantive review freezes A; a later blocking B and an
  // invalid (incomplete) response never reset or extend the set. The same
  // derivation runs regardless of which reviewer produced the reviews
  // (persisted reviews carry no reviewer identity), so a reviewer change
  // after a restart recovers the identical set.
  const frozen = derive([
    { round: 1, result: review("changes_requested", [a]) },
    { round: 2, result: review("changes_requested", [b], "second-head-sha") },
    { round: 2, result: { verdict: "changes_requested", baseSha: "b", headSha: "second-head-sha", acceptanceCriteriaAssessment: "not reviewed: incomplete review — truncated", evidenceAssessment: "x", findings: [], risks: [] } },
  ]);
  assert.deepEqual(frozen.blockers.map((x) => x.fingerprint), ["a-blocker"]);
  assert.equal(frozen.blockers[0].firstHeadSha, "first-head-sha");
  assert.equal(frozen.lastReviewedSha, "second-head-sha");
  // A valid approval closes the pass: the next pass may freeze afresh.
  const cleared = derive([
    { round: 1, result: review("changes_requested", [a]) },
    { round: 2, result: { ...review("approved", [], "second-head-sha"), frozenDispositions: A_RESOLVED } },
    { round: 1, result: review("changes_requested", [b], "third-head-sha") },
  ]);
  assert.deepEqual(cleared.blockers.map((x) => x.fingerprint), ["b-nit"]);
});

test("NOT-1901: after A is fixed a new nit B spends zero developer rounds — one corrected verdict, then approval on round two", () => {
  const nitB = frozenVerdict({
    frozenDispositions: A_RESOLVED,
    findings: [{ fingerprint: "b-nit", severity: "blocking", title: "Rename variable", rationale: "nicer name please" }],
  });
  const corrected = routeReviewerOutcome(nitB, frozenLimits(), PINNED_HEAD) as unknown as Record<string, unknown>;
  assert.equal(corrected.next, "retry_reviewer", "unsupported new blocker asks for a corrected verdict, not a developer round");
  assert.equal(corrected.correctedVerdict, true);
  assert.equal(corrected.headSha, PINNED_HEAD, "corrected request stays on the same head");

  // The corrected verdict on round 2: A resolved with evidence, B advisory.
  const approval = frozenVerdict({
    verdict: "approved",
    frozenDispositions: A_RESOLVED,
    findings: [{ fingerprint: "b-nit", severity: "non_blocking", title: "Rename variable", rationale: "nicer name please" }],
  });
  assert.deepEqual(
    routeReviewerOutcome(approval, frozenLimits({ correctedVerdictSpent: true }), PINNED_HEAD),
    { next: "final_review" }
  );
});

test("NOT-1901: a request to undo A without regression evidence spends zero developer rounds", () => {
  const undo = frozenVerdict({
    frozenDispositions: [{ fingerprint: "a-blocker", disposition: "unresolved", evidence: "the previous behavior was clearer" }],
    findings: [{ fingerprint: "a-blocker", severity: "blocking", title: "Undo the A fix", rationale: "revert to the old behavior" }],
  });
  const route = routeReviewerOutcome(undo, frozenLimits(), PINNED_HEAD) as unknown as Record<string, unknown>;
  assert.equal(route.next, "retry_reviewer");
  assert.equal(route.correctedVerdict, true);
  assert.match(String(route.reason), /failedBehavior|undo|regression/i);
});

test("NOT-1901: repeated contradiction after the one corrected verdict fails closed — never synthesizes approval or a developer round", () => {
  const nitB = frozenVerdict({
    frozenDispositions: A_RESOLVED,
    findings: [{ fingerprint: "b-nit", severity: "blocking", title: "Rename variable", rationale: "nicer name please" }],
  });
  const route = routeReviewerOutcome(
    nitB,
    frozenLimits({ correctedVerdictSpent: true }),
    PINNED_HEAD
  ) as unknown as Record<string, unknown>;
  assert.equal(route.next, "human_action");
  assert.equal(route.actionType, "policy_escalation");
  assert.match(String(route.reason), /corrected verdict/i);
});

test("NOT-1901: unresolved A still blocks and the review-round limit is preserved for it", () => {
  const unresolved = frozenVerdict({
    frozenDispositions: [
      { fingerprint: "a-blocker", disposition: "unresolved", evidence: "widget.ts still throws on empty input", failedBehavior: "empty input throws TypeError at render" },
    ],
    findings: [{ fingerprint: "a-blocker", severity: "blocking", title: "Widget drops input", rationale: "still throws" }],
  });
  assert.deepEqual(routeReviewerOutcome(unresolved, frozenLimits(), PINNED_HEAD), { next: "retry_developer_with_findings" });
  const atLimit = routeReviewerOutcome(
    unresolved,
    frozenLimits({ currentRound: 3, maxReviewRounds: 3 }),
    PINNED_HEAD
  ) as unknown as Record<string, unknown>;
  assert.equal(atLimit.next, "human_action");
  assert.equal(atLimit.actionType, "attempts_exhausted");
});

test("NOT-1901: a demonstrated regression introduced by the repair and a missing mandatory gate still block", () => {
  const regression = frozenVerdict({
    frozenDispositions: A_RESOLVED,
    findings: [{
      fingerprint: "regression-empty-list",
      severity: "blocking",
      title: "Empty list now crashes",
      rationale: "repair broke the empty-list path",
      basis: "regression",
      diffEvidence: "git diff first-head-sha..pinned-head-sha shows widget.ts:40 now dereferences items[0] unguarded",
      failedBehavior: "rendering an empty list throws (widget.test.ts > empty list)",
    }],
  });
  assert.deepEqual(routeReviewerOutcome(regression, frozenLimits(), PINNED_HEAD), { next: "retry_developer_with_findings" });

  const missingProof = frozenVerdict({
    frozenDispositions: A_RESOLVED,
    findings: [{
      fingerprint: "red-first-proof-missing",
      severity: "blocking",
      title: "Red-first proof missing",
      rationale: "no recorded pre-fix failure for this contract",
      basis: "mandatory_gate",
      contractGate: "red-first",
    }],
  });
  assert.deepEqual(routeReviewerOutcome(missingProof, frozenLimits(), PINNED_HEAD), { next: "retry_developer_with_findings" });

  // The same regression claim without diff/failed-behavior evidence proves nothing.
  const bareClaim = frozenVerdict({
    frozenDispositions: A_RESOLVED,
    findings: [{ fingerprint: "regression-empty-list", severity: "blocking", title: "Empty list now crashes", rationale: "repair broke it", basis: "regression" }],
  });
  const bareRoute = routeReviewerOutcome(bareClaim, frozenLimits(), PINNED_HEAD) as unknown as Record<string, unknown>;
  assert.equal(bareRoute.next, "retry_reviewer");
  assert.equal(bareRoute.correctedVerdict, true);
});

test("NOT-1901 repair: a raw approved verdict carrying unresolved A as blocking is contradictory at routing — corrected verdict, never a repair round", () => {
  const rawContradiction = frozenVerdict({
    verdict: "approved",
    frozenDispositions: [
      { fingerprint: "a-blocker", disposition: "unresolved", evidence: "widget.ts still throws on empty input", failedBehavior: "empty input throws TypeError at render" },
    ],
    findings: [{ fingerprint: "a-blocker", severity: "blocking", title: "Widget drops input", rationale: "still throws" }],
  });
  const route = routeReviewerOutcome(rawContradiction, frozenLimits(), PINNED_HEAD) as unknown as Record<string, unknown>;
  assert.equal(route.next, "retry_reviewer", "normalization must not launder the raw approval into a legitimate changes_requested");
  assert.equal(route.correctedVerdict, true);
  assert.match(String(route.reason), /approved verdict contradicts/);

  const repeated = routeReviewerOutcome(
    rawContradiction,
    frozenLimits({ correctedVerdictSpent: true }),
    PINNED_HEAD
  ) as unknown as Record<string, unknown>;
  assert.equal(repeated.next, "human_action");
  assert.equal(repeated.actionType, "policy_escalation");
});

test("NOT-1901: stale SHA and missing dispositions are rejected; a valid approval requires explicit approval on current base/head", () => {
  // Missing disposition for A (approval-shaped) is contradictory.
  const missing = frozenVerdict({ verdict: "approved", findings: [] });
  const missingRoute = routeReviewerOutcome(missing, frozenLimits(), PINNED_HEAD) as unknown as Record<string, unknown>;
  assert.equal(missingRoute.next, "retry_reviewer");
  assert.equal(missingRoute.correctedVerdict, true);

  // Stale head: the verdict was produced for another SHA than the pinned one.
  const stale = frozenVerdict({ verdict: "approved", headSha: "some-other-head", frozenDispositions: A_RESOLVED, findings: [] });
  const staleRoute = routeReviewerOutcome(stale, frozenLimits(), PINNED_HEAD) as unknown as Record<string, unknown>;
  assert.notEqual(staleRoute.next, "final_review");
  assert.equal(staleRoute.correctedVerdict, true);

  // Approved while A is unresolved is contradictory, never an approval.
  const falseApproval = frozenVerdict({
    verdict: "approved",
    frozenDispositions: [
      { fingerprint: "a-blocker", disposition: "unresolved", evidence: "still throws", failedBehavior: "empty input throws" },
    ],
    findings: [],
  });
  const falseRoute = routeReviewerOutcome(falseApproval, frozenLimits(), PINNED_HEAD) as unknown as Record<string, unknown>;
  assert.equal(falseRoute.next, "retry_reviewer");
  assert.equal(falseRoute.correctedVerdict, true);
});

// --- NOT-1939: evidence requests the frozen criteria do not require are advice ---

const NOT1939_AGENT_CRITERION = "Fixture tests replay the review-round routing shape [agent]";
const NOT1939_OPERATOR_CRITERION = "Operator records the live Orca Sessions result [operator]";
const NOT1939_TRACE: BlockingTraceContext = {
  criteria: [NOT1939_AGENT_CRITERION, NOT1939_OPERATOR_CRITERION],
  visualReviewRequired: false,
  redFirstGateApplies: false,
};
function not1939Limits(overrides: Record<string, unknown> = {}): RouteLimits {
  return { ...REVIEW_ROUNDS_LEFT, blockingTraceContext: NOT1939_TRACE, ...overrides } as unknown as RouteLimits;
}
function not1939Verdict(findings: unknown[]): ReviewerOutcome {
  return {
    kind: "verdict",
    result: {
      verdict: "changes_requested",
      baseSha: "b",
      headSha: PINNED_HEAD,
      acceptanceCriteriaAssessment: "partial",
      evidenceAssessment: "visual QA: not run",
      findings,
      risks: [],
    },
  } as unknown as ReviewerOutcome;
}

test("NOT-1939 replay: only blocking finding asks for rendered screenshots the [agent] criteria do not require — advisory, zero developer rounds, approved", () => {
  const outcome = not1939Verdict([{
    fingerprint: "orca-sessions-visual-evidence-missing",
    severity: "blocking",
    title: "Missing real rendered Orca Sessions screenshots",
    rationale: "Provide real rendered screenshots; synthetic screenshot pages are not evidence.",
  }]);
  // Severity via the pre-existing freeze entry point: an advisory finding
  // is never frozen (recorded non_blocking), a blocking one would be.
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: (outcome as { result: ReviewerResult }).result }],
    NOT1939_TRACE
  );
  assert.deepEqual(frozen.blockers, [], "the finding is recorded non_blocking (never frozen)");
  assert.deepEqual(routeReviewerOutcome(outcome, not1939Limits(), PINNED_HEAD), { next: "final_review" },
    "approved outcome with zero further developer rounds");
});

test("NOT-1939 repair: only blocking finding asks for live Orca run logs (no visual words) — advisory, zero developer rounds, approved", () => {
  const outcome = not1939Verdict([{
    fingerprint: "live-orca-run-logs-missing",
    severity: "blocking",
    title: "Provide live Orca run logs",
    rationale: "Provide live Orca run logs from a live Sessions run; the frozen criteria are [agent] fixture tests only.",
  }]);
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: (outcome as { result: ReviewerResult }).result }],
    NOT1939_TRACE
  );
  assert.deepEqual(frozen.blockers, [], "the logs request is recorded non_blocking (never frozen)");
  assert.deepEqual(routeReviewerOutcome(outcome, not1939Limits(), PINNED_HEAD), { next: "final_review" },
    "approved outcome with zero further developer rounds");
});

test("NOT-1939 repair: a criterionRef appending a screenshot demand to a frozen criterion starts no developer round", () => {
  const outcome = not1939Verdict([{
    fingerprint: "fixture-plus-screenshots",
    severity: "blocking",
    title: "Fixture replay plus screenshots",
    rationale: "Provide screenshots alongside the fixture replay.",
    criterionRef: `${NOT1939_AGENT_CRITERION}; provide screenshots`,
  }]);
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: (outcome as { result: ReviewerResult }).result }],
    NOT1939_TRACE
  );
  assert.deepEqual(frozen.blockers, [], "the appended-demand reference traces nothing");
  assert.deepEqual(routeReviewerOutcome(outcome, not1939Limits(), PINNED_HEAD), { next: "final_review" },
    "approved outcome with zero further developer rounds");
});

test("NOT-1939 repair round 4: an exact criterionRef paired with an unrelated screenshot demand starts no developer round", () => {
  const outcome = not1939Verdict([{
    fingerprint: "real-rendered-orca-screenshots",
    severity: "blocking",
    title: "Provide real rendered Orca screenshots",
    rationale: "Provide real rendered app screenshots of the Sessions screen; the frozen fixture tests require none.",
    criterionRef: NOT1939_AGENT_CRITERION,
  }]);
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: (outcome as { result: ReviewerResult }).result }],
    NOT1939_TRACE
  );
  assert.deepEqual(frozen.blockers, [], "the exact cite does not freeze an unrelated evidence demand");
  assert.deepEqual(routeReviewerOutcome(outcome, not1939Limits(), PINNED_HEAD), { next: "final_review" },
    "approved outcome with zero further developer rounds");
});

test("NOT-1939: an evidence request behind an [operator] criterion is advisory and starts no developer round; the operator gate still holds", async () => {
  const outcome = not1939Verdict([{
    fingerprint: "operator-evidence-missing",
    severity: "blocking",
    title: "Missing live evidence",
    rationale: "Provide the recording as evidence for the operator-verified result.",
    criterionRef: NOT1939_OPERATOR_CRITERION,
  }]);
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: (outcome as { result: ReviewerResult }).result }],
    NOT1939_TRACE
  );
  assert.deepEqual(frozen.blockers, [], "gate-owned evidence is recorded non_blocking (never frozen)");
  assert.deepEqual(routeReviewerOutcome(outcome, not1939Limits(), PINNED_HEAD), { next: "final_review" },
    "no developer round starts for gate-owned evidence");
  // The operator_verification gate still holds after approval: advance the
  // approved head through the real gate entry point finalize calls
  // (gateOperatorVerification) and assert the hold itself — an open
  // operator_verification action, the issue parked needs_human — not just
  // that the criterion extracts.
  const ac = `- [ ] ${NOT1939_AGENT_CRITERION}\n- [ ] ${NOT1939_OPERATOR_CRITERION}\n  Evidence: operator runs the live check`;
  assert.deepEqual(extractOperatorCriteria(ac).map((c) => c.text), [NOT1939_OPERATOR_CRITERION]);
  process.env.AGENT_DEALER_HOME ??= mkdtempSync(path.join(os.tmpdir(), "dealer-not1939-"));
  const db = (await import("../db/index.js")) as any;
  db.migrate();
  const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
  const issues = (await import("../repository/issues.js")) as any;
  const humanActions = (await import("../repository/human-actions.js")) as any;
  const commands = (await import("./commands.js")) as any;
  const autoMerge = (await import("./auto-merge.js")) as any;
  const issueId = issues.createIssue({
    title: "NOT-1939 operator hold fixture",
    description: "d",
    acceptanceCriteria: ac,
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    autoMerge: true,
    source: "manual",
  }).id;
  try {
    assert.equal(commands.startWorkflow(issueId).ok, true);
    issues.transitionIssue(issueId, "reviewing", { currentOwner: "system", currentIntent: "test" });
    issues.transitionIssue(issueId, "final_review", {
      currentOwner: "system",
      currentIntent: "test",
      headSha: PINNED_HEAD,
      baseSha: "b",
    });
    const held = autoMerge.gateOperatorVerification(issueId);
    assert.ok(held, "the operator gate must hold the approved head");
    assert.equal(held.issueStatus, "needs_human");
    assert.ok(held.humanActionId, "the hold carries its operator_verification action");
    assert.equal(issues.getIssue(issueId)!.status, "needs_human");
    const open = humanActions
      .listHumanActionsForIssue(issueId)
      .filter((a: any) => a.actionType === "operator_verification" && a.status === "open");
    assert.equal(open.length, 1, "exactly one open operator_verification hold");
    const evidence = JSON.parse(open[0]!.evidenceJson!) as {
      operatorVerification: { headSha: string; criteria: Array<{ text: string }> };
    };
    assert.equal(evidence.operatorVerification.headSha, PINNED_HEAD);
    assert.deepEqual(
      evidence.operatorVerification.criteria.map((c) => c.text),
      [NOT1939_OPERATOR_CRITERION],
      "the hold names the [operator] criterion the advisory finding pointed at"
    );
  } finally {
    // FK enforcement would need every referencing table enumerated; this
    // fixture issue is unique to this test, so clean it up with FKs paused.
    db.getDb().exec(`
      PRAGMA foreign_keys = OFF;
      DELETE FROM human_actions WHERE issue_id = '${issueId}';
      DELETE FROM workflow_events WHERE issue_id = '${issueId}';
      DELETE FROM work_items WHERE issue_id = '${issueId}';
      DELETE FROM queue_entries WHERE issue_id = '${issueId}';
      DELETE FROM workflow_instances WHERE issue_id = '${issueId}';
      DELETE FROM issues WHERE id = '${issueId}';
      PRAGMA foreign_keys = ON;
    `);
  }
});

test("NOT-1939: a blocking finding tied to a failing frozen [agent] criterion still blocks", () => {
  const outcome = not1939Verdict([{
    fingerprint: "fixture-replay-fails",
    severity: "blocking",
    title: "Fixture replay fails",
    rationale: "The replayed fixture test fails against the frozen criterion.",
    criterionRef: NOT1939_AGENT_CRITERION,
  }]);
  const frozen = deriveFrozenBlockersFromReviews(
    [{ round: 1, result: (outcome as { result: ReviewerResult }).result }],
    NOT1939_TRACE
  );
  assert.deepEqual(frozen.blockers.map((b) => b.fingerprint), ["fixture-replay-fails"],
    "a finding tied to a failing frozen [agent] criterion stays blocking");
  assert.deepEqual(routeReviewerOutcome(outcome, not1939Limits(), PINNED_HEAD), { next: "retry_developer_with_findings" });
});
