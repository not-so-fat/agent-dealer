// A done or closed issue never keeps an open human action.
//
// When an issue reaches a terminal state (done/closed) every other open
// human action on it is obsolete: the workflow is finished, no resolve
// choice can advance it, and the dashboard would keep showing a hold on
// finished work. Those leftovers are dismissed by system in the same
// transaction as the terminal transition (callers invoke the sweep from
// inside their transaction), and a startup/recovery backfill clears any
// leftovers that predate the sweep.
//
// Exempt types legitimately live on a terminal issue:
// - reflection_interaction_required (raised after done, NOT-94)
// - the NOT-362 Linear merge stale-source notice (policy_escalation with
//   `linearMergeStale` evidence, raised after done)

import type { HumanAction } from "@agent-dealer/shared";
import { getDb } from "../db/index.js";
import {
  listHumanActionsForIssue,
  listOpenHumanActions,
  resolveHumanAction,
} from "../repository/human-actions.js";
import { getIssue } from "../repository/issues.js";

/** True when the action is the NOT-362 Linear merge stale-source notice. */
export function isLinearMergeStaleNotice(action: {
  actionType: string;
  evidenceJson: string | null;
}): boolean {
  if (action.actionType !== "policy_escalation" || !action.evidenceJson) return false;
  try {
    return (JSON.parse(action.evidenceJson) as Record<string, unknown>).linearMergeStale === true;
  } catch {
    return false;
  }
}

/** True when the action type legitimately lives on a terminal (done/closed) issue. */
export function isTerminalExemptHumanAction(action: {
  actionType: string;
  evidenceJson: string | null;
}): boolean {
  return (
    action.actionType === "reflection_interaction_required" || isLinearMergeStaleNotice(action)
  );
}

export interface DismissTerminalLeftoverOptions {
  /** Human-readable terminal transition the note names, e.g. "issue moved to done (auto-merge finalize)". */
  note: string;
  /** Extra keys merged into the resolution (e.g. abort's reason). */
  extraResolution?: Record<string, unknown>;
  /** Action to leave alone (the one being answered by the caller). */
  excludeActionId?: string;
}

/**
 * Dismiss every open non-exempt human action on the issue as dismissed by
 * system. Callers must run this inside the transaction that lands the
 * terminal transition (better-sqlite3 savepoints make nesting safe).
 * Returns the dismissed action ids. Never touches the issue row.
 */
export function dismissOpenHumanActionsForTerminalIssue(
  issueId: string,
  opts: DismissTerminalLeftoverOptions
): string[] {
  const dismissed: string[] = [];
  for (const action of listHumanActionsForIssue(issueId)) {
    if (action.status !== "open") continue;
    if (action.id === opts.excludeActionId) continue;
    if (isTerminalExemptHumanAction(action)) continue;
    resolveHumanAction(action.id, "system", {
      choice: "dismissed",
      note: opts.note,
      ...(opts.extraResolution ?? {}),
    });
    dismissed.push(action.id);
  }
  return dismissed;
}

/** Dismiss one leftover action (e.g. an operator resolve on an already-terminal issue). */
export function dismissHumanActionAsTerminalLeftover(
  actionId: string,
  note: string,
  extraResolution?: Record<string, unknown>
): boolean {
  const action = listOpenHumanActions().find((a) => a.id === actionId);
  if (!action) return false;
  resolveHumanAction(actionId, "system", {
    choice: "dismissed",
    note,
    ...(extraResolution ?? {}),
  });
  return true;
}

/**
 * One-time backfill / recovery sweep: dismiss every open non-exempt action
 * already sitting on a done or closed issue, without changing those issues
 * (status and workflow outcome stay exactly as they are). Safe to run
 * repeatedly (idempotent — resolved actions are skipped).
 */
export function dismissOpenHumanActionsOnTerminalIssues(): string[] {
  const dismissed: string[] = [];
  getDb().transaction(() => {
    for (const action of listOpenHumanActions()) {
      if (!action.issueId) continue;
      if (isTerminalExemptHumanAction(action)) continue;
      const issue = getIssue(action.issueId);
      if (!issue || (issue.status !== "done" && issue.status !== "closed")) continue;
      resolveHumanAction(action.id, "system", {
        choice: "dismissed",
        note: `Issue is already ${issue.status}; dismissed by system (terminal backfill)`,
      });
      dismissed.push(action.id);
    }
  })();
  return dismissed;
}
