import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import type { AgentHealthIssue, AgentProfile, AgentWithHealth, Runtime } from "@agent-dealer/shared";
import {
  CODEX_AUTH_REMEDIATION,
  MUSE_AUTH_REMEDIATION,
  isMetaClaudeCodeSession,
  cursorAuthIssueFromOutput,
  resolveProfileModel,
  runtimeAuthIssueFromOutput,
} from "@agent-dealer/shared";
import {
  claudeBinExists,
  cursorBinExists,
  resolveClaudeBin,
  cursorInvokeArgs,
  resolveCursorBin,
  resolveCodexBin,
  codexBinExists,
  resolveMuseBin,
  museBinExists,
  resolveMuseAuthFile,
  MUSE_CLI_ENV,
} from "../cli-env.js";
import {
  checkAgentDeckHealth,
  checkAgentDeckMcpRegistration,
  type AgentDeckMcpRegistration,
} from "./agent-deck.js";
import {
  listWorkerSessionDeckEvidenceForAgent,
  listWorkerSessionReviewerOutcomeEvidenceForAgent,
  REVIEWER_NO_VERDICT_AT_METADATA_KEY,
  REVIEWER_VERDICT_AT_METADATA_KEY,
} from "../repository/worker-sessions.js";
import { parseProfileSnapshot } from "@agent-dealer/shared";
import { isCapacityRecheckReason } from "../capacity/live-probe.js";
import { resolveCapacityAvailability } from "../capacity/capacity-account.js";
import { EMBER_META_AUTH_REMEDIATION, readMetaApiKey } from "../runners/ember-claude.js";
import {
  museCapabilityCheckInFlight,
  museCapabilityIssues,
  museCapabilitySettleCount,
  parseMuseVersion,
  resetMuseCapabilityStateForTests,
} from "./muse-capability.js";

const RUNTIME_LABEL: Record<Runtime, string> = {
  claude_code: "Claude",
  cursor_local: "Cursor",
  codex_local: "Codex",
  muse_code: "Muse Code",
};

/** NOT-1256: health/cap label for Claude Code on Meta (Ember Dev). */
const EMBER_CAP_LABEL = "Claude Code on Meta (Ember)";

/**
 * NOT-733: the stored cap re-checked live before it is reported. An account
 * switch clears immediately; live capacity clears on probe; unknown honors
 * the stored row. The issue carries the cap account (or unknown),
 * observedAt, and provider message for the Agents surface + re-check button.
 */
function capDisplayTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

async function capHealthIssues(runtime: Runtime, model?: string | null): Promise<AgentHealthIssue[]> {
  // NOT-1256: Ember Dev (claude_code on Meta) reads its own capacity account, so a Claude Dev
  // subscription cap never marks it capped (and vice versa).
  const ember = isMetaClaudeCodeSession(runtime, model);
  const label = ember ? EMBER_CAP_LABEL : RUNTIME_LABEL[runtime];
  const avail = await resolveCapacityAvailability(runtime, model);
  if (avail.available) return [];
  const tz = capDisplayTimezone();
  const timeOpts: Intl.DateTimeFormatOptions = {
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  };
  const holdKind =
    avail.holdKind ??
    (avail.reason && isCapacityRecheckReason(avail.reason) ? "capacity_recheck" : "verified_cap");
  const retryUntil = avail.until!;
  const retryLabel = new Date(retryUntil).toLocaleTimeString([], timeOpts);

  const sharedMeta = {
    capAccount: avail.accountId,
    capObservedAt: avail.observedAt,
    capProviderResetAt: avail.providerResetAt ?? null,
    capRetryUntil: retryUntil,
    capObservationSource: avail.capObservationSource ?? null,
    capDisplayTimezone: tz,
    probeDiagnostic: avail.probeDiagnostic ?? null,
  };

  if (holdKind === "capacity_recheck") {
    return [
      {
        code: "capacity_recheck",
        message: `${label} capacity check pending until ${retryLabel}`,
        providerMessage: avail.providerMessage,
        ...sharedMeta,
      },
    ];
  }

  const providerResetLabel =
    avail.providerResetAt && Date.parse(avail.providerResetAt) > Date.now()
      ? new Date(avail.providerResetAt).toLocaleTimeString([], timeOpts)
      : null;
  const untilLabel =
    providerResetLabel && avail.providerResetAt !== retryUntil
      ? `resets ${providerResetLabel} (recheck ${retryLabel})`
      : `until ${retryLabel}`;
  return [
    {
      code: "usage_capped",
      message: `${label} capped ${untilLabel}`,
      providerMessage: avail.providerMessage,
      ...sharedMeta,
    },
  ];
}

const RUNTIME_CACHE_MS = 60_000;
/** Soft probe failures must not stick for the full health TTL — sleep/wake flakes recover on the next tick. */
const SOFT_PROBE_CACHE_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 8000;
/** After the first soft fail, retry with these delays before publishing unconfirmed auth. */
const DEFAULT_SOFT_RETRY_BACKOFFS_MS = [250, 750];
/** Require this many consecutive soft-fail rounds (each round already retried) before flipping healthy→unhealthy. */
const SOFT_FAIL_STREAK_TO_UNHEALTHY = 2;
/** Hold a recent healthy result across a single soft-fail streak after host sleep. */
const HEALTHY_GRACE_MS = 5 * 60_000;

type CommandResult = { ok: boolean; output: string; timedOut: boolean };

type CachedRuntimeIssues = {
  at: number;
  issues: AgentHealthIssue[];
  softProbeFailure: boolean;
};

