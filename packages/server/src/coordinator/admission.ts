// packages/server/src/coordinator/admission.ts
//
// NOT-103: when to call startWorkflowCore on which queued issue.
// Order (queue_entries) + eligibility rules + CapacityPolicy — not a second execution engine.
//
// NOT-118: this is also the *only* entry point a route may use to start an issue
// (`startIssueViaQueue`). Manual Start moves the entry to the front and admits it when a
// slot is free — it never bypasses the queue. The single ungated exception is a human
// action resolving into startWorkflowCore (commands.ts).

import type {
  AdmissionStatus,
  AgentProfile,
  HumanAction,
  Issue,
  IssueStatus,
  WorkflowInstance,
} from "@agent-dealer/shared";
import { capacityAccountKey, resolveProfileModel, reviewerIneligibilityReason } from "@agent-dealer/shared";
import { admissionLimitOptions, getMaxActiveIssues } from "../repository/admission-settings.js";
import { checkAgentDeckHealth } from "../adapters/agent-deck.js";
import { healthForAgent } from "../adapters/agent-health.js";
import { ensureMuseCapabilityEscalation } from "../adapters/muse-capability.js";
import { getDb } from "../db/index.js";
import { getAgent } from "../repository/agents.js";
import { getIssue, isOperatorPaused, listIssues, operatorPauseReasonForIssue, transitionIssue } from "../repository/issues.js";
import {
  enqueueIssue,
  getQueuedEntryForIssue,
  listQueuedEntries,
  markQueueEntryAdmitted,
  markQueueEntryRemoved,
  moveQueueEntryToTop,
  setQueueWaitReason,
  type QueueEntryView,
} from "../repository/queue-entries.js";
import { availabilityBlocksRouting } from "../capacity/live-probe.js";
import {
  storedCapacityAvailability,
  storedCapacityBlocksRouting,
} from "../capacity/capacity-account.js";
import { getActiveWorkflowInstance } from "../repository/workflow-events.js";
import { listWorkItemsForIssue, type WorkItem } from "../repository/work-items.js";
import {
  activeWorkflowConflictMessage,
  checkIssueReadiness,
  startWorkflowCore,
  StartPreconditionError,
} from "./commands.js";
import {
  blockerSnapshotFor,
  blockerUnavailableReason,
  blockerUnavailableReasonsBySource,
  cachedBlockersFor,
  closedBlockerPassesNeedingMergeRecheck,
  deadBlockers,
  DEPENDENCY_STATE_UNAVAILABLE,
  isDependencyTracked,
  unsatisfiedBlockerIds,
  unsatisfiedBlockerReason,
  type BlockerSnapshot,
} from "./dependencies.js";
import { checkExternalMerge } from "./external-merge.js";
import {
  createHumanAction,
  findOpenHumanAction,
  listOpenHumanActions,
  resolveHumanAction,
} from "../repository/human-actions.js";
import { DEAD_BLOCKER_RESPONSE_OPTIONS } from "./human-resolution.js";

/**
 * NOT-921: the shared Dealer wait-reason vocabulary. Capacity and unresolved Linear
 * identifiers compose with ` · ` — never ticket titles, running names, counts, or states.
 * Other diagnostics (health, readiness, unavailable data) keep their own prose.
 */
export const SLOT_WAIT_REASON = "Waiting for slot";

export function formatQueueWaitReason(args: {
  waitingForSlot: boolean;
  blockedByIds: string[];
}): string | null {
  const parts: string[] = [];
  if (args.waitingForSlot) parts.push(SLOT_WAIT_REASON);
  const ids = args.blockedByIds.filter((id) => id.length > 0);
  if (ids.length > 0) parts.push(`Blocked by ${ids.join(", ")}`);
  if (parts.length === 0) return null;
  return parts.join(" · ");
}

/**
 * NOT-921: blocker identifiers carried in a persisted wait reason, new
 * (`Blocked by NOT-904, NOT-910`) or legacy (`waiting on NOT-1 (In Progress), ...`).
 * Anything else (health, readiness, unavailable data, slot-only) yields no IDs.
 */
export function blockedByIdsFromWaitReason(reason: string | null | undefined): string[] {
  if (!reason) return [];
  const blockedBy = reason.match(/blocked by\s+(.+)/i);
  if (blockedBy?.[1]) {
    // New format never carries states — but strip a parenthesized suffix per part anyway
    // so a mixed legacy row cannot leak states into the recomposed reason.
    return blockedBy[1]
      .split(",")
      .map((part) => part.split("(")[0]!.trim())
      .filter((id) => id.length > 0);
  }
  const waitingOn = reason.match(/waiting on\s+(.+)/i);
  if (waitingOn?.[1]) {
    return waitingOn[1]
      .split(",")
      .map((part) => part.split("(")[0]!.trim())
      .filter((id) => id.length > 0);
  }
  return [];
}

/** Statuses that occupy an admission slot (Decision 2). */
export const occupyingStatuses = new Set<IssueStatus>(["developing", "reviewing", "repairing"]);

/**
 * Statuses admission can actually start: `ready`, or `needs_human` parked back for a human
 * to unblock. Everything else — mid-flight (`developing`/`reviewing`/`repairing`), awaiting
 * a human's merge call (`final_review`), or terminal — is not startable.
 */
export const startableStatuses = new Set<IssueStatus>(["ready", "needs_human"]);

/**
 * The single "may this issue enter the queue" predicate, shared by the eligibility rule,
 * Manual Start and the create route's idempotent re-enqueue. Enqueueing on a looser
 * predicate creates a row admission can never accept: a migrated `final_review` issue has
 * no *active* instance but a completed one, so "nonterminal + no active workflow" would
 * queue it forever with `status final_review — not startable`.
 */
export function isStartable(issue: Issue): boolean {
  return startableStatuses.has(issue.status) && !getActiveWorkflowInstance(issue.id);
}

export type ActiveIssueRef = { id: string; status: IssueStatus; repo?: string };

/**
 * NOT-1448: a `reviewing` issue whose only pending work item is a reviewer item
 * deferred for `usage_capped` until a future time. Both deferral writers
 * (`deferLeasedWorkItemForUsageCap`, recovery's `deferExpiredLeaseForCap`) persist
 * exactly this shape — `error.kind = "usage_capped"`, `error.until`, and
 * `available_at = until` — so one predicate covers both.
 */
export interface CappedReviewRelease {
  issueId: string;
  workItemId: string;
  until: string;
  untilMs: number;
  reason: string | null;
  reviewerAgentId: string | null;
  reviewerName: string | null;
  /** Work-item updated_at — when the deferral was last written. */
  deferredAt: string;
}

function parseWorkItemError(json: string | null): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * NOT-1448 predicate: the issue is `reviewing`, its single active work item is a
 * pending reviewer item, and that item's cap deferral is still in the future
 * (`until` present and future, and `available_at` future so it cannot be claimed
 * yet). A missing/past `until`, a non-cap deferral, or any leased/other work
 * means the issue still occupies its slot.
 */
export function cappedReviewReleaseForIssue(
  ref: ActiveIssueRef | Issue | string,
  nowMs = Date.now()
): CappedReviewRelease | null {
  const issueId = typeof ref === "string" ? ref : ref.id;
  const issue = typeof ref === "string" || !("currentRound" in ref) ? getIssue(issueId) : ref;
  if (!issue || issue.status !== "reviewing") return null;
  const active = listWorkItemsForIssue(issue.id).filter(
    (w) => w.status === "pending" || w.status === "leased"
  );
  if (active.length !== 1) return null;
  const item = active[0]!;
  if (item.kind !== "reviewer" || item.status !== "pending") return null;
  const error = parseWorkItemError(item.errorJson);
  if (error.kind !== "usage_capped") return null;
  const until = typeof error.until === "string" ? error.until : null;
  if (!until) return null;
  const untilMs = Date.parse(until);
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
  const availableMs = Date.parse(item.availableAt);
  if (!Number.isFinite(availableMs) || availableMs <= nowMs) return null;
  const reviewer = issue.reviewerAgentId ? getAgent(issue.reviewerAgentId) : null;
  return {
    issueId: issue.id,
    workItemId: item.id,
    until,
    untilMs,
    reason: typeof error.reason === "string" ? error.reason : null,
    reviewerAgentId: issue.reviewerAgentId ?? null,
    reviewerName: reviewer?.name ?? null,
    deferredAt: item.updatedAt,
  };
}

/**
 * NOT-1448: the single occupancy predicate shared by every admission count
 * (`listOccupyingIssues`, the capacity policies, `incrementalBounds`, and via
 * `countOccupyingIssues` the `/api/queue/status` read model) so they cannot
 * disagree. A released capped review does not occupy; everything else in an
 * occupying status does.
 */
