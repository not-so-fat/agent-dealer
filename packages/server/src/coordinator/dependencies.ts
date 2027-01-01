// packages/server/src/coordinator/dependencies.ts
//
// NOT-104: dependency readiness from *declared* Linear blockers.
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
import { listIssuesByExternalId } from "../repository/issues.js";
import {
  isLinearIssueUuid,
  setLinearBlockerFetchOverrideForTests,
  ticketSourceFor,
  ticketSourceKinds,
} from "../ticket-sources/registry.js";
import { TicketSourceError, type Blocker } from "../ticket-sources/types.js";

export { isLinearIssueUuid };

/**
 * A declared blocker as the coordinator consumes it. `sourceKind` is the
 * serving source's kind on every blocker a real source returns; it is
 * optional only so pre-contract test fixtures (which construct blockers by
 * hand, with no serving source) still type — verdicts then resolve dealer
 * passes across the registered sources (see `dealerPassesForBlocker`).
 */
export type BlockerState = Omit<Blocker, "sourceKind"> & { sourceKind?: string };

/**
 * Declared blockers per issue id, as of this `admitNext()`.
 *
 * A **missing key means "unknown", not "none"** — that is the whole fail-closed posture. A
 * fetch failure, a hung API, a cold cache or an issue the source would not return all leave
 * the id out, and the rule parks the entry with `dependency state unavailable` rather than
 * running work that a silent dependency dooms.
 *
 * Keys are the bare external id, except where the same external id is asked
 * of more than one source in the same batch: colliding ids are keyed by
 * `blockerSnapshotKey(sourceKind, externalId)` so one source's verdict can
 * never be read (or overwritten) as another source's. Consumers that know
 * the issue must look up via {@link blockersForIssue}, never by bare id.
 */
export type BlockerSnapshot = ReadonlyMap<string, BlockerState[]>;

/** Separator that cannot appear in a stored source kind or external id. */
const SNAPSHOT_KEY_SEPARATOR = "\0";

/** The key under which one source's verdict for a colliding id is stored. */
export function blockerSnapshotKey(sourceKind: string, externalId: string): string {
  return `${sourceKind}${SNAPSHOT_KEY_SEPARATOR}${externalId}`;
}

/**
 * External ids asked of more than one distinct source in this batch — the
 * only ids whose bare key would be ambiguous between sources.
 */
function collidingExternalIds(tracked: Issue[]): Set<string> {
  const kindsById = new Map<string, Set<string>>();
  for (const issue of tracked) {
    if (!issue.externalId) continue;
    const kinds = kindsById.get(issue.externalId) ?? new Set<string>();
    kinds.add(issue.source);
    kindsById.set(issue.externalId, kinds);
  }
  const colliding = new Set<string>();
  for (const [id, kinds] of kindsById) if (kinds.size > 1) colliding.add(id);
  return colliding;
}

/** The snapshot key for one source's verdict on one id within a batch. */
function snapshotKeyFor(
  sourceKind: string,
  externalId: string,
  colliding: ReadonlySet<string>
): string {
  return colliding.has(externalId) ? blockerSnapshotKey(sourceKind, externalId) : externalId;
}

/**
 * One issue's blockers from a snapshot, resolved under the issue's own
 * source. The bare-id fallback serves hand-built snapshots (injected test
 * providers and fixtures construct bare-keyed maps) — but only while it is
 * unambiguous: when the snapshot carries a source-keyed entry for this id
 * under any other source, the bare entry (if any) can never be attributed
 * to this issue's source, so the verdict is unknown rather than another
 * source's. Snapshots this module produces key a colliding id only under
 * its source, so the fallback never fires for them either way.
 */
export function blockersForIssue(
  snapshot: BlockerSnapshot,
  issue: Pick<Issue, "source" | "externalId">
): BlockerState[] | undefined {
  if (!issue.externalId) return undefined;
  const keyed = snapshot.get(blockerSnapshotKey(issue.source, issue.externalId));
  if (keyed !== undefined) return keyed;
  const keyedSuffix = `${SNAPSHOT_KEY_SEPARATOR}${issue.externalId}`;
  for (const key of snapshot.keys()) {
    if (key !== issue.externalId && key.endsWith(keyedSuffix)) return undefined;
  }
  return snapshot.get(issue.externalId);
}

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
 * All mutable blocker-fetch state, isolated per source kind. One source's
 * cache, failure backoff, in-flight guard and unavailable reason must never
 * park another source's issues: with a second tracker implementing
 * `blockers`, its outage leaves the first source's verdicts untouched
 * (queries run in parallel, each inside the same budget). In memory only —
 * nothing here is stored.
 */
