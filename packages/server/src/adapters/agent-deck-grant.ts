// packages/server/src/adapters/agent-deck-grant.ts
//
// NOT-1336: typed authority adapter + scope validator for Deck-issued Runner
// job grants — and nothing else (no spawn wiring, no MCP fallback, no worker
// admin access). The contract follows Agent Deck main's
// `routes/agent-grants.ts` and `auth/job-grant-contract.ts`: Dealer, as the
// trusted-local dispatcher, asks Deck to issue a scoped grant at
// `POST /api/agent-grants`, parses `data.grant.id` and `data.token`
// separately (metadata id vs. bearer), and revokes by the issued id at
// `POST /api/agent-grants/:id/revoke`. The PR-335 `/api/launch/deck-grants`
// shape is deliberately absent here.
//
// Deck's `/api/agent-grants` routes are dashboard-gated, so both calls
// authenticate as the trusted dispatcher: the box admin secret rides as an
// `Authorization: Bearer` header and the caller identifies itself with
// `x-agent-deck-dispatcher-id`. (The `x-agent-deck-client: dealer` header is
// not authentication and is never sent here.) Because that secret is
// box-wide authority, the transport is trusted-local only: the resolved
// Deck endpoint must be loopback, checked before any authenticated request
// is constructed or sent — a remote `AGENT_DECK_API_URL`/configured host
// fails closed and the secret never leaves the box. The wire body is
// exactly Deck's Runner-grant shape — `label`, `defaultDeck`, `runId`,
// `workspaceRoot`,
// `profile` (`readonly`|`edit`), `submitter` — with no `expiresAt`: Deck
// fixes Runner expiry at five minutes. The validator reads Deck's persisted
// `workspaceRoot`/`profile`/`defaultDeck` shape back.
//
// Runner-supplied grants are adopted through the same pure validator
// (`validateDeckJobGrant`) without minting anything: stale, unbounded,
// mis-scoped, or identity-missing payloads — including a null session on a
// session-bound grant — fail closed. Error messages carry field names and
// HTTP statuses only, never bearer material (grant token or admin secret).
//
// NOT-1337 adds the durable revocation lifecycle below: cleanup persists
// the nonsecret grant id as `pending` BEFORE calling Deck, denies local
// reuse from that moment, and production recovery
// (`recoverPendingDeckJobGrantRevocations`, run at startup and on a
// bounded-backoff loop) retries by id until Deck acknowledges. Storage
// failures surface as `deck_job_grant_storage_error`, never as authority
// outcomes, and no path here logs or persists a bearer or its hash.
import { fetchDeckAllowed } from "../test-support/deck-isolation.js";
import {
  getDeckJobGrantRevocation,
  isDeckJobGrantLocallyTerminal,
  listPendingDeckJobGrantRevocations,
  markDeckJobGrantRevocationRevoked,
  recordDeckJobGrantRevocationAuthorityFailure,
  recordPendingDeckJobGrantRevocation,
  type DeckJobGrantRevocationRecord,
} from "../repository/deck-job-grant-revocations.js";
import { getAgentDeckApiUrl } from "./agent-deck.js";

/** Deck-fixed Runner grant lifetime: five minutes. Dealer never sets expiry. */
export const DECK_JOB_GRANT_MAX_TTL_MS = 5 * 60 * 1000;
/** Same Deck-fixed lifetime; kept as the named default for callers. */
export const DECK_JOB_GRANT_DEFAULT_TTL_MS = DECK_JOB_GRANT_MAX_TTL_MS;

/** Deck's only Runner-grant profiles. */
export type DeckJobGrantProfile = "readonly" | "edit";

/** The scope Dealer requests and Deck echoes back on the issued grant. */
export interface DeckJobGrantScope {
  /** Human-readable grant label Deck requires on every issue request. */
  label: string;
  /** Deck id the grant is scoped to (Deck's `defaultDeck` field). */
  defaultDeck: string;
  /** Contractual run identity — see `runIdForDealerSession`. */
  runId: string;
  /** Workspace root (worktree path) the grant is scoped to. */
  workspaceRoot: string;
  /** Deck profile (`readonly` or `edit`) the grant is scoped to. */
  profile: DeckJobGrantProfile;
  /** Dispatcher submitter identity the grant is issued for. */
  submitter: string;
  /** Dealer session the grant is bound to, or null when unbound. */
  sessionId?: string | null;
}

