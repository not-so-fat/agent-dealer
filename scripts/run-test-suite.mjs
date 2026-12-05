#!/usr/bin/env node
// Wrap `node --test` with Dealer scratch roots, Deck env isolation, and optional
// production-port sentinels on 1111/1110.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertProductionPortSentinelQuiet,
  startProductionPortSentinel,
  stopProductionPortSentinel,
} from "./test/production-port-sentinel.mjs";
import { runNodeTestChild } from "./test/run-node-test-child.mjs";
import { applyDealerTestIsolation } from "./test/test-isolation.mjs";
import { ensureTestScratchRoot } from "./test/test-scratch.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const preload = path.join(repoRoot, "scripts", "test", "preload.mjs");

applyDealerTestIsolation();
const scratchRoot = ensureTestScratchRoot();

await startProductionPortSentinel();

const nodeArgs = [
  "--import",
  preload,
  "--import",
  "tsx",
  "--test",
  ...process.argv.slice(2),
];

const result = await runNodeTestChild(nodeArgs, {
  cwd: process.cwd(),
  env: process.env,
});

let sentinelFailed = false;
try {
  assertProductionPortSentinelQuiet();
} catch (error) {
  sentinelFailed = true;
  console.error(error instanceof Error ? error.message : String(error));
}

await stopProductionPortSentinel();

if (process.env.AGENT_DEALER_KEEP_TEST_SCRATCH !== "1") {
  try {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  } catch {
    // Best-effort — a test may still hold a handle.
  }
} else {
  console.log(`[agent-dealer] keeping test scratch at ${scratchRoot}`);
}

const exitCode = sentinelFailed ? 1 : (result.status ?? 1);
process.exit(exitCode);