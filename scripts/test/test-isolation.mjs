import { PRODUCTION_DECK_API_PORT, PRODUCTION_DECK_MCP_PORT } from "./deck-default-ports.mjs";
import { ensureSuiteHome } from "./test-home.mjs";
import { ensureTestScratchRoot } from "./test-scratch.mjs";

/**
 * NOT-802 R1: single Dealer test-isolation guard for every automated entry point.
 *
 * `scripts/run-test-suite.mjs`, `scripts/run-workspace-tests.mjs`,
 * `scripts/verify-baseline-failures.sh`, and every supported direct command
 * (`node --import scripts/test/preload.mjs --import tsx --test <file>`) route
 * through `applyDealerTestIsolation()`. There is no second guard — a direct
 * command that skips the preload still hits the fail-closed TypeScript guard
 * (`NODE_ENV=test` ⇒ enforce) in `deck-isolation.ts`.
 *
 * Untrusted inherited input (NOT-802 R1):
 * - `AGENT_DEALER_TEST_ISOLATION=1` from the parent never skips this function.
 *   Isolation is re-applied unconditionally; the flag only records completion.
 * - `AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS=1` from the parent is
 *   deleted. A test that needs the read-only production-default escape hatch
 *   sets it explicitly after isolation, in-test.
 * - Ambient Deck URLs are stripped to the suite default unless they are the
 *   suite default already or explicitly declared in
 *   `AGENT_DEALER_TEST_ALLOWED_DECK_URLS`. A production loopback URL in the
 *   allowlist is rejected — nothing may declare the live Deck test-owned.
 * - Subprocess Deck ports are pinned to `0` (unreachable) when unset or
 *   production, so children fail closed instead of inheriting the live daemon.
 *
 * NOT-802 R2/R3 side effects live here too so every entry point shares them:
 * suite-owned HOME/XDG/data roots (`test-home.mjs`) and cleared tmux
 * selection (`TMUX`/`TMUX_PANE` deleted, `TMUX_TMPDIR` pinned to the suite).
 */

/** Reserved loopback URL for the suite default — nothing listens here; MCP is API−1. */
export const DEALER_TEST_DEFAULT_DECK_API = "http://127.0.0.1:42221";

/** Suite-default MCP URL (API − 1). Fixture templates use this, never :1110. */
export const DEALER_TEST_DEFAULT_DECK_MCP = "http://127.0.0.1:42220/mcp";

/** Env vars that can carry a Deck URL into a test process or its children. */
export const DECK_URL_ENV_VARS = [
  "AGENT_DECK_API_URL",
  "AGENT_DECK_URL",
  "AGENT_DECK_MCP_URL",
  "MUSE_SMOKE_AGENT_DECK_URL",
];

/** Env vars that pin Deck ports for subprocesses (`0` = unreachable). */
export const DECK_PORT_ENV_VARS = ["AGENT_DECK_BACKEND_PORT", "AGENT_DECK_MCP_PORT"];

let appliedInProcess = false;

export function wasTestIsolationAppliedInProcess() {
  return appliedInProcess;
}

