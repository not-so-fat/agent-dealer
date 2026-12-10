import fs from "node:fs";
import path from "node:path";

/**
 * NOT-802 R2: suite-owned HOME/XDG and data roots for automated tests.
 *
 * Automated tests and their children must never read or write the operator's
 * real HOME (`~/.agent-deck`, `~/leaders`, dotenv/auth canaries). Every entry
 * point that applies Dealer test isolation redirects these roots under the
 * suite scratch root:
 *
 * - HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME, XDG_CACHE_HOME
 * - AGENT_DEALER_HOME (Dealer DB + temporal state)
 * - AGENT_DECK_HOME (Deck client data)
 * - CODEX_HOME, CURSOR_INDIVIDUAL_HOME (client credential roots)
 * - CLAUDE_MCP_CONFIG (Claude MCP config file path)
 *
 * Idempotent within a process. The outer HOME is preserved in
 * AGENT_DEALER_TEST_OUTER_HOME for canary tests that prove it stayed unread.
 */

let cachedHome = null;

export function ensureSuiteHome(scratchRoot) {
  if (cachedHome) {
    return cachedHome;
  }
  if (!scratchRoot) {
    throw new Error("ensureSuiteHome requires the suite scratch root");
  }
  if (!process.env.AGENT_DEALER_TEST_OUTER_HOME) {
    process.env.AGENT_DEALER_TEST_OUTER_HOME = process.env.HOME ?? "";
  }

  const home = path.join(scratchRoot, "home");
  const configHome = path.join(home, ".config");
  const dataHome = path.join(home, ".local", "share");
  const stateHome = path.join(home, ".local", "state");
  const cacheHome = path.join(home, ".cache");
  const dealerHome = path.join(scratchRoot, "dealer-home");
  const deckHome = path.join(scratchRoot, "deck-home");
  const codexHome = path.join(scratchRoot, "codex-home");
  const cursorHome = path.join(scratchRoot, "cursor-home");
  const claudeMcpConfig = path.join(configHome, "claude-mcp.json");

  for (const dir of [home, configHome, dataHome, stateHome, cacheHome, dealerHome, deckHome, codexHome, cursorHome]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Private HOME: every suite-owned root — the scratch root itself, HOME, the
  // XDG configuration/data roots, and the Dealer/Deck/client data roots — is
  // mode 0700 regardless of the process umask (022 would otherwise leave HOME
  // and XDG dirs at 0755). mkdir's mode is masked by the umask, so chmod after.
  for (const dir of [scratchRoot, home, configHome, dataHome, stateHome, cacheHome, dealerHome, deckHome, codexHome, cursorHome]) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort on filesystems without POSIX modes.
    }
  }

  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.XDG_DATA_HOME = dataHome;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.XDG_CACHE_HOME = cacheHome;
  process.env.AGENT_DEALER_HOME = dealerHome;
  process.env.AGENT_DECK_HOME = deckHome;
  process.env.CODEX_HOME = codexHome;
  process.env.CURSOR_INDIVIDUAL_HOME = cursorHome;
  process.env.CLAUDE_MCP_CONFIG = claudeMcpConfig;

  cachedHome = {
    home,
    configHome,
    dataHome,
    stateHome,
    cacheHome,
    dealerHome,
    deckHome,
    codexHome,
    cursorHome,
    claudeMcpConfig,
  };
  return cachedHome;
}

export function getSuiteHome() {
  return cachedHome;
}

/** True when every owned root points under the suite scratch root. */
export function assertSuiteHomeIsolated() {
  const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT;
  if (!scratch) {
    throw new Error("AGENT_DEALER_TEST_SCRATCH_ROOT is unset — call ensureTestScratchRoot() first.");
  }
  const roots = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    AGENT_DEALER_HOME: process.env.AGENT_DEALER_HOME,
    AGENT_DECK_HOME: process.env.AGENT_DECK_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    CURSOR_INDIVIDUAL_HOME: process.env.CURSOR_INDIVIDUAL_HOME,
  };
  for (const [name, value] of Object.entries(roots)) {
    if (!value) {
      throw new Error(`${name} is unset under test isolation`);
    }
    const rel = path.relative(scratch, value);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`${name}=${value} escapes the suite scratch root ${scratch}`);
    }
  }
  const mcp = process.env.CLAUDE_MCP_CONFIG;
  if (!mcp) {
    throw new Error("CLAUDE_MCP_CONFIG is unset under test isolation");
  }
  const rel = path.relative(scratch, mcp);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`CLAUDE_MCP_CONFIG=${mcp} escapes the suite scratch root ${scratch}`);
  }
}
