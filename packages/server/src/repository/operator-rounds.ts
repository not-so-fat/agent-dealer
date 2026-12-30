// packages/server/src/repository/operator-rounds.ts
//
// NOT-961: persistence for the one automatic operator round per issue and the
// lineage of the follow-up / replacement issues it files.
import {
  OperatorRoundReport,
  type OperatorRoundOutcome,
  type OperatorRoundSummary,
} from "@agent-dealer/shared";
import type { ReviewerFinding } from "../coordinator/reviewer-result.js";
import { v4 as uuid } from "uuid";
import { getDb } from "../db/index.js";
import { redactOperatorReport, redactSensitive } from "../coordinator/operator-redact.js";

export type OperatorRoundTrigger = "changes_requested" | "bare_escalation";

/** The last review's findings, frozen on the round (what the operator session classifies). */
export type OperatorCarriedFinding = Pick<
  ReviewerFinding,
  "fingerprint" | "severity" | "title" | "rationale"
> & { file?: string | null; line?: number | null };

/** A sandbox-unavailable command a `[ci]` criterion owns, deferred to the PR-checks gate at `headSha`. */
export interface OperatorDeferredToCiCommand {
  command: string;
  summary: string;
  headSha: string;
}

export interface OperatorRound {
  id: string;
  issueId: string;
  workflowInstanceId: string;
  workItemId: string | null;
  trigger: OperatorRoundTrigger;
  outcome: OperatorRoundOutcome;
  findings: OperatorCarriedFinding[];
  startHeadSha: string | null;
  validatedHeadSha: string | null;
  report: OperatorRoundReport | null;
  holdReason: string | null;
  filingAttempts: number;
  /** NOT-1008: corrected-report re-asks spent on this round (0 or 1, persisted so a restart/replay never re-asks twice). */
  reportReaskAttempts: number;
  /** NOT-1008: payload-free validation error the single re-ask prompt carries. */
  reportReaskError: string | null;
  /** NOT-1008: latest extraction error, so a publish-only replay still classifies a schema-failed report. */
  reportError: string | null;
  /** Sandbox-unavailable commands owned by a `[ci]` criterion, deferred to CI at the verified head. */
  deferredToCi: OperatorDeferredToCiCommand[];
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: string;
  issue_id: string;
  workflow_instance_id: string;
  work_item_id: string | null;
  trigger: string;
  outcome: string;
  findings_json: string;
  start_head_sha: string | null;
  validated_head_sha: string | null;
  report_json: string | null;
  hold_reason: string | null;
  filing_attempts: number;
  report_reask_attempts: number;
  report_reask_error: string | null;
  report_error: string | null;
  deferred_to_ci_json: string | null;
  created_at: string;
  updated_at: string;
}

function parseReport(json: string | null): OperatorRoundReport | null {
  if (!json) return null;
  try {
    const parsed = OperatorRoundReport.safeParse(JSON.parse(json));
    return parsed.success ? redactOperatorReport(parsed.data) : null;
  } catch {
    return null;
  }
}

function parseDeferredToCi(json: string | null | undefined): OperatorDeferredToCiCommand[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (c): c is OperatorDeferredToCiCommand =>
        !!c &&
        typeof c === "object" &&
        typeof (c as { command?: unknown }).command === "string" &&
        typeof (c as { summary?: unknown }).summary === "string" &&
        typeof (c as { headSha?: unknown }).headSha === "string"
    );
  } catch {
    return [];
  }
}

