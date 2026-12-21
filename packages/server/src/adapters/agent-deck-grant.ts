// packages/server/src/adapters/agent-deck-grant.ts
//
// NOT-1336: typed authority adapter + scope validator for Deck-issued Runner
// job grants — and nothing else (no spawn wiring, no MCP fallback, no worker
// admin access). The contract follows Agent Deck's `routes/agent-grants.ts`
// and `auth/job-grant-contract.ts`: Dealer, as the trusted-local dispatcher,
// asks Deck to issue a scoped grant at `POST /api/agent-grants`, parses
// `data.grant.id` and `data.token` separately (metadata id vs. bearer), and
// revokes by the issued id at `POST /api/agent-grants/:id/revoke`. The
// PR-335 `/api/launch/deck-grants` shape is deliberately absent here.
//
// Runner-supplied grants are adopted through the same pure validator
// (`validateDeckJobGrant`) without minting anything: stale, unbounded,
// mis-scoped, or identity-missing payloads — including a null session on a
// session-bound grant — fail closed. Error messages carry field names and
// HTTP statuses only, never bearer material.
import { fetchDeckAllowed } from "../test-support/deck-isolation.js";
import { getAgentDeckApiUrl } from "./agent-deck.js";

const DEALER_HEADERS = { "x-agent-deck-client": "dealer" } as const;

/** Longest lifetime a Dealer-requested or accepted job grant may carry. */
export const DECK_JOB_GRANT_MAX_TTL_MS = 4 * 60 * 60 * 1000;
/** Lifetime requested when a caller does not pin an expiry. */
export const DECK_JOB_GRANT_DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;

/** The scope Dealer requests and Deck echoes back on the issued grant. */
export interface DeckJobGrantScope {
  /** Contractual run identity — see `runIdForDealerSession`. */
  runId: string;
  /** Dispatcher submitter identity the grant is issued for. */
  submitter: string;
  /** Workspace (worktree path) the grant is scoped to. */
  workspace: string;
  deckId: string;
  /** Worker profile (runtime profile name) the grant is scoped to. */
  workerProfile: string;
  /** Dealer session the grant is bound to, or null when unbound. */
  sessionId?: string | null;
}

export interface DeckJobGrantRequest extends DeckJobGrantScope {
  /** ISO-8601 expiry, always bounded by `DECK_JOB_GRANT_MAX_TTL_MS`. */
  expiresAt: string;
}

/** A validated Deck-issued grant. `id` routes revocation; `token` is the bearer. */
export interface DeckJobGrant extends Required<Omit<DeckJobGrantScope, "sessionId">> {
  id: string;
  token: string;
  sessionId: string | null;
  expiresAt: string;
  expiresAtMs: number;
}

export type DeckJobGrantErrorCode =
  | "deck_job_grant_missing"
  | "deck_job_grant_scope_mismatch"
  | "deck_job_grant_expired"
  | "deck_job_grant_unbounded_expiry"
  | "deck_job_grant_denied";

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
 * Build a bounded issue request for one Dealer session. Fails closed before
 * any transport call when an identity is missing or the expiry is stale or
 * beyond the bounded window.
 */
