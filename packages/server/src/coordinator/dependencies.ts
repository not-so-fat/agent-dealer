// packages/server/src/coordinator/dependencies.ts
//
// NOT-104: dependency readiness from *declared* Linear blockers.
// NOT-1952: the lookup now goes through the ticket-source contract, with
// cache/backoff/in-flight/reason state held per source kind, so one
// tracker's outage cannot park another tracker's issues.
//
// Dealer never infers a dependency graph — no file overlap, no same-repo ordering. The only
// edge that gates admission is an explicit `blocks` relation a human wrote in Linear. This
// module owns the three pieces the `blockedByDependency` rule needs:
//
//   1. a batched, TTL-cached, injectable provider that turns queued issues into a snapshot
//      of their declared blockers (`blockerSnapshotFor`),
//   2. the per-blocker satisfaction rule (dealer `done` beats Linear's "Done"),
//   3. the operator-facing wait reason.
//
// There is no `issue_dependencies` table: a dealer-linked blocker is a pure local join and is
// always live, so only the edge itself and the Linear state of *unlinked* blockers are remote.
// A persisted table can replace the provider later without touching the rule.

import { isTerminalIssueStatus, type Issue } from "@agent-dealer/shared";
import { LinearApiKeyMissingError, LinearHttpError } from "../adapters/linear-graphql.js";
import { listIssues, listIssuesByExternalId } from "../repository/issues.js";
import {
  resetTicketSourcesForTests,
  setLinearBlockerFetcherForTests as setRegistryLinearBlockerFetcherForTests,
  ticketSourceFor,
} from "../ticket-sources/registry.js";
import { TicketSourceError, type Blocker, type TicketSource } from "../ticket-sources/types.js";

export type BlockerState = Blocker;

/** Re-exported: the UUID check (and its filter) belong to Linear's source now. */
export { isLinearIssueUuid } from "../ticket-sources/registry.js";

/**
 * Declared blockers per Linear issue id, as of this `admitNext()`.
 *
 * A **missing key means "unknown", not "none"** — that is the whole fail-closed posture. A
 * fetch failure, a hung API, a cold cache or an issue Linear would not return all leave the
 * id out, and the rule parks the entry with `dependency state unavailable` rather than
 * running work that a silent dependency dooms.
 */
export type BlockerSnapshot = ReadonlyMap<string, BlockerState[]>;

/** Injectable for tests, mirroring `setAdmissionHealthCheckerForTests`. May throw / hang. */
export type BlockersProvider = (issues: Issue[]) => Promise<BlockerSnapshot>;

/** Fetch the whole batch, not one call per queued entry. */
export type LinearBlockerFetcher = (issueIds: string[]) => Promise<Map<string, BlockerState[]>>;

/**
 * NOT-1816: per-call cache bypass for named Linear issue ids. Admission asks
 * for a re-fetch of exactly the dependents whose closed-blocker verdict or
 * warning reconciliation depends on *current* Linear facts (an open
 * `blocked_by_closed_blocker` warning, or a cached snapshot still naming a
 * dead closed blocker) — everyone else keeps the TTL cache, so the rate-limit
 * posture above is unchanged. Forced ids still respect the failure backoff
 * and in-flight guard in `blockersFor`; an injected test provider is always
 * current and ignores the option.
 */
export interface BlockerSnapshotOptions {
  forceRefreshExternalIds?: ReadonlySet<string>;
}

const EMPTY_SNAPSHOT: BlockerSnapshot = new Map();

const DEFAULT_CACHE_TTL_MS = 60_000;

/**
 * Admission runs inside the ~3s coordinator tick and this is the first remote call in that
 * path, so it is hard-bounded: a hanging Linear API degrades to "unavailable" (everything
 * parks, nothing is dropped) instead of stalling every worker dispatch behind it. The budget
 * plus both graces below stays under that tick — a healthy Linear answers in well under a
 * second, and one slow read must not cost the loop a whole cycle.
 */
const DEFAULT_FETCH_TIMEOUT_MS = 1_500;

