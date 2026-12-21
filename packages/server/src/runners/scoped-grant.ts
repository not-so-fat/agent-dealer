// NOT-1300: scoped Deck grants for worker spawns.
//
// A worker attempt may reach Agent Deck only under a grant scoped to one deck,
// one workspace, one runtime and (when known) one session. Local attempts mint
// their grant here (`mintLocalDeckGrant`); a Runner-issued grant arriving over
// the wire is adopted through the same validation (`adoptRemoteDeckGrant`).
// Either way the grant is single-use: spawning consumes it, and revocation is
// terminal — a consumed or revoked grant can never authorize another spawn.
//
// The grant travels to the deck as the `x-agent-deck-grant` header alongside
// the deck-id/workspace launch headers. The binding is always the approved
// worker profile: no Authorization header and no admin binding is ever minted.
import { randomBytes, randomUUID } from "node:crypto";

/** Header carrying the scoped grant token to Agent Deck (NOT-1300). */
export const DECK_GRANT_HEADER = "x-agent-deck-grant";

/** The only binding a Dealer worker profile may carry — never admin. */
export const DECK_WORKER_BINDING = "worker";

/** Default grant lifetime; attempts mint immediately before spawn. */
export const DEFAULT_DECK_GRANT_TTL_MS = 2 * 60 * 60 * 1000;

export type DeckGrantCode =
  | "deck_grant_missing"
  | "deck_grant_revoked"
  | "deck_grant_consumed"
  | "deck_grant_expired"
  | "deck_grant_scope_mismatch";

