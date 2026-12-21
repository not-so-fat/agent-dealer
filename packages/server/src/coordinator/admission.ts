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
import { getMaxActiveIssues } from "../repository/admission-settings.js";
import { checkAgentDeckHealth, getAgentDeckApiUrl } from "../adapters/agent-deck.js";
import { fetchDeckAllowed } from "../test-support/deck-isolation.js";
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
import {
  storedCapacityAvailability,
  storedCapacityBlocksRouting,
} from "../capacity/capacity-account.js";
import { getActiveWorkflowInstance } from "../repository/workflow-events.js";
import { getWorkerSession } from "../repository/worker-sessions.js";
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
 * NOT-1305: live Runner capacity reading. `freeWeight` is the Dealer owner's
 * currently free Runner weight (already net of running jobs — admission must
 * never subtract them again); `attemptWeight` is the weight one new attempt
 * costs. `null` means capacity is unavailable, which admits zero.
 */
export interface RunnerCapacityReading {
  freeWeight: number;
  attemptWeight: number;
}

/** Test wiring — inject a capacity double so admission never needs a live Runner. */
export type RunnerCapacityReader = () => RunnerCapacityReading | null | Promise<RunnerCapacityReading | null>;

let runnerCapacityReader: RunnerCapacityReader | null = null;
let cachedRunnerCapacity: RunnerCapacityReading | null | undefined = undefined;
/** Issue ids unreflected at the moment the cached reading was taken (see below). */
const pendingAtReading = new Set<string>();
/** Issue ids admitted since the cached reading was taken. */
const admittedSinceReading = new Set<string>();

export function setRunnerCapacityReaderForTests(reader: RunnerCapacityReader | null): void {
  runnerCapacityReader = reader;
  cachedRunnerCapacity = undefined;
  // A fresh reader simulates a fresh process's capacity cache: durable
  // pending attempts re-derive from the DB on the next refresh.
  pendingAtReading.clear();
  admittedSinceReading.clear();
}

