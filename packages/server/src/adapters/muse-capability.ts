// packages/server/src/adapters/muse-capability.ts
//
// NOT-277: Muse Code auto-updates itself (expected, never fought). An update once silently stopped
// granting developer sessions the shell/write tool, and every developer round after it surfaced
// only as a generic `dirty_worktree` escalation. So whenever `muse --version` reports a version not
// yet checked, one real developer-posture session is run whose only path to success is a shell
// call; the result is cached per version (and persisted, so a restart does not re-bill it).
//
// NOT-308: that gate stalled execution ~15 minutes on an inconclusive (timed-out) probe —
// "we don't know yet" blocked exactly like a proven regression, retried forever on a flat
// timer, and never asked anyone to decide. New rule: an update is never assumed guilty.
// While the current version is unchecked (in flight) or its last result is inconclusive
// (error), admission proceeds on the last confirmed baseline and verification continues
// in the background. Only a *confirmed* capability loss (`missing`) blocks admission,
// and it escalates to exactly one human action per version (acknowledge/override, or pin
// /roll back outside Dealer). Inconclusive results retry with backoff (1/2/4 min), at most
// 3 attempts per version; then they escalate once as "could not verify" and stop probing
// (while a confirmed baseline exists to work on). A fresh install with no confirmed
// baseline at all keeps fail-closed behavior — and because nothing could ever unblock
// it otherwise, its inconclusive checks keep retrying at the maximum backoff past
// exhaustion until a version is confirmed.
//
// NOT-1191: the probe is a developer session, so it launches with the configured model of the
// Muse developer profile associated with the operation that triggered it (health/admission for
// that agent, the safety net for that session's agent, or the per-agent capacity recheck) —
// NOT-919: Ember when so configured, Spark when unset — instead of forcing Spark, and never a
// model picked by scanning every profile. The model is resolved once per check and that exact
// value is passed to the probe launch and persisted on the verdict. When Muse refuses the
// requested model ("does not exist or you lack access"), that is a model availability/access
// problem, never a shell regression: it escalates as such, keeps the last confirmed baseline,
// and fixing that profile's model selection/access then re-checking it (Agents page →
// Re-check capacity, no service restart) re-probes the version.
//
// The probe is a fresh `muse exec` of the on-disk binary (never the long-lived serve host, which can
// still be the pre-update build). Checks are serialized: a version reported mid-probe is checked
// once the running probe settles, with the model of the caller that observed it (queued, never the
// finished probe's model), and a verdict for a version no longer reported is discarded.
// Messages name the exact update — the previously reported version → the current one.
//
// Deliberately NOT covered: NOT-177's security-enforcement evidence (`mcp_tool_allowlist_enforcement`,
// `cron_tool_disable`, pinned in the runners' Muse config core) stays manually re-validated as before.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentHealthIssue, HumanAction } from "@agent-dealer/shared";
import { DEVELOPER_ROLE_CEILING, resolveProfileModel } from "@agent-dealer/shared";
import { MUSE_CLI_ENV, resolveMuseBin } from "../cli-env.js";
import { getDataDir } from "../db/index.js";
import { getAgent } from "../repository/agents.js";
import { createHumanAction, listHumanActionsByRequestId } from "../repository/human-actions.js";
import { resolveMuseDeveloperModel } from "../runners/muse-config.js";

export type MuseCapabilityProbeResult =
  | { status: "capable" }
  | { status: "missing"; detail: string }
  | { status: "host-sandbox"; detail: string }
  | { status: "model-access"; detail: string }
  | { status: "error"; detail: string };

/**
 * NOT-1191: a probe receives the exact model resolved once for this check (see
 * `resolveCapabilityProbeModel`) and must launch with it — never re-resolve a profile, so the
 * persisted verdict's `model` always names the model that actually launched.
 * NOT-1442: it also receives the checked agent's own `deckId` (null when that agent has
 * no deck) and must bind that deck — never a deck picked from a Deck deck list.
 */
export type MuseCapabilityProbe = (
  version: string,
  probedModel: string,
  probedDeckId?: string | null
) => Promise<MuseCapabilityProbeResult>;

/** How a caller associates a capability check with a Muse developer profile. */
export type MuseCapabilityModelSource = {
  /** Explicit configured model of the associated profile; `null` = unset (Spark fallback). */
  model?: string | null;
  /** Agent profile whose configured model to resolve when `model` is not supplied. */
  agentId?: string;
  /**
   * NOT-1442: the associated profile's deck to bind. Explicit `null` = that agent has
   * no deck (`deck_missing`, no model session spent); omitted = resolve from `agentId`.
   */
  deckId?: string | null;
};

type CheckedVersion = {
  version: string;
  checkedAt: number;
  /** Consecutive inconclusive results for this version (meaningful for `error`/`model-access` only). */
  attempts: number;
  /** Wall-clock time the probe ran, for escalation text (NOT-308). Null when unknown. */
  durationMs: number | null;
  /**
   * NOT-1191: the developer model the probe launched with (Spark fallback when unset).
   * A later profile change to a different model re-arms an inconclusive/exhausted check.
   * Null on rows persisted before this field existed.
   */
  model: string | null;
} & MuseCapabilityProbeResult;

type PersistedState = {
  /** Last version whose developer sessions were confirmed to get shell/write access. */
  confirmedVersion: string | null;
  /**
   * The version `muse --version` last reported and the one it was reported before it, so a
   * message names the exact update (B → C), not the last good baseline (A → C).
   */
  current: { version: string; from: string | null } | null;
  /** Result for `current.version` only; a result for any other version is never stored. */
  lastChecked: CheckedVersion | null;
  /**
   * Versions the operator acknowledged via a `muse_capability` human action: a `missing`
   * verdict for one of these no longer blocks admission. Version-scoped and sticky — a
   * later version gets its own verdict and its own escalation.
   */
  overriddenVersions: string[];
};

/**
 * NOT-308: an inconclusive check retries with backoff, not a flat timer — the delay after
 * the Nth consecutive error is ERROR_BACKOFF_MS[N-1]. After MAX_ERROR_ATTEMPTS errors the
 * version is exhausted: it escalates once as "could not verify" and is never re-probed
 * automatically (the 4-minute entry is the delay a fourth attempt would have waited —
 * asserting it never fires is the exhaustion proof).
 */
const ERROR_BACKOFF_MS = [60_000, 2 * 60_000, 4 * 60_000];
const MAX_ERROR_ATTEMPTS = 3;
const PROBE_TIMEOUT_MS = 5 * 60_000;
const PROBE_MAX_MODEL_STEPS = 20;
const STATE_FILE = "muse-capability.json";
const CAPABILITY = "shell/write access";

let state: PersistedState | null = null;
/** At most one probe at a time (serialized); a newer version is chained after it settles. */
let inFlight: { version: string; model: string; deckId: string | null; promise: Promise<void> } | null = null;
/**
 * Repair (NOT-1191 round 3): the caller queued behind `inFlight`. Concurrent health reads
 * (one per Muse profile) race to `museCapabilityIssues`; without this slot the loser's
 * associated profile/model was discarded and whichever `muse --version` finished first
 * launched the paid probe. The first queued source for a version wins its model among
 * ordinary reads; a forced recheck supersedes a stale pending entry with THIS profile's
 * current model (and a later ordinary read never downgrades it); a queued source for a
 * newer version replaces an older queued one. The identical-in-flight shortcut in
 * `recheckMuseCapability` drops only an ordinary pending entry — a forced entry for a
 * different profile's model is a distinct operator recheck and always survives to chain.
 * Consumed when the running probe settles: it launches only if still due (or forced) for
 * that exact version/model, so a conclusive first verdict never spends a second probe.
 */
let pendingCheck: { version: string; model: string; deckId: string | null; force: boolean } | null = null;

