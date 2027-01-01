// packages/server/src/coordinator/usage-cap-defer.ts
//
// NOT-111: shared deferral path — requeue a leased work item until runtime availability
// returns, without spending infra attempts or (when reverting) the claim attempt_count bump.

import type { Issue, WorkflowInstance, WorkflowEventType } from "@agent-dealer/shared";
import { getDb } from "../db/index.js";
import { appendWorkflowEvent } from "../repository/workflow-events.js";
import { recordIssuePublication, transitionIssue } from "../repository/issues.js";
import { deferWorkItem, getWorkItem, type WorkItem, type WorkItemKind } from "../repository/work-items.js";
import { getWorkerSession } from "../repository/worker-sessions.js";
import { deckOutageBackoffMs, deckOutageProlongedAfterMs } from "./deck-outage-config.js";
import { usageCapDeferralCeilingMs } from "./usage-cap-config.js";
import { checksPendingCeiling, type ChecksWaitPhase } from "./checks-wait-config.js";
import { workerSessionPayload } from "./session-progress.js";

export interface UsageCappedOutcome {
  kind: "usage_capped";
  until: string;
  reason: string;
  evidence?: unknown;
  /** NOT-117: when the deferred session left commits, carry infra-retry framing for resume. */
  resume?: { retryReason: string };
}

/** NOT-197: the pre-branch `git fetch origin <base>` failed or timed out, so no fresh
 * branch could be cut. Retry on exponential backoff. */
export interface BaseFetchFailedOutcome {
  kind: "base_fetch_failed";
  reason: string;
  evidence?: unknown;
  /** NOT-355: set by the pre-publish probe — the branch already carries the work. */
  publishBranch?: string;
}

/** NOT-156: active-role health failed before spawn — wait and retry, do not burn infra. */
export interface AgentUnhealthyOutcome {
  kind: "agent_unhealthy";
  reason: string;
  evidence?: unknown;
}

/**
 * Runner rejected the submit as unschedulable only because every live node
 * is below Runner's minimum version during a rollout. `reason` is the
 * operator-visible wait text naming the minimum version awaited.
 */
export interface RunnerVersionBelowMinimumOutcome {
  kind: "runner_version_below_minimum";
  reason: string;
  minimumVersion: string;
  evidence?: unknown;
}

export type DeferralOutcome =
  | UsageCappedOutcome
  | AgentUnhealthyOutcome
  | BaseFetchFailedOutcome
  | ChecksPendingOutcome
  | RunnerVersionBelowMinimumOutcome;

/**
 * NOT-311: CI was still queued/running (or not yet registered) when the checks poll
 * timed out. The developer session already ended cleanly, so this is not an attempt
 * to charge — the item waits on backoff and re-polls.
 * `waitStartedAt` is the first poll's start (ISO); the deferral persists it as
 * `checksWaitStartedAt` so the ceiling spans deferrals.
 */
export interface ChecksPendingOutcome {
  kind: "checks_pending";
  reason: string;
  branch: string;
  prNumber: number;
  headSha: string;
  waitStartedAt: string;
  /**
   * NOT-1890: whether the pending checks have started running or are only
   * queued for a runner. Absent = unknown — the deferral keeps the NOT-311
   * wall-clock running ceiling from `waitStartedAt`.
   */
  pendingPhase?: ChecksWaitPhase;
  /**
   * NOT-1890: this phase's anchor — for `queued_for_runner`, when the wait was
   * first observed queued-only; for `running`, when the checks started
   * running (GitHub-reported start, else first observed running). Persisted
   * across deferrals as `checksQueuedSince`/`checksRunningSince`.
   */
  pendingSince?: string;
}

/** Reason values carried on the `checks.completed` milestone when CI was not proven. */
export type ChecksCompletedWaitReason =
  | "pending_ceiling"
  /** NOT-1890: queued-only past its own bound — the check never started. */
  | "queued_ceiling"
  | "none_with_workflow"
  | "none_no_workflow"
  /** NOT-354: no checks because the PR conflicts with its base — never a queued wait. */
  | "conflicting"
  /** NOT-1403: promoted draft→ready but no ready-head run started (still only the skipped draft snapshot). */
  | "skipped_after_ready";

const roleFor: Record<WorkItemKind, "developer" | "reviewer"> = {
  developer: "developer",
  reviewer: "reviewer",
};

function roleNoun(role: "developer" | "reviewer"): string {
  return role === "developer" ? "Developer" : "Reviewer";
}

