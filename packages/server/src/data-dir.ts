// packages/server/src/data-dir.ts
//
// The single, pure resolution of Dealer's data directory:
// `AGENT_DEALER_HOME` when set, otherwise `<home>/.agent-dealer`. Every
// consumer that needs the data directory's *value* — `getDataDir()`
// (db/index.ts, which adds the mkdir side effect), the self-contained
// prompt guard, and prompt redaction (coordinator-local-paths.ts) —
// resolves it here, so the three can never drift apart: a redacted
// prompt is checked against exactly the directory redaction removed.
// Pure: no filesystem access, no imports beyond os/path.
import os from "node:os";
import path from "node:path";

export function resolveDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  return env.AGENT_DEALER_HOME ?? path.join(homeDir, ".agent-dealer");
}
