#!/usr/bin/env node

import { installNodeHardening } from "./node-hardening.js";
import { runCli } from "./index.js";

// NOT-370: install before any fetch/probe path can run.
installNodeHardening();

runCli(process.argv)
  .then(async (code) => {
    await flushStreams();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(err instanceof Error ? err.message : err);
    await flushStreams();
    process.exit(1);
  });

/**
 * Flush piped stdout/stderr before exiting. `process.exit()` drops async
 * pipe writes that have not drained yet, silently truncating large JSON
 * output at the OS pipe buffer (8192 bytes on macOS — the dev-review CLI
 * integration fixture failed organically once `issue show` output crossed
 * it). An empty write's callback is queued behind every prior write, so
 * awaiting both callbacks guarantees the streams have drained.
 */
async function flushStreams(): Promise<void> {
  const flush = (stream: NodeJS.WriteStream): Promise<void> =>
    new Promise((resolve) => stream.write("", () => resolve()));
  await Promise.all([flush(process.stdout), flush(process.stderr)]);
}
