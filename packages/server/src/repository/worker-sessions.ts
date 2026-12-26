// packages/server/src/repository/worker-sessions.ts
import type { CreateWorkerSessionInput, WorkerSession, WorkerSessionRole, WorkerSessionStatus } from "@agent-dealer/shared";
import { v4 as uuid } from "uuid";
import { getDb } from "../db/index.js";
import {
  TERMINAL_WORKER_SESSION_STATUSES,
  ensureSessionScratchDir,
  retireSessionScratch,
} from "../session-scratch.js";

interface WorkerSessionRow {
  id: string;
  issue_id: string;
  role: string;
  round: number;
  agent_id: string | null;
  runtime: string | null;
  model: string | null;
  budget_json: string | null;
  worktree_path: string | null;
  input_sha: string | null;
  status: string;
  session_ref: string | null;
  log_path: string | null;
  exit_code: number | null;
  error_json: string | null;
  metadata_json: string | null;
  profile_snapshot_json: string | null;
  process_pid: number | null;
  process_owner: string | null;
  process_started_at: string | null;
  deck_correlation_id: string | null;
  queued_at_runner: string | null;
  created_at: string;
  started_at: string | null;
  heartbeat_at: string | null;
  completed_at: string | null;
  updated_at: string;
}

function rowToSession(row: WorkerSessionRow): WorkerSession {
  return {
    id: row.id,
    issueId: row.issue_id,
    role: row.role as WorkerSessionRole,
    round: row.round,
    agentId: row.agent_id,
    runtime: row.runtime as WorkerSession["runtime"],
    model: row.model,
    budgetJson: row.budget_json,
    worktreePath: row.worktree_path,
    inputSha: row.input_sha,
    status: row.status as WorkerSessionStatus,
    sessionRef: row.session_ref,
    logPath: row.log_path,
    exitCode: row.exit_code,
    errorJson: row.error_json,
    metadataJson: row.metadata_json,
    profileSnapshotJson: row.profile_snapshot_json,
    processPid: row.process_pid,
    processOwner: row.process_owner,
    processStartedAt: row.process_started_at,
    deckCorrelationId: row.deck_correlation_id ?? null,
    queuedAtRunner: row.queued_at_runner ?? null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
    completedAt: row.completed_at,
    updatedAt: row.updated_at,
  };
}

export function createWorkerSession(input: CreateWorkerSessionInput): WorkerSession {
  const db = getDb();
  const now = new Date().toISOString();
  const row: WorkerSessionRow = {
    id: uuid(),
    issue_id: input.issueId,
    role: input.role,
    round: input.round,
    agent_id: input.agentId,
    runtime: input.runtime,
    model: input.model ?? null,
    budget_json: input.budgetJson ?? null,
    worktree_path: null,
    input_sha: input.inputSha ?? null,
    status: "queued",
    session_ref: null,
    log_path: null,
    exit_code: null,
    error_json: null,
    metadata_json: input.metadataJson ?? null,
    profile_snapshot_json: input.profileSnapshotJson ?? null,
    process_pid: null,
    process_owner: null,
    process_started_at: null,
    // NOT-305: one opaque Deck correlation UUID per session, persisted before spawn so
    // every runtime launch config can carry it as observability metadata.
    deck_correlation_id: uuid(),
    queued_at_runner: null,
    created_at: now,
    started_at: null,
    heartbeat_at: null,
    completed_at: null,
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO worker_sessions (
      id, issue_id, role, round, agent_id, runtime, model, budget_json, worktree_path,
      input_sha, status, session_ref, log_path, exit_code, error_json, metadata_json,
      profile_snapshot_json, process_pid, process_owner, process_started_at, deck_correlation_id, queued_at_runner, created_at, started_at, heartbeat_at,
      completed_at, updated_at
    ) VALUES (
      @id, @issue_id, @role, @round, @agent_id, @runtime, @model, @budget_json, @worktree_path,
      @input_sha, @status, @session_ref, @log_path, @exit_code, @error_json, @metadata_json,
      @profile_snapshot_json, @process_pid, @process_owner, @process_started_at, @deck_correlation_id, @queued_at_runner, @created_at, @started_at, @heartbeat_at,
      @completed_at, @updated_at
    )
  `).run(row);
  return rowToSession(row);
}

/**
 * NOT-305: returns the session's Deck correlation UUID, assigning and persisting one
 * when a pre-feature row has none. New rows always carry one from creation; this only
 * repairs rows written before the column existed so their launch configs and receipts
 * still correlate. Returns null when the session does not exist.
 */
export function getOrAssignSessionCorrelationId(id: string): string | null {
  const current = getWorkerSession(id);
  if (!current) return null;
  if (current.deckCorrelationId) return current.deckCorrelationId;
  const correlationId = uuid();
  getDb()
    .prepare("UPDATE worker_sessions SET deck_correlation_id = ?, updated_at = ? WHERE id = ?")
    .run(correlationId, new Date().toISOString(), id);
  return correlationId;
}

export function getWorkerSession(id: string): WorkerSession | null {
  const row = getDb().prepare("SELECT * FROM worker_sessions WHERE id = ?").get(id) as
    | WorkerSessionRow
    | undefined;
  return row ? rowToSession(row) : null;
}

export function listWorkerSessionsForIssue(issueId: string): WorkerSession[] {
  const rows = getDb()
    .prepare("SELECT * FROM worker_sessions WHERE issue_id = ? ORDER BY created_at ASC")
    .all(issueId) as WorkerSessionRow[];
  return rows.map(rowToSession);
}

/**
 * NOT-1442: every worker session bound to one agent profile, newest activity
 * first — agent health reads the most recent Runner job to surface a Runner
 * deck refusal (`deck_refused`) without listing Deck's decks.
 */
export function listWorkerSessionsForAgent(agentId: string): WorkerSession[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM worker_sessions
       WHERE agent_id = ?
       ORDER BY COALESCE(completed_at, started_at, created_at) DESC, created_at DESC, rowid DESC`
    )
    .all(agentId) as WorkerSessionRow[];
  return rows.map(rowToSession);
}

