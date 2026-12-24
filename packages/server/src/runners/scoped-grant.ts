// packages/server/src/runners/scoped-grant.ts
//
// Deck grants for worker spawns. Agent Deck 4.0.0 retired per-run Runner
// grants (NOT-1393), so the production issuer
// (`createProductionWorkerDeckGrantIssuer`) no longer requests anything from
// Deck: every local attempt presents the owner-issued *standing agent grant*
// configured as `AGENT_DECK_AGENT_GRANT` (`resolveStandingDeckAgentGrant`).
// The bearer travels to Deck's `/mcp` as `Authorization: Bearer` next to the
// deck-id/workspace launch headers; Deck binds the session only to a deck in
// the grant's `allowedDecks` and refuses any other deck header, so the
// profile's deck stays enforced through the grant, and the live
// `get_bound_deck` preflight still checks the bound id. Dealer never mints,
// renews or revokes the standing grant (owner-managed): releasing an
// attempt only ends that attempt's local handle.
//
// Each attempt still gets its own single-use handle (`ScopedDeckGrant`):
// consumption and release are tracked per handle, so one attempt's release
// never blocks the next attempt that presents the same standing grant. The
// box admin secret never reaches a worker config or child env.
//
// Legacy seams kept for tests and pre-upgrade state: `adopt` validates a
// Runner-grant payload (the production issuer refuses it: per-run grants are
// retired), and the channel issuer lets tests inject a fake Deck authority.
import { randomUUID } from "node:crypto";
import {
  assertDeckJobGrantUsableLocally,
  DeckJobGrantError,
  resolveStandingDeckAgentGrant,
  validateDeckJobGrantForLocalUse,
  deckJobGrantRevocationBackoffMs,
  type DeckJobGrant,
  type DeckJobGrantCleanupResult,
  type DeckJobGrantProfile,
  type DeckJobGrantScope,
} from "../adapters/agent-deck-grant.js";
import {
  markDeckJobGrantRevocationRevoked,
  recordDeckJobGrantRevocationAuthorityFailure,
  recordPendingDeckJobGrantRevocation,
} from "../repository/deck-job-grant-revocations.js";
/** One tool call within a single connected MCP session (same shape as the preflight's). */
export type DeckGrantChannelCaller = (name: string, args: Record<string, unknown>) => Promise<unknown>;

/**
 * Header carrying the grant bearer to Deck's `/mcp` (Deck 4.0.0 reads only
 * `Authorization: Bearer adg_…`; the 3.x `x-agent-deck-grant` worker
 * listener header is retired with port 2211).
 */
export const DECK_GRANT_HEADER = "Authorization";

/** Dispatcher identity every Dealer worker grant is issued/adopted under. */
export const DECK_WORKER_GRANT_LABEL = "dealer-worker";
export const DECK_WORKER_GRANT_SUBMITTER = "dealer";

/** One attempt's full scoping: Deck scope plus the runtime the spawn gate checks. */
export interface WorkerDeckGrantScope {
  deckId: string;
  workspaceRoot: string;
  runtime: string;
  /** Dealer session id — doubles as the contractual run identity (NOT-1336). */
  sessionId: string;
  profile: DeckJobGrantProfile;
}

/** The typed Runner-issued wire payload a remote attempt presents for adoption. */
export interface RunnerDeckGrantPayload {
  grant: unknown;
  token: unknown;
}

/** Fields a caller actually knows at a gate; a supplied disagreement fails closed. */
export interface WorkerDeckGrantExpected {
  deckId?: string;
  workspaceRoot?: string;
  runtime?: string;
  sessionId?: string;
  profile?: DeckJobGrantProfile;
}

function expectedDeckScope(scope: WorkerDeckGrantScope): DeckJobGrantScope {
  return {
    label: DECK_WORKER_GRANT_LABEL,
    defaultDeck: scope.deckId,
    runId: scope.sessionId,
    workspaceRoot: scope.workspaceRoot,
    profile: scope.profile,
    submitter: DECK_WORKER_GRANT_SUBMITTER,
    sessionId: scope.sessionId,
  };
}

