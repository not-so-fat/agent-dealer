import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { roleCeiling } from "@agent-dealer/shared";
import { assertReviewerReadOnly } from "./permissions.js";
import { getAgentDeckMcpUrl } from "../adapters/agent-deck.js";
import { createMuseFixtureScratchDir } from "../test-support/muse-fixture-scratch.js";
import { realDeveloperSpawn, realReviewerSpawn } from "./spawn.js";
import { removeSessionScratchDir, sessionScratchDir } from "../session-scratch.js";
import { DeckGrantIssuer } from "../runners/scoped-grant.js";

/** NOT-1300: fake grant authority — the test Deck issues grants; Dealer never mints tokens. */
function fakeGrantIssuer(): DeckGrantIssuer {
  return new DeckGrantIssuer({
    authority: {
      issue: async (scope) => ({
        token: `dgr_test_${Math.random().toString(36).slice(2)}`,
        deckId: scope.deckId,
        workspace: scope.workspace,
        runtime: scope.runtime,
        sessionId: scope.sessionId ?? null,
        binding: "worker" as const,
        expiresAt: Date.now() + 3_600_000,
      }),
      revoke: async () => {},
    },
  });
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const TEST_DECK_MCP_URL = `${getAgentDeckMcpUrl().replace(/\/mcp\/?$/, "")}/mcp`;

const BIN_ENV = {
  codex_local: "CODEX_CLI",
  claude_code: "CLAUDE_CLI",
  cursor_local: "CURSOR_CLI",
  muse_code: "MUSE_CLI",
} as const;

for (const runtime of Object.keys(BIN_ENV) as Array<keyof typeof BIN_ENV>) {
  for (const role of runtime === "muse_code" ? ["developer"] as const : ["developer", "reviewer"] as const) {
    test(`${runtime} ${role} launches with the full large prompt`, async (t) => {
      const scratch = runtime === "muse_code" ? REPO_ROOT : os.tmpdir();
      const dir =
        runtime === "muse_code"
          ? createMuseFixtureScratchDir(REPO_ROOT, ".dealer-worker-spawn-")
          : fs.mkdtempSync(path.join(scratch, ".dealer-worker-spawn-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const sessionId = "00000000-0000-4000-8000-000000000635";
      // NOT-728: the spawn under test creates the session scratch dir — remove it.
      t.after(() => removeSessionScratchDir(sessionId));
      const cwd = path.join(dir, "worktrees", `${sessionId}-${role}`);
      fs.mkdirSync(cwd, { recursive: true });
      const bin = path.join(dir, "worker.cjs");
      fs.writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const input = fs.readFileSync(0);
const muse = argv.includes("--prompt-file");
const pathMatch = argv.at(-1)?.match(/from (".*") and follow/);
const promptFile = muse ? argv[argv.indexOf("--prompt-file") + 1] : pathMatch && JSON.parse(pathMatch[1]);
const prompt = promptFile ? fs.readFileSync(promptFile) : input;
const mode = promptFile ? fs.statSync(promptFile).mode & 0o777 : null;
const digest = require("node:crypto").createHash("sha256").update(prompt).digest("hex");
const receipt = { argv, digest, bytes: prompt.length, promptFile, mode, inputBytes: input.length };
fs.writeFileSync("receipt.json", JSON.stringify(receipt));
`, { mode: 0o700 });
      const env = {
        [BIN_ENV[runtime]]: bin,
        AGENT_DEALER_HOME: dir,
        XDG_CONFIG_HOME: path.join(dir, "operator-config"),
        META_API_KEY: "test-key",
      };
      for (const [key, value] of Object.entries(env)) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => {
          if (previous === undefined) delete process.env[key];
          else process.env[key] = previous;
        });
      }

      const prompt = "sentinel worker prompt\n" + "é".repeat(100 * 1024) + "\n";
      const spawn = role === "reviewer" ? realReviewerSpawn : realDeveloperSpawn;
      const result = await spawn({
        runtime, cwd, sessionId, prompt, policy: roleCeiling(role), model: null,
        logPath: path.join(dir, "worker.ndjson"), timeoutMs: 5000,
        deckId: "test-deck", agentDeckUrl: TEST_DECK_MCP_URL, grantIssuer: fakeGrantIssuer(),
      });
      assert.equal(result.timedOut, false);
      // The Muse stub records transport only. Muse's parser requires model events for a successful turn.
      if (runtime !== "muse_code") assert.equal(result.exitCode, 0);
      const receipt = JSON.parse(fs.readFileSync(path.join(cwd, "receipt.json"), "utf8"));
      assert.equal(receipt.bytes, Buffer.byteLength(prompt));
      assert.equal(receipt.digest, createHash("sha256").update(prompt).digest("hex"));
      assert.ok(receipt.argv.every((arg: string) => !arg.includes("sentinel worker prompt")));
      if (role === "reviewer") assertReviewerReadOnly(receipt.argv, {});
      if (runtime === "codex_local") assert.equal(receipt.argv.at(-1), "-");
      if (runtime === "claude_code") assert.equal(receipt.argv[receipt.argv.indexOf("-p") + 1], "--output-format");
      if (runtime === "cursor_local" || runtime === "muse_code") {
        assert.equal(receipt.mode, 0o600);
        assert.equal(fs.existsSync(receipt.promptFile), false);
        assert.equal(receipt.inputBytes, runtime === "muse_code" ? Buffer.byteLength("test-key\n") : 0);
      }
    });
  }
}

// NOT-728: every worker CLI — claude, codex, cursor via the merged env, muse exec
// via the exact attempt env — runs with TMPDIR/TMP/TEMP = the session scratch dir.
for (const runtime of Object.keys(BIN_ENV) as Array<keyof typeof BIN_ENV>) {
  for (const role of runtime === "muse_code" ? ["developer"] as const : ["developer", "reviewer"] as const) {
    test(`${runtime} ${role} child receives the session scratch TMPDIR/TMP/TEMP`, async (t) => {
      const scratch = runtime === "muse_code" ? REPO_ROOT : os.tmpdir();
      const dir =
        runtime === "muse_code"
          ? createMuseFixtureScratchDir(REPO_ROOT, ".dealer-worker-spawn-")
          : fs.mkdtempSync(path.join(scratch, ".dealer-worker-spawn-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const sessionId = "00000000-0000-4000-8000-000000000731";
      t.after(() => removeSessionScratchDir(sessionId));
      const cwd = path.join(dir, "worktrees", `${sessionId}-${role}`);
      fs.mkdirSync(cwd, { recursive: true });
      const bin = path.join(dir, "worker.cjs");
      fs.writeFileSync(bin, `#!${process.execPath}\nrequire("node:fs").writeFileSync("receipt.json", JSON.stringify({ TMPDIR: process.env.TMPDIR ?? null, TMP: process.env.TMP ?? null, TEMP: process.env.TEMP ?? null }));\n`, { mode: 0o700 });
      const env = {
        [BIN_ENV[runtime]]: bin,
        AGENT_DEALER_HOME: dir,
        XDG_CONFIG_HOME: path.join(dir, "operator-config"),
        META_API_KEY: "test-key",
      };
      for (const [key, value] of Object.entries(env)) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => {
          if (previous === undefined) delete process.env[key];
          else process.env[key] = previous;
        });
      }

      const spawn = role === "reviewer" ? realReviewerSpawn : realDeveloperSpawn;
      await spawn({
        runtime, cwd, sessionId, prompt: "scratch probe", policy: roleCeiling(role), model: null,
        logPath: path.join(dir, "worker.ndjson"), timeoutMs: 5000,
        deckId: "test-deck", agentDeckUrl: TEST_DECK_MCP_URL, grantIssuer: fakeGrantIssuer(),
      });
      const receipt = JSON.parse(fs.readFileSync(path.join(cwd, "receipt.json"), "utf8"));
      const expected = sessionScratchDir(sessionId);
      assert.equal(receipt.TMPDIR, expected);
      assert.equal(receipt.TMP, expected);
      assert.equal(receipt.TEMP, expected);
    });
  }
}