export function deckGrantError(code: DeckGrantCode, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

export interface DeckGrantScope {
  deckId: string;
  workspace: string;
  runtime: string;
  sessionId?: string | null;
}

export type ScopedDeckGrantState = "active" | "consumed" | "revoked";

/**
 * One scoped, single-use Deck grant. `revoke()` and a successful spawn consume
 * are both terminal: every later use fails with a coded `deck_grant_*` error.
 */
export class ScopedDeckGrant {
  readonly id: string;
  readonly token: string;
  readonly deckId: string;
  readonly workspace: string;
  readonly runtime: string;
  readonly sessionId: string | null;
  readonly binding: typeof DECK_WORKER_BINDING = DECK_WORKER_BINDING;
  readonly expiresAt: number;
  private state: ScopedDeckGrantState = "active";

  constructor(opts: DeckGrantScope & { id?: string; token: string; expiresAt: number }) {
    this.id = opts.id ?? randomUUID();
    this.token = opts.token;
    this.deckId = opts.deckId;
    this.workspace = opts.workspace;
    this.runtime = opts.runtime;
    this.sessionId = opts.sessionId ?? null;
    this.expiresAt = opts.expiresAt;
  }

  get grantState(): ScopedDeckGrantState {
    return this.state;
  }

  /** Terminal revocation — prevents any later reuse, including a racing spawn. */
  revoke(): void {
    if (this.state === "active") this.state = "revoked";
  }

  /**
   * Fail-closed usability check. `expected` carries only the fields the caller
   * actually knows (spawnCli knows runtime/session; the deck preflight knows
   * deck/workspace); a supplied field that disagrees is a scope mismatch.
   */
  assertUsable(expected: Partial<DeckGrantScope> = {}, nowMs: number = Date.now()): void {
    if (this.state === "revoked") {
      throw deckGrantError("deck_grant_revoked", `deck grant ${this.id} was revoked`);
    }
    if (this.state === "consumed") {
      throw deckGrantError("deck_grant_consumed", `deck grant ${this.id} was already consumed`);
    }
    if (nowMs >= this.expiresAt) {
      throw deckGrantError("deck_grant_expired", `deck grant ${this.id} expired at ${new Date(this.expiresAt).toISOString()}`);
    }
    const mismatch = (name: keyof DeckGrantScope, want: string | null | undefined, got: string | null) => {
      if (want !== undefined && want !== null && got !== null && want !== got) {
        throw deckGrantError(
          "deck_grant_scope_mismatch",
          `deck grant ${this.id} is scoped to ${name} ${got}, not ${want}`
        );
      }
    };
    mismatch("deckId", expected.deckId, this.deckId);
    mismatch("workspace", expected.workspace, this.workspace);
    mismatch("runtime", expected.runtime, this.runtime);
    mismatch("sessionId", expected.sessionId, this.sessionId);
  }

  /** Validate and terminally consume — the single-spawn gate `spawnCli` applies. */
  consume(expected: Partial<DeckGrantScope> = {}, nowMs: number = Date.now()): void {
    this.assertUsable(expected, nowMs);
    this.state = "consumed";
  }
}

/** Mint a fresh local grant for one attempt (token is opaque, never logged). */
export function mintLocalDeckGrant(
  scope: DeckGrantScope & { ttlMs?: number; nowMs?: number }
): ScopedDeckGrant {
  const nowMs = scope.nowMs ?? Date.now();
  return new ScopedDeckGrant({
    deckId: scope.deckId,
    workspace: scope.workspace,
    runtime: scope.runtime,
    sessionId: scope.sessionId ?? null,
    token: `dgr_${randomBytes(24).toString("base64url")}`,
    expiresAt: nowMs + (scope.ttlMs ?? DEFAULT_DECK_GRANT_TTL_MS),
  });
}

/**
 * Adopt a Runner-issued grant payload (the remote path). Validates the wire
 * shape fail-closed: a worker binding only, every scope field present, token
 * non-empty. Anything else is `deck_grant_missing` — no spawn under it.
 */
export function adoptRemoteDeckGrant(payload: unknown): ScopedDeckGrant {
  const p = payload as Record<string, unknown> | null;
  const str = (key: string): string | undefined =>
    typeof p?.[key] === "string" && (p[key] as string).trim() !== "" ? (p[key] as string) : undefined;
  const token = str("token");
  const deckId = str("deckId");
  const workspace = str("workspace");
  const runtime = str("runtime");
  if (!p || typeof p !== "object" || !token || !deckId || !workspace || !runtime) {
    throw deckGrantError(
      "deck_grant_missing",
      "Runner-issued deck grant payload is missing token/deckId/workspace/runtime"
    );
  }
  if (p.binding !== undefined && p.binding !== DECK_WORKER_BINDING) {
    throw deckGrantError("deck_grant_scope_mismatch", `deck grant binding ${String(p.binding)} is not the worker binding`);
  }
  const expiresAt = typeof p.expiresAt === "number" && Number.isFinite(p.expiresAt) ? p.expiresAt : NaN;
  if (!Number.isFinite(expiresAt)) {
    throw deckGrantError("deck_grant_missing", "Runner-issued deck grant payload is missing a valid expiresAt");
  }
  return new ScopedDeckGrant({
    id: str("id"),
    token,
    deckId,
    workspace,
    runtime,
    sessionId: str("sessionId") ?? null,
    expiresAt,
  });
}

/**
 * Require a usable grant — absent is `deck_grant_missing` (no spawn), present
 * but revoked/consumed/expired/mismatched is the matching terminal code.
 */
export function requireUsableDeckGrant(
  grant: ScopedDeckGrant | undefined | null,
  expected: Partial<DeckGrantScope> = {}
): ScopedDeckGrant {
  if (!grant) {
    throw deckGrantError("deck_grant_missing", "a scoped deck grant is required before spawn");
  }
  grant.assertUsable(expected);
  return grant;
}

/**
 * The approved worker launch headers for one grant: deck + workspace + grant
 * token (+ correlation when supplied). Deliberately no Authorization and no
 * admin binding — a worker profile can never present either.
 */
export function workerDeckBindingHeaders(opts: {
  deckId: string;
  workspace: string;
  grantToken?: string | null;
  correlationId?: string | null;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "x-agent-deck-deck-id": opts.deckId,
    "x-agent-deck-workspace": opts.workspace,
  };
  if (opts.grantToken) headers[DECK_GRANT_HEADER] = opts.grantToken;
  if (opts.correlationId) headers["x-agent-deck-correlation-id"] = opts.correlationId;
  return headers;
}