const runtimeIssueCache = new Map<string, CachedRuntimeIssues>();

/**
 * NOT-1191: Muse capability evidence is per associated developer profile (its configured
 * model launches the probe), so a Muse health read for a specific agent caches under that
 * agent, not bare runtime — another Muse profile's read neither reuses nor overwrites it.
 * Agent-less Muse reads (direct callers/tests) keep the bare-runtime key.
 */
function runtimeCacheKey(runtime: Runtime, agent?: AgentProfile): string {
  return runtime === "muse_code" && agent ? `${runtime}:${agent.id}` : runtime;
}
let githubIssueCache: { at: number; issues: AgentHealthIssue[] } | null = null;

/** Cursor soft-fail streak across health ticks (NOT-157). Reset on hard auth or success. */
let cursorSoftFailStreak = 0;
let cursorLastHealthyAt: number | null = null;

let probeTimeoutMsForTests: number | null = null;
let softRetryBackoffsMsForTests: number[] | null = null;

/**
 * Shorten probe timeout / retry backoff in unit tests so sleep-stub scenarios stay fast.
 * Pass `null` to restore production defaults.
 */
export function setCursorProbeTimingForTests(
  opts: { timeoutMs?: number | null; retryBackoffsMs?: number[] | null } | null
): void {
  if (opts == null) {
    probeTimeoutMsForTests = null;
    softRetryBackoffsMsForTests = null;
    return;
  }
  probeTimeoutMsForTests = opts.timeoutMs === undefined ? probeTimeoutMsForTests : opts.timeoutMs;
  softRetryBackoffsMsForTests =
    opts.retryBackoffsMs === undefined ? softRetryBackoffsMsForTests : opts.retryBackoffsMs;
}

function probeTimeoutMs(): number {
  return probeTimeoutMsForTests ?? DEFAULT_PROBE_TIMEOUT_MS;
}

function softRetryBackoffsMs(): number[] {
  return softRetryBackoffsMsForTests ?? DEFAULT_SOFT_RETRY_BACKOFFS_MS;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type RunCommandFn = (
  cmd: string,
  args: string[],
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv
) => Promise<CommandResult>;

function defaultRunCommand(
  cmd: string,
  args: string[],
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  env: NodeJS.ProcessEnv = process.env
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let output = "";
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      // NOT-1085: the caller has its timeout verdict; release the stdio pipes
      // and the child handle so a wedged probe (or a grandchild holding the
      // inherited stdout fd, e.g. `sh -c 'sleep 30'` ignoring TERM until the
      // sleep ends) cannot pin the event loop for the child's full lifetime.
      // Measured: this held test processes ~30s after every test had passed.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish({ ok: false, output: output || "timeout", timedOut: true });
    }, timeoutMs);

    child.stdout?.on("data", (d) => {
      output += d.toString();
    });
    child.stderr?.on("data", (d) => {
      output += d.toString();
    });
    child.on("error", (err) => {
      finish({ ok: false, output: err.message, timedOut: false });
    });
    child.on("close", (code) => {
      finish({ ok: code === 0, output, timedOut: false });
    });
  });
}

let runCommandImpl: RunCommandFn = defaultRunCommand;

/**
 * Replace the process spawner in unit tests (sequence injection for soft-fail / timeout).
 * Pass `null` to restore the real spawner.
 */
export function setRunCommandForTests(fn: RunCommandFn | null): void {
  runCommandImpl = fn ?? defaultRunCommand;
}

/** Test override for {@link runtimeIssuesUncached} — NOT-368 auth-park probe stubbing. */
type RuntimeIssuesUncachedFn = (
  runtime: Runtime,
  agent?: AgentProfile
) => Promise<AgentHealthIssue[]> | AgentHealthIssue[];
let runtimeIssuesUncachedForTests: RuntimeIssuesUncachedFn | null = null;

/**
 * Replace the live auth probe in coordinator tests. Pass `null` to restore the real probe.
 * Cleared by {@link clearAgentHealthCaches}.
 */
export function setRuntimeIssuesUncachedForTests(fn: RuntimeIssuesUncachedFn | null): void {
  runtimeIssuesUncachedForTests = fn;
}

function runCommand(
  cmd: string,
  args: string[],
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  env?: NodeJS.ProcessEnv
): Promise<CommandResult> {
  return runCommandImpl(cmd, args, timeoutMs, env);
}

/**
 * NOT-308: drop only the cached muse runtime issues — the `muse_capability` acknowledge
 * path calls this so the lifted block is seen on the next health read instead of after
 * the 60s TTL. Never touches capability state itself (unlike clearAgentHealthCaches,
 * which resets it for tests).
 */
export function invalidateMuseHealthCache(): void {
  invalidateRuntimeHealthCache("muse_code");
}

/**
 * NOT-733: drop one runtime's cached issues — the forced capacity re-check
 * calls this so the fresh verdict is seen on the next health read instead of
 * after the 60s TTL.
 */
export function invalidateRuntimeHealthCache(runtime: Runtime): void {
  // NOT-1191: drop the bare entry and every per-agent Muse entry for this runtime.
  for (const key of [...runtimeIssueCache.keys()]) {
    if (key === runtime || key.startsWith(`${runtime}:`)) runtimeIssueCache.delete(key);
  }
}

/** Exported for tests — clears the shared github + runtime health caches and soft-fail streak. */
export function clearAgentHealthCaches(): void {
  runtimeIssueCache.clear();
  githubIssueCache = null;
  cursorSoftFailStreak = 0;
  cursorLastHealthyAt = null;
  runtimeIssuesUncachedForTests = null;
  resetMuseCapabilityStateForTests();
}

