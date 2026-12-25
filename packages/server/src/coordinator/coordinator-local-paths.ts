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