/** The only columns agent health's `deck_refused` check reads (repair round 2). */
export interface WorkerSessionDeckEvidence {
  profileSnapshotJson: string | null;
  errorJson: string | null;
  metadataJson: string | null;
  startedAt: string | null;
  queuedAtRunner: string | null;
}

/**
 * Repair round 2: bounded, column-narrowed evidence read for agent health —
 * newest first, at most `limit` rows, only the columns the refusal check
 * uses. (The full-history `SELECT *` per agent on every health read grew
 * with session history; `idx_worker_sessions_agent` backs the filter.)
 */
export function listWorkerSessionDeckEvidenceForAgent(
  agentId: string,
  limit = 100
): WorkerSessionDeckEvidence[] {
  const safeLimit = Math.max(1, Math.floor(limit));
  const rows = getDb()
    .prepare(
      `SELECT profile_snapshot_json, error_json, metadata_json, started_at, queued_at_runner
       FROM worker_sessions
       WHERE agent_id = ?
       ORDER BY COALESCE(completed_at, started_at, created_at) DESC, created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(agentId, safeLimit) as Array<{
    profile_snapshot_json: string | null;
    error_json: string | null;
    metadata_json: string | null;
    started_at: string | null;
    queued_at_runner: string | null;
  }>;
  return rows.map((row) => ({
    profileSnapshotJson: row.profile_snapshot_json,
    errorJson: row.error_json,
    metadataJson: row.metadata_json,
    startedAt: row.started_at,
    queuedAtRunner: row.queued_at_runner,
  }));
}

/**
 * NOT-1548: session-metadata markers for the reviewer verdict streak. The
 * reviewer effect stamps exactly one per reviewer session at its final
 * classification: `reviewerVerdictAt` when a turn produced a parseable JSON
 * verdict, `reviewerNoVerdictAt` when the attempt ended
 * `session_failed`/`reviewer_no_verdict` (first turn and the one follow-up
 * both without a parseable verdict). Agent health derives the consecutive
 * no-verdict streak from these markers, newest session first.
 */
export const REVIEWER_VERDICT_AT_METADATA_KEY = "reviewerVerdictAt";
export const REVIEWER_NO_VERDICT_AT_METADATA_KEY = "reviewerNoVerdictAt";

/** The only column the NOT-1548 streak derivation reads. */
export interface WorkerSessionReviewerOutcomeEvidence {
  metadataJson: string | null;
}

/**
 * NOT-1548: bounded, column-narrowed reviewer-outcome evidence for agent
 * health — reviewer sessions for one agent, newest activity first, at most
 * `limit` rows (same ordering as the deck evidence read above).
 */
export function listWorkerSessionReviewerOutcomeEvidenceForAgent(
  agentId: string,
  limit = 100
): WorkerSessionReviewerOutcomeEvidence[] {
  const safeLimit = Math.max(1, Math.floor(limit));
  const rows = getDb()
    .prepare(
      `SELECT metadata_json FROM worker_sessions
       WHERE agent_id = ? AND role = 'reviewer'
       ORDER BY COALESCE(completed_at, started_at, created_at) DESC, created_at DESC, rowid DESC
       LIMIT ?`
    )
    .all(agentId, safeLimit) as Array<{ metadata_json: string | null }>;
  return rows.map((row) => ({ metadataJson: row.metadata_json }));
}

// NOT-59: the worker-session execution-record lifecycle. The durable lease/retry contract
// lives on `work_items` (repository/work-items.ts) — this is the evidence record the effect
// worker updates alongside it: running → done/failed, with heartbeat while it runs.

/** Compare-and-set queued → running for the session the effect worker just picked up. */
export function startSession(id: string): WorkerSession | null {
  const now = new Date().toISOString();
  const info = getDb()
    .prepare(
      `UPDATE worker_sessions SET status = 'running', started_at = ?, heartbeat_at = ?, updated_at = ?
       WHERE id = ? AND status = 'queued'`
    )
    .run(now, now, now, id);
  if (info.changes === 0) return null;
  // NOT-728: the session's scratch root. Best-effort — a scratch failure must never
  // fail the start (every spawn re-ensures it anyway, which also covers a restart
  // that swept the dir while the session stayed `running`).
  try {
    ensureSessionScratchDir(id);
  } catch (err) {
    console.error("[worker-sessions] session scratch", id, err);
  }
  return getWorkerSession(id);
}

/** Refreshes the running session's heartbeat — mirrors the work-item lease refresh. */
export function heartbeatSession(id: string): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      "UPDATE worker_sessions SET heartbeat_at = ?, updated_at = ? WHERE id = ? AND status = 'running'"
    )
    .run(now, now, id);
}

export interface PatchRunningSessionInput {
  worktreePath?: string | null;
  logPath?: string | null;
  sessionRef?: string | null;
}

/**
 * NOT-172: persist the worktree HEAD observed at session start as the session's
 * input SHA — the baseline the 10-second sampler diffs HEAD against for the
 * first-commit checkpoint. Developer work items are never enqueued with an
 * input SHA (only reviewer enqueues set one), so without this the sampler has
 * nothing to diff against and never fires. Set-once (only when currently NULL)
 * so a coordinator restart re-entrant into the same session keeps the original
 * baseline instead of moving it, and queued reviewer SHAs are never overwritten.
 */
export function setSessionInputSha(id: string, sha: string): WorkerSession | null {
  getDb()
    .prepare(
      `UPDATE worker_sessions SET input_sha = ?, updated_at = ?
       WHERE id = ? AND input_sha IS NULL`
    )
    .run(sha, new Date().toISOString(), id);
  return getWorkerSession(id);
}

/** Mid-session bookkeeping for the live strip (worktree / log path) — running only. */
export function patchRunningSession(id: string, patch: PatchRunningSessionInput): WorkerSession | null {
  const current = getWorkerSession(id);
  if (!current || current.status !== "running") return current;
  const now = new Date().toISOString();
  getDb()
    .prepare(`
      UPDATE worker_sessions SET
        worktree_path = @worktree_path,
        log_path = @log_path,
        session_ref = @session_ref,
        updated_at = @updated_at
      WHERE id = @id AND status = 'running'
    `)
    .run({
      id,
      worktree_path: patch.worktreePath !== undefined ? patch.worktreePath : current.worktreePath,
      log_path: patch.logPath !== undefined ? patch.logPath : current.logPath,
      session_ref: patch.sessionRef !== undefined ? patch.sessionRef : current.sessionRef,
      updated_at: now,
    });
  return getWorkerSession(id);
}

/**
 * Records the pid of the CLI this session just spawned, the identity of the coordinator
 * process that owns it (NOT-124), and that pid's OS-reported start time (NOT-131).
 * Recovery reads the triple back to verify a worker is really gone before presuming it
 * dead, instead of inferring death from an expired lease alone.
 *
 * The start time is what makes the pid survive a coordinator restart as evidence: without
 * it a successor has only the owner, which never matches again, so every live worker read
 * as "no evidence" and was reclaimed while its CLI was still running. `startTime` may be
 * null when `ps` cannot report one — that degrades to the pre-NOT-131 behaviour for this
 * session rather than asserting anything false about it.
 *
 * `running` only — a session that already went terminal has nothing live to point at.
 */
export function recordSessionProcess(
  id: string,
  pid: number,
  owner: string,
  startTime: string | null = null
): void {
  getDb()
    .prepare(
      `UPDATE worker_sessions SET process_pid = ?, process_owner = ?, process_started_at = ?, updated_at = ?
       WHERE id = ? AND status = 'running'`
    )
    .run(pid, owner, startTime, new Date().toISOString(), id);
}

/**
 * NOT-307: shallow-merges `patch` into the session's `metadata_json` (read +
 * JSON-merge + write; unparseable existing content restarts from `{}`). Works on
 * any status — the Muse lane records stall evidence right after spawn, before the
 * terminal `completeSession`. No-op for unknown ids; never throws for malformed
 * JSON. Callers needing atomicity should not use this (it is best-effort evidence).
 */
export function mergeSessionMetadata(id: string, patch: Record<string, unknown>): void {
  const current = getWorkerSession(id);
  if (!current) return;
  let base: Record<string, unknown> = {};
  if (current.metadataJson) {
    try {
      const parsed: unknown = JSON.parse(current.metadataJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = parsed as Record<string, unknown>;
      }
    } catch {
      base = {};
    }
  }
  getDb()
    .prepare("UPDATE worker_sessions SET metadata_json = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify({ ...base, ...patch }), new Date().toISOString(), id);
}

/**
 * NOT-1302: stamp the first time a remote leased attempt was observed queued
 * at the Runner. Set-once (`WHERE queued_at_runner IS NULL`) so later polls
 * and restarts keep the original capacity-wait start. Best-effort evidence:
 * an unknown session id is a no-op, never a throw into the spawn loop.
 */
export function recordRunnerQueuedAt(id: string, atIso: string): void {
  getDb()
    .prepare(
      "UPDATE worker_sessions SET queued_at_runner = ?, updated_at = ? WHERE id = ? AND queued_at_runner IS NULL"
    )
    .run(atIso, new Date().toISOString(), id);
}

/**
 * NOT-1315 (repair): durable Runner-placement marker. `worker-loop` stamps
 * it on the session in the same transaction that creates, binds and starts
 * the session — BEFORE the health checks, worktree/deck setup and the
 * eventual Runner submit (`persistRunnerState` in `createRemoteSpawn`).
 * A coordinator crash in that window therefore leaves a session that is
 * Runner-required but has no Runner job yet; startup recovery must tell
 * that apart from a drained legacy local attempt (a pre-marker row with
 * no placement and no job), which `rejectLegacyStartupWorkers` rejects.
 * A placement-only session is left to lease-expiry reclaim
 * (`recoverCoordinator`), never startup-killed. Sessions created outside
 * the worker loop (tests, migrations) carry no marker unless stamped.
 */
export const RUNNER_PLACEMENT_METADATA_KEY = "runnerPlacement";
export const RUNNER_REQUIRED_PLACEMENT = "required";

/** Stamp the durable Runner-required placement marker on a session. */
export function stampRunnerRequiredPlacement(id: string): void {
  mergeSessionMetadata(id, { [RUNNER_PLACEMENT_METADATA_KEY]: RUNNER_REQUIRED_PLACEMENT });
}

/** True when the session carries the durable Runner-required placement marker. */
export function hasRunnerRequiredPlacement(
  session: Pick<WorkerSession, "metadataJson"> | null | undefined
): boolean {
  if (!session?.metadataJson) return false;
  try {
    const meta = JSON.parse(session.metadataJson) as Record<string, unknown>;
    return meta[RUNNER_PLACEMENT_METADATA_KEY] === RUNNER_REQUIRED_PLACEMENT;
  } catch {
    return false;
  }
}

/** Most recent still-running session for an issue — drives the Issue Detail live strip. */
export function getActiveWorkerSessionForIssue(issueId: string): WorkerSession | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM worker_sessions
       WHERE issue_id = ? AND status = 'running'
       ORDER BY started_at DESC, created_at DESC
       LIMIT 1`
    )
    .get(issueId) as WorkerSessionRow | undefined;
  return row ? rowToSession(row) : null;
}