/**
 * Issue request. Deliberately carries no `expiresAt`: Deck fixes Runner
 * expiry at five minutes and the create route rejects a supplied expiry.
 */
export interface DeckJobGrantRequest extends DeckJobGrantScope {}

/** A validated Deck-issued grant. `id` routes revocation; `token` is the bearer. */
export interface DeckJobGrant extends Required<Omit<DeckJobGrantScope, "sessionId">> {
  id: string;
  token: string;
  /** Deck v1 Runner-grant identity, pinned by the validator. */
  grantKind: "runner";
  /** Exactly `[defaultDeck]` — the single deck this grant may act on. */
  allowedDecks: string[];
  sessionId: string | null;
  expiresAt: string;
  expiresAtMs: number;
}

export type DeckJobGrantErrorCode =
  | "deck_job_grant_missing"
  | "deck_job_grant_scope_mismatch"
  | "deck_job_grant_expired"
  | "deck_job_grant_unbounded_expiry"
  | "deck_job_grant_denied"
  // NOT-1337: the durable revocation store could not be read or written.
  // Distinct from an authority denial so callers never report a storage
  // failure as (or mistake it for) a successful cleanup.
  | "deck_job_grant_storage_error";

export class DeckJobGrantError extends Error {
  readonly code: DeckJobGrantErrorCode;
  constructor(code: DeckJobGrantErrorCode, message: string) {
    super(message);
    this.name = "DeckJobGrantError";
    this.code = code;
  }
}

function grantError(code: DeckJobGrantErrorCode, message: string): DeckJobGrantError {
  return new DeckJobGrantError(code, `${code}: ${message}`);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw grantError("deck_job_grant_missing", `deck job grant is missing ${field}`);
  }
  return value;
}

function requiredProfile(value: unknown, field: string): DeckJobGrantProfile {
  if (value !== "readonly" && value !== "edit") {
    throw grantError("deck_job_grant_missing", `deck job grant is missing a valid ${field} profile (readonly|edit)`);
  }
  return value;
}

/**
 * NOT-1336: the explicit Dealer-session → contractual-run-identity mapping.
 * A Dealer worker session *is* the run Deck scopes the grant to, so the run
 * id is the session id verbatim — never a correlation id, never fabricated.
 */
export function runIdForDealerSession(dealerSessionId: string): string {
  if (typeof dealerSessionId !== "string" || dealerSessionId.trim() === "") {
    throw grantError("deck_job_grant_missing", "deck job grant request is missing the Dealer session identity");
  }
  return dealerSessionId;
}

/**
 * Build a Deck-shaped issue request for one Dealer session. Fails closed
 * before any transport call when an identity is missing or the profile is
 * outside Deck's `readonly|edit` contract. No expiry is computed or carried:
 * Deck fixes Runner expiry at five minutes.
 */
export function buildDeckJobGrantRequest(opts: {
  dealerSessionId: string;
  label: string;
  defaultDeck: string;
  workspaceRoot: string;
  profile: DeckJobGrantProfile;
  submitter: string;
  sessionId?: string | null;
}): DeckJobGrantRequest {
  return {
    label: requiredString(opts.label, "label"),
    defaultDeck: requiredString(opts.defaultDeck, "defaultDeck"),
    runId: runIdForDealerSession(opts.dealerSessionId),
    workspaceRoot: requiredString(opts.workspaceRoot, "workspaceRoot"),
    profile: requiredProfile(opts.profile, "profile"),
    submitter: requiredString(opts.submitter, "submitter"),
    sessionId: opts.sessionId ?? null,
  };
}

