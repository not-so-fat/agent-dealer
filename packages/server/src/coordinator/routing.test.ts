// packages/server/src/coordinator/routing.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  selectNextReviewerForFailover,
  type DeveloperOutcome,
  type ReviewerOutcome,
  type ReviewerFailoverContext,
  type RouteLimits,
} from "./routing.js";
import { MAX_CONSECUTIVE_AUTH_PARKS, type AuthFailureRouting } from "./runtime-auth-park.js";
import { parseReviewerResult } from "./reviewer-result.js";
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

const REVIEWER_A = "rev-a";
const REVIEWER_B = "rev-b";
const DEVELOPER_ID = "dev-1";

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

function failoverContext(overrides: Partial<ReviewerFailoverContext> = {}): ReviewerFailoverContext {
  return {
    failedReviewerAgentId: REVIEWER_A,
    previouslyFailedReviewerIds: [],
    developerAgentId: DEVELOPER_ID,
    candidates: failoverCandidates(),
    ...overrides,
  };
}

test("NOT-1714: failover selection skips failed, developer, Muse and unhealthy candidates", () => {
  assert.equal(selectNextReviewerForFailover(failoverContext())?.agentId, REVIEWER_B);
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
  assert.equal(selectNextReviewerForFailover(exhausted), null);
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
        reviewerFailover: failoverContext(),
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
      limits: { ...INFRA_ATTEMPTS_LEFT, reviewerFailover: failoverContext() },
      category: "usage_capped",
    },
    {
      label: "deck bootstrap",
      outcome: BOOTSTRAP_VERDICT,
      limits: { ...INFRA_ATTEMPTS_LEFT, reviewerFailover: failoverContext() },
      category: "reviewer_deck_bootstrap_failure",
    },
    {
      label: "unreadable verdict",
      outcome: UNREADABLE_VERDICT,
      limits: { ...INFRA_ATTEMPTS_LEFT, reviewerFailover: failoverContext() },
      category: "reviewer_unreadable_verdict",
    },
  ];

  for (const { label, outcome, limits, category } of cases) {
    const route = routeReviewerOutcome(outcome, limits, PINNED_HEAD);
    assert.equal(route.next, "retry_reviewer", label);
    if (route.next !== "retry_reviewer") continue;
    assert.equal(route.headSha, PINNED_HEAD, `${label}: identical pinned SHA`);
    assert.equal(route.nextReviewerAgentId, REVIEWER_B, `${label}: next dispatch is B`);
    assert.equal(route.reviewerFailoverReason, category, label);
    assert.deepEqual(route.failedReviewerAgentIds, [REVIEWER_A], label);
    assert.match(route.reason, /Reviewer B/, label);

    // Round and overall attempt bound are preserved: the move spends one
    // infra attempt (projection advance), never a review round.
    const projected = projectReviewerRoute(route, limits.currentRound, outcome.kind === "verdict");
    assert.equal(projected.advance, "infra", label);
    assert.equal(projected.effect.kind, "enqueue", label);
    if (projected.effect.kind === "enqueue") {
      assert.equal(projected.effect.workItem, "reviewer", label);
      assert.equal(projected.effect.atHeadSha, PINNED_HEAD, label);
      assert.equal(projected.effect.nextReviewerAgentId, REVIEWER_B, label);
      assert.equal(projected.effect.reviewerFailoverReason, category, label);
    }

    // After reload: the persisted route/effect fields survive a JSON
    // round-trip, so a restarted coordinator re-dispatches to B.
    const reloaded = JSON.parse(JSON.stringify(route)) as typeof route;
    assert.equal(reloaded.next, "retry_reviewer", label);
    if (reloaded.next === "retry_reviewer") {
      assert.equal(reloaded.nextReviewerAgentId, REVIEWER_B, label);
      assert.equal(reloaded.headSha, PINNED_HEAD, label);
    }
  }

  // The bootstrap and unreadable moves are not completed reviews: neither
  // may submit a verdict or resolve findings (NOT-1145/NOT-1377 contract).
  for (const outcome of [BOOTSTRAP_VERDICT, UNREADABLE_VERDICT]) {
    const route = routeReviewerOutcome(
      outcome,
      { ...INFRA_ATTEMPTS_LEFT, reviewerFailover: failoverContext() },
      PINNED_HEAD
    );
    assert.equal(isReviewerNotReviewedRoute(route), true);
    const projected = projectReviewerRoute(route, 1, true);
    assert.deepEqual(projected.projection.events, ["worker.failed"]);
    assert.equal(projected.hasVerdict, false);
  }
  const bootstrapRoute = routeReviewerOutcome(
    BOOTSTRAP_VERDICT,
    { ...INFRA_ATTEMPTS_LEFT, reviewerFailover: failoverContext() },
    PINNED_HEAD
  );
  assert.equal(isReviewerDeckBootstrapFailureRoute(bootstrapRoute), true);
});

test("NOT-1714: A then B failing skips failed profiles and exhausts to one actionable hold; a valid changes request still repairs", () => {
  // A fails first: the review moves to B (same SHA, same round).
  const first = routeReviewerOutcome(
    { kind: "session_failed", reason: "Reviewer A session crashed" },
    { ...INFRA_ATTEMPTS_LEFT, reviewerFailover: failoverContext() },
    PINNED_HEAD
  );
  assert.equal(first.next, "retry_reviewer");
  if (first.next === "retry_reviewer") {
    assert.equal(first.nextReviewerAgentId, REVIEWER_B);
    assert.deepEqual(first.failedReviewerAgentIds, [REVIEWER_A]);
  }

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
  const second = routeReviewerOutcome(
    { kind: "session_failed", reason: "Reviewer B session crashed" },
    { ...INFRA_ATTEMPTS_LEFT, reviewerFailover: exhaustedCtx },
    PINNED_HEAD
  );
  assert.equal(second.next, "human_action");
  if (second.next === "human_action") {
    assert.equal(second.actionType, "policy_escalation");
    assert.equal(second.reviewerFailoverExhausted, true);
    assert.match(second.reason, /no other healthy independent reviewer/i);
    assert.match(second.reason, /rev-a/);
    assert.match(second.reason, /rev-b/);
    assert.match(second.reason, /same head and round/);
    assert.match(second.reason, /assign a healthy reviewer|fix .*health/i);
    assert.doesNotMatch(second.reason, /infra-attempt limit reached/);
  }

  // The overall infra attempt bound still caps failover moves: at the limit
  // a healthy candidate does not buy another dispatch.
  const atLimit = routeReviewerOutcome(
    { kind: "session_failed", reason: "Reviewer A session crashed" },
    { ...INFRA_AT_LIMIT, reviewerFailover: failoverContext() },
    PINNED_HEAD
  );
  assert.equal(atLimit.next, "human_action");
  if (atLimit.next === "human_action") {
    assert.equal(atLimit.actionType, "policy_escalation");
    assert.match(atLimit.reason, /infra-attempt limit reached/);
  }

  // A valid changes request from B is a completed review, not an infra
  // failure: it still routes to repair with its findings intact.
  const repair = routeReviewerOutcome(verdictOutcome("changes_requested"), {
    ...REVIEW_ROUNDS_LEFT,
    reviewerFailover: exhaustedCtx,
  }, PINNED_HEAD);
  assert.deepStrictEqual(repair, { next: "retry_developer_with_findings" });
});
