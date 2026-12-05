#!/usr/bin/env node
// Expand bare tokens (e.g. `npm test -w packages/server -- routing`) to matching
// `*.test.ts` files under the workspace, then run them with `tsx --test`.
import fs from "node:fs";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { applyDealerTestIsolation } from "./test/test-isolation.mjs";
import { ensureTestScratchRoot } from "./test/test-scratch.mjs";
import {
  assertProductionPortSentinelQuiet,
  startProductionPortSentinel,
  stopProductionPortSentinel,
} from "./test/production-port-sentinel.mjs";
import { runNodeTestChild } from "./test/run-node-test-child.mjs";

applyDealerTestIsolation();
const scratchRoot = ensureTestScratchRoot();

const repoRoot = dirname(fileURLToPath(import.meta.url));
const preload = join(repoRoot, "test", "preload.mjs");

const cwd = process.cwd();
const patterns = process.argv.slice(2);

function walkTestFiles(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === "dist") continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkTestFiles(full, out);
    else if (name.endsWith(".test.ts") || name.endsWith(".test.mts") || name.endsWith(".test.mjs")) {
      out.push(full);
    }
  }
  return out;
}

function expand(token) {
  if (existsSync(token) && statSync(token).isFile()) return [token];
  const all = walkTestFiles(join(cwd, "src")).concat(walkTestFiles(cwd));
  const needle = token.toLowerCase();
  const hits = all.filter((f) => {
    const rel = relative(cwd, f).toLowerCase();
    return rel.includes(needle) || f.toLowerCase().includes(needle);
  });
  // Prefer coordinator/src matches over accidental root hits when both exist.
  const unique = [...new Set(hits)];
  return unique;
}

let files;
if (patterns.length === 0) {
  files = walkTestFiles(join(cwd, "src"));
  if (files.length === 0) files = walkTestFiles(cwd);
} else {
  files = [];
  for (const p of patterns) {
    const expanded = expand(p);
    if (expanded.length === 0) {
      console.error(`No test files matched: ${p}`);
      process.exit(1);
    }
    files.push(...expanded);
  }
  files = [...new Set(files)];
}

if (files.length === 0) {
  console.error("No test files found");
  process.exit(1);
}

await startProductionPortSentinel();

const result = await runNodeTestChild(
  ["--import", preload, "--import", "tsx", "--test", ...files],
  { cwd, env: process.env },
);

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
