#!/usr/bin/env node
// Wrap `node --test` with Dealer scratch roots, Deck env isolation, and optional
// production-port sentinels on 1111/1110.
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  assertProductionPortSentinelQuiet,
  startProductionPortSentinel,
  stopProductionPortSentinel,
} from "./test/production-port-sentinel.mjs";
import { supportsNativeTransformTypes } from "./test/native-ts-support.mjs";
import { runNodeTestChild } from "./test/run-node-test-child.mjs";
import { applyDealerTestIsolation } from "./test/test-isolation.mjs";
import {
  disarmTestScratchSignalTeardown,
  ensureTestScratchRoot,
  recoverAbandonedTestScratch,
  removeTestScratchRoot,
  stopScratchUsersBeforeRemoval,
} from "./test/test-scratch.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const preload = path.join(repoRoot, "scripts", "test", "preload.mjs");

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

// NOT-802 R4: reclaim roots abandoned by uncatchably interrupted runs before
// this run allocates its own. Best-effort and ownership-checked — never fails
// the suite start.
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

let exitCode = 0;

try {
  await startProductionPortSentinel();

  // NOT-1085: pin file concurrency explicitly (default: availableParallelism;
  // AGENT_DEALER_TEST_CONCURRENCY overrides for local tuning). Deliberately
  // NOT --test-force-exit: measured on routing.test.ts it exits files
  // mid-suite at random points (67 -> 40-55 tests), silently dropping tests.
  // The post-test process hang it was meant to cure is fixed at the source:
  // uncleared deadline timers in outbound-delivery.ts/reflect-authority.ts
  // kept processes alive for their full timeout after tests had finished.
  const rawConcurrency = process.env.AGENT_DEALER_TEST_CONCURRENCY?.trim();
  const parsedConcurrency = rawConcurrency ? Number(rawConcurrency) : NaN;
  const concurrency = `--test-concurrency=${
    Number.isInteger(parsedConcurrency) && parsedConcurrency > 0
      ? parsedConcurrency
      : os.availableParallelism()
  }`;

  // NOT-1085: alongside the default spec reporter, print per-file durations
  // (slowest first) from node's per-file summary events, so the CI Unit
  // tests log is itself the after-profile. Opt out locally with
  // AGENT_DEALER_TEST_NO_FILE_TIMING=1.
  const reporterArgs = process.env.AGENT_DEALER_TEST_NO_FILE_TIMING
    ? []
    : [
        "--test-reporter",
        path.join(repoRoot, "scripts", "test", "per-file-timing-reporter.mjs"),
        "--test-reporter-destination",
        "stdout",
        "--test-reporter",
        "spec",
        "--test-reporter-destination",
        "stdout",
      ];

  // NOT-1085: load TypeScript with Node's native transform-types plus the
  // .js→.ts resolve hook (scripts/test/ts-native-*.mjs) instead of tsx.
  // Measured locally on packages/shared small files: 1.93s → 1.35s for an
  // 8-file bunch at concurrency 4 (tsx loader startup per file child is
  // pure overhead here; this suite has no .tsx/JSX imports — the web
  // workspace runner keeps tsx for its .tsx tests). Transform-types (not
  // strip-only) covers parameter properties/enums in server sources.
  // The flag exists only on Node 22.6+; this repo supports Node >=20
  // (package `engines`), where it is a fatal "bad option". Auto-detect by
  // probing the running node (scripts/test/native-ts-support.mjs) and fall
  // back to tsx when unsupported — no manual opt-out needed on Node 20/21.
  // AGENT_DEALER_TEST_NO_NATIVE_TS=1 forces the tsx fallback on any Node.
  const useNativeTs =
    !process.env.AGENT_DEALER_TEST_NO_NATIVE_TS && supportsNativeTransformTypes();
  const tsLoaderArgs = !useNativeTs
    ? ["--import", "tsx"]
    : [
        "--experimental-transform-types",
        "--disable-warning=ExperimentalWarning",
        "--import",
        path.join(repoRoot, "scripts", "test", "ts-native-register.mjs"),
      ];

  const nodeArgs = [
    "--import",
    preload,
    ...tsLoaderArgs,
    "--test",
    concurrency,
    ...reporterArgs,
    ...(suiteOnlyOverride() ?? process.argv.slice(2)),
  ];

  const result = await runNodeTestChild(nodeArgs, {
    cwd: process.cwd(),
    env: process.env,
    signal: controller.signal,
  });

  let sentinelFailed = false;
  try {
    assertProductionPortSentinelQuiet();
  } catch (error) {
    sentinelFailed = true;
    console.error(error instanceof Error ? error.message : String(error));
  }

  await stopProductionPortSentinel();

  exitCode = sentinelFailed ? 1 : (result.status ?? 1);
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