/** Grace on top of the per-request budget, so the request's own error wins over the wrapper. */
const TIMEOUT_GRACE_MS = 250;

/**
 * After a failed fetch, wait this long before asking Linear again. Only *successes* are
 * cached, so without this the 3s coordinator tick retries an outage ~1200 times an hour —
 * against a 1500/hr personal-key limit that the inbox poller and status write-back share.
 * Entries stay parked either way; recovery is just delayed by at most this window.
 */
const FAILURE_BACKOFF_MS = 10_000;

let cacheTtlMs = DEFAULT_CACHE_TTL_MS;
let fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS;
let failureBackoffMs = FAILURE_BACKOFF_MS;
let blockersProvider: BlockersProvider | null = null;

/**
 * NOT-1952: blocker state is per source kind. A cache row, a backoff window,
 * an in-flight fetch and the unavailable reason all belong to the source
 * that produced them, so one tracker's outage cannot park another tracker's
 * issues (the pre-contract process-wide state did exactly that).
 */
interface SourceBlockerState {
  cache: Map<string, { at: number; blockers: BlockerState[] }>;
  backoffUntil: number;
  inFlight: Promise<Map<string, BlockerState[]>> | null;
  lastLoggedError: string | null;
  lastUnavailableReason: string | null;
}

const sourceStates = new Map<string, SourceBlockerState>();

function stateFor(kind: string): SourceBlockerState {
  let state = sourceStates.get(kind);
  if (!state) {
    state = {
      cache: new Map(),
      backoffUntil: 0,
      inFlight: null,
      lastLoggedError: null,
      lastUnavailableReason: null,
    };
    sourceStates.set(kind, state);
  }
  return state;
}

/** The operator-facing name of a source kind (its stored value when the registry has none). */
function displayNameFor(kind: string): string {
  return ticketSourceFor(kind)?.displayName ?? kind;
}

/** No source call was made this tick; the cause of the earlier failure still stands. */
class BlockerFetchSkippedError extends Error {}

class BlockerFetchTimeoutError extends Error {
  constructor(ms: number) {
    super(`blocker fetch timed out after ${ms}ms`);
  }
}

/** Tests inject a pure provider so admission never reaches the network. */
export function setBlockersProviderForTests(provider: BlockersProvider | null): void {
  blockersProvider = provider;
}

/** Narrower seam: keeps the real caching/TTL policy, replaces only the Linear call. */
export function setLinearBlockerFetcherForTests(fetcher: LinearBlockerFetcher | null): void {
  setRegistryLinearBlockerFetcherForTests(fetcher);
}

export function setBlockerCacheTtlForTests(ms: number | null): void {
  cacheTtlMs = ms ?? DEFAULT_CACHE_TTL_MS;
}

export function setBlockerFetchTimeoutForTests(ms: number | null): void {
  fetchTimeoutMs = ms ?? DEFAULT_FETCH_TIMEOUT_MS;
}

/** Also re-scales a window already running, so a test can lapse one without sleeping it out. */
export function setBlockerFailureBackoffForTests(ms: number | null): void {
  failureBackoffMs = ms ?? FAILURE_BACKOFF_MS;
  for (const state of sourceStates.values()) {
    state.backoffUntil = Math.min(state.backoffUntil, Date.now() + failureBackoffMs);
  }
}

export function clearBlockerCacheForTests(): void {
  for (const state of sourceStates.values()) {
    state.cache.clear();
    state.backoffUntil = 0;
    state.inFlight = null;
    state.lastLoggedError = null;
    state.lastUnavailableReason = null;
  }
}

export function resetDependenciesForTests(): void {
  blockersProvider = null;
  resetTicketSourcesForTests();
  cacheTtlMs = DEFAULT_CACHE_TTL_MS;
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS;
  failureBackoffMs = FAILURE_BACKOFF_MS;
  clearBlockerCacheForTests();
  sourceStates.clear();
}

