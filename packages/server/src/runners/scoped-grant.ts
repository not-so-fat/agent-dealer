// NOT-1300: scoped Deck grants for worker spawns.
//
// A worker attempt may reach Agent Deck only under a grant scoped to one deck,
// one workspace, one runtime and (when known) one session. Dealer NEVER
// fabricates grant tokens locally: a local attempt *requests* its grant from a
// `DeckGrantAuthority` — the Agent Deck grant issuer (NOT-1268) — through this
// module's `DeckGrantIssuer`, whose production implementations live in
// `adapters/deck-grant-authority.ts` (HTTP to Deck's launch grant endpoint, or
// the Deck MCP `request_deck_grant` tool on an injected Deck channel). A
// Runner-issued grant arriving over the wire is adopted through the same
// validation (`adoptRemoteDeckGrant`, typed `RemoteDeckGrant`). Either way the
// grant is single-use: spawning consumes it, and revocation is terminal *at
// the authority* (the authority is told to revoke the bearer, so Deck itself
// refuses later direct presentation) and in Dealer's persisted terminal
// registry, so a daemon restart cannot resurrect a revoked/consumed token —
// re-adopting the same Runner payload after a restart still fails closed.
//
// The grant travels to the deck as the `x-agent-deck-grant` header alongside
// the deck-id/workspace launch headers. The binding is always the approved
// worker profile: no Authorization header and no admin binding is ever minted,
// and a Runner payload without an explicit `binding: "worker"` is refused.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Header carrying the scoped grant token to Agent Deck (NOT-1300). */
export const DECK_GRANT_HEADER = "x-agent-deck-grant";

/** The only binding a Dealer worker profile may carry — never admin. */
export const DECK_WORKER_BINDING = "worker";

/** Default grant lifetime; attempts request immediately before spawn. */
export const DEFAULT_DECK_GRANT_TTL_MS = 2 * 60 * 60 * 1000;

export type DeckGrantCode =
  | "deck_grant_missing"
  | "deck_grant_revoked"
  | "deck_grant_consumed"
  | "deck_grant_expired"
  | "deck_grant_scope_mismatch"
  | "deck_grant_revoke_failed";

export function deckGrantError(code: DeckGrantCode, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

export interface DeckGrantScope {
  deckId: string;
  workspace: string;
  runtime: string;
  sessionId?: string | null;
}

/**
 * NOT-1300: the typed Runner-issued grant wire payload — the visible remote
 * boundary. A remote attempt carries exactly this shape; adoption validates
 * it fail-closed (worker binding present, every scope field present, token
 * non-empty). This is a *data* contract only — the issuer token itself is
 * minted by the grant authority (Deck/Runner side, NOT-1268), never by Dealer.
 */
export interface RemoteDeckGrant {
  id?: string;
  token: string;
  deckId: string;
  workspace: string;
  runtime: string;
  sessionId?: string | null;
  binding: typeof DECK_WORKER_BINDING;
  expiresAt: number;
}

/**
 * NOT-1300: the grant authority (Agent Deck / NOT-1268 issuer). `issue` mints
 * a fresh scoped token *at the authority*; `revoke` terminally revokes the
 * bearer there so Deck refuses any later presentation, Dealer-side or direct.
 * Dealer implementations: `HttpDeckGrantAuthority` (production default) and
 * `McpDeckGrantAuthority` (injected Deck channel) in
 * `adapters/deck-grant-authority.ts`.
 */
export interface DeckGrantAuthority {
  issue(scope: DeckGrantScope & { ttlMs?: number }): Promise<RemoteDeckGrant>;
  revoke(token: string, scope?: DeckGrantScope): Promise<void>;
}

/** Validate an untrusted grant payload (wire/authority response) fail-closed. */
export function validateRemoteDeckGrantPayload(payload: unknown): RemoteDeckGrant {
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
      "deck grant payload is missing token/deckId/workspace/runtime"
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
    throw deckGrantError("deck_grant_missing", "deck grant payload is missing a valid expiresAt");
  }
  return {
    id: str("id"),
    token,
    deckId,
    workspace,
    runtime,
    sessionId: str("sessionId") ?? null,
    binding: DECK_WORKER_BINDING,
    expiresAt,
  };
}