/**
 * Validate a Deck-issued (or Runner-supplied) grant against the requested
 * scope — fail closed on stale/unbounded expiry, any scope mismatch, missing
 * requested identity, or a null session on a session-bound expectation.
 * Reads Deck's persisted shape (`workspaceRoot`/`profile`/`defaultDeck`) and
 * pins the Runner identity: `grantKind` must be `runner` and `allowedDecks`
 * exactly `[defaultDeck]`.
 * Pure: mints nothing, performs no I/O. `issued` keeps the grant record and
 * the bearer separate, exactly as Deck's create response does.
 */
export function validateDeckJobGrant(
  issued: { grant: unknown; token: unknown },
  expected: DeckJobGrantScope,
  nowMs: number = Date.now(),
): DeckJobGrant {
  const token = requiredString(issued?.token, "token");
  const grant = issued?.grant as Record<string, unknown> | null;
  if (!grant || typeof grant !== "object") {
    throw grantError("deck_job_grant_missing", "deck job grant is missing the grant record");
  }
  const id = requiredString(grant.id, "grant id");
  // Match Deck v1 client-grants.ts before accepting the bearer alongside its scope.
  const bearerId = /^adg_(ag_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_\S+$/.exec(token)?.[1];
  if (bearerId !== id) {
    throw grantError("deck_job_grant_scope_mismatch", "token does not match grant id");
  }
  const scoped = (field: string): string => requiredString(grant[field], field);
  const label = scoped("label");
  const defaultDeck = scoped("defaultDeck");
  const runId = scoped("runId");
  const workspaceRoot = scoped("workspaceRoot");
  const profile = requiredProfile(grant.profile, "profile");
  const submitter = scoped("submitter");

  // Runner-grant identity (Deck v1 contract): the persisted record must
  // identify itself as a Runner grant scoped to exactly one deck — carrying
  // the requested defaultDeck among broader authority is not Runner scope.
  const grantKind = grant.grantKind;
  if (typeof grantKind !== "string" || grantKind.trim() === "") {
    throw grantError("deck_job_grant_missing", "deck job grant is missing grantKind");
  }
  if (grantKind !== "runner") {
    throw grantError("deck_job_grant_scope_mismatch", `deck job grant ${id} grantKind is not a Runner grant`);
  }
  const allowedDecksRaw = grant.allowedDecks;
  if (!Array.isArray(allowedDecksRaw) || allowedDecksRaw.some((d) => typeof d !== "string" || d.trim() === "")) {
    throw grantError("deck_job_grant_missing", "deck job grant is missing allowedDecks");
  }
  const allowedDecks = allowedDecksRaw as string[];

  const expiresAtRaw = grant.expiresAt;
  const expiresAtMs = typeof expiresAtRaw === "string" ? Date.parse(expiresAtRaw) : NaN;
  if (!Number.isFinite(expiresAtMs)) {
    throw grantError("deck_job_grant_missing", "deck job grant is missing a valid expiresAt");
  }
  if (expiresAtMs <= nowMs) {
    throw grantError("deck_job_grant_expired", `deck job grant ${id} is stale (expired)`);
  }
  if (expiresAtMs > nowMs + DECK_JOB_GRANT_MAX_TTL_MS) {
    throw grantError("deck_job_grant_unbounded_expiry", `deck job grant ${id} expiry exceeds the bounded window`);
  }

  const mismatch = (field: string, want: string, got: string) => {
    if (want !== got) {
      throw grantError(
        "deck_job_grant_scope_mismatch",
        `deck job grant ${id} ${field} does not match the requested scope`,
      );
    }
  };
  mismatch("label", requiredString(expected.label, "requested label"), label);
  const expectedDefaultDeck = requiredString(expected.defaultDeck, "requested defaultDeck");
  mismatch("defaultDeck", expectedDefaultDeck, defaultDeck);
  if (allowedDecks.length !== 1 || allowedDecks[0] !== expectedDefaultDeck) {
    throw grantError(
      "deck_job_grant_scope_mismatch",
      `deck job grant ${id} allowedDecks is not exactly the requested deck`,
    );
  }
  mismatch("runId", requiredString(expected.runId, "requested runId"), runId);
  mismatch("workspaceRoot", requiredString(expected.workspaceRoot, "requested workspaceRoot"), workspaceRoot);
  mismatch("profile", requiredProfile(expected.profile, "requested profile"), profile);
  mismatch("submitter", requiredString(expected.submitter, "requested submitter"), submitter);

  // Session binding: a non-empty requested session makes the grant
  // session-bound. When Deck's persisted record carries a sessionId, a
  // null/mismatched value then fails closed; the runId equality above (the
  // Dealer session mapped verbatim) carries the binding when the record
  // carries no sessionId field at all.
  let sessionId: string | null = null;
  if (grant.sessionId !== null && grant.sessionId !== undefined) {
    sessionId = requiredString(grant.sessionId, "sessionId");
  }
  if (typeof expected.sessionId === "string" && expected.sessionId.trim() !== "") {
    if ("sessionId" in grant && sessionId !== expected.sessionId) {
      throw grantError(
        "deck_job_grant_scope_mismatch",
        `deck job grant ${id} sessionId does not match the requested session`,
      );
    }
    if (sessionId !== null && sessionId !== expected.sessionId) {
      throw grantError(
        "deck_job_grant_scope_mismatch",
        `deck job grant ${id} sessionId does not match the requested session`,
      );
    }
  }

  return {
    id,
    token,
    grantKind: "runner",
    allowedDecks: [defaultDeck],
    label,
    defaultDeck,
    runId,
    workspaceRoot,
    profile,
    submitter,
    sessionId,
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
  };
}

/** Split Deck's `{success, data:{grant, token}}` envelope and validate it. */
export function parseDeckJobGrantResponse(
  json: unknown,
  expected: DeckJobGrantScope,
  nowMs: number = Date.now(),
): DeckJobGrant {
  const envelope = json as { success?: boolean; data?: { grant?: unknown; token?: unknown } } | null;
  if (!envelope || typeof envelope !== "object" || envelope.success !== true || !envelope.data) {
    throw grantError("deck_job_grant_denied", "Agent Deck refused the job grant issue request");
  }
  return validateDeckJobGrant({ grant: envelope.data.grant, token: envelope.data.token }, expected, nowMs);
}

export type DeckJobGrantFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface DeckJobGrantTransportOptions {
  /** Guarded transport; defaults to `fetchDeckAllowed` (test-guarded). */
  fetchFn?: DeckJobGrantFetch;
  /** Fixed virtual validation time, resolved at validation (response) time. */
  nowMs?: number;
  /**
   * Response-time clock for the remaining-TTL check: consulted only after
   * Deck answers, so request/processing latency cannot shrink the bound.
   * Takes precedence over `nowMs`; defaults to `Date.now()` at response time.
   * Tests inject a virtual clock here to simulate mint latency.
   */
  nowFn?: () => number;
  timeoutMs?: number;
  /**
   * Box admin secret presented as the dispatcher Bearer. Defaults to
   * `AGENT_DECK_ADMIN_SECRET` (or `AGENT_DECK_BOX_ADMIN_SECRET`). Missing
   * credentials fail closed before any transport call; the secret is never
   * logged or echoed into errors.
   */
  adminSecret?: string;
  /** Trusted-dispatcher identity sent as `x-agent-deck-dispatcher-id`. */
  dispatcherId?: string;
}

const DEFAULT_DISPATCHER_ID = "dealer";

function resolveDispatcherAuth(opts?: DeckJobGrantTransportOptions): { adminSecret: string; dispatcherId: string } {
  const adminSecret =
    opts?.adminSecret?.trim() ||
    process.env.AGENT_DECK_ADMIN_SECRET?.trim() ||
    process.env.AGENT_DECK_BOX_ADMIN_SECRET?.trim() ||
    "";
  if (!adminSecret) {
    throw grantError(
      "deck_job_grant_denied",
      "Agent Deck job grant dispatcher credentials are missing (box admin secret required)",
    );
  }
  const dispatcherId = opts?.dispatcherId?.trim() || process.env.AGENT_DECK_DISPATCHER_ID?.trim() || DEFAULT_DISPATCHER_ID;
  return { adminSecret, dispatcherId };
}

function transportFetch(opts?: DeckJobGrantTransportOptions): DeckJobGrantFetch {
  return opts?.fetchFn ?? ((url, init) => fetchDeckAllowed(url, init));
}

/**
 * Strict loopback test for URL hostnames. Unlike a prefix check, DNS names
 * that merely start with `127.` (e.g. `127.0.0.1.evil.com`) are not local,
 * and neither is the ambiguous `0.0.0.0`. URL parsing already normalizes
 * numeric IPv4 forms and IPv4-mapped IPv6 (`::ffff:127.0.0.1` arrives as
 * `::ffff:7f00:1`), so the mapped form is matched in its parsed shape.
 */
function isTrustedLocalDeckHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/\.$/, "").replace(/^\[(.*)\]$/, "$1");
  if (h === "localhost" || h === "::1") return true;
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(h)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return ipv4 !== null && ipv4[1] === "127" && ipv4.slice(2).every((octet) => Number(octet) <= 255);
}

