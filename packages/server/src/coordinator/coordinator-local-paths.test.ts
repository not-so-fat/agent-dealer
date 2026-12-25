// packages/server/src/coordinator/coordinator-local-paths.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { resolveDataDir } from "../data-dir.js";
import { getDataDir } from "../db/index.js";
import { coordinatorLocalPaths, redactCoordinatorLocalPaths } from "./coordinator-local-paths.js";

test("data dir resolution is shared: resolveDataDir, getDataDir and coordinatorLocalPaths agree", () => {
  // The pure resolver: the env override wins verbatim (`??` semantics — an
  // empty string is kept, not replaced), otherwise `<home>/.agent-dealer`.
  assert.equal(resolveDataDir({ AGENT_DEALER_HOME: "/x/dealer" }, "/home/agent"), "/x/dealer");
  assert.equal(resolveDataDir({}, "/home/agent"), path.join("/home/agent", ".agent-dealer"));
  assert.equal(resolveDataDir({ AGENT_DEALER_HOME: "" }, "/home/agent"), "");

  // Redaction (prompt building) and the live data directory resolve through
  // the same pure function, so the paths redacted out of carried text can
  // never drift from the paths the self-contained prompt guard forbids.
  assert.equal(coordinatorLocalPaths().homeDir, os.homedir());
  assert.equal(coordinatorLocalPaths().dataDir, resolveDataDir());
  assert.equal(getDataDir(), resolveDataDir());

  const text = `failed under ${os.homedir()}/work, state in ${resolveDataDir()}/dealer.db`;
  assert.equal(redactCoordinatorLocalPaths(text), "failed under ~/work, state in <dealer-data>/dealer.db");
});
