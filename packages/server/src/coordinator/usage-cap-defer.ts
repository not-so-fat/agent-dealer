// packages/server/src/coordinator/usage-cap-defer.ts
//
// NOT-111: shared deferral path — requeue a leased work item until runtime availability
// returns, without spending infra attempts or (when reverting) the claim attempt_count bump.
//
// NOT-136 reuses it for a second blocker of exactly the same shape: an unreachable Agent
// Deck. Both mean "nothing was attempted and nothing is wrong with the work"; they differ in
// what sets the retry time (a cap reports its own reset; a dead dependency gets exponential
// backoff), how the wait reads on the timeline, and whether the wait can ever end in a human
// handoff — a cap has a ceiling, an outage does not.

import type { Issue, WorkflowInstance, WorkflowEventType } from "@agent-dealer/shared";
import { getDb } from "../db/index.js";
import { appendWorkflowEvent } from "../repository/workflow-events.js";
import { recordIssuePublication, transitionIssue } from "../repository/issues.js";
import { deferWorkItem, getWorkItem, type WorkItem, type WorkItemKind } from "../repository/work-items.js";
import { getWorkerSession } from "../repository/worker-sessions.js";
import { deckOutageBackoffMs, deckOutageProlongedAfterMs } from "./deck-outage-config.js";
import { usageCapDeferralCeilingMs } from "./usage-cap-config.js";
import { checksWaitCeilingExceeded } from "./checks-wait-config.js";
import { workerSessionPayload } from "./session-progress.js";

export interface UsageCappedOutcome {
  kind: "usage_capped";
  until: string;
  reason: string;
  evidence?: unknown;
  /** NOT-117: when the deferred session left commits, carry infra-retry framing for resume. */
  resume?: { retryReason: string };
}

/** NOT-136: Agent Deck preflight found nothing listening. No `until` — see deckOutageBackoffMs. */
export interface DeckUnavailableOutcome {
  kind: "deck_unavailable";
  reason: string;
  evidence?: unknown;
}

/** NOT-197: the pre-branch `git fetch origin <base>` failed or timed out, so no fresh
 * branch could be cut. No `until` — the retry time comes from the same backoff curve
 * as a deck outage (see deckOutageBackoffMs). */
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

export type DeferralOutcome =
  | UsageCappedOutcome
  | DeckUnavailableOutcome
  | AgentUnhealthyOutcome
  | BaseFetchFailedOutcome
  | ChecksPendingOutcome;

/**
 * NOT-311: CI was still queued/running (or not yet registered) when the checks poll
 * timed out. The developer session already ended cleanly, so this is not an attempt
 * to charge — the item waits on the same backoff as a deck outage and re-polls.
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
}

/** Reason values carried on the `checks.completed` milestone when CI was not proven. */
export type ChecksCompletedWaitReason =
  | "pending_ceiling"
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

export function deckOutageDeferralStartedAt(payload: Record<string, unknown>): string | null {
  const v = payload.deckUnavailableSince;
  return typeof v === "string" && v ? v : null;
}

/** How many times this item has already waited on the deck — drives the backoff curve. */
export function deckOutageDeferralCount(payload: Record<string, unknown>): number {
  const v = payload.deckUnavailableDeferrals;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

export function deferralCeilingExceeded(firstDeferredAt: string, nowMs = Date.now()): boolean {
  const start = Date.parse(firstDeferredAt);
  if (!Number.isFinite(start)) return false;
  return nowMs - start >= usageCapDeferralCeilingMs();
}

/**
 * How the wait reads on the timeline once it has lasted long enough to be worth naming.
 * Purely cosmetic — an outage never stops being retryable, however long it runs (NOT-136),
 * so this is the only thing that changes as one drags on.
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
      intent: (role, untilLabel) => `${roleNoun(role)} deferred — ${cap.reason} (until ${untilLabel})`,
    });
  })();
}

/**
 * NOT-136: the same deferral for an unreachable Agent Deck. The retry time is computed here
 * (not supplied by the caller) so the backoff curve has a single owner and counts *this
 * item's* consecutive waits — an effect that only sees one failed preflight cannot know it.
 *
 * Unlike the usage cap this never escalates. A cap has a known reset, so passing the ceiling
 * means something other than the cap is wrong; an outage has no ETA, and handing it to a
 * human would freeze an issue that would otherwise resume by itself the moment the deck
 * answers. The wait simply continues on the capped backoff, saying how long it has run.
 */
export function deferLeasedWorkItemForDeckOutage(
  item: WorkItem,
  leaseToken: string,
  outage: DeckUnavailableOutcome,
  issue: Issue,
  instance: WorkflowInstance,
  nowMs = Date.now()
): DeferWorkItemResult {
  return getDb().transaction(() => {
    const live = liveLeasedItem(item.id, leaseToken);
    if (!live) return { deferred: false, escalated: false, reason: "lease_lost" as const };

    const payload = parsePayload(live.payloadJson);
    const firstDeferredAt = deckOutageDeferralStartedAt(payload) ?? new Date(nowMs).toISOString();
    const priorDeferrals = deckOutageDeferralCount(payload);
    const until = new Date(nowMs + deckOutageBackoffMs(priorDeferrals)).toISOString();
    const waitLabel = deckOutageWaitLabel(firstDeferredAt, nowMs);

    return applyDeferral(live, leaseToken, issue, instance, {
      until,
      reason: outage.reason,
      outcome: "deck_unavailable",
      error: { kind: "deck_unavailable", until, reason: outage.reason, evidence: outage.evidence },
      payloadJson: JSON.stringify({
        ...payload,
        deckUnavailableSince: firstDeferredAt,
        deckUnavailableDeferrals: priorDeferrals + 1,
      }),
      intent: (_role, untilLabel) =>
        `Waiting for Agent Deck — ${outage.reason}${waitLabel ? ` (${waitLabel})` : ""} (retrying ${untilLabel})`,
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
 * NOT-197: the pre-branch fetch failed, so the start never happened. The same deferral
 * as an unreachable deck — no infra burn, exponential backoff, never escalate (the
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
 * NOT-156: the active role failed health before spawn. Same shape as a deck outage — no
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

/** How many times this item has already waited on CI — drives the backoff curve. */
export function checksWaitDeferralCount(payload: Record<string, unknown>): number {
  const v = payload.checksWaitDeferrals;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * NOT-311: CI was still pending when the poll timed out, so nothing about the work
 * was proven or disproven. The item waits on the deck-outage backoff and re-polls —
 * no infra attempt, and the claim-time attempt_count bump is reverted, exactly like a
 * deck outage. Unlike an outage this wait has a ceiling: past it the deferral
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
    if (checksWaitCeilingExceeded(firstDeferredAt, nowMs)) {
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

/** NOT-311: ceiling escalation reason — names the PR and the head SHA CI never proved. */
export function formatChecksWaitEscalationReason(pending: ChecksPendingOutcome, firstDeferredAt: string): string {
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