export type ScopedDeckGrantState = "active" | "consumed" | "revoked";

interface GrantRecord {
  state: ScopedDeckGrantState;
  scope?: DeckGrantScope;
  /** Authority acknowledgement of the revocation: false = pending durable retry, true = acked. */
  authorityRevoked?: boolean;
}

export interface DeckGrantIssuerOptions {
  /** The authority local requests delegate to. Absent: local issuance fails closed. */
  authority?: DeckGrantAuthority;
  /**
   * Directory holding the persisted terminal registry (`terminal-grants.json`,
   * keyed by SHA-256 of the token — bearers are never stored). Absent: the
   * registry is in-memory only (unit fixtures that inject their own authority).
   */
  tombstoneDir?: string;
}

const TERMINAL_FILE = "terminal-grants.json";

/**
 * The grant issuer Dealer talks to: requests local grants from its
 * `DeckGrantAuthority`, adopts Runner-issued ones, and owns the terminal-state
 * registry every grant object consults. Terminal state is keyed by token hash
 * and — when a `tombstoneDir` is configured — persisted to disk, so revocation
 * and consumption survive a daemon restart and a re-presented Runner payload
 * can never resurrect them. Every copy of a `ScopedDeckGrant` reads this
 * registry, in this process and (via the persisted file) in later ones.
 */
export class DeckGrantIssuer {
  private records = new Map<string, GrantRecord>();
  private readonly authority?: DeckGrantAuthority;
  private readonly tombstoneDir?: string;

  constructor(opts: DeckGrantIssuerOptions = {}) {
    this.authority = opts.authority;
    this.tombstoneDir = opts.tombstoneDir;
  }

  private tokenKey(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  private terminalFilePath(): string | undefined {
    return this.tombstoneDir ? path.join(this.tombstoneDir, TERMINAL_FILE) : undefined;
  }

  /** Persisted terminal records (empty when unpersisted/unreadable). */
  private readPersisted(): Map<string, GrantRecord> {
    const file = this.terminalFilePath();
    if (!file) return new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, GrantRecord>;
      const out = new Map<string, GrantRecord>();
      for (const [key, value] of Object.entries(raw)) {
        if (value && (value.state === "consumed" || value.state === "revoked")) {
          out.set(key, { state: value.state, scope: value.scope, authorityRevoked: value.authorityRevoked });
        }
      }
      return out;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      console.error(`[scoped-grant] terminal registry unreadable (${file}): ${(err as Error).message}`);
      return new Map();
    }
  }

  /** Merge persisted terminal state into memory (terminal always wins). */
  private mergePersisted(): void {
    for (const [key, record] of this.readPersisted()) {
      const existing = this.records.get(key);
      if (!existing || existing.state === "active") this.records.set(key, record);
    }
  }