/**
 * NOT-1816: TTL-respecting peek at the cached blockers for one issue id —
 * `null` when absent or expired. Never fetches and never serves as a
 * snapshot: admission uses it only to decide which ids must be force-refreshed
 * this tick (a cached snapshot still naming a dead closed blocker), so the
 * decision rests on the same facts a cached tick would have rendered.
 * With a source kind it reads only that source's cache; without one it
 * searches every source's cache (the pre-NOT-1952 single-argument form).
 */
export function cachedBlockersFor(externalId: string, sourceKind?: string): BlockerState[] | null {
  const states = sourceKind ? [stateFor(sourceKind)] : [...sourceStates.values()];
  for (const state of states) {
    const hit = state.cache.get(externalId);
    if (!hit) continue;
    if (Date.now() - hit.at >= cacheTtlMs) {
      state.cache.delete(externalId);
      return null;
    }
    return hit.blockers;
  }
  return null;
}

/**
 * An issue is dependency-tracked when its source declares blockers and it
 * has an external id. A source with no `blockers` (manual, external, a
 * tracker Dealer does not call) is a no-op, exactly as manual issues were.
 */
export function isDependencyTracked(issue: Issue): issue is Issue & { externalId: string } {
  return Boolean(issue.externalId) && ticketSourceFor(issue.source)?.blockers != null;
}

interface SourceGroup {
  kind: string;
  source: TicketSource;
  ids: string[];
}

/** Tracked issues grouped by source kind, ids deduped per group, first-seen order kept. */
function trackedGroupsBySource(issues: Issue[]): SourceGroup[] {
  const groups = new Map<string, SourceGroup>();
  for (const issue of issues) {
    if (!isDependencyTracked(issue)) continue;
    const source = ticketSourceFor(issue.source)!;
    let group = groups.get(issue.source);
    if (!group) {
      group = { kind: issue.source, source, ids: [] };
      groups.set(issue.source, group);
    }
    if (!group.ids.includes(issue.externalId)) group.ids.push(issue.externalId);
  }
  return [...groups.values()];
}

/** The retry delay a failure asks for, from either error shape that carries one. */
function retryAfterMsOf(err: unknown): number {
  if (err instanceof TicketSourceError && err.retryAfterMs != null) return err.retryAfterMs;
  if (err instanceof LinearHttpError && err.retryAfterMs != null) return err.retryAfterMs;
  return 0;
}

/**
 * One source's batched fetch under that source's own cache/backoff/in-flight
 * state — the pre-NOT-1952 `blockersFor` body, scoped to one kind. Throws
 * the original failure (or a skipped-fetch marker) after recording this
 * source's backoff, unavailable reason and log-on-change; the caller decides
 * whether a throw discards the snapshot (`blockersFor`) or only this
 * source's slice of it (`blockerSnapshotFor`).
 */
