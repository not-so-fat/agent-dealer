import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEALER_WORKER_SANDBOX_ENV,
  REFUSE_DECK_PORT_SIGNAL_MESSAGE,
  refuseAgentDeckStopArgv,
  refuseFuserDeckPortsArgv,
  refusePkillDeckArgv,
} from "./production-deck-guard.js";

const worker = { [DEALER_WORKER_SANDBOX_ENV]: "1" };

test("production-deck-guard refuses stop subcommand anywhere in argv", () => {
  assert.equal(refuseAgentDeckStopArgv(["status"], worker), null);
  assert.match(refuseAgentDeckStopArgv(["--json", "stop"], worker) ?? "", /Refusing `agent-deck stop`/);
});

test("production-deck-guard refuses pkill/fuser targeting Deck ports", () => {
  assert.equal(refusePkillDeckArgv(["node"], worker), null);
  assert.equal(refusePkillDeckArgv(["agent-deck"], worker), REFUSE_DECK_PORT_SIGNAL_MESSAGE);
  assert.equal(refusePkillDeckArgv(["-f", "1110"], worker), REFUSE_DECK_PORT_SIGNAL_MESSAGE);
  assert.equal(refuseFuserDeckPortsArgv(["-k", "1110/tcp"], worker), REFUSE_DECK_PORT_SIGNAL_MESSAGE);
  assert.equal(refuseFuserDeckPortsArgv(["1110/tcp"], worker), null);
});