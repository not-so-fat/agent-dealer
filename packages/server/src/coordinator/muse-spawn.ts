// packages/server/src/coordinator/muse-spawn.ts
//
// NOT-278: the native Muse Code developer spawn. Every deck-enabled Muse developer turn runs the
// isolated `muse exec` lane: one exact, fail-closed per-attempt home built by
// `prepareMuseAttempt` (runners/muse-config.ts) — settings.json with exactly one required
// `agent-deck` server (deck/workspace headers), filtered env, stdin-only API key — verified
// immediately before spawn and removed afterwards on every outcome.
//
// The shared Muse serve host cannot carry per-session MCP configuration or deck/workspace
// headers (`session/start` accepts only command, workspace, model, and approval mode), so the
// serve lane is never used here. Fresh 5H/1W observation from the serve host is deliberately
// suspended while deck-enabled work is forced to exec; capacity stays honest N/A/stale with
// last-good rows preserved. Per-session Agent Deck support in the serve protocol is a non-goal.
//
// Muse cannot disable `cron_*` (NOT-177). The tool activity is checked here after the fact and
// surfaced as `cronCalls`; the effect turns that into a `muse_cron_used` escalation. It detects,
// it does not prevent.
import fs from "node:fs";
import path from "node:path";
import {
  MUSE_CODE_CONTRIBUTOR_MODEL,
  MUSE_CODE_DEVELOPER_MODELS,
  isMuseCodeDeveloperModel,
} from "@agent-dealer/shared";
import { resolveMuseAuthFile, resolveMuseBin } from "../cli-env.js";
import { getAgentDeckMcpUrl } from "../adapters/agent-deck.js";
import { assertDeckEndpointAllowedForTests } from "../test-support/deck-isolation.js";
import { getWorkerMcpConfigDir } from "../paths.js";
import {
  prepareMuseAttempt,
  type MuseAttempt,
  type MuseCredential,
} from "../runners/muse-config.js";
import {
  parseMuseRun,
  createMusePrimaryTerminalMatcher,
  type MuseFailure,
  type MuseUsage,
} from "../runners/muse-code-jsonl.js";
import { spawnCli } from "../runners/spawn-cli.js";
import {
  getDefaultWorkerDeckGrantIssuer,
  isDeckJobGrantStorageError,
  type ScopedDeckGrant,
} from "../runners/scoped-grant.js";
import { DeckJobGrantError } from "../adapters/agent-deck-grant.js";
import { museIdleTimeoutMs, museTerminalGraceMs } from "./session-timeouts.js";
import type { DeveloperSpawnInput, DeveloperSpawnResult } from "./spawn.js";

/**
 * Step cap when the profile sets no `maxTurns`. High on purpose (the PoC's value): the developer
 * wall-clock timeout is the real limit, the cap only stops a runaway loop.
 */
export const DEFAULT_MUSE_MAX_MODEL_STEPS = 300;

/** Muse cannot disable these; any call in a session's tool activity fails it as `muse_cron_used`. */
const CRON_TOOL_RE = /^cron_(create|list|delete)$/;

const STDERR_MARKER = "\n--- stderr ---\n";