/**
 * Resolve the Deck API base URL for the authenticated grant transport and
 * refuse anything but a trusted local (loopback, http/https) endpoint.
 * Runs before dispatcher credentials are resolved or any authenticated
 * request is constructed, so a remote `AGENT_DECK_API_URL` or configured
 * host can never receive the box admin secret. (Under the test guard,
 * `getAgentDeckApiUrl` additionally refuses undeclared endpoints; this
 * check is the production control and applies even with an injected
 * transport double.) The rejection names no URL and no secret.
 */
function resolveTrustedLocalDeckApiUrl(): string {
  const base = getAgentDeckApiUrl();
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw grantError("deck_job_grant_denied", "Agent Deck job grant endpoint is not a trusted local Deck endpoint");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !isTrustedLocalDeckHost(parsed.hostname)) {
    throw grantError("deck_job_grant_denied", "Agent Deck job grant endpoint is not a trusted local Deck endpoint");
  }
  return base;
}

async function postGrant(
  pathSuffix: string,
  body: string | undefined,
  opts?: DeckJobGrantTransportOptions,
): Promise<unknown> {
  const baseUrl = resolveTrustedLocalDeckApiUrl();
  const auth = resolveDispatcherAuth(opts);
  const res = await transportFetch(opts)(`${baseUrl}${pathSuffix}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${auth.adminSecret}`,
      "x-agent-deck-dispatcher-id": auth.dispatcherId,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
    ...(body !== undefined ? { body } : {}),
    signal: AbortSignal.timeout(opts?.timeoutMs ?? 8_000),
  });
  // Fail closed on the status alone: an error body is never echoed into the
  // error (it may carry bearer material) and nothing is logged here.
  if (!res.ok) {
    throw grantError("deck_job_grant_denied", `Agent Deck job grant request denied: HTTP ${res.status}`);
  }
  return (await res.json().catch(() => null)) as unknown;
}