interface SourceBlockerState {
  cache: Map<string, { at: number; blockers: BlockerState[] }>;
  backoffUntil: number;
  inFlight: Promise<Map<string, BlockerState[]>> | null;
  lastLoggedError: string | null;
  lastUnavailableReason: string | null;
}

const sourceStates = new Map<string, SourceBlockerState>();

function stateFor(sourceKind: string): SourceBlockerState {
  let state = sourceStates.get(sourceKind);
  if (!state) {
    state = {
      cache: new Map(),
      backoffUntil: 0,
      inFlight: null,
      lastLoggedError: null,
      lastUnavailableReason: null,
    };
    sourceStates.set(sourceKind, state);
  }
  return state;
}

/** No Linear call was made this tick; the cause of the earlier failure still stands. */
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
  setLinearBlockerFetchOverrideForTests(fetcher);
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
  setLinearBlockerFetcherForTests(null);
  cacheTtlMs = DEFAULT_CACHE_TTL_MS;
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS;
  failureBackoffMs = FAILURE_BACKOFF_MS;
  clearBlockerCacheForTests();
}

/**
 * NOT-1816: TTL-respecting peek at the cached blockers for one issue id —
 * `null` when absent or expired. Never fetches and never serves as a
 * snapshot: admission uses it only to decide which ids must be force-refreshed
 * this tick (a cached snapshot still naming a dead closed blocker), so the
 * decision rests on the same facts a cached tick would have rendered.
 *
 * Scoped to `sourceKind`'s own cache — external ids are only unique within
 * a source, so another source's cached verdict for the same id must never
 * answer for this issue. Without a source the peek is a miss: guessing a
 * source (even the only one currently caching the id) could attribute one
 * tracker's verdict to another's issue, so callers that know the issue
 * always pass its source.
 */
export function cachedBlockersFor(externalId: string, sourceKind?: string): BlockerState[] | null {
  if (sourceKind === undefined) return null;
  const state = sourceStates.get(sourceKind);
  if (!state) return null;
  const hit = state.cache.get(externalId);
  if (!hit) return null;
  if (Date.now() - hit.at >= cacheTtlMs) {
    state.cache.delete(externalId);
    return null;
  }
  return hit.blockers;
}

/**
 * Only an issue whose source declares blockers — and that carries an
 * external id to ask about — is dependency-tracked. A source with no
 * `blockers` member (manual, external, unknown) is a no-op, exactly as
 * manual issues were before this contract existed.
 */
export function isDependencyTracked(issue: Issue): issue is Issue & { externalId: string } {
  return Boolean(issue.externalId) && ticketSourceFor(issue.source)?.blockers != null;
}

/**
 * The default provider path: one batched call per source per `admitNext()`
 * that finds a free slot, memoized per issue id for `cacheTtlMs`, sources
 * queried in parallel so the whole batch stays inside the one budget.
 *
 * **No stale-while-error.** An entry past its TTL is dropped rather than reused when the
 * refresh fails — a dependency declared *during* an outage would otherwise be invisible for
 * as long as the outage lasts, which is exactly the doomed run this prevents.
 *
 * Throws the first source's failure (in issue order) when any source fails —
 * the pre-contract behaviour callers and tests rely on. `blockerSnapshotFor`
 * uses the parallel collector directly so one source's failure cannot take
 * another source's verdicts with it.
 */
export async function blockersFor(
  issues: Issue[],
  opts?: BlockerSnapshotOptions
): Promise<BlockerSnapshot> {
  const { snapshot, failures } = await collectBlockers(issues, opts);
  const first = failures.values().next();
  if (!first.done) throw first.value;
  return snapshot;
}

interface SourceFetchResult {
  entries: Map<string, BlockerState[]>;
  error?: unknown;
}

/**
 * Query every source present in `issues` in parallel, each inside the same
 * fetch budget, and merge the successes. A failing source contributes no
 * entries for its stale ids (its cached hits still land) and a failure entry
 * keyed by kind; successes of other sources are untouched.
 */
