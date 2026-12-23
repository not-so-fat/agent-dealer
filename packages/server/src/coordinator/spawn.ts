// packages/server/src/coordinator/spawn.ts
//
// The per-runtime developer/reviewer attempt spawn seam.
//
// NOT-1315: local worker execution was removed. `realDeveloperSpawn` /
// `realReviewerSpawn` (the production attempt spawns) delegate to the
// Runner-required dispatchers in runner-spawn.ts — attempts are leased
// Runner jobs, never local CLI children, and dispatch fails closed
// (`runner_required`) when the Runner is not enabled. The local spawnWorker
// body survives only as `localReviewerSpawn`, the coordinator-local
// browser-probe tool's spawn (reviewer-browser-probe.ts), which must drive a
// browser against a coordinator-host preview and is not an attempt path.
//
// `DeveloperSpawn`/`ReviewerSpawn` are the injectable seams — production code
// uses `realDeveloperSpawn`/`realReviewerSpawn`, tests inject a fake (or a
// RunnerJobClient double) so no paid CLI is ever spawned in CI.
import fs from "node:fs";
import path from "node:path";
import type { PermissionPolicy, ReasoningEffort, Runtime } from "@agent-dealer/shared";
import { isMetaClaudeCodeSession } from "@agent-dealer/shared";
import { getTemporalLogsDir, getWorkerMcpConfigDir } from "../paths.js";
import { resolveClaudeBin, resolveCodexBin, resolveCursorBin } from "../cli-env.js";
import { spawnCli } from "../runners/spawn-cli.js";
import {
  getDefaultWorkerDeckGrantIssuer,
  type RunnerDeckGrantPayload,
  type ScopedDeckGrant,
  type WorkerDeckGrantIssuer,
} from "../runners/scoped-grant.js";
import { prepareEmberClaudeAttempt, type EmberClaudeAttempt } from "../runners/ember-claude.js";
import { buildReviewerArgs } from "./args.js";
import { assertReviewerReadOnly } from "./permissions.js";
import { assertWorktreeCwd } from "./worktree-cwd-guard.js";
import { extractResultTranscript } from "./usage.js";
import type { MuseSessionSummary } from "./muse-spawn.js";
import { developerSpawnDispatcher, reviewerSpawnDispatcher } from "./runner-spawn.js";

export interface DeveloperSpawnResult {
  exitCode: number;
  transcript: string;
  logPath: string;
  timedOut: boolean;
  /**
   * True when silence triggered timeout handling on any runtime.
   */
  idleTimedOut?: boolean;
  /**
   * NOT-342: true when the Muse child was killed after emitting a terminal event
   * because it did not exit within the grace. Never set with `timedOut`.
   */
  lingeredAfterTerminal?: boolean;
  /**
   * Set only for a `muse_code` session (NOT-181): the parsed outcome the effect needs beyond
   * exit code and transcript — confirmed model, nullable usage, failure kind, `cron_*` activity.
   */
  muse?: MuseSessionSummary;
  /**
   * NOT-1302/NOT-1315: set for every production attempt (leased Runner job). Carries the
   * fenced temporary ref + exact head the coordinator must import/verify before
   * publishing — the worker itself never advances the real branch or a PR.
   * `lost` means the Runner lease was lost (existing Dealer recovery policy
   * decides the retry); `cancelled` means the attempt's abort signal reached
   * the Runner as a cancellation.
   */
  runner?: {
    jobId: string;
    ref: string | null;
    headSha: string | null;
    baseSha: string | null;
    status: import("./runner-spawn.js").RunnerJobStatus;
    nodeId?: string;
    reason?: string | null;
    failure?: Record<string, unknown>;
    lost?: boolean;
    cancelled?: boolean;
  };
}