/** Apply process-wide Dealer test isolation (env + scratch + HOME). Idempotent, never skipped. */
export function applyDealerTestIsolation() {
  if (!process.env.NODE_ENV) {
    process.env.NODE_ENV = "test";
  }

  // Inherited escape hatch is untrusted input — a test that needs it opts in
  // explicitly after isolation. Deleting here cannot break a test that sets it
  // in-test, because this runs at preload time, before any test body.
  delete process.env.AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS;

  const allowed = getTestAllowedDeckUrls();

  // Strip ambient Deck URLs to the suite default. Either suite default
  // (API 42221 or MCP 42220) and explicitly allowlisted test-owned endpoints
  // survive; everything else — production loopback included — is replaced,
  // never trusted.
  const suiteDefaults = new Set([
    normalizeEndpoint(DEALER_TEST_DEFAULT_DECK_API),
    normalizeEndpoint(DEALER_TEST_DEFAULT_DECK_MCP),
  ]);
  for (const name of DECK_URL_ENV_VARS) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    if (suiteDefaults.has(normalizeEndpoint(raw)) || allowed.has(normalizeEndpoint(raw))) continue;
    if (name === "AGENT_DECK_API_URL") {
      process.env[name] = DEALER_TEST_DEFAULT_DECK_API;
    } else {
      delete process.env[name];
    }
  }
  if (!process.env.AGENT_DECK_API_URL?.trim()) {
    process.env.AGENT_DECK_API_URL = DEALER_TEST_DEFAULT_DECK_API;
  }

  pinSubprocessDeckPorts();
  const scratchRoot = ensureTestScratchRoot();
  ensureSuiteHome(scratchRoot);
  clearInheritedTmuxSelection();
  process.env.AGENT_DEALER_TEST_ISOLATION = "1";
  appliedInProcess = true;
}

function normalizeEndpoint(raw) {
  try {
    const u = new URL(raw.replace(/\/mcp\/?$/, ""));
    return `${u.protocol}//${u.hostname.toLowerCase()}:${u.port || (u.protocol === "https:" ? "443" : "80")}`;
  } catch {
    return raw;
  }
}

/**
 * Explicitly declared test-owned Deck endpoints (`AGENT_DEALER_TEST_ALLOWED_DECK_URLS`,
 * comma-separated). Each must be http(s) loopback on a non-production port;
 * a production loopback entry is rejected. Empty by default.
 */
export function getTestAllowedDeckUrls() {
  const raw = process.env.AGENT_DEALER_TEST_ALLOWED_DECK_URLS?.trim();
  const out = new Set();
  if (!raw) return out;
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (isProductionDeckUrl(trimmed)) {
      throw new Error(
        `AGENT_DEALER_TEST_ALLOWED_DECK_URLS entry ${trimmed} points at a production Deck port. ` +
          "Nothing may declare the live Deck test-owned.",
      );
    }
    out.add(normalizeEndpoint(trimmed));
  }
  return out;
}

export function isProductionDeckUrl(raw) {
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

export function isLoopbackHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  return h === "localhost" || h === "::1" || h === "0.0.0.0" ||
    /^127\./.test(h) || /^::ffff:(?:7f[0-9a-f]{2}:|127\.)/.test(h);
}

/**
 * Pin subprocess Deck ports to `0` (unreachable) when unset or production.
 * A child that reads these env vars can never reach the live daemon through
 * them; tests that need a live Deck protocol use `startEphemeralDeck` and pass
 * explicit URLs instead of ports.
 */
function pinSubprocessDeckPorts() {
  const pairs = [
    ["AGENT_DECK_BACKEND_PORT", PRODUCTION_DECK_API_PORT],
    ["AGENT_DECK_MCP_PORT", PRODUCTION_DECK_MCP_PORT],
  ];
  for (const [name, productionPort] of pairs) {
    const value = process.env[name]?.trim();
    if (value === undefined || value === "") {
      process.env[name] = "0";
      continue;
    }
    if (Number(value) === productionPort) {
      process.env[name] = "0";
    }
  }
}

/**
 * NOT-802 R3: clear inherited tmux selection so worker fixtures can never
 * attach to the operator's shared server (`/tmp/tmux-1001/default`). Fixtures
 * that invoke tmux must pass an explicit suite-owned `-S` socket
 * (`test-support/tmux-fixture.ts`); `TMUX_TMPDIR` is pinned to the suite so a
 * bare `tmux` without `-S` still stays out of the shared socket dir.
 */
function clearInheritedTmuxSelection() {
  delete process.env.TMUX;
  delete process.env.TMUX_PANE;
  const scratch = process.env.AGENT_DEALER_TEST_SCRATCH_ROOT;
  if (scratch) {
    process.env.TMUX_TMPDIR = scratch;
  } else {
    delete process.env.TMUX_TMPDIR;
  }
}
