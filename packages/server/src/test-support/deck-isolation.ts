// NOT-772: fail fast before any test connects to the developer's loopback Deck.
// NOT-802 R1: the same guard for every automated entry point — direct commands
// that skip the preload still enforce via NODE_ENV=test (fail closed), ambient
// URLs are stripped by the preload, and only declared test-owned endpoints
// survive, including after HTTP redirects (see fetchDeckAllowed).

/** Shipped Agent Deck API port — sync with `scripts/test/deck-default-ports.mjs`. */
export const PRODUCTION_DECK_API_PORT = 1111;
/** Shipped Agent Deck MCP port (API − 1). */
export const PRODUCTION_DECK_MCP_PORT = 1110;

/** Suite-default Deck API URL — sync with `scripts/test/test-isolation.mjs`. */
export const DEALER_TEST_DEFAULT_DECK_API = "http://127.0.0.1:42221";
/** Suite-default Deck MCP URL (API − 1). Fixture templates use this. */
export const DEALER_TEST_DEFAULT_DECK_MCP = "http://127.0.0.1:42220/mcp";

export class ProductionDeckEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductionDeckEndpointError";
  }
}

export function isDealerTestIsolation(): boolean {
  return process.env.AGENT_DEALER_TEST_ISOLATION === "1";
}

/**
 * True when the Deck guard must enforce. The preload sets
 * `AGENT_DEALER_TEST_ISOLATION=1`, but a direct command that skips the preload
 * still enforces when `NODE_ENV=test` — there is no unguarded test entry point.
 */
export function isDeckGuardActive(): boolean {
  return isDealerTestIsolation() || process.env.NODE_ENV === "test";
}

/**
 * In-process opt-in only. The escape hatch used to be the environment
 * variable `AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS=1`, but environment
 * is inherited: a direct command without the preload (guard active through
 * NODE_ENV=test) would have trusted a parent's value and reached 1110/1111.
 * The variable is now ignored everywhere; a test that must assert production
 * default resolution without I/O calls `optInProductionDeckEndpointsForThisProcess()`
 * in its own body, which no child process can inherit.
 */
let productionDeckEndpointsOptIn = false;

export function optInProductionDeckEndpointsForThisProcess(enabled = true): void {
  productionDeckEndpointsOptIn = enabled;
}

export function allowProductionDeckEndpointsInTest(): boolean {
  return productionDeckEndpointsOptIn;
}

function normalizeHost(host: string): string {
  const h = host.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) {
    return h.slice(1, -1);
  }
  return h;
}

export function isLoopbackHost(host: string): boolean {
  const h = normalizeHost(host).replace(/\.$/, "");
  return h === "localhost" || h === "::1" || h === "0.0.0.0" ||
    /^127\./.test(h) || /^::ffff:(?:7f[0-9a-f]{2}:|127\.)/.test(h);
}

export function parseHttpEndpoint(raw: string): { host: string; port: number } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ProductionDeckEndpointError(`Invalid Agent Deck URL: ${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new ProductionDeckEndpointError(`Agent Deck URL must be http(s): ${raw}`);
  }
  const port = u.port
    ? Number(u.port)
    : u.protocol === "https:"
      ? 443
      : 80;
  if (!Number.isInteger(port) || port <= 0) {
    throw new ProductionDeckEndpointError(`Agent Deck URL has an invalid port: ${raw}`);
  }
  return { host: u.hostname, port };
}

export function isProductionDeckLoopbackEndpoint(host: string, port: number): boolean {
  if (!isLoopbackHost(host)) {
    return false;
  }
  return port === PRODUCTION_DECK_API_PORT || port === PRODUCTION_DECK_MCP_PORT;
}

function normalizeEndpoint(raw: string): string {
  try {
    const u = new URL(raw.replace(/\/mcp\/?$/, ""));
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    return `${u.protocol}//${u.hostname.toLowerCase()}:${port}`;
  } catch {
    return raw;
  }
}

const registeredTestOwnedEndpoints = new Set<string>();

/**
 * Declare one more test-owned Deck endpoint in-process (ephemeral fixtures
 * call this on start). Complements the `AGENT_DEALER_TEST_ALLOWED_DECK_URLS`
 * env allowlist. Production loopback is never accepted.
 */
export function registerTestOwnedDeckUrl(raw: string): void {
  const { host, port } = parseHttpEndpoint(raw.replace(/\/mcp\/?$/, ""));
  if (isProductionDeckLoopbackEndpoint(host, port)) {
    throw new ProductionDeckEndpointError(
      `Refusing to declare production Deck endpoint test-owned: ${raw}`,
    );
  }
  registeredTestOwnedEndpoints.add(normalizeEndpoint(raw));
}

/** In-process registrations only (env allowlist is read separately). For tests. */
export function listRegisteredTestOwnedDeckUrls(): string[] {
  return [...registeredTestOwnedEndpoints];
}

export function clearRegisteredTestOwnedDeckUrlsForTests(): void {
  registeredTestOwnedEndpoints.clear();
}

/** Explicitly declared test-owned endpoints (env allowlist + in-process). */
export function getTestOwnedDeckUrls(): Set<string> {
  const out = new Set<string>(registeredTestOwnedEndpoints);
  const raw = process.env.AGENT_DEALER_TEST_ALLOWED_DECK_URLS?.trim();
  if (raw) {
    for (const entry of raw.split(",")) {
      const trimmed = entry.trim();
      if (trimmed) out.add(normalizeEndpoint(trimmed));
    }
  }
  return out;
}

/**
 * True when `raw` is a declared test-owned endpoint: either suite default
 * (API 42221 or MCP 42220), an env-allowlisted URL, or an in-process
 * registration (ephemeral fixtures). Loopback fixtures need the same
 * declaration as any other host — there is no implicit loopback allow.
 */
export function isTestOwnedDeckEndpoint(raw: string): boolean {
  const normalized = normalizeEndpoint(raw);
  if (normalized === normalizeEndpoint(DEALER_TEST_DEFAULT_DECK_API)) return true;
  if (normalized === normalizeEndpoint(DEALER_TEST_DEFAULT_DECK_MCP)) return true;
  return getTestOwnedDeckUrls().has(normalized);
}

/**
 * Throw before connect/fetch when a test would reach anything but a declared
 * test-owned endpoint. Enforces whenever the guard is active (isolation flag
 * OR NODE_ENV=test), so direct commands without the preload are still
 * guarded. Every host needs the same declaration — the suite default, an
 * `AGENT_DEALER_TEST_ALLOWED_DECK_URLS` entry, or `registerTestOwnedDeckUrl()`
 * — including loopback fixtures and redirect targets. An allowed fixture that
 * redirects to an undeclared localhost service is refused before connecting.
 */
export function assertDeckEndpointAllowedForTests(raw: string, label = "Agent Deck endpoint"): void {
  if (!isDeckGuardActive() || allowProductionDeckEndpointsInTest()) {
    return;
  }
  const { host, port } = parseHttpEndpoint(raw.replace(/\/mcp\/?$/, ""));
  if (isProductionDeckLoopbackEndpoint(host, port)) {
    throw new ProductionDeckEndpointError(
      `${label} ${raw} resolves to the production Deck loopback port ${port}. ` +
        "Tests must use an isolated URL (see scripts/test/preload.mjs) or an ephemeral fixture.",
    );
  }
  if (!isTestOwnedDeckEndpoint(raw)) {
    throw new ProductionDeckEndpointError(
      `${label} ${raw} is not a declared test-owned endpoint. ` +
        "Declare it in AGENT_DEALER_TEST_ALLOWED_DECK_URLS, register it via registerTestOwnedDeckUrl(), " +
        "or use the suite default (http://127.0.0.1:42221).",
    );
  }
}

/**
 * `FetchLike` for Agent Deck MCP transports. The MCP SDK performs its own HTTP
 * requests (POST, SSE GET, auth) and follows redirects internally without
 * re-checking, so passing plain `fetch` would let a declared fixture redirect
 * an MCP connection to an undeclared or production listener. This delegates to
 * `fetchDeckAllowed`, enforcing the guard on the initial URL and every
 * redirect hop. Production behavior is unchanged (plain fetch).
 */
export async function deckGuardedFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const raw = typeof url === "string" ? url : url.toString();
  return fetchDeckAllowed(raw, init, "Agent Deck MCP");
}

/**
 * Fetch a Deck URL while enforcing the guard on every redirect hop. `fetch`
 * follows redirects internally without re-checking, so a test-owned URL that
 * 302s to the live Deck would escape `assertDeckEndpointAllowedForTests` —
 * this follows manually (up to 5 hops) and asserts each hop. Throws
 * `ProductionDeckEndpointError` before any connection to a blocked endpoint.
 */
export async function fetchDeckAllowed(
  raw: string,
  init: RequestInit = {},
  label = "Agent Deck endpoint",
): Promise<Response> {
  // Production behavior is unchanged: plain fetch with default redirect handling.
  if (!isDeckGuardActive() || allowProductionDeckEndpointsInTest()) {
    return fetch(raw, init);
  }
  let current = raw;
  for (let hop = 0; hop <= 5; hop++) {
    assertDeckEndpointAllowedForTests(current, hop === 0 ? label : `${label} (redirect hop ${hop})`);
    const res = await fetch(current, { ...init, redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      const next = new URL(location, current).toString();
      await res.arrayBuffer().catch(() => undefined);
      current = next;
      continue;
    }
    return res;
  }
  throw new ProductionDeckEndpointError(`${label} ${raw} exceeded 5 redirects`);
}
