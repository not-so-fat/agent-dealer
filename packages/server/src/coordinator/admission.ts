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
  Issue,
  IssueStatus,
  WorkflowInstance,
} from "@agent-dealer/shared";
import { capacityAccountKey, resolveProfileModel, reviewerIneligibilityReason } from "@agent-dealer/shared";
import {
  admissionLimitOptions,
  getEffectiveMaxActiveIssues,
  getMaxActiveIssues,
  workerSpawnCeiling,
} from "../repository/admission-settings.js";
import { checkAgentDeckHealth } from "../adapters/agent-deck.js";
import { healthForAgent } from "../adapters/agent-health.js";
import { ensureMuseCapabilityEscalation } from "../adapters/muse-capability.js";
import { getDb } from "../db/index.js";
import { getAgent } from "../repository/agents.js";
import { getIssue, listIssues } from "../repository/issues.js";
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
import { resolveCapacityAvailability } from "../capacity/capacity-account.js";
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
  DEPENDENCY_STATE_UNAVAILABLE,
  isDependencyTracked,
  unsatisfiedBlockerIds,
  unsatisfiedBlockerReason,
  type BlockerSnapshot,
} from "./dependencies.js";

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
 * Single swappable capacity function: global free slots = limit − occupying.
 * `sequential` is fixed(1); the shipping default is fixed(N) where N is the
 * persisted NOT-215 operator setting clamped to the worker/spawn ceiling.
 * NOT-371: repository identity never gates admission — only this global count
 * plus the shared eligibility rules (readiness, health, caps, declared blockers).
 */
export type CapacityPolicy = (activeIssues: ActiveIssueRef[]) => number;

export const sequentialCapacityPolicy: CapacityPolicy = (activeIssues) => {
  const occupying = activeIssues.filter((i) => occupyingStatuses.has(i.status)).length;
  return Math.max(0, 1 - occupying);
};

/** NOT-215: global fixed capacity N. Lowering N never preempts — free slots just go to 0. */
export function fixedCapacityPolicy(limit: number): CapacityPolicy {
  return (activeIssues) => {
    const occupying = activeIssues.filter((i) => occupyingStatuses.has(i.status)).length;
    return Math.max(0, limit - occupying);
  };
}

/**
 * Shipping policy: fixed(N) where N is read fresh from the persisted operator
 * setting on every call, so a setting change (or a restart) takes effect on the
 * very next tick with no reload. Equals sequential when the setting is 1.
 */
export const defaultCapacityPolicy: CapacityPolicy = (activeIssues) => {
  const occupying = activeIssues.filter((i) => occupyingStatuses.has(i.status)).length;
  return Math.max(0, getEffectiveMaxActiveIssues() - occupying);
};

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
  return listIssues([...occupyingStatuses]).map((i) => ({ id: i.id, status: i.status, repo: i.repo }));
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
  const ceiling = workerSpawnCeiling();
  const limit = Math.min(maxActiveIssues, ceiling);
  return {
    active,
    waiting,
    limit,
    maxActiveIssues,
    ceiling,
    options: admissionLimitOptions(),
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
  const nonCap = health.issues.filter(
    (i) => i.code !== "usage_capped" && i.code !== "capacity_recheck"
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

async function runtimeAvailableRule(issue: Issue): Promise<EligibilityResult> {
  // NOT-156: only the developer runtime gates admit; reviewer caps are enforced at lease
  // time in the worker loop (same place as role health for the active work item).
  // NOT-733: the stored cap is re-checked live before it parks the queue — an
  // account switch or fresh capacity admits without a restart.
  const agentId = issue.developerAgentId;
  if (!agentId) return { ok: true };
  const agent = getAgent(agentId);
  if (!agent) return { ok: true };
  // NOT-1256: Ember Dev (claude_code on Meta) is checked against its own capacity account,
  // never the Anthropic subscription cap Claude Dev records under `claude_code`.
  const capacityKey = capacityAccountKey(agent.runtime, resolveProfileModel(agent));
  const avail = await resolveCapacityAvailability(agent.runtime, resolveProfileModel(agent));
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
function blockedByDependency(issue: Issue, ctx: EligibilityContext): EligibilityResult {
  if (!isDependencyTracked(issue)) return { ok: true };
  const blockers = ctx.blockers.get(issue.externalId);
  // Absent means unknown, not unblocked (see BlockerSnapshot) — park until the next fetch.
  if (!blockers) return { ok: false, reason: ctx.blockersUnavailableReason ?? DEPENDENCY_STATE_UNAVAILABLE };
  const reason = unsatisfiedBlockerReason(blockers);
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

export async function admitNext(): Promise<AdmittedIssue | null> {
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

  // NOT-168: capacity-full time is durable evidence, not just a read-time overlay.
  // Persist the composed reason only where it differs — setQueueWaitReason no-ops on
  // repeats, so a full system writes once per entry per transition, never per tick.
  // NOT-921: a full system still resolves declared Linear blockers, so an issue queued
  // while full reads `Waiting for slot · Blocked by ...` instead of slot-only. Each part
  // refreshes independently: clearing blockers persists slot-only, freeing a slot lets
  // the next tick persist the blocker-only reason. Other gates (health, readiness,
  // unavailable data) stay masked until a slot frees, as before.
  if (freeSlots <= 0) {
    const fullEntries = listQueuedEntries();
    const fullIssues = fullEntries
      .map((entry) => getIssue(entry.issueId))
      .filter((issue): issue is Issue => issue !== null);
    const fullBlockers = await blockerSnapshotFor(fullIssues);
    for (const entry of fullEntries) {
      const issue = getIssue(entry.issueId);
      let blockedByIds: string[] = [];
      if (issue && isDependencyTracked(issue)) {
        const snapshot = fullBlockers.get(issue.externalId);
        // Missing snapshot means unknown, not unblocked — but when full the slot part
        // is the durable evidence; the unavailable diagnostic surfaces once a slot frees.
        if (snapshot) blockedByIds = unsatisfiedBlockerIds(snapshot);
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
    blockerSnapshotFor(queuedIssues),
  ]);
  const ctx: EligibilityContext = {
    deckOnline,
    blockers,
    blockersUnavailableReason: blockerUnavailableReason(),
  };

  const admitted: AdmittedIssue[] = [];

  for (const entry of remaining) {
    // Slots filled mid-walk — stop. The read-time slot overlay
    // (listQueuedEntriesForRead) already reports the full state; persisting a slot
    // reason here would overwrite more informative per-entry reasons.
    if (admitted.length >= freeSlots) break;

    const issue = getIssue(entry.issueId);
    if (!issue) {
      markQueueEntryRemoved(entry.issueId);
      continue;
    }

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
        return startWorkflowCore(entry.issueId);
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
  if (capacityPolicy(listOccupyingIssues()) > 0) return null;
  return SLOT_WAIT_REASON;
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
  return listQueuedEntries().map((entry, index) => {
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
  const issue = getIssue(issueId);
  if (!issue) return { state: "error", code: 404, error: "Issue not found" };
  if (getActiveWorkflowInstance(issueId)) {
    return { state: "error", code: 409, error: activeWorkflowConflictMessage(issueId) };
  }
  if (!startableStatuses.has(issue.status)) {
    return { state: "error", code: 409, error: `Issue is ${issue.status} — not startable` };
  }

  // Fail-closed pre-checks, same order as the admitNext walk: global capacity, then
  // the shared eligibility rules. Read-only — the queue is never written on any path
  // below except startWorkflowCore's own force-admit.
  // NOT-921: a full system still resolves declared blockers so the refusal names both
  // causes (`Waiting for slot · Blocked by ...`), like the queue wait reason.
  if (capacityPolicy(listOccupyingIssues()) <= 0) {
    const fullBlockers = await blockerSnapshotFor([issue]);
    let blockedByIds: string[] = [];
    if (isDependencyTracked(issue)) {
      const snapshot = fullBlockers.get(issue.externalId);
      if (snapshot) blockedByIds = unsatisfiedBlockerIds(snapshot);
    }
    const reason =
      formatQueueWaitReason({ waitingForSlot: true, blockedByIds }) ?? SLOT_WAIT_REASON;
    return { state: "refused", reason };
  }
  const [deckOnline, blockers] = await Promise.all([
    checkAgentDeckHealth(),
    blockerSnapshotFor([issue]),
  ]);
  const eligibility = await evaluateEligibility(issue, {
    deckOnline,
    blockers,
    blockersUnavailableReason: blockerUnavailableReason(),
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
      if (capacityPolicy(listOccupyingIssues()) <= 0) {
        throw new StartPreconditionError(409, slotWaitReason() ?? SLOT_WAIT_REASON);
      }
      return startWorkflowCore(issueId);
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
  if (capacityPolicy(listOccupyingIssues()) <= 0) {
    // NOT-921: same composed full-capacity reason as admitNext — slot plus any
    // unresolved Linear identifiers, each part refreshing independently.
    const fullBlockers = await blockerSnapshotFor([issue]);
    let blockedByIds: string[] = [];
    if (isDependencyTracked(issue)) {
      const snapshot = fullBlockers.get(issue.externalId);
      if (snapshot) blockedByIds = unsatisfiedBlockerIds(snapshot);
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
  });
  setQueueWaitReason(entry.id, eligibility.ok ? null : eligibility.reason);
  return queueStatusForIssue(issueId);
}
