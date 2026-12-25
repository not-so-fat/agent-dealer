import type {
  WorkflowEvent,
  WorkflowEventType,
  WorkflowFeedEvent,
  WorkflowFeedPage,
  WorkflowFeedPhase,
  WorkflowFeedSnapshot,
  WorkflowInstance,
  WorkflowInstanceOutcome,
} from "@agent-dealer/shared";
import { v4 as uuid } from "uuid";
import { getDb } from "../db/index.js";

// NOT-59: the workflow-instance lifecycle (start / complete / at-most-one-active
// enforcement) — the coordinator kernel is the only runtime writer.

interface WorkflowInstanceRow {
  id: string;
  issue_id: string;
  workflow_version: string;
  started_at: string;
  completed_at: string | null;
  outcome: string | null;
}

function rowToInstance(row: WorkflowInstanceRow): WorkflowInstance {
  return {
    id: row.id,
    issueId: row.issue_id,
    workflowVersion: row.workflow_version,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    outcome: row.outcome as WorkflowInstanceOutcome | null,
  };
}

/** Raised when an issue already has a running workflow instance (partial unique index). */
export class WorkflowAlreadyActiveError extends Error {
  constructor(issueId: string) {
    super(`Issue ${issueId} already has an active workflow instance`);
    this.name = "WorkflowAlreadyActiveError";
  }
}

/**
 * Starts a workflow instance. The `idx_workflow_instances_one_active` partial unique index
 * guarantees at most one active instance per issue (PRD §2.1); a concurrent second start
 * fails the INSERT, which is rethrown as WorkflowAlreadyActiveError.
 */
export function startWorkflowInstance(issueId: string, workflowVersion: string): WorkflowInstance {
  const db = getDb();
  const now = new Date().toISOString();
  const row: WorkflowInstanceRow = {
    id: uuid(),
    issue_id: issueId,
    workflow_version: workflowVersion,
    started_at: now,
    completed_at: null,
    outcome: null,
  };
  try {
    db.prepare(`
      INSERT INTO workflow_instances (id, issue_id, workflow_version, started_at, completed_at, outcome)
      VALUES (@id, @issue_id, @workflow_version, @started_at, @completed_at, @outcome)
    `).run(row);
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) {
      throw new WorkflowAlreadyActiveError(issueId);
    }
    throw err;
  }
  return rowToInstance(row);
}

export function completeWorkflowInstance(
  id: string,
  outcome: WorkflowInstanceOutcome
): WorkflowInstance {
  const now = new Date().toISOString();
  getDb()
    .prepare("UPDATE workflow_instances SET completed_at = ?, outcome = ? WHERE id = ? AND completed_at IS NULL")
    .run(now, outcome, id);
  const row = getDb().prepare("SELECT * FROM workflow_instances WHERE id = ?").get(id) as
    | WorkflowInstanceRow
    | undefined;
  if (!row) throw new Error(`Workflow instance not found: ${id}`);
  return rowToInstance(row);
}

export function getWorkflowInstance(id: string): WorkflowInstance | null {
  const row = getDb().prepare("SELECT * FROM workflow_instances WHERE id = ?").get(id) as
    | WorkflowInstanceRow
    | undefined;
  return row ? rowToInstance(row) : null;
}

/** The single running instance for an issue, or null. */
export function getActiveWorkflowInstance(issueId: string): WorkflowInstance | null {
  const row = getDb()
    .prepare(
      "SELECT * FROM workflow_instances WHERE issue_id = ? AND completed_at IS NULL ORDER BY started_at DESC LIMIT 1"
    )
    .get(issueId) as WorkflowInstanceRow | undefined;
  return row ? rowToInstance(row) : null;
}

export function listWorkflowInstancesForIssue(issueId: string): WorkflowInstance[] {
  const rows = getDb()
    .prepare("SELECT * FROM workflow_instances WHERE issue_id = ? ORDER BY started_at ASC")
    .all(issueId) as WorkflowInstanceRow[];
  return rows.map(rowToInstance);
}

interface WorkflowEventRow {
  id: string;
  issue_id: string;
  workflow_instance_id: string | null;
  worker_session_id: string | null;
  type: string;
  actor_type: string;
  actor_ref: string | null;
  stage: string;
  round: number | null;
  payload_json: string | null;
  artifact_ref: string | null;
  idempotency_key: string | null;
  causation_event_id: string | null;
  ts: string;
}