function isSoftCursorProbeIssue(issue: AgentHealthIssue): boolean {
  return (
    issue.code === "runtime_auth" &&
    (/probe timed out/i.test(issue.message) || /probe failed/i.test(issue.message))
  );
}

function softCursorProbeIssue(result: CommandResult): AgentHealthIssue {
  if (result.timedOut || result.output.trim() === "timeout") {
    return {
      code: "runtime_auth",
      message: "Could not confirm Cursor auth — `cursor-agent status` probe timed out",
    };
  }
  const detail = result.output.trim().split("\n").slice(-1)[0] ?? "no output";
  return {
    code: "runtime_auth",
    message: `Could not confirm Cursor auth — \`cursor-agent status\` probe failed (${detail})`,
  };
}

/**
 * NOT-157: classified logged-out / keychain is a hard fail (immediate). Probe timeout /
 * unclassified non-zero exit is soft — retry with backoff, and do not flip a recent healthy
 * result on a single soft-fail streak after host sleep.
 */
async function cursorRuntimeIssues(): Promise<AgentHealthIssue[]> {
  const backoffs = softRetryBackoffsMs();
  const attempts = 1 + backoffs.length;
  let last: CommandResult = { ok: false, output: "no probe", timedOut: false };

  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(backoffs[i - 1]!);
    last = await runCommand(resolveCursorBin(), cursorInvokeArgs(["status"]), probeTimeoutMs());

    // A failed *spawn* resolves with the error message as its output (`spawn cursor-agent
    // ENOENT`), not with empty output — so an absent binary must be recognised here or it
    // falls through to the unconfirmed-auth branch below and names the wrong remedy.
    if (!last.ok && (/\bENOENT\b/.test(last.output) || (!last.output.trim() && !cursorBinExists()))) {
      cursorSoftFailStreak = 0;
      cursorLastHealthyAt = null;
      return [
        {
          code: "cli_missing",
          message: "cursor-agent not found — run: curl https://cursor.com/install -fsS | bash",
        },
      ];
    }

    const authIssue = cursorAuthIssueFromOutput(last.output);
    if (authIssue) {
      cursorSoftFailStreak = 0;
      cursorLastHealthyAt = null;
      console.warn(
        `[agent-health] cursor-agent status: classified auth failure (${authIssue.code})`
      );
      return [authIssue];
    }

    if (last.ok) {
      cursorSoftFailStreak = 0;
      cursorLastHealthyAt = Date.now();
      return [];
    }

    // Soft fail this attempt — try again before publishing.
    const kind = last.timedOut || last.output.trim() === "timeout" ? "timed out" : "failed";
    console.warn(
      `[agent-health] cursor-agent status probe ${kind} (attempt ${i + 1}/${attempts})`
    );
  }

  // Retries exhausted with only soft failures.
  cursorSoftFailStreak += 1;
  const softIssue = softCursorProbeIssue(last);
  const kind = last.timedOut || last.output.trim() === "timeout" ? "timed out" : "failed";
  console.warn(
    `[agent-health] cursor-agent status probe ${kind} after retries (streak=${cursorSoftFailStreak})`
  );

  const withinGrace =
    cursorLastHealthyAt != null && Date.now() - cursorLastHealthyAt < HEALTHY_GRACE_MS;
  if (withinGrace && cursorSoftFailStreak < SOFT_FAIL_STREAK_TO_UNHEALTHY) {
    // Hold the recent healthy result — one post-sleep timeout must not park the queue.
    return [];
  }
  return [softIssue];
}

/**
 * Muse Code health (NOT-178). Three outcomes, nothing guessed:
 *  - `cli_missing`: the spawn itself failed with ENOENT (or the resolved path does not exist);
 *  - `runtime_auth`: no credential to run with — `META_API_KEY` unset and no saved login file
 *    (the state whose `muse exec` stderr is captured in muse-exec-missing-credentials.txt);
 *  - `runtime_unknown`: the version probe failed or timed out for any other reason.
 *
 * Muse has no offline `auth status` (NOT-177), and its only credential-validating call is a
 * billed `muse exec`, so a *present* but expired login is not detectable here — it surfaces at
 * the first run, which the same classifier reads from stderr. `auth.json` is tested for
 * existence only, never read.
 *
 * NOT-277: with CLI and credentials present, the reported version is handed to the capability
 * check — a version not yet checked runs one real developer-shell probe (muse-capability.ts).
 * NOT-308: `runtime_capability` blocks only on a confirmed shell/write loss (`missing`,
 * not operator-overridden); while the version is unchecked or inconclusive the check
 * runs in the background and admission proceeds on the last confirmed baseline
 * (fresh installs with no baseline still fail closed).
 */
async function museRuntimeIssues(agent?: AgentProfile): Promise<AgentHealthIssue[]> {
  const bin = resolveMuseBin();
  const ver = await runCommand(bin, ["--version"], probeTimeoutMs(), {
    ...process.env,
    ...MUSE_CLI_ENV,
  });
  if (!ver.ok && (/\bENOENT\b/.test(ver.output) || (!ver.output.trim() && !museBinExists()))) {
    return [
      {
        code: "cli_missing",
        message: "Muse Code CLI not found — install Muse Code (`muse`) or set MUSE_CLI",
      },
    ];
  }
  if (!ver.ok) {
    const detail = ver.timedOut
      ? "timed out"
      : (ver.output.trim().split("\n").slice(-1)[0] ?? "no output");
    return [
      {
        code: "runtime_unknown",
        message: `Could not determine Muse Code health — \`muse --version\` failed (${detail})`,
      },
    ];
  }
  if (!process.env.META_API_KEY && !fs.existsSync(resolveMuseAuthFile())) {
    return [{ code: "runtime_auth", message: MUSE_AUTH_REMEDIATION }];
  }
  const version = parseMuseVersion(ver.output);
  if (!version) {
    return [
      {
        code: "runtime_unknown",
        message: "Could not determine Muse Code health — `muse --version` printed no version",
      },
    ];
  }
  // A settled check drops the cached result so admission sees it on its next health read.
  // NOT-1191: associate the check with this health read's agent — its configured model (the
  // passed profile snapshot first, else a fresh lookup by id) is resolved once in
  // muse-capability and launches any probe started here. No agent = Spark fallback.
  return museCapabilityIssues(version, () => invalidateRuntimeHealthCache("muse_code"), {
    agentId: agent?.id,
    model: agent ? resolveProfileModel(agent) : undefined,
    // NOT-1442: the probe binds THIS agent's deck (null → deck_missing, no session).
    deckId: agent ? agent.deckId ?? null : undefined,
  });
}

/** Exported for direct testing — bypasses the 60s cache in runtimeIssues(). */
export async function runtimeIssuesUncached(
  runtime: Runtime,
  agent?: AgentProfile
): Promise<AgentHealthIssue[]> {
  if (runtimeIssuesUncachedForTests) {
    return await runtimeIssuesUncachedForTests(runtime, agent);
  }
  const issues: AgentHealthIssue[] = [];

  if (runtime === "claude_code") {
    if (!claudeBinExists()) {
      const ver = await runCommand(resolveClaudeBin(), ["--version"]);
      if (!ver.ok) {
        issues.push({ code: "cli_missing", message: "Claude CLI not found — install Claude Code" });
        return issues;
      }
    }
    // NOT-133: Claude had no auth preflight at all, so a logged-out Claude agent was admitted
    // exactly the way a logged-out Cursor one was. `claude auth status` is local, offline and
    // free (it reads the credential store and prints JSON) — unlike `claude -p`, which bills.
    // Its output is what gets classified, not its exit code: logged out it prints
    // `"loggedIn": false` *and* exits 1, so only the positive signal in the body blocks. An
    // older CLI without the subcommand prints an unknown-command error that matches nothing,
    // and must not become a false block.
    if (!claudeUsesThirdPartyProvider()) {
      const auth = await runCommand(resolveClaudeBin(), ["auth", "status"]);
      const authIssue = runtimeAuthIssueFromOutput("claude_code", auth.output);
      if (authIssue) issues.push(authIssue);
    }
    return issues;
  }

  if (runtime === "codex_local") {
    if (!codexBinExists()) {
      const ver = await runCommand(resolveCodexBin(), ["--version"]);
      if (!ver.ok) {
        issues.push({ code: "cli_missing", message: "Codex CLI not found — install Codex (`codex`)" });
        return issues;
      }
    }
    // `codex --version` succeeds without auth — use login status for auth health.
    const login = await runCommand(resolveCodexBin(), ["login", "status"]);
    // The classifier runs first: `codex login status` prints "Not logged in" and the
    // exit-code heuristic below would read that as "logged in" on its own, because the
    // substring "logged in" is inside it.
    const authIssue = runtimeAuthIssueFromOutput("codex_local", login.output);
    if (authIssue) {
      issues.push(authIssue);
      return issues;
    }
    const out = login.output.toLowerCase();
    const loggedIn =
      login.ok &&
      (out.includes("logged in") || out.includes("authenticated") || out.includes("api key"));
    if (!loggedIn) {
      issues.push({ code: "runtime_auth", message: CODEX_AUTH_REMEDIATION });
    }
    return issues;
  }

  if (runtime === "muse_code") return museRuntimeIssues(agent);

  // NOT-157: Cursor auth probe distinguishes hard (classified logged-out / keychain) from
  // soft (timeout / unclassified probe flake). Soft path retries with backoff and holds a
  // recent healthy result across a single post-sleep streak.
  return cursorRuntimeIssues();
}

/**
 * Bedrock/Vertex installs authenticate through AWS/GCP credentials instead of a Claude
 * login, so `claude auth status` is not the authority on whether they can run.
 */
function claudeUsesThirdPartyProvider(): boolean {
  return (
    process.env.CLAUDE_CODE_USE_BEDROCK === "1" || process.env.CLAUDE_CODE_USE_VERTEX === "1"
  );
}

/**
 * Issue workflows always use `gh` after a developer session (draft PR + checks). A bad
 * or missing GitHub CLI auth wastes a full agent run and lands as `adapter_failure` —
 * surface it on every agent so Start / intake can refuse before that spend.
 */
export async function githubIssuesUncached(): Promise<AgentHealthIssue[]> {
  const status = await runCommand("gh", ["auth", "status"]);
  return classifyGithubAuthStatus({
    ok: status.ok,
    output: status.output,
    timedOut: status.timedOut,
  });
}

const GITHUB_CLI_MISSING_MESSAGE = "gh CLI not found — install GitHub CLI (`gh`)";
const GITHUB_AUTH_MESSAGE = "Run `gh auth login` — GitHub CLI auth required to open PRs";
const GITHUB_UNREACHABLE_MESSAGE =
  "Can't reach GitHub (network or keyring timeout) — check your VPN; Dealer will retry";

/**
 * Output fragments naming a timeout, TLS handshake, DNS or connection failure.
 * Matched against lowercased `gh` output. `timedout` (no space) covers ETIMEDOUT;
 * `timeout` covers gh's own "Timeout trying to log in … (keyring)" and the
 * "timeout while trying to … secret in/from keyring" variants.
 */
const GITHUB_UNREACHABLE_PATTERNS = [
  "timed out",
  "timeout",
  "timedout",
  "tls",
  "ssl",
  "handshake",
  "certificate",
  "dns",
  "could not resolve",
  "no such host",
  "name resolution",
  "eai_again",
  "enotfound",
  "getaddrinfo",
  "connection refused",
  "connection reset",
  "failed to connect",
  "could not connect",
  "network is unreachable",
  "network unreachable",
  "econnrefused",
  "econnreset",
  "ehostunreach",
  "enetunreach",
  "econnaborted",
  "socket hang up",
];

export type GithubAuthProbe = {
  ok: boolean;
  output: string;
  timedOut: boolean;
  /** spawnSync `error.code` (`ENOENT`, `ETIMEDOUT`, …) — undefined on the async path. */
  spawnErrorCode?: string;
};

/**
 * NOT-195: one `gh auth status` classifier shared by the async (`runCommand`) and
 * sync (`spawnSync`) paths. Four cases, checked in order:
 *
 * 1. CLI missing — `ENOENT` (or the pre-existing not-found texts) only. A spawn
 *    timeout also sets the sync `error`, so any-error-means-missing misread a slow
 *    network as an absent binary.
 * 2. Unreachable — spawn timeout, `ETIMEDOUT`, or output naming a timeout / TLS /
 *    DNS / connection failure. Checked before auth because gh maps some
 *    connectivity failures onto login/token wording (and the keyring-login timeout
 *    names neither). Transient: callers defer and retry.
 * 3. Logged out / invalid token — the pre-existing texts, or any other non-zero exit.
 * 4. Healthy.
 */
export function classifyGithubAuthStatus(probe: GithubAuthProbe): AgentHealthIssue[] {
  const out = probe.output.toLowerCase();
  if (
    probe.spawnErrorCode === "ENOENT" ||
    out.includes("enoent") ||
    out.includes("not found") ||
    out.includes("no such file")
  ) {
    return [{ code: "github_cli_missing", message: GITHUB_CLI_MISSING_MESSAGE }];
  }
  if (
    probe.timedOut ||
    probe.spawnErrorCode === "ETIMEDOUT" ||
    GITHUB_UNREACHABLE_PATTERNS.some((p) => out.includes(p))
  ) {
    return [{ code: "github_unreachable", message: GITHUB_UNREACHABLE_MESSAGE }];
  }
  if (
    !probe.ok ||
    out.includes("not logged in") ||
    out.includes("failed to log in") ||
    out.includes("token in keyring is invalid") ||
    out.includes("re-authenticate") ||
    out.includes("to re-authenticate")
  ) {
    return [{ code: "github_auth", message: GITHUB_AUTH_MESSAGE }];
  }
  return [];
}

/**
 * Unit/CI tests must not call the real `gh auth status` — runners usually have no
 * usable token, and the startWorkflow preflight would refuse every kick. Set
 * `AGENT_DEALER_SKIP_GITHUB_HEALTH=1` in `test:unit` / `test:ci`. Production and
 * local `npm run dev` leave it unset so Start still refuses bad auth.
 */
function githubHealthSkippedForTests(): boolean {
  return process.env.AGENT_DEALER_SKIP_GITHUB_HEALTH === "1";
}