function gateError(
  code: "deck_job_grant_missing" | "deck_job_grant_scope_mismatch" | "deck_job_grant_expired" | "deck_job_grant_denied",
  message: string,
): DeckJobGrantError {
  return new DeckJobGrantError(code, `${code}: ${message}`);
}

export type ScopedDeckGrantState = "active" | "consumed" | "revoked";

/**
 * One scoped, single-use Runner grant plus its issuing authority. State is
 * read from the issuer (consumed/revoked locally, and — for the production
 * and channel issuers — the NOT-1337 durable store), so revocation or
 * consumption on any copy is terminal for every copy: re-adopting the same
 * Runner payload after cleanup began still fails closed.
 */
export class ScopedDeckGrant {
  readonly grant: DeckJobGrant;
  readonly issuer: WorkerDeckGrantIssuer;

  constructor(grant: DeckJobGrant, issuer: WorkerDeckGrantIssuer) {
    this.grant = grant;
    this.issuer = issuer;
  }

  get id(): string { return this.grant.id; }
  get token(): string { return this.grant.token; }
  get defaultDeck(): string { return this.grant.defaultDeck; }
  get workspaceRoot(): string { return this.grant.workspaceRoot; }
  get profile(): DeckJobGrantProfile { return this.grant.profile; }
  get runId(): string { return this.grant.runId; }
  get expiresAtMs(): number { return this.grant.expiresAtMs; }

  get grantState(): ScopedDeckGrantState {
    return this.issuer.stateFor(this.id, this);
  }

  /** Fail-closed usability check (terminal state, expiry, every supplied scope field). */
  assertUsable(expected: WorkerDeckGrantExpected = {}, nowMs: number = Date.now()): void {
    this.issuer.assertUsable(this, expected, nowMs);
  }

  /** Validate, then terminally consume — the single-spawn gate `spawnCli` applies. */
  consume(expected: WorkerDeckGrantExpected = {}, nowMs: number = Date.now()): void {
    this.assertUsable(expected, nowMs);
    this.issuer.consume(this);
  }

  /**
   * Terminal cleanup through the issuer: persists durable pending state
   * BEFORE the authority call and returns Deck's outcome. An authority
   * failure resolves `{status:"pending"}` (never a false "revoked"); only a
   * storage failure throws (`deck_job_grant_storage_error`).
   */
  async revoke(): Promise<DeckJobGrantCleanupResult> {
    return this.issuer.revoke(this);
  }
}

/**
 * The grant authority Dealer talks to. `issueLocal` requests a fresh grant
 * from Deck for a local attempt; `adopt` validates a Runner-supplied payload
 * for a remote attempt. Production implementation:
 * `createProductionWorkerDeckGrantIssuer` (REST + NOT-1337 store). Tests
 * inject the channel issuer (over their fake Deck channel) or the in-memory
 * fake in `test-support/worker-grant-fake.ts`.
 */
export interface WorkerDeckGrantIssuer {
  issueLocal(scope: WorkerDeckGrantScope): Promise<ScopedDeckGrant>;
  adopt(payload: RunnerDeckGrantPayload, scope: WorkerDeckGrantScope): ScopedDeckGrant;
  revoke(grant: ScopedDeckGrant): Promise<DeckJobGrantCleanupResult>;
  /** `grant` is the attempt handle when known (standing grants track state per handle). */
  stateFor(grantId: string, grant?: ScopedDeckGrant): ScopedDeckGrantState;
  assertUsable(grant: ScopedDeckGrant, expected: WorkerDeckGrantExpected, nowMs: number): void;
  consume(grant: ScopedDeckGrant): void;
}