export function buildDeckJobGrantRequest(opts: {
  dealerSessionId: string;
  submitter: string;
  workspace: string;
  deckId: string;
  workerProfile: string;
  sessionId?: string | null;
  /** Absolute ISO expiry (epoch ms). Defaults to `nowMs + DEFAULT_TTL`. */
  expiresAtMs?: number;
  /** Virtual clock for tests; defaults to wall time in production. */
  nowMs?: number;
}): DeckJobGrantRequest {
  const nowMs = opts.nowMs ?? Date.now();
  const runId = runIdForDealerSession(opts.dealerSessionId);
  const submitter = requiredString(opts.submitter, "submitter");
  const workspace = requiredString(opts.workspace, "workspace");
  const deckId = requiredString(opts.deckId, "deckId");
  const workerProfile = requiredString(opts.workerProfile, "workerProfile");
  const expiresAtMs = opts.expiresAtMs ?? nowMs + DECK_JOB_GRANT_DEFAULT_TTL_MS;
  if (!Number.isFinite(expiresAtMs)) {
    throw grantError("deck_job_grant_missing", "deck job grant request is missing a valid expiry");
  }
  if (expiresAtMs <= nowMs) {
    throw grantError("deck_job_grant_expired", "deck job grant expiry is stale (expiry must be in the future)");
  }
  if (expiresAtMs > nowMs + DECK_JOB_GRANT_MAX_TTL_MS) {
    throw grantError(
      "deck_job_grant_unbounded_expiry",
      `deck job grant expiry exceeds the bounded window of ${DECK_JOB_GRANT_MAX_TTL_MS}ms`,
    );
  }
  return {
    runId,
    submitter,
    workspace,
    deckId,
    workerProfile,
    sessionId: opts.sessionId ?? null,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

/**
 * Validate a Deck-issued (or Runner-supplied) grant against the requested
 * scope — fail closed on stale/unbounded expiry, any scope mismatch, missing
 * requested identity, or a null session on a session-bound expectation.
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
  const scoped = (field: keyof Omit<DeckJobGrantScope, "sessionId">): string =>
    requiredString(grant[field], field);
  const runId = scoped("runId");
  const submitter = scoped("submitter");
  const workspace = scoped("workspace");
  const deckId = scoped("deckId");
  const workerProfile = scoped("workerProfile");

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
  mismatch("runId", requiredString(expected.runId, "requested runId"), runId);
  mismatch("submitter", requiredString(expected.submitter, "requested submitter"), submitter);
  mismatch("workspace", requiredString(expected.workspace, "requested workspace"), workspace);
  mismatch("deckId", requiredString(expected.deckId, "requested deckId"), deckId);
  mismatch("workerProfile", requiredString(expected.workerProfile, "requested workerProfile"), workerProfile);

  // Session binding: a non-empty requested session makes the grant
  // session-bound — a null/empty grant session then fails closed.
  let sessionId: string | null = null;
  if (grant.sessionId !== null && grant.sessionId !== undefined) {
    sessionId = requiredString(grant.sessionId, "sessionId");
  }
  if (typeof expected.sessionId === "string" && expected.sessionId.trim() !== "") {
    if (sessionId !== expected.sessionId) {
      throw grantError(
        "deck_job_grant_scope_mismatch",
        `deck job grant ${id} sessionId does not match the requested session`,
      );
    }
  }

  return { id, token, runId, submitter, workspace, deckId, workerProfile, sessionId, expiresAt: new Date(expiresAtMs).toISOString(), expiresAtMs };
}

/** Split Deck's `{success, data:{grant, token}}` envelope and validate it. */
export function parseDeckJobGrantResponse(
  json: unknown,
  expected: DeckJobGrantScope,
  nowMs: number = Date.now(),
): DeckJobGrant {
  const envelope = json as { success?: boolean; data?: { grant?: unknown; token?: unknown } } | null;
  if (!envelope || typeof envelope !== "object" || envelope.success === false || !envelope.data) {
    throw grantError("deck_job_grant_denied", "Agent Deck refused the job grant issue request");
  }
  return validateDeckJobGrant({ grant: envelope.data.grant, token: envelope.data.token }, expected, nowMs);
}

export type DeckJobGrantFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface DeckJobGrantTransportOptions {
  /** Guarded transport; defaults to `fetchDeckAllowed` (test-guarded). */
  fetchFn?: DeckJobGrantFetch;
  nowMs?: number;
  timeoutMs?: number;
}

function transportFetch(opts?: DeckJobGrantTransportOptions): DeckJobGrantFetch {
  return opts?.fetchFn ?? ((url, init) => fetchDeckAllowed(url, init));
}

async function postGrant(
  pathSuffix: string,
  body: string | undefined,
  opts?: DeckJobGrantTransportOptions,
): Promise<unknown> {
  const res = await transportFetch(opts)(`${getAgentDeckApiUrl()}${pathSuffix}`, {
    method: "POST",
    headers: {
      ...DEALER_HEADERS,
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
 * Ask Deck (trusted-local dispatcher transport) to issue a scoped Runner job
 * grant, then validate the issued record against the request before handing
 * out the bearer. No Authorization/admin bearer is ever sent.
 */
export async function issueDeckJobGrant(
  request: DeckJobGrantRequest,
  opts?: DeckJobGrantTransportOptions,
): Promise<DeckJobGrant> {
  const nowMs = opts?.nowMs ?? Date.now();
  // Re-validate the request locally first: identity present, expiry bounded.
  const expected: DeckJobGrantScope = {
    runId: requiredString(request.runId, "runId"),
    submitter: requiredString(request.submitter, "submitter"),
    workspace: requiredString(request.workspace, "workspace"),
    deckId: requiredString(request.deckId, "deckId"),
    workerProfile: requiredString(request.workerProfile, "workerProfile"),
    sessionId: request.sessionId ?? null,
  };
  const expiresAtMs = Date.parse(request.expiresAt);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw grantError("deck_job_grant_expired", "deck job grant request expiry is stale");
  }
  if (expiresAtMs > nowMs + DECK_JOB_GRANT_MAX_TTL_MS) {
    throw grantError("deck_job_grant_unbounded_expiry", "deck job grant request expiry exceeds the bounded window");
  }
  const body = JSON.stringify({
    runId: expected.runId,
    submitter: expected.submitter,
    workspace: expected.workspace,
    deckId: expected.deckId,
    workerProfile: expected.workerProfile,
    sessionId: expected.sessionId ?? null,
    expiresAt: request.expiresAt,
  });
  const json = await postGrant("/api/agent-grants", body, opts);
  return parseDeckJobGrantResponse(json, expected, nowMs);
}

/** Revoke an issued grant by its Deck-issued id — never by bearer. */
export async function revokeDeckJobGrant(id: string, opts?: DeckJobGrantTransportOptions): Promise<void> {
  const grantId = requiredString(id, "grant id");
  const json = await postGrant(`/api/agent-grants/${encodeURIComponent(grantId)}/revoke`, undefined, opts);
  const envelope = json as { success?: boolean } | null;
  if (!envelope || typeof envelope !== "object" || envelope.success === false) {
    throw grantError("deck_job_grant_denied", "Agent Deck refused the job grant revoke request");
  }
}