function runnerEnabledFromEnv(): boolean {
  // Same opt-in posture as runner-spawn's RUNNER_ENABLED_ENV (kept local to
  // avoid an admission → runner-spawn import edge).
  const raw = process.env.AGENT_DEALER_RUNNER_ENABLED?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * NOT-1315: live Runner capacity only — there is no local spawn room to
 * read. With the Runner disabled (or unreachable) the reading is
 * unavailable (null), which admits zero: attempts wait visibly instead of
 * falling back to local execution. Any Deck failure is likewise null,
 * never a guessed number.
 */
async function fetchRunnerCapacity(): Promise<RunnerCapacityReading | null> {
  if (runnerCapacityReader) return runnerCapacityReader();
  if (!runnerEnabledFromEnv()) return null;
  try {
    const res = await fetchDeckAllowed(`${getAgentDeckApiUrl()}/api/runner/capacity`, {
      headers: { "x-agent-deck-client": "dealer" },
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { freeWeight?: unknown; attemptWeight?: unknown };
    const freeWeight = typeof body.freeWeight === "number" ? body.freeWeight : Number.NaN;
    const attemptWeight =
      typeof body.attemptWeight === "number" ? body.attemptWeight : Number.NaN;
    if (!Number.isFinite(freeWeight) || freeWeight < 0) return null;
    if (!Number.isFinite(attemptWeight) || attemptWeight <= 0) return null;
    return { freeWeight, attemptWeight };
  } catch {
    return null;
  }
}

/**
 * Refresh the cached live reading before a tick evaluates capacity. Sync
 * read paths (queue list, admission status) use the last refreshed value;
 * before the first refresh capacity reads as unavailable (NOT-1315: no
 * local spawn-room derivation).
 */
export async function refreshRunnerCapacity(): Promise<RunnerCapacityReading | null> {
  // Snapshot unreflected attempts BEFORE the fetch: a reading taken during
  // the fetch nets every job submitted before it, so only attempts pending
  // at this capture (or admitted after it) may still be missing from it.
  pendingAtReading.clear();
  for (const issueId of pendingReservationIssueIds(listOccupyingIssues())) {
    pendingAtReading.add(issueId);
  }
  admittedSinceReading.clear();
  const reading = await fetchRunnerCapacity();
  cachedRunnerCapacity = reading;
  return cachedRunnerCapacity;
}

/**
 * NOT-1315: sync read paths (queue status) ensure one live reading exists
 * before deriving bounds from the cache — before the first tick, capacity
 * would otherwise read unavailable even with a healthy Runner.
 */
export async function ensureRunnerCapacity(): Promise<RunnerCapacityReading | null> {
  if (cachedRunnerCapacity !== undefined) return cachedRunnerCapacity;
  return refreshRunnerCapacity();
}

function currentRunnerCapacity(): RunnerCapacityReading | null {
  if (cachedRunnerCapacity !== undefined) return cachedRunnerCapacity;
  return null;
}

/**
 * NOT-1305 repair (concurrent double-spend): a cached reading's free weight
 * is already net of *running Runner jobs*, but not of attempts admitted
 * after the reading was taken and before their jobs lease/spawn. Bounds
 * therefore subtract one attempt weight per still-unreflected admission
 * from the cached free weight, so the in-transaction re-check sees the
 * weight spent exactly once.
 *
 * "Unreflected" is derived from durable state, per issue, never from an
 * aggregate drop (an unrelated job produces the same drop): an occupying
 * issue reserves while its active instance's latest developer attempt has
 * no job observably consuming weight yet — its work item is still
 * `pending`, or `leased` without a submitted/running job (the session's
 * persisted Runner state is absent/`queued`). Once that attempt's own job is
 * running, the next reading taken after it nets the job and the
 * reservation releases — the reading's own snapshot ordering guarantees
 * this via the capture in `refreshRunnerCapacity`, plus admissions since
 * that reading. Because derivation reads work items/sessions from the DB,
 * a coordinator restart reconstructs every outstanding reservation on its
 * first tick; only the capture/admitted-since sets are process-local, and
 * they merely widen the derived set until the next refresh.
 */
function runnerStateForSession(sessionId: string): string | null {
  // Mirrors readRunnerState's metadata keys (runner-spawn.ts) without an
  // admission → runner-spawn import edge.
  const session = getWorkerSession(sessionId);
  if (!session?.metadataJson) return null;
  try {
    const meta = JSON.parse(session.metadataJson) as Record<string, unknown>;
    return typeof meta.runnerState === "string" ? meta.runnerState : null;
  } catch {
    return null;
  }
}

/** True when the issue's current developer attempt already consumes weight in a fresh reading. */
function developerAttemptReflected(issueId: string): boolean {
  const instance = getActiveWorkflowInstance(issueId);
  if (!instance) return true;
  const items = listWorkItemsForIssue(issueId).filter(
    (w) => w.workflowInstanceId === instance.id && w.kind === "developer"
  );
  const item = items[items.length - 1];
  if (!item) return true;
  if (item.status !== "pending" && item.status !== "leased") return true;
  if (item.status === "pending" || !item.workerSessionId) return false;
  // NOT-1315: attempts are Runner jobs — reflection is Runner state only
  // (no local spawn registry). `queued` jobs do not consume free weight
  // yet; running (or a terminal status, whose weight is already freed) does.
  const state = runnerStateForSession(item.workerSessionId);
  return state !== null && state !== "queued";
}

/** Occupying issues whose admitted developer attempt is not yet reflected in a fresh reading. */
function pendingReservationIssueIds(activeIssues: ActiveIssueRef[]): Set<string> {
  const pending = new Set<string>();
  for (const ref of activeIssues) {
    if (occupyingStatuses.has(ref.status) && !developerAttemptReflected(ref.id)) {
      pending.add(ref.id);
    }
  }
  return pending;
}

function recordReservation(issueId: string): void {
  admittedSinceReading.add(issueId);
}

/**
 * Free weight net of still-unreflected admissions: raw reading minus one
 * attempt weight per outstanding reservation. Null when the reading itself
 * is unavailable. Covers attempts pending at the reading's capture,
 * admitted since it, and pending right now — each still-occupying issue
 * subtracted exactly once.
 */
function reservationAdjustedFreeWeight(
  reading: RunnerCapacityReading | null,
  activeIssues: ActiveIssueRef[]
): number | null {
  if (!reading) return null;
  if (!Number.isFinite(reading.freeWeight)) return null;
  const reserved = pendingReservationIssueIds(activeIssues);
  for (const issueId of [...pendingAtReading, ...admittedSinceReading]) {
    const ref = activeIssues.find((i) => i.id === issueId);
    if (ref && occupyingStatuses.has(ref.status)) reserved.add(issueId);
  }
  const weight =
    Number.isFinite(reading.attemptWeight) && reading.attemptWeight > 0
      ? reading.attemptWeight
      : 0;
  return Math.max(0, reading.freeWeight - reserved.size * weight);
}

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

/** The three live bounds on incremental starts this tick (NOT-1305). */
export interface IncrementalStartBounds {
  /** Owner WIP setting minus occupying issues, floored at 0. */
  remainingOwnerWip: number;
  /** Free Dealer weight from the live reading; null when capacity is unavailable. */
  freeDealerWeight: number | null;
  /** Weight one new attempt costs (> 0 in any usable reading). */
  attemptWeight: number;
  /** Queued entries whose developer capacity account is not stored-capped. */
  uncappedEligibleRuntimes: number;
}

/**
 * NOT-1305 clamp: incremental starts = min(remaining owner WIP,
 * floor(free Dealer weight / attempt weight), uncapped eligible runtimes).
 * Unavailable capacity (null free weight, or a non-positive attempt weight)
 * and a full owner WIP both return zero. Fractional room floors — a partial
 * attempt never starts.
 */
export function incrementalStartRoom(bounds: IncrementalStartBounds): number {
  if (bounds.freeDealerWeight === null) return 0;
  if (!Number.isFinite(bounds.attemptWeight) || bounds.attemptWeight <= 0) return 0;
  if (!Number.isFinite(bounds.freeDealerWeight) || bounds.freeDealerWeight < 0) return 0;
  const byWeight = Math.floor(bounds.freeDealerWeight / bounds.attemptWeight);
  const uncapped = Math.max(0, Math.floor(bounds.uncappedEligibleRuntimes));
  return Math.max(0, Math.min(Math.max(0, Math.floor(bounds.remainingOwnerWip)), byWeight, uncapped));
}

/** Whole attempts the live free weight affords (0 when unavailable) — the weight term alone. */
export function weightRoom(reading: RunnerCapacityReading | null): number {
  if (!reading) return 0;
  if (!Number.isFinite(reading.attemptWeight) || reading.attemptWeight <= 0) return 0;
  if (!Number.isFinite(reading.freeWeight) || reading.freeWeight < 0) return 0;
  return Math.floor(reading.freeWeight / reading.attemptWeight);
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
 * Live bounds for one tick from the persisted setting, cached reading, and
 * queue. `extraUncappedEligible` counts one executing issue that is not in
 * the queue (direct execute) so the uncapped term never reads zero for it.
 */
export function incrementalBounds(
  activeIssues: ActiveIssueRef[],
  extraUncappedEligible = 0
): IncrementalStartBounds {
  const occupying = activeIssues.filter((i) => occupyingStatuses.has(i.status)).length;
  const reading = currentRunnerCapacity();
  // Subtract still-unreflected admissions (see the reservation block
  // above). The reading's own free weight already nets running jobs —
  // only attempts not yet observably consuming weight are subtracted,
  // exactly once.
  return {
    remainingOwnerWip: Math.max(0, getMaxActiveIssues() - occupying),
    freeDealerWeight: reservationAdjustedFreeWeight(reading, activeIssues),
    attemptWeight: reading ? reading.attemptWeight : 1,
    uncappedEligibleRuntimes: countUncappedEligibleQueued() + Math.max(0, Math.floor(extraUncappedEligible)),
  };
}

/** Whole attempts the (reservation-adjusted) bounds' free weight affords. */
function boundsWeightRoom(bounds: IncrementalStartBounds): number {
  if (bounds.freeDealerWeight === null) return 0;
  if (!Number.isFinite(bounds.attemptWeight) || bounds.attemptWeight <= 0) return 0;
  if (!Number.isFinite(bounds.freeDealerWeight) || bounds.freeDealerWeight < 0) return 0;
  return Math.floor(bounds.freeDealerWeight / bounds.attemptWeight);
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
 * Shipping policy (NOT-1305): free slots are the live clamp above — owner
 * WIP read fresh from the persisted setting on every call, free Runner
 * weight, and uncapped eligible runtimes. Lowering any bound never
 * preempts; free slots just go to 0. Equals sequential when the setting
 * is 1 and capacity affords an attempt.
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
  // NOT-1305: the ceiling is live Runner capacity — occupying issues plus the
  // whole attempts the free Dealer weight affords (unavailable capacity adds
  // nothing). Under the default policy the free weight is reservation-
  // adjusted, so an attempt admitted during lease lag is not advertised
  // twice (once as occupying, once as still-free raw weight). The limit is
  // the owner WIP setting clamped to that ceiling.
  const reading = currentRunnerCapacity();
  const adjustedFree =
    capacityPolicy === defaultCapacityPolicy
      ? reservationAdjustedFreeWeight(reading, listOccupyingIssues())
      : (reading?.freeWeight ?? null);
  const ceiling =
    active +
    weightRoom(
      reading && adjustedFree !== null
        ? { freeWeight: adjustedFree, attemptWeight: reading.attemptWeight }
        : null
    );
  const limit = Math.min(maxActiveIssues, ceiling);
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

/**
 * NOT-1305 repair: admission walks are serialized and every admission
 * consumes a reservation against the cached reading (below), so concurrent
 * ticks/Manual Starts cannot spend the same free weight twice.
 */
export async function admitNext(): Promise<AdmittedIssue | null> {
  return withAdmissionLock(() => admitNextLocked());
}

async function admitNextLocked(): Promise<AdmittedIssue | null> {
  // NOT-1305: one live capacity reading per tick (default policy only — a
  // test-swapped policy owns its own bound and must not trigger a fetch).
  if (capacityPolicy === defaultCapacityPolicy) await refreshRunnerCapacity();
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
  // NOT-1305: when owner WIP and live weight both have room but every queued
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
        boundsWeightRoom(bounds) > 0 &&
        bounds.uncappedEligibleRuntimes === 0 &&
        listQueuedEntries().length > 0
      );
    })();
  if (freeSlots <= 0 && !allCapped) {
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
    // (freeSlots 0 in the all-capped fallthrough still walks to record reasons;
    // the in-transaction capacity re-check admits nothing there.)
    if (freeSlots > 0 && admitted.length >= freeSlots) break;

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
        // by startWorkflowCore, so the live occupying count includes them. Under
        // the default policy the re-check is reservation-adjusted: the cached
        // free weight is spent by every admission since the reading, not
        // re-granted per caller.
        if (capacityPolicy(listOccupyingIssues()) <= 0) {
          throw new StartPreconditionError(409, "no free admission slots");
        }
        // Force-admit lives inside startWorkflowCore — single owner for start-path-queue-sync.
        const started = startWorkflowCore(entry.issueId);
        if (capacityPolicy === defaultCapacityPolicy) recordReservation(entry.issueId);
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
    // NOT-1305: a slot wait means owner WIP or live weight is exhausted. An
    // all-capped queue has room but no uncapped runtime — its persisted cap
    // reason must surface instead of a slot overlay.
    const bounds = incrementalBounds(listOccupyingIssues());
    const room = Math.min(bounds.remainingOwnerWip, boundsWeightRoom(bounds));
    return room > 0 ? null : SLOT_WAIT_REASON;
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
    boundsWeightRoom(bounds) > 0 &&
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

  if (capacityPolicy === defaultCapacityPolicy) await refreshRunnerCapacity();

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
      if (capacityPolicy === defaultCapacityPolicy) recordReservation(issueId);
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
  if (capacityPolicy === defaultCapacityPolicy) await refreshRunnerCapacity();
  // NOT-1305: all-capped queues refresh to their cap reason via eligibility
  // below, not the slot composition.
  if (capacityPolicy(listOccupyingIssues()) <= 0 && !onlyCappedBoundExhausted()) {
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