  /** Persist one terminal transition (merged with whatever is on disk now). */
  private persistTerminal(key: string, record: GrantRecord): void {
    const file = this.terminalFilePath();
    if (!file) return;
    this.mergePersisted();
    const merged: Record<string, GrantRecord> = {};
    for (const [k, v] of this.records) {
      if (v.state !== "active") merged[k] = v;
    }
    merged[key] = record;
    fs.mkdirSync(this.tombstoneDir!, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /** Register a token as active unless already known (terminal state sticks). */
  registerToken(token: string, scope?: DeckGrantScope): GrantRecord {
    this.mergePersisted();
    const key = this.tokenKey(token);
    const existing = this.records.get(key);
    if (existing) {
      if (scope && !existing.scope) existing.scope = scope;
      return existing;
    }
    const record: GrantRecord = { state: "active", scope };
    this.records.set(key, record);
    return record;
  }

  /** Terminal state for a token (`undefined` when never issued here). */
  stateFor(token: string): ScopedDeckGrantState | undefined {
    this.mergePersisted();
    return this.records.get(this.tokenKey(token))?.state;
  }

  private scopeFor(token: string): DeckGrantScope | undefined {
    this.mergePersisted();
    return this.records.get(this.tokenKey(token))?.scope;
  }

  /**
   * True while a terminal local revocation still awaits its authority
   * acknowledgement (persisted `authorityRevoked: false`). Such a grant is
   * never reported as revoked at the authority: re-calling `revoke` retries
   * the authority call (the caller still holds the bearer/token).
   */
  authorityRevocationPending(token: string): boolean {
    this.mergePersisted();
    const record = this.records.get(this.tokenKey(token));
    return record?.state !== undefined && record.state !== "active" && record.authorityRevoked === false;
  }

  /**
   * Terminally revoke a grant (object or bare token). The tombstone is
   * persisted FIRST (Dealer-side reuse is impossible from here on, across
   * restarts), then the bearer is revoked at the grant authority so Deck
   * itself refuses any later direct presentation. An authority failure is
   * surfaced, never swallowed into success: `revoke` throws
   * `deck_grant_revoke_failed`, the local tombstone stands, and the pending
   * acknowledgement (`authorityRevoked: false`, persisted) is retried by
   * re-calling `revoke` once the authority recovers. Idempotent once acked.
   */
  async revoke(grantOrToken: ScopedDeckGrant | string): Promise<void> {
    const token = typeof grantOrToken === "string" ? grantOrToken : grantOrToken.token;
    const scope =
      typeof grantOrToken === "string" ? this.scopeFor(token) : grantOrTokenScope(grantOrToken);
    const key = this.tokenKey(token);
    this.mergePersisted();
    const record = this.records.get(key) ?? { state: "active" as const, scope };
    if (!record.scope && scope) record.scope = scope;
    if (record.state === "active") record.state = "revoked";
    this.records.set(key, record);
    if (record.authorityRevoked === true) return;
    record.authorityRevoked = this.authority ? false : true;
    // A consumed grant stays consumed locally (it was already single-use spent);
    // the authority revoke below still terminally kills the bearer at Deck.
    this.persistTerminal(key, record);
    if (!this.authority) return;
    try {
      await this.authority.revoke(token, record.scope ?? scope);
    } catch (err) {
      throw deckGrantError(
        "deck_grant_revoke_failed",
        `authority revocation failed for grant ${record.scope?.sessionId ?? "(unknown session)"}; local tombstone persisted, revocation pending durable retry: ${(err as Error).message}`
      );
    }
    record.authorityRevoked = true;
    this.records.set(key, record);
    this.persistTerminal(key, record);
  }

  /** Terminally consume (single successful spawn gate). Only from active. */
  consumeToken(token: string, scope?: DeckGrantScope): void {
    const key = this.tokenKey(token);
    this.mergePersisted();
    const record = this.records.get(key) ?? { state: "active" as const, scope };
    if (record.state === "active") record.state = "consumed";
    this.records.set(key, record);
    this.persistTerminal(key, record);
  }

  /**
   * Request a fresh local grant from the grant authority (Agent Deck /
   * NOT-1268). Dealer generates NO token material itself: the authority mints
   * the bearer, Dealer validates the returned scope against the request
   * fail-closed, and registers the token. Without a configured authority this
   * fails closed (`deck_grant_missing`) — there is no local fabrication path.
   */
  async issueLocal(scope: DeckGrantScope & { ttlMs?: number }): Promise<ScopedDeckGrant> {
    if (!this.authority) {
      throw deckGrantError(
        "deck_grant_missing",
        "no Deck grant authority configured; Dealer never fabricates grants locally"
      );
    }
    const issued = validateRemoteDeckGrantPayload(await this.authority.issue(scope));
    const mismatch = (name: keyof DeckGrantScope, want: string | null | undefined, got: string | null | undefined) => {
      if (want != null && want !== got) {
        throw deckGrantError(
          "deck_grant_scope_mismatch",
          `authority-issued deck grant ${name} ${got} does not match requested ${want}`
        );
      }
    };
    mismatch("deckId", scope.deckId, issued.deckId);
    mismatch("workspace", scope.workspace, issued.workspace);
    mismatch("runtime", scope.runtime, issued.runtime);
    mismatch("sessionId", scope.sessionId ?? null, issued.sessionId ?? null);
    const grant = new ScopedDeckGrant({
      id: issued.id,
      token: issued.token,
      deckId: issued.deckId,
      workspace: issued.workspace,
      runtime: issued.runtime,
      sessionId: issued.sessionId ?? null,
      expiresAt: issued.expiresAt,
      issuer: this,
    });
    // A persisted tombstone for an authority-reissued token (never expected)
    // fails closed here rather than handing out a dead grant.
    grant.assertUsable({
      deckId: scope.deckId,
      workspace: scope.workspace,
      runtime: scope.runtime,
      sessionId: scope.sessionId ?? undefined,
    });
    return grant;
  }

  /** Alias matching issuer vocabulary at call sites (`issuer.issue(scope)`). */
  async issue(scope: DeckGrantScope & { ttlMs?: number }): Promise<ScopedDeckGrant> {
    return this.issueLocal(scope);
  }

  /** Adopt a Runner-issued grant payload into this issuer's registry. */
  adoptRemote(payload: RemoteDeckGrant): ScopedDeckGrant {
    return adoptRemoteDeckGrant(payload, this);
  }
}

function grantOrTokenScope(grant: ScopedDeckGrant): DeckGrantScope {
  return {
    deckId: grant.deckId,
    workspace: grant.workspace,
    runtime: grant.runtime,
    sessionId: grant.sessionId,
  };
}

/**
 * Request a scoped grant from an issuer's authority (Agent Deck / NOT-1268).
 * The issuer is required: which authority Dealer requests from is a wiring
 * decision (production default in `adapters/deck-grant-authority.ts`), never
 * an implicit local mint.
 */
export async function requestLocalDeckGrant(
  scope: DeckGrantScope & { ttlMs?: number },
  issuer: DeckGrantIssuer
): Promise<ScopedDeckGrant> {
  return issuer.issueLocal(scope);
}

/** Terminally revoke a grant by object or token, in the given issuer's registry. */
export async function revokeDeckGrant(
  grantOrToken: ScopedDeckGrant | string,
  issuer: DeckGrantIssuer
): Promise<void> {
  await issuer.revoke(grantOrToken);
}

/**
 * One scoped, single-use Deck grant. State is read from its issuer's registry
 * (keyed by token hash, persisted when configured), so `revoke()`/consumption
 * on any copy — in this process or a restarted one — is terminal for every
 * copy: re-adopting the same token can never resurrect it.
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

  constructor(
    opts: DeckGrantScope & {
      id?: string;
      token: string;
      expiresAt: number;
      issuer: DeckGrantIssuer;
    }
  ) {
    this.id = opts.id ?? randomUUID();
    this.token = opts.token;
    this.deckId = opts.deckId;
    this.workspace = opts.workspace;
    this.runtime = opts.runtime;
    this.sessionId = opts.sessionId ?? null;
    this.expiresAt = opts.expiresAt;
    this.issuer = opts.issuer;
    // Register with the issuer; a token already known keeps its (possibly
    // terminal) registry state instead of silently restarting as active.
    this.issuer.registerToken(this.token, grantOrTokenScope(this));
  }

  get grantState(): ScopedDeckGrantState {
    return this.issuer.stateFor(this.token) ?? "active";
  }

  /**
   * Terminal revocation — persists locally and revokes the bearer at the
   * grant authority. Prevents any later reuse, including a racing spawn or a
   * direct presentation of the token to Deck. An authority failure throws
   * (`deck_grant_revoke_failed`) with the revocation pending durable retry.
   */
  async revoke(): Promise<void> {
    await this.issuer.revoke(this.token);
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
      if (want !== undefined && want !== null && want !== got) {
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
    this.issuer.consumeToken(this.token, grantOrTokenScope(this));
  }
}

/**
 * Adopt a Runner-issued grant payload (the remote path, typed
 * `RemoteDeckGrant`). Validates the wire shape fail-closed: an explicit
 * worker binding, every scope field present, token non-empty. Anything else
 * is refused — no spawn under it. Adoption registers the token with the
 * issuer, so a previously revoked/consumed token (including tombstones
 * persisted before a daemon restart) stays terminal even when its payload is
 * re-presented.
 */
export function adoptRemoteDeckGrant(payload: RemoteDeckGrant, issuer: DeckGrantIssuer): ScopedDeckGrant {
  const issued = validateRemoteDeckGrantPayload(payload);
  return new ScopedDeckGrant({
    id: issued.id,
    token: issued.token,
    deckId: issued.deckId,
    workspace: issued.workspace,
    runtime: issued.runtime,
    sessionId: issued.sessionId ?? null,
    expiresAt: issued.expiresAt,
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