export interface DeveloperSpawnInput {
  sessionId: string;
  runtime: Runtime;
  policy: PermissionPolicy;
  model: string | null;
  /** Frozen profile reasoning effort (NOT-81); null = runtime default. */
  effort?: ReasoningEffort | null;
  /**
   * NOT-278: frozen profile `deckId` for the Muse exec attempt — `prepareMuseAttempt` headers
   * plus the pre-spawn `verify()`. Other runtimes carry their deck via `mcpConfigPath`/`mcpEnv`
   * and ignore this. Null/absent fails a Muse spawn before any process starts.
   */
  deckId?: string | null;
  /**
   * NOT-305: the worker session's opaque Deck correlation UUID → the Muse exec
   * attempt's `x-agent-deck-correlation-id` observability header. Other runtimes carry
   * it via mcpConfigPath/mcpEnv and ignore this.
   */
  deckCorrelationId?: string | null;
  /**
   * NOT-278: Agent Deck MCP endpoint (ending in `/mcp`) for the Muse exec attempt. Defaults
   * to the configured endpoint; infra callers without a deck session (the capability probe)
   * pass it explicitly so the spawn never needs the database. Other runtimes ignore this.
   */
  agentDeckUrl?: string | null;
  prompt: string;
  cwd: string;
  timeoutMs: number;
  /**
   * Path to the per-attempt Agent Deck MCP config carrying this attempt's minted
   * execution authority (NOT-87/92) — absent when the profile has no deckId. Meaning is
   * runtime-specific: a `--mcp-config` file for claude, a scoped `.cursor/mcp.json`
   * (inside the worktree) for cursor, or a `CODEX_HOME` directory for codex. Never merged
   * with any ambient/user config, so a spawned worker's only route to Agent Deck is this
   * one short-lived, scoped server.
   */
  mcpConfigPath?: string;
  /** Extra process env the spawned CLI needs to resolve mcpConfigPath (codex's bearer-token env var). */
  mcpEnv?: Record<string, string>;
  /**
   * NOT-1338: the attempt's scoped Deck grant (requested by the deck
   * preflight from Deck, or adopted from the Runner). Forwarded to
   * `spawnCli`, which validates and terminally consumes it before any child
   * exists. Absent on infra/test callers that spawn without a deck profile.
   */
  deckGrant?: ScopedDeckGrant;
  /** NOT-1338: typed Runner-issued grant payload, adopted fail-closed at spawn when no grant object was supplied. */
  deckGrantPayload?: RunnerDeckGrantPayload;
  /** NOT-1338: issuer to adopt/request grants through (default: shared production issuer). */
  grantIssuer?: WorkerDeckGrantIssuer;
  /** NOT-1338: when true, an absent grant prevents the spawn entirely (production deck-bound attempts). */
  requireDeckGrant?: boolean;
  /** NOT-1338: approved worker profile the grant must carry (`edit` developer, `readonly` reviewer). */
  deckGrantProfile?: "readonly" | "edit";
  /** When set, write the NDJSON stream here (NOT-109 live strip / activity sampler). */
  logPath?: string;
  /**
   * The attempt's abort signal (NOT-126). Aborting kills the spawned CLI, so an attempt
   * that loses its lease can never leave an agent running in the worktree that the
   * successor attempt is about to reuse.
   */
  signal?: AbortSignal;
  /**
   * Called with a locally spawned CLI's pid once it is running (NOT-124).
   * NOT-1315: production attempts are Runner jobs and never fire this — there
   * is no local pid to record or poll (liveness is the Runner lease). The
   * seam remains for test doubles and the coordinator-local browser probe.
   */
  onSpawn?: (pid: number) => void;
  /**
   * NOT-1302/NOT-1315: remote leased Runner job context (required for
   * production attempts). `role` distinguishes developer / reviewer / operator-round
   * attempts for the per-job profile; `issueId` + `repo` fence the job to the
   * attempt's repo (credentials restricted to it); `baseSha` + `realBranch`
   * carry the temp-ref contract the coordinator verifies on import.
   * `runnerJobId`/`runnerCursor` resume a job a predecessor session submitted
   * (recovery requeue after a restart) instead of submitting a duplicate.
   */
  role?: "developer" | "reviewer" | "operator";
  issueId?: string | null;
  repo?: string | null;
  baseSha?: string | null;
  realBranch?: string | null;
  runnerJobId?: string | null;
  runnerCursor?: number | null;
  /**
   * NOT-1302: predecessor session's transcript file, carried by recovery so a
   * successor session adopting the same Runner job seeds its own log from the
   * durably appended chunks instead of refetching the stream from seq 0.
   */
  runnerPriorLogPath?: string | null;
  /**
   * NOT-1308 repair: recovery-carried evidence that the resumed job was
   * observed queued under its predecessor session (`runner.queued` /
   * `queued_at_runner`). A successor whose first poll is already terminal
   * needs it to emit the replayable `runner.started` transition; absent
   * the carried flag the spawn falls back to the predecessor's durable
   * rows keyed by the job id's attempt segment.
   */
  runnerSawQueued?: boolean | null;
  /**
   * Runner-dispatcher placement (portable attempts): `portable: true` is an
   * explicit opt-in to `host:mac` placement, honored only for a developer
   * coding attempt with a disposable repo workspace (canonical
   * `owner/repo` + exact base SHA) and compatible declared capabilities
   * (`runnerCapabilities`, subset of the read/write capabilities production
   * nodes advertise); unsafe
   * portable inputs are rejected before submission. Absent/false keeps the
   * attempt pinned to `host:vps` (control, queue/stall, reviewer/operator,
   * verification and local-path work). NOT-1401: no node pin is carried —
   * Runner enforces each node's live client/model capabilities (NOT-1400)
   * against the job's `host:mac` label, client and model. See
   * runner-spawn.ts.
   */
  portable?: boolean;
  runnerWorkspace?: "disposable-repo" | "local-path";
  runnerCapabilities?: string[];
}