/**
 * Ask Deck (trusted-dispatcher transport) to issue a scoped Runner job
 * grant, then validate the issued record against the request before handing
 * out the bearer. The wire body is exactly Deck's contract shape; no
 * `expiresAt` is supplied (Deck fixes Runner expiry at five minutes).
 */
export async function issueDeckJobGrant(
  request: DeckJobGrantRequest,
  opts?: DeckJobGrantTransportOptions,
): Promise<DeckJobGrant> {
  const expected: DeckJobGrantScope = {
    label: requiredString(request.label, "label"),
    defaultDeck: requiredString(request.defaultDeck, "defaultDeck"),
    runId: requiredString(request.runId, "runId"),
    workspaceRoot: requiredString(request.workspaceRoot, "workspaceRoot"),
    profile: requiredProfile(request.profile, "profile"),
    submitter: requiredString(request.submitter, "submitter"),
    sessionId: request.sessionId ?? null,
  };
  const body = JSON.stringify({
    label: expected.label,
    defaultDeck: expected.defaultDeck,
    runId: expected.runId,
    workspaceRoot: expected.workspaceRoot,
    profile: expected.profile,
    submitter: expected.submitter,
  });
  const json = await postGrant("/api/agent-grants", body, opts);
  // Measure the remaining TTL at response time: Deck computes expiresAt
  // from its own issuance instant, so validating against a request-time
  // capture would reject authentic grants by the request latency. The
  // injected clock (nowFn, consulted here after Deck answered) or a fixed
  // nowMs keeps this deterministic under virtual time.
  const responseNowMs = opts?.nowFn ? opts.nowFn() : (opts?.nowMs ?? Date.now());
  return parseDeckJobGrantResponse(json, expected, responseNowMs);
}