export function issueOccupiesAdmissionSlot(
  ref: ActiveIssueRef | Issue,
  nowMs = Date.now()
): boolean {
  if (!occupyingStatuses.has(ref.status)) return false;
  if (ref.status !== "reviewing") return true;
  return cappedReviewReleaseForIssue(ref, nowMs) === null;
}

/** NOT-1448: every currently-released capped review, earliest cap first. */
export function listReleasedCappedReviews(nowMs = Date.now()): CappedReviewRelease[] {
  return listIssues("reviewing")
    .map((issue) => cappedReviewReleaseForIssue(issue, nowMs))
    .filter((release): release is CappedReviewRelease => release !== null)
    .sort((a, b) => a.untilMs - b.untilMs || a.issueId.localeCompare(b.issueId));
}

/** NOT-1448: the operator wait reason for a released capped review. */
export function formatCappedReviewWaitReason(release: CappedReviewRelease): string {
  const label = new Date(release.untilMs).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const who = release.reviewerName ? ` (${release.reviewerName})` : "";
  return `Reviewer capped until ${label} — slot released${who}`;
}

/**
 * NOT-1448 (repair): an expired capped review that is waiting for a free
 * admission slot must not keep the stale "slot released" intent — it now
 * counts as occupying again and is simply waiting. Record that on the issue
 * intent (the surface operators already read for a reviewing issue) when the
 * worker loop gates it. Writes only on a change, so per-tick calls are no-ops.
 */
export function noteCappedReviewAwaitingAdmissionSlot(item: WorkItem): void {
  const issue = getIssue(item.issueId);
  if (!issue || issue.status !== "reviewing") return;
  const error = parseWorkItemError(item.errorJson);
  const until = typeof error.until === "string" ? error.until : null;
  if (!until) return;
  const untilMs = Date.parse(until);
  if (!Number.isFinite(untilMs)) return;
  const label = new Date(untilMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const reviewer = issue.reviewerAgentId ? getAgent(issue.reviewerAgentId) : null;
  const who = reviewer?.name ? ` (${reviewer.name})` : "";
  const intent = `Reviewer capped until ${label} — waiting for slot${who}`;
  if (issue.currentIntent === intent) return;
  transitionIssue(issue.id, issue.status, { currentIntent: intent });
}

/** Occupying issues other than `issueId` (the resume-through-admission gate). */
export function countOccupyingExcluding(issueId: string, nowMs = Date.now()): number {
  return listIssues([...occupyingStatuses]).filter(
    (issue) => issue.id !== issueId && issueOccupiesAdmissionSlot(issue, nowMs)
  ).length;
}

/**
 * NOT-1448 resume rule: an expired capped review may start only when a slot is
 * free for it — occupying others below the owner WIP limit. At expiry the
 * release predicate no longer applies (the review counts as occupying again),
 * so this compares the *other* occupants against the limit.
 */
export function hasFreeAdmissionSlotFor(issueId: string, nowMs = Date.now()): boolean {
  // A swapped-in test policy keeps its own bound (evaluated over the other
  // occupants); the shipping policy's bound here is the owner WIP limit —
  // the uncapped-runtime term gates new developer starts, not a reviewer
  // resuming a slot it already held.
  if (capacityPolicy !== defaultCapacityPolicy) {
    const others = listIssues([...occupyingStatuses])
      .filter((issue) => issue.id !== issueId && issueOccupiesAdmissionSlot(issue, nowMs))
      .map((issue) => ({ id: issue.id, status: issue.status, repo: issue.repo }));
    return capacityPolicy(others) > 0;
  }
  return countOccupyingExcluding(issueId, nowMs) < getMaxActiveIssues();
}

/**
 * NOT-1448: true when `item` is a reviewer item whose usage-cap deferral has
 * expired (its `until` is past, so it is claimable) but no admission slot is
 * free for it yet — the worker loop must leave it pending. Developer items and
 * non-cap deferrals are never gated here.
 */
export function cappedReviewAwaitingAdmissionSlot(item: WorkItem, nowMs = Date.now()): boolean {
  if (item.kind !== "reviewer" || item.status !== "pending") return false;
  const issue = getIssue(item.issueId);
  if (!issue || issue.status !== "reviewing") return false;
  const error = parseWorkItemError(item.errorJson);
  if (error.kind !== "usage_capped") return false;
  const until = typeof error.until === "string" ? error.until : null;
  if (!until) return false;
  const untilMs = Date.parse(until);
  if (!Number.isFinite(untilMs) || untilMs > nowMs) return false;
  return !hasFreeAdmissionSlotFor(item.issueId, nowMs);
}

/**
 * Single swappable capacity function: global free slots = limit − occupying.
 * `sequential` is fixed(1); the shipping default is fixed(N) where N is the
 * persisted NOT-215 operator setting clamped to the worker/spawn ceiling.
 * NOT-371: repository identity never gates admission — only this global count
 * plus the shared eligibility rules (readiness, health, caps, declared blockers).
 */
export type CapacityPolicy = (activeIssues: ActiveIssueRef[]) => number;

export const sequentialCapacityPolicy: CapacityPolicy = (activeIssues) => {
  const occupying = activeIssues.filter((i) => issueOccupiesAdmissionSlot(i)).length;
  return Math.max(0, 1 - occupying);
};

/** NOT-215: global fixed capacity N. Lowering N never preempts — free slots just go to 0. */
export function fixedCapacityPolicy(limit: number): CapacityPolicy {
  return (activeIssues) => {
    const occupying = activeIssues.filter((i) => issueOccupiesAdmissionSlot(i)).length;
    return Math.max(0, limit - occupying);
  };
}

/**
 * No Runner capacity gate: model runs are cloud-side and Agent Runner
 * queues its own jobs, so admission never reads, reserves or waits on
 * Runner weight. (Dealer 1.6.0 probed Deck's `/api/runner/capacity`,
 * a route no Deck version serves; every probe read "unavailable" and
 * admitted zero, so queued issues sat on `Waiting for slot` forever.)
 * Admission is bounded only by the owner's WIP setting and by developer
 * accounts that are actually out of usage (stored caps).
 */

/** Serializes admission entry points so walks cannot interleave eligibility awaits. */
let admissionMutexTail: Promise<void> = Promise.resolve();

async function withAdmissionLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const acquired = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waitFor = admissionMutexTail;
  admissionMutexTail = waitFor.then(() => acquired);
  await waitFor;
  try {
    return await fn();
  } finally {
    release();
  }
}

/** The live bounds on incremental starts this tick. */
export interface IncrementalStartBounds {
  /** Owner WIP setting minus occupying issues, floored at 0. */
  remainingOwnerWip: number;
  /** Queued entries whose developer capacity account is not stored-capped. */
  uncappedEligibleRuntimes: number;
}

/**
 * Incremental starts = min(remaining owner WIP, uncapped eligible
 * runtimes). A full owner WIP or an all-capped queue returns zero; there
 * is no Runner weight term.
 */
export function incrementalStartRoom(bounds: IncrementalStartBounds): number {
  const uncapped = Math.max(0, Math.floor(bounds.uncappedEligibleRuntimes));
  return Math.max(0, Math.min(Math.max(0, Math.floor(bounds.remainingOwnerWip)), uncapped));
}

/** Queued entries whose developer account is not stored-capped (no probe is started). */
function countUncappedEligibleQueued(): number {
  let count = 0;
  for (const entry of listQueuedEntries()) {
    const issue = getIssue(entry.issueId);
    if (!issue) continue;
    const agentId = issue.developerAgentId;
    if (!agentId) {
      count += 1;
      continue;
    }
    const agent = getAgent(agentId);
    if (!agent) {
      count += 1;
      continue;
    }
    if (!storedCapacityBlocksRouting(agent.runtime, resolveProfileModel(agent))) count += 1;
  }
  return count;
}

/**
 * Live bounds for one tick from the persisted setting and the queue.
 * `extraUncappedEligible` counts one executing issue that is not in the
 * queue (direct execute) so the uncapped term never reads zero for it.
 */
export function incrementalBounds(
  activeIssues: ActiveIssueRef[],
  extraUncappedEligible = 0
): IncrementalStartBounds {
  const occupying = activeIssues.filter((i) => issueOccupiesAdmissionSlot(i)).length;
  return {
    remainingOwnerWip: Math.max(0, getMaxActiveIssues() - occupying),
    uncappedEligibleRuntimes: countUncappedEligibleQueued() + Math.max(0, Math.floor(extraUncappedEligible)),
  };
}

