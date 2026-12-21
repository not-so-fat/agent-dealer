// packages/server/src/config/remote-auth.ts
//
// NOT-1307: authenticated Dealer API access before remote binding.
//
// The server binds loopback (127.0.0.1) by default and needs no credential
// there — local CLI/UI compatibility is preserved. Binding any non-loopback
// AGENT_DEALER_HOST requires AGENT_DEALER_API_TOKEN at startup (checked before
// listen), and non-loopback /api callers must then present it as a Bearer
// token. Without a configured token, non-loopback callers are denied outright
// (fail closed), so remote access stays disabled by default. The configured
// token is never logged, echoed, or included in error messages.
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";

export const DEFAULT_LISTEN_HOST = "127.0.0.1";

/** Pino redact paths that keep the presented bearer out of request logs. */
export const API_AUTH_REDACT_PATHS = ["req.headers.authorization"] as const;

function normalizeHostOrAddress(value: string): string {
  let v = value.trim().toLowerCase();
  if (v.startsWith("[") && v.endsWith("]")) v = v.slice(1, -1);
  if (v.startsWith("::ffff:")) v = v.slice("::ffff:".length);
  return v;
}

/** True for loopback bind hosts and peer addresses alike: `localhost`, `::1`,
 * and the whole IPv4 loopback block `127.0.0.0/8` (incl. IPv4-mapped forms). */
export function isLoopbackHost(value: string): boolean {
  const v = normalizeHostOrAddress(value);
  if (v === "localhost" || v === "::1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v);
}

export function resolveListenHost(env: NodeJS.ProcessEnv = process.env): string {
  const host = env.AGENT_DEALER_HOST?.trim();
  return host ? host : DEFAULT_LISTEN_HOST;
}

export function resolveApiToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = env.AGENT_DEALER_API_TOKEN?.trim();
  return token ? token : undefined;
}

/** Startup gate (NOT-1307): a non-loopback bind without credentials fails
 * before listen. The message names the setting to fix, never any secret. */
export function assertBindingAuthorized(host: string, token: string | undefined): void {
  if (!isLoopbackHost(host) && !token) {
    throw new Error(
      `[startup] refusing to bind non-loopback AGENT_DEALER_HOST=${host} without credentials: ` +
        `set AGENT_DEALER_API_TOKEN (remote binding stays disabled by default; loopback needs no credential).`
    );
  }
}

function bearerMatches(header: string | string[] | undefined, expected: string): boolean {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return false;
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim());
  if (!match) return false;
  const presented = match[1]!.trim();
  if (!presented) return false;
  // Hash both sides so the timing-safe compare runs over equal lengths and
  // never leaks the expected token's length (or value) through timing/errors.
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * NOT-1308: the same authorization decision `registerRemoteAuth` enforces per
 * request, exposed so a handler that must fail closed on its own (the
 * workflow-event feed subscription) can ask without duplicating the bearer
 * logic or learning anything about the token. Loopback peers pass; remote
 * peers pass only with a matching bearer and a configured token.
 */
export function isApiRequestAuthorized(
  peer: string,
  authorization: string | string[] | undefined,
  token: string | undefined
): boolean {
  if (peer && isLoopbackHost(peer)) return true;
  if (!token) return false;
  return bearerMatches(authorization, token);
}

/**
 * Gates every `/api/*` request (reads, mutations, and stream-like trace
 * reads) for non-loopback peers. Loopback peers are exempt so the local
 * CLI/UI keep working unchanged; `/health` and static UI are not `/api/*`
 * and stay reachable. Denials are a bare 401 — no credential material in
 * the body, and `API_AUTH_REDACT_PATHS` keeps it out of the logs.
 */
export async function registerRemoteAuth(
  app: FastifyInstance,
  opts: { token?: string } = {}
): Promise<void> {
  const token = opts.token ?? resolveApiToken();
  app.addHook("onRequest", async (req, reply) => {
    const pathname = req.url.split("?")[0] ?? "";
    if (pathname !== "/api" && !pathname.startsWith("/api/")) return;
    const peer = req.ip || req.socket?.remoteAddress || "";
    if (!isApiRequestAuthorized(peer, req.headers.authorization, token)) {
      return reply.status(401).send({ error: "Unauthorized" });
    }
  });
}