/**
 * Revoke an issued grant by its Deck-issued id — never by bearer. Only
 * Deck's affirmative `{success:true, data:{id|revoked}}` acknowledgement
 * counts: a bare 2xx (empty object, missing data, or another grant's id)
 * is a denial, never reported as revoked authority.
 */
export async function revokeDeckJobGrant(id: string, opts?: DeckJobGrantTransportOptions): Promise<void> {
  const grantId = requiredString(id, "grant id");
  const json = await postGrant(`/api/agent-grants/${encodeURIComponent(grantId)}/revoke`, undefined, opts);
  const envelope = json as { success?: boolean; data?: { id?: unknown; revoked?: unknown } } | null;
  const data = envelope?.data;
  const acknowledged =
    envelope !== null &&
    typeof envelope === "object" &&
    envelope.success === true &&
    data !== null &&
    typeof data === "object" &&
    (data.revoked === true || data.id === grantId) &&
    (data.id === undefined || data.id === grantId);
  if (!acknowledged) {
    throw grantError("deck_job_grant_denied", "Agent Deck did not acknowledge the job grant revoke request");
  }
}

// ---------------------------------------------------------------------------
// NOT-1337: terminal grant state + production revocation recovery.
// ---------------------------------------------------------------------------

/** First retry delay after one failed authority call. */
export const DECK_JOB_GRANT_REVOCATION_BASE_BACKOFF_MS = 30_000;
/** Retry delays never exceed this bound, however many attempts fail. */
export const DECK_JOB_GRANT_REVOCATION_MAX_BACKOFF_MS = 30 * 60 * 1000;
/** Default cadence of the production recovery loop started at server boot. */
export const DECK_JOB_GRANT_REVOCATION_RECOVERY_INTERVAL_MS = 60_000;

/**
 * Bounded exponential backoff for revocation retries: `failedAttempts`
 * (1-based — the retry scheduled after that many failed authority calls)
 * waits BASE * 2^(n-1), capped at MAX. Deterministic (no jitter): the
 * persisted `next_retry_at` is the schedule, so a restart resumes it
 * exactly instead of re-deriving a random instant.
 */
export function deckJobGrantRevocationBackoffMs(failedAttempts: number): number {
  const n = Number.isFinite(failedAttempts) ? Math.max(1, Math.floor(failedAttempts)) : 1;
  return Math.min(DECK_JOB_GRANT_REVOCATION_BASE_BACKOFF_MS * 2 ** (n - 1), DECK_JOB_GRANT_REVOCATION_MAX_BACKOFF_MS);
}

export interface DeckJobGrantLifecycleOptions extends DeckJobGrantTransportOptions {}

export type DeckJobGrantCleanupResult =
  | { status: "revoked"; grantId: string; attempts: number }
  | {
      status: "pending";
      grantId: string;
      attempts: number;
      nextRetryAtMs: number;
      failureKind: "authority";
    };

export interface DeckJobGrantRevocationRecoveryResult {
  /** Grant ids Deck acknowledged during this sweep. */
  revoked: string[];
  /** Grant ids attempted this sweep that remain pending (authority failure). */
  pending: string[];
  /** Pending grant ids left untouched because their backoff instant has not arrived. */
  notDue: string[];
}

function lifecycleNowMs(opts?: DeckJobGrantLifecycleOptions): number {
  return opts?.nowFn ? opts.nowFn() : (opts?.nowMs ?? Date.now());
}

