import { PRODUCTION_DECK_API_PORT, PRODUCTION_DECK_MCP_PORT } from "./deck-default-ports.mjs";
import { ensureTestScratchRoot } from "./test-scratch.mjs";

/**
 * Reserved loopback URL for the suite default — nothing listens here; MCP is API−1.
 * Tests that need a live Deck protocol use `startEphemeralDeck` in test-support.
 */
export const DEALER_TEST_DEFAULT_DECK_API = "http://127.0.0.1:42221";

/** Apply process-wide Dealer test isolation (env + scratch). Idempotent. */
export function applyDealerTestIsolation() {
  if (process.env.AGENT_DEALER_TEST_ISOLATION === "1") {
    return;
  }
  ensureTestScratchRoot();
  process.env.AGENT_DEALER_TEST_ISOLATION = "1";
  if (!process.env.NODE_ENV) {
    process.env.NODE_ENV = "test";
  }

  // Pin Agent Deck away from the developer daemon before any intake_settings seed.
  const explicit = process.env.AGENT_DECK_API_URL?.trim();
  if (explicit && isProductionDeckUrl(explicit)) {
    throw new Error(
      `AGENT_DECK_API_URL=${explicit} points at a production Deck port. ` +
        "Unset it or use a non-production loopback port for this test run.",
    );
  }
  if (!explicit) {
    process.env.AGENT_DECK_API_URL = DEALER_TEST_DEFAULT_DECK_API;
  }

  assertUnreachableDeckPortsPinned();
}

function isProductionDeckUrl(raw) {
  try {
    const u = new URL(raw);
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    if (!isLoopbackHost(u.hostname)) {
      return false;
    }
    return port === PRODUCTION_DECK_API_PORT || port === PRODUCTION_DECK_MCP_PORT;
  } catch {
    return false;
  }
}

function isLoopbackHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  return h === "localhost" || h === "::1" || h === "0.0.0.0" ||
    /^127\./.test(h) || /^::ffff:(?:7f[0-9a-f]{2}:|127\.)/.test(h);
}

/**
 * When subprocesses inherit production Deck port env vars they can reach the live daemon.
 * Require explicit non-defaults (agent-deck pattern: port 0 is unreachable).
 */
function assertUnreachableDeckPortsPinned() {
  const pairs = [
    ["AGENT_DECK_BACKEND_PORT", PRODUCTION_DECK_API_PORT],
    ["AGENT_DECK_MCP_PORT", PRODUCTION_DECK_MCP_PORT],
  ];
  for (const [name, productionPort] of pairs) {
    const value = process.env[name];
    if (value === undefined || value === "") {
      continue;
    }
    if (Number(value) === productionPort) {
      throw new Error(
        `${name}=${value} is the developer's own Deck. Test runs must not inherit production Deck ports.`,
      );
    }
  }
}