async function fetchBlockersForSource(
  group: SourceGroup,
  opts?: BlockerSnapshotOptions
): Promise<Map<string, BlockerState[]>> {
  const state = stateFor(group.kind);
  const snapshot = new Map<string, BlockerState[]>();
  const now = Date.now();
  const stale: string[] = [];

  // Expired rows are never served, so drop them outright — otherwise every issue ever
  // queued stays in the map for the life of the process.
  for (const [id, hit] of state.cache) if (now - hit.at >= cacheTtlMs) state.cache.delete(id);

  for (const id of group.ids) {
    const hit = state.cache.get(id);
    // NOT-1816: a forced id is re-fetched even inside its TTL; the fresh
    // result below re-caches it, so the bypass costs one query per tick for
    // that id only, never a permanently uncached entry.
    if (hit && !opts?.forceRefreshExternalIds?.has(id)) snapshot.set(id, hit.blockers);
    else stale.push(id);
  }
  if (stale.length === 0) return snapshot;
  if (now < state.backoffUntil) {
    throw new BlockerFetchSkippedError("blocker fetch backing off after a recent failure");
  }
  // Ticks overlap (the 3s loop plus a Manual Start): the second one parks rather than opening
  // a second connection to an API that is, by definition, slower than a tick right now.
  if (state.inFlight) throw new BlockerFetchSkippedError("blocker fetch already in flight");

  // Throwing (rather than falling back to the expired rows) is what makes the TTL a hard
  // edge: the caller turns a throw into "unavailable", never into "no blockers".
  const pending = withTimeout(
    group.source.blockers!(stale),
    fetchTimeoutMs + TIMEOUT_GRACE_MS
  );
  state.inFlight = pending;
  let fetched: Map<string, BlockerState[]>;
  try {
    fetched = await pending;
  } catch (err) {
    // NOT-152: a 429 / exhausted budget must wait for the source's reset window, not only
    // the short FAILURE_BACKOFF_MS — otherwise admission re-hammers once that window lapses.
    state.backoffUntil = Date.now() + Math.max(failureBackoffMs, retryAfterMsOf(err));
    state.lastUnavailableReason = describeBlockerFailure(err, displayNameFor(group.kind), Date.now());
    const message = err instanceof Error ? err.message : String(err);
    if (message !== state.lastLoggedError) {
      state.lastLoggedError = message;
      console.error("[coordinator] blocker fetch", err);
    }
    throw err;
  } finally {
    if (state.inFlight === pending) state.inFlight = null;
  }
  state.backoffUntil = 0;
  state.lastLoggedError = null; // a later recurrence is news again
  state.lastUnavailableReason = null;
  const fetchedAt = Date.now();
  for (const id of stale) {
    const blockers = fetched.get(id);
    // An id the source did not return is unknowable, not unblocked: leave it out of the
    // snapshot (→ unavailable) and out of the cache so the next tick retries it.
    if (!blockers) {
      state.cache.delete(id);
      continue;
    }
    const stamped = blockers.map((b) => (b.source ? b : { ...b, source: group.kind }));
    state.cache.set(id, { at: fetchedAt, blockers: stamped });
    snapshot.set(id, stamped);
  }
  return snapshot;
}

interface BlockersBySourceResult {
  snapshot: Map<string, BlockerState[]>;
  /** The first failure per failed source, in group order (skipped fetches included). */
  failures: unknown[];
}

/**
 * Query every tracked source in parallel, each inside the same fetch budget,
 * so the whole snapshot still fits the ~3s coordinator tick. A source that
 * fails contributes nothing; the other sources' slices are untouched.
 */
async function blockersBySource(
  issues: Issue[],
  opts?: BlockerSnapshotOptions
): Promise<BlockersBySourceResult> {
  const groups = trackedGroupsBySource(issues);
  const results = await Promise.all(
    groups.map(async (group) => {
      try {
        return { snapshot: await fetchBlockersForSource(group, opts), failure: null as unknown };
      } catch (err) {
        return { snapshot: null as Map<string, BlockerState[]> | null, failure: err as unknown };
      }
    })
  );
  const snapshot = new Map<string, BlockerState[]>();
  const failures: unknown[] = [];
  for (const result of results) {
    if (result.snapshot) for (const [id, blockers] of result.snapshot) snapshot.set(id, blockers);
    else failures.push(result.failure);
  }
  return { snapshot, failures };
}

/**
 * The default provider: one batched query per source per `admitNext()` that
 * finds a free slot, memoized per issue id for `cacheTtlMs`. Throws the
 * first source failure (if any) — the pre-NOT-1952 single-source contract
 * direct callers and tests rely on; `blockerSnapshotFor` is the settled,
 * per-source-isolating path admission uses.
 *
 * **No stale-while-error.** An entry past its TTL is dropped rather than reused when the
 * refresh fails — a dependency declared *during* an outage would otherwise be
 * invisible for as long as the outage lasts, which is exactly the doomed run this prevents.
 */
export async function blockersFor(
  issues: Issue[],
  opts?: BlockerSnapshotOptions
): Promise<BlockerSnapshot> {
  const { snapshot, failures } = await blockersBySource(issues, opts);
  if (failures.length > 0) throw failures[0];
  return snapshot;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BlockerFetchTimeoutError(ms)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    );
  });
}