/** NOT-1305: the stored-cap refusal text for one issue, when capped. */
function storedCapReason(issue: Issue): string | null {
  const agentId = issue.developerAgentId;
  if (!agentId) return null;
  const agent = getAgent(agentId);
  if (!agent) return null;
  const avail = storedCapacityAvailability(agent.runtime, resolveProfileModel(agent));
  if (!availabilityBlocksRouting(avail)) return null;
  const capacityKey = capacityAccountKey(agent.runtime, resolveProfileModel(agent));
  return `runtime capped: ${capacityKey} until ${avail.until} (${avail.reason})`;
}

/** NOT-1305: stored-cap state of one issue's developer account (never probes). */
function developerStoredCapped(issue: Issue): boolean {
  const agentId = issue.developerAgentId;
  if (!agentId) return false;
  const agent = getAgent(agentId);
  if (!agent) return false;
  return storedCapacityBlocksRouting(agent.runtime, resolveProfileModel(agent));
}

/**
 * Shipping policy: free slots are the clamp above — owner WIP read fresh
 * from the persisted setting on every call, and uncapped eligible
 * runtimes. Lowering any bound never preempts; free slots just go to 0.
 * Equals sequential when the setting is 1.
 */
export const defaultCapacityPolicy: CapacityPolicy = (activeIssues) =>
  incrementalStartRoom(incrementalBounds(activeIssues));

let capacityPolicy: CapacityPolicy = defaultCapacityPolicy;

/** Test wiring — swap the single CapacityPolicy function. */
export function setCapacityPolicyForTests(policy: CapacityPolicy): void {
  capacityPolicy = policy;
}

export function resetCapacityPolicyForTests(): void {
  capacityPolicy = defaultCapacityPolicy;
}

export function countOccupyingIssues(): number {
  return listOccupyingIssues().length;
}

function listOccupyingIssues(): ActiveIssueRef[] {
  // NOT-1448: released capped reviews are excluded here so every capacity
  // consumer (policies, incremental bounds, admission status) shares the
  // one predicate above.
  return listIssues([...occupyingStatuses])
    .filter((i) => issueOccupiesAdmissionSlot(i))
    .map((i) => ({ id: i.id, status: i.status, repo: i.repo }));
}

/** NOT-1448: free admission slots under the shipping policy, right now. */
export function freeAdmissionSlots(nowMs = Date.now()): number {
  return defaultCapacityPolicy(listOccupyingIssues());
}

/**
 * NOT-215 read model for the Admission queue header: truthful active / waiting /
 * limit counts, the persisted setting, the worker/spawn ceiling, the offerable
 * values, and whether occupancy currently exceeds the limit (a human-action
 * resume may briefly push it over — admission then stays paused, never preempts).
 */
export function getAdmissionStatus(): AdmissionStatus {
  const active = countOccupyingIssues();
  const waiting = listQueuedEntries().length;
  const maxActiveIssues = getMaxActiveIssues();
  // No Runner capacity ceiling: the limit is the owner WIP setting. The
  // ceiling is only the UI offer range (the local offer range, widened to
  // the current setting and occupancy) and never gates admission.
  const limit = maxActiveIssues;
  const ceiling = Math.max(admissionLimitOptions().length, maxActiveIssues, active);
  const options: number[] = [];
  for (let v = 1; v <= ceiling; v++) options.push(v);
  return {
    active,
    waiting,
    limit,
    maxActiveIssues,
    ceiling,
    options,
    overCap: active > limit,
  };
}

export type EligibilityResult = { ok: true } | { ok: false; reason: string };

/**
 * Shared per-`admitNext()` context — see `defaultAgentHealth` for why deckOnline lives here,
 * and NOT-104 for why the blocker snapshot is fetched once per tick rather than per entry.
 */
export type EligibilityContext = {
  deckOnline: boolean;
  blockers: BlockerSnapshot;
  /** NOT-158: operator-facing cause when a Linear-sourced issue has no blocker snapshot. */
  blockersUnavailableReason?: string;
  /**
   * NOT-1952: per-source unavailable reasons, by source kind. An issue parks
   * with its own source's reason (a failing second tracker names itself and
   * never borrows another source's cause); the single string above remains
   * the fallback for contexts built without the map.
   */
  blockersUnavailableReasonsBySource?: ReadonlyMap<string, string>;
  /**
   * NOT-1816: Linear ids of closed blockers whose linked PR this tick's
   * external-merge recheck confirmed MERGED. Absent (custom test rules) reads
   * as empty — the Linear-Done half of the closed-blocker exception needs no
   * async evidence and still applies.
   */
  externallyMergedBlockerIds?: ReadonlySet<string>;
};

export type EligibilityRule = (
  issue: Issue,
  ctx: EligibilityContext
) => EligibilityResult | Promise<EligibilityResult>;

export type AgentRole = "developer" | "reviewer";

export type AgentHealthCheck = (
  agent: AgentProfile,
  role: AgentRole
) => Promise<EligibilityResult>;

let healthChecker: AgentHealthCheck | null = null;

/** Tests inject a pure checker so admission / pre-spawn health do not hit real CLIs. */
export function setAdmissionHealthCheckerForTests(checker: AgentHealthCheck | null): void {
  healthChecker = checker;
}

async function defaultAgentHealth(
  agent: AgentProfile,
  role: AgentRole,
  deckOnline: boolean
): Promise<EligibilityResult> {
  // NOT-178: Muse Code is a developer-only trial runtime — the reviewer stays Codex/Claude.
  if (role === "reviewer") {
    const ineligible = reviewerIneligibilityReason(agent);
    if (ineligible) {
      return { ok: false, reason: `reviewer unhealthy: ${agent.name} — ${ineligible}` };
    }
  }
  // Unit/CI tests must not call real CLIs / Agent Deck — runners usually have no deck MCP.
  // Production leaves this unset. NOT-133 clears it so the real auth classifier still runs.
  if (process.env.AGENT_DEALER_SKIP_AGENT_HEALTH === "1") {
    return { ok: true };
  }
  const health = await healthForAgent(agent, deckOnline);
  // usage_capped is owned by runtimeAvailable — keep agentsHealthy for CLI/workspace/deck.
  // NOT-1548 (repair): reviewer_no_verdict is a reviewer-role-only issue — a
  // profile on a no-verdict streak is unhealthy as a reviewer (and rerouted
  // away from reviews), but the same profile must stay admissible as a
  // developer. Filter it for the developer role here, the single choke point
  // both admission and the worker-loop pre-spawn gate call.
  const nonCap = health.issues.filter(
    (i) =>
      i.code !== "usage_capped" &&
      i.code !== "capacity_recheck" &&
      !(role === "developer" && i.code === "reviewer_no_verdict")
  );
  if (nonCap.length > 0) {
    return {
      ok: false,
      // NOT-156: name the role so a parked review is not read as a blocked developer admit.
      reason: `${role} unhealthy: ${agent.name} — ${nonCap.map((i) => i.message).join("; ")}`,
    };
  }
  return { ok: true };
}

/**
 * Fail-closed health for one role (NOT-156). Admission checks the role about to start
 * (developer for `startWorkflowCore`); the worker loop re-checks the leased item's role
 * before spawn so a later reviewer round parks without burning infra when only the
 * reviewer is unhealthy.
 */
/**
 * Health/eligibility for one explicit profile — the same checker the worker loop
 * gates spawn on. NOT-1257's usage-cap fallback selection runs each candidate
 * through this before rerouting, so a cap reroute can never land on a profile
 * the worker loop would immediately defer as agent_unhealthy.
 */
export async function checkAgentHealthyForRole(
  agent: AgentProfile,
  role: AgentRole,
  ctx: Pick<EligibilityContext, "deckOnline">
): Promise<EligibilityResult> {
  const check =
    healthChecker ?? ((a: AgentProfile, r: AgentRole) => defaultAgentHealth(a, r, ctx.deckOnline));
  return check(agent, role);
}

export async function checkRoleAgentHealthy(
  issue: Issue,
  role: AgentRole,
  ctx: Pick<EligibilityContext, "deckOnline">
): Promise<EligibilityResult> {
  const agentId = role === "developer" ? issue.developerAgentId : issue.reviewerAgentId;
  if (!agentId) return { ok: false, reason: `missing ${role} agent` };
  const agent = getAgent(agentId);
  if (!agent) return { ok: false, reason: `${role} agent not found` };
  const result = await checkAgentHealthyForRole(agent, role, ctx);
  // NOT-308: a Muse verdict the gate cannot clear by itself (`missing`, or an exhausted
  // `error`) must reach the operator as a human action on this issue — deduped per
  // version and verdict kind, so repeated polls never pile up. Best-effort: escalation never fails health.
  if (role === "developer" && agent.runtime === "muse_code") {
    try {
      ensureMuseCapabilityEscalation(issue.id);
    } catch {
      // The gate already reported; a failed escalation must not flip it.
    }
  }
  return result;
}