function rowToEvent(row: WorkflowEventRow): WorkflowEvent {
  return {
    id: row.id,
    issueId: row.issue_id,
    workflowInstanceId: row.workflow_instance_id,
    workerSessionId: row.worker_session_id,
    type: row.type as WorkflowEventType,
    actorType: row.actor_type as WorkflowEvent["actorType"],
    actorRef: row.actor_ref,
    stage: row.stage,
    round: row.round,
    payloadJson: row.payload_json,
    artifactRef: row.artifact_ref,
    idempotencyKey: row.idempotency_key,
    causationEventId: row.causation_event_id,
    ts: row.ts,
  };
}

export interface AppendWorkflowEventInput {
  issueId: string;
  workflowInstanceId?: string | null;
  workerSessionId?: string | null;
  type: WorkflowEventType;
  actorType: WorkflowEvent["actorType"];
  actorRef?: string | null;
  stage: string;
  round?: number | null;
  payload?: unknown;
  artifactRef?: string | null;
  idempotencyKey?: string | null;
  causationEventId?: string | null;
}

export function appendWorkflowEvent(input: AppendWorkflowEventInput): WorkflowEvent {
  const db = getDb();
  const row: WorkflowEventRow = {
    id: uuid(),
    issue_id: input.issueId,
    workflow_instance_id: input.workflowInstanceId ?? null,
    worker_session_id: input.workerSessionId ?? null,
    type: input.type,
    actor_type: input.actorType,
    actor_ref: input.actorRef ?? null,
    stage: input.stage,
    round: input.round ?? null,
    payload_json: input.payload !== undefined ? JSON.stringify(input.payload) : null,
    artifact_ref: input.artifactRef ?? null,
    idempotency_key: input.idempotencyKey ?? null,
    causation_event_id: input.causationEventId ?? null,
    ts: new Date().toISOString(),
  };
  // Idempotent on the provider-native key: a repeated delivery is a no-op that returns
  // the event already recorded for that key, not a duplicate row (PRD §9.3).
  const info = db
    .prepare(`
      INSERT INTO workflow_events (
        id, issue_id, workflow_instance_id, worker_session_id, type, actor_type, actor_ref,
        stage, round, payload_json, artifact_ref, idempotency_key, causation_event_id, ts
      ) VALUES (
        @id, @issue_id, @workflow_instance_id, @worker_session_id, @type, @actor_type, @actor_ref,
        @stage, @round, @payload_json, @artifact_ref, @idempotency_key, @causation_event_id, @ts
      )
      ON CONFLICT DO NOTHING
    `)
    .run(row);

  if (info.changes === 0 && input.idempotencyKey) {
    const existing = db
      .prepare("SELECT * FROM workflow_events WHERE idempotency_key = ?")
      .get(input.idempotencyKey) as WorkflowEventRow;
    return rowToEvent(existing);
  }
  return rowToEvent(row);
}

/** NOT-169: events for one worker session in durable insertion order (rowid), so
 * same-millisecond boundaries derive deterministically. */
export function listWorkflowEventsForSessionOrdered(workerSessionId: string): Array<{ event: WorkflowEvent; rowid: number }> {
  const rows = getDb()
    .prepare("SELECT rowid AS rid, * FROM workflow_events WHERE worker_session_id = ? ORDER BY rowid ASC")
    .all(workerSessionId) as Array<WorkflowEventRow & { rid: number }>;
  return rows.map((row) => ({ event: rowToEvent(row), rowid: row.rid }));
}

export function listWorkflowEventsForIssue(issueId: string): WorkflowEvent[] {
  const rows = getDb()
    .prepare("SELECT * FROM workflow_events WHERE issue_id = ? ORDER BY ts ASC")
    .all(issueId) as WorkflowEventRow[];
  return rows.map(rowToEvent);
}

/**
 * `workflow_events.id` is a TEXT (uuid) primary key, but SQLite still assigns every row
 * an implicit, strictly monotonically-increasing `rowid` in insertion order (this table
 * is never `WITHOUT ROWID` and nothing here ever deletes/reuses one). `ts` only has
 * millisecond precision and can collide between two events inserted in the same
 * millisecond (reproduced in review — a post-cutoff event with the same `ts` as the
 * cutoff was wrongly included by a `ts <=` comparison); `rowid` never does. Use this as
 * the stable ordering cursor for any window boundary, not `ts` comparisons.
 */