/**
 * What `admitNext()` calls: the active provider, hard-bounded in time and guaranteed not to
 * throw into the coordinator tick. Zero traffic when nothing dependency-tracked is queued.
 * NOT-921: full-capacity ticks fetch too, so a blocked issue queued while full still names
 * its unresolved identifiers alongside the slot part. NOT-1952: the default path queries
 * each source in parallel and returns the successful sources' slices even when another
 * source failed — a failed source's issues are simply absent (→ that source's unavailable
 * reason), never a wholesale empty snapshot.
 */
export async function blockerSnapshotFor(
  issues: Issue[],
  opts?: BlockerSnapshotOptions
): Promise<BlockerSnapshot> {
  const tracked = issues.filter(isDependencyTracked);
  if (tracked.length === 0) return EMPTY_SNAPSHOT;
  if (!blockersProvider) {
    const { snapshot } = await blockersBySource(tracked, opts);
    return snapshot;
  }
  try {
    // Backstop over the batch's own bound, so an injected provider cannot stall the tick either.
    // NOT-1816: the force-refresh option applies to the default (caching)
    // provider only; an injected provider reads current facts by construction.
    const snapshot = await withTimeout(
      blockersProvider(tracked),
      fetchTimeoutMs + 2 * TIMEOUT_GRACE_MS
    );
    for (const kind of new Set(tracked.map((i) => i.source))) {
      stateFor(kind).lastUnavailableReason = null;
    }
    return stampProviderSnapshot(snapshot, tracked);
  } catch (err) {
    // A skipped tick (backoff / in flight) has no new cause: keep the reason the real failure
    // wrote, so a rate-limit ETA survives the ticks that wait it out.
    if (!(err instanceof BlockerFetchSkippedError)) {
      for (const kind of new Set(tracked.map((i) => i.source))) {
        stateFor(kind).lastUnavailableReason = describeBlockerFailure(
          err,
          displayNameFor(kind),
          Date.now()
        );
      }
    }
    // The operator only ever sees the per-source reason, so the *cause* — missing API key,
    // an id the source does not know, HTTP 500, timeout — has to reach the log or a permanent
    // misconfiguration is indistinguishable from a passing blip. Logged on change only, the
    // same discipline wait_reason uses: an outage is one line, not one per 3s tick.
    const firstState = stateFor(tracked[0]!.source);
    const message = err instanceof Error ? err.message : String(err);
    if (message !== firstState.lastLoggedError) {
      firstState.lastLoggedError = message;
      console.error("[coordinator] blocker fetch", err);
    }
    // Fail closed *and* park: an empty snapshot marks every tracked entry unavailable,
    // which writes a wait reason and leaves the entry `queued`. Nothing is dequeued, failed
    // or canceled, and the next successful fetch admits it with no operator action.
    return EMPTY_SNAPSHOT;
  }
}

/** Fill a provider-supplied blocker's missing source kind from its issue's source. */
function stampProviderSnapshot(snapshot: BlockerSnapshot, tracked: Issue[]): BlockerSnapshot {
  const stamped = new Map<string, BlockerState[]>();
  for (const [id, blockers] of snapshot) {
    const kind = tracked.find((i) => i.externalId === id)?.source;
    stamped.set(
      id,
      blockers.map((b) => (b.source || !kind ? b : { ...b, source: kind }))
    );
  }
  return stamped;
}

/**
 * NOT-158: why the queue is parked on a missing snapshot. Still fail-closed — this only names
 * the cause (and, for a rate limit, the reset time) so an operator is not left guessing.
 * Falls back to the bare constant when the snapshot is merely missing an id the source did not return.
 * With a source kind, that source's reason; without, the first recorded one (the
 * pre-NOT-1952 single-global form).
 */
export function blockerUnavailableReason(sourceKind?: string): string {
  if (sourceKind) {
    return sourceStates.get(sourceKind)?.lastUnavailableReason ?? DEPENDENCY_STATE_UNAVAILABLE;
  }
  for (const state of sourceStates.values()) {
    if (state.lastUnavailableReason) return state.lastUnavailableReason;
  }
  return DEPENDENCY_STATE_UNAVAILABLE;
}

/** NOT-1952: every source's currently recorded unavailable reason, by source kind. */
export function blockerUnavailableReasonsBySource(): ReadonlyMap<string, string> {
  const reasons = new Map<string, string>();
  for (const [kind, state] of sourceStates) {
    if (state.lastUnavailableReason) reasons.set(kind, state.lastUnavailableReason);
  }
  return reasons;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** `HH:MM` local, rounded up to the minute so "retry ~" is never earlier than the reset. */
function formatLocalMinute(ms: number): string {
  const d = new Date(Math.ceil(ms / 60_000) * 60_000);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * NOT-1952: word a blocker-fetch failure from the failing source's
 * `displayName` plus the failure's structured fields. A `TicketSourceError`
 * (the contract shape every real source throws) carries `status`,
 * `retryAfterMs` and `requestsRemaining`; a raw Linear HTTP error —
 * reachable only through the test fetcher seam, which propagates errors
 * untouched — carries the same fields in its own shape and is worded
 * identically. A not-configured source names its own message (for Linear,
 * `LINEAR_API_KEY not set`), byte-identical to the pre-contract wording.
 */
function describeBlockerFailure(err: unknown, displayName: string, nowMs: number): string {
  const isSourceError = err instanceof TicketSourceError;
  const status = isSourceError
    ? err.status
    : err instanceof LinearHttpError
      ? err.status
      : undefined;
  const retryAfterMs = isSourceError
    ? err.retryAfterMs
    : err instanceof LinearHttpError
      ? err.retryAfterMs
      : undefined;
  const requestsRemaining = isSourceError
    ? err.requestsRemaining
    : err instanceof LinearHttpError
      ? err.rateLimit.requestsRemaining
      : undefined;

  if (isSourceError && err.code === "not_configured") {
    return `${err.message} — ${DEPENDENCY_STATE_UNAVAILABLE}`;
  }
  if (err instanceof LinearApiKeyMissingError) {
    return `${err.message} — ${DEPENDENCY_STATE_UNAVAILABLE}`;
  }
  if (retryAfterMs != null) {
    const resetAtMs = nowMs + retryAfterMs;
    const detail = [
      requestsRemaining != null ? `requests-remaining=${requestsRemaining}` : null,
      `resets ${new Date(resetAtMs).toISOString()}`,
    ].filter(Boolean);
    return `${displayName} rate limited — retry ~${formatLocalMinute(resetAtMs)} local (${detail.join(", ")})`;
  }
  if (status != null) {
    return `${displayName} HTTP ${status} — ${DEPENDENCY_STATE_UNAVAILABLE}, retrying automatically`;
  }
  if (
    err instanceof BlockerFetchTimeoutError ||
    (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"))
  ) {
    return `${displayName} timed out — ${DEPENDENCY_STATE_UNAVAILABLE}, retrying automatically`;
  }
  const message = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
  const short = message.length > 120 ? `${message.slice(0, 120)}…` : message;
  return `${displayName} fetch failed — ${DEPENDENCY_STATE_UNAVAILABLE}${short ? ` (${short})` : ""}`;
}

/** Linear state types that mean "this work will never land in a form we must wait for". */
const SATISFIED_STATE_TYPES = new Set(["completed", "canceled"]);

export type BlockerVerdict = { satisfied: boolean; state: string };

/**
 * NOT-1816: completion evidence admission rechecked this tick for *closed*
 * blockers whose linked PR merged outside Dealer — the blocker Linear ids
 * (as served in the snapshot) the external-merge read confirmed MERGED.
 * Admission computes the set (the read is async `gh`); the verdict itself
 * stays the pure sync rule below.
 */
export interface BlockerVerdictOptions {
  externallyMergedBlockerIds?: ReadonlySet<string>;
}

/** Linear "Done": the completed state type. The Done-only exception below keys off this. */
export function isLinearDone(blocker: BlockerState): boolean {
  return blocker.stateType === "completed";
}

/**
 * Decision 2. Resolve the blocker against `issues.external_id`:
 *
 * - **dealer-linked** → satisfied only once the dealer issue is `done`, i.e. the PR actually
 *   merged. Linear status alone is not enough; issues get marked Done at PR-approval time,
 *   before the code lands, which is precisely the doomed run this rule prevents. A ticket may
 *   hold several dealer passes (NOT-141); the live one decides, terminal ones only when none
 *   is live.
 * - **unlinked** → satisfied when the Linear state type is `completed` or `canceled`.
 *
 * Once a blocker resolves to a dealer issue, dealer status is the *only* answer — a Linear
 * `canceled` on a ticket dealer is still developing would admit the dependent onto a base
 * without that work. Canceling remains decision 6's escape hatch for a blocker dealer never
 * picked up; for one it did, the fix is to drop the `blocks` relation.
 *
 * NOT-1816 exception, for *already-closed* blockers only: every dealer pass is terminal
 * and none is `done`, so dealer status can never change again — yet the PR may have
 * merged outside Dealer after Dealer recorded `closed` (NOT-196/NOT-734 only upgraded
 * the close when the merge was confirmed *at* close time), or Linear may have moved the
 * ticket to Done. Either fact satisfies the blocker: the work is in, or Linear says it
 * is. Active passes are unchanged — Linear Done still never releases a live pass — and
 * a Linear `canceled` still never satisfies a dealer-linked blocker.
 */
/**
 * NOT-1952: the Dealer passes a blocker resolves to, looked up under the
 * blocker's own source kind. A blocker carrying no source kind (hand-built
 * outside a source fetch — test fixtures, direct verdict calls) resolves
 * against any source's passes for that external id; snapshot blockers are
 * always stamped, so this fallback never decides a production verdict.
 */
function dealerPassesForBlocker(blocker: BlockerState): Issue[] {
  if (!blocker.id) return [];
  if (blocker.source) return listIssuesByExternalId(blocker.source, blocker.id);
  return listIssues().filter((issue) => issue.externalId === blocker.id);
}

export function blockerVerdict(blocker: BlockerState, opts?: BlockerVerdictOptions): BlockerVerdict {
  // NOT-141: a ticket may have several dealer passes (newest first) once a terminal one no
  // longer blocks a re-import. The *live* pass is authoritative whenever there is one: a
  // regression or follow-up pass reopened on a merged ticket is work the dependent must
  // still wait for, exactly as for a first pass. Only when every pass has ended do the
  // historical ones answer — and a merged one stays merged, so an abandoned follow-up
  // (`closed`, never landed) cannot un-satisfy a blocker whose code is already in.
  const dealerPasses = dealerPassesForBlocker(blocker);
  if (dealerPasses.length > 0) {
    const active = dealerPasses.find((issue) => !isTerminalIssueStatus(issue.status));
    // The dealer status decides satisfaction — an active pass is never `done`, so it is
    // always the pass that still has to land. NOT-921: the state no longer appears in
    // the operator-facing reason (identifiers only), but the verdict still needs it.
    if (active) return { satisfied: false, state: active.status };
    const merged = dealerPasses.find((issue) => issue.status === "done");
    if (merged) return { satisfied: true, state: merged.status };
    // NOT-1816: no live pass and no `done` pass — dealer status is frozen at a
    // non-`done` terminal state. Current completion evidence can still satisfy:
    // a confirmed external merge (admission's recheck), or Linear Done.
    const externallyMerged =
      Boolean(blocker.id) && (opts?.externallyMergedBlockerIds?.has(blocker.id) ?? false);
    return {
      satisfied: externallyMerged || isLinearDone(blocker),
      state: dealerPasses[0]!.status,
    };
  }
  return { satisfied: SATISFIED_STATE_TYPES.has(blocker.stateType), state: blocker.stateName };
}

/**
 * NOT-921: identifiers of the blockers still preventing admission, in snapshot order.
 * Satisfaction (dealer `done` beats Linear state) is unchanged — only the display drops
 * states and titles. Resolved blockers are excluded.
 */
export function unsatisfiedBlockerIds(
  blockers: BlockerState[],
  opts?: BlockerVerdictOptions
): string[] {
  return blockers
    .filter((b) => !blockerVerdict(b, opts).satisfied)
    .map((b) => b.identifier)
    .filter((id) => id.length > 0);
}

/** `Blocked by NOT-904, NOT-910` — unresolved Linear identifiers only, no titles or states. */
export function unsatisfiedBlockerReason(
  blockers: BlockerState[],
  opts?: BlockerVerdictOptions
): string | null {
  const ids = unsatisfiedBlockerIds(blockers, opts);
  if (ids.length === 0) return null;
  return `Blocked by ${ids.join(", ")}`;
}

/** NOT-1465: a dealer-linked blocker that can never satisfy its dependent. */
export interface DeadBlockerRef {
  /** Linear identifier of the blocker (e.g. `NOT-123`). */
  identifier: string;
  /** Dealer status of the deciding (newest) pass — `closed` for a dead blocker. */
  dealerStatus: string;
  /** Linear id of the blocker ticket, as served in the snapshot. */
  blockerId: string;
}

/**
 * NOT-1465: the subset of `blockers` that permanently prevents admission — dealer-linked
 * (the blocker resolves to local issues), every dealer pass terminal, and none of them
 * `done` (merged). This is exactly the `blockerVerdict` unsatisfied-forever case: an
 * active pass can still land, a merged pass satisfies, and an *unlinked* blocker is
 * satisfied by its Linear state — none of those ask for a human decision. The verdict
 * rule itself is unchanged (NOT-104/NOT-141); this only names the hopeless subset so
 * admission can surface it instead of parking silently forever.
 *
 * NOT-1816: a closed blocker admission this tick proved satisfied — Linear Done, or
 * its linked PR confirmed merged outside Dealer (`opts`) — is no longer dead, so it
 * drops out here exactly as it drops out of the verdict.
 */
export function deadBlockers(
  blockers: BlockerState[],
  opts?: BlockerVerdictOptions
): DeadBlockerRef[] {
  const dead: DeadBlockerRef[] = [];
  for (const blocker of blockers) {
    if (!blocker.id) continue;
    const dealerPasses = dealerPassesForBlocker(blocker);
    if (dealerPasses.length === 0) continue;
    if (dealerPasses.some((issue) => !isTerminalIssueStatus(issue.status))) continue;
    if (dealerPasses.some((issue) => issue.status === "done")) continue;
    if (isLinearDone(blocker)) continue;
    if (opts?.externallyMergedBlockerIds?.has(blocker.id)) continue;
    dead.push({
      identifier: blocker.identifier,
      dealerStatus: dealerPasses[0]!.status,
      blockerId: blocker.id,
    });
  }
  return dead;
}

/**
 * NOT-1816: the dealer passes whose linked PR admission must recheck this tick —
 * blockers that are dealer-linked, all-terminal with no `done` pass (the frozen
 * `closed` shape), not already satisfied by Linear Done, and carrying a recorded
 * PR number to ask GitHub about. A pass with no recorded PR has no linked PR to
 * recheck (the discovery read stays with the close/abort paths, which run once
 * per operator decision rather than once per admission tick); Linear Done above
 * is its only release.
 */
export function closedBlockerPassesNeedingMergeRecheck(
  blockers: BlockerState[]
): Array<{ blockerId: string; pass: Issue }> {
  const candidates: Array<{ blockerId: string; pass: Issue }> = [];
  const seenPassIds = new Set<string>();
  for (const blocker of blockers) {
    if (!blocker.id || isLinearDone(blocker)) continue;
    const dealerPasses = dealerPassesForBlocker(blocker);
    if (dealerPasses.length === 0) continue;
    if (dealerPasses.some((issue) => !isTerminalIssueStatus(issue.status))) continue;
    if (dealerPasses.some((issue) => issue.status === "done")) continue;
    for (const pass of dealerPasses) {
      if (pass.prNumber == null || seenPassIds.has(pass.id)) continue;
      seenPassIds.add(pass.id);
      candidates.push({ blockerId: blocker.id, pass });
    }
  }
  return candidates;
}

export const DEPENDENCY_STATE_UNAVAILABLE = "dependency state unavailable";