/** Shared gate logic every issuer implements identically. */
export function assertScopedDeckGrantUsable(opts: {
  grant: DeckJobGrant;
  state: ScopedDeckGrantState;
  recordedRuntime: string | undefined;
  expected: WorkerDeckGrantExpected;
  nowMs: number;
  assertLocallyUsable: (grantId: string) => void;
}): void {
  const { grant, state, recordedRuntime, expected, nowMs } = opts;
  if (state === "revoked") {
    throw gateError("deck_job_grant_denied", `deck job grant ${grant.id} is terminally revoked locally`);
  }
  if (state === "consumed") {
    throw gateError("deck_job_grant_denied", `deck job grant ${grant.id} was already consumed`);
  }
  opts.assertLocallyUsable(grant.id);
  if (nowMs >= grant.expiresAtMs) {
    throw gateError("deck_job_grant_expired", `deck job grant ${grant.id} is stale (expired)`);
  }
  const mismatch = (field: string, want: string | undefined, got: string) => {
    if (want !== undefined && want !== got) {
      throw gateError(
        "deck_job_grant_scope_mismatch",
        `deck job grant ${grant.id} ${field} does not match the requested scope`,
      );
    }
  };
  mismatch("defaultDeck", expected.deckId, grant.defaultDeck);
  mismatch("workspaceRoot", expected.workspaceRoot, grant.workspaceRoot);
  mismatch("profile", expected.profile, grant.profile);
  // The Dealer session is the run identity; a session-bound record must agree too.
  if (expected.sessionId !== undefined) {
    mismatch("runId", expected.sessionId, grant.runId);
    if (grant.sessionId !== null) mismatch("sessionId", expected.sessionId, grant.sessionId);
  }
  if (expected.runtime !== undefined && recordedRuntime !== undefined) {
    mismatch("runtime", expected.runtime, recordedRuntime);
  }
}

/** In-process consumed/revoked registry every issuer starts from. */
class GrantStateRegistry {
  private readonly states = new Map<string, ScopedDeckGrantState>();
  private readonly runtimes = new Map<string, string>();

  record(grantId: string, runtime: string): void {
    if (!this.states.has(grantId)) this.states.set(grantId, "active");
    if (!this.runtimes.has(grantId)) this.runtimes.set(grantId, runtime);
  }
  stateFor(grantId: string): ScopedDeckGrantState {
    return this.states.get(grantId) ?? "active";
  }
  runtimeFor(grantId: string): string | undefined {
    return this.runtimes.get(grantId);
  }
  consume(grantId: string): void {
    if (this.stateFor(grantId) === "active") this.states.set(grantId, "consumed");
  }
  markRevoked(grantId: string): void {
    this.states.set(grantId, "revoked");
  }
}

/**
 * True when a revocation failure is a storage failure
 * (`deck_job_grant_storage_error`): the durable pending row may not have
 * been persisted, so callers must never report it as pending durable
 * cleanup — the grant is not registered for recovery and its owner keeps
 * the only reference. Duck-typed on `code` so a duplicated module copy
 * still classifies correctly.
 */
export function isDeckJobGrantStorageError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "deck_job_grant_storage_error"
  );
}

function storageError(): DeckJobGrantError {
  return new DeckJobGrantError(
    "deck_job_grant_storage_error",
    "deck_job_grant_storage_error: deck job grant revocation state could not be persisted or read (storage failure)",
  );
}

/**
 * Production issuer (Agent Deck 4.0.0): every local attempt presents the
 * owner-issued standing agent grant — no grant request to Deck, no per-run
 * scope on the wire, no revocation. `standingGrant` overrides the
 * `AGENT_DECK_AGENT_GRANT` env value (tests). A missing or malformed grant
 * fails the attempt closed (`deck_job_grant_missing`) before any spawn.
 * Consumption and release are per attempt handle; `adopt` refuses Runner
 * per-run payloads because Deck no longer honors them.
 */
