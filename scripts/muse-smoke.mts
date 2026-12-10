#!/usr/bin/env tsx
/**
 * NOT-278 opt-in local smoke: one real deck-enabled `muse exec` developer session through the
 * coordinator's own Muse spawn (isolated per-attempt config outside the worktree and outside OS
 * temp, session-log usage, cleanup), on a harmless non-sensitive task in a throwaway git
 * repository. No Dealer database, no GitHub.
 *
 * STARTS A PAID MODEL SESSION and sends the prompt below to Meta's contributor tier (content may be
 * used for product improvement). CI never runs this; it refuses to run without MUSE_SMOKE=1.
 *
 *   MUSE_SMOKE=1 MUSE_SMOKE_DECK_ID=<deck> MUSE_SMOKE_AGENT_DECK_URL=<mcp-url> npm run smoke:muse
 *
 * Needs `muse` installed and logged in (`muse login` or META_API_KEY); MUSE_CLI overrides the binary.
 * MUSE_SMOKE_DECK_ID is the Agent Deck that will be bound to the session.
 *
 * NOT-802 R2: this is the intentional live-smoke configuration — separate from
 * every reusable fixture template (those use the suite test-endpoint
 * placeholder, never a live URL). The Agent Deck MCP endpoint is required
 * explicitly via MUSE_SMOKE_AGENT_DECK_URL; without it the smoke exits before
 * spawning Muse, so an unconfigured run can never reach ambient configuration.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MUSE_CODE_CONTRIBUTOR_MODEL } from "@agent-dealer/shared";
import { runMuseDeveloperSession } from "../packages/server/src/coordinator/muse-spawn.js";
import { buildDeveloperPrompt } from "../packages/server/src/coordinator/prompts.js";

if (process.env.MUSE_SMOKE !== "1") {
  console.error("Refusing to run: this starts a paid Muse Code session. Re-run with MUSE_SMOKE=1 npm run smoke:muse");
  process.exit(2);
}

const deckId = process.env.MUSE_SMOKE_DECK_ID?.trim();
if (!deckId) {
  console.error("Refusing to run: set MUSE_SMOKE_DECK_ID to the Agent Deck this smoke session should receive.");
  process.exit(2);
}

// NOT-802 R2: explicit live endpoint required — exit before spawning Muse.
const agentDeckUrl = process.env.MUSE_SMOKE_AGENT_DECK_URL?.trim();
if (!agentDeckUrl) {
  console.error(
    "Refusing to run: set MUSE_SMOKE_AGENT_DECK_URL to the Agent Deck MCP endpoint this smoke session should use. " +
      "Unconfigured runs exit before spawning Muse."
  );
  process.exit(2);
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const root = fs.mkdtempSync(path.join(os.homedir(), ".dealer-muse-smoke-"));
const worktree = path.join(root, "worktree");
fs.mkdirSync(worktree);
git(worktree, "init", "-q", "-b", "main");
git(worktree, "config", "user.email", "smoke@example.com");
git(worktree, "config", "user.name", "Muse smoke");
fs.writeFileSync(path.join(worktree, "README.md"), "smoke\n");
git(worktree, "add", ".");
git(worktree, "commit", "-q", "-m", "init");

// The real developer bootstrap + Muse cron prohibition, so the smoke exercises the prompt
// production deck-enabled turns receive.
const PROMPT = buildDeveloperPrompt({
  taskSnapshot: {
    title: "Add a greeting file",
    description: "Create hello.txt in the repository root containing exactly the line: hello from muse",
    acceptanceCriteria: "- hello.txt exists and contains exactly that one line.",
    repo: "muse-smoke",
    baseBranch: "main",
  },
  round: 1,
  worktreePath: worktree,
  deckId,
  museDeveloper: true,
  guidance: [
    "Commit your change with git — do NOT push and do NOT open a pull request. End with a one-line conclusion.",
  ],
});

const checks: Array<[string, boolean]> = [];
const started = Date.now();
const result = await runMuseDeveloperSession({
  sessionId: randomUUID(),
  runtime: "muse_code",
  policy: { worktreeWrite: true } as never,
  model: MUSE_CODE_CONTRIBUTOR_MODEL,
  deckId,
  agentDeckUrl,
  prompt: PROMPT,
  cwd: worktree,
  timeoutMs: Number(process.env.MUSE_SMOKE_TIMEOUT_MS ?? 5 * 60_000),
  logPath: path.join(root, "session.ndjson"),
});
const muse = result.muse!;

const hello = path.join(worktree, "hello.txt");
checks.push(["exit code 0, no failure", result.exitCode === 0 && muse.failure === null]);
checks.push([`server confirmed ${MUSE_CODE_CONTRIBUTOR_MODEL}`, muse.confirmedModel === MUSE_CODE_CONTRIBUTOR_MODEL]);
checks.push(["no cron_* tool call", muse.cronCalls.length === 0]);
checks.push(["hello.txt committed", fs.existsSync(hello) && git(worktree, "ls-files", "hello.txt") === "hello.txt"]);
checks.push(["worktree clean", git(worktree, "status", "--porcelain") === ""]);

console.log(`wall ${((Date.now() - started) / 1000).toFixed(1)}s  model ${muse.confirmedModel ?? "unconfirmed"}`);
console.log(`usage ${JSON.stringify(muse.usage)}  (null = Muse did not report it)`);
if (muse.failure) console.log(`failure ${muse.failure.kind}: ${muse.failure.message}`);
console.log(`log ${result.logPath}  raw ${muse.rawLogPath ?? "-"}`);
for (const [name, ok] of checks) console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);

const ok = checks.every(([, pass]) => pass);
if (ok) fs.rmSync(worktree, { recursive: true, force: true });
console.log(ok ? "smoke OK" : `smoke FAILED — kept ${root} for inspection`);
process.exit(ok ? 0 : 1);