export interface MuseSessionSummary {
  /** Caller-chosen id passed as `--session-id`; names the on-disk session log. */
  museSessionId: string;
  /** NOT-919: the profile's selection, passed as `--model` (Spark or Ember). Never proof it ran. */
  requestedModel: string;
  /** The model the server confirmed, not the one requested; null when it never did. */
  confirmedModel: string | null;
  usage: MuseUsage;
  /** Non-null means the session is not a success whatever the exit code said. */
  failure: MuseFailure | null;
  /** `cron_*` tool names seen in the session's tool activity, in order. */
  cronCalls: string[];
  /** More than one run on stdout means something (e.g. a cron job) started a run in this process. */
  runCount: number;
  /** Where the untouched stdout was archived; null when the archive could not be written. */
  rawLogPath: string | null;
  /**
   * NOT-307: stall evidence, recorded for every Muse session (timed out or not).
   * `firstOutputMs` is spawn → first stdout bytes (null when the child never wrote);
   * `lastActivityAt` the last observed progress (stdout bytes or session-log growth);
   * `idleTimedOut` is true only when the idle watchdog (not the wall clock) killed it.
   * `lingeredAfterTerminal` is true when the child was killed after its terminal
   * event because it did not exit within the grace (NOT-342).
   */
  firstOutputMs: number | null;
  lastActivityAt: string | null;
  idleTimedOut: boolean;
  lingeredAfterTerminal: boolean;
  /** Tool intents seen on stdout, in stream order. */
  toolCallCount: number;
  /** Name of the last tool intent in stream order; null when none was seen. */
  lastToolName: string | null;
}

/**
 * NOT-307/NOT-342: stall-evidence fields persisted to
 * `worker_sessions.metadata_json` for every Muse session. Exactly these keys —
 * the failure classifier reads `idleTimedOut`/`lastToolName` back out of them;
 * `lingeredAfterTerminal` records a post-terminal grace kill (not a timeout).
 */
export type MuseStallMetadata = {
  lastActivityAt: string | null;
  toolCallCount: number;
  lastToolName: string | null;
  firstOutputMs: number | null;
  idleTimedOut: boolean;
  lingeredAfterTerminal: boolean;
};

export function museStallMetadata(summary: Pick<
  MuseSessionSummary,
  "lastActivityAt" | "toolCallCount" | "lastToolName" | "firstOutputMs" | "idleTimedOut" | "lingeredAfterTerminal"
>): MuseStallMetadata {
  return {
    lastActivityAt: summary.lastActivityAt,
    toolCallCount: summary.toolCallCount,
    lastToolName: summary.lastToolName,
    firstOutputMs: summary.firstOutputMs,
    idleTimedOut: summary.idleTimedOut,
    lingeredAfterTerminal: summary.lingeredAfterTerminal,
  };
}