export function developerSessionLogPath(sessionId: string): string {
  return path.join(getTemporalLogsDir(), `${sessionId}-developer-${Date.now()}.ndjson`);
}

export function reviewerSessionLogPath(sessionId: string): string {
  return path.join(getTemporalLogsDir(), `${sessionId}-reviewer-${Date.now()}.ndjson`);
}

export type DeveloperSpawn = (input: DeveloperSpawnInput) => Promise<DeveloperSpawnResult>;

/** Same shape as a developer spawn — the reviewer session is a one-shot CLI run too. */
export type ReviewerSpawnResult = DeveloperSpawnResult;
export type ReviewerSpawnInput = DeveloperSpawnInput;
export type ReviewerSpawn = (input: ReviewerSpawnInput) => Promise<ReviewerSpawnResult>;

const BIN_FOR: Record<Exclude<Runtime, "muse_code">, () => string> = {
  claude_code: resolveClaudeBin,
  cursor_local: resolveCursorBin,
  codex_local: resolveCodexBin,
};

/**
 * NOT-1315: production developer attempts are leased Runner jobs. The
 * worktree-cwd guard still runs first (NOT-273: never dispatch an attempt
 * outside a managed worktree — the coordinator imports its result there);
 * the dispatcher then fails closed with `runner_required` when the Runner
 * is not enabled, instead of spawning a local CLI.
 */
export const realDeveloperSpawn: DeveloperSpawn = async (input) => {
  assertWorktreeCwd(input.cwd);
  return developerSpawnDispatcher({
    ...input,
    logPath: input.logPath ?? developerSessionLogPath(input.sessionId),
  });
};

/**
 * NOT-1315: production reviewer attempts are leased Runner jobs (readonly
 * per-job profile enforced Runner-side). Same fail-closed dispatch as the
 * developer path.
 */
export const realReviewerSpawn: ReviewerSpawn = async (input) => {
  assertWorktreeCwd(input.cwd);
  return reviewerSpawnDispatcher({
    ...input,
    logPath: input.logPath ?? reviewerSessionLogPath(input.sessionId),
  });
};

/**
 * Coordinator-local reviewer spawn for the browser probe ONLY
 * (reviewer-browser-probe.ts): the probe must run a reviewer CLI on this
 * host against its local preview server, so it is a tool invocation, not a
 * Dealer attempt. Asserts the read-only invariant on the generated args
 * before every spawn — not just in tests — so a future change to
 * `buildReviewerArgs`/`roleCeiling` that loosens a reviewer's tools can
 * never silently reach a live spawn.
 */
export const localReviewerSpawn: ReviewerSpawn = async (input) => {
  // NOT-273: same worktree-cwd guard as the attempt paths — throws before
  // any child process exists.
  assertWorktreeCwd(input.cwd);
  const args = buildReviewerArgs(
    input.runtime,
    input.prompt,
    input.model ?? undefined,
    input.policy,
    input.mcpConfigPath,
    input.effort
  );
  assertReviewerReadOnly(args, { mcpConfigPath: input.mcpConfigPath, mcpEnv: input.mcpEnv });
  const logPath = input.logPath ?? reviewerSessionLogPath(input.sessionId);
  return spawnWorker(input, args, logPath);
};

/** Local probe spawn only (see `localReviewerSpawn`); attempts never reach here. */
async function spawnWorker(
  input: DeveloperSpawnInput,
  args: string[],
  logPath: string
): Promise<DeveloperSpawnResult> {
  const { runtime, sessionId, cwd, prompt, timeoutMs, mcpEnv, signal, onSpawn } = input;
  if (runtime === "muse_code") {
    // buildReviewerArgs already threw for muse_code above; this guards the
    // bin lookup if spawnWorker is ever reused for a developer-shaped input.
    throw new Error("muse_code is not wired through the local probe spawn — its argv lives in coordinator/muse-spawn.ts");
  }
  // NOT-1256: Ember Dev (claude_code + a Meta-served model) — Meta base URL/token, Ember model
  // aliases and a disposable CLAUDE_CONFIG_DIR, scoped to this one child. Prepared before any
  // other attempt state so a missing Meta key fails before anything is created or spawned.
  const ember: EmberClaudeAttempt | undefined = isMetaClaudeCodeSession(runtime, input.model)
    ? prepareEmberClaudeAttempt({ model: input.model })
    : undefined;
  // Cursor's headless interface takes a positional instruction. Keep the full
  // prompt in a private attempt directory outside the checkout and retained logs.
  let attemptDir: string | undefined;
  try {
    attemptDir = runtime === "cursor_local"
      ? fs.mkdtempSync(path.resolve(getWorkerMcpConfigDir(), "cursor-prompt-"))
      : undefined;
    if (attemptDir) {
      const promptPath = path.join(attemptDir, "prompt.txt");
      fs.writeFileSync(promptPath, prompt, { mode: 0o600, flag: "wx" });
      args.push(`Read the complete task prompt from ${JSON.stringify(promptPath)} and follow its instructions.`);
    }
    const { exitCode, transcript, timedOut, idleTimedOut } = await spawnCli(
      sessionId,
      BIN_FOR[runtime](),
      args,
      cwd,
      // NOT-728: the session scratch root as TMPDIR/TMP/TEMP for every worker CLI.
      {
        logPath,
        timeoutMs,
        // The Ember overlay wins over mcpEnv: deck MCP env never carries Anthropic routing.
        env: ember ? { ...mcpEnv, ...ember.env } : mcpEnv,
        // NOT-1338: consumed terminally by spawnCli before the child exists.
        // A Runner payload with no supplied grant object is adopted here
        // (fail-closed); a deck-bound attempt (materialized config present)
        // always requires a grant, as does an explicit requireDeckGrant.
        deckGrant:
          input.deckGrant ??
          (input.deckGrantPayload !== undefined
            ? (input.grantIssuer ?? getDefaultWorkerDeckGrantIssuer()).adopt(input.deckGrantPayload, {
                deckId: input.deckId ?? "",
                workspaceRoot: cwd,
                runtime,
                sessionId,
                profile: input.deckGrantProfile ?? "readonly",
              })
            : undefined),
        requireDeckGrant: input.requireDeckGrant ?? Boolean(input.mcpConfigPath),
        deckGrantExpected: {
          deckId: input.deckId ?? undefined,
          workspaceRoot: cwd,
          profile: input.deckGrantProfile,
        },
        redact: ember?.redact,
        signal,
        onSpawn,
        runtime,
        sessionId,
        stdin: attemptDir ? undefined : prompt,
      }
    );
    return { exitCode, transcript: extractResultTranscript(logPath, runtime, transcript), logPath, timedOut, idleTimedOut };
  } finally {
    if (attemptDir) fs.rmSync(attemptDir, { recursive: true, force: true });
    ember?.cleanup();
  }
}
