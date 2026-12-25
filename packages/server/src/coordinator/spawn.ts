// packages/server/src/coordinator/spawn.ts
//
// The per-runtime developer/reviewer attempt spawn seam.
//
// NOT-1452: `realDeveloperSpawn` / `realReviewerSpawn` (the production
// attempt spawns) delegate to the dispatchers in runner-spawn.ts — with a
// Runner configured (`AGENT_DEALER_RUNNER_ENABLED=1`) attempts are leased
// Runner jobs; with none configured they run on Dealer's own host through
// `localAttemptSpawn` below. The local spawnWorker body also serves the
// coordinator-local browser-probe tool's spawn (reviewer-browser-probe.ts),
// which must drive a browser against a coordinator-host preview and is not
// an attempt path.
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
import { prepareEmberClaudeAttempt, type EmberClaudeAttempt } from "../runners/ember-claude.js";
import { buildDeveloperArgs, buildReviewerArgs } from "./args.js";
import { assertReviewerReadOnly } from "./permissions.js";
import { assertWorktreeCwd } from "./worktree-cwd-guard.js";
import { extractResultTranscript } from "./usage.js";
import { runMuseDeveloperSession, type MuseSessionSummary } from "./muse-spawn.js";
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
   * NOT-1302: set for a leased Runner job (and for a standalone local
   * attempt that published its fenced temp ref). Carries the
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
    /**
     * Runner queued the job because its client is usage-capped on every
     * node. Dealer cancelled the never-started job; the effect turns this
     * into its `usage_capped` outcome (NOT-1257 fallback or visible park).
     */
    usageCapped?: import("./runner-spawn.js").RunnerReportedUsageCap;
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
   * Path to the per-attempt Agent Deck MCP config binding this attempt's deck by
   * header — absent when the profile has no deckId. Meaning is
   * runtime-specific: a `--mcp-config` file for claude, a scoped `.cursor/mcp.json`
   * (inside the worktree) for cursor, or a `CODEX_HOME` directory for codex. Never merged
   * with any ambient/user config, so a spawned worker's only route to Agent Deck is this
   * one short-lived, scoped server.
   */
  mcpConfigPath?: string;
  /** Extra process env the spawned CLI needs to resolve mcpConfigPath (codex's bearer-token env var). */
  mcpEnv?: Record<string, string>;
  /** The per-job profile: `edit` for developer/operator, `readonly` for reviewer. */
  jobProfile?: "readonly" | "edit";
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
   * NOT-1315: remote attempts are Runner jobs and never fire this — there
   * is no local pid to record or poll (liveness is the Runner lease). The
   * seam remains for test doubles, the coordinator-local browser probe, and
   * standalone local attempts.
   */
  onSpawn?: (pid: number) => void;
  /**
   * NOT-1302: job context for the Runner/standalone dispatchers (required
   * for production attempts). `role` distinguishes developer / reviewer / operator-round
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
 * NOT-1452: production developer attempts dispatch through
 * runner-spawn.ts — a leased Runner job when a Runner is configured, a
 * local attempt on this host when none is. The worktree-cwd guard still
 * runs first (NOT-273: never dispatch an attempt outside a managed
 * worktree — the coordinator imports its result there).
 */
export const realDeveloperSpawn: DeveloperSpawn = async (input) => {
  assertWorktreeCwd(input.cwd);
  return developerSpawnDispatcher({
    ...input,
    logPath: input.logPath ?? developerSessionLogPath(input.sessionId),
  });
};

/**
 * NOT-1452: production reviewer attempts dispatch the same way as
 * developer attempts (a leased Runner job, or a local attempt on this
 * host when no Runner is configured).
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

/**
 * NOT-1452: the standalone local attempt lane — runs one developer /
 * reviewer / operator attempt CLI on this host in the coordinator
 * worktree, with the same per-runtime argv, Ember overlay, cursor prompt
 * file and MCP config the attempt path always used. The runner-spawn
 * standalone dispatcher drives it; the browser probe keeps its own
 * reviewer-only lane above.
 */
export async function localAttemptSpawn(input: DeveloperSpawnInput): Promise<DeveloperSpawnResult> {
  assertWorktreeCwd(input.cwd);
  const role = input.role ?? "developer";
  const logPath =
    input.logPath ??
    (role === "reviewer" ? reviewerSessionLogPath(input.sessionId) : developerSessionLogPath(input.sessionId));
  if (input.runtime === "muse_code") {
    return runMuseDeveloperSession({ ...input, logPath });
  }
  const args =
    role === "reviewer"
      ? buildReviewerArgs(input.runtime, input.prompt, input.model ?? undefined, input.policy, input.mcpConfigPath, input.effort)
      : buildDeveloperArgs(input.runtime, input.prompt, input.model ?? undefined, input.policy, input.mcpConfigPath, input.effort);
  if (role === "reviewer") {
    assertReviewerReadOnly(args, { mcpConfigPath: input.mcpConfigPath, mcpEnv: input.mcpEnv });
  }
  return spawnWorker(input, args, logPath);
}

/** Local probe spawn only (see `localReviewerSpawn`); attempts never reach here directly. */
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