export function createProductionWorkerDeckGrantIssuer(opts?: { standingGrant?: string }): WorkerDeckGrantIssuer {
  const states = new WeakMap<ScopedDeckGrant, ScopedDeckGrantState>();
  const runtimes = new WeakMap<ScopedDeckGrant, string>();
  const issuer: WorkerDeckGrantIssuer = {
    async issueLocal(scope) {
      const standing = resolveStandingDeckAgentGrant(opts?.standingGrant ?? process.env.AGENT_DECK_AGENT_GRANT);
      const grant: DeckJobGrant = {
        id: standing.id,
        token: standing.token,
        grantKind: "standing",
        // Dealer's expectation for this attempt; Deck enforces the real allowlist.
        allowedDecks: [scope.deckId],
        label: DECK_WORKER_GRANT_LABEL,
        defaultDeck: scope.deckId,
        runId: scope.sessionId,
        workspaceRoot: scope.workspaceRoot,
        profile: scope.profile,
        submitter: DECK_WORKER_GRANT_SUBMITTER,
        sessionId: scope.sessionId,
        expiresAt: null,
        expiresAtMs: Number.POSITIVE_INFINITY,
      };
      const handle = new ScopedDeckGrant(grant, issuer);
      states.set(handle, "active");
      runtimes.set(handle, scope.runtime);
      return handle;
    },
    adopt() {
      throw gateError(
        "deck_job_grant_denied",
        "per-run Runner grants are retired in Agent Deck 4.0.0 (NOT-1393); workers present the standing agent grant",
      );
    },
    async revoke(grant) {
      // Release this attempt's handle only; the standing grant stays live.
      states.set(grant, "revoked");
      return { status: "released", grantId: grant.id, attempts: 0 };
    },
    stateFor: (_grantId, grant) => (grant ? (states.get(grant) ?? "active") : "active"),
    assertUsable(grant, expected, nowMs) {
      assertScopedDeckGrantUsable({
        grant: grant.grant,
        state: states.get(grant) ?? "active",
        recordedRuntime: runtimes.get(grant),
        expected,
        nowMs,
        assertLocallyUsable: () => {},
      });
    },
    consume: (grant) => {
      if ((states.get(grant) ?? "active") === "active") states.set(grant, "consumed");
    },
  };
  return issuer;
}

let defaultIssuer: WorkerDeckGrantIssuer | undefined;

/** The shared production issuer (one consumption registry per daemon). */
export function getDefaultWorkerDeckGrantIssuer(): WorkerDeckGrantIssuer {
  defaultIssuer ??= createProductionWorkerDeckGrantIssuer();
  return defaultIssuer;
}

/**
 * Channel issuer for callers that inject their Deck channel (tests): the
 * injected channel *is* the Deck boundary there, so issuance/revocation ride
 * it (`request_deck_grant` / `revoke_deck_grant` tools returning the same
 * Runner contract payloads) instead of a second HTTP boundary. Validation,
 * scope, expiry and the durable terminal lifecycle are identical to
 * production — Dealer still mints nothing; the channel (fake Deck in tests)
 * issues, Dealer validates fail-closed.
 */
