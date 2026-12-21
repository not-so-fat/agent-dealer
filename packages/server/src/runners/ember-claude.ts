// packages/server/src/runners/ember-claude.ts
//
// NOT-1256: Ember Dev — Claude Code (`runtime: claude_code`) running Meta's `muse-ember-1.1`
// through Meta's Anthropic-compatible API (https://api.meta.ai) instead of the operator's
// Anthropic subscription. Everything here is a per-attempt overlay on the existing Claude Dev
// spawn path (`buildDeveloperArgs` + `spawnCli` stdin prompt): argv, permissions, deck MCP and
// prompt are unchanged; only the child's environment, its Claude config dir, pricing and
// capacity bookkeeping differ.
//
// Secret handling: the Meta key is read from the operator's Muse login
// (`~/.config/muse/auth.json` → `providers.meta.api_key`, the same file the Muse launcher
// symlinks), falling back to `META_API_KEY` in Dealer's own environment. It reaches exactly one
// place — the child's `ANTHROPIC_AUTH_TOKEN` — and is passed to `spawnCli` as a redaction value
// so it can never land in the session log, transcript or stderr trailer. No function here logs
// it or puts it in an error message.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MUSE_CODE_EMBER_MODEL } from "@agent-dealer/shared";
import { getWorkerMcpConfigDir } from "../paths.js";

/** Meta's Anthropic-compatible endpoint (Meta coding-agents doc). */
export const EMBER_META_BASE_URL = "https://api.meta.ai";

/** Env var Dealer may carry instead of the Muse auth file (never forwarded to the child as-is). */
export const META_API_KEY_ENV = "META_API_KEY";

/**
 * Operator Muse login file — `$XDG_CONFIG_HOME/muse/auth.json` or `~/.config/muse/auth.json`.
 * Same resolution as cli-env.ts `resolveMuseAuthFile` and the Muse launcher's operator auth path.
 */
export function metaAuthFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const configHome = env.XDG_CONFIG_HOME?.trim() || path.join(env.HOME ?? os.homedir(), ".config");
  return path.join(configHome, "muse", "auth.json");
}

/**
 * The Meta API key for Ember Dev, or null when none is configured. Reads only
 * `providers.meta.api_key` from the operator Muse auth file; a missing/unparseable file or field
 * falls back to `META_API_KEY`. Never throws and never logs (the caller decides what "missing"
 * means — health reports it, the spawn refuses to start).
 */
export function readMetaApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const raw = fs.readFileSync(metaAuthFilePath(env), "utf8");
    const parsed = JSON.parse(raw) as { providers?: { meta?: { api_key?: unknown } } };
    const key = parsed?.providers?.meta?.api_key;
    if (typeof key === "string" && key.trim()) return key.trim();
  } catch {
    // Missing or malformed auth file — fall through to the env fallback.
  }
  const fromEnv = env[META_API_KEY_ENV]?.trim();
  return fromEnv ? fromEnv : null;
}

/** Health remediation when no Meta key is configured (names the source, never a value). */
export const EMBER_META_AUTH_REMEDIATION =
  "Ember Dev needs a Meta API key — log in with Muse (`~/.config/muse/auth.json` providers.meta.api_key) or set META_API_KEY for Dealer";

/** Thrown before any child exists when an Ember Dev session has no Meta key. */
export class EmberMetaCredentialError extends Error {
  readonly code = "ember_meta_credential_missing";
  constructor() {
    super(`ember_meta_credential_missing: ${EMBER_META_AUTH_REMEDIATION}`);
    this.name = "EmberMetaCredentialError";
  }
}

/**
 * Claude Code env that would route the child back to Anthropic (or another provider) or let it
 * read the operator's subscription login. Each is deleted from the child env (`undefined` in a
 * spawnCli overlay deletes the inherited key).
 */
const EMBER_UNSET_ENV = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_CUSTOM_HEADERS",
  META_API_KEY_ENV,
] as const;

/**
 * The child-process env overlay for an Ember Dev session (merged over the allowlisted
 * ambient env by spawnCli, NOT-1335; `undefined` deletes). Pure — exported for tests.
 */