export function eventCursor(eventId: string): number | null {
  const row = getDb().prepare("SELECT rowid AS rid FROM workflow_events WHERE id = ?").get(eventId) as
    | { rid: number }
    | undefined;
  return row ? row.rid : null;
}

/**
 * The rowid cursor of a worker session's `worker.started` event — recorded in the same
 * transaction as `startSession` (worker-loop.ts), before that session's worktree setup
 * and deck bind, and before its own prompt (and this query) actually run. This is the
 * stable anchor `guidance.ts`'s `guidanceForNextSession` windows guidance around, instead
 * of the session's own `created_at`/`started_at` timestamps.
 */
/**
 * NOT-1308 repair: whether a session ever emitted the durable
 * `runner.queued` transition. A cross-session successor adopting the
 * predecessor's Runner job consults this (plus the predecessor's
 * `queued_at_runner` stamp) because the successor's own rows carry no
 * queue evidence — its first poll may already be terminal.
 */
export function hasRunnerQueuedEvent(workerSessionId: string): boolean {
  const row = getDb()
    .prepare("SELECT 1 AS one FROM workflow_events WHERE worker_session_id = ? AND type = 'runner.queued' LIMIT 1")
    .get(workerSessionId) as { one: number } | undefined;
  return row !== undefined;
}

export function workerStartedEventCursor(workerSessionId: string): number | null {
  const row = getDb()
    .prepare(
      "SELECT rowid AS rid FROM workflow_events WHERE worker_session_id = ? AND type = 'worker.started' ORDER BY rowid DESC LIMIT 1"
    )
    .get(workerSessionId) as { rid: number } | undefined;
  return row ? row.rid : null;
}

/**
 * `guidance.added` markdown for an issue, added after `sinceCursor` (exclusive) and no
 * later than `untilCursor` (inclusive, when given) — the raw material for NOT-64's
 * guidance injection. `sinceCursor` is null for an issue's very first session (nothing
 * has been shown yet, so every guidance event up to `untilCursor` applies). Both bounds
 * are `eventCursor`/`workerStartedEventCursor` values, not timestamps — see their doc
 * comments for why.
 */
export function listGuidanceMarkdownForIssue(
  issueId: string,
  sinceCursor: number | null,
  untilCursor?: number | null
): string[] {
  const rows = (
    untilCursor != null
      ? getDb()
          .prepare(
            "SELECT * FROM workflow_events WHERE issue_id = ? AND type = 'guidance.added' AND rowid > ? AND rowid <= ? ORDER BY rowid ASC"
          )
          .all(issueId, sinceCursor ?? 0, untilCursor)
      : getDb()
          .prepare(
            "SELECT * FROM workflow_events WHERE issue_id = ? AND type = 'guidance.added' AND rowid > ? ORDER BY rowid ASC"
          )
          .all(issueId, sinceCursor ?? 0)
  ) as WorkflowEventRow[];
  return rows
    .map((row) => {
      try {
        return (JSON.parse(row.payload_json ?? "{}") as { markdown?: string }).markdown ?? null;
      } catch {
        return null;
      }
    })
    .filter((m): m is string => !!m);
}

// ---------------------------------------------------------------------------
// NOT-1308: authenticated replayable workflow feed.
//
// A subscription is a cursor walk over `workflow_events`: `cursor` is the
// rowid (see `eventCursor` above for why rowid, not `ts`, is the stable
// monotonic token), and reconnecting with the last seen cursor replays only
// later transitions. Only durable transitions appear — mapped to a feed
// phase — and only a sanitized `reason` is copied out of a payload: raw
// logs, worktree paths, transcripts, and credential-shaped strings never
// leave this module. Retention may prune old rows (see
// `pruneWorkflowEventsBefore`); a cursor at or behind the prune gap is
// expired and reads answer `resync` with a snapshot instead of silently
// skipping the missing transitions. Authorization is the caller's to prove
// (the NOT-1307 bearer gate); this read model fails closed when told the
// caller is unauthorized, before reading or validating anything else.
// ---------------------------------------------------------------------------

/** Default heartbeat age after which a running session snapshot reads `stalled`. */
export const WORKFLOW_FEED_STALLED_AFTER_MS = 120_000;
export const WORKFLOW_FEED_DEFAULT_LIMIT = 100;
export const WORKFLOW_FEED_MAX_LIMIT = 500;