async function checkAgentsHealthy(issue: Issue, ctx: EligibilityContext): Promise<EligibilityResult> {
  // Admit always starts a developer round — do not require reviewer health yet (NOT-156).
  return checkRoleAgentHealthy(issue, "developer", ctx);
}

/**
 * Status must be startable (`ready`, or `needs_human` with no active workflow) and
 * checkIssueReadiness must pass — never open product_scope_decision.
 */
function issueReadinessRule(issue: Issue): EligibilityResult {
  // NOT-1780: an operator hold parks the queue entry in place — it keeps its
  // position and reads why, and admission admits nothing for it until resumed.
  const pauseReason = operatorPauseReasonForIssue(issue);
  if (pauseReason !== null) {
    return { ok: false, reason: `Paused: ${pauseReason}` };
  }
  if (!startableStatuses.has(issue.status)) {
    return { ok: false, reason: `issue status is ${issue.status} — not startable` };
  }
  if (getActiveWorkflowInstance(issue.id)) {
    return { ok: false, reason: "issue already has an active workflow" };
  }
  const readiness = checkIssueReadiness(issue);
  if (!readiness.ok) {
    if (readiness.missing.includes("acceptance criteria") && readiness.missing.length === 1) {
      return { ok: false, reason: "missing acceptance criteria" };
    }
    return { ok: false, reason: `missing ${readiness.missing.join(", ")}` };
  }
  return { ok: true };
}

function runtimeAvailableRule(issue: Issue): EligibilityResult {
  // NOT-156: only the developer runtime gates admit; reviewer caps are enforced at lease
  // time in the worker loop (same place as role health for the active work item).
  // NOT-1305: admission reads the centralized per-account observation as stored
  // and never starts a local probe — an unexpired verified cap (or an account
  // switch away from it) decides here; lease-time gates keep their live
  // re-check and the NOT-1257 reroute.
  const agentId = issue.developerAgentId;
  if (!agentId) return { ok: true };
  const agent = getAgent(agentId);
  if (!agent) return { ok: true };
  // NOT-1256: Ember Dev (claude_code on Meta) is checked against its own capacity account,
  // never the Anthropic subscription cap Claude Dev records under `claude_code`.
  const capacityKey = capacityAccountKey(agent.runtime, resolveProfileModel(agent));
  const avail = storedCapacityAvailability(agent.runtime, resolveProfileModel(agent));
  if (availabilityBlocksRouting(avail)) {
    return {
      ok: false,
      reason: `runtime capped: ${capacityKey} until ${avail.until} (${avail.reason})`,
    };
  }
  return { ok: true };
}

/**
 * NOT-104: park a Linear-sourced issue while its *declared* blockers are unsatisfied, so a
 * dependent never branches from a base that is missing its upstream work.
 *
 * Manual (`source != 'linear'`) issues have no declared dependency data, so this is a
 * permanent no-op for them — including while Linear is unreachable, which is what keeps a
 * Linear outage from pausing the whole queue.
 *
 * There is no bypass flag: the escape hatch is editing Linear (drop the relation, or cancel
 * an abandoned blocker), which fixes the cause for every future dependent too. Cycles are
 * not detected — both entries simply park pointing at each other, which is a stalled pair
 * the operator can see and fix, never a wrong run.
 */
/** NOT-1816: shared empty evidence set — no external merge confirmed this tick. */
const NO_EXTERNALLY_MERGED_BLOCKERS: ReadonlySet<string> = new Set();

/**
 * NOT-1816: bound for one linked-PR recheck. The recorded-PR read reuses the
 * merge path's 20s `gh` timeout; admission ticks are ~3s, so a hung read must
 * fail closed (still blocked, retried next tick) rather than stall the tick
 * behind it. Checks for distinct passes run in parallel.
 */
const EXTERNAL_MERGE_RECHECK_TIMEOUT_MS = 5_000;

/**
 * NOT-1816: recheck, against GitHub, the recorded PRs of closed blockers in
 * these snapshots, returning the Linear blocker ids confirmed MERGED. Reuses
 * the existing external-merge detection (`checkExternalMerge`, NOT-196) in
 * its recorded-PR form; only passes `closedBlockerPassesNeedingMergeRecheck`
 * names are read, and anything unreadable stays unmerged (fail closed) —
 * with the cause logged per pass (NOT-1816 repair), never guessed done.
 */
async function externallyMergedBlockerIdsForSnapshots(
  snapshots: Iterable<BlockerSnapshot>
): Promise<Set<string>> {
  const candidates = new Map<string, { blockerId: string; pass: Issue }>();
  for (const snapshot of snapshots) {
    for (const blockers of snapshot.values()) {
      for (const candidate of closedBlockerPassesNeedingMergeRecheck(blockers)) {
        if (!candidates.has(candidate.pass.id)) candidates.set(candidate.pass.id, candidate);
      }
    }
  }
  const merged = new Set<string>();
  await Promise.all(
    [...candidates.values()].map(async ({ blockerId, pass }) => {
      if (await linkedPrMerged(blockerId, pass)) merged.add(blockerId);
    })
  );
  return merged;
}

/**
 * NOT-1816 (repair): the last failure line logged per blocker pass, so a
 * GitHub/checkout outage is reported once with its cause per distinct
 * failure — loudly, but not once per 3s tick — and a later different cause
 * (or a recovery) is news again. Mirrors the blocker-fetch log discipline
 * in `dependencies.ts`.
 */
const lastExternalMergeRecheckFailureByPass = new Map<string, string>();

function noteExternalMergeRecheckFailure(blockerId: string, pass: Issue, cause: string): void {
  const text = cause.replace(/\s+/g, " ").trim();
  const short = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  const line =
    `[coordinator] external merge recheck for blocker ${blockerId} ` +
    `(pass ${pass.id}, PR #${pass.prNumber ?? "none"}) failed: ${short || "unknown cause"} ` +
    `— treating the PR as unmerged and retrying next tick`;
  if (lastExternalMergeRecheckFailureByPass.get(pass.id) === line) return;
  lastExternalMergeRecheckFailureByPass.set(pass.id, line);
  console.error(line);
}

/**
 * One bounded external-merge read: only a confirmed MERGED counts. A read
 * that cannot answer (timeout, `gh`/checkout failure, unrecognized state)
 * still fails closed to unmerged — but NOT-1816 (repair) it logs the cause
 * with the blocker/pass/PR it belongs to instead of silently repeating the
 * unmerged verdict every tick.
 */