/** `sessions/YYYY/MM/DD/<session-id>/session.jsonl` under the attempt's data dir, if present. */
function readSessionLog(dataDir: string, museSessionId: string): string | undefined {
  const found = findSessionLogPath(path.join(dataDir, "muse", "sessions"), museSessionId, 0);
  if (!found) return undefined;
  try {
    return fs.readFileSync(found, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * NOT-307: mtime (epoch ms) of the live `session.jsonl` for one attempt's session id,
 * or null when it cannot be found or statted. The idle watchdog polls this as its
 * second progress source: Muse appends model-stream rows to the session log as work
 * proceeds, so growth here counts as progress even across a long stdout silence
 * (e.g. a big tool call whose output arrives only at the end). The found path is
 * resolved on every call — the file appears only after the child starts — and any
 * filesystem error reads as "unknown", never as progress and never as a throw.
 */
export function sessionLogActivityMs(dataDir: string, museSessionId: string): number | null {
  try {
    const found = findSessionLogPath(path.join(dataDir, "muse", "sessions"), museSessionId, 0);
    if (!found) return null;
    return fs.statSync(found).mtimeMs;
  } catch {
    return null;
  }
}

function findSessionLogPath(dir: string, museSessionId: string, depth: number): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const child = path.join(dir, e.name);
    if (e.name === museSessionId) {
      const candidate = path.join(child, "session.jsonl");
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        return null;
      }
      return null;
    }
    if (depth < 4) {
      const found = findSessionLogPath(child, museSessionId, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/**
 * NOT-307: whole minutes of silence ending now, for the idle-kill reason text.
 * Prefers the measured last-activity time; falls back to the configured bound when
 * no activity was ever observed (a child silent since spawn is killed after exactly
 * the bound). Null when the watchdog is disabled — there is no idle kill to explain.
 */
export function museIdleMinutes(opts: {
  lastActivityAt: string | null;
  idleTimeoutMs: number | undefined;
  nowMs?: number;
}): number | null {
  const now = opts.nowMs ?? Date.now();
  if (opts.lastActivityAt) {
    const at = Date.parse(opts.lastActivityAt);
    if (Number.isFinite(at)) return Math.max(1, Math.round((now - at) / 60_000));
  }
  if (opts.idleTimeoutMs !== undefined) return Math.max(1, Math.round(opts.idleTimeoutMs / 60_000));
  return null;
}

/**
 * NOT-278: the attempt's credential. A saved login is linked, never read or copied; otherwise
 * the API key travels on stdin only (`--api-key-stdin`, written once by the launcher and never
 * logged). Missing credentials fail before spawn — nothing is written and no process starts.
 */
function resolveMuseCredential(): MuseCredential {
  const authFile = resolveMuseAuthFile();
  try {
    if (fs.existsSync(authFile)) return { kind: "auth-file", path: authFile };
  } catch {
    // An unreadable auth path is the same as a missing one: fall through to the API key.
  }
  const apiKey = process.env.META_API_KEY;
  if (apiKey !== undefined && apiKey.trim() !== "") return { kind: "api-key", apiKey };
  throw new Error("Muse Code auth required: run `muse login` or set META_API_KEY");
}

function splitSpawnLog(raw: string): { stdout: string; stderr: string } {
  const idx = raw.indexOf(STDERR_MARKER);
  return idx < 0
    ? { stdout: raw, stderr: "" }
    : { stdout: raw.slice(0, idx), stderr: raw.slice(idx + STDERR_MARKER.length) };
}

/**
 * NOT-307: writes the normalized session log every reader knows — one JSON event
 * per line (each carrying its ISO `ts`; `tool_call` events their `durationMs`
 * when a matching result was timed), plus the stderr trailer when non-blank.
 * Extracted pure so tests assert the exact bytes on disk.
 */
export function writeMuseNormalizedLog(
  logPath: string,
  events: Array<Record<string, unknown>>,
  stderr: string
): void {
  fs.writeFileSync(
    logPath,
    `${events.map((e) => JSON.stringify(e)).join("\n")}\n${stderr.trim() ? `${STDERR_MARKER}${stderr}` : ""}`
  );
}

/**
 * NOT-270: reuse real Dealer Muse work as the observation opportunity. After
 * a genuine Muse session ends, kick one bounded, best-effort refresh
 * through the server-owned serve host — the proven safe point for the final
 * `usage/read`. This deliberately bypasses the GET-route throttle
 * (`maybeRefreshMuseCapacityFromHost` shares it): the final read at the
 * safe point is contractual, not opportunistic — a recent Agents-page poll
 * must never skip it. This creates no model turn of its own (the capacity
 * client only ever sends the read-only handshake/`usage/read` allowlist)
 * and never affects the session result. Exec-lane turns leave the host
 * unobserved by construction (the NOT-269 structural precondition), so the
 * read stays honest N/A with last-good rows preserved.
 */
function refreshMuseCapacityAfterSession(): void {
  void (async () => {
    try {
      const [{ configuredCapacityRuntimes }, { refreshMuseCapacityFromHost }] =
        await Promise.all([import("../capacity/service.js"), import("../capacity/muse-host.js")]);
      if (!configuredCapacityRuntimes().includes("muse_code")) return;
      await refreshMuseCapacityFromHost();
    } catch {
      // Best-effort: capacity must never break or delay a session result.
    }
  })();
}

/**
 * NOT-278: run the deck-enabled developer turn as one isolated `muse exec` attempt. Fails before
 * spawn without a frozen profile deck (the effect already maps that to `deck_failure`; this is
 * the defense in depth that keeps a deckless launch from ever reaching a child process).
 *
 * The attempt is built with `prepareMuseAttempt({ role: "developer", ... })` on a Dealer-owned
 * base directory outside the worktree and outside OS temp (the worker MCP config root), with
 * `agentDeck.url` set to the configured Agent Deck MCP endpoint ending in `/mcp` (overridable
 * for deckless infra callers), `deckId` to the frozen profile value, and `workspace` to the
 * real worktree path. Immediately before spawn the exact cwd/argv/env/stdin about to be
 * launched is verified; the child receives exactly
 * `attempt.env` (no `process.env` merge) and `attempt.stdin`, so ambient `META_API_KEY`,
 * `MUSE_*`, `CODEX_HOME`, and unrelated variables can never reach it.
 *
 * Settings, data, and the auth link are removed in `finally` on success, Muse failure,
 * timeout, abort, and spawn error — operator credentials are never touched.
 */
export async function runMuseDeveloperSession(
  input: DeveloperSpawnInput & {
    logPath: string;
    maxModelSteps?: number;
  }
): Promise<DeveloperSpawnResult> {
  const deckId = typeof input.deckId === "string" && input.deckId.trim() !== "" ? input.deckId : null;
  if (!deckId) {
    throw new Error("Muse developer session requires a frozen profile deckId — workers never start without one");
  }
  // NOT-919: the frozen profile selection (Spark when unset). Anything outside the developer
  // list is refused here, before any attempt dir or process exists; prepareMuseAttempt and the
  // argv guard re-check the same selection.
  const model = input.model ?? MUSE_CODE_CONTRIBUTOR_MODEL;
  if (!isMuseCodeDeveloperModel(model)) {
    throw new Error(
      `Unsupported Muse Code developer model "${model}": choose one of ${MUSE_CODE_DEVELOPER_MODELS.join(", ")}`
    );
  }
  const mcpUrl =
    typeof input.agentDeckUrl === "string" && input.agentDeckUrl.trim() !== ""
      ? input.agentDeckUrl
      : `${getAgentDeckMcpUrl().replace(/\/mcp\/?$/, "")}/mcp`;
  assertDeckEndpointAllowedForTests(mcpUrl, "Muse agentDeck URL");

  // NOT-1338: a Muse attempt always spawns under a scoped Deck grant — the
  // caller-supplied (preflight) grant, a Runner payload adopted fail-closed,
  // or (infra/test callers only, when a grant is not required) one requested
  // locally from Deck. When the caller requires a grant and none can be
  // resolved, the spawn is prevented *here*, before any settings are written:
  // the attempt can never fall back to bare deck headers. The resolved grant
  // is validated before its token is written into the settings headers.
  const grantProfile = input.deckGrantProfile ?? "edit";
  const grantIssuer = input.grantIssuer ?? getDefaultWorkerDeckGrantIssuer();
  let issuedLocally = false;
  const deckGrant: ScopedDeckGrant =
    input.deckGrant ??
    (input.deckGrantPayload !== undefined
      ? grantIssuer.adopt(input.deckGrantPayload, {
          deckId,
          workspaceRoot: input.cwd,
          runtime: "muse_code",
          sessionId: input.sessionId,
          profile: grantProfile,
        })
      : input.requireDeckGrant
        ? (() => {
            throw new DeckJobGrantError(
              "deck_job_grant_missing",
              "deck_job_grant_missing: a scoped deck grant is required before Muse spawn",
            );
          })()
        : await grantIssuer.issueLocal({
            deckId,
            workspaceRoot: input.cwd,
            runtime: "muse_code",
            sessionId: input.sessionId,
            profile: grantProfile,
          }));
  if (!input.deckGrant && input.deckGrantPayload === undefined && !input.requireDeckGrant) issuedLocally = true;
  deckGrant.assertUsable({
    deckId,
    workspaceRoot: input.cwd,
    runtime: "muse_code",
    sessionId: input.sessionId,
    profile: grantProfile,
  });
  // NOT-1338: a grant issued *here* is owned here — revoke it on every exit
  // path (success, spawn failure after consumption, prepare failure), in
  // whatever state consumption left it, exactly once. Caller-supplied
  // grants stay the caller's to release. Authority failure resolves
  // durable-pending (row persisted before the authority call); a storage
  // failure means no pending row exists and is logged with the grant id so
  // the still-live bearer stays operator-actionable, never misreported as
  // pending durable retry. The caught error is returned for the success
  // path to throw; failure paths log it and rethrow their own error.
  let localGrantRevokeAttempted = false;
  const revokeLocalGrant = async (): Promise<Error | null> => {
    if (!issuedLocally || localGrantRevokeAttempted) return null;
    localGrantRevokeAttempted = true;
    try {
      const result = await deckGrant.revoke();
      if (result.status === "pending") {
        console.error(
          `[muse-spawn] locally issued grant authority revocation pending durable retry (grant ${result.grantId})`,
        );
      }
      return null;
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      if (isDeckJobGrantStorageError(err)) {
        console.error(
          `[muse-spawn] locally issued grant revocation storage failure — no durable pending row persisted; grant ${deckGrant.id} remains live at Deck until expiry and must be revoked by id: ${e.message}`,
        );
      } else {
        console.error(
          `[muse-spawn] locally issued grant revocation failed (grant ${deckGrant.id}): ${e.message}`,
        );
      }
      return e;
    }
  };

  // prepareMuseAttempt validates everything (role controls, deck identity, credential shape,
  // unsafe paths) and writes the per-attempt dir; it removes its own dir when setup fails.
  let attempt: MuseAttempt;
  try {
    attempt = prepareMuseAttempt({
      role: "developer",
      worktreePath: input.cwd,
      baseDir: getWorkerMcpConfigDir(),
      // NOT-305: opaque per-session correlation UUID — observability metadata, not authority.
      // NOT-1338: the attempt's scoped grant token rides the settings headers
      // (approved worker binding). Every deck-bound Muse attempt carries one —
      // a grantless attempt was refused above, never written bare.
      agentDeck: {
        url: mcpUrl,
        deckId,
        workspace: input.cwd,
        correlationId: input.deckCorrelationId ?? null,
        grantToken: deckGrant.token,
      },
      credential: resolveMuseCredential(),
      sessionId: input.sessionId,
      prompt: input.prompt,
      maxModelSteps: input.maxModelSteps ?? DEFAULT_MUSE_MAX_MODEL_STEPS,
      model,
    });
  } catch (err) {
    // NOT-1338: a locally issued grant that never reached a spawn is revoked
    // here instead of leaking a live bearer; caller-supplied grants stay
    // the caller's to release. A cleanup storage failure (no durable
    // pending row) must not hide behind the prepare error: surface both.
    const cleanupError = await revokeLocalGrant();
    if (cleanupError) {
      throw new AggregateError(
        [err, cleanupError],
        `Muse attempt preparation failed (${err instanceof Error ? err.message : String(err)}) and locally issued grant ${deckGrant.id} revocation also failed with no durable pending row persisted — grant remains live at Deck until expiry, revoke by id: ${cleanupError.message}`,
      );
    }
    throw err;
  }
  const { logPath } = input;

  let spawned: {
    exitCode: number;
    transcript: string;
    timedOut: boolean;
    idleTimedOut: boolean;
    lingeredAfterTerminal: boolean;
    firstOutputMs: number | null;
    lastActivityAt: string | null;
  };
  let sessionLog: string | undefined;
  // NOT-307: Dealer-observed arrival epoch ms parallel to the transcript's lines —
  // the stream's own `recorded_at` is batch-stamped, so per-event `ts` is stamped
  // here instead. Only the Muse lane collects these; other runtimes pass nothing.
  const lineTs: Array<number | null> = [];
  // NOT-307: silence bound for this session. Undefined disables the watchdog
  // (`MUSE_IDLE_TIMEOUT_MS=0`); only the Muse lane opts in.
  const idleTimeoutMs = museIdleTimeoutMs();
  // NOT-342: post-terminal linger bound. Undefined disables (`MUSE_TERMINAL_GRACE_MS=0`).
  // Stateful: only the primary run's terminal arms the grace (cron terminals must not).
  const terminalGraceMs = museTerminalGraceMs();
  const primaryTerminal = createMusePrimaryTerminalMatcher();
  try {
    // The exact launch about to happen — a tampered settings file or a differing
    // cwd/argv/env/stdin fails here, before any process exists.
    attempt.verify({ cwd: attempt.cwd, argv: [...attempt.argv], env: { ...attempt.env }, stdin: attempt.stdin });
    spawned = await spawnCli(input.sessionId, resolveMuseBin(), [...attempt.argv], attempt.cwd, {
      logPath,
      timeoutMs: input.timeoutMs,
      env: { ...attempt.env },
      exactEnv: true,
      // NOT-1338: consumed terminally by spawnCli before the child exists.
      // requireDeckGrant is always set: the resolved grant above is the only
      // authority under which this child may exist.
      deckGrant,
      requireDeckGrant: true,
      deckGrantExpected: { deckId, workspaceRoot: input.cwd, profile: grantProfile },
      // NOT-728: the session scratch root as TMPDIR/TMP/TEMP on top of the approved
      // attempt.env (verify() above already pinned the approved env; the child gains
      // only these three vars, so no ambient credential can leak through them).
      sessionId: input.sessionId,
      runtime: "muse_code",
      stdin: attempt.stdin,
      signal: input.signal,
      onSpawn: input.onSpawn,
      idleTimeoutMs,
      // The session log appears only after the child starts; a missing file reads as
      // unknown and never postpones the kill on its own — stdout bytes still count.
      progressSource: () => sessionLogActivityMs(attempt.env.XDG_DATA_HOME, input.sessionId),
      onStdoutLine: (_line, atMs) => {
        lineTs.push(atMs);
      },
      terminalGrace:
        terminalGraceMs !== undefined
          ? { isTerminalLine: primaryTerminal.isTerminalLine, graceMs: terminalGraceMs }
          : undefined,
    });
    sessionLog = readSessionLog(attempt.env.XDG_DATA_HOME, input.sessionId);
  } catch (err) {
    // NOT-1338: a locally issued grant is revoked here whatever state the
    // failed spawn left it in — spawnCli may already have consumed it
    // terminally (in-memory only), so an active-only check would leak the
    // Deck-side bearer until expiry. Caller-supplied grants are untouched:
    // they stay the caller's to release. A cleanup storage failure must
    // surface alongside the spawn failure, not hide behind it.
    const cleanupError = await revokeLocalGrant();
    if (cleanupError) {
      throw new AggregateError(
        [err, cleanupError],
        `Muse spawn failed (${err instanceof Error ? err.message : String(err)}) and locally issued grant ${deckGrant.id} revocation also failed with no durable pending row persisted — grant remains live at Deck until expiry, revoke by id: ${cleanupError.message}`,
      );
    }
    throw err;
  } finally {
    attempt.cleanup();
  }

  // NOT-1338: every post-spawn step below (raw-log read, parse, normalized
  // log write) runs under locally issued grant ownership. A throw here must
  // revoke the grant — exactly once, as in the spawn branch — instead of
  // discarding a still-live bearer when the attempt config is already gone.
  try {
    const rawLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : spawned.transcript;
    // Only remap a linger kill to exit 0 when the primary run's terminal was actually
    // seen — a spurious linger (e.g. armed on a secondary run) must keep the real
    // signal exit so parseMuseRun does not invent a clean "exited 0 without terminal".
    const lingerAsCleanExit = spawned.lingeredAfterTerminal && primaryTerminal.sawPrimaryTerminal();
    const parseExit = spawned.timedOut ? null : lingerAsCleanExit ? 0 : spawned.exitCode;
    const { stdout, stderr } = splitSpawnLog(rawLog);
    const run = parseMuseRun({
      stdout,
      stderr,
      exitCode: parseExit,
      sessionLog,
      expectedModel: model,
      lineTs,
      // Log-write time: every normalized event below carries a `ts`, stream-derived
      // where the arrival was observed, this fallback everywhere else.
      now: new Date().toISOString(),
    });
    const cronCalls = run.tools.map((t) => t.name).filter((n): n is string => n !== null && CRON_TOOL_RE.test(n));

    const summary: MuseSessionSummary = {
      museSessionId: input.sessionId,
      requestedModel: model,
      confirmedModel: run.confirmedModel,
      usage: run.usage,
      failure: run.failure,
      cronCalls,
      runCount: run.runCount,
      rawLogPath: null,
      firstOutputMs: spawned.firstOutputMs,
      lastActivityAt: spawned.lastActivityAt,
      idleTimedOut: spawned.idleTimedOut,
      lingeredAfterTerminal: spawned.lingeredAfterTerminal,
      toolCallCount: run.tools.length,
      lastToolName: run.tools.length > 0 ? (run.tools[run.tools.length - 1].name ?? null) : null,
    };

    // The raw envelopes stay as evidence; the log path every reader knows becomes the normalized stream.
    const rawLogPath = `${logPath.replace(/\.ndjson$/, "")}.muse-raw.jsonl`;
    try {
      fs.writeFileSync(rawLogPath, rawLog);
      summary.rawLogPath = rawLogPath;
    } catch {
      // evidence copy is best-effort; the normalized log below still carries the outcome
    }
    const events = run.events.map((e) =>
      e.type === "result" ? { ...e, muse: { ...summary, usage: run.usage } } : e
    );
    writeMuseNormalizedLog(logPath, events, stderr);

    // The real session above is the observation opportunity: kick the
    // best-effort capacity refresh (no synthetic turn, never throws, never
    // blocks this result).
    refreshMuseCapacityAfterSession();

    // NOT-1338: the locally issued grant (consumed by spawnCli above) is
    // revoked now that the child is done — consumption alone left the bearer
    // live at Deck. A storage failure here throws instead of returning a
    // clean result over a still-live bearer (already logged with the grant id).
    const localRevokeError = await revokeLocalGrant();
    if (localRevokeError) throw localRevokeError;

    const reportedExit = lingerAsCleanExit ? 0 : spawned.exitCode;
    return {
      // A failed session must not read as success just because Muse exited 0 (wrong model, no terminal event).
      // A linger kill after a terminal event is not a timeout: classify via parseMuseRun (failed
      // keeps its reason; completed is a normal completion) and report exit 0 unless the run failed.
      exitCode: run.failure && reportedExit === 0 ? 1 : reportedExit,
      transcript: run.finalText ?? "",
      logPath,
      timedOut: spawned.timedOut,
      // NOT-307: an idle kill reads as a timeout downstream (same salvage, same
      // infra-retry budget) with the idle flag distinguishing the cause.
      idleTimedOut: spawned.idleTimedOut,
      lingeredAfterTerminal: spawned.lingeredAfterTerminal,
      muse: summary,
    };
  } catch (err) {
    // revokeLocalGrant is exactly-once: on the success-path storage failure
    // this is a no-op and the original error rethrows unchanged.
    const cleanupError = await revokeLocalGrant();
    if (cleanupError) {
      throw new AggregateError(
        [err, cleanupError],
        `Muse post-processing failed (${err instanceof Error ? err.message : String(err)}) and locally issued grant ${deckGrant.id} revocation also failed with no durable pending row persisted — grant remains live at Deck until expiry, revoke by id: ${cleanupError.message}`,
      );
    }
    throw err;
  }
}