function rowTo(row: Row): OperatorRound {
  let findings: OperatorCarriedFinding[] = [];
  try {
    const parsed = JSON.parse(row.findings_json) as unknown;
    if (Array.isArray(parsed)) findings = parsed as OperatorCarriedFinding[];
  } catch {
    findings = [];
  }
  return {
    id: row.id,
    issueId: row.issue_id,
    workflowInstanceId: row.workflow_instance_id,
    workItemId: row.work_item_id,
    trigger: row.trigger as OperatorRoundTrigger,
    outcome: row.outcome as OperatorRoundOutcome,
    findings,
    startHeadSha: row.start_head_sha,
    validatedHeadSha: row.validated_head_sha,
    report: parseReport(row.report_json),
    holdReason: row.hold_reason,
    filingAttempts: row.filing_attempts,
    reportReaskAttempts: row.report_reask_attempts ?? 0,
    reportReaskError: row.report_reask_error ?? null,
    reportError: row.report_error ?? null,
    deferredToCi: parseDeferredToCi(row.deferred_to_ci_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getOperatorRoundForIssue(issueId: string): OperatorRound | null {
  const row = getDb().prepare(`SELECT * FROM operator_rounds WHERE issue_id = ?`).get(issueId) as Row | undefined;
  return row ? rowTo(row) : null;
}

/**
 * Inserts the issue's one operator round. Returns null when a round already exists —
 * the UNIQUE(issue_id) index is the single-dispatch guard, so a duplicate or replayed
 * reviewer completion can never open a second round.
 */
export function createOperatorRound(input: {
  issueId: string;
  workflowInstanceId: string;
  trigger: OperatorRoundTrigger;
  findings: OperatorCarriedFinding[];
  startHeadSha: string | null;
}): OperatorRound | null {
  const now = new Date().toISOString();
  const id = uuid();
  const result = getDb()
    .prepare(
      `INSERT OR IGNORE INTO operator_rounds (
         id, issue_id, workflow_instance_id, work_item_id, trigger, outcome, findings_json,
         start_head_sha, validated_head_sha, report_json, hold_reason, filing_attempts,
         report_reask_attempts, report_reask_error, report_error, created_at, updated_at
       ) VALUES (?, ?, ?, NULL, ?, 'running', ?, ?, NULL, NULL, NULL, 0, 0, NULL, NULL, ?, ?)`
    )
    .run(
      id,
      input.issueId,
      input.workflowInstanceId,
      input.trigger,
      JSON.stringify(input.findings),
      input.startHeadSha,
      now,
      now
    );
  if (result.changes === 0) return null;
  return getOperatorRoundForIssue(input.issueId);
}

export function updateOperatorRound(
  issueId: string,
  patch: Partial<{
    workItemId: string | null;
    outcome: OperatorRoundOutcome;
    validatedHeadSha: string | null;
    report: OperatorRoundReport | null;
    holdReason: string | null;
    filingAttempts: number;
    reportReaskAttempts: number;
    reportReaskError: string | null;
    reportError: string | null;
    deferredToCi: OperatorDeferredToCiCommand[] | null;
  }>
): OperatorRound | null {
  const sets: string[] = [];
  const params: unknown[] = [];
  if ("workItemId" in patch) {
    sets.push("work_item_id = ?");
    params.push(patch.workItemId ?? null);
  }
  if (patch.outcome) {
    sets.push("outcome = ?");
    params.push(patch.outcome);
  }
  if ("validatedHeadSha" in patch) {
    sets.push("validated_head_sha = ?");
    params.push(patch.validatedHeadSha ?? null);
  }
  if ("report" in patch) {
    sets.push("report_json = ?");
    // Redacted on every write — a raw session report never reaches the DB, API or UI.
    params.push(patch.report ? JSON.stringify(redactOperatorReport(patch.report)) : null);
  }
  if ("holdReason" in patch) {
    sets.push("hold_reason = ?");
    params.push(patch.holdReason ?? null);
  }
  if (typeof patch.filingAttempts === "number") {
    sets.push("filing_attempts = ?");
    params.push(patch.filingAttempts);
  }
  if (typeof patch.reportReaskAttempts === "number") {
    sets.push("report_reask_attempts = ?");
    params.push(patch.reportReaskAttempts);
  }
  if ("reportReaskError" in patch) {
    sets.push("report_reask_error = ?");
    params.push(patch.reportReaskError ?? null);
  }
  if ("reportError" in patch) {
    sets.push("report_error = ?");
    params.push(patch.reportError ?? null);
  }
  if ("deferredToCi" in patch) {
    sets.push("deferred_to_ci_json = ?");
    // Redacted on every write, like the report — session text never reaches the DB raw.
    params.push(
      patch.deferredToCi
        ? JSON.stringify(
            patch.deferredToCi.map((c) => ({
              command: redactSensitive(c.command),
              summary: redactSensitive(c.summary),
              headSha: redactSensitive(c.headSha),
            }))
          )
        : null
    );
  }
  if (sets.length === 0) return getOperatorRoundForIssue(issueId);
  sets.push("updated_at = ?");
  params.push(new Date().toISOString());
  getDb()
    .prepare(`UPDATE operator_rounds SET ${sets.join(", ")} WHERE issue_id = ?`)
    .run(...params, issueId);
  return getOperatorRoundForIssue(issueId);
}

/**
 * NOT-1008: atomically spends the round's one corrected-report re-ask. The
 * `report_reask_attempts = 0` guard makes concurrent or replayed handoffs lose
 * cleanly — only the winner (inside the caller's transaction, together with the
 * enqueued re-ask item) ever proceeds. Returns false when the re-ask is spent.
 */
export function reserveOperatorReportReask(issueId: string, error: string): boolean {
  const result = getDb()
    .prepare(
      `UPDATE operator_rounds
       SET report_reask_attempts = report_reask_attempts + 1, report_reask_error = ?, updated_at = ?
       WHERE issue_id = ? AND report_reask_attempts = 0`
    )
    .run(error, new Date().toISOString(), issueId);
  return result.changes > 0;
}

/** Linked children of `parentIssueId`, keyed by the finding (or `replacement`) they cover. */
export function listOperatorFollowUps(parentIssueId: string): Array<{ findingKey: string; childIssueId: string }> {
  const rows = getDb()
    .prepare(
      `SELECT finding_key, child_issue_id FROM operator_follow_ups WHERE parent_issue_id = ? ORDER BY created_at, rowid`
    )
    .all(parentIssueId) as Array<{ finding_key: string; child_issue_id: string }>;
  return rows.map((r) => ({ findingKey: r.finding_key, childIssueId: r.child_issue_id }));
}

export function getOperatorFollowUp(parentIssueId: string, findingKey: string): string | null {
  const row = getDb()
    .prepare(`SELECT child_issue_id FROM operator_follow_ups WHERE parent_issue_id = ? AND finding_key = ?`)
    .get(parentIssueId, findingKey) as { child_issue_id: string } | undefined;
  return row?.child_issue_id ?? null;
}

/** Persists one child link. Returns the existing child when the (parent, finding) pair is already linked. */
export function linkOperatorFollowUp(parentIssueId: string, findingKey: string, childIssueId: string): string {
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO operator_follow_ups (parent_issue_id, finding_key, child_issue_id, created_at)
       VALUES (?, ?, ?, ?)`
    )
    .run(parentIssueId, findingKey, childIssueId, new Date().toISOString());
  return getOperatorFollowUp(parentIssueId, findingKey) ?? childIssueId;
}

/**
 * The stable idempotency key for filing (parent, finding). Persisted BEFORE any child is
 * created and returned unchanged on every replay: the Dealer child is created with this
 * UUID as its id (and the Linear sub-issue with it as its Linear id), so a crash or DB
 * failure between creating a child and linking it never yields a second child.
 */
export function reserveOperatorFollowUpKey(parentIssueId: string, findingKey: string): string {
  const db = getDb();
  db.prepare(
    `INSERT OR IGNORE INTO operator_follow_up_intents (parent_issue_id, finding_key, idempotency_key, created_at)
     VALUES (?, ?, ?, ?)`
  ).run(parentIssueId, findingKey, uuid(), new Date().toISOString());
  const row = db
    .prepare(`SELECT idempotency_key FROM operator_follow_up_intents WHERE parent_issue_id = ? AND finding_key = ?`)
    .get(parentIssueId, findingKey) as { idempotency_key: string };
  return row.idempotency_key;
}

/** `operatorParentId` for each of `childIssueIds` that an operator round filed. */
export function operatorParentIdsFor(childIssueIds: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (childIssueIds.length === 0) return out;
  const db = getDb();
  // Chunk to stay well under SQLite's bound-parameter limit.
  for (let i = 0; i < childIssueIds.length; i += 500) {
    const chunk = childIssueIds.slice(i, i + 500);
    const rows = db
      .prepare(
        `SELECT child_issue_id, parent_issue_id FROM operator_follow_ups WHERE child_issue_id IN (${chunk
          .map(() => "?")
          .join(",")})`
      )
      .all(...chunk) as Array<{ child_issue_id: string; parent_issue_id: string }>;
    for (const r of rows) out.set(r.child_issue_id, r.parent_issue_id);
  }
  return out;
}

/** API projection — `followUpIds` excludes a spec-exception replacement (it is not a follow-up). */
export function operatorRoundSummary(issueId: string): OperatorRoundSummary | null {
  const round = getOperatorRoundForIssue(issueId);
  if (!round) return null;
  return {
    id: round.id,
    trigger: round.trigger,
    outcome: round.outcome,
    followUpIds: listOperatorFollowUps(issueId)
      .filter((f) => f.findingKey !== OPERATOR_REPLACEMENT_KEY)
      .map((f) => f.childIssueId),
    validatedHeadSha: round.validatedHeadSha,
    holdReason: round.holdReason,
    report: round.report,
    createdAt: round.createdAt,
    updatedAt: round.updatedAt,
  };
}

/** finding_key used for a spec-exception's corrected replacement issue. */
export const OPERATOR_REPLACEMENT_KEY = "__replacement__";