async function linkedPrMerged(blockerId: string, pass: Issue): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const check = await Promise.race([
      checkExternalMerge(pass),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("external merge recheck timed out")),
          EXTERNAL_MERGE_RECHECK_TIMEOUT_MS
        );
      }),
    ]);
    if (check.externalMergeState === "merged") {
      lastExternalMergeRecheckFailureByPass.delete(pass.id);
      return true;
    }
    if (check.externalMergeState === "unknown") {
      noteExternalMergeRecheckFailure(
        blockerId,
        pass,
        check.externalMergeError ?? "GitHub PR state unreadable (unknown)"
      );
    } else {
      // A readable answer (open, closed-unmerged, no PR): no failure to report.
      lastExternalMergeRecheckFailureByPass.delete(pass.id);
    }
    return false;
  } catch (err) {
    noteExternalMergeRecheckFailure(
      blockerId,
      pass,
      err instanceof Error ? err.message : String(err)
    );
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** NOT-1816: resolve a dead-blocker warning the current snapshot no longer justifies. */
function resolveStaleDeadBlockerAction(action: HumanAction, note: string): void {
  try {
    resolveHumanAction(action.id, "system", { choice: "dismissed", note });
  } catch (err) {
    console.error("[coordinator] stale dead-blocker human action", err);
  }
}

/** NOT-1816: blocker identifiers an open warning's evidence names, or null when unreadable. */
function deadBlockerIdentifiersFromEvidence(evidenceJson: string | null): string[] | null {
  if (!evidenceJson) return null;
  try {
    const parsed = JSON.parse(evidenceJson) as { deadBlockers?: unknown };
    if (!Array.isArray(parsed.deadBlockers)) return null;
    const identifiers: string[] = [];
    for (const entry of parsed.deadBlockers) {
      if (!entry || typeof entry !== "object") return null;
      const identifier = (entry as { identifier?: unknown }).identifier;
      if (typeof identifier !== "string") return null;
      identifiers.push(identifier);
    }
    return identifiers;
  } catch {
    return null;
  }
}

function sameIdentifiers(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((id, i) => id === sortedB[i]);
}

/**
 * NOT-1465: a queued issue whose dealer-linked blocker ended `closed` without merging
 * can never be admitted (`blockerVerdict` releases a dealer-linked blocker only on
 * `done`), so admission asks a human instead of parking it silently forever. Opens
 * exactly one `blocked_by_closed_blocker` action on the dependent, naming each dead
 * blocker and its Dealer status, with the two recoveries (re-run the blocker, or drop
 * the `blocks` relation) as its response options. Idempotent: while an action of this
 * type is open on the issue no second is raised, however many ticks re-observe the
 * same dead blocker. Best-effort like the muse-capability escalation — a failed raise
 * must never stall the tick (the entry simply stays parked and the next tick retries).
 *
 * NOT-1816: this is now a reconciliation, not just a raise. Each tick recomputes
 * the dead set from the *current* snapshot plus this tick's completion evidence
 * (`externallyMergedBlockerIds`, and Linear Done inside `deadBlockers`):
 *
 * - no dead blocker remains → an open warning is obsolete (its blocker merged
 *   outside Dealer, reached Linear Done, or Linear no longer declares it — e.g.
 *   canceled B replaced by active C) and is resolved by system, never reopened
 *   by a later tick while the facts still say so;
 * - the dead set changed identity → the stale warning is resolved and a fresh
 *   one names the current dead blockers, so the open warning always names a
 *   current unsatisfied closed blocker;
 * - the dead set is unchanged → the one open warning stands, whatever the tick
 *   count. A missing snapshot (unknown, e.g. a Linear outage) neither raises
 *   nor clears: missing evidence proves nothing either way.
 */
export function ensureDeadBlockerAction(
  issue: Issue,
  blockers: BlockerSnapshot,
  externallyMergedBlockerIds: ReadonlySet<string> = NO_EXTERNALLY_MERGED_BLOCKERS
): void {
  if (!isDependencyTracked(issue)) return;
  const snapshot = blockers.get(issue.externalId);
  if (!snapshot) return;
  const dead = deadBlockers(snapshot, { externallyMergedBlockerIds });
  const open = findOpenHumanAction(issue.id, "blocked_by_closed_blocker");
  if (dead.length === 0) {
    if (open) {
      resolveStaleDeadBlockerAction(
        open,
        "No current closed blocker names this warning — resolved by admission (NOT-1816)"
      );
    }
    return;
  }
  if (open) {
    const named = deadBlockerIdentifiersFromEvidence(open.evidenceJson);
    const current = dead.map((b) => b.identifier);
    if (!named || sameIdentifiers(named, current)) return;
    resolveStaleDeadBlockerAction(
      open,
      `Warning named ${named.join(", ")}, but the current dead blockers are ${current.join(", ")} — resolved by admission (NOT-1816)`
    );
  }
  const named = dead.map((b) => `${b.identifier} (Dealer status: ${b.dealerStatus})`).join(", ");
  const reason = `Blocked by ${named} — closed without merging, so this issue can never start`;
  try {
    createHumanAction({
      issueId: issue.id,
      actionType: "blocked_by_closed_blocker",
      reason,
      question:
        `${reason}. Re-run ${dead.map((b) => b.identifier).join(", ")} so a fresh pass can merge, ` +
        `or drop the blocks relation in Linear.`,
      evidence: { deadBlockers: dead },
      responseOptions: DEAD_BLOCKER_RESPONSE_OPTIONS,
    });
  } catch (err) {
    console.error("[coordinator] dead-blocker human action", err);
  }
}

/**
 * NOT-1816: Linear ids whose blocker facts this tick must re-fetch instead of
 * serving from the 60s TTL cache. The cache otherwise defeats the closed-
 * blocker recheck on the production path: a relation replaced (B → C) or a
 * closed blocker marked Done just after a fetch would stay invisible until
 * the entry aged out, and the warning reconciliation below would keep
 * rendering the old facts. The refresh population is exactly the dependents
 * whose outcome can turn on current facts:
 *
 * - an open `blocked_by_closed_blocker` warning — it may now be obsolete
 *   (blocker replaced, Done, or externally merged) and must be resolvable on
 *   this tick, not up to a minute from now; or
 * - a cached snapshot still naming a dead closed blocker — the same facts
 *   `deadBlockers` would render this tick, including a blocker whose dealer
 *   pass closed locally since the fetch.
 *
 * Every other queued issue keeps the TTL cache (and the failure backoff
 * still bounds forced fetches), so ordinary ticks cost no extra Linear
 * traffic. The fresh result re-caches, so a dependent leaves this population
 * the tick its blocker stops being dead.
 */
function blockerRefreshIdsForAdmission(issues: Issue[]): ReadonlySet<string> {
  const refresh = new Set<string>();
  for (const issue of issues) {
    if (!isDependencyTracked(issue)) continue;
    if (findOpenHumanAction(issue.id, "blocked_by_closed_blocker")) {
      refresh.add(issue.externalId);
      continue;
    }
    const cached = cachedBlockersFor(issue.externalId, issue.source);
    if (cached && deadBlockers(cached).length > 0) refresh.add(issue.externalId);
  }
  return refresh;
}

/**
 * NOT-1816 (repair): reconcile open dead-blocker warnings whose dependent is
 * no longer in the queue. The queued reconciliations (full-capacity and
 * whole-queue passes) only inspect queued entries, so a dependent that was
 * dequeued or closed after its warning opened would keep a stale warning
 * forever — even after its blocker reached Linear Done, merged externally,
 * or was replaced. This pass runs on every tick (after housekeeping, before
 * either capacity branch returns) over exactly the issues carrying an open
 * `blocked_by_closed_blocker` action outside the queue, force-refreshing
 * their Linear facts and applying the same `ensureDeadBlockerAction`
 * reconciliation: obsolete warnings resolve, a changed dead set is
 * re-rendered against current blockers, and a missing snapshot (Linear
 * outage) still neither raises nor clears. Issues with no open warning cost
 * no Linear traffic here.
 */
async function reconcileOpenDeadBlockerWarningsOutsideQueue(): Promise<void> {
  const open = listOpenHumanActions().filter(
    (a) => a.actionType === "blocked_by_closed_blocker" && a.issueId
  );
  if (open.length === 0) return;
  const queuedIssueIds = new Set(listQueuedEntries().map((entry) => entry.issueId));
  const orphanIssueIds = [...new Set(open.map((a) => a.issueId!))].filter(
    (issueId) => !queuedIssueIds.has(issueId)
  );
  if (orphanIssueIds.length === 0) return;
  const orphanIssues = orphanIssueIds
    .map((issueId) => getIssue(issueId))
    .filter((issue): issue is Issue => issue !== null);
  if (orphanIssues.length === 0) return;
  const tracked = orphanIssues.filter(isDependencyTracked);
  const blockers = await blockerSnapshotFor(tracked, {
    forceRefreshExternalIds: new Set(tracked.map((issue) => issue.externalId)),
  });
  const externallyMerged = await externallyMergedBlockerIdsForSnapshots([blockers]);
  for (const issue of orphanIssues) {
    ensureDeadBlockerAction(issue, blockers, externallyMerged);
  }
}

function blockedByDependency(issue: Issue, ctx: EligibilityContext): EligibilityResult {
  if (!isDependencyTracked(issue)) return { ok: true };
  const blockers = ctx.blockers.get(issue.externalId);
  // Absent means unknown, not unblocked (see BlockerSnapshot) — park until the next fetch.
  if (!blockers) {
    return {
      ok: false,
      reason:
        ctx.blockersUnavailableReasonsBySource?.get(issue.source) ??
        ctx.blockersUnavailableReason ??
        DEPENDENCY_STATE_UNAVAILABLE,
    };
  }
  const reason = unsatisfiedBlockerReason(blockers, {
    externallyMergedBlockerIds: ctx.externallyMergedBlockerIds ?? NO_EXTERNALLY_MERGED_BLOCKERS,
  });
  return reason ? { ok: false, reason } : { ok: true };
}

/** Initial eligibility rules — NOT-104 adds blockedByDependency here, not new machinery. */
export const defaultEligibilityRules: EligibilityRule[] = [
  issueReadinessRule,
  checkAgentsHealthy,
  runtimeAvailableRule,
  blockedByDependency,
];

let eligibilityRules: EligibilityRule[] = defaultEligibilityRules;

export function setEligibilityRulesForTests(rules: EligibilityRule[]): void {
  eligibilityRules = rules;
}

export function resetEligibilityRulesForTests(): void {
  eligibilityRules = defaultEligibilityRules;
}

async function evaluateEligibility(issue: Issue, ctx: EligibilityContext): Promise<EligibilityResult> {
  for (const rule of eligibilityRules) {
    const result = await rule(issue, ctx);
    if (!result.ok) return result;
  }
  return { ok: true };
}

/**
 * Level-triggered admission: while free slots exist, walk queued entries in position
 * order, record wait_reason on ineligible ones (skip-ahead), and admit every eligible
 * entry via startWorkflowCore (which force-admits the queue entry in the same
 * transaction) — one tick fills every newly free slot, not just one.
 *
 * NOT-371: repository identity is not an admission gate. Independent issues for the
 * same repository admit concurrently up to the global limit; only declared Linear
 * blockers (NOT-104) order dependent work.
 *
 * Returns the first issue admitted this tick (null when none). Lowering the limit
 * only drives free slots to 0 — running work is never interrupted or preempted.
 *
 * Queue housekeeping (closed / already-running → leave queued) always runs, even when
 * capacity is full — otherwise a start that bypassed admitNext could leave a stale row.
 */
export type AdmittedIssue = { issueId: string; instance: WorkflowInstance; workItem: WorkItem };

/**
 * Admission walks are serialized, and every admission re-checks the
 * owner WIP bound inside its transaction, so concurrent ticks/Manual
 * Starts cannot over-admit.
 */
export async function admitNext(): Promise<AdmittedIssue | null> {
  return withAdmissionLock(() => admitNextLocked());
}

async function admitNextLocked(): Promise<AdmittedIssue | null> {
  const freeSlots = capacityPolicy(listOccupyingIssues());
  const entries = listQueuedEntries();

  // Housekeeping pass — independent of free slots.
  for (const entry of entries) {
    const issue = getIssue(entry.issueId);
    if (!issue || issue.status === "done" || issue.status === "closed") {
      markQueueEntryRemoved(entry.issueId);
      continue;
    }
    if (getActiveWorkflowInstance(entry.issueId)) {
      markQueueEntryAdmitted(entry.issueId);
    }
  }

  // NOT-1816 (repair): after housekeeping (so an entry it just removed counts
  // as outside the queue), reconcile open dead-blocker warnings on issues no
  // longer queued. Runs before the full-capacity return and the empty-queue
  // return below, so every tick inspects every open warning.
  await reconcileOpenDeadBlockerWarningsOutsideQueue();

  // NOT-168: capacity-full time is durable evidence, not just a read-time overlay.
  // Persist the composed reason only where it differs — setQueueWaitReason no-ops on
  // repeats, so a full system writes once per entry per transition, never per tick.
  // NOT-921: a full system still resolves declared Linear blockers, so an issue queued
  // while full reads `Waiting for slot · Blocked by ...` instead of slot-only. Each part
  // refreshes independently: clearing blockers persists slot-only, freeing a slot lets
  // the next tick persist the blocker-only reason. Other gates (health, readiness,
  // unavailable data) stay masked until a slot frees, as before.
  // NOT-1305: when owner WIP has room but every queued
  // developer account is stored-capped, this is not a slot wait — fall
  // through to the walk so each entry records its cap reason (and a later
  // uncapped entry can never be masked by the all-capped head).
  const allCapped =
    capacityPolicy === defaultCapacityPolicy &&
    freeSlots <= 0 &&
    (() => {
      const bounds = incrementalBounds(listOccupyingIssues());
      return (
        bounds.remainingOwnerWip > 0 &&
        bounds.uncappedEligibleRuntimes === 0 &&
        listQueuedEntries().length > 0
      );
    })();
  if (freeSlots <= 0 && !allCapped) {
    const fullEntries = listQueuedEntries();
    const fullIssues = fullEntries
      .map((entry) => getIssue(entry.issueId))
      .filter((issue): issue is Issue => issue !== null);
    const fullBlockers = await blockerSnapshotFor(fullIssues, {
      // NOT-1816: dead-blocker dependents re-fetch current Linear facts this
      // tick instead of rendering the TTL cache (see the helper above).
      forceRefreshExternalIds: blockerRefreshIdsForAdmission(fullIssues),
    });
    // NOT-1816: the full tick recomputes closed-blocker satisfaction too, so a
    // stale warning clears (and the composed reason drops the satisfied
    // blocker) even while the system is full.
    const fullExternallyMerged = await externallyMergedBlockerIdsForSnapshots([fullBlockers]);
    for (const entry of fullEntries) {
      const issue = getIssue(entry.issueId);
      // NOT-1465: a dead blocker is surfaced even while the system is full — the
      // snapshot this tick already fetched is the same evidence the wait reason uses.
      if (issue) ensureDeadBlockerAction(issue, fullBlockers, fullExternallyMerged);
      let blockedByIds: string[] = [];
      if (issue && isDependencyTracked(issue)) {
        const snapshot = fullBlockers.get(issue.externalId);
        // Missing snapshot means unknown, not unblocked — but when full the slot part
        // is the durable evidence; the unavailable diagnostic surfaces once a slot frees.
        if (snapshot) {
          blockedByIds = unsatisfiedBlockerIds(snapshot, {
            externallyMergedBlockerIds: fullExternallyMerged,
          });
        }
      }
      const combined = formatQueueWaitReason({ waitingForSlot: true, blockedByIds });
      if (combined) setQueueWaitReason(entry.id, combined);
    }
    return null;
  }

  // Re-list after housekeeping so admitted/removed rows are gone.
  const remaining = listQueuedEntries();
  if (remaining.length === 0) return null;

  // One deck-health check per tick, shared across every queued entry and role. Each
  // agent's health check otherwise re-hits agent-deck's uncached /health endpoint per
  // entry per role; with several issues queued and agent-deck slow/unreachable that
  // serially stalls this loop, which worker-loop runs before any real work dispatch.
  //
  // Same shape for NOT-104's blocker snapshot: one batched, timeout-bounded Linear query
  // for the whole remaining queue. NOT-921: the full-capacity path above already fetched
  // its own snapshot, so a busy system still makes one batched call per tick.
  const queuedIssues = remaining
    .map((entry) => getIssue(entry.issueId))
    .filter((issue): issue is Issue => issue !== null);
  const [deckOnline, blockers] = await Promise.all([
    checkAgentDeckHealth(),
    // NOT-1816: force-refresh the dead-blocker population (open warning or a
    // cached dead closed blocker) so this tick's verdict and reconciliation
    // read current Linear relations/states, not the 60s TTL cache; all other
    // queued issues keep the cache. See `blockerRefreshIdsForAdmission`.
    blockerSnapshotFor(queuedIssues, {
      forceRefreshExternalIds: blockerRefreshIdsForAdmission(queuedIssues),
    }),
  ]);
  // NOT-1816: recheck closed blockers' linked PRs against current GitHub state
  // once per tick, so the verdict and the warning reconciliation below read
  // today's facts — not the pass that recorded `closed`.
  const externallyMergedBlockerIds = await externallyMergedBlockerIdsForSnapshots([blockers]);
  const ctx: EligibilityContext = {
    deckOnline,
    blockers,
    blockersUnavailableReason: blockerUnavailableReason(),
    blockersUnavailableReasonsBySource: blockerUnavailableReasonsBySource(),
    externallyMergedBlockerIds,
  };

  const admitted: AdmittedIssue[] = [];

  // NOT-1465/NOT-1816: reconcile every queued dependent's dead-blocker warning
  // against this tick's snapshot + completion evidence BEFORE the admission
  // walk. The walk stops as soon as the free slots fill (and again if capacity
  // vanishes mid-walk), so reconciling inside it would leave a later entry's
  // obsolete warning open after a successful tick — e.g. an earlier eligible
  // issue takes the last slot while a later dependent's blocker was replaced
  // or satisfied. One pass over the whole queue keeps the exit predicate:
  // after one tick, only current unsatisfied closed blockers have open
  // warnings. Missing issues are skipped here; the walk marks them removed.
  for (const entry of remaining) {
    const issue = getIssue(entry.issueId);
    if (issue) ensureDeadBlockerAction(issue, ctx.blockers, externallyMergedBlockerIds);
  }

  for (const entry of remaining) {
    // Slots filled mid-walk — stop. The read-time slot overlay
    // (listQueuedEntriesForRead) already reports the full state; persisting a slot
    // reason here would overwrite more informative per-entry reasons.
    // (freeSlots 0 in the all-capped fallthrough still walks to record reasons;
    // the in-transaction capacity re-check admits nothing there.)
    if (freeSlots > 0 && admitted.length >= freeSlots) break;

    const issue = getIssue(entry.issueId);
    if (!issue) {
      markQueueEntryRemoved(entry.issueId);
      continue;
    }

    // Dead-blocker warnings were reconciled for the whole queue above, before
    // the slot-fill break below could skip this entry (NOT-1816).
    const eligibility = await evaluateEligibility(issue, ctx);
    if (!eligibility.ok) {
      setQueueWaitReason(entry.id, eligibility.reason);
      continue;
    }

    try {
      const started = getDb().transaction(() => {
        // Dequeue race: operator may have removed the entry during async eligibility checks.
        if (!getQueuedEntryForIssue(entry.issueId)) {
          throw new StartPreconditionError(409, "queue entry no longer queued");
        }
        // Re-check capacity inside the txn so a concurrent Manual Start cannot
        // double-admit. This tick's own admissions are already committed to the DB
        // by startWorkflowCore, so the live occupying count includes them.
        if (capacityPolicy(listOccupyingIssues()) <= 0) {
          throw new StartPreconditionError(409, "no free admission slots");
        }
        // Force-admit lives inside startWorkflowCore — single owner for start-path-queue-sync.
        const started = startWorkflowCore(entry.issueId);
        return started;
      })();
      admitted.push({ issueId: entry.issueId, ...started });
    } catch (err) {
      const message =
        err instanceof StartPreconditionError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      // Entry was dequeued — nothing to record; try the next entry.
      if (message.includes("no longer queued")) continue;
      // Capacity exhausted mid-walk (concurrent Manual Start) — stop; do not write wait reasons.
      if (message.includes("no free admission slots")) break;
      setQueueWaitReason(entry.id, message);
    }
  }
  return admitted[0] ?? null;
}

/**
 * NOT-118 read-time wait reason. NOT-921: exactly `Waiting for slot` — never running
 * titles, IDs, names, or counts. The row's own title stays separate in the UI.
 */
export function slotWaitReason(): string | null {
  if (capacityPolicy === defaultCapacityPolicy) {
    // A slot wait means owner WIP is exhausted. An all-capped queue has
    // room but no uncapped runtime — its persisted cap reason must surface
    // instead of a slot overlay.
    const bounds = incrementalBounds(listOccupyingIssues());
    return bounds.remainingOwnerWip > 0 ? null : SLOT_WAIT_REASON;
  }
  if (capacityPolicy(listOccupyingIssues()) > 0) return null;
  return SLOT_WAIT_REASON;
}

/** NOT-1305: true when the only exhausted bound is the uncapped-runtime term. */
function onlyCappedBoundExhausted(extraUncappedEligible = 0): boolean {
  if (capacityPolicy !== defaultCapacityPolicy) return false;
  const bounds = incrementalBounds(listOccupyingIssues(), extraUncappedEligible);
  return (
    bounds.remainingOwnerWip > 0 &&
    bounds.uncappedEligibleRuntimes === 0
  );
}

/**
 * NOT-371: rows persisted under the removed NOT-215 per-repository exclusion still
 * carry `waiting for repository slot` text until a tick or refresh overwrites them.
 * The read model never emits that dead reason — it clears to "next up" (or the live
 * capacity overlay) so operators never see a gate that no longer exists.
 */
const staleRepositorySlotReason = /waiting for repository slot/;

/**
 * The queue as operators read it: 1-based positions (rank, not the raw stored column, which
 * legacy rows may have left sparse) and the current blocker per entry.
 *
 * NOT-921: the slot part is live on every read while the blocker part comes from the last
 * persisted tick. When full, every row carries the live `Waiting for slot` plus any blocker
 * IDs its persisted reason names (`Waiting for slot · Blocked by ...`); other persisted
 * diagnostics (health, readiness, unavailable data) stay masked until a slot frees, as
 * before. When free, a stale persisted slot part clears live to the blocker-only reason
 * (or "next up"), and legacy blocker prose normalizes to `Blocked by ...` without states.
 */
export function listQueuedEntriesForRead(): QueueEntryView[] {
  const waitingForSlot = slotWaitReason() !== null;
  const queuedViews = listQueuedEntries().map((entry, index) => {
    let persisted = entry.waitReason;
    if (persisted && staleRepositorySlotReason.test(persisted)) persisted = null;
    // Pre-NOT-921 slot rows carried running titles (`waiting for slot — running: ...`).
    // They never surface: when full they recompose to the live slot reason below, and
    // when free they are stale capacity. Slot-only (new or legacy) has no blocker IDs.
    const slotOnlyWithoutBlockers =
      persisted != null &&
      /waiting for slot/i.test(persisted) &&
      blockedByIdsFromWaitReason(persisted).length === 0;
    let waitReason: string | null;
    if (waitingForSlot) {
      const blockedByIds = blockedByIdsFromWaitReason(persisted);
      waitReason = formatQueueWaitReason({ waitingForSlot: true, blockedByIds });
    } else if (persisted == null || slotOnlyWithoutBlockers) {
      waitReason = null;
    } else {
      const blockedByIds = blockedByIdsFromWaitReason(persisted);
      if (blockedByIds.length > 0) {
        // Blocker-only (new or legacy) or stale combined: strip any stale slot part and
        // normalize legacy `waiting on ... (state)` to identifiers-only.
        waitReason = formatQueueWaitReason({ waitingForSlot: false, blockedByIds });
      } else {
        // Health, readiness, capped runtime, unavailable data — own prose, unchanged.
        waitReason = persisted;
      }
    }
    return { ...entry, position: index + 1, waitReason };
  });

  // NOT-1448 (repair): released capped reviews are NOT queue rows. They have
  // an active workflow, hold no slot, and cannot be removed/reordered/run-next
  // like queued entries — injecting synthetic `queued` rows here broke the
  // dashboard queue panel and made the header count disagree with
  // getAdmissionStatus().waiting. Their wait reason lives on the issue intent
  // (written by both cap-deferral writers: "— slot released", naming the cap
  // reason and until time) and in capWaitForIssue on the issue detail; once
  // the cap expires and the review waits for a slot, the worker loop rewrites
  // the intent to "waiting for slot" (noteCappedReviewAwaitingAdmissionSlot).
  return queuedViews;
}

export function queueStatusForIssue(
  issueId: string
): { position: number; waitReason: string | null } | null {
  const entry = listQueuedEntriesForRead().find((e) => e.issueId === issueId);
  return entry ? { position: entry.position, waitReason: entry.waitReason } : null;
}

export type StartIssueOutcome =
  | { state: "admitted"; instance: WorkflowInstance; workItem: WorkItem }
  | { state: "queued"; position: number; waitReason: string | null }
  | { state: "error"; code: number; error: string };

export type ExecuteIssueOutcome =
  | { state: "admitted"; instance: WorkflowInstance; workItem: WorkItem }
  | { state: "refused"; reason: string }
  | { state: "error"; code: number; error: string };

/** The round-1 developer item an admitted start enqueued, for a start that raced a tick. */
function developerWorkItemFor(issueId: string, instanceId: string): WorkItem | null {
  return (
    listWorkItemsForIssue(issueId).find(
      (w) => w.workflowInstanceId === instanceId && w.kind === "developer"
    ) ?? null
  );
}

/**
 * NOT-118 Start: make sure the issue is queued, move its entry to position 1, then admit
 * synchronously so an idle system still starts immediately. There is no "start now, skip
 * the queue" escape hatch — when no slot is free (or the issue isn't eligible yet) it waits
 * at the top of the queue with a reason, and is the next one admitted.
 *
 * Every route/CLI/agent start path goes through here. The one ungated exception is a human
 * action resuming a workflow (resolveHumanActionAndAdvance → startWorkflowCore), which may
 * briefly exceed capacity by design (NOT-103 decision 5).
 */
export async function startIssueViaQueue(issueId: string): Promise<StartIssueOutcome> {
  const issue = getIssue(issueId);
  if (!issue) return { state: "error", code: 404, error: "Issue not found" };
  if (getActiveWorkflowInstance(issueId)) {
    return { state: "error", code: 409, error: activeWorkflowConflictMessage(issueId) };
  }
  if (!startableStatuses.has(issue.status)) {
    return { state: "error", code: 409, error: `Issue is ${issue.status} — not startable` };
  }
  // NOT-1780: Start on a paused issue starts nothing and moves nothing — a
  // queued entry keeps its exact place and reads the pause as its wait reason.
  const startPauseReason = operatorPauseReasonForIssue(issue);
  if (startPauseReason !== null) {
    const entry = getQueuedEntryForIssue(issueId);
    if (entry) {
      setQueueWaitReason(entry.id, `Paused: ${startPauseReason}`);
      const queued = queueStatusForIssue(issueId);
      if (queued) return { state: "queued", ...queued };
    }
    return { state: "error", code: 409, error: `Issue is paused by the operator: ${startPauseReason}` };
  }

  try {
    enqueueIssue(issueId); // idempotent when it is already queued
  } catch (err) {
    // Only reachable if the issue turned terminal / started between the checks above and
    // here; enqueueIssue tags those with an HTTP code.
    const code = (err as { code?: number }).code ?? 409;
    return { state: "error", code, error: err instanceof Error ? err.message : String(err) };
  }
  moveQueueEntryToTop(issueId);

  const admitted = await admitNext();
  if (admitted?.issueId === issueId) {
    return { state: "admitted", instance: admitted.instance, workItem: admitted.workItem };
  }

  const queued = queueStatusForIssue(issueId);
  if (queued) return { state: "queued", ...queued };

  // No longer queued and not admitted by this call — a concurrent coordinator tick admitted
  // it between the enqueue and the walk, or an operator dequeued it mid-flight.
  const instance = getActiveWorkflowInstance(issueId);
  const workItem = instance ? developerWorkItemFor(issueId, instance.id) : null;
  if (instance && workItem) return { state: "admitted", instance, workItem };
  return { state: "error", code: 409, error: "Issue left the queue before it could start" };
}

/**
 * NOT-217 strict direct execution: attempt immediate admission for one issue without
 * touching the queue — no enqueue, no move-to-front, no reorder. It bypasses queue
 * *order* only: global capacity, readiness, Linear blockers, agent health, runtime
 * caps, and the active-workflow/frozen-snapshot guard all still refuse (NOT-371:
 * same-repository siblings never refuse — only a full global limit does).
 *
 * The eligibility + capacity checks are the same ones `admitNext` walks (same rules,
 * same policy, same persisted NOT-215 limit); the check, workflow start, and
 * queued-entry transition happen in one transaction via startWorkflowCore (which
 * force-admits an existing queued entry through the existing start path), so two
 * concurrent Execute-now requests cannot double-start an issue or exceed capacity.
 *
 * A refusal writes nothing — a queued issue keeps its exact position and state, and a
 * non-queued issue stays unqueued. Capacity/dependency failure never degrades into a
 * Run next (no enqueue, no move).
 */
export async function executeIssueNow(issueId: string): Promise<ExecuteIssueOutcome> {
  return withAdmissionLock(() => executeIssueNowLocked(issueId));
}

async function executeIssueNowLocked(issueId: string): Promise<ExecuteIssueOutcome> {
  const issue = getIssue(issueId);
  if (!issue) return { state: "error", code: 404, error: "Issue not found" };
  if (getActiveWorkflowInstance(issueId)) {
    return { state: "error", code: 409, error: activeWorkflowConflictMessage(issueId) };
  }
  if (!startableStatuses.has(issue.status)) {
    return { state: "error", code: 409, error: `Issue is ${issue.status} — not startable` };
  }
  // NOT-1780: direct dispatch refuses while paused — nothing is enqueued,
  // moved, or started.
  const executePauseReason = operatorPauseReasonForIssue(issue);
  if (executePauseReason !== null) {
    return { state: "refused", reason: `Paused: ${executePauseReason}` };
  }


  // Fail-closed pre-checks, same order as the admitNext walk: global capacity, then
  // the shared eligibility rules. Read-only — the queue is never written on any path
  // below except startWorkflowCore's own force-admit.
  // NOT-921: a full system still resolves declared blockers so the refusal names both
  // causes (`Waiting for slot · Blocked by ...`), like the queue wait reason.
  // NOT-1305: when only the uncapped-runtime bound is exhausted, fall through
  // to eligibility so the refusal names the stored cap, not a slot. A
  // non-queued uncapped issue counts toward its own bound term.
  const extraUncapped =
    getQueuedEntryForIssue(issueId) || developerStoredCapped(issue) ? 0 : 1;
  const slotExhausted =
    capacityPolicy === defaultCapacityPolicy
      ? incrementalStartRoom(incrementalBounds(listOccupyingIssues(), extraUncapped)) <= 0 &&
        !onlyCappedBoundExhausted(extraUncapped)
      : capacityPolicy(listOccupyingIssues()) <= 0;
  if (slotExhausted) {
    const fullBlockers = await blockerSnapshotFor([issue]);
    const fullExternallyMerged = await externallyMergedBlockerIdsForSnapshots([fullBlockers]);
    let blockedByIds: string[] = [];
    if (isDependencyTracked(issue)) {
      const snapshot = fullBlockers.get(issue.externalId);
      if (snapshot) {
        blockedByIds = unsatisfiedBlockerIds(snapshot, {
          externallyMergedBlockerIds: fullExternallyMerged,
        });
      }
    }
    const reason =
      formatQueueWaitReason({ waitingForSlot: true, blockedByIds }) ?? SLOT_WAIT_REASON;
    return { state: "refused", reason };
  }
  const [deckOnline, blockers] = await Promise.all([
    checkAgentDeckHealth(),
    blockerSnapshotFor([issue]),
  ]);
  const externallyMergedBlockerIds = await externallyMergedBlockerIdsForSnapshots([blockers]);
  const eligibility = await evaluateEligibility(issue, {
    deckOnline,
    blockers,
    blockersUnavailableReason: blockerUnavailableReason(),
    blockersUnavailableReasonsBySource: blockerUnavailableReasonsBySource(),
    externallyMergedBlockerIds,
  });
  if (!eligibility.ok) return { state: "refused", reason: eligibility.reason };

  // Atomic check + start + queue transition. Async eligibility above cannot run inside
  // the sync transaction, so re-verify everything a concurrent start could have changed
  // (occupancy, active workflow, readiness via startWorkflowCore) before writing.
  // A refusal here rolls the transaction back — still no queue mutation.
  try {
    const started = getDb().transaction(() => {
      const fresh = getIssue(issueId);
      if (!fresh) throw new StartPreconditionError(404, "Issue not found");
      if (getActiveWorkflowInstance(issueId)) {
        throw new StartPreconditionError(409, activeWorkflowConflictMessage(issueId));
      }
      // NOT-1305: default-policy room for this issue (extra term above);
      // a swapped test policy keeps its own bound.
      const roomNow =
        capacityPolicy === defaultCapacityPolicy
          ? incrementalStartRoom(incrementalBounds(listOccupyingIssues(), extraUncapped))
          : capacityPolicy(listOccupyingIssues());
      if (roomNow <= 0) {
        throw new StartPreconditionError(
          409,
          onlyCappedBoundExhausted(extraUncapped)
            ? (storedCapReason(fresh) ?? SLOT_WAIT_REASON)
            : (slotWaitReason() ?? SLOT_WAIT_REASON)
        );
      }
      const startedCore = startWorkflowCore(issueId);
      return startedCore;
    })();
    return { state: "admitted", ...started };
  } catch (err) {
    if (err instanceof StartPreconditionError) {
      // A 404 here means the row vanished mid-flight — report it as an error, not a
      // refusal, so the caller does not read it as "still waiting".
      if (err.code === 404) return { state: "error", code: err.code, error: err.message };
      return { state: "refused", reason: err.message };
    }
    throw err;
  }
}

/**
 * NOT-217: re-derive one queued entry's persisted wait reason after an operator edit
 * changed what admission sees (e.g. a new developer agent). Same rule order as the
 * admitNext walk — capacity, shared eligibility — cleared (null) when the issue is
 * currently admittable so the row reads "next up". No reorder, no admit.
 * NOT-371: a stale `waiting for repository slot` row is overwritten here with the
 * current real reason (or cleared), since repository identity no longer gates.
 */
export async function refreshQueueWaitReasonForIssue(
  issueId: string
): Promise<{ position: number; waitReason: string | null } | null> {
  const entry = getQueuedEntryForIssue(issueId);
  if (!entry) return null;
  const issue = getIssue(issueId);
  if (!issue) return null;
  // NOT-1305: all-capped queues refresh to their cap reason via eligibility
  // below, not the slot composition.
  if (capacityPolicy(listOccupyingIssues()) <= 0 && !onlyCappedBoundExhausted()) {
    // NOT-921: same composed full-capacity reason as admitNext — slot plus any
    // unresolved Linear identifiers, each part refreshing independently.
    const fullBlockers = await blockerSnapshotFor([issue]);
    const fullExternallyMerged = await externallyMergedBlockerIdsForSnapshots([fullBlockers]);
    let blockedByIds: string[] = [];
    if (isDependencyTracked(issue)) {
      const snapshot = fullBlockers.get(issue.externalId);
      if (snapshot) {
        blockedByIds = unsatisfiedBlockerIds(snapshot, {
          externallyMergedBlockerIds: fullExternallyMerged,
        });
      }
    }
    const combined = formatQueueWaitReason({ waitingForSlot: true, blockedByIds });
    if (combined) setQueueWaitReason(entry.id, combined);
    return queueStatusForIssue(issueId);
  }
  const [deckOnline, blockers] = await Promise.all([
    checkAgentDeckHealth(),
    blockerSnapshotFor([issue]),
  ]);
  const eligibility = await evaluateEligibility(issue, {
    deckOnline,
    blockers,
    blockersUnavailableReason: blockerUnavailableReason(),
    blockersUnavailableReasonsBySource: blockerUnavailableReasonsBySource(),
    externallyMergedBlockerIds: await externallyMergedBlockerIdsForSnapshots([blockers]),
  });
  setQueueWaitReason(entry.id, eligibility.ok ? null : eligibility.reason);
  return queueStatusForIssue(issueId);
}
