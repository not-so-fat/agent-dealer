// NOT-802 R2: suite-owned HOME/XDG and data roots for automated tests (TypeScript side).
//
// The preload (`scripts/test/test-home.mjs`) owns the actual redirection; this
// module lets test bodies assert isolation and resolve owned roots without
// shelling out. Automated fixtures must resolve every user-writable root
// through here (or the env it verifies), never through the operator HOME.

import path from "node:path";

export interface SuiteHome {
  home: string;
  configHome: string;
  dataHome: string;
  stateHome: string;
  cacheHome: string;
  dealerHome: string;
  deckHome: string;
  codexHome: string;
  cursorHome: string;
  claudeMcpConfig: string;
  /** Operator HOME before isolation (for canary tests). Empty when unknown. */
  outerHome: string;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is unset — test isolation did not apply (see scripts/test/preload.mjs)`);
  }
  return value;
}

/** Owned roots as redirected by the preload. Throws when isolation did not apply. */
export function getSuiteHome(): SuiteHome {
  return {
    home: required("HOME"),
    configHome: required("XDG_CONFIG_HOME"),
    dataHome: required("XDG_DATA_HOME"),
    stateHome: required("XDG_STATE_HOME"),
    cacheHome: required("XDG_CACHE_HOME"),
    dealerHome: required("AGENT_DEALER_HOME"),
    deckHome: required("AGENT_DECK_HOME"),
    codexHome: required("CODEX_HOME"),
    cursorHome: required("CURSOR_INDIVIDUAL_HOME"),
    claudeMcpConfig: required("CLAUDE_MCP_CONFIG"),
    outerHome: process.env.AGENT_DEALER_TEST_OUTER_HOME ?? "",
  };
}

/** True when every owned root points under the suite scratch root. */
export function assertSuiteHomeIsolated(): void {
  const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT?.trim();
  if (!scratch) {
    throw new Error("AGENT_DEALER_TEST_SCRATCH_ROOT is unset — call ensureTestScratchRoot() first.");
  }
  const suite = getSuiteHome();
  const roots: Record<string, string> = {
    HOME: suite.home,
    XDG_CONFIG_HOME: suite.configHome,
    XDG_DATA_HOME: suite.dataHome,
    XDG_STATE_HOME: suite.stateHome,
    XDG_CACHE_HOME: suite.cacheHome,
    AGENT_DEALER_HOME: suite.dealerHome,
    AGENT_DECK_HOME: suite.deckHome,
    CODEX_HOME: suite.codexHome,
    CURSOR_INDIVIDUAL_HOME: suite.cursorHome,
    CLAUDE_MCP_CONFIG: suite.claudeMcpConfig,
  };
  for (const [name, value] of Object.entries(roots)) {
    const rel = path.relative(scratch, value);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`${name}=${value} escapes the suite scratch root ${scratch}`);
    }
  }
  if (!suite.outerHome) {
    throw new Error("AGENT_DEALER_TEST_OUTER_HOME is unset — the outer HOME was not preserved");
  }
  if (path.resolve(suite.home) === path.resolve(suite.outerHome)) {
    throw new Error("suite HOME equals the outer HOME — isolation did not apply");
  }
}
