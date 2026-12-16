#!/usr/bin/env node
// Expand bare tokens (e.g. `npm test -w packages/server -- routing`) to matching
// `*.test.ts` / `*.test.tsx` files under the workspace, then run them with `tsx --test`.
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path, { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { applyDealerTestIsolation } from "./test/test-isolation.mjs";
import {
  disarmTestScratchSignalTeardown,
  ensureTestScratchRoot,
  recoverAbandonedTestScratch,
  removeTestScratchRoot,
  stopScratchUsersBeforeRemoval,
} from "./test/test-scratch.mjs";
import {
  assertProductionPortSentinelQuiet,
  startProductionPortSentinel,
  stopProductionPortSentinel,
} from "./test/production-port-sentinel.mjs";
import { runNodeTestChild } from "./test/run-node-test-child.mjs";

// NOT-802 R4: reclaim roots abandoned by uncatchably interrupted runs before
// this run allocates its own. Best-effort and ownership-checked.
try {
  const parent = process.env.TMPDIR?.trim() || os.tmpdir();
  const { removed } = recoverAbandonedTestScratch(parent);
  for (const dir of removed) {
    console.log(`[agent-dealer] recovered abandoned test scratch: ${dir}`);
  }
} catch {
  // Recovery is advisory; the run proceeds regardless.
}

applyDealerTestIsolation();
const scratchRoot = ensureTestScratchRoot();

// NOT-802 R4: forward catchable interruptions to the test child and wait for
// its close, so scratch teardown always runs after child processes stop.
// Disarm the preload's immediate signal-exit first — without this the runner
// would exit on SIGTERM instead of waiting for the child tree.
disarmTestScratchSignalTeardown();
const controller = new AbortController();
const forwardSignal = () => controller.abort();
process.on("SIGTERM", forwardSignal);
process.on("SIGINT", forwardSignal);

const repoRoot = dirname(fileURLToPath(import.meta.url));
const preload = join(repoRoot, "test", "preload.mjs");

const cwd = process.cwd();

// Test-only narrowing hook for the NOT-802 R1 acceptance: run exactly these
// files (path-delimiter separated) instead of the argv list, so the real
// `npm run test:unit` entry point (shared build + this runner + the web
// workspace runner) can be exercised end to end with a probe. Loud on purpose.
const SUITE_ONLY_ENV = "AGENT_DEALER_TEST_SUITE_ONLY";
function suiteOnlyOverride() {
  const raw = process.env[SUITE_ONLY_ENV]?.trim();
  if (!raw) return null;
  const files = raw.split(path.delimiter).filter(Boolean);
  console.error(`[agent-dealer] WARNING: ${SUITE_ONLY_ENV} set — running only: ${files.join(", ")}`);
  return files;
}
const patterns = suiteOnlyOverride() ?? process.argv.slice(2);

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
    // NOT-965: include .test.tsx so web component tests (e.g. App.shell) run.
    else if (
      name.endsWith(".test.ts") ||
      name.endsWith(".test.tsx") ||
      name.endsWith(".test.mts") ||
      name.endsWith(".test.mjs")
    ) {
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

let exitCode = 0;

try {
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
        exitCode = 1;
        break;
      }
      files.push(...expanded);
    }
    if (exitCode === 0) {
      files = [...new Set(files)];
    }
  }

  if (exitCode === 0 && files.length === 0) {
    console.error("No test files found");
    exitCode = 1;
  }

  if (exitCode === 0) {
    await startProductionPortSentinel();

    // NOT-1085: same concurrency policy as run-test-suite.mjs — pin file
    // concurrency (AGENT_DEALER_TEST_CONCURRENCY overrides). No
    // --test-force-exit: it drops tests mid-file (see run-test-suite.mjs).
    const rawConcurrency = process.env.AGENT_DEALER_TEST_CONCURRENCY?.trim();
    const parsedConcurrency = rawConcurrency ? Number(rawConcurrency) : NaN;
    const concurrency = `--test-concurrency=${
      Number.isInteger(parsedConcurrency) && parsedConcurrency > 0
        ? parsedConcurrency
        : os.availableParallelism()
    }`;

    // NOT-1085: same per-file timing reporter as run-test-suite.mjs, so the
    // web workspace profile is in the CI log too. Opt out locally with
    // AGENT_DEALER_TEST_NO_FILE_TIMING=1.
    const reporterArgs = process.env.AGENT_DEALER_TEST_NO_FILE_TIMING
      ? []
      : [
          "--test-reporter",
          join(repoRoot, "test", "per-file-timing-reporter.mjs"),
          "--test-reporter-destination",
          "stdout",
          "--test-reporter",
          "spec",
          "--test-reporter-destination",
          "stdout",
        ];

    const result = await runNodeTestChild(
      ["--import", preload, "--import", "tsx", "--test", concurrency, ...reporterArgs, ...files],
      { cwd, env: process.env, signal: controller.signal },
    );

    let sentinelFailed = false;
    try {
      assertProductionPortSentinelQuiet();
    } catch (error) {
      sentinelFailed = true;
      console.error(error instanceof Error ? error.message : String(error));
    }
    await stopProductionPortSentinel();

    exitCode = sentinelFailed ? 1 : (result.status ?? 1);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  exitCode = 1;
  await stopProductionPortSentinel().catch(() => {});
} finally {
  process.removeListener("SIGTERM", forwardSignal);
  process.removeListener("SIGINT", forwardSignal);
  try {
    // NOT-802 R4: never delete scratch under a process that outlived the
    // child's teardown; a kept root fails the run and recovery reclaims it
    // once its recorded survivors exit.
    if (stopScratchUsersBeforeRemoval(scratchRoot)) {
      removeTestScratchRoot(scratchRoot);
    } else {
      exitCode = exitCode || 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    exitCode = exitCode || 1;
  }
}

process.exit(exitCode);