/** Synchronous for startWorkflow — issue kick must refuse before spending a developer round. */
export function githubIssuesSync(): AgentHealthIssue[] {
  if (githubHealthSkippedForTests()) return [];
  if (githubIssueCache && Date.now() - githubIssueCache.at < RUNTIME_CACHE_MS) {
    return githubIssueCache.issues;
  }
  const result = spawnSync("gh", ["auth", "status"], {
    encoding: "utf8",
    timeout: 8000,
    env: process.env,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}`;
  // NOT-195: same four-case classifier as the async path — a spawnSync timeout sets
  // `error` (ETIMEDOUT), which must not read as a missing CLI.
  const issues = classifyGithubAuthStatus({
    ok: result.status === 0,
    output,
    timedOut: (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
    spawnErrorCode: (result.error as NodeJS.ErrnoException | undefined)?.code,
  });
  githubIssueCache = { at: Date.now(), issues };
  return issues;
}

async function githubIssues(): Promise<AgentHealthIssue[]> {
  if (githubIssueCache && Date.now() - githubIssueCache.at < RUNTIME_CACHE_MS) {
    return githubIssueCache.issues;
  }
  const issues = await githubIssuesUncached();
  githubIssueCache = { at: Date.now(), issues };
  return issues;
}

async function runtimeIssues(runtime: Runtime, agent?: AgentProfile): Promise<AgentHealthIssue[]> {
  const capIssues = await capHealthIssues(runtime);
  const cacheKey = runtimeCacheKey(runtime, agent);
  const cached = runtimeIssueCache.get(cacheKey);
  const ttl = cached?.softProbeFailure ? SOFT_PROBE_CACHE_MS : RUNTIME_CACHE_MS;
  if (cached && Date.now() - cached.at < ttl) {
    return [...capIssues, ...cached.issues];
  }
  const museSettles = museCapabilitySettleCount();
  const issues = await runtimeIssuesUncached(runtime, agent);
  const nonCap = issues.filter((i) => i.code !== "usage_capped" && i.code !== "capacity_recheck");
  // NOT-277: a capability check that settled during this read already superseded what it returned.
  if (runtime === "muse_code" && museCapabilitySettleCount() !== museSettles) {
    return runtimeIssues(runtime, agent);
  }
  // Soft fail (published or grace-held) uses a short TTL so a wake retry can clear quickly;
  // a sticky 60s cache of "Could not confirm" is what parked the queue after sleep (NOT-157).
  const softProbeFailure =
    nonCap.some(isSoftCursorProbeIssue) ||
    (runtime === "cursor_local" && cursorSoftFailStreak > 0) ||
    (runtime === "muse_code" && museCapabilityCheckInFlight());
  runtimeIssueCache.set(cacheKey, { at: Date.now(), issues: nonCap, softProbeFailure });
  return [...capIssues, ...nonCap];
}

function resolveMcpRegistration(
  mcpRegistered?: boolean | AgentDeckMcpRegistration
): AgentDeckMcpRegistration {
  if (mcpRegistered === undefined) return checkAgentDeckMcpRegistration();
  if (typeof mcpRegistered === "boolean") {
    return mcpRegistered ? { status: "registered" } : { status: "missing" };
  }
  return mcpRegistered;
}

/**
 * NOT-1442: Runner refusal codes for a job's deck — Deck preflight refused the
 * bind (`deck_bind_failed`) or Runner holds no key for the deck
 * (`deck_key_missing`). Dealer carries these into worker failure reasons
 * (NOT-1361), so the persisted session evidence leads with `<code>: <reason>`.
 */
const RUNNER_DECK_REFUSAL_CODES = ["deck_bind_failed", "deck_key_missing"] as const;
type RunnerDeckRefusalCode = (typeof RUNNER_DECK_REFUSAL_CODES)[number];

function refusalFromText(text: string): { code: RunnerDeckRefusalCode; reason: string } | null {
  // Repair round 2: only a LEADING `<code>:` counts (the NOT-1361 persisted
  // format) — a code merely mentioned later in the text (e.g. in an appended
  // stderr tail of an unrelated failure) is not a Runner deck refusal.
  const trimmed = text.trimStart();
  for (const code of RUNNER_DECK_REFUSAL_CODES) {
    if (!trimmed.startsWith(code)) continue;
    const after = trimmed.slice(code.length);
    if (after !== "" && !/^\s*:/.test(after)) continue;
    const rest = after
      .replace(/^\s*:\s*/, "")
      .split(/["\n]/)[0]!
      .trim();
    return { code, reason: rest.slice(0, 300) };
  }
  return null;
}

function refusalFromJsonValue(value: unknown, depth = 0): { code: RunnerDeckRefusalCode; reason: string } | null {
  if (depth > 4 || value === null || value === undefined) return null;
  if (typeof value === "string") return refusalFromText(value);
  if (typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  // Structured Runner failure: `{ failure: { code, reason } }` or `{ code, reason }`.
  const failure = obj.failure as Record<string, unknown> | undefined;
  const codeRaw = (typeof failure?.code === "string" ? failure.code : undefined) ?? (typeof obj.code === "string" ? obj.code : undefined);
  if (codeRaw && (RUNNER_DECK_REFUSAL_CODES as readonly string[]).includes(codeRaw)) {
    const reasonRaw =
      (typeof failure?.reason === "string" ? failure.reason : undefined) ??
      (typeof obj.reason === "string" ? obj.reason : undefined) ??
      (typeof obj.message === "string" ? obj.message : undefined) ??
      "";
    const stripped = reasonRaw.trim().startsWith(codeRaw)
      ? reasonRaw.trim().slice(codeRaw.length).replace(/^\s*:\s*/, "").trim()
      : reasonRaw.trim();
    return { code: codeRaw as RunnerDeckRefusalCode, reason: stripped.slice(0, 300) };
  }
  for (const key of ["reason", "message", "error", "failure"]) {
    const hit = refusalFromJsonValue(obj[key], depth + 1);
    if (hit) return hit;
  }
  return null;
}

function runnerDeckRefusal(session: { errorJson: string | null; metadataJson: string | null }): {
  code: RunnerDeckRefusalCode;
  reason: string;
} | null {
  for (const raw of [session.errorJson, session.metadataJson]) {
    if (!raw) continue;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const hit = parsed !== null ? refusalFromJsonValue(parsed) : refusalFromText(raw);
    if (hit) return hit;
  }
  return null;
}

/**
 * NOT-1442: `deck_refused` when the most recent Runner job for this agent and
 * its current deck was refused by Runner. A later job for the same agent and
 * deck that started (session started / queued at Runner) clears it, as does a
 * deck change (older sessions are attributed to the deck in their frozen
 * profile snapshot). No Runner jobs yet → no issue.
 */
export function deckRefusedIssueForAgent(agent: AgentProfile): AgentHealthIssue | null {
  if (!agent.deckId) return null;
  let sessions;
  try {
    sessions = listWorkerSessionDeckEvidenceForAgent(agent.id);
  } catch {
    return null;
  }
  for (const session of sessions) {
    const snapshot = parseProfileSnapshot(session.profileSnapshotJson);
    if (!snapshot) continue;
    if (snapshot.agentId && snapshot.agentId !== agent.id) continue;
    if (snapshot.deckId !== agent.deckId) continue;
    const refusal = runnerDeckRefusal(session);
    if (refusal) {
      const detail = refusal.reason ? `${refusal.code}: ${refusal.reason}` : refusal.code;
      return {
        code: "deck_refused",
        message:
          `Runner refused deck ${agent.deckName ?? agent.deckId} (${detail}) — ` +
          `fix the deck's key in Runner or the deck id in box setup (DEALER_AGENT_DECK)`,
      };
    }
    // A later job for this agent+deck started successfully — the refusal cleared.
    if (session.startedAt || session.queuedAtRunner) return null;
  }
  return null;
}