export function createChannelWorkerDeckGrantIssuer(callTool: DeckGrantChannelCaller): WorkerDeckGrantIssuer {
  const registry = new GrantStateRegistry();

  const payloadOf = (result: unknown, tool: string): RunnerDeckGrantPayload => {
    const content = (result as { content?: Array<{ type?: string; text?: string }> } | null)?.content;
    const text = Array.isArray(content)
      ? content.filter((b) => b.type === "text" && b.text).map((b) => b.text!).join("\n").trim()
      : "";
    if ((result as { isError?: boolean } | null)?.isError) {
      throw gateError("deck_job_grant_denied", `${tool} returned an error: ${text || "(no detail)"}`);
    }
    if (!text) throw gateError("deck_job_grant_missing", `${tool} returned an empty result`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw gateError("deck_job_grant_missing", `${tool} returned a non-JSON result`);
    }
    const p = parsed as Record<string, unknown> | null;
    const data = (p?.data ?? p) as Record<string, unknown> | null;
    if (p?.success === false) {
      throw gateError("deck_job_grant_denied", `${tool} was refused by Agent Deck`);
    }
    return { grant: data?.grant ?? data, token: data?.token };
  };

  const issuer: WorkerDeckGrantIssuer = {
    async issueLocal(scope) {
      const result = await callTool("request_deck_grant", {
        label: DECK_WORKER_GRANT_LABEL,
        defaultDeck: scope.deckId,
        runId: scope.sessionId,
        workspaceRoot: scope.workspaceRoot,
        profile: scope.profile,
        submitter: DECK_WORKER_GRANT_SUBMITTER,
        sessionId: scope.sessionId,
        runtime: scope.runtime,
      });
      return issuer.adopt(payloadOf(result, "request_deck_grant"), scope);
    },
    adopt(payload, scope) {
      const grant = validateDeckJobGrantForLocalUse(payload, expectedDeckScope(scope));
      registry.record(grant.id, scope.runtime);
      return new ScopedDeckGrant(grant, issuer);
    },
    async revoke(grant) {
      const nowIso = () => new Date().toISOString();
      let record;
      try {
        record = recordPendingDeckJobGrantRevocation(grant.id, nowIso());
      } catch {
        throw storageError();
      }
      registry.markRevoked(grant.id);
      if (record.status === "revoked") {
        return { status: "revoked", grantId: grant.id, attempts: record.attempts };
      }
      try {
        const result = await callTool("revoke_deck_grant", { id: grant.id });
        const content = (result as { content?: Array<{ type?: string; text?: string }> } | null)?.content;
        const text = Array.isArray(content)
          ? content.filter((b) => b.type === "text" && b.text).map((b) => b.text!).join("\n").trim()
          : "";
        const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
        const data = (parsed?.data ?? parsed) as Record<string, unknown> | null;
        const acknowledged =
          parsed !== null &&
          !(result as { isError?: boolean } | null)?.isError &&
          parsed.success !== false &&
          data !== null &&
          typeof data === "object" &&
          (data.revoked === true || data.id === grant.id) &&
          (data.id === undefined || data.id === grant.id);
        if (!acknowledged) throw new Error("revoke_deck_grant was not acknowledged");
      } catch {
        const failedAtMs = Date.now();
        const failedAttempts = record.attempts + 1;
        const nextRetryAtMs = failedAtMs + deckJobGrantRevocationBackoffMs(failedAttempts);
        try {
          const updated = recordDeckJobGrantRevocationAuthorityFailure(grant.id, {
            nowIso: new Date(failedAtMs).toISOString(),
            nextRetryAtIso: new Date(nextRetryAtMs).toISOString(),
          });
          return {
            status: "pending",
            grantId: grant.id,
            attempts: updated?.attempts ?? failedAttempts,
            nextRetryAtMs,
            failureKind: "authority" as const,
          };
        } catch {
          throw storageError();
        }
      }
      try {
        const marked = markDeckJobGrantRevocationRevoked(grant.id, nowIso());
        if (!marked || marked.status !== "revoked") throw new Error("acknowledgement was not persisted");
      } catch {
        throw storageError();
      }
      return { status: "revoked", grantId: grant.id, attempts: record.attempts };
    },
    stateFor: (grantId) => registry.stateFor(grantId),
    assertUsable(grant, expected, nowMs) {
      assertScopedDeckGrantUsable({
        grant: grant.grant,
        state: registry.stateFor(grant.id),
        recordedRuntime: registry.runtimeFor(grant.id),
        expected,
        nowMs,
        assertLocallyUsable: (id) => assertDeckJobGrantUsableLocally(id),
      });
    },
    consume: (grant) => registry.consume(grant.id),
  };
  return issuer;
}

/**
 * Require a usable grant — absent is `deck_job_grant_missing` (no spawn),
 * present-but-terminal/mismatched is the matching coded refusal.
 */
export function requireUsableDeckGrant(
  grant: ScopedDeckGrant | undefined | null,
  expected: WorkerDeckGrantExpected = {},
): ScopedDeckGrant {
  if (!grant) {
    throw gateError("deck_job_grant_missing", "a scoped deck grant is required before spawn");
  }
  grant.assertUsable(expected);
  return grant;
}

/**
 * The approved worker launch headers for one grant: deck + workspace +
 * the grant bearer as `Authorization: Bearer` (+ correlation when
 * supplied). The bearer is the standing agent grant, never the box admin
 * secret, so a worker can never present an admin binding. The correlation header name mirrors `DECK_CORRELATION_HEADER` in
 * `adapters/agent-deck-bind.ts` (kept literal here so this module needs no
 * import from the bind layer).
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
  if (opts.grantToken) headers[DECK_GRANT_HEADER] = `Bearer ${opts.grantToken}`;
  if (opts.correlationId) headers["x-agent-deck-correlation-id"] = opts.correlationId;
  return headers;
}
