#!/usr/bin/env node
// NOT-1398: reusable CI entry for the REAL Runner dispatcher + node.
//
// The default suite cannot install the private agent-runner package, so
// `runner-dispatcher.test.ts` exercises the wire contract through a
// faithful fake dispatcher/node with real stub `claude`/`codex`
// processes on PATH. This entry is the counterpart for a host that has
// the real binary (the box, or a future self-hosted lane): it pins the
// binary version, then runs the real dispatcher's own fixture mode —
// real dispatcher + real node + real launch-adapter wiring in-process —
// and fails loudly on any drift instead of silently testing the wrong
// binary.
//
//   npm run check:runner-real
//
// Version pin: AGENT_DEALER_RUNNER_EXPECTED_VERSION, default "0.5.15"
// (the box Runner the NOT-1398 fixture was pinned against; bump the
// default in the same change that upgrades the box binary). A mismatch
// is a hard failure — set the env override only to run this entry
// against a deliberately different pinned binary.
//
// Missing binary: hard failure by default (an entry that silently passes
// proves nothing). Set AGENT_DEALER_RUNNER_REAL_ALLOW_MISSING=1 to warn
// and exit 0 on hosts without the real Runner (e.g. GitHub-hosted CI).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EXPECTED_RUNNER_VERSION = "0.5.15";

/** Parse `agent-runner --version` output ("agent-runner 0.5.15") to "0.5.15". */
export function parseRunnerVersion(output) {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(String(output ?? ""));
  return match ? match[1] : null;
}

function resolveBinary(env) {
  return env.AGENT_DEALER_RUNNER_BIN?.trim() || env.AGENT_RUNNER_BIN?.trim() || "agent-runner";
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const allowMissing = env.AGENT_DEALER_RUNNER_REAL_ALLOW_MISSING === "1" || argv.includes("--allow-missing");
  const expected = env.AGENT_DEALER_RUNNER_EXPECTED_VERSION?.trim() || EXPECTED_RUNNER_VERSION;
  const bin = resolveBinary(env);
  const run = (args, opts = {}) =>
    execFileSync(bin, args, { encoding: "utf8", timeout: 60_000, ...opts });

  let versionOutput;
  try {
    versionOutput = run(["--version"]);
  } catch (err) {
    const code = err?.code;
    // ENOENT: binary not on PATH at all. Any other spawn failure is real.
    if (code === "ENOENT" && allowMissing) {
      console.warn(`WARNING: agent-runner binary not found (${bin}); AGENT_DEALER_RUNNER_REAL_ALLOW_MISSING=1 — skipping real Runner check`);
      return 0;
    }
    console.error(`runner real check FAILED: cannot run ${bin} --version (${code ?? err?.message ?? err})`);
    return 1;
  }
  const actual = parseRunnerVersion(versionOutput);
  if (!actual) {
    console.error(`runner real check FAILED: unparseable agent-runner version output: ${String(versionOutput).trim()}`);
    return 1;
  }
  if (actual !== expected) {
    console.error(
      `runner real check FAILED: pinned Runner version mismatch — expected ${expected}, binary reports ${actual}. ` +
      `The fixture contract is pinned to ${expected}; upgrade/downgrade the binary or set AGENT_DEALER_RUNNER_EXPECTED_VERSION deliberately.`
    );
    return 1;
  }
  console.log(`runner real check: ${bin} is Runner ${actual} (pinned ${expected})`);

  try {
    const protocol = run(["protocol"]).trim();
    if (!protocol.includes(`agent-runner/${actual}`)) {
      console.error(`runner real check FAILED: protocol output ${JSON.stringify(protocol)} does not name agent-runner/${actual}`);
      return 1;
    }
    console.log(`runner real check: protocol ${protocol}`);
  } catch (err) {
    console.error(`runner real check FAILED: ${bin} protocol failed (${err?.message ?? err})`);
    return 1;
  }

  // Real dispatcher + real node via the binary's own fixture mode: an
  // in-memory dispatcher, the golden job, and the production worker
  // wiring (claim -> launch -> cleanup -> fenced completion). Run in a
  // scratch cwd so the fixture's result artifact never lands in the repo.
  const scratch = mkdtempSync(path.join(os.tmpdir(), "dealer-runner-real-"));
  try {
    const out = run(["node", "run-one", "--fixture"], { cwd: scratch });
    const firstLine = String(out).split("\n").find((line) => line.trim().startsWith("{"));
    const outcome = firstLine ? JSON.parse(firstLine) : null;
    if (!outcome || outcome.status !== "completed") {
      console.error(`runner real check FAILED: node run-one --fixture did not complete: ${String(out).slice(0, 400)}`);
      return 1;
    }
    console.log(`runner real check: node run-one --fixture completed (${outcome.jobId}, eventsAppended=${outcome.eventsAppended ?? "?"})`);
  } catch (err) {
    console.error(`runner real check FAILED: node run-one --fixture failed (${err?.message ?? err})`);
    return 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  console.log("runner real check ok: pinned real Runner dispatcher + node fixture passed");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exit(main());
}