/**
 * NOT-1548: consecutive reviewer turns on this profile that ended without a
 * parseable JSON verdict (the attempt classified `reviewer_no_verdict`
 * after its one verdict follow-up) before Dealer reports the profile
 * unhealthy for the reviewer role. Any parsed verdict clears the streak.
 */
export const REVIEWER_NO_VERDICT_STREAK_THRESHOLD = 2;

type ReviewerOutcomeMarker = "verdict" | "no_verdict" | null;

function reviewerOutcomeMarker(metadataJson: string | null): ReviewerOutcomeMarker {
  if (!metadataJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadataJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const meta = parsed as Record<string, unknown>;
  const verdictAt = meta[REVIEWER_VERDICT_AT_METADATA_KEY];
  const noVerdictAt = meta[REVIEWER_NO_VERDICT_AT_METADATA_KEY];
  const hasVerdict = typeof verdictAt === "string" && verdictAt.length > 0;
  const hasNoVerdict = typeof noVerdictAt === "string" && noVerdictAt.length > 0;
  if (hasVerdict && hasNoVerdict) {
    // A session carries at most one final marker in production; if both are
    // present the later stamp is the session's final classification.
    return String(noVerdictAt) > String(verdictAt) ? "no_verdict" : "verdict";
  }
  if (hasVerdict) return "verdict";
  if (hasNoVerdict) return "no_verdict";
  return null;
}

/**
 * NOT-1548: `reviewer_no_verdict` when this profile's most recent reviewer
 * outcomes include {@link REVIEWER_NO_VERDICT_STREAK_THRESHOLD} consecutive
 * no-verdict attempts (newest first) with no parsed verdict among them.
 * Sessions with neither marker (crashes, cap deferrals, pre-NOT-1548 rows)
 * neither extend nor clear the streak.
 */
export function reviewerNoVerdictIssueForAgent(agent: AgentProfile): AgentHealthIssue | null {
  let sessions;
  try {
    sessions = listWorkerSessionReviewerOutcomeEvidenceForAgent(agent.id);
  } catch {
    return null;
  }
  let streak = 0;
  for (const session of sessions) {
    const marker = reviewerOutcomeMarker(session.metadataJson);
    if (marker === "verdict") break;
    if (marker === "no_verdict") streak += 1;
  }
  if (streak < REVIEWER_NO_VERDICT_STREAK_THRESHOLD) return null;
  return {
    code: "reviewer_no_verdict",
    message:
      `Reviewer has ended ${streak} consecutive turns without a JSON verdict ` +
      `(reviewer_no_verdict) — routed to a healthy reviewer until it returns a verdict again`,
  };
}

function agentSpecificIssues(
  agent: AgentProfile,
  agentDeckOnline: boolean,
  mcpRegistration: AgentDeckMcpRegistration
): AgentHealthIssue[] {
  const issues: AgentHealthIssue[] = [];
  // NOT-278: a Muse Code developer session receives the selected deck exactly like the other
  // developer runtimes, so `deck_missing`, `deck_offline`, and `deck_refused` apply to
  // Muse too. Only the Claude-only `mcp_not_registered` check below stays Claude-only.
  if (!agent.deckId) {
    issues.push({
      code: "deck_missing",
      message:
        "No Agent Deck set — decks are set by box setup (DEALER_AGENT_DECK); workers never start without one",
    });
    return issues;
  }
  if (!agentDeckOnline) {
    issues.push({ code: "deck_offline", message: "Agent Deck offline — deck MCP unavailable" });
  } else {
    // NOT-1442: no deck list is read — a Runner refusal for the current deck is
    // the only deck-authorization evidence Dealer has.
    const refused = deckRefusedIssueForAgent(agent);
    if (refused) issues.push(refused);
  }
  if (agent.runtime === "claude_code" && agentDeckOnline) {
    if (mcpRegistration.status === "endpoint_mismatch") {
      issues.push({
        code: "mcp_not_registered",
        message: `Claude MCP points at ${mcpRegistration.foundHost}:${mcpRegistration.foundPort}, expected ${mcpRegistration.expectedHost}:${mcpRegistration.expectedPort} — update AGENT_DECK_HOST/AGENT_DECK_MCP_PORT (or the HTTP url) in Claude MCP config`,
      });
    } else if (mcpRegistration.status === "missing") {
      issues.push({
        code: "mcp_not_registered",
        message: "Run agent-deck setup --client claude --start (Claude MCP not registered)",
      });
    }
  }
  return issues;
}

/**
 * NOT-1256: runtime health for Ember Dev (claude_code + a Meta-served model). The operator's
 * Anthropic login (`claude auth status`) is irrelevant — the session authenticates with the
 * Meta key in an isolated CLAUDE_CONFIG_DIR — so the auth check is "a Meta key is configured",
 * and caps come from the Ember capacity account, never Claude Dev's.
 */
async function emberRuntimeIssues(agent: AgentProfile): Promise<AgentHealthIssue[]> {
  const capIssues = await capHealthIssues(agent.runtime, resolveProfileModel(agent));
  if (runtimeIssuesUncachedForTests) {
    return [...capIssues, ...(await runtimeIssuesUncachedForTests(agent.runtime, agent))];
  }
  const issues: AgentHealthIssue[] = [];
  if (!claudeBinExists()) {
    const ver = await runCommand(resolveClaudeBin(), ["--version"]);
    if (!ver.ok) {
      issues.push({ code: "cli_missing", message: "Claude CLI not found — install Claude Code" });
    }
  }
  // Presence only — the key value never leaves readMetaApiKey's caller here.
  if (!readMetaApiKey()) issues.push({ code: "runtime_auth", message: EMBER_META_AUTH_REMEDIATION });
  return [...capIssues, ...issues];
}

export async function healthForAgent(
  agent: AgentProfile,
  agentDeckOnline: boolean,
  runtimeIssuesByRuntime?: Map<Runtime, AgentHealthIssue[]>,
  mcpRegistered?: boolean | AgentDeckMcpRegistration,
  /**
   * @deprecated NOT-1442: formerly the Deck deck-list result. Dealer no longer
   * reads Deck's deck lists, so this is ignored — kept only so existing
   * positional callers keep compiling.
   */
  _ignoredDeckAccessResult?: unknown,
  githubIssuesList?: AgentHealthIssue[]
): Promise<AgentWithHealth> {
  const runtime = isMetaClaudeCodeSession(agent.runtime, resolveProfileModel(agent))
    ? await emberRuntimeIssues(agent)
    : runtimeIssuesByRuntime !== undefined
      ? (runtimeIssuesByRuntime.get(agent.runtime) ?? [])
      : await runtimeIssues(agent.runtime, agent);
  const mcpRegistration = resolveMcpRegistration(mcpRegistered);
  const github = githubIssuesList ?? (await githubIssues());
  const issues: AgentHealthIssue[] = [
    ...runtime,
    ...github,
    ...agentSpecificIssues(agent, agentDeckOnline, mcpRegistration),
  ];
  // NOT-1548: a reviewer profile on a no-verdict streak reads unhealthy so
  // `GET /api/agents` shows it and pre-spawn claim routing moves reviews to
  // a healthy reviewer. Appended outside agentSpecificIssues so it reports
  // even when an earlier specific issue (e.g. deck_missing) short-circuits.
  // Reviewer-role only: admission's defaultAgentHealth filters this code out
  // for role==='developer' so the same profile stays usable as a developer.
  const noVerdict = reviewerNoVerdictIssueForAgent(agent);
  if (noVerdict) issues.push(noVerdict);
  // capacity_recheck is informational — admission defers on runtime availability,
  // not agent health; Start / Execute now must stay enabled while capacity re-probes.
  const blocking = issues.filter((i) => i.code !== "capacity_recheck");
  return {
    ...agent,
    healthy: blocking.length === 0,
    issues,
  };
}

export async function listAgentsWithHealth(agents: AgentProfile[]): Promise<AgentWithHealth[]> {
  // NOT-369: ensure the one-time AC sleep-timer notice is computed for the health surface
  // (informational only — never attached as an AgentHealthIssue / never blocks admission).
  try {
    const { ensureSleepTimerCheckedAtStartup } = await import("../power/sleep-timer.js");
    ensureSleepTimerCheckedAtStartup();
  } catch {
    // Best-effort: health listing must not fail over power checks.
  }
  const agentDeckOnline = await checkAgentDeckHealth();
  const mcpRegistration = checkAgentDeckMcpRegistration();
  // NOT-1442: no deck list is fetched — `deck_refused` is read from each
  // agent's latest Runner sessions inside healthForAgent.
  // NOT-1191: muse_code is NOT precomputed/shared here — its probe launches with the
  // associated agent's configured model, so each Muse agent's health read computes its own
  // runtime issues (healthForAgent with no map) instead of inheriting another profile's.
  const runtimes = [...new Set(agents.map((a) => a.runtime))].filter((r) => r !== "muse_code");
  const runtimeIssuesByRuntime = new Map<Runtime, AgentHealthIssue[]>();
  const [, githubIssuesList] = await Promise.all([
    Promise.all(
      runtimes.map(async (runtime) => {
        runtimeIssuesByRuntime.set(runtime, await runtimeIssues(runtime));
      })
    ),
    githubIssues(),
  ]);
  // Repair round 3 (NOT-1191): Muse health reads are also the capability-probe trigger,
  // associated with THAT profile's model. Running them concurrently let whichever
  // `muse --version` spawn finished first launch the paid probe with an unrelated
  // profile's model. Run Muse profiles sequentially in list order (stable: `listAgents`
  // orders by name) so the first Muse profile deterministically triggers the check;
  // later profiles queue their source behind it in muse-capability. Other runtimes
  // stay parallel and result order is preserved.
  const results = new Array<AgentWithHealth>(agents.length);
  const healthOf = (index: number, a: AgentProfile) =>
    healthForAgent(
      a,
      agentDeckOnline,
      a.runtime === "muse_code" ? undefined : runtimeIssuesByRuntime,
      mcpRegistration,
      undefined,
      githubIssuesList
    ).then((row) => {
      results[index] = row;
    });
  await Promise.all([
    (async () => {
      for (const [index, a] of agents.entries()) {
        if (a.runtime === "muse_code") await healthOf(index, a);
      }
    })(),
    Promise.all(
      agents.map(async (a, index) => {
        if (a.runtime !== "muse_code") await healthOf(index, a);
      })
    ),
  ]);
  return results;
}
