import { z } from "zod";

export const WorkflowInstanceOutcome = z.enum(["done", "closed", "migrated"]);
export type WorkflowInstanceOutcome = z.infer<typeof WorkflowInstanceOutcome>;

export const WorkflowInstance = z.object({
  id: z.string().uuid(),
  issueId: z.string().uuid(),
  workflowVersion: z.string(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  outcome: WorkflowInstanceOutcome.nullable(),
});
export type WorkflowInstance = z.infer<typeof WorkflowInstance>;

export const WorkflowEventType = z.enum([
  "issue.created",
  /** NOT-217/NOT-240: operator changed a pre-start execution input (repository,
   * developer/reviewer assignment). Payload carries before/after repo + agent ids.
   * Emitted transactionally with the PATCH. */
  "issue.reassigned",
  /** NOT-363: operator reloaded title/description/acceptance criteria from the
   * linked Linear ticket on a pre-execution `ready` issue. Payload carries the
   * source, external id/label, and previous/new task-text digests — never the
   * full description. Emitted transactionally with the reload. */
  "issue.source_reloaded",
  /** NOT-1780: operator parked an idle issue with a reason (payload: reason,
   * parkedBy). The status never moves — the hold is the only change. */
  "issue.operator_parked",
  /** NOT-1780: the operator hold was cleared (payload: reason, resumedBy). */
  "issue.operator_resumed",
  "workflow.started",
  "worker.started",
  "worker.completed",
  "worker.failed",
  "worker.deferred",
  /** Mid-session milestones (NOT-109) — low volume, not per-tool-call. */
  "worktree.ready",
  /** NOT-315: pre-spawn dependency provisioning settled (ran or skipped). */
  "worktree.deps_ready",
  /** Operator-rewrite resync: the remote branch was rewritten (not a
   * fast-forward) while held, and a clean reused developer worktree proven to
   * hold no commits absent from the remote was reset to the new remote head
   * before launch. Payload carries fromSha/toSha/branch. Audit only. */
  "worktree.resynced",
  /** NOT-364: frozen Linear source attachments materialized into the worktree. */
  "inputs.materialized",
  "deck.connected",
  "brief.resolved",
  "branch.pushed",
  "checks.started",
  "pull_request.opened",
  "pull_request.updated",
  "checks.completed",
  "review.submitted",
  "repair.started",
  "guidance.added",
  /** A retry after an `attempts_exhausted` park re-froze the task snapshot (NOT-185). */
  "task_snapshot.refreshed",
  "human_action.requested",
  "human_action.resolved",
  "final_review.requested",
  "issue.completed",
  "issue.closed",
  /** NOT-168: durable queue/admission wait evidence. Emitted transactionally with the
   * queue_entries mutation they describe; see EXECUTION_ANALYSIS.md §2/§6. */
  "queue.enqueued",
  "queue.wait_reason_changed",
  "queue.admitted",
  "queue.removed",
  /** NOT-1308: a leased Runner attempt was first observed queued at the Runner
   * (waiting for capacity). Payload carries `reason` + `queuedAtRunner` only —
   * the durable, replayable counterpart of `worker_sessions.queued_at_runner`
   * (NOT-1302), emitted set-once per session from the Runner spawn path. */
  "runner.queued",
  /** NOT-1308: a previously queued leased Runner job left the queue and started
   * running at the Runner. Emitted set-once per job from the Runner spawn poll
   * loop (remote spawns never fire the local `onSpawn`/`agent.started` path),
   * so feed subscribers reconnecting after `runner.queued` observe the
   * `running` transition. Payload carries `reason: "runner_running"` only. */
  "runner.started",
  /** NOT-169: durable agent-process and host-sleep boundaries (see EXECUTION_ANALYSIS.md
   * §2/§6). `agent.started` is emitted only after the CLI child exists (onSpawn);
   * `agent.completed` exactly once per spawned process, before receipt/usage/validation;
   * `host.suspended` is idempotent per session/jump and never drives recovery decisions. */
  "agent.started",
  "agent.completed",
  "host.suspended",
  /** NOT-172: append-only checkpoint/reuse evidence (see EXECUTION_ANALYSIS.md).
   * `checkpoint.observed` records durable work surviving an attempt (kinds
   * commit / verification_receipt / branch_pushed in the payload); `retry.reused`
   * records which prior work a retry actually reused (kinds worktree / commit /
   * verification_receipt / publish_only; empty = cold retry). Both are idempotent
   * per session via idempotency keys and never drive retry/routing decisions. */
  "checkpoint.observed",
  "retry.reused",
  /** NOT-310: merge-time base-sync attempt after a not-mergeable failure. Payload
   * carries `outcome` (skipped | merged | repair_queued | conflict_spent |
   * failed) plus the branch, base, and (for conflicts) the conflicting files.
   * Audit only — never re-read. */
  "auto_merge.conflict_sync",
  /** NOT-310: conflict-repair developer round queued after the sync hit a textual
   * conflict (payload: baseBranch, branch, files, round, workItemId). Append-only
   * bound key: a later not-mergeable failure with no `human_action.resolved` after
   * this event escalates with the file list instead of syncing again. */
  "auto_merge.conflict_repair_queued",
  /** NOT-747: the exact PR head a merge park is authorized to merge (payload:
   * headSha, source reviewer | final_review). Appended in the same transaction as
   * the park; finalize reads the latest one in the active instance and supplies
   * it as the merge's atomic expected-head precondition. Never re-recorded by
   * retry_merge / operator verification — only a new review approves a new SHA. */
  "auto_merge.approved",
  /** NOT-1739: an operator landing request handed a PR to Dealer's per-repository
   * merge lane (payload: repo, prNumber, expectedHeadSha, requestedBy, created).
   * Audit only — the parked approval it records is the merge authority. */
  "landing.requested",
  /** NOT-747: the PR head moved off the approved SHA before or during the merge
   * (payload: approvedHeadSha, currentHeadSha, workItemId). Dealer left the PR
   * unmerged and queued one reviewer pinned to currentHeadSha. */
  "auto_merge.head_moved",
  /** 2026-12-03-gha-budget: auto-merge marked a draft PR ready on a repo whose CI
   * runs on `ready_for_review` (payload: headSha, prNumber, preRunIds — the Actions
   * run ids that already existed for the head). Re-read on re-entry so only a run
   * started after promotion can authorize the merge. */
  "auto_merge.ready_promoted",
  /** NOT-967: the approved head's visual evidence refreshed to `available` after
   * the ready gate went green, and one reviewer was queued pinned to the same
   * head to judge it (payload: headSha, workItemId). Re-read so the same head
   * never earns a second same-head review. */
  "auto_merge.visual_refresh_review",
  /** NOT-1534: terminally failed checks on a Dealer-synced merged head queued
   * one developer CI-repair round (payload: failedHeadSha, syncedHeadSha,
   * approvedHeadSha, baseSha, details, ciAttemptsUsed/Allowed, workItemId).
   * Append-only dedupe bound: a duplicate callback for the same failed SHA
   * re-reads this event instead of charging or queueing again. */
  "auto_merge.post_sync_ci_repair_queued",
  /** NOT-1534: a post-sync CI repair changed nothing beyond the base merge,
   * so the prior approval was preserved onto the repaired head (payload:
   * approvedHeadSha, syncedHeadSha, repairedHeadSha). Audit only. */
  "auto_merge.post_sync_ci_approval_preserved",
  /** NOT-779: startup recovery's verdict for one in-flight issue (payload: `verdict`
   * — held_worker | awaiting_lease_reclaim | unknown_worker | pending_next_step |
   * requeued | human_wait | auto_merge_wait | queued | not_queued | escalated |
   * completed_merged | remote_unknown — plus the PR/branch/work item it reasoned
   * from). Idempotent per
   * startup and verdict; audit only, never re-read by routing. */
  "recovery.reconciled",
  /** NOT-355: pre-publish base-conflict probe before a developer branch's first
   * push. Payload `result` is clean | conflict | skipped, plus the base, head, and
   * (for conflicts) the conflicting files or (for skips) the reason. */
  "base.probe",
  /** NOT-356: Dealer merged a sibling PR on this issue's repo + base. Payload carries
   * the merged issue/PR, the new base tip, and `action` (clean | synced |
   * repair_queued | active_worker | hand_edited | repair_spent | skipped |
   * failed) plus the probe's conflicting files or the reason. */
  "base.advanced",
  /** NOT-314: the operator explicitly waived an `[operator]` criterion instead of
   * running its probe (payload: headSha the waiver covers, waivedBy, note).
   * The gate re-blocks when the head moves past the waived SHA. */
  "operator_verification.waived",
  /** NOT-961: the one automatic operator round after the last allowed review ended
   * without approval. `started` carries the trigger (changes_requested | bare_escalation),
   * the head and the carried findings; `reported` the operator's per-finding
   * dispositions, validation commands/results and final SHA; `follow_ups_filed` the
   * linked child issue ids; `held` the plain reason (and question, for a spec/secret
   * exception) it stopped on; `merged` the confirmed merge. Each is appended once. */
  "operator_round.started",
  "operator_round.reported",
  "operator_round.follow_ups_filed",
  "operator_round.held",
  "operator_round.merged",
  /** Migration-only — the NOT-66 cutover repoints a legacy `events` row under this type,
   * preserving the original type/payload inside `payloadJson` (see `role: "legacy"` on
   * `WorkerSessionRole` and `outcome: "migrated"` on `WorkflowInstanceOutcome` for the same
   * migration-sentinel pattern). The new coordinator never emits it. */
  "legacy.imported",
]);
export type WorkflowEventType = z.infer<typeof WorkflowEventType>;

export const WorkflowEvent = z.object({
  id: z.string().uuid(),
  issueId: z.string().uuid(),
  /** Nullable only for issue creation/guidance emitted before any workflow starts. */
  workflowInstanceId: z.string().uuid().nullable(),
  workerSessionId: z.string().uuid().nullable(),
  type: WorkflowEventType,
  actorType: z.enum(["human", "developer", "reviewer", "system"]),
  actorRef: z.string().nullable(),
  /** Issue status at emit time — lets the timeline render without re-deriving state. */
  stage: z.string(),
  round: z.number().int().nullable(),
  payloadJson: z.string().nullable(),
  artifactRef: z.string().nullable(),
  /** Provider-native key (e.g. GitHub delivery id) for idempotent re-ingestion. */
  idempotencyKey: z.string().nullable(),
  causationEventId: z.string().uuid().nullable(),
  ts: z.string(),
});
export type WorkflowEvent = z.infer<typeof WorkflowEvent>;

/**
 * NOT-1308: client-facing workflow phase of a feed transition. `stalled` is
 * snapshot-derived (a running session whose heartbeat went stale), never an
 * emitted event type; the rest map 1:1 from durable workflow-event rows.
 */
export const WorkflowFeedPhase = z.enum([
  "queued_at_runner",
  "running",
  "stalled",
  "needs_human",
  "return",
  "merged",
]);
export type WorkflowFeedPhase = z.infer<typeof WorkflowFeedPhase>;

/**
 * One replayable feed transition. `cursor` is the workflow_events rowid —
 * strictly monotonic in append order — and is the reconnect token: a reader
 * resubmits the last cursor it saw and gets only later transitions. Carries a
 * sanitized `reason` only: never the raw payload, logs, or credentials.
 */
export const WorkflowFeedEvent = z.object({
  cursor: z.number().int().nonnegative(),
  id: z.string().uuid(),
  issueId: z.string().uuid(),
  phase: WorkflowFeedPhase,
  type: WorkflowEventType,
  stage: z.string(),
  reason: z.string().nullable(),
  actorType: z.enum(["human", "developer", "reviewer", "system"]),
  round: z.number().int().nullable(),
  ts: z.string(),
  queuedAtRunner: z.string().nullable(),
});
export type WorkflowFeedEvent = z.infer<typeof WorkflowFeedEvent>;

/** Current-state snapshot a stale/expired-cursor reader resyncs from. */
export const WorkflowFeedSnapshot = z.object({
  issueId: z.string().uuid(),
  status: z.string(),
  phase: WorkflowFeedPhase.nullable(),
  reason: z.string().nullable(),
  ts: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  queuedAtRunner: z.string().nullable(),
  cursor: z.number().int().nonnegative(),
});
export type WorkflowFeedSnapshot = z.infer<typeof WorkflowFeedSnapshot>;

/**
 * One feed read. `events` = replay from `afterCursor` (exclusive). `resync` =
 * the cursor expired (retention pruned rows after it): no events, a snapshot
 * to rebuild from, and `nextCursor` at the snapshot so the next read yields
 * only transitions appended after the resync.
 */
export const WorkflowFeedPage = z.object({
  kind: z.enum(["events", "resync"]),
  issueId: z.string().uuid(),
  events: z.array(WorkflowFeedEvent),
  snapshot: WorkflowFeedSnapshot.nullable(),
  nextCursor: z.number().int().nonnegative(),
});
export type WorkflowFeedPage = z.infer<typeof WorkflowFeedPage>;