function queuePendingCheck(version: string, model: string, deckId: string | null, force: boolean): void {
  if (pendingCheck?.version === version) {
    // A forced recheck is an explicit operator action for THIS profile: its model
    // supersedes any stale same-version pending source. An ordinary read keeps the
    // queued model (first source wins) and never clears a queued force.
    pendingCheck = force
      ? { version, model, deckId, force: true }
      : { version, model: pendingCheck.model, deckId: pendingCheck.deckId, force: pendingCheck.force };
    return;
  }
  pendingCheck = { version, model, deckId, force };
}
/** Bumped whenever a check settles, so callers can tell a result landed mid-read. */
let settledCount = 0;
/** Bumped by resets so a probe started before a reset cannot write into the fresh state. */
let generation = 0;
let probeImpl: MuseCapabilityProbe = defaultMuseCapabilityProbe;
/** Latest caller hook; a chained check reports through it too. */
let settledHook: () => void = () => {};

function statePath(): string {
  return path.join(getDataDir(), STATE_FILE);
}

function normalizeChecked(raw: unknown, currentVersion: string | null): CheckedVersion | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.version !== "string" || c.version !== currentVersion) return null;
  if (
    c.status !== "capable" &&
    c.status !== "missing" &&
    c.status !== "host-sandbox" &&
    c.status !== "model-access" &&
    c.status !== "error"
  )
    return null;
  if (typeof c.checkedAt !== "number") return null;
  const status = c.status as MuseCapabilityProbeResult["status"];
  const base = {
    version: c.version,
    checkedAt: c.checkedAt,
    // Pre-NOT-308 files have no attempts counter: a recorded error counts as its first.
    // NOT-1191: `model-access` is inconclusive too, so it counts the same way.
    attempts: typeof c.attempts === "number" ? c.attempts : status === "error" || status === "model-access" ? 1 : 0,
    durationMs: typeof c.durationMs === "number" ? c.durationMs : null,
    // Pre-NOT-1191 files have no model: unknown (the model-change re-arm skips them).
    model: typeof c.model === "string" ? c.model : null,
  };
  if (status === "capable") return { ...base, status };
  return { ...base, status, detail: typeof c.detail === "string" ? c.detail : "" };
}

function loadState(): PersistedState {
  if (state) return state;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(), "utf8")) as Partial<PersistedState>;
    const current =
      parsed.current && typeof parsed.current.version === "string"
        ? { version: parsed.current.version, from: typeof parsed.current.from === "string" ? parsed.current.from : null }
        : null;
    state = {
      confirmedVersion: typeof parsed.confirmedVersion === "string" ? parsed.confirmedVersion : null,
      current,
      lastChecked: normalizeChecked(parsed.lastChecked, current?.version ?? null),
      overriddenVersions: Array.isArray(parsed.overriddenVersions)
        ? parsed.overriddenVersions.filter((v): v is string => typeof v === "string")
        : [],
    };
  } catch {
    state = { confirmedVersion: null, current: null, lastChecked: null, overriddenVersions: [] };
  }
  return state;
}

function saveState(next: PersistedState): void {
  state = next;
  try {
    fs.writeFileSync(statePath(), `${JSON.stringify(next, null, 2)}\n`);
  } catch (err) {
    // In-memory state still gates this process; only restart persistence is lost.
    console.warn(`[muse-capability] could not persist ${statePath()}: ${String(err)}`);
  }
}

/**
 * NOT-1191: the model one capability check launches with, resolved ONCE by the caller that owns
 * the operation and then passed verbatim through the probe launch and onto the persisted
 * verdict — a profile edit mid-check can never split the launch from its evidence.
 *
 * Precedence: an explicit `model` from the associated profile; else the configured model of
 * the profile named by `agentId` (shared fallback `resolveProfileModel`: role-neutral, then
 * legacy execute/plan); else Spark. Every path goes through `resolveMuseDeveloperModel`
 * (via runners/muse-config), so unset/unsupported values fall back to Spark exactly like a
 * developer launch, and a missing/non-Muse profile falls back to Spark too — never another
 * profile's model. Callers thread their associated agent: admission/health pass the agent
 * being checked, the safety net passes its session's agent model, and the per-agent
 * recheck-capacity route passes that agent. Repair round 3: a competing probe in flight
 * no longer discards this profile — its forced check queues (see `recheckMuseCapability`).
 */
export function resolveCapabilityProbeModel(source: MuseCapabilityModelSource = {}): string {
  if (source.model !== undefined) return resolveMuseDeveloperModel(source.model);
  if (source.agentId) {
    try {
      const agent = getAgent(source.agentId);
      if (agent && agent.runtime === "muse_code") {
        return resolveMuseDeveloperModel(resolveProfileModel(agent));
      }
    } catch {
      // Fall through to Spark — the probe must never fail to resolve a model.
    }
  }
  return resolveMuseDeveloperModel(null);
}

/**
 * NOT-1442: the deck the probe must bind — the checked agent's own deck. An
 * explicit `deckId` (including `null` for "that agent has no deck") wins;
 * otherwise the deck is read from the profile named by `agentId`. No associated
 * agent resolves to null, which the probe reports as `deck_missing` without
 * spending a model session. Dealer never picks a deck from Deck's deck list.
 */
export function resolveCapabilityProbeDeckId(source: MuseCapabilityModelSource = {}): string | null {
  if (source.deckId !== undefined) return source.deckId;
  if (source.agentId) {
    try {
      const agent = getAgent(source.agentId);
      if (agent) return agent.deckId ?? null;
    } catch {
      // Fall through to null — reported as deck_missing, never a guessed deck.
    }
  }
  return null;
}

/**
 * Repair round 2: true when the check is associated with a specific agent
 * that has no deck (explicit `deckId: null`, or an `agentId` whose profile
 * has none). Such a check must never start: the probe's `deck_missing`
 * error is that agent's health issue, not a version-global verdict — three
 * deck-less reads would otherwise exhaust the shared error attempts and
 * escalate the version for agents that do have decks. A source with no
 * associated agent at all is the legacy unscoped path and is not affected.
 */
function probeDeckKnownMissing(source: MuseCapabilityModelSource, probedDeckId: string | null): boolean {
  if (probedDeckId) return false;
  return source.deckId !== undefined || !!source.agentId;
}

/**
 * NOT-308: the safety net (a dirty, shell-less developer session ending on an unconfirmed
 * version) cannot await the paid probe, so it registers here: when the check for `version`
 * settles conclusively bad (`missing`) or inconclusively exhausted, the watcher issue gets
 * its escalation then. Watchers are best-effort and capped — admission-time `ensure`
 * covers every verdict anyway, with dedupe.
 */
let missWatchers: Array<{ version: string; issueId: string }> = [];

function addMissWatcher(version: string, issueId: string): void {
  if (missWatchers.some((w) => w.version === version && w.issueId === issueId)) return;
  missWatchers.push({ version, issueId });
  if (missWatchers.length > 50) missWatchers = missWatchers.slice(-50);
}

/** Drop watchers for every version but `keep` (a version change orphaned them). */
function dropMissWatchersExcept(keep: string | null): void {
  if (keep === null) missWatchers = [];
  else if (missWatchers.some((w) => w.version !== keep)) {
    missWatchers = missWatchers.filter((w) => w.version === keep);
  }
}

/** Record `version` as the one Muse now reports; a change remembers what it changed from. */
function observe(version: string): PersistedState {
  const s = loadState();
  if (s.current?.version === version) return s;
  const from = s.current?.version ?? s.confirmedVersion;
  dropMissWatchersExcept(version);
  saveState({ ...s, current: { version, from: from !== version ? from : null }, lastChecked: null });
  return state!;
}

/** `Muse Code 1.3.0 (1.3.0-R3401.1)` → `1.3.0-R3401.1`; otherwise the last non-empty line. */
export function parseMuseVersion(output: string): string | null {
  const paren = /\(([^()\s]+)\)\s*$/m.exec(output.trim());
  if (paren) return paren[1]!;
  const last = output.trim().split("\n").map((l) => l.trim()).filter(Boolean).pop();
  return last ?? null;
}