export function buildEmberClaudeEnv(opts: {
  apiKey: string;
  claudeConfigDir: string;
  model?: string;
}): Record<string, string | undefined> {
  const model = opts.model ?? MUSE_CODE_EMBER_MODEL;
  const env: Record<string, string | undefined> = {};
  for (const key of EMBER_UNSET_ENV) env[key] = undefined;
  return {
    ...env,
    ANTHROPIC_BASE_URL: EMBER_META_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: opts.apiKey,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    ENABLE_TOOL_SEARCH: "true",
    // Credential isolation: Claude Code keeps its login, settings and `.claude.json` under
    // CLAUDE_CONFIG_DIR. Pointing it at a disposable per-attempt dir means an Ember session
    // never reads — and can never overwrite — the operator's Anthropic login in ~/.claude.
    CLAUDE_CONFIG_DIR: opts.claudeConfigDir,
  };
}

export interface EmberClaudeAttempt {
  /** spawnCli env overlay (includes the Meta token). */
  env: Record<string, string | undefined>;
  /** Attempt-scoped Claude config dir under Dealer's temporal dir (never ~/.claude). */
  claudeConfigDir: string;
  /** Values spawnCli must scrub from the log/transcript. */
  redact: string[];
  /** Removes the attempt dir (and anything Claude Code wrote there). Idempotent. */
  cleanup: () => void;
}

/**
 * Per-attempt setup for an Ember Dev spawn: a fresh 0700 `ember-claude-config-*` dir under
 * `<temporal>/worker-mcp-config` (same private root as the per-attempt MCP configs) plus the env
 * overlay. Throws {@link EmberMetaCredentialError} before creating anything when no key exists.
 */
export function prepareEmberClaudeAttempt(opts: {
  model?: string | null;
  env?: NodeJS.ProcessEnv;
  /** Test seam: parent of the attempt dir (defaults to the worker MCP config dir). */
  parentDir?: string;
} = {}): EmberClaudeAttempt {
  const apiKey = readMetaApiKey(opts.env ?? process.env);
  if (!apiKey) throw new EmberMetaCredentialError();
  const parent = opts.parentDir ?? getWorkerMcpConfigDir();
  const attemptDir = fs.mkdtempSync(path.join(parent, "ember-claude-config-"));
  fs.chmodSync(attemptDir, 0o700);
  const claudeConfigDir = path.join(attemptDir, ".claude");
  fs.mkdirSync(claudeConfigDir, { mode: 0o700 });
  let cleaned = false;
  return {
    env: buildEmberClaudeEnv({ apiKey, claudeConfigDir, model: opts.model ?? undefined }),
    claudeConfigDir,
    redact: [apiKey],
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      fs.rmSync(attemptDir, { recursive: true, force: true });
    },
  };
}

/**
 * Ember 1.1 list rates on Meta's API, USD per token ($/M ÷ 1e6): uncached input $0.07/M,
 * cached input $0.002/M, output $0.35/M. Cache *creation* tokens have no separate Meta rate and
 * are billed as uncached input.
 */
export const EMBER_RATES_USD_PER_TOKEN = {
  input: 0.07 / 1_000_000,
  cachedInput: 0.002 / 1_000_000,
  output: 0.35 / 1_000_000,
} as const;

function finite(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Session cost at Ember list rates from a Claude Code `result.usage` object (Claude reports
 * `input_tokens` excluding cache; `cache_read_input_tokens` / `cache_creation_input_tokens` are
 * disjoint). Claude Code's own `total_cost_usd` prices at Anthropic rates and is deliberately
 * ignored. Null when the usage carries no token counts at all.
 */
export function emberCostUsdFromUsage(usage: Record<string, unknown>): number | null {
  const input = finite(usage.input_tokens ?? usage.inputTokens);
  const cacheRead = finite(usage.cache_read_input_tokens ?? usage.cacheReadTokens);
  const cacheWrite = finite(
    usage.cache_creation_input_tokens ?? usage.cache_write_input_tokens ?? usage.cacheWriteTokens
  );
  const output = finite(usage.output_tokens ?? usage.outputTokens);
  if (input === null && cacheRead === null && cacheWrite === null && output === null) return null;
  const r = EMBER_RATES_USD_PER_TOKEN;
  const cost =
    ((input ?? 0) + (cacheWrite ?? 0)) * r.input + (cacheRead ?? 0) * r.cachedInput + (output ?? 0) * r.output;
  // Micro-dollar precision: enough for per-session sums, stable for equality in reports/tests.
  return Math.round(cost * 1e6) / 1e6;
}
