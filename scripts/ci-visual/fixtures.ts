// scripts/ci-visual/fixtures.ts
//
// NOT-490: deterministic fixture states the public API cannot reach without a real
// agent run. Pure — returns the SQL the capture driver applies to the CI server's
// own SQLite file — so it is unit-testable in the builder sandbox.

export interface SqlStatement {
  sql: string;
  params: Array<string | number>;
}

/**
 * Moves a freshly created draft issue into an active, pre-decision `reviewing` state:
 * one open workflow instance, reviewer-owned, round 1, and no work items. Recovery
 * leaves exactly this shape alone (`recoverStrandedReviewing` skips an instance with
 * no work-item history), and no worker ever claims it, so the capture is stable.
 * The issue occupies the only admission slot, so a later queued fixture keeps waiting.
 */
export function activeReviewingFixture(issueId: string, instanceId: string, now: string): SqlStatement[] {
  return [
    {
      sql: "INSERT INTO workflow_instances (id, issue_id, workflow_version, started_at) VALUES (?, ?, 'v1', ?)",
      params: [instanceId, issueId, now],
    },
    {
      sql:
        "UPDATE issues SET status = 'reviewing', current_owner = 'reviewer', current_intent = ?, current_round = 1, updated_at = ? WHERE id = ?",
      params: ["Reviewing the PR (CI visual fixture)", now, issueId],
    },
  ];
}

/**
 * NOT-1167: moves a freshly created issue into the post-approval stale-base
 * `policy_escalation` hold a real auto-merge leaves behind — `needs_human`,
 * human-owned, one open workflow instance, one open human action, and no work
 * items. Restart recovery verdicts this shape `human_wait` (an existing open
 * action stays actionable), and the worker loop only claims work items, so
 * nothing ever touches it again and the capture is stable.
 *
 * The stored reason/evidence/options mirror the server's own stale-base hold
 * shapes (`escalateMergeFailure` + `mergeFailureResponseOptionsFor` /
 * `mergeFailureQuestionFor` in packages/server/src/coordinator): the
 * `(stale base)` reason marker plus `{ mergeFailure: true, staleBase: true }`
 * evidence, narrowed to `sync_base` when the post-approval budget remains or
 * to `retry_merge`/`close` when it is spent — never a code-only `repair`.
 */
function staleBaseHoldFixture(
  issueId: string,
  instanceId: string,
  actionId: string,
  now: string,
  hold: { reason: string; questionSuffix: string; optionsJson: string }
): SqlStatement[] {
  const question = `${hold.reason} ${hold.questionSuffix}`;
  return [
    {
      sql: "INSERT INTO workflow_instances (id, issue_id, workflow_version, started_at) VALUES (?, ?, 'v1', ?)",
      params: [instanceId, issueId, now],
    },
    {
      sql:
        "UPDATE issues SET status = 'needs_human', current_owner = 'human', current_intent = ?, current_round = 1, updated_at = ? WHERE id = ?",
      params: [hold.reason, now, issueId],
    },
    {
      sql:
        "INSERT INTO human_actions (id, issue_id, workflow_instance_id, action_type, reason, question, evidence_json, response_options_json, continuation_preview_json, status, requested_at) " +
        "VALUES (?, ?, ?, 'policy_escalation', ?, ?, ?, ?, NULL, 'open', ?)",
      params: [
        actionId,
        issueId,
        instanceId,
        hold.reason,
        question,
        JSON.stringify({ mergeFailure: true, staleBase: true }),
        hold.optionsJson,
        now,
      ],
    },
  ];
}

/** Stale-base hold with post-approval sync budget remaining: offers `sync_base`, never `repair`. */
export function staleBaseSyncAvailableFixture(
  issueId: string,
  instanceId: string,
  actionId: string,
  now: string
): SqlStatement[] {
  return staleBaseHoldFixture(issueId, instanceId, actionId, now, {
    reason:
      "Auto-merge held: the latest main tip 928775a6aaaa is not an ancestor of approved head ed80fc0bbbbb " +
      "(stale base). The PR stays unmerged and no push was made.",
    questionSuffix: "Sync the current base into this branch, retry the merge, or close the issue?",
    optionsJson: JSON.stringify([
      { choice: "sync_base", label: "Sync base" },
      { choice: "retry_merge", label: "Retry merge" },
      { choice: "close", label: "Close" },
    ]),
  });
}

/**
 * Stale-base hold with the 1-of-1 post-approval budget spent (NOT-1050):
 * offers only `retry_merge`/`close` and points the operator at the manual
 * base sync — no `sync_base`, and never a code-only `repair`.
 */
export function staleBaseBudgetSpentFixture(
  issueId: string,
  instanceId: string,
  actionId: string,
  now: string
): SqlStatement[] {
  return staleBaseHoldFixture(issueId, instanceId, actionId, now, {
    reason:
      "Auto-merge held: the latest main tip 928775a6aaaa is not an ancestor of approved head ed80fc0bbbbb " +
      "(stale base), but Dealer already used 1 of 1 post-approval base sync(s) for this PR, " +
      "so it will not sync again. The PR stays unmerged and no push was made.",
    questionSuffix: "Merge the latest base into the PR branch manually, then retry the merge, or close the issue?",
    optionsJson: JSON.stringify([
      { choice: "retry_merge", label: "Retry merge" },
      { choice: "close", label: "Close" },
    ]),
  });
}