async function collectBlockers(
  issues: Issue[],
  opts?: BlockerSnapshotOptions
): Promise<{ snapshot: Map<string, BlockerState[]>; failures: Map<string, unknown> }> {
  const tracked = issues.filter(isDependencyTracked);
  const idsByKind = new Map<string, string[]>();
  for (const issue of tracked) {
    const ids = idsByKind.get(issue.source) ?? [];
    if (!ids.includes(issue.externalId)) ids.push(issue.externalId);
    idsByKind.set(issue.source, ids);
  }
  const results = await Promise.all(
    [...idsByKind].map(
      async ([kind, ids]) => [kind, await fetchBlockersForSource(kind, ids, opts)] as const
    )
  );
  const colliding = collidingExternalIds(tracked);
  const snapshot = new Map<string, BlockerState[]>();
  const failures = new Map<string, unknown>();
  for (const [kind, result] of results) {
    // Key per source where ids collide: a bare-keyed merge would let one
    // source's verdict overwrite (or stand in for) another's for the same
    // external id — admitting a failed source's issue on a successful
    // source's [] instead of parking it fail-closed.
    for (const [id, blockers] of result.entries)
      snapshot.set(snapshotKeyFor(kind, id, colliding), blockers);
    if (result.error !== undefined) failures.set(kind, result.error);
  }
  return { snapshot, failures };
}

async function fetchBlockersForSource(
  kind: string,
  ids: string[],
  opts?: BlockerSnapshotOptions
): Promise<SourceFetchResult> {
  const entries = new Map<string, BlockerState[]>();
  const source = ticketSourceFor(kind);
  const fetchBlockers = source?.blockers;
  if (!source || !fetchBlockers) return { entries };
  const state = stateFor(kind);
  const now = Date.now();
  const stale: string[] = [];

  // Expired rows are never served, so drop them outright — otherwise every issue ever
  // queued stays in the map for the life of the process.
  for (const [id, hit] of state.cache) if (now - hit.at >= cacheTtlMs) state.cache.delete(id);

  for (const id of ids) {
    const hit = state.cache.get(id);
    // NOT-1816: a forced id is re-fetched even inside its TTL; the fresh
    // result below re-caches it, so the bypass costs one query per tick for
    // that id only, never a permanently uncached entry.
    if (hit && !opts?.forceRefreshExternalIds?.has(id)) entries.set(id, hit.blockers);
    else stale.push(id);
  }
  if (stale.length === 0) return { entries };
  if (now < state.backoffUntil) {
    return {
      entries,
      error: new BlockerFetchSkippedError("blocker fetch backing off after a recent failure"),
    };
  }
  // Ticks overlap (the 3s loop plus a Manual Start): the second one parks rather than opening
  // a second connection to an API that is, by definition, slower than a tick right now.
  if (state.inFlight) {
    return { entries, error: new BlockerFetchSkippedError("blocker fetch already in flight") };
  }

  // Throwing (rather than falling back to the expired rows) is what makes the TTL a hard
  // edge: the caller turns a throw into "unavailable", never into "no blockers".
  const pending = withTimeout(
    (async () => fetchBlockers(stale))(),
    fetchTimeoutMs + TIMEOUT_GRACE_MS
  );
  state.inFlight = pending;
  let fetched: Map<string, Blocker[]>;
  try {
    fetched = await pending;
  } catch (err) {
    // A rate limit / exhausted budget must wait for the source's reset window, not only the
    // short FAILURE_BACKOFF_MS — otherwise admission re-hammers once that window lapses.
    state.backoffUntil = Date.now() + Math.max(failureBackoffMs, retryAfterMsOf(err));
    state.lastUnavailableReason = describeBlockerFailure(err, source.displayName, Date.now());
    return { entries, error: err };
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
    const stamped = blockers.map((blocker) => ({ ...blocker, sourceKind: kind }));
    state.cache.set(id, { at: fetchedAt, blockers: stamped });
    entries.set(id, stamped);
  }
  return { entries };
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
 * throw into the coordinator tick. Zero tracker traffic when nothing dependency-tracked is
 * queued.
 * NOT-921: full-capacity ticks fetch too, so a blocked issue queued while full still names
 * its unresolved identifiers alongside the slot part.
 *
 * Per-source isolation lives here: the default path queries sources in
 * parallel and returns the successful sources' entries even when another
 * source fails — the failing source's ids stay absent (fail closed, with
 * its own unavailable reason) and nothing else is parked by its outage.
 */