function parsePayload(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function usageCapDeferralStartedAt(payload: Record<string, unknown>): string | null {
  const v = payload.usageCapDeferredAt;
  return typeof v === "string" && v ? v : null;
}

export function deferralCeilingExceeded(firstDeferredAt: string, nowMs = Date.now()): boolean {
  const start = Date.parse(firstDeferredAt);
  if (!Number.isFinite(start)) return false;
  return nowMs - start >= usageCapDeferralCeilingMs();
}

/**
 * How the wait reads on the timeline once it has lasted long enough to be worth naming.
 */
export function deckOutageWaitLabel(firstDeferredAt: string, nowMs = Date.now()): string {
  const start = Date.parse(firstDeferredAt);
  const elapsedMs = Number.isFinite(start) ? nowMs - start : 0;
  if (elapsedMs < deckOutageProlongedAfterMs()) return "";
  const seconds = Math.round(elapsedMs / 1000);
  if (seconds < 120) return `unreachable for ${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `unreachable for ${minutes}m` : `unreachable for ${Math.round(minutes / 60)}h`;
}

export interface DeferWorkItemResult {
  deferred: boolean;
  escalated: boolean;
  reason?: "lease_lost" | "not_found";
}

/** One deferral: requeue behind `until`, emit worker.deferred, refresh the live intent. */
function applyDeferral(
  live: WorkItem,
  leaseToken: string,
  issue: Issue,
  instance: WorkflowInstance,
  spec: {
    until: string;
    reason: string;
    outcome: DeferralOutcome["kind"];
    error: unknown;
    payloadJson: string;
    intent: (role: "developer" | "reviewer", untilLabel: string) => string;
  }
): DeferWorkItemResult {
  const updated = deferWorkItem(live.id, leaseToken, {
    availableAt: spec.until,
    error: spec.error,
    revertAttemptCount: true,
    payloadJson: spec.payloadJson,
  });
  if (!updated) return { deferred: false, escalated: false, reason: "lease_lost" };

  const role = roleFor[live.kind];
  const session = live.workerSessionId ? getWorkerSession(live.workerSessionId) : null;
  appendWorkflowEvent({
    issueId: issue.id,
    workflowInstanceId: instance.id,
    workerSessionId: live.workerSessionId,
    type: "worker.deferred",
    actorType: role,
    stage: issue.status,
    round: live.round,
    payload: {
      ...workerSessionPayload({
        runtime: session?.runtime ?? null,
        model: session?.model ?? null,
        sessionId: live.workerSessionId ?? "",
        worktreePath: session?.worktreePath,
      }),
      reason: spec.reason,
      until: spec.until,
      outcome: spec.outcome,
    },
  });

  transitionIssue(issue.id, issue.status, {
    currentOwner: role,
    currentIntent: spec.intent(role, timeLabel(spec.until)),
  });

  return { deferred: true, escalated: false };
}

/** The leased item must still be ours before anything is written. */
function liveLeasedItem(itemId: string, leaseToken: string): WorkItem | null {
  const live = getWorkItem(itemId);
  if (!live || live.status !== "leased" || live.leaseToken !== leaseToken) return null;
  return live;
}

/**
 * Requeue a leased item for usage-cap deferral, emit worker.deferred, and refresh intent.
 * When the per-item deferral ceiling is exceeded, returns escalated=true so the caller can
 * route to policy_escalation instead.
 */
export function deferLeasedWorkItemForUsageCap(
  item: WorkItem,
  leaseToken: string,
  cap: UsageCappedOutcome,
  issue: Issue,
  instance: WorkflowInstance
): DeferWorkItemResult {
  return getDb().transaction(() => {
    const live = liveLeasedItem(item.id, leaseToken);
    if (!live) return { deferred: false, escalated: false, reason: "lease_lost" as const };

    const payload = parsePayload(live.payloadJson);
    const firstDeferredAt = usageCapDeferralStartedAt(payload) ?? new Date().toISOString();
    if (deferralCeilingExceeded(firstDeferredAt)) {
      return { deferred: false, escalated: true };
    }

    return applyDeferral(live, leaseToken, issue, instance, {
      until: cap.until,
      reason: cap.reason,
      outcome: "usage_capped",
      error: { kind: "usage_capped", until: cap.until, reason: cap.reason, evidence: cap.evidence },
      payloadJson: JSON.stringify({
        ...payload,
        usageCapDeferredAt: firstDeferredAt,
        ...(cap.resume?.retryReason ? { retryReason: cap.resume.retryReason } : {}),
      }),
      // NOT-1448: a capped *review* releases its admission slot while deferred
      // (developer caps are unchanged), so the intent says so.
      intent: (role, untilLabel) =>
        role === "reviewer"
          ? `${roleNoun(role)} deferred — ${cap.reason} (until ${untilLabel}) — slot released`
          : `${roleNoun(role)} deferred — ${cap.reason} (until ${untilLabel})`,
    });
  })();
}

export function baseFetchDeferralStartedAt(payload: Record<string, unknown>): string | null {
  const v = payload.baseFetchUnavailableSince;
  return typeof v === "string" && v ? v : null;
}

/** How many times this item has already waited on the network — drives the backoff curve. */
export function baseFetchDeferralCount(payload: Record<string, unknown>): number {
  const v = payload.baseFetchDeferrals;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * NOT-197: the pre-branch fetch failed. Retry on exponential backoff (the
 * network returning unblocks the issue on its own; handing it to a human would strand
 * an issue that would otherwise resume by itself).
 */
export function deferLeasedWorkItemForBaseFetch(
  item: WorkItem,
  leaseToken: string,
  failure: BaseFetchFailedOutcome,
  issue: Issue,
  instance: WorkflowInstance,
  nowMs = Date.now()
): DeferWorkItemResult {
  return getDb().transaction(() => {
    const live = liveLeasedItem(item.id, leaseToken);
    if (!live) return { deferred: false, escalated: false, reason: "lease_lost" as const };

    const payload = parsePayload(live.payloadJson);
    const firstDeferredAt = baseFetchDeferralStartedAt(payload) ?? new Date(nowMs).toISOString();
    const priorDeferrals = baseFetchDeferralCount(payload);
    const until = new Date(nowMs + deckOutageBackoffMs(priorDeferrals)).toISOString();
    const waitLabel = deckOutageWaitLabel(firstDeferredAt, nowMs);

    return applyDeferral(live, leaseToken, issue, instance, {
      until,
      reason: failure.reason,
      outcome: "base_fetch_failed",
      error: { kind: "base_fetch_failed", until, reason: failure.reason, evidence: failure.evidence },
      payloadJson: JSON.stringify({
        ...payload,
        // NOT-355: the session already committed; the next run publishes (and re-probes)
        // that branch instead of spawning a fresh agent to redo the work.
        ...(failure.publishBranch ? { publishOnly: true, branch: failure.publishBranch } : {}),
        baseFetchUnavailableSince: firstDeferredAt,
        baseFetchDeferrals: priorDeferrals + 1,
      }),
      intent: (_role, untilLabel) =>
        `Waiting for network — ${failure.reason}${waitLabel ? ` (${waitLabel})` : ""} (retrying ${untilLabel})`,
    });
  })();
}

export function agentUnhealthyDeferralStartedAt(payload: Record<string, unknown>): string | null {
  const v = payload.agentUnhealthySince;
  return typeof v === "string" && v ? v : null;
}

export function agentUnhealthyDeferralCount(payload: Record<string, unknown>): number {
  const v = payload.agentUnhealthyDeferrals;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * NOT-156: the active role failed health before spawn. No
 * infra burn, exponential backoff, never escalate (a false `mcp_not_registered` must not
 * open a human gate; the role recovers when health does).
 */
export function deferLeasedWorkItemForAgentUnhealthy(
  item: WorkItem,
  leaseToken: string,
  unhealthy: AgentUnhealthyOutcome,
  issue: Issue,
  instance: WorkflowInstance,
  nowMs = Date.now()
): DeferWorkItemResult {
  return getDb().transaction(() => {
    const live = liveLeasedItem(item.id, leaseToken);
    if (!live) return { deferred: false, escalated: false, reason: "lease_lost" as const };

    const payload = parsePayload(live.payloadJson);
    const firstDeferredAt = agentUnhealthyDeferralStartedAt(payload) ?? new Date(nowMs).toISOString();
    const priorDeferrals = agentUnhealthyDeferralCount(payload);
    const until = new Date(nowMs + deckOutageBackoffMs(priorDeferrals)).toISOString();

    return applyDeferral(live, leaseToken, issue, instance, {
      until,
      reason: unhealthy.reason,
      outcome: "agent_unhealthy",
      error: { kind: "agent_unhealthy", until, reason: unhealthy.reason, evidence: unhealthy.evidence },
      payloadJson: JSON.stringify({
        ...payload,
        agentUnhealthySince: firstDeferredAt,
        agentUnhealthyDeferrals: priorDeferrals + 1,
      }),
      // Reason is already role-prefixed (`reviewer unhealthy: …`).
      intent: (_role, untilLabel) => `${unhealthy.reason} (retrying ${untilLabel})`,
    });
  })();
}

export function checksWaitDeferralStartedAt(payload: Record<string, unknown>): string | null {
  const v = payload.checksWaitStartedAt;
  return typeof v === "string" && v ? v : null;
}

/** NOT-1890: when this wait was first observed queued-only for a runner. */
export function checksQueuedDeferralStartedAt(payload: Record<string, unknown>): string | null {
  const v = payload.checksQueuedSince;
  return typeof v === "string" && v ? v : null;
}

/** NOT-1890: when the pending checks started running (the running ceiling's anchor). */
export function checksRunningDeferralStartedAt(payload: Record<string, unknown>): string | null {
  const v = payload.checksRunningSince;
  return typeof v === "string" && v ? v : null;
}

/** How many times this item has already waited on CI — drives the backoff curve. */
export function checksWaitDeferralCount(payload: Record<string, unknown>): number {
  const v = payload.checksWaitDeferrals;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * NOT-311: CI was still pending when the poll timed out, so nothing about the work
 * was proven or disproven. Re-poll on backoff without spending an attempt. Past the ceiling the deferral
 * reports `escalated` so the caller raises a human action naming the stuck PR/SHA.
 *
 * The re-queued developer payload carries `publishOnly` + `branch` so the next run takes the
 * no-agent publish path (push-if-behind, PR verify, re-poll) instead of spawning a
 * fresh developer session to redo committed work. A deferred reviewer (NOT-1403
 * ready-head wait) instead keeps its reviewer payload — `checksWaitStartedAt` is
 * its re-poll anchor — and re-enters as a reviewer.
 */
export function deferLeasedWorkItemForChecksPending(
  item: WorkItem,
  leaseToken: string,
  pending: ChecksPendingOutcome,
  issue: Issue,
  instance: WorkflowInstance,
  nowMs = Date.now()
): DeferWorkItemResult {
  return getDb().transaction(() => {
    const live = liveLeasedItem(item.id, leaseToken);
    if (!live) return { deferred: false, escalated: false, reason: "lease_lost" as const };

    const payload = parsePayload(live.payloadJson);
    const firstDeferredAt =
      checksWaitDeferralStartedAt(payload) ?? pending.waitStartedAt ?? new Date(nowMs).toISOString();
    // NOT-1890: the ceiling that applies depends on whether CI has started.
    // This poll's phase anchor (when the effect reported one) wins over the
    // persisted anchor; the persisted anchor is frozen on first deferral so
    // it spans re-polls. No phase reported keeps the NOT-311 wall clock.
    const queuedSince =
      pending.pendingPhase === "queued_for_runner"
        ? (pending.pendingSince ?? checksQueuedDeferralStartedAt(payload) ?? firstDeferredAt)
        : checksQueuedDeferralStartedAt(payload);
    const runningSince =
      pending.pendingPhase === "running"
        ? (pending.pendingSince ?? checksRunningDeferralStartedAt(payload) ?? firstDeferredAt)
        : checksRunningDeferralStartedAt(payload);
    if (
      checksPendingCeiling(
        { phase: pending.pendingPhase, queuedSince, runningSince, waitStartedAt: firstDeferredAt },
        nowMs
      ).exceeded
    ) {
      return { deferred: false, escalated: true };
    }
    const priorDeferrals = checksWaitDeferralCount(payload);
    const until = new Date(nowMs + deckOutageBackoffMs(priorDeferrals)).toISOString();

    const result = applyDeferral(live, leaseToken, issue, instance, {
      until,
      reason: pending.reason,
      outcome: "checks_pending",
      error: {
        kind: "checks_pending",
        until,
        reason: pending.reason,
        branch: pending.branch,
        prNumber: pending.prNumber,
        headSha: pending.headSha,
      },
      payloadJson: JSON.stringify({
        ...payload,
        // Developer retries re-enter through the no-agent publish path;
        // a deferred reviewer (NOT-1403 ready-head wait) re-enters as a
        // reviewer and re-polls via its payload anchor, so it must not
        // inherit the developer-only publish markers.
        ...(live.kind === "developer" ? { publishOnly: true, branch: pending.branch } : {}),
        checksWaitStartedAt: firstDeferredAt,
        checksWaitDeferrals: priorDeferrals + 1,
        // NOT-1890: freeze this phase's anchor across deferrals (the computed
        // anchor above already prefers this poll's report, then the persisted
        // value). The other phase's anchor, once seen, is kept as history.
        ...(queuedSince ? { checksQueuedSince: queuedSince } : {}),
        ...(runningSince ? { checksRunningSince: runningSince } : {}),
      }),
      intent: (_role, untilLabel) => `${pending.reason} (retrying ${untilLabel})`,
    });
    // NOT-779: the PR exists on GitHub from this moment on — persist its identity in
    // the same transaction as the wait, so a restart during the CI wait reconciles
    // against PR #N instead of a branch it has to rediscover (fill-only).
    if (result.deferred) {
      recordIssuePublication(issue.id, { branch: pending.branch, prNumber: pending.prNumber });
    }
    return result;
  })();
}

export function runnerVersionBelowMinimumDeferralStartedAt(payload: Record<string, unknown>): string | null {
  const v = payload.runnerVersionBelowMinimumSince;
  return typeof v === "string" && v ? v : null;
}

/** How many times this item has already waited on a compatible Runner node — drives the backoff curve. */
export function runnerVersionBelowMinimumDeferralCount(payload: Record<string, unknown>): number {
  const v = payload.runnerVersionBelowMinimumDeferrals;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * Every live Runner node is briefly below the minimum version (a rollout in
 * flight). Retry the same submit on exponential backoff without spending an
 * infra attempt or parking the issue: the rollout makes a node compatible
 * on its own. Like the base-fetch wait there is no escalation ceiling — the
 * wait reason naming the minimum version stays visible on the issue, and an
 * operator can still cancel or intervene.
 */
export function deferLeasedWorkItemForRunnerVersionBelowMinimum(
  item: WorkItem,
  leaseToken: string,
  wait: RunnerVersionBelowMinimumOutcome,
  issue: Issue,
  instance: WorkflowInstance,
  nowMs = Date.now()
): DeferWorkItemResult {
  return getDb().transaction(() => {
    const live = liveLeasedItem(item.id, leaseToken);
    if (!live) return { deferred: false, escalated: false, reason: "lease_lost" as const };

    const payload = parsePayload(live.payloadJson);
    const firstDeferredAt =
      runnerVersionBelowMinimumDeferralStartedAt(payload) ?? new Date(nowMs).toISOString();
    const priorDeferrals = runnerVersionBelowMinimumDeferralCount(payload);
    const until = new Date(nowMs + deckOutageBackoffMs(priorDeferrals)).toISOString();

    return applyDeferral(live, leaseToken, issue, instance, {
      until,
      reason: wait.reason,
      outcome: "runner_version_below_minimum",
      error: {
        kind: "runner_version_below_minimum",
        until,
        reason: wait.reason,
        minimumVersion: wait.minimumVersion,
        evidence: wait.evidence,
      },
      payloadJson: JSON.stringify({
        ...payload,
        runnerVersionBelowMinimumSince: firstDeferredAt,
        runnerVersionBelowMinimumDeferrals: priorDeferrals + 1,
      }),
      intent: (_role, untilLabel) => `${wait.reason} (retrying ${untilLabel})`,
    });
  })();
}

/** NOT-311: ceiling escalation reason — names the PR and the head SHA CI never proved. */
export function formatChecksWaitEscalationReason(
  pending: ChecksPendingOutcome,
  firstDeferredAt: string,
  queuedSince?: string | null
): string {
  // NOT-1890: a queued-only wait escalated on its own bound — say the check
  // never started, so the human looks at the runner queue, not the job.
  if (pending.pendingPhase === "queued_for_runner") {
    return (
      `CI did not complete on ${pending.headSha} (PR #${pending.prNumber}, branch ${pending.branch}): ` +
      `the pending check(s) never started — still queued for a runner since ${queuedSince ?? pending.pendingSince ?? firstDeferredAt} ` +
      `(waiting since ${firstDeferredAt}). ${pending.reason}`
    );
  }
  return (
    `CI did not complete on ${pending.headSha} (PR #${pending.prNumber}, branch ${pending.branch}) — ` +
    `waiting since ${firstDeferredAt}. ${pending.reason}`
  );
}

export function formatCapEscalationReason(cap: UsageCappedOutcome, firstDeferredAt: string): string {
  const hours = Math.round(usageCapDeferralCeilingMs() / 3_600_000);
  return `${cap.reason} Work deferred for over ${hours}h (since ${firstDeferredAt}).`;
}

/** Event types for a cap escalation after the deferral ceiling — mirrors worker.failed routing. */
export function capEscalationEvents(): WorkflowEventType[] {
  return ["worker.failed"];
}
