// packages/server/src/coordinator/usage.ts
//
// Pulls token/cost usage out of a developer/reviewer session's raw ndjson log, so
// developer-effect.ts / reviewer-effect.ts can attribute cost per the design doc's
// `usage_events` table. Reuses the exact per-runtime event parsers persist.ts already
// uses for the legacy `Run` model (runners/stream-json.ts, runners/codex-jsonl.ts)
// rather than re-implementing stream-format parsing for the new coordinator.
import type { Runtime } from "@agent-dealer/shared";
import { isMetaClaudeCodeSession } from "@agent-dealer/shared";
import { emberCostUsdFromUsage } from "../runners/ember-claude.js";
import { extractResultText, parseNdjsonFile } from "../runners/stream-json.js";
import { normalizeCodexEvents, parseCodexJsonl } from "../runners/codex-jsonl.js";
import fs from "node:fs";

export interface SpawnUsage {
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
}

const EMPTY: SpawnUsage = { tokensIn: null, tokensOut: null, costUsd: null };

function asFiniteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Total input tokens for `usage_events.tokens_in` / execution reports.
 *
 * Providers disagree on whether cache is inside `input_tokens`:
 * - Codex: `input_tokens` already includes `cached_input_tokens` (subset) — use input alone.
 * - Claude / Cursor / Muse: uncached `input_tokens` plus cache read/write are disjoint — sum them.
 *
 * Without the sum, Claude sessions store ~tens of input tokens while cost/`tokens_out`
 * look normal, so the report's TOKENS IN column reads as nonsense (e.g. 16.9K vs 7.7M out).
 */
export function totalTokensInFromUsage(
  usage: Record<string, unknown>,
  runtime: Runtime
): number | null {
  const input = asFiniteNumber(usage.input_tokens ?? usage.inputTokens);
  if (input === null) return null;
  if (runtime === "codex_local") return input;
  const cacheRead =
    asFiniteNumber(usage.cache_read_input_tokens ?? usage.cacheReadTokens) ?? 0;
  const cacheWrite =
    asFiniteNumber(
      usage.cache_creation_input_tokens ??
        usage.cache_write_input_tokens ??
        usage.cacheWriteTokens ??
        usage.cacheCreationInputTokens
    ) ?? 0;
  return input + cacheRead + cacheWrite;
}

/** Muse's parsed usage: same additive cache rule as Claude (input excludes cache). */
export function totalTokensInFromMuseUsage(usage: {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}): number | null {
  const parts = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens];
  if (parts.every((p) => p === null)) return null;
  return parts.reduce<number>((sum, p) => sum + (p ?? 0), 0);
}

/**
 * Best-effort: a missing/unparseable log never blocks recording the session's duration.
 *
 * NOT-1256: `model` is the session's frozen model. For Claude Code on Meta (Ember Dev) the cost
 * is computed from the result's token counts at Ember list rates; Claude Code's own
 * `total_cost_usd` prices at Anthropic rates and is never recorded for such a session.
 */
export function extractSpawnUsage(logPath: string, runtime: Runtime, model?: string | null): SpawnUsage {
  if (!fs.existsSync(logPath)) return EMPTY;
  const events =
    runtime === "codex_local"
      ? normalizeCodexEvents(parseCodexJsonl(fs.readFileSync(logPath, "utf8")))
      : parseNdjsonFile(logPath);
  const result = events.find((e) => (e as { type?: string }).type === "result") as
    | { usage?: Record<string, unknown>; total_cost_usd?: number }
    | undefined;
  const usage = result?.usage ?? {};
  return {
    tokensIn: totalTokensInFromUsage(usage, runtime),
    tokensOut: asFiniteNumber(usage.output_tokens ?? usage.outputTokens),
    costUsd: isMetaClaudeCodeSession(runtime, model)
      ? result
        ? emberCostUsdFromUsage(usage)
        : null
      : typeof result?.total_cost_usd === "number"
        ? result.total_cost_usd
        : null,
  };
}

/**
 * The final assistant message text out of a developer/reviewer session's raw ndjson log
 * — never the raw multi-event stream `spawnCli` hands back as its in-memory `transcript`.
 * That raw stream is not a single coherent document: with `--stream-partial-output`
 * (cursor) the same growing answer appears as many overlapping partial fragments before
 * its final, complete form, so any parser (e.g. reviewer-result.ts's fenced-JSON regex)
 * run directly against it can match an early, truncated fragment instead of the finished
 * output. Reuses the exact per-runtime `type: "result"` extraction `extractSpawnUsage`
 * already applies to the same log, so both stay in sync with how each runtime's events
 * are parsed/normalized. Falls back to the raw transcript when nothing parses (e.g. a
 * crash before any structured event, or a non-stream-json output format) so callers never
 * regress to less text than they had before this extraction existed.
 */
export function extractResultTranscript(logPath: string, runtime: Runtime, fallback: string): string {
  if (!fs.existsSync(logPath)) return fallback;
  const events =
    runtime === "codex_local"
      ? normalizeCodexEvents(parseCodexJsonl(fs.readFileSync(logPath, "utf8")))
      : parseNdjsonFile(logPath);
  return extractResultText(events) ?? fallback;
}