/** Raised when an unauthorized caller tries to subscribe to the feed. The
 * message is generic by design — it carries no payload, id, or credential. */
export class WorkflowFeedUnauthorizedError extends Error {
  constructor() {
    super("workflow feed subscription is not authorized");
    this.name = "WorkflowFeedUnauthorizedError";
  }
}

/** Raised for a malformed cursor/limit. Generic message, no reflected input. */
export class WorkflowFeedCursorError extends Error {
  constructor() {
    super("invalid workflow feed cursor");
    this.name = "WorkflowFeedCursorError";
  }
}

const FEED_EVENT_TYPES = [
  "runner.queued",
  "runner.started",
  "worker.started",
  "agent.started",
  "worker.deferred",
  "queue.enqueued",
  "operator_round.merged",
  "issue.completed",
] as const;

function parseFeedPayload(payloadJson: string | null): Record<string, unknown> {
  if (!payloadJson) return {};
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Closed allowlist of reason codes the feed may copy out of a payload. A
 * blocklist (length/control-char/keyword checks) is not a boundary: a raw
 * log line, filesystem path, or credential value without a blocked keyword
 * would pass it verbatim, and payloads variously carry all three in their
 * free-text `reason` fields (e.g. `worker.deferred` reasons are human-readable
 * cap/outage explanations). Only codes minted by producers as stable enums —
 * the feed's own phase codes, the `worker.deferred` deferral outcomes, and
 * the `HumanActionType` values carried as `actionType` — may reach
 * subscribers; everything else is dropped and the caller falls back to the
 * phase default or the next allowlisted field (`outcome`/`actionType`).
 */
const FEED_REASON_ALLOWLIST = new Set([
  // Feed-internal phase codes (snapshot + `runner.queued`/`runner.started`).
  "runner_capacity",
  "runner_running",
  "heartbeat_stale",
  "needs_human",
  "returned",
  "merged",
  "capacity_wait",
  "requeued",
  // `worker.deferred` deferral outcomes (coordinator/usage-cap-defer.ts).
  "usage_capped",
  "base_fetch_failed",
  "agent_unhealthy",
  "checks_pending",
  // `human_action.requested` action types (shared HumanActionType).
  "product_scope_decision",
  "policy_escalation",
  "attempts_exhausted",
  "final_review",
  "deck_interaction_required",
  "reflection_interaction_required",
  "outbound_delivery_interaction_required",
  "muse_capability",
  "operator_verification",
  "blocked_by_closed_blocker",
]);

function sanitizeFeedReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return FEED_REASON_ALLOWLIST.has(trimmed) ? trimmed : null;
}

function sanitizeFeedTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

function feedPhaseForEvent(row: WorkflowEventRow): WorkflowFeedPhase | null {
  if (row.type === "operator_round.merged" || row.type === "issue.completed") return "merged";
  if (row.stage === "needs_human") return "needs_human";
  if (row.type === "runner.queued") return "queued_at_runner";
  if (row.type === "runner.started" || row.type === "worker.started" || row.type === "agent.started") return "running";
  if (row.type === "worker.deferred" || row.type === "queue.enqueued") return "return";
  return null;
}

function rowToFeedEvent(row: WorkflowEventRow & { rid: number }): WorkflowFeedEvent | null {
  const phase = feedPhaseForEvent(row);
  if (!phase) return null;
  const payload = parseFeedPayload(row.payload_json);
  const queuedAtRunner =
    phase === "queued_at_runner" ? sanitizeFeedTimestamp(payload.queuedAtRunner) : null;
  let reason: string | null;
  switch (phase) {
    case "queued_at_runner":
      reason = sanitizeFeedReason(payload.reason) ?? "runner_capacity";
      break;
    case "needs_human":
      reason = sanitizeFeedReason(payload.actionType) ?? sanitizeFeedReason(payload.reason) ?? "needs_human";
      break;
    case "return":
      reason = sanitizeFeedReason(payload.reason) ?? sanitizeFeedReason(payload.outcome) ?? "returned";
      break;
    case "merged":
      reason = sanitizeFeedReason(payload.outcome) ?? "merged";
      break;
    default:
      reason = sanitizeFeedReason(payload.reason);
  }
  return {
    cursor: row.rid,
    id: row.id,
    issueId: row.issue_id,
    phase,
    type: row.type as WorkflowEventType,
    stage: row.stage,
    reason,
    actorType: row.actor_type as WorkflowEvent["actorType"],
    round: row.round,
    // The queued transition's timestamp is when the Runner queued the job,
    // so it matches `worker_sessions.queued_at_runner` in the API snapshot
    // even when the append landed a poll later.
    ts: queuedAtRunner ?? row.ts,
    queuedAtRunner,
  };
}