function lifecycleIso(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Wraps any store failure as `deck_job_grant_storage_error` — a distinct
 * code from every authority outcome, carrying no underlying error text
 * (which could name paths or payloads) and no secret material.
 */
function storageGrantError(err: unknown): DeckJobGrantError {
  if (err instanceof DeckJobGrantError && err.code === "deck_job_grant_storage_error") return err;
  return grantError(
    "deck_job_grant_storage_error",
    "deck job grant revocation state could not be persisted or read (storage failure)",
  );
}

/**
 * Deny local reuse of a grant that has entered cleanup. Any durable row
 * (pending or revoked) is terminal: the grant must never be used or
 * re-adopted locally again, even while Deck has not yet acknowledged the
 * revocation. An unreadable store fails closed as a storage error.
 */
export function assertDeckJobGrantUsableLocally(grantId: string): void {
  const id = requiredString(grantId, "grant id");
  let record: DeckJobGrantRevocationRecord | null;
  try {
    record = getDeckJobGrantRevocation(id);
  } catch (err) {
    throw storageGrantError(err);
  }
  if (record) {
    throw grantError(
      "deck_job_grant_denied",
      `deck job grant ${id} is terminally revoked locally (${record.status}, revocation ${record.status === "pending" ? "pending" : "acknowledged"})`,
    );
  }
}

/** True when `grantId` is terminal locally; storage failures throw, never read as usable. */
export function isDeckJobGrantTerminalLocally(grantId: string): boolean {
  const id = requiredString(grantId, "grant id");
  try {
    return isDeckJobGrantLocallyTerminal(id);
  } catch (err) {
    throw storageGrantError(err);
  }
}

/**
 * The local-use adoption path: the pure scope validator, then the
 * terminal-state check — so a grant whose cleanup has begun is refused
 * here even when Deck still (while unreachable) considers its bearer live.
 */
export function validateDeckJobGrantForLocalUse(
  issued: { grant: unknown; token: unknown },
  expected: DeckJobGrantScope,
  nowMs: number = Date.now(),
): DeckJobGrant {
  const grant = validateDeckJobGrant(issued, expected, nowMs);
  assertDeckJobGrantUsableLocally(grant.id);
  return grant;
}

/**
 * One authority attempt against an already-persisted pending row. On
 * Deck's acknowledgement the row becomes `revoked` (terminal) and no
 * further attempt is ever made for it; on authority failure the row stays
 * pending with a bounded-backoff retry instant. Storage failures throw
 * `deck_job_grant_storage_error` — a failed mark after acknowledgement
 * leaves the row pending, so the next sweep retries and Deck's
 * acknowledgement simply confirms again.
 */
async function attemptPendingDeckJobGrantRevocation(
  record: DeckJobGrantRevocationRecord,
  opts?: DeckJobGrantLifecycleOptions,
): Promise<DeckJobGrantCleanupResult> {
  try {
    await revokeDeckJobGrant(record.grantId, opts);
  } catch {
    const failedAtMs = lifecycleNowMs(opts);
    const failedAttempts = record.attempts + 1;
    const nextRetryAtMs = failedAtMs + deckJobGrantRevocationBackoffMs(failedAttempts);
    let updated: DeckJobGrantRevocationRecord | null;
    try {
      updated = recordDeckJobGrantRevocationAuthorityFailure(record.grantId, {
        nowIso: lifecycleIso(failedAtMs),
        nextRetryAtIso: lifecycleIso(nextRetryAtMs),
      });
    } catch (err) {
      throw storageGrantError(err);
    }
    return {
      status: "pending",
      grantId: record.grantId,
      attempts: updated?.attempts ?? failedAttempts,
      nextRetryAtMs,
      failureKind: "authority",
    };
  }
  const ackAtMs = lifecycleNowMs(opts);
  try {
    const marked = markDeckJobGrantRevocationRevoked(record.grantId, lifecycleIso(ackAtMs));
    if (!marked || marked.status !== "revoked") {
      throw new Error("deck job grant revocation acknowledgement was not persisted");
    }
  } catch (err) {
    throw storageGrantError(err);
  }
  return { status: "revoked", grantId: record.grantId, attempts: record.attempts };
}

/**
 * Production cleanup for one issued grant — the only path that should end
 * a grant's life. Order is the contract:
 *   1. Persist the nonsecret grant id as pending BEFORE any authority
 *      call. If that write fails, cleanup throws
 *      `deck_job_grant_storage_error` and never calls Deck untracked.
 *   2. From that instant the grant is terminal locally
 *      (`assertDeckJobGrantUsableLocally` refuses it), whatever Deck does.
 *   3. Ask Deck to revoke by id. Acknowledgement marks the row revoked
 *      and stops all retries; failure leaves it pending on bounded
 *      backoff for startup/loop recovery.
 * Repeated calls are safe: an already-revoked grant returns `revoked`
 * without an authority call, and a pending one simply attempts again.
 * Accepts the issued grant object or its id — the bearer is never read,
 * logged, or persisted.
 */
export async function cleanupDeckJobGrant(
  grant: string | Pick<DeckJobGrant, "id">,
  opts?: DeckJobGrantLifecycleOptions,
): Promise<DeckJobGrantCleanupResult> {
  const grantId = requiredString(typeof grant === "string" ? grant : grant?.id, "grant id");
  let record: DeckJobGrantRevocationRecord;
  try {
    record = recordPendingDeckJobGrantRevocation(grantId, lifecycleIso(lifecycleNowMs(opts)));
  } catch (err) {
    throw storageGrantError(err);
  }
  if (record.status === "revoked") {
    return { status: "revoked", grantId, attempts: record.attempts };
  }
  return attemptPendingDeckJobGrantRevocation(record, opts);
}

/**
 * Production recovery sweep: retries every pending revocation that is due
 * (its persisted backoff instant has arrived) through the trusted issuer,
 * by grant id alone — no grant or issuer object from before a restart is
 * needed. Server startup calls this without `force`, so pending work is
 * retried on boot only once its persisted backoff instant has arrived —
 * repeated restarts never make not-yet-due rows eligible early — and the
 * recovery loop likewise calls it on its cadence respecting backoff.
 * `force` remains an explicit caller override only; production startup
 * and the loop do not use it. One grant's authority failure never stops
 * the others; a storage failure aborts the sweep as
 * `deck_job_grant_storage_error` (distinct from authority outcomes), with
 * rows already acknowledged in this sweep durably marked.
 */
export async function recoverPendingDeckJobGrantRevocations(
  opts?: DeckJobGrantLifecycleOptions & { force?: boolean; limit?: number },
): Promise<DeckJobGrantRevocationRecoveryResult> {
  let pendingRows: DeckJobGrantRevocationRecord[];
  try {
    pendingRows = listPendingDeckJobGrantRevocations();
  } catch (err) {
    throw storageGrantError(err);
  }
  const limit = opts?.limit !== undefined && Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : undefined;
  const result: DeckJobGrantRevocationRecoveryResult = { revoked: [], pending: [], notDue: [] };
  let considered = 0;
  for (const record of pendingRows) {
    if (limit !== undefined && considered >= limit) break;
    considered += 1;
    const due = record.nextRetryAt === null || Date.parse(record.nextRetryAt) <= lifecycleNowMs(opts);
    if (!opts?.force && !due) {
      result.notDue.push(record.grantId);
      continue;
    }
    const attempt = await attemptPendingDeckJobGrantRevocation(record, opts);
    if (attempt.status === "revoked") result.revoked.push(record.grantId);
    else result.pending.push(record.grantId);
  }
  return result;
}

/**
 * Starts the bounded-backoff recovery loop (production: server boot).
 * Each tick is one `recoverPendingDeckJobGrantRevocations` sweep; sweep
 * failures go to `onError` (default: swallowed — the pending rows stay
 * durable and the next tick retries; startup performs the loud report).
 * The timer is unref'd so it never keeps a process alive. Returns the
 * stop function.
 */
export function startDeckJobGrantRevocationRecoveryLoop(
  opts?: DeckJobGrantLifecycleOptions & {
    intervalMs?: number;
    onError?: (err: unknown) => void;
  },
): () => void {
  const intervalMs = opts?.intervalMs ?? DECK_JOB_GRANT_REVOCATION_RECOVERY_INTERVAL_MS;
  const timer = setInterval(() => {
    void recoverPendingDeckJobGrantRevocations(opts).catch((err: unknown) => {
      try {
        opts?.onError?.(err);
      } catch {
        // A throwing error hook must never kill the loop.
      }
    });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