function transition(from: string | null, to: string): string {
  return from && from !== to ? `Muse Code updated ${from} → ${to}` : `Muse Code ${to}`;
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "unknown time";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function issueFor(checked: CheckedVersion, from: string | null, exhausted = false): AgentHealthIssue[] {
  if (checked.status === "capable") return [];
  // NOT-641: the host cannot start Muse's sandbox (e.g. AppArmor blocking unprivileged
  // user namespaces) — a host problem, never a version regression. Names the sandbox
  // error and the host fix; deliberately not the "update removed access" text.
  if (checked.status === "host-sandbox") {
    return [
      {
        code: "runtime_capability",
        message:
          `Muse's shell sandbox failed to start on this host (${checked.detail}) — ` +
          `developer admission blocked until the host allows Muse's sandbox ` +
          `(e.g. an AppArmor profile permitting unprivileged user namespaces). ` +
          `This is a host problem, not a Muse Code version regression (probed ${checked.version}).`,
      },
    ];
  }
  // NOT-1191: Muse refused the requested model ("does not exist or you lack access") — the
  // model is unavailable to this account, which says nothing about the binary's developer
  // capability. Names the model and the operator action; never the shell-regression text,
  // and the last confirmed baseline stays confirmed (the gate handles it like `error`).
  if (checked.status === "model-access") {
    const model = checked.model ?? "the configured model";
    return [
      {
        code: "runtime_capability",
        message:
          `Muse Code ${checked.version} capability check requested model ${model} but the model could not be used (${checked.detail}) — ` +
          `the model may be unavailable or this account may lack access to it. ` +
          `Check the Muse developer profile's model selection or this account's access to ${model}, then re-check that profile (Agents page → Re-check capacity; no restart needed). ` +
          `This is a model availability or access problem, not a Muse Code version regression (probed ${checked.version}).`,
      },
    ];
  }
  const head = transition(from, checked.version);
  if (checked.status === "missing") {
    return [
      {
        code: "runtime_capability",
        message:
          `${head}: developer sessions no longer get ${CAPABILITY} (${checked.detail}) — ` +
          `developer admission blocked until a Muse Code version passes the check`,
      },
    ];
  }
  // Reachable only with no confirmed baseline (fresh install): with a baseline, an
  // inconclusive result never blocks. The check always retries (checkDue keeps an
  // unconfirmed version on the maximum backoff), so there is no "will not retry" text.
  return [
    {
      code: "runtime_capability",
      message:
        `Could not verify Muse Code developer ${CAPABILITY} after version change ` +
        `(${from && from !== checked.version ? `${from} → ` : ""}${checked.version}): ` +
        `${checked.detail} — developer admission blocked` +
        (exhausted
          ? `; escalated for a human decision (no further automatic checks for this version)`
          : `; the check retries automatically`),
    },
  ];
}

function verifyingIssue(version: string, from: string | null): AgentHealthIssue[] {
  return [
    {
      code: "runtime_capability",
      message:
        `${transition(from, version)}: verifying developer ${CAPABILITY} ` +
        `(one-time check for this version) — developer admission waits for the result`,
    },
  ];
}

/** True once an inconclusive version has spent its whole retry budget. */
function isExhausted(checked: CheckedVersion): boolean {
  return (
    (checked.status === "error" || checked.status === "model-access") &&
    checked.attempts >= MAX_ERROR_ATTEMPTS
  );
}

/**
 * Current version is unchecked, or its could-not-verify result is due its next backoff
 * retry. An exhausted version stops probing — unless there is no confirmed baseline at
 * all (fresh install): then stopping would block admission permanently with no path to
 * unblock (no session can be admitted, so the safety net can never fire), so retries
 * continue at the maximum backoff until some version is confirmed.
 */
function checkDue(s: PersistedState, configuredModel: string = resolveCapabilityProbeModel()): boolean {
  if (!s.current) return false;
  const checked = s.lastChecked;
  if (!checked) return true;
  if (checked.status !== "error" && checked.status !== "model-access") return false;
  // NOT-1191: the operator changed the Muse developer profile's model since this verdict —
  // the inconclusive result was about the old model, so checking again is due immediately,
  // with no restart and no backoff wait. Repair round 3: only while the retry budget lasts.
  // Past exhaustion a model change alone must not re-arm: two profiles configured with
  // different models alternately reading health would otherwise ping-pong paid probes
  // forever, each stamped with the other's model. The supported recheck
  // (`recheckMuseCapability`, Agents page → Re-check capacity) is the operator's explicit
  // way past exhaustion; automatic retries stay bounded at MAX_ERROR_ATTEMPTS per version.
  if (!isExhausted(checked) && checked.model !== null && configuredModel !== checked.model) return true;
  if (!isExhausted(checked)) {
    return Date.now() - checked.checkedAt >= ERROR_BACKOFF_MS[checked.attempts - 1]!;
  }
  return (
    s.confirmedVersion === null &&
    Date.now() - checked.checkedAt >= ERROR_BACKOFF_MS[ERROR_BACKOFF_MS.length - 1]!
  );
}

function startCheck(version: string, probedModel: string, probedDeckId: string | null = null): void {
  const gen = generation;
  const startedAt = Date.now();
  const promise = (async () => {
    // NOT-1191: `probedModel` was resolved once by the caller before this check started;
    // that exact value launches the probe and is stamped on the verdict, so persisted
    // evidence can never name a different model than the one that launched, and a later
    // profile change can bypass backoff before exhaustion (see checkDue).
    let result: MuseCapabilityProbeResult;
    try {
      result = await probeImpl(version, probedModel, probedDeckId);
    } catch (err) {
      result = { status: "error", detail: err instanceof Error ? err.message : String(err) };
    }
    if (gen !== generation) return;
    const prev = loadState();
    // Muse moved on while this probe ran: its verdict is about a build no longer reported, so it
    // must not overwrite state for the newer one (which is checked next, below).
    if (prev.current?.version !== version) return;
    // Repair round 2: a `deck_missing` error says nothing about this binary's
    // capability — the checked agent simply has no deck. Never persist it as
    // the version-global verdict (no attempts, no backoff, no escalation);
    // `deck_missing` is surfaced per-agent by agent health instead. The
    // settle path below still chains any queued check for another agent.
    if (result.status === "error" && result.detail.startsWith("deck_missing:")) return;
    // Only consecutive errors accumulate: a conclusive verdict resets the budget, and a
    // safety-net forced probe past exhaustion just keeps the version exhausted.
    const prevAttempts =
      prev.lastChecked?.version === version &&
      (prev.lastChecked.status === "error" || prev.lastChecked.status === "model-access")
        ? prev.lastChecked.attempts
        : 0;
    const checked: CheckedVersion = {
      version,
      checkedAt: Date.now(),
      attempts: result.status === "error" || result.status === "model-access" ? prevAttempts + 1 : 0,
      durationMs: Date.now() - startedAt,
      model: probedModel,
      ...result,
    };
    saveState({
      ...prev,
      confirmedVersion: result.status === "capable" ? version : prev.confirmedVersion,
      lastChecked: checked,
    });
    const from = prev.current.from;
    if (result.status === "capable") {
      console.log(`[muse-capability] ${transition(from, version)}: developer ${CAPABILITY} confirmed`);
      dropMissWatchersExcept(null);
    } else if (result.status === "missing" || result.status === "host-sandbox" || result.status === "model-access") {
      console.warn(`[muse-capability] ${issueFor(checked, from)[0]!.message}`);
      escalateWatchedVersion(version);
    } else if (isExhausted(checked)) {
      // With a baseline the version is done (escalated once, admission on the baseline);
      // with none the checks continue at the maximum backoff — and admission stays
      // blocked — until some version is confirmed.
      console.warn(
        `[muse-capability] Could not verify Muse Code developer ${CAPABILITY} for ${version} ` +
          `after ${checked.attempts} inconclusive checks (last probe ran ${formatDuration(checked.durationMs)}): ` +
          (prev.confirmedVersion
            ? `escalating once, no further automatic checks; admission continues on baseline ${prev.confirmedVersion}`
            : `escalated for a human decision; automatic checks continue at the maximum backoff; admission stays blocked (no confirmed baseline yet)`)
      );
      escalateWatchedVersion(version);
    } else if (checked.status === "error") {
      console.warn(
        `[muse-capability] Could not verify Muse Code developer ${CAPABILITY} for ${version} ` +
          `(attempt ${checked.attempts}/${MAX_ERROR_ATTEMPTS}, last probe ran ${formatDuration(checked.durationMs)}): ` +
          `${checked.detail} — retrying in ${formatDuration(ERROR_BACKOFF_MS[Math.min(checked.attempts, ERROR_BACKOFF_MS.length) - 1]!)}; ` +
          (prev.confirmedVersion
            ? `admission continues on baseline ${prev.confirmedVersion}`
            : `admission stays blocked (no confirmed baseline yet)`)
      );
    }
  })().finally(() => {
    if (inFlight?.promise === promise) inFlight = null;
    if (gen !== generation) return;
    settledCount += 1;
    const s = loadState();
    // Repair round 3: chain the QUEUED check — the version/model of the caller that
    // observed the newer version (or competed with a different profile) while this probe
    // ran — never this finished probe's model. No queued source means no chain: the next
    // associated read triggers the check with its own profile's model.
    const pend = pendingCheck;
    pendingCheck = null;
    if (!inFlight && pend && s.current?.version === pend.version && (pend.force || checkDue(s, pend.model))) {
      startCheck(pend.version, pend.model, pend.deckId);
    }
    settledHook();
  });
  inFlight = { version, model: probedModel, deckId: probedDeckId, promise };
}

/**
 * Capability issues for the currently reported Muse version. Never awaits the probe.
 *
 * NOT-308: only evidence of a real capability loss (`missing`, and not overridden by the
 * operator) blocks admission. An unchecked version or an inconclusive (`error`) result
 * keeps verifying in the background while admission proceeds on the last confirmed
 * baseline. With no confirmed baseline at all (fresh install), every unknown blocks —
 * fail closed until the first version is confirmed.
 *
 * Checks are serialized — a version observed while another is being probed waits for
 * that probe, then is checked once. `onSettled` lets the caller drop its health cache
 * so admission sees the result as soon as it lands.
 */
export function museCapabilityIssues(
  version: string,
  onSettled: () => void = () => {},
  source: MuseCapabilityModelSource = {}
): AgentHealthIssue[] {
  settledHook = onSettled;
  const s = observe(version);
  const from = s.current!.from;
  // NOT-1191: resolve the associated profile's model once for this read — the same value
  // decides re-arming (checkDue) and launches any probe started here.
  // Repair round 3: while another probe is in flight this profile's source is QUEUED, not
  // discarded — competing concurrent health reads keep their associated model, and a
  // version observed mid-probe chains with the observing caller's model (see startCheck).
  const probedModel = resolveCapabilityProbeModel(source);
  // NOT-1442: the probe binds the checked agent's own deck (resolved once here,
  // exactly like the model) — never a deck from Deck's deck list.
  const probedDeckId = resolveCapabilityProbeDeckId(source);
  // Repair round 2: a deck-less agent starts no check and queues none — its
  // only capability-surface issue is agent health's `deck_missing`.
  if (probeDeckKnownMissing(source, probedDeckId)) return [];
  if (checkDue(s, probedModel)) {
    if (!inFlight) startCheck(version, probedModel, probedDeckId);
    else queuePendingCheck(version, probedModel, probedDeckId, false);
  }
  const checked = s.lastChecked;
  // Unchecked (including a retry already running): a baseline means "verify in the
  // background, keep working"; without one the unknown blocks.
  if (!checked) return s.confirmedVersion ? [] : verifyingIssue(version, from);
  if (checked.status === "capable") return [];
  // NOT-641: a host sandbox failure blocks like a confirmed loss (the host cannot run
  // shell sessions on any version), with the host message — never the version text.
  if (checked.status === "missing" || checked.status === "host-sandbox") {
    return s.overriddenVersions.includes(checked.version) ? [] : issueFor(checked, from);
  }
  // NOT-1191: a refused model says nothing about this binary's capability, so it gates like
  // an inconclusive result — with a confirmed baseline admission proceeds on it (the prior
  // confirmed build is kept); without one the unknown still blocks, with the model text.
  if (checked.status === "model-access") {
    return s.confirmedVersion ? [] : issueFor(checked, from, false);
  }
  // Inconclusive: never a block while any baseline exists to work on. With none, the
  // block stands but the check keeps retrying at the maximum backoff (checkDue), so the
  // message always says "retries" — never "no further automatic checks".
  return s.confirmedVersion ? [] : issueFor(checked, from, false);
}

/**
 * NOT-1191: force one fresh probe for `version` now, bypassing the error backoff and past
 * exhaustion, exactly like the safety net's forced probe but operator-triggered (after fixing
 * the associated profile's model selection or model access). No service restart and no state
 * reset: the new verdict replaces the exhausted one in place, confirming the version when the
 * probe passes. Repair round 3: when a probe is already in flight for this exact
 * version+model, that probe IS the recheck (returns true; settling callers still wait for
 * it); with a different model (or version) the forced check queues behind it with this
 * caller's model instead of being silently dropped. Repair round 4: the identical-probe
 * shortcut also supersedes a queued ORDINARY different-model entry for this version — a
 * forced request must never let a chained probe with another profile's model overwrite
 * this profile's evidence. Repair round 5: a queued FORCED entry is a distinct operator
 * recheck for that profile and is preserved — dropping it would finish both route calls
 * without ever probing that profile's model, and past exhaustion no ordinary read can
 * re-arm it; the chained forced probe still runs after this probe settles because the
 * settle path honours `force` past `checkDue`. Returns true when a probe was started
 * or queued. `source` associates the check with a Muse developer profile (see
 * `resolveCapabilityProbeModel`); the model is resolved once here and passed to the probe.
 */
export function recheckMuseCapability(
  version: string,
  onSettled: () => void = () => {},
  source: MuseCapabilityModelSource = {}
): boolean {
  settledHook = onSettled;
  observe(version);
  const model = resolveCapabilityProbeModel(source);
  const deckId = resolveCapabilityProbeDeckId(source);
  // Repair round 2: a deck-less agent has nothing legitimate to probe —
  // start/queue nothing (and record no version-global `deck_missing` error).
  if (probeDeckKnownMissing(source, deckId)) return false;
  if (inFlight) {
    if (inFlight.version === version && inFlight.model === model && inFlight.deckId === deckId) {
      // Repair round 4: this in-flight probe IS the recheck, so a queued ORDINARY entry
      // for the same version under a different model is superseded (dropped) — otherwise
      // the chained probe would launch and persist the other profile's model as this
      // profile's recheck evidence. The dropped source is not lost permanently: its next
      // associated read re-evaluates against the settled verdict (checkDue gates it).
      // Repair round 5: a queued FORCED entry is NOT dropped — it is a distinct operator
      // recheck for another profile (e.g. Spark queued behind this Ember probe), and
      // clearing it would finish both route calls without ever probing that model; past
      // exhaustion an ordinary read cannot re-arm it either. Preserved here, it chains
      // on settle via `pend.force`, bypassing checkDue, so each requesting model is
      // probed and each settling caller waits for the chain (settle loops on inFlight).
      if (
        pendingCheck?.version === version &&
        (pendingCheck.model !== model || pendingCheck.deckId !== deckId) &&
        !pendingCheck.force
      )
        pendingCheck = null;
      return true;
    }
    queuePendingCheck(version, model, deckId, true);
    return true;
  }
  startCheck(version, model, deckId);
  return true;
}

/**
 * NOT-1191: the supported operator recheck, wired into the existing per-agent
 * `POST /api/agents/:id/recheck-capacity` route (Agents page → Re-check capacity). It forces
 * a fresh capability probe for the currently reported Muse version launched with THIS agent
 * profile's configured model, bypassing backoff/exhaustion, and settles before returning so
 * the health row the route returns already reflects the new verdict. Returns true when a
 * probe ran to completion here (started, queued behind a competing probe, or the identical
 * probe already in flight — all of which settle here), false only when no version is
 * reported.
 */
export async function forceMuseCapabilityRecheckForAgent(agent: {
  id: string;
  runtime: string;
  deckId?: string | null;
}): Promise<boolean> {
  const version = reportedMuseVersion();
  if (!version) return false;
  const started = recheckMuseCapability(version, undefined, { agentId: agent.id, deckId: agent.deckId });
  if (!started) return false;
  await settleMuseCapabilityCheckForTests();
  return true;
}

/**
 * Dedupe key for the one human action per Muse version *and verdict kind* (NOT-308).
 * Stored as the action's request_id so same-issue races collapse on the existing partial
 * unique index, and so cross-issue lookups (`listHumanActionsByRequestId`) find it.
 *
 * The kind is part of the key because one version can produce both verdicts in sequence:
 * an exhausted `error` escalates as "unverified", and a later safety-net probe of the
 * same version can still return `missing`. Sharing one key would let the still-open
 * "unverified" action swallow the "missing" escalation (wrong text, and dismissing it
 * would record an override for a verdict the operator never saw). The unkinded form is
 * only for reading actions written before the key carried a kind.
 */
export function museCapabilityRequestId(
  version: string,
  kind?: "missing" | "unverified" | "host-sandbox" | "model-access"
): string {
  return kind ? `muse-capability:${kind}:${version}` : `muse-capability:${version}`;
}

/** Which verdict kind a prior escalation action belongs to. Legacy rows (unkinded
 * request_id) are classified by their evidence; a row with no parseable evidence is
 * conservatively treated as the kind being raised (dedupe, never spam). */
function actionKindOf(
  action: HumanAction,
  fallback: "missing" | "unverified" | "host-sandbox" | "model-access"
): "missing" | "unverified" | "host-sandbox" | "model-access" {
  try {
    const evidence = action.evidenceJson
      ? (JSON.parse(action.evidenceJson) as Partial<MuseCapabilityEvidence>)
      : null;
    if (
      evidence?.kind === "missing" ||
      evidence?.kind === "unverified" ||
      evidence?.kind === "host-sandbox" ||
      evidence?.kind === "model-access"
    )
      return evidence.kind;
  } catch {
    // Fall through to the request_id prefix below.
  }
  const prefixed = /^muse-capability:(missing|unverified|host-sandbox|model-access):/.exec(action.requestId ?? "");
  if (prefixed) return prefixed[1] as "missing" | "unverified" | "host-sandbox" | "model-access";
  return fallback;
}

/** The `choice` a resolved escalation action was resolved with, if parseable. The
 * dedicated `muse_capability` resolve path always records `{choice: "acknowledge"}`;
 * abort/close lifecycle resolutions record a `reason` instead and never a choice. */
function resolutionChoiceOf(action: HumanAction): string | null {
  try {
    const resolution = action.resolutionJson ? (JSON.parse(action.resolutionJson) as unknown) : null;
    return resolution && typeof resolution === "object" && "choice" in resolution &&
        typeof (resolution as { choice: unknown }).choice === "string"
      ? (resolution as { choice: string }).choice
      : null;
  } catch {
    return null;
  }
}

export interface MuseCapabilityEvidence {
  kind: "missing" | "unverified" | "host-sandbox" | "model-access";
  version: string;
  from: string | null;
  detail: string;
  durationMs: number | null;
  capability: string;
  /** NOT-1191: the model the probe requested; set for `model-access`, null otherwise/unknown. */
  model?: string | null;
}

function escalationFor(
  checked: CheckedVersion,
  s: PersistedState
): { kind: "missing" | "unverified" | "host-sandbox" | "model-access"; reason: string; question: string } | null {
  const from = s.current?.version === checked.version ? s.current.from : s.confirmedVersion;
  const baseline = s.confirmedVersion ?? "none";
  if (checked.status === "missing" && !s.overriddenVersions.includes(checked.version)) {
    const rollback = from
      ? `, or pin/roll back Muse to ${from} outside Dealer (the next version change is checked automatically)?`
      : `. Pin/roll back Muse outside Dealer to a working build if needed (the next version change is checked automatically)?`;
    return {
      kind: "missing",
      reason:
        `${transition(from, checked.version)}: developer sessions no longer get ${CAPABILITY} ` +
        `(${checked.detail}). Last probe ran ${formatDuration(checked.durationMs)} ` +
        `(probe timeout ${formatDuration(PROBE_TIMEOUT_MS)}). ` +
        `Developer admission is blocked for ${checked.version}; last confirmed baseline is ${baseline}.`,
      question:
        `Muse Code ${checked.version} lost developer ${CAPABILITY}. Acknowledge to admit developers ` +
        `on ${checked.version} anyway${rollback}`,
    };
  }
  // NOT-641: host sandbox start failure — names the host cause and the host fix, never
  // the version-regression text. Acknowledging records an override like `missing` (the
  // operator fixed the host and wants this version admitted).
  if (checked.status === "host-sandbox" && !s.overriddenVersions.includes(checked.version)) {
    return {
      kind: "host-sandbox",
      reason:
        `Muse's shell sandbox failed to start on this host (${checked.detail}). Last probe ran ` +
        `${formatDuration(checked.durationMs)} (probe timeout ${formatDuration(PROBE_TIMEOUT_MS)}). ` +
        `Developer admission is blocked for ${checked.version}; last confirmed baseline is ${baseline}. ` +
        `This is a host problem, not a Muse Code version regression — no pin/roll back will fix it.`,
      question:
        `Muse's sandbox cannot start on this host (${checked.detail}). Allow Muse's sandbox on the ` +
        `host (e.g. an AppArmor profile permitting unprivileged user namespaces), then acknowledge ` +
        `to admit developers on ${checked.version} anyway?`,
    };
  }
  // NOT-1191: the requested model does not exist for this account or is not accessible —
  // raised on the first such verdict (retrying the same unavailable model only burns
  // probes), naming the model and the fix. The prior confirmed build is kept and, with a
  // baseline, admission continues on it; capability on this version was simply not assessed.
  if (checked.status === "model-access") {
    const model = checked.model ?? "the configured model";
    const standing = s.confirmedVersion
      ? `Developer admission continues on the last confirmed baseline ${baseline}; the previously confirmed build is kept.`
      : `Developer admission is blocked (no confirmed baseline yet); the previously confirmed build is kept (none).`;
    return {
      kind: "model-access",
      reason:
        `Muse Code ${checked.version} capability check requested model ${model} but the model could not be used ` +
        `(${checked.detail}). Last probe ran ${formatDuration(checked.durationMs)} ` +
        `(probe timeout ${formatDuration(PROBE_TIMEOUT_MS)}). ` +
        `The model may be unavailable or this account may lack access to it — check the Muse developer ` +
        `profile's model selection and this account's access to ${model}, then re-check that profile ` +
        `(Agents page → Re-check capacity; no restart needed). ${standing} ` +
        `Developer capability on ${checked.version} was not assessed; this is a model availability or access ` +
        `problem, not a Muse Code version regression.`,
      question:
        `Muse Code ${checked.version} could not be checked because requested model ${model} is unavailable ` +
        `or not accessible to this account. Check the Muse developer profile's model selection or this ` +
        `account's access to ${model}, fix it, then re-check that profile on the Agents page ` +
        `(Re-check capacity; no restart needed) — or acknowledge to keep working on the ` +
        `last confirmed baseline?`,
    };
  }
  if (isExhausted(checked) && checked.status === "error") {
    const detail = checked.detail;
    // With a baseline, admission proceeds on it and probing stops; with none (fresh
    // install), admission is blocked and the checks continue at the maximum backoff —
    // the text must say which, never "continues on baseline none".
    const standing = s.confirmedVersion
      ? `Developer admission continues on the last confirmed baseline ${baseline}; ` +
        `no further automatic checks will run for ${checked.version}.`
      : `Developer admission is blocked (no confirmed baseline yet); ` +
        `automatic checks continue at the maximum backoff until a version is confirmed.`;
    return {
      kind: "unverified",
      reason:
        `Could not verify Muse Code developer ${CAPABILITY} for ${checked.version} after ` +
        `${checked.attempts} inconclusive checks (last: ${detail}; last probe ran ` +
        `${formatDuration(checked.durationMs)}, probe timeout ${formatDuration(PROBE_TIMEOUT_MS)}). ` +
        standing,
      question:
        `Muse Code ${checked.version} could not be verified. Acknowledge to dismiss, ` +
        `or investigate the probe failures` +
        (s.confirmedVersion
          ? ` (roll back to ${baseline} outside Dealer if the new build is suspect)?`
          : `?`),
    };
  }
  return null;
}

/**
 * NOT-308: raise the human action for a version the gate cannot clear by itself —
 * exactly one per version and verdict kind, on whichever issue first observes the
 * verdict. Later polls (and other issues' admissions) find the open action and skip
 * creation; a resolved one of the same kind whose resolution chose `acknowledge`
 * means the operator already decided, so the override is recorded (if missing) and
 * nothing is re-raised. An action of the *other*
 * kind neither suppresses this escalation nor counts as a decision on it: dismissing
 * "could not verify" must never read as overriding a later confirmed "missing".
 * Returns the open action, or null when nothing was (re)raised. Never blocks admission
 * itself — the gate reads file state, not this.
 *
 * Repair round 3: only a resolved action whose resolution chose `acknowledge` (the
 * dedicated resolve path's choice) counts as the operator's decision on the verdict.
 * Abort/close resolve every open action on the issue with `{reason:
 * "aborted_by_user" | "closed_by_operator"}` — issue lifecycle, not a capability
 * decision — so such a resolution re-raises a fresh action instead of recording an
 * override that would silently lift the block.
 */
export function ensureMuseCapabilityEscalation(issueId: string): HumanAction | null {
  const s = loadState();
  const checked = s.lastChecked;
  if (!s.current || !checked || checked.version !== s.current.version) return null;
  const escalation = escalationFor(checked, s);
  if (!escalation || checked.status === "capable") return null;
  const detail = checked.detail;
  const requestId = museCapabilityRequestId(checked.version, escalation.kind);
  // Same-kind rows under both the current key and the pre-kind legacy key.
  const seen = new Map<string, HumanAction>();
  for (const key of [requestId, museCapabilityRequestId(checked.version)]) {
    for (const action of listHumanActionsByRequestId("muse_capability", key)) {
      if (!seen.has(action.id)) seen.set(action.id, action);
    }
  }
  const sameKind = [...seen.values()].filter((a) => actionKindOf(a, escalation.kind) === escalation.kind);
  const open = sameKind.find((a) => a.status === "open");
  if (open) return open;
  // Only an explicit `acknowledge` resolution is the operator's decision on this
  // verdict — anything else (abort/close lifecycle reasons, legacy rows with no
  // parseable choice) falls through and re-raises a fresh action below.
  const acknowledged = sameKind.some(
    (a) => a.status === "resolved" && resolutionChoiceOf(a) === "acknowledge"
  );
  if (acknowledged) {
    if (escalation.kind === "missing" || escalation.kind === "host-sandbox") recordMuseCapabilityOverride(checked.version);
    return null;
  }
  return createHumanAction({
    issueId,
    actionType: "muse_capability",
    reason: escalation.reason,
    question: escalation.question,
    evidence: {
      kind: escalation.kind,
      version: checked.version,
      from: s.current.from,
      detail,
      durationMs: checked.durationMs,
      capability: CAPABILITY,
      model: checked.model,
    } satisfies MuseCapabilityEvidence,
    responseOptions: [
      {
        choice: "acknowledge",
        label: `Acknowledge — ${
          escalation.kind === "model-access"
            ? s.confirmedVersion
              ? "keep working on baseline"
              : "check model selection or access"
            : escalation.kind === "unverified"
              ? "keep working on baseline"
              : `admit on ${checked.version}`
        }`,
      },
    ],
    requestId,
  });
}

/** Escalate a safety-net-watched version whose probe just settled badly (best-effort). */
function escalateWatchedVersion(version: string): void {
  const owed = missWatchers.filter((w) => w.version === version);
  missWatchers = missWatchers.filter((w) => w.version !== version);
  for (const w of owed) {
    try {
      ensureMuseCapabilityEscalation(w.issueId);
    } catch (err) {
      console.warn(`[muse-capability] could not escalate ${version} on ${w.issueId}: ${String(err)}`);
    }
  }
}

/**
 * Record the operator's acknowledge/override for a `missing` version (called by the
 * `muse_capability` resolve path). The gate stops blocking that version; later versions
 * are unaffected.
 */
export function recordMuseCapabilityOverride(version: string): void {
  const s = loadState();
  if (s.overriddenVersions.includes(version)) return;
  saveState({ ...s, overriddenVersions: [...s.overriddenVersions, version].slice(-50) });
}

/**
 * Shell-ish tool names in Muse session logs. `bash` is the observed shell tool
 * (fixtures + recorded runs); anything containing `shell` is counted defensively —
 * no known non-shell Muse tool contains it. Unknown future shell names miss the count
 * and cause one extra verification probe, never a missed regression.
 */
const MUSE_SHELL_TOOL_RE = /^(bash|shell)$|^bash[\s_-]|shell/i;

/**
 * Count shell tool calls in a Muse session log. Counts both the normalized
 * `{type:"tool_call", name}` events the spawn writes to logPath and raw
 * `tool:<name>` envelope operations, whichever the file holds. Returns null when
 * the log is unreadable or holds no parseable lines — "unknown", never zero, so an
 * unreadable log alone never fires the safety net.
 */
export function countMuseShellToolCalls(logPath: string): number | null {
  let raw: string;
  try {
    raw = fs.readFileSync(logPath, "utf8");
  } catch {
    return null;
  }
  let parsed = 0;
  let shells = 0;
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let event: unknown;
    try {
      event = JSON.parse(t);
    } catch {
      continue;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) continue;
    parsed += 1;
    const rec = event as Record<string, unknown>;
    if (rec.type === "tool_call" && typeof rec.name === "string" && MUSE_SHELL_TOOL_RE.test(rec.name)) {
      shells += 1;
      continue;
    }
    const operation = (rec.payload as Record<string, unknown> | undefined)?.event as
      | Record<string, unknown>
      | undefined;
    const op = operation?.operation;
    if (typeof op === "string" && op.startsWith("tool:") && MUSE_SHELL_TOOL_RE.test(op.slice("tool:".length))) {
      shells += 1;
    }
  }
  return parsed === 0 ? null : shells;
}

/**
 * NOT-641: extract a host sandbox start failure from probe session log text (the
 * normalized `probe.ndjson` plus the raw stdout envelopes, whichever holds it).
 * Matches bubblewrap/`bwrap` start errors (e.g. AppArmor's unprivileged user-namespace
 * restriction: `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`).
 *
 * The log may be JSON envelopes (raw stdout, tool output double-encoded) or plain
 * text (stderr trailer), so the error itself is matched — stopping at JSON escapes,
 * quotes, or newlines — rather than whole lines. Returns the error text, or null.
 *
 * Deliberately narrow: a bare `Operation not permitted` is a normal sandbox denial
 * (e.g. writing outside the workspace) and never counts — only sandbox-startup
 * signatures (`bwrap:`, `bubblewrap`, `RTM_NEWADDR`) do.
 */
export function extractHostSandboxError(logText: string): string | null {
  const m = /bwrap:[^\n\\"]{0,300}|bubblewrap[^\n\\"]{0,300}|Failed RTM_NEWADDR[^\n\\"]{0,200}/i.exec(logText);
  if (!m) return null;
  const line = m[0].trim();
  return line === "" ? null : line;
}

/**
 * NOT-1191: extract a model availability/access refusal from probe text (the failure
 * message, the normalized `probe.ndjson`, plus the raw stdout envelopes, whichever holds
 * it): Muse reports the requested model as one that "does not exist or you lack access"
 * to. The error itself is matched — stopping at JSON escapes, quotes, or newlines — so
 * plain stderr and JSON-encoded envelopes both work. Returns the error text, or null.
 *
 * Deliberately tied to the access refusal: an unrelated failure that merely mentions a
 * model (a mismatch, a timeout) never matches and stays a plain inconclusive error.
 */
export function extractModelAccessError(logText: string): string | null {
  const m =
    /does not exist or you lack access[^"\n\\]{0,160}|you lack access to (?:the )?model\b[^"\n\\]{0,120}|no access to (?:the )?model[^"\n\\]{0,120}|model[^"\n\\]{0,60}does not exist[^"\n\\]{0,120}/i.exec(
      logText
    );
  if (!m) return null;
  const line = m[0].trim();
  return line === "" ? null : line;
}

export type MuseSafetyNetResult = "probed" | "watching" | "escalated" | "skipped";

/**
 * NOT-308 safety net: a developer session ending with a dirty worktree but zero shell
 * tool calls is exactly what a shell-less build looks like from the outside, so when
 * the running Muse version is not yet the confirmed baseline, verify it immediately —
 * bypassing the error backoff — and escalate a `missing` verdict on this issue.
 * Fire-and-forget (the probe settles in the background and the watcher escalates);
 * never throws and never changes the session outcome.
 */
export function museCapabilitySafetyNetAfterSession(input: {
  issueId: string;
  runtime: string;
  logPath: string;
  dirty: boolean;
  /** NOT-1191: the ended session's agent model (its profile snapshot) — the probe launches
   * with this session's developer model, resolved once via `resolveCapabilityProbeModel`. */
  model?: string | null;
  agentId?: string;
}): MuseSafetyNetResult {
  try {
    if (input.runtime !== "muse_code" || !input.dirty) return "skipped";
    const shells = countMuseShellToolCalls(input.logPath);
    if (shells === null || shells > 0) return "skipped";
    const version = reportedMuseVersion();
    if (!version) return "skipped";
    const s = observe(version);
    if (s.confirmedVersion === version) return "skipped";
    const checked = s.lastChecked;
    if (
      checked &&
      checked.version === version &&
      (checked.status === "missing" || checked.status === "host-sandbox" || checked.status === "model-access")
    ) {
      ensureMuseCapabilityEscalation(input.issueId);
      return "escalated";
    }
    // Repair round 2: a deck-less agent's session triggers no check — probing
    // it could only record a version-global `deck_missing` error.
    const deckId = resolveCapabilityProbeDeckId({ agentId: input.agentId });
    if (input.agentId && !deckId) return "skipped";
    addMissWatcher(version, input.issueId);
    // Repair round 3: queue this session's model source behind the running probe instead
    // of dropping it — it launches next only if still due for that model/version.
    if (inFlight) {
      queuePendingCheck(
        version,
        resolveCapabilityProbeModel({ model: input.model, agentId: input.agentId }),
        deckId,
        false
      );
      return "watching";
    }
    // The suspicion (dirty + shell-less) outranks the error backoff timer: probe now
    // instead of waiting it out. Exhaustion does not stop this — the session is fresh
    // evidence, and a `missing` verdict escalates while an `error` just stays exhausted.
    startCheck(
      version,
      resolveCapabilityProbeModel({ model: input.model, agentId: input.agentId }),
      deckId
    );
    return "probed";
  } catch (err) {
    console.warn(`[muse-capability] safety net skipped: ${String(err)}`);
    return "skipped";
  }
}

/** True while a capability check is running (callers use a short health-cache TTL meanwhile). */
export function museCapabilityCheckInFlight(): boolean {
  return inFlight !== null;
}

/**
 * Changes each time a check settles. A health read that spans a settle must not cache what it
 * read — it may be the "verifying" block the settle just superseded.
 */
export function museCapabilitySettleCount(): number {
  return settledCount;
}

/** Tests: resolve once any in-flight capability check has settled. */
export async function settleMuseCapabilityCheckForTests(): Promise<void> {
  while (inFlight) await inFlight.promise;
}

/** Tests: replace the real `muse` probe. Pass `null` to restore it. */
export function setMuseCapabilityProbeForTests(fn: MuseCapabilityProbe | null): void {
  probeImpl = fn ?? defaultMuseCapabilityProbe;
}

/** Tests: forget in-memory and persisted state; any in-flight probe result is discarded. */
export function resetMuseCapabilityStateForTests(): void {
  generation += 1;
  inFlight = null;
  pendingCheck = null;
  state = null;
  settledHook = () => {};
  missWatchers = [];
  fs.rmSync(statePath(), { force: true });
}

/** Tests: backdate the last check so the error-retry path can be exercised without waiting. */
export function ageMuseCapabilityCheckForTests(ms: number): void {
  const s = loadState();
  if (s.lastChecked) saveState({ ...s, lastChecked: { ...s.lastChecked, checkedAt: s.lastChecked.checkedAt - ms } });
}

/** `git hash-object` of a string — what `probe.sh` writes; not computable without running it. */
function gitBlobSha1(content: string): string {
  return createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");
}

/** What the on-disk `muse` reports now (null when it cannot say). */
function reportedMuseVersion(): string | null {
  try {
    const out = execFileSync(resolveMuseBin(), ["--version"], {
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, ...MUSE_CLI_ENV },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseMuseVersion(out);
  } catch {
    return null;
  }
}

/**
 * One real developer session (same posture and model a developer round uses) in a throwaway
 * git repo. Always a fresh isolated `muse exec` of the on-disk binary — deck-enabled developer
 * turns never use the shared serve host, which may still be the pre-update build — and the
 * binary must still report `version` afterwards, so the verdict is about the build that was
 * probed. Its only path to success is running `sh probe.sh`, which writes a git blob hash of a
 * fresh nonce to result.txt — the model cannot produce that value without a shell call, and the
 * file only exists if the shell could write the workspace.
 *
 * NOT-278: the probe is not a deck session, but the exec lane always carries the
 * selected deck's required server, so the probe binds the checked agent's own
 * deck and preflights it with `get_bound_deck` before spawning — a synthetic id
 * could never pass that identity check. The probe verdict is about the binary's
 * shell/write capability, not about deck reachability: a cheap `/health` check
 * and the preflight run first, and when the deck is down or rejects the probe
 * deck the probe fails closed WITHOUT spending a model session (admission
 * already waits on the deck gate meanwhile; the retry is a cheap health check,
 * not a paid turn). The probe repo lives under the Dealer data dir,
 * never OS temp (the attempt rejects temp dirs) and never the operator home root.
 */
export type MuseCapabilityProbeHooks = {
  timeoutMs?: number;
  /**
   * NOT-1442: the deck the probe session must bind — the checked agent's own
   * `deckId`. `null`/omitted = no deck (`deck_missing`, no model session spent).
   * Tests pass a fixture deck id here instead of stubbing a deck list.
   */
  deckId?: string | null;
  /** Tests: substitute the live `get_bound_deck` preflight (defaults to `verifyWorkerDeckConnection`). */
  verifyDeck?: (args: { deckId: string; worktreePath: string; sessionId: string }) => Promise<
    | { ok: true }
    | { ok: false; kind: "infra_failure" | "deck_unavailable"; reason: string }
  >;
  /**
   * NOT-1191: the exact model to launch with when called directly (the check path passes it
   * as the second argument instead). Still passes through `resolveMuseDeveloperModel`, so
   * null/unsupported falls back to Spark.
   */
  model?: string | null;
  /**
   * NOT-1191: Tests: substitute configured-model resolution for direct calls (ignored when
   * an explicit model is passed). The returned value still passes through
   * `resolveMuseDeveloperModel`, so null/unsupported falls back to Spark. With neither, the
   * Spark fallback is used — a direct call never scans profiles for a "current" one.
   */
  resolveModel?: () => string | null | Promise<string | null>;
  /** Tests: substitute the Agent Deck health gate (defaults to live `checkAgentDeckHealth`). */
  checkDeckHealth?: () => Promise<boolean>;
};

export async function defaultMuseCapabilityProbe(
  version: string,
  probedModelOrOpts?: string | MuseCapabilityProbeHooks | null,
  maybeOpts: MuseCapabilityProbeHooks | string | null | undefined = {}
): Promise<MuseCapabilityProbeResult> {
  const opts: MuseCapabilityProbeHooks =
    probedModelOrOpts && typeof probedModelOrOpts === "object" ? probedModelOrOpts : maybeOpts && typeof maybeOpts === "object" ? maybeOpts : {};
  const explicitModel =
    typeof probedModelOrOpts === "string" || probedModelOrOpts === null
      ? probedModelOrOpts
      : opts.model;
  // NOT-1442: the deck to bind comes from the caller (the checked agent's own
  // deckId), never from Deck's deck list. A bare string third argument is the
  // deckId the check path resolved for this probe.
  const probeDeckId: string | null =
    typeof maybeOpts === "string" ? maybeOpts : (opts.deckId ?? null);
  const [{ runMuseDeveloperSession }, { getAgentDeckMcpUrl, checkAgentDeckHealth }] =
    await Promise.all([
      import("../coordinator/muse-spawn.js"),
      import("./agent-deck.js"),
    ]);
  const { verifyWorkerDeckConnection } = await import("./agent-deck-bind.js");
  const verifyDeck =
    opts.verifyDeck ??
    ((args: { deckId: string; worktreePath: string; sessionId: string }) =>
      verifyWorkerDeckConnection({
        deckId: args.deckId,
        worktreePath: args.worktreePath,
        playbookIds: [],
      }));
  // NOT-1191: the probe is a developer session, so it launches with the model resolved once
  // for this check — passed in by the check path (explicitModel), or by a direct caller via
  // hooks — never re-resolved from a profile here, so the launch can never diverge from the
  // persisted verdict. No explicit model means the Spark fallback.
  const requestedModel =
    explicitModel !== undefined
      ? resolveMuseDeveloperModel(explicitModel)
      : opts.resolveModel
        ? resolveMuseDeveloperModel(await opts.resolveModel())
        : resolveMuseDeveloperModel(null);
  // NOT-1442: the checked agent must have a deck — without one there is nothing
  // legitimate to bind, so fail closed as `deck_missing` before any session (or
  // even a health call) is spent on a paid turn that could only fail on its deck.
  if (!probeDeckId) {
    return {
      status: "error",
      detail: `deck_missing: the Muse agent being checked has no Agent Deck set — capability check for ${version} not run (no model session spent)`,
    };
  }
  // Decouple the paid capability check from deck reachability: when the deck is down, fail
  // closed here — before any child exists — instead of burning a model session that could
  // only fail on its required deck server. The deck gate (`deck_offline`) already blocks
  // admission meanwhile, and the error-retry path re-runs this cheap check, not a turn.
  if (!(await (opts.checkDeckHealth ?? checkAgentDeckHealth)())) {
    return {
      status: "error",
      detail: `Agent Deck is unreachable — capability check for ${version} not run (no model session spent)`,
    };
  }
  const scratchParent = path.join(getDataDir(), ".temporal");
  fs.mkdirSync(scratchParent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratchParent, "muse-capability-"));
  let probeResult: MuseCapabilityProbeResult;
  try {
    probeResult = await (async (): Promise<MuseCapabilityProbeResult> => {
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
    const nonce = randomUUID();
    fs.writeFileSync(
      path.join(dir, "probe.sh"),
      `#!/bin/sh\nprintf '%s' '${nonce}' | git hash-object --stdin > result.txt\n`
    );
    // The probe session binds the checked agent's own deck (NOT-1442): a
    // synthetic id could never pass the production `get_bound_deck` identity
    // check, so it would either burn a paid turn that only fails on its
    // required deck server, or run on an unselected deck. Preflight the bound
    // deck before spawning — a deck that answers but rejects this id fails
    // closed here, with no model session spent.
    const probeSessionId = randomUUID();
    const verified = await verifyDeck({ deckId: probeDeckId, worktreePath: dir, sessionId: probeSessionId });
    if (!verified.ok) {
      return {
        status: "error",
        detail:
          verified.kind === "deck_unavailable"
            ? `Agent Deck is unreachable for deck ${probeDeckId} (${verified.reason}) — capability check for ${version} not run (no model session spent)`
            : `Agent Deck rejected probe deck ${probeDeckId} (${verified.reason}) — capability check for ${version} not run (no model session spent)`,
      };
    }
    const run = await runMuseDeveloperSession({
      sessionId: probeSessionId,
      runtime: "muse_code",
      policy: DEVELOPER_ROLE_CEILING,
      model: requestedModel,
      deckId: probeDeckId,
      jobProfile: "edit",
      agentDeckUrl: `${getAgentDeckMcpUrl().replace(/\/mcp\/?$/, "")}/mcp`,
      maxModelSteps: PROBE_MAX_MODEL_STEPS,
      prompt:
        "Dealer capability check. Using your shell tool, run exactly this command in the current " +
        "directory: sh probe.sh\nDo not create or edit result.txt any other way. When the command " +
        "has finished, reply with the single word DONE.",
      cwd: dir,
      timeoutMs: opts.timeoutMs ?? PROBE_TIMEOUT_MS,
      logPath: path.join(dir, "probe.ndjson"),
    });
    const after = reportedMuseVersion();
    if (after !== version) {
      return {
        status: "error",
        detail: `muse reported ${after ?? "no version"} after probing ${version} (changed during the check)`,
      };
    }
    let written: string | null = null;
    try {
      written = fs.readFileSync(path.join(dir, "result.txt"), "utf8").trim();
    } catch {
      written = null;
    }
    // NOT-641: when the shell did not produce its output, a sandbox start failure in
    // the session logs (bwrap/AppArmor userns) is a host problem, not a version
    // regression — report it as such whatever the exit/failure said. A bare
    // `Operation not permitted` without sandbox-startup context is a normal denial
    // and never takes this path (see extractHostSandboxError).
    //
    // NOT-1191: when Muse refused the requested model ("does not exist or you lack
    // access"), that is a model availability/access problem — report it as such whatever
    // the exit/failure said, never as a shell regression (`missing`).
    const failure = run.muse?.failure;
    const expectedOutput = gitBlobSha1(nonce);
    if (written !== expectedOutput || failure) {
      const logTexts: string[] = [];
      for (const logFile of [run.logPath, run.muse?.rawLogPath]) {
        if (!logFile) continue;
        try {
          logTexts.push(fs.readFileSync(logFile, "utf8"));
        } catch {
          // An unreadable log is not evidence either way — ignore it.
        }
      }
      if (written !== expectedOutput) {
        const sandboxError = logTexts.length > 0 ? extractHostSandboxError(logTexts.join("\n")) : null;
        if (sandboxError) return { status: "host-sandbox", detail: sandboxError };
      }
      if (!run.timedOut) {
        const modelAccessError =
          extractModelAccessError(failure?.message ?? "") ??
          (logTexts.length > 0 ? extractModelAccessError(logTexts.join("\n")) : null);
        if (modelAccessError) return { status: "model-access", detail: modelAccessError };
      }
    }
    // A session that did not complete cleanly is never a verdict, even if the shell ran first.
    if (run.timedOut) return { status: "error", detail: `probe session on ${version} timed out` };
    if (failure) return { status: "error", detail: `probe session failed (${failure.kind}: ${failure.message})` };
    if (run.exitCode !== 0) return { status: "error", detail: `probe session exited ${run.exitCode}` };
    if (written === expectedOutput) return { status: "capable" };
    return {
      status: "missing",
      detail:
        written === null
          ? "probe session completed without running its shell command"
          : "probe session completed but the shell command's output was not produced",
    };
    })();
  } catch (err) {
    probeResult = { status: "error", detail: `probe could not run: ${err instanceof Error ? err.message : String(err)}` };
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return probeResult;
}