/**
 * Latest terminal session that recorded a failure reason (NOT-113 detail strip).
 * Prefers failed/timed_out; also includes done/cancelled rows that still carry errorJson
 * (e.g. dirty_worktree completions that preserve the worktree but surface auth death).
 */
export function getLatestFailedWorkerSessionForIssue(issueId: string): WorkerSession | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM worker_sessions
       WHERE issue_id = ?
         AND error_json IS NOT NULL
         AND status IN ('failed', 'timed_out', 'done', 'cancelled')
       ORDER BY COALESCE(completed_at, updated_at) DESC, created_at DESC
       LIMIT 1`
    )
    .get(issueId) as WorkerSessionRow | undefined;
  return row ? rowToSession(row) : null;
}

export interface CompleteSessionPatch {
  status: Extract<WorkerSessionStatus, "done" | "failed" | "timed_out" | "cancelled">;
  exitCode?: number | null;
  errorJson?: string | null;
  sessionRef?: string | null;
  logPath?: string | null;
  worktreePath?: string | null;
}

const SESSION_TERMINAL = [...TERMINAL_WORKER_SESSION_STATUSES] as Array<
  Extract<WorkerSessionStatus, "done" | "failed" | "timed_out" | "cancelled">
>;

/**
 * Finalises a session — but only from a non-terminal state. If recovery already marked a
 * zombie attempt's session `failed`, that attempt's own late completion is a no-op and
 * returns the row unchanged, so it can't overwrite recovery's error/timestamp.
 *
 * NOT-728: every terminal transition also removes the session's scratch dir
 * best-effort (success, failure, abort, infra failure and restart recovery all
 * funnel through here), so worker debris never outlives the session.
 */
function isTerminalSession(id: string): boolean {
  const row = getWorkerSession(id);
  return row !== null && row !== undefined && TERMINAL_WORKER_SESSION_STATUSES.has(row.status);
}

export function completeSession(id: string, patch: CompleteSessionPatch): WorkerSession {
  const current = getWorkerSession(id);
  if (!current) throw new Error(`Worker session not found: ${id}`);
  if ((SESSION_TERMINAL as readonly string[]).includes(current.status)) {
    // Abort can record cancellation before the worker exits and recreates its scratch.
    // A late completion cleans it up again while preserving the original terminal row.
    retireSessionScratch(id, { isTerminal: () => isTerminalSession(id) });
    return current;
  }
  const now = new Date().toISOString();
  getDb()
    .prepare(`
      UPDATE worker_sessions SET
        status = @status,
        exit_code = @exit_code,
        error_json = @error_json,
        session_ref = @session_ref,
        log_path = @log_path,
        worktree_path = @worktree_path,
        completed_at = @completed_at,
        updated_at = @updated_at
      WHERE id = @id AND status NOT IN ('done', 'failed', 'timed_out', 'cancelled')
    `)
    .run({
      id,
      status: patch.status,
      exit_code: patch.exitCode !== undefined ? patch.exitCode : current.exitCode,
      error_json: patch.errorJson !== undefined ? patch.errorJson : current.errorJson,
      session_ref: patch.sessionRef !== undefined ? patch.sessionRef : current.sessionRef,
      log_path: patch.logPath !== undefined ? patch.logPath : current.logPath,
      worktree_path: patch.worktreePath !== undefined ? patch.worktreePath : current.worktreePath,
      completed_at: now,
      updated_at: now,
    });
  const updated = getWorkerSession(id);
  if (!updated) throw new Error(`Worker session vanished: ${id}`);
  // NOT-728: the session is terminal — its scratch root is garbage. NOT-787: its
  // process tree (anything still holding the session TMPDIR) is stopped first and
  // the dir removed only after; deferred past this call (and any enclosing
  // transaction) when something is still running. Best-effort, never throwing.
  retireSessionScratch(id, { isTerminal: () => isTerminalSession(id) });
  return updated;
}
