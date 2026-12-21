import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import {
  DEALER_WORKER_SANDBOX_ENV,
  REFUSE_DECK_PORT_SIGNAL_MESSAGE,
  refuseAgentDeckStopArgv,
  refuseFuserDeckPortsArgv,
  refusePkillDeckArgv,
  workerSandboxEnvVars,
} from "./production-deck-guard.js";
import { allowlistedChildEnv } from "../runners/spawn-cli.js";

const worker = { [DEALER_WORKER_SANDBOX_ENV]: "1" };

test("production-deck-guard refuses stop subcommand anywhere in argv", () => {
  assert.equal(refuseAgentDeckStopArgv(["status"], worker), null);
  assert.match(refuseAgentDeckStopArgv(["--json", "stop"], worker) ?? "", /Refusing `agent-deck stop`/);
});

test("NOT-1168: a Node-spawned bash -c with the worker env installs the guarded kill", () => {
  // Default spawn stdio is a socketpair, so bash takes its "remote shell"
  // startup path (sourcing bashrc, not BASH_ENV) unless SHLVL keeps it out.
  // Start from the allowlisted env spawnCli uses, which carries no SHLVL.
  const env: NodeJS.ProcessEnv = {
    ...allowlistedChildEnv({ PATH: process.env.PATH, HOME: process.env.HOME }),
    ...workerSandboxEnvVars(process.env.PATH),
  };
  for (const fn of ["kill", "pkill", "fuser"]) {
    const r = spawnSync("bash", ["-c", `type -t ${fn}`], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "function", `${fn} must be the BASH_ENV guard function, got ${r.stdout.trim()}`);
  }
});

test("production-deck-guard refuses pkill/fuser targeting Deck ports", () => {
  assert.equal(refusePkillDeckArgv(["node"], worker), null);
  assert.equal(refusePkillDeckArgv(["agent-deck"], worker), REFUSE_DECK_PORT_SIGNAL_MESSAGE);
  assert.equal(refusePkillDeckArgv(["-f", "1110"], worker), REFUSE_DECK_PORT_SIGNAL_MESSAGE);
  assert.equal(refuseFuserDeckPortsArgv(["-k", "1110/tcp"], worker), REFUSE_DECK_PORT_SIGNAL_MESSAGE);
  assert.equal(refuseFuserDeckPortsArgv(["1110/tcp"], worker), null);
});