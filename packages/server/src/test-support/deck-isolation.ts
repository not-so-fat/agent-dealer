// NOT-772: fail fast before any test connects to the developer's loopback Deck.

/** Shipped Agent Deck API port — sync with `scripts/test/deck-default-ports.mjs`. */
export const PRODUCTION_DECK_API_PORT = 1111;
/** Shipped Agent Deck MCP port (API − 1). */
export const PRODUCTION_DECK_MCP_PORT = 1110;

export class ProductionDeckEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductionDeckEndpointError";
  }
}

export function isDealerTestIsolation(): boolean {
  return process.env.AGENT_DEALER_TEST_ISOLATION === "1";
}

/** Read-only escape hatch for tests that assert production default resolution without I/O. */
export function allowProductionDeckEndpointsInTest(): boolean {
  return process.env.AGENT_DEALER_ALLOW_PRODUCTION_DECK_ENDPOINTS === "1";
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

/** Throw before connect/fetch when a test would reach the shipped Deck ports. */
export function assertDeckEndpointAllowedForTests(raw: string, label = "Agent Deck endpoint"): void {
  if (!isDealerTestIsolation() || allowProductionDeckEndpointsInTest()) {
    return;
  }
  const { host, port } = parseHttpEndpoint(raw.replace(/\/mcp\/?$/, ""));
  if (isProductionDeckLoopbackEndpoint(host, port)) {
    throw new ProductionDeckEndpointError(
      `${label} ${raw} resolves to the production Deck loopback port ${port}. ` +
        "Tests must use an isolated URL (see scripts/test/preload.mjs) or an ephemeral fixture.",
    );
  }
}