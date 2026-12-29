// packages/server/src/coordinator/coordinator-local-paths.ts
//
// Text Dealer carries from an earlier session into a later prompt (a retry
// reason, a prior implementation conclusion, a verification receipt, reviewer
// findings, a conflict-repair directive, a scope-decision or operator-repair
// note, team guidance, or a runner checks summary) regularly names this
// coordinator's own filesystem — an earlier
// failure under `/home/agent/work`, a command that ran under Dealer's data
// directory. A self-contained job may run on any capable node, so
// `assertSelfContainedPrompt` (runner-spawn.ts, NOT-1452) rejects any prompt
// naming the coordinator home directory or Dealer's data directory. Carried
// text must therefore be neutralized before the prompt is built, or every
// such retry fails the guard before it is submitted and burns the infra
// budget. The task's own text is deliberately NOT passed through this helper:
// a prompt whose task description names those paths is genuinely not
// self-contained and the guard must still fail it.
import os from "node:os";
import { resolveDataDir } from "../data-dir.js";

/** The directories the self-contained prompt guard forbids. The data
 * directory comes from the same pure resolver `getDataDir()` (db/index.ts)
 * uses — minus its mkdir side effect, since prompt building must never
 * touch the filesystem — so redaction and the guard cannot drift apart. */
export function coordinatorLocalPaths(): { homeDir: string; dataDir: string } {
  const homeDir = os.homedir();
  return {
    homeDir,
    dataDir: resolveDataDir(process.env, homeDir),
  };
}

/**
 * Replace every occurrence of the coordinator home directory with `~` and
 * Dealer's data directory with `<dealer-data>`, preserving the rest of the
 * text. The data directory is replaced first because it usually lives under
 * the home directory. A root directory (`/`) is never replaced — it prefixes
 * every absolute path, so redacting it would shred the text.
 */
export function redactCoordinatorLocalPaths(text: string): string {
  if (!text) return text;
  const { homeDir, dataDir } = coordinatorLocalPaths();
  let out = text;
  if (dataDir && dataDir !== "/" && out.includes(dataDir)) {
    out = out.split(dataDir).join("<dealer-data>");
  }
  if (homeDir && homeDir !== "/" && out.includes(homeDir)) {
    out = out.split(homeDir).join("~");
  }
  return out;
}

/**
 * NOT-1741 (repair): the coded cause the self-contained prompt guard
 * (`SelfContainedPromptLocalPathError`, runner-spawn.ts) fails with. A guard
 * failure at developer start surfaces as a `session_failed` outcome whose
 * reason leads with this code, and routing preserves that reason on the
 * `policy_escalation` it opens when the infra budget is exhausted — so this
 * code in an open human action's reason/evidence is the durable record that
 * the park was caused by the local-path guard, as opposed to a park from any
 * other cause that later acquired a local path in its (parked-editable) text.
 */
export const SELF_CONTAINED_PROMPT_LOCAL_PATH_CODE = "self_contained_prompt_local_path";

export interface CoordinatorLocalPathOffense {
  /** Human label for the forbidden directory, matching the spawn guard. */
  label: string;
  /** The exact offending substring found in the text (the directory itself). */
  substring: string;
  /** Portable placeholder suggested in place of the substring. */
  replacement: string;
}

/**
 * NOT-1741: find the first coordinator-local path quoted in `text`, using the
 * same `includes` semantics as `assertSelfContainedPrompt` (runner-spawn.ts)
 * and the same directories `coordinatorLocalPaths` resolves for redaction.
 * The data directory is checked first because it usually lives under the
 * home directory, so a data-dir path reports as the more specific directory.
 * An empty or root (`/`) directory never matches — `/` prefixes every
 * absolute path, as in redaction above.
 */
export function findCoordinatorLocalPathOffense(
  text: string | null | undefined,
  dirs: { homeDir: string; dataDir: string } = coordinatorLocalPaths()
): CoordinatorLocalPathOffense | null {
  if (!text) return null;
  const candidates: Array<{ label: string; dir: string; replacement: string }> = [
    { label: "Dealer's data directory", dir: dirs.dataDir, replacement: "$DEALER_WORKTREES" },
    { label: "the coordinator home directory", dir: dirs.homeDir, replacement: "<coordinator home>" },
  ];
  for (const { label, dir, replacement } of candidates) {
    if (dir && dir !== "/" && text.includes(dir)) {
      return { label, substring: dir, replacement };
    }
  }
  return null;
}

export interface TaskTextLike {
  title?: string | null;
  description?: string | null;
  acceptanceCriteria?: string | null;
}

/** First coordinator-local path offense across the task-text fields, with its field. */
export function coordinatorLocalPathOffenseInTaskText(
  fields: TaskTextLike,
  dirs: { homeDir: string; dataDir: string } = coordinatorLocalPaths()
): (CoordinatorLocalPathOffense & { field: string }) | null {
  for (const field of ["title", "description", "acceptanceCriteria"] as const) {
    const offense = findCoordinatorLocalPathOffense(fields[field], dirs);
    if (offense) return { ...offense, field };
  }
  return null;
}

/**
 * Actionable intake diagnostic: names the field, quotes the offending
 * substring, and suggests a portable replacement. The original ticket text
 * is never rewritten — the operator fixes it in Linear (or edits it here)
 * and re-imports/reloads.
 */
export function formatCoordinatorLocalPathError(
  offense: CoordinatorLocalPathOffense & { field?: string }
): string {
  const where = offense.field ? `Task text in ${offense.field}` : "Task text";
  return `${where} contains the coordinator-local path "${offense.substring}" (${offense.label}) — replace it with a portable placeholder such as ${offense.replacement}, <coordinator home>, or $DEALER_WORKTREES before dispatch; a self-contained job may run on any node and cannot resolve this coordinator's path`;
}