export async function blockerSnapshotFor(
  issues: Issue[],
  opts?: BlockerSnapshotOptions
): Promise<BlockerSnapshot> {
  const tracked = issues.filter(isDependencyTracked);
  if (tracked.length === 0) return EMPTY_SNAPSHOT;
  if (blockersProvider) {
    // Injected test provider: one monolithic read, as before. Stamp each
    // blocker's source from the issue that asked for it, and keep the
    // per-source reasons/log discipline on failure.
    try {
      // Backstop over the batch's own bound, so an injected provider cannot stall the tick either.
      const snapshot = await withTimeout(
        blockersProvider(tracked),
        fetchTimeoutMs + 2 * TIMEOUT_GRACE_MS
      );
      for (const kind of new Set(tracked.map((issue) => issue.source))) {
        const state = stateFor(kind);
        state.lastUnavailableReason = null;
        state.lastLoggedError = null;
      }
      return stampProviderSnapshot(snapshot, tracked);
    } catch (err) {
      // A skipped tick (backoff / in flight) has no new cause: keep the reason the real
      // failure wrote, so a rate-limit ETA survives the ticks that wait it out.
      if (!(err instanceof BlockerFetchSkippedError)) {
        for (const kind of new Set(tracked.map((issue) => issue.source))) {
          stateFor(kind).lastUnavailableReason = describeBlockerFailure(
            err,
            displayNameFor(kind),
            Date.now()
          );
        }
      }
      logBlockerFailure(tracked.map((issue) => issue.source), err);
      // Fail closed *and* park: an empty snapshot marks every tracked entry unavailable,
      // which writes a wait reason and leaves the entry `queued`. Nothing is dequeued,
      // failed or canceled, and the next successful fetch admits it with no operator action.
      return EMPTY_SNAPSHOT;
    }
  }
  // NOT-1816: the force-refresh option applies to the default (caching)
  // provider only; an injected provider reads current facts by construction.
  const { snapshot, failures } = await collectBlockers(tracked, opts);
  for (const [kind, err] of failures) {
    logBlockerFailure([kind], err);
  }
  return snapshot;
}

/** Stamp hand-built provider blockers with the source of the issue that asked for them. */
function stampProviderSnapshot(
  snapshot: BlockerSnapshot,
  tracked: Issue[]
): Map<string, BlockerState[]> {
  const kindsById = new Map<string, Set<string>>();
  for (const issue of tracked) {
    if (!issue.externalId) continue;
    const kinds = kindsById.get(issue.externalId) ?? new Set<string>();
    kinds.add(issue.source);
    kindsById.set(issue.externalId, kinds);
  }
  const colliding = collidingExternalIds(tracked);
  const stamped = new Map<string, BlockerState[]>();
  for (const [id, blockers] of snapshot) {
    if (!colliding.has(id)) {
      const kind = kindsById.get(id)?.values().next().value as string | undefined;
      stamped.set(
        id,
        blockers.map((blocker) => ({ ...blocker, sourceKind: blocker.sourceKind ?? kind }))
      );
      continue;
    }
    // A bare-keyed provider map holds one list per colliding id; re-key it
    // under each asking source so this snapshot's consumers resolve it
    // per source instead of through one shared bare entry.
    for (const kind of kindsById.get(id) ?? []) {
      stamped.set(
        blockerSnapshotKey(kind, id),
        blockers.map((blocker) => ({ ...blocker, sourceKind: blocker.sourceKind ?? kind }))
      );
    }
  }
  return stamped;
}

function displayNameFor(kind: string): string {
  return ticketSourceFor(kind)?.displayName ?? kind;
}

/**
 * The operator only ever sees the one constant reason, so the *cause* — missing API key,
 * an id the source does not know, HTTP 500, timeout — has to reach the log or a permanent
 * misconfiguration is indistinguishable from a passing blip. Logged on change only, per
 * source: an outage is one line, not one per 3s tick.
 */
function logBlockerFailure(kinds: string[], err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  for (const kind of kinds) {
    const state = stateFor(kind);
    if (message !== state.lastLoggedError) {
      state.lastLoggedError = message;
      console.error("[coordinator] blocker fetch", err);
    }
  }
}

