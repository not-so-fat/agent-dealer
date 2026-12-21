// NOT-1300: scoped Deck grants for worker spawns.
//
// A worker attempt may reach Agent Deck only under a grant scoped to one deck,
// one workspace, one runtime and (when known) one session. Local attempts
// *request* their grant from a `DeckGrantIssuer` (`requestLocalDeckGrant` /
// `issuer.issueLocal`); a Runner-issued grant arriving over the wire is adopted
// through the same validation (`adoptRemoteDeckGrant`). Either way the grant is
// single-use: spawning consumes it, and revocation is terminal.
//
// Terminal state lives in the issuer's registry, keyed by token — not on one
// JavaScript object. Re-adopting the same Runner payload (or constructing
// another `ScopedDeckGrant` with the same token) therefore cannot resurrect a
// consumed or revoked grant: every copy reads the registry's terminal state.
//
// The grant travels to the deck as the `x-agent-deck-grant` header alongside
// the deck-id/workspace launch headers. The binding is always the approved
// worker profile: no Authorization header and no admin binding is ever minted,
// and a Runner payload without an explicit `binding: "worker"` is refused.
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

interface GrantRecord {
  state: ScopedDeckGrantState;
}

/**
 * The grant issuer: mints/requests local grants, adopts Runner-issued ones,
 * and owns the terminal-state registry every grant object consults. The
 * process-wide `defaultDeckGrantIssuer` is what production paths share, so a
 * revocation issued anywhere is honoured by every re-adopted copy of the token.
 */
export class DeckGrantIssuer {
  private records = new Map<string, GrantRecord>();

  /** Register a token as active unless already known (terminal state sticks). */
  registerToken(token: string): GrantRecord {
    const existing = this.records.get(token);
    if (existing) return existing;
    const record: GrantRecord = { state: "active" };
    this.records.set(token, record);
    return record;
  }

  private register(token: string): GrantRecord {
    return this.registerToken(token);
  }

  /** Terminal state for a token (`undefined` when never issued here). */
  stateFor(token: string): ScopedDeckGrantState | undefined {
    return this.records.get(token)?.state;
  }

  /** Terminally revoke a grant (object or bare token). Idempotent. */
  revoke(grantOrToken: ScopedDeckGrant | string): void {
    const token = typeof grantOrToken === "string" ? grantOrToken : grantOrToken.token;
    const record = this.register(token);
    if (record.state === "active") record.state = "revoked";
  }

  /** Terminally consume (single successful spawn gate). Only from active. */
  consumeToken(token: string): void {
    const record = this.register(token);
    if (record.state === "active") record.state = "consumed";
  }

  /** Request a fresh local grant for one attempt (token is opaque, never logged). */
  issueLocal(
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
      issuer: this,
    });
  }

  /** Alias matching issuer vocabulary at call sites (`issuer.issue(scope)`). */
  issue(scope: DeckGrantScope & { ttlMs?: number; nowMs?: number }): ScopedDeckGrant {
    return this.issueLocal(scope);
  }

  /** Adopt a Runner-issued grant payload into this issuer's registry. */
  adoptRemote(payload: unknown): ScopedDeckGrant {
    return adoptRemoteDeckGrant(payload, this);
  }
}

/** The shared production issuer — local requests and Runner adoptions alike. */
export const defaultDeckGrantIssuer = new DeckGrantIssuer();

/** Request a scoped grant from an issuer (default: the shared production issuer). */
export function requestLocalDeckGrant(
  scope: DeckGrantScope & { ttlMs?: number; nowMs?: number },
  issuer: DeckGrantIssuer = defaultDeckGrantIssuer
): ScopedDeckGrant {
  return issuer.issueLocal(scope);
}

/** Terminally revoke a grant by object or token, in the given issuer's registry. */
export function revokeDeckGrant(
  grantOrToken: ScopedDeckGrant | string,
  issuer: DeckGrantIssuer = defaultDeckGrantIssuer
): void {
  issuer.revoke(grantOrToken);
}

/**
 * One scoped, single-use Deck grant. State is read from its issuer's registry
 * (keyed by token), so `revoke()`/consumption on any copy is terminal for
 * every copy — re-adopting the same token can never resurrect it.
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
  readonly issuer: DeckGrantIssuer;
  private fallbackState: ScopedDeckGrantState = "active";

  constructor(
    opts: DeckGrantScope & {
      id?: string;
      token: string;
      expiresAt: number;
      issuer?: DeckGrantIssuer;
    }
  ) {
    this.id = opts.id ?? randomUUID();
    this.token = opts.token;
    this.deckId = opts.deckId;
    this.workspace = opts.workspace;
    this.runtime = opts.runtime;
    this.sessionId = opts.sessionId ?? null;
    this.expiresAt = opts.expiresAt;
    this.issuer = opts.issuer ?? defaultDeckGrantIssuer;
    // Register with the issuer; a token already known keeps its (possibly
    // terminal) registry state instead of silently restarting as active.
    this.issuer.registerToken(this.token);
    this.fallbackState = this.issuer.stateFor(this.token) ?? "active";
  }

  get grantState(): ScopedDeckGrantState {
    return this.issuer.stateFor(this.token) ?? this.fallbackState;
  }

  /** Terminal revocation — prevents any later reuse, including a racing spawn. */
  revoke(): void {
    this.issuer.revoke(this.token);
  }

  /**
   * Fail-closed usability check. `expected` carries only the fields the caller
   * actually knows (spawnCli knows runtime/session; the deck preflight knows
   * deck/workspace); a supplied field that disagrees is a scope mismatch.
   */
  assertUsable(expected: Partial<DeckGrantScope> = {}, nowMs: number = Date.now()): void {
    const state = this.grantState;
    if (state === "revoked") {
      throw deckGrantError("deck_grant_revoked", `deck grant ${this.id} was revoked`);
    }
    if (state === "consumed") {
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
    this.issuer.consumeToken(this.token);
    this.fallbackState = "consumed";
  }
}

/** Mint a fresh local grant for one attempt (token is opaque, never logged). */
export function mintLocalDeckGrant(
  scope: DeckGrantScope & { ttlMs?: number; nowMs?: number; issuer?: DeckGrantIssuer }
): ScopedDeckGrant {
  return (scope.issuer ?? defaultDeckGrantIssuer).issueLocal(scope);
}

/**
 * Adopt a Runner-issued grant payload (the remote path). Validates the wire
 * shape fail-closed: an explicit worker binding, every scope field present,
 * token non-empty. Anything else is refused — no spawn under it. Adoption
 * registers the token with the issuer, so a previously revoked/consumed token
 * stays terminal even when its payload is re-presented.
 */
export function adoptRemoteDeckGrant(
  payload: unknown,
  issuer: DeckGrantIssuer = defaultDeckGrantIssuer
): ScopedDeckGrant {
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
  // Fail-closed: the binding must be present and be the worker binding. A
  // payload with no binding (or any other binding, admin included) is refused
  // rather than silently represented as worker.
  if (p.binding !== DECK_WORKER_BINDING) {
    throw deckGrantError(
      "deck_grant_scope_mismatch",
      `deck grant binding ${p.binding === undefined ? "(missing)" : String(p.binding)} is not the worker binding`
    );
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
    issuer,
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