interface FeedIssueRow {
  id: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface FeedSessionRow {
  id: string;
  status: string;
  queued_at_runner: string | null;
  heartbeat_at: string | null;
  started_at: string | null;
  metadata_json: string | null;
  updated_at: string;
}

/** The Runner job state persisted on a session (`runnerState` in
 * `metadata_json`, written by coordinator/runner-spawn.ts), or null. */
function runnerStateFromMetadata(metadataJson: string | null): string | null {
  if (!metadataJson) return null;
  try {
    const meta = JSON.parse(metadataJson) as Record<string, unknown>;
    return typeof meta.runnerState === "string" ? meta.runnerState : null;
  } catch {
    return null;
  }
}

/**
 * Whether the issue's latest leased Runner job is still waiting for
 * capacity. Production order matters here: the coordinator calls
 * `startSession` (status `running`) and emits `worker.started` BEFORE the
 * remote spawn submits the job, so a session waiting at the Runner is a
 * `running` row with `queued_at_runner` stamped — session status alone
 * never proves the job left the queue. Evidence, in order: the latest
 * durable `runner.queued`/`runner.started` transition for the issue (a
 * `runner.started` after the last queue row means it left; cross-session
 * successors emit it under their own session), then — for rows written
 * before `runner.started` existed, where `running` was never emitted —
 * persisted `runnerState` on the queued session or a newer successor.
 */
function issueIsQueuedAtRunner(issueId: string, sessions: FeedSessionRow[]): boolean {
  const latestRunner = getDb()
    .prepare(
      `SELECT type, worker_session_id FROM workflow_events
       WHERE issue_id = ? AND type IN ('runner.queued', 'runner.started')
       ORDER BY rowid DESC LIMIT 1`
    )
    .get(issueId) as { type: string; worker_session_id: string | null } | undefined;
  if (latestRunner?.type === "runner.started") return false;
  if (latestRunner?.type === "runner.queued") {
    const queuedSession = sessions.find((s) => s.id === latestRunner.worker_session_id);
    // Legacy rows: the job left the queue but no `runner.started` was ever
    // emitted — a non-queued persisted state on the queued session (or on a
    // successor updated since) is the only evidence it is running.
    const leftQueueInMetadata = sessions.some((s) => {
      const state = runnerStateFromMetadata(s.metadata_json);
      if (!state || state === "queued") return false;
      return !queuedSession || s.updated_at >= queuedSession.updated_at;
    });
    return !leftQueueInMetadata;
  }
  return sessions.some(
    (s) =>
      s.queued_at_runner &&
      (runnerStateFromMetadata(s.metadata_json) === "queued" || s.status === "queued")
  );
}

function latestFeedEvent(issueId: string): WorkflowFeedEvent | null {
  const rows = getDb()
    .prepare(
      `SELECT rowid AS rid, * FROM workflow_events
       WHERE issue_id = ? AND (type IN (${FEED_EVENT_TYPES.map(() => "?").join(", ")}) OR stage = 'needs_human')
       ORDER BY rowid DESC LIMIT 50`
    )
    .all(issueId, ...FEED_EVENT_TYPES) as Array<WorkflowEventRow & { rid: number }>;
  for (const row of rows) {
    const event = rowToFeedEvent(row);
    if (event) return event;
  }
  return null;
}

/**
 * Current-state snapshot for one issue: the API snapshot's identity/status/
 * timestamps plus the derived feed phase. Precedence: terminal `merged`,
 * then `needs_human`, then `queued_at_runner` while the latest Runner job
 * still waits for capacity (see `issueIsQueuedAtRunner` — the session row
 * is already `running` by then in production), then the live session
 * (`stalled` when its heartbeat age exceeds `stalledAfterMs`, else
 * `running`), then the latest durable transition. `nowMs` is injectable
 * so tests (and virtual clocks) never sleep.
 */
export function getWorkflowFeedSnapshot(
  issueId: string,
  opts: { nowMs?: number; stalledAfterMs?: number } = {}
): WorkflowFeedSnapshot | null {
  const db = getDb();
  const issue = db.prepare("SELECT id, status, created_at, updated_at FROM issues WHERE id = ?").get(issueId) as
    | FeedIssueRow
    | undefined;
  if (!issue) return null;
  const maxRow = db
    .prepare("SELECT COALESCE(MAX(rowid), 0) AS max_rid FROM workflow_events WHERE issue_id = ?")
    .get(issueId) as { max_rid: number };
  const sessions = db
    .prepare(
      `SELECT id, status, queued_at_runner, heartbeat_at, started_at, metadata_json, updated_at FROM worker_sessions
       WHERE issue_id = ? ORDER BY created_at DESC LIMIT 20`
    )
    .all(issueId) as FeedSessionRow[];
  const queuedAtRunner = sessions.find((s) => s.queued_at_runner)?.queued_at_runner ?? null;
  const liveSession =
    sessions.find((s) => s.status === "running") ??
    sessions.find((s) => s.status === "queued" && s.queued_at_runner) ??
    null;
  const queuedAtRunnerNow = queuedAtRunner !== null && issueIsQueuedAtRunner(issueId, sessions);

  const nowMs = opts.nowMs ?? Date.now();
  const stalledAfterMs = opts.stalledAfterMs ?? WORKFLOW_FEED_STALLED_AFTER_MS;
  let phase: WorkflowFeedPhase | null = null;
  let reason: string | null = null;
  let ts = issue.updated_at;

  if (issue.status === "done") {
    phase = "merged";
    reason = "merged";
  } else if (issue.status === "needs_human") {
    phase = "needs_human";
    reason = "needs_human";
  } else if (queuedAtRunnerNow && queuedAtRunner) {
    // The session row is already `running` here in production (worker-loop
    // starts it before the remote spawn); the Runner evidence decides.
    phase = "queued_at_runner";
    reason = "runner_capacity";
    ts = queuedAtRunner;
  } else if (liveSession?.status === "running") {
    const heartbeatMs = liveSession.heartbeat_at ? Date.parse(liveSession.heartbeat_at) : NaN;
    if (!Number.isNaN(heartbeatMs) && nowMs - heartbeatMs > stalledAfterMs) {
      phase = "stalled";
      reason = "heartbeat_stale";
      ts = liveSession.heartbeat_at ?? ts;
    } else {
      phase = "running";
      ts = liveSession.started_at ?? ts;
    }
  }
  if (phase === "merged" || phase === "needs_human") {
    const latest = latestFeedEvent(issueId);
    if (latest && latest.phase === phase) {
      reason = latest.reason;
      ts = latest.ts;
    }
  } else if (!phase) {
    const latest = latestFeedEvent(issueId);
    if (latest) {
      phase = latest.phase;
      reason = latest.reason;
      ts = latest.ts;
    }
  }

  return {
    issueId: issue.id,
    status: issue.status,
    phase,
    reason,
    ts,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    queuedAtRunner,
    cursor: maxRow.max_rid,
  };
}

export interface ListWorkflowFeedOptions {
  /** Exclusive rowid cursor from a previous page; 0 (default) replays all retained transitions. */
  afterCursor?: number;
  limit?: number;
  /** Caller-proven authorization (NOT-1307). False fails closed before any read. */
  authorized: boolean;
  nowMs?: number;
  stalledAfterMs?: number;
}

/**
 * One replayable feed read for an issue. Throws
 * `WorkflowFeedUnauthorizedError` when `authorized` is false (nothing is read
 * or validated first) and `WorkflowFeedCursorError` for a malformed
 * cursor/limit. When `afterCursor` has expired — retention pruned rows that
 * followed it, detected as `afterCursor` behind the recorded pruned-through
 * cursor (or behind the earliest retained rowid - 1) —
 * returns a `resync` page carrying a snapshot and `nextCursor` at that
 * snapshot, so the following read yields only newer transitions.
 */
export function listWorkflowFeedForIssue(issueId: string, opts: ListWorkflowFeedOptions): WorkflowFeedPage {
  if (!opts.authorized) throw new WorkflowFeedUnauthorizedError();
  const afterCursor = opts.afterCursor ?? 0;
  const limit = opts.limit ?? WORKFLOW_FEED_DEFAULT_LIMIT;
  if (!Number.isInteger(afterCursor) || afterCursor < 0 || !Number.isInteger(limit) || limit < 1 || limit > WORKFLOW_FEED_MAX_LIMIT) {
    throw new WorkflowFeedCursorError();
  }
  const db = getDb();
  const issue = db.prepare("SELECT id FROM issues WHERE id = ?").get(issueId) as { id: string } | undefined;
  if (!issue) throw new Error("workflow feed issue not found");

  if (afterCursor > 0) {
    const minRow = db
      .prepare("SELECT MIN(rowid) AS min_rid FROM workflow_events WHERE issue_id = ?")
      .get(issueId) as { min_rid: number | null };
    const retention = db
      .prepare("SELECT pruned_through_cursor AS through FROM workflow_feed_retention WHERE issue_id = ?")
      .get(issueId) as { through: number } | undefined;
    if (minRow.min_rid === null || afterCursor < minRow.min_rid - 1 || (retention !== undefined && afterCursor < retention.through)) {
      const snapshot = getWorkflowFeedSnapshot(issueId, opts);
      return {
        kind: "resync",
        issueId,
        events: [],
        snapshot,
        nextCursor: snapshot?.cursor ?? afterCursor,
      };
    }
  }

  const rows = db
    .prepare(
      `SELECT rowid AS rid, * FROM workflow_events
       WHERE issue_id = ? AND rowid > ? AND (type IN (${FEED_EVENT_TYPES.map(() => "?").join(", ")}) OR stage = 'needs_human')
       ORDER BY rowid ASC LIMIT ?`
    )
    .all(issueId, afterCursor, ...FEED_EVENT_TYPES, limit) as Array<WorkflowEventRow & { rid: number }>;
  const events = rows
    .map(rowToFeedEvent)
    .filter((e): e is WorkflowFeedEvent => e !== null);
  return {
    kind: "events",
    issueId,
    events,
    snapshot: null,
    nextCursor: events.length ? events[events.length - 1].cursor : afterCursor,
  };
}

/**
 * Retention seam: delete this issue's feed rows up to and including
 * `upToCursor`. Only feed rows are pruned — non-feed operational history
 * (e.g. `guidance.added`, read by `listGuidanceMarkdownForIssue`) is kept.
 * Retained rows whose `causation_event_id` points at a pruned row are nulled
 * first so the self-FK never blocks the delete; retained-to-retained edges
 * are untouched. The newest row for the issue is always retained, so rowid
 * allocation stays monotonic, and the pruned-through cursor is recorded in
 * `workflow_feed_retention` so post-prune readers resync from a snapshot
 * (see `listWorkflowFeedForIssue`) instead of silently skipping transitions.
 * Returns the number of rows pruned.
 */
export function pruneWorkflowEventsBefore(issueId: string, upToCursor: number): number {
  if (!Number.isInteger(upToCursor) || upToCursor < 0) throw new WorkflowFeedCursorError();
  const db = getDb();
  const prunable = `issue_id = ? AND rowid <= ?
         AND rowid < (SELECT COALESCE(MAX(rowid), 0) FROM workflow_events WHERE issue_id = ?)
         AND (type IN (${FEED_EVENT_TYPES.map(() => "?").join(", ")}) OR stage = 'needs_human')`;
  const params = [issueId, upToCursor, issueId, ...FEED_EVENT_TYPES];
  return db.transaction((): number => {
    db.prepare(
      `UPDATE workflow_events SET causation_event_id = NULL
       WHERE causation_event_id IN (SELECT id FROM workflow_events WHERE ${prunable})
         AND id NOT IN (SELECT id FROM workflow_events WHERE ${prunable})`
    ).run(...params, ...params);
    const prunedThrough = (
      db.prepare(`SELECT MAX(rowid) AS rid FROM workflow_events WHERE ${prunable}`).get(...params) as { rid: number | null }
    ).rid;
    const info = db.prepare(`DELETE FROM workflow_events WHERE ${prunable}`).run(...params);
    if (prunedThrough !== null && info.changes > 0) {
      db.prepare(
        `INSERT INTO workflow_feed_retention (issue_id, pruned_through_cursor) VALUES (?, ?)
         ON CONFLICT(issue_id) DO UPDATE SET pruned_through_cursor = MAX(pruned_through_cursor, excluded.pruned_through_cursor)`
      ).run(issueId, prunedThrough);
    }
    return info.changes;
  })();
}