/**
 * NOT-158: why the queue is parked on a missing snapshot. Still fail-closed — this only names
 * the cause (and, for a rate limit, the reset time) so an operator is not left guessing.
 * Scoped to the issue's own source: with a `sourceKind`, the reason is that
 * source's own (or the bare constant when it has recorded none); without a
 * source there is no failure to attribute, so the bare constant is returned
 * — never another source's recorded reason.
 */
export function blockerUnavailableReason(sourceKind?: string): string {
  if (sourceKind !== undefined) {
    return blockerUnavailableReasonForSource(sourceKind) ?? DEPENDENCY_STATE_UNAVAILABLE;
  }
  return DEPENDENCY_STATE_UNAVAILABLE;
}

/** The recorded unavailable reason for one source, or `null` when it has none. */
export function blockerUnavailableReasonForSource(sourceKind: string): string | null {
  return sourceStates.get(sourceKind)?.lastUnavailableReason ?? null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** `HH:MM` local, rounded up to the minute so "retry ~" is never earlier than the reset. */
function formatLocalMinute(ms: number): string {
  const d = new Date(Math.ceil(ms / 60_000) * 60_000);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * The fields operator wording is built from: a contract error's
 * `status`/`retryAfterMs`/`requestsRemaining`, or — for errors thrown by the
 * injected Linear fetcher seam, which propagates its errors unchanged — the
 * same fields on the Linear error types.
 */
function failureFields(err: unknown): {
  code?: string;
  status?: number;
  retryAfterMs?: number;
  requestsRemaining?: number;
} {
  if (err instanceof TicketSourceError) {
    return {
      code: err.code,
      status: err.status,
      retryAfterMs: err.retryAfterMs,
      requestsRemaining: err.requestsRemaining,
    };
  }
  if (err instanceof LinearHttpError) {
    const remaining = err.rateLimit.requestsRemaining;
    return {
      status: err.status,
      retryAfterMs: err.retryAfterMs ?? undefined,
      requestsRemaining:
        remaining != null && Number.isFinite(Number(remaining)) ? Number(remaining) : undefined,
    };
  }
  if (err instanceof LinearApiKeyMissingError) return { code: "not_configured" };
  return {};
}

function retryAfterMsOf(err: unknown): number {
  return failureFields(err).retryAfterMs ?? 0;
}

/**
 * Build the operator wording from the failing source's `displayName` plus
 * the failure fields above. For the one production source (display name
 * "Linear") this is byte-identical to the pre-contract text.
 */
function describeBlockerFailure(err: unknown, displayName: string, nowMs: number): string {
  const fields = failureFields(err);
  if (fields.retryAfterMs != null) {
    const resetAtMs = nowMs + fields.retryAfterMs;
    const detail = [
      fields.requestsRemaining != null
        ? `requests-remaining=${fields.requestsRemaining}`
        : null,
      `resets ${new Date(resetAtMs).toISOString()}`,
    ].filter(Boolean);
    return `${displayName} rate limited — retry ~${formatLocalMinute(resetAtMs)} local (${detail.join(", ")})`;
  }
  if (fields.code === "not_configured") {
    return `${displayName.toUpperCase()}_API_KEY not set — ${DEPENDENCY_STATE_UNAVAILABLE}`;
  }
  if (
    fields.code === "timeout" ||
    err instanceof BlockerFetchTimeoutError ||
    (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"))
  ) {
    return `${displayName} timed out — ${DEPENDENCY_STATE_UNAVAILABLE}, retrying automatically`;
  }
  if (fields.status != null) {
    return `${displayName} HTTP ${fields.status} — ${DEPENDENCY_STATE_UNAVAILABLE}, retrying automatically`;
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
 * The blocker's dealer passes, resolved against the blocker's own source.
 * A blocker with no `sourceKind` (hand-built by a pre-contract test fixture
 * calling these verdict functions directly) resolves across the registered
 * sources — ids are tracker-scoped in practice, so at most one source
 * matches; production blockers always carry their source.
 */
function dealerPassesForBlocker(blocker: BlockerState): Issue[] {
  if (!blocker.id) return [];
  if (blocker.sourceKind) return listIssuesByExternalId(blocker.sourceKind, blocker.id);
  return ticketSourceKinds().flatMap((kind) => listIssuesByExternalId(kind, blocker.id));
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
