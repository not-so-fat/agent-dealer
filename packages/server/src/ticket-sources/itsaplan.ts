// packages/server/src/ticket-sources/itsaplan.ts
//
// NOT-1953: It's a Plan as the second TicketSource implementation. It's a
// Plan is a self-hosted issue tracker with an HTTP API; Dealer queues a
// ticket by its key (`KEY-12`), reads it once at create, and after a merge
// confirms the tracker's own GitHub integration advanced it — falling back
// to one `PATCH` move to the project's completed column only when it did
// not. No comments, no status sync, no webhooks.
//
// Configuration (`AGENT_DEALER_TICKET_SOURCES`, a JSON map of source kind to
// `{ secretEnv, baseUrl }`): the value names the env var holding the API
// key, never the secret itself — the same pattern as
// `packages/shared/src/github-credentials.ts`. A malformed setting, a
// missing secret or a missing `baseUrl` disables only this source (logged
// once, kind named) and never stops the server starting.
import { createHash } from "node:crypto";
import { keyPrefixedLink } from "./registry.js";
import { TicketSourceError, type TicketSource } from "./types.js";

export const TICKET_SOURCES_ENV = "AGENT_DEALER_TICKET_SOURCES";
export const ITSAPLAN_KIND = "itsaplan";

const REQUEST_TIMEOUT_MS = 5_000;
const SECRET_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Kinds the setting may name without an "unknown kind" log line. `linear`
 * is registered from `LINEAR_API_KEY` alone — a `linear` entry here is
 * ignored (the setting does not rename Linear's key). */
const KNOWN_KINDS = new Set(["linear", "external", ITSAPLAN_KIND]);

export type ItsaplanConfigState = "configured" | "not_configured" | "invalid_setting" | "missing_secret";

export interface ItsaplanConfig {
  state: ItsaplanConfigState;
  /** API base URL (no trailing slash) — present only when configured. */
  baseUrl?: string;
  /** The secret value — present only when configured; never logged/stored. */
  secret?: string;
  /** Name of the env var holding the secret — never the value. */
  secretEnv?: string;
}

/** One log line per distinct problem, per process. Keys hash the raw
 * setting so a log line never carries setting contents. */
const loggedProblems = new Set<string>();

function logProblemOnce(rawSetting: string, problem: string, message: string): void {
  const digest = createHash("sha256").update(rawSetting).digest("hex").slice(0, 12);
  const key = `${digest}:${problem}`;
  if (loggedProblems.has(key)) return;
  loggedProblems.add(key);
  console.warn(`[ticket-sources] ${message}`);
}

interface ParsedSetting {
  raw: string;
  /** Present when the setting is a JSON object; absent when unset/malformed. */
  entries: Record<string, unknown> | null;
  malformed: boolean;
}

function parseTicketSourceSetting(env: Record<string, string | undefined>): ParsedSetting {
  const raw = env[TICKET_SOURCES_ENV] ?? "";
  if (raw.trim() === "") return { raw, entries: null, malformed: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { raw, entries: null, malformed: true };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { raw, entries: null, malformed: true };
  }
  const entries = parsed as Record<string, unknown>;
  for (const kind of Object.keys(entries)) {
    if (!KNOWN_KINDS.has(kind)) {
      logProblemOnce(raw, `unknown:${kind}`, `unknown ticket source kind "${kind}" in ${TICKET_SOURCES_ENV} ignored`);
    }
  }
  return { raw, entries, malformed: false };
}

/**
 * Resolve the It's a Plan configuration from `env` (default `process.env`),
 * read fresh on every call so a corrected secret takes effect without a
 * restart. Never throws: every broken shape resolves to a disabled state
 * with the reason the status route reports.
 */
export function resolveItsaplanConfig(
  env: Record<string, string | undefined> = process.env
): ItsaplanConfig {
  const { raw, entries, malformed } = parseTicketSourceSetting(env);
  if (malformed) {
    logProblemOnce(
      raw,
      "itsaplan:invalid-json",
      `itsaplan: ${TICKET_SOURCES_ENV} is malformed, so the itsaplan ticket source is disabled`
    );
    return { state: "invalid_setting" };
  }
  if (!entries || !(ITSAPLAN_KIND in entries)) return { state: "not_configured" };
  const entry = entries[ITSAPLAN_KIND];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    logProblemOnce(raw, "itsaplan:invalid-entry", `itsaplan: ${TICKET_SOURCES_ENV} entry for itsaplan is malformed, so the itsaplan ticket source is disabled`);
    return { state: "invalid_setting" };
  }
  const { secretEnv: rawSecretEnv, baseUrl: rawBaseUrl } = entry as { secretEnv?: unknown; baseUrl?: unknown };
  const secretEnv = typeof rawSecretEnv === "string" ? rawSecretEnv.trim() : "";
  const baseUrl = typeof rawBaseUrl === "string" ? rawBaseUrl.trim() : "";
  let validBaseUrl = "";
  if (baseUrl) {
    try {
      const url = new URL(baseUrl);
      if (url.protocol === "http:" || url.protocol === "https:") {
        validBaseUrl = baseUrl.replace(/\/+$/, "");
      }
    } catch {
      validBaseUrl = "";
    }
  }
  if (!SECRET_ENV_RE.test(secretEnv) || !validBaseUrl) {
    const missing = [
      ...(!SECRET_ENV_RE.test(secretEnv) ? ["secretEnv"] : []),
      ...(!validBaseUrl ? ["baseUrl"] : []),
    ].join(" and ");
    logProblemOnce(
      raw,
      "itsaplan:invalid-entry-fields",
      `itsaplan: ${TICKET_SOURCES_ENV} entry for itsaplan is missing or has an invalid ${missing}, so the itsaplan ticket source is disabled`
    );
    return { state: "invalid_setting", ...(secretEnv ? { secretEnv } : {}) };
  }
  const secret = env[secretEnv]?.trim() ?? "";
  if (!secret) {
    logProblemOnce(
      raw,
      `itsaplan:missing-secret:${secretEnv}`,
      `itsaplan: secret env var ${secretEnv} named by ${TICKET_SOURCES_ENV} is missing or empty, so the itsaplan ticket source is disabled`
    );
    return { state: "missing_secret", secretEnv };
  }
  return { state: "configured", baseUrl: validBaseUrl, secret, secretEnv };
}

/** Log any setting problem once (startup); a no-op when healthy/unset. */
export function logTicketSourceSettingProblems(
  env: Record<string, string | undefined> = process.env
): void {
  resolveItsaplanConfig(env);
}

function configuredOrThrow(config: ItsaplanConfig): { baseUrl: string; secret: string } {
  if (config.state !== "configured" || !config.baseUrl || !config.secret) {
    throw new TicketSourceError({
      kind: ITSAPLAN_KIND,
      code: "not_configured",
      message: `itsaplan ticket source is not configured (${config.state})`,
    });
  }
  return { baseUrl: config.baseUrl, secret: config.secret };
}

interface RawReply {
  status: number;
  headers?: unknown;
  json: unknown;
  text: string;
}

/** One HTTP request with a bounded timeout whose timer always clears on
 * settle. Network/timeout failures throw `unavailable`; HTTP statuses are
 * returned for the caller to map (reads) or record (the PATCH fallback). */
async function send(
  config: { baseUrl: string; secret: string },
  method: string,
  path: string,
  body?: unknown
): Promise<RawReply> {
  const url = `${config.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        "x-api-key": config.secret,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: res.status, headers: res.headers, json, text };
  } catch (err) {
    const timedOut = (err as { name?: string })?.name === "AbortError";
    throw new TicketSourceError({
      kind: ITSAPLAN_KIND,
      code: "unavailable",
      message: timedOut
        ? `itsaplan request timed out after ${REQUEST_TIMEOUT_MS}ms`
        : `itsaplan request failed: ${redactSecret(err instanceof Error ? err.message : String(err), config.secret)}`,
    });
  } finally {
    clearTimeout(timer);
  }
}

function retryAfterMs(headers: unknown): number | undefined {
  const get = (headers as { get?: (name: string) => string | null } | null)?.get;
  const raw = typeof get === "function" ? get.call(headers, "retry-after") : null;
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const when = Date.parse(raw);
  return Number.isFinite(when) ? Math.max(0, when - Date.now()) : undefined;
}

/** Map a non-2xx read reply to its normalized refusal. */
function throwForStatus(
  methodPath: string,
  status: number,
  headers: unknown
): never {
  if (status === 401 || status === 403) {
    throw new TicketSourceError({ kind: ITSAPLAN_KIND, code: "unauthorized", status, message: `itsaplan ${methodPath} refused: unauthorized (HTTP ${status})` });
  }
  if (status === 404) {
    throw new TicketSourceError({ kind: ITSAPLAN_KIND, code: "not_found", status, message: `itsaplan ${methodPath} not found (HTTP 404)` });
  }
  if (status === 429) {
    throw new TicketSourceError({ kind: ITSAPLAN_KIND, code: "rate_limited", status, retryAfterMs: retryAfterMs(headers), message: "itsaplan request rate limited (HTTP 429)" });
  }
  throw new TicketSourceError({ kind: ITSAPLAN_KIND, code: "unavailable", status, message: `itsaplan ${methodPath} unavailable (HTTP ${status})` });
}

async function getJson(config: { baseUrl: string; secret: string }, path: string): Promise<Record<string, unknown>> {
  const res = await send(config, "GET", path);
  if (res.status < 200 || res.status >= 300) throwForStatus(`GET ${path}`, res.status, res.headers);
  if (!res.json || typeof res.json !== "object" || Array.isArray(res.json)) {
    throw new TicketSourceError({ kind: ITSAPLAN_KIND, code: "unavailable", status: res.status, message: `itsaplan GET ${path} returned a malformed reply` });
  }
  return res.json as Record<string, unknown>;
}

/** `KEY-12` → project key `KEY`, sequence number `12`. */
export function parseItsaplanKey(ref: string): { projectKey: string; sequenceNumber: string } | null {
  const match = /^(.+)-(\d+)$/.exec(ref.trim());
  return match ? { projectKey: match[1]!, sequenceNumber: match[2]! } : null;
}

/** The five contract state categories a resolved column may carry. */
const STATE_TYPES = new Set(["backlog", "unstarted", "started", "completed", "canceled"]);

interface ItsaplanColumn {
  id?: unknown;
  name?: unknown;
  stateType?: unknown;
}

function columnsOf(project: Record<string, unknown>): ItsaplanColumn[] {
  const columns = project.columns;
  return Array.isArray(columns) ? (columns as ItsaplanColumn[]) : [];
}

function completedColumnIdOf(project: Record<string, unknown>): string | number | null {
  for (const column of columnsOf(project)) {
    if (column?.stateType === "completed" && (typeof column.id === "string" || typeof column.id === "number")) {
      return column.id;
    }
  }
  return null;
}

/** Replace every occurrence of the API key in tracker-derived text. A
 * refusal may echo the credential back in an error field; the `failed:`
 * reason built from it is persisted in the after-merge artifact and shown
 * to operators, so the secret must never survive into it. */
function redactSecret(value: string, secret: string): string {
  return secret ? value.split(secret).join("[REDACTED]") : value;
}

/** Short, secret-free detail from a tracker refusal body. */
function refusalDetail(reply: RawReply, secret: string): string {
  const json = reply.json;
  if (json && typeof json === "object" && !Array.isArray(json)) {
    for (const field of ["code", "error", "message"]) {
      const value = (json as Record<string, unknown>)[field];
      if (typeof value === "string" && value.trim()) return redactSecret(value.trim(), secret);
    }
  }
  return redactSecret(reply.text.trim().slice(0, 200), secret);
}

export function createItsaplanTicketSource(
  resolveConfig: () => ItsaplanConfig = () => resolveItsaplanConfig()
): TicketSource {
  return {
    kind: ITSAPLAN_KIND,
    displayName: "It's a Plan",
    link(ticket, pass) {
      return keyPrefixedLink(ticket, pass);
    },
    async read(ref) {
      const config = configuredOrThrow(resolveConfig());
      const key = parseItsaplanKey(ref);
      if (!key) {
        throw new TicketSourceError({
          kind: ITSAPLAN_KIND,
          code: "not_found",
          message: `itsaplan ticket key "${ref.trim()}" is not a KEY-NUMBER key`,
        });
      }
      const issue = await getJson(
        config,
        `/projects/${encodeURIComponent(key.projectKey)}/issues/${encodeURIComponent(key.sequenceNumber)}`
      );
      if (typeof issue.id !== "number" && typeof issue.id !== "string") {
        throw new TicketSourceError({ kind: ITSAPLAN_KIND, code: "unavailable", message: "itsaplan issue reply carried no stable id" });
      }
      return {
        id: String(issue.id),
        label: typeof issue.identifier === "string" && issue.identifier ? issue.identifier : ref.trim(),
        title: typeof issue.title === "string" ? issue.title : "",
        description: typeof issue.description === "string" ? issue.description : null,
      };
    },
    async readState(id) {
      const config = configuredOrThrow(resolveConfig());
      const issue = await getJson(config, `/issues/${encodeURIComponent(id)}`);
      const identifier = typeof issue.identifier === "string" && issue.identifier ? issue.identifier : null;
      const key = identifier ? parseItsaplanKey(identifier) : null;
      if (!key) {
        throw new TicketSourceError({ kind: ITSAPLAN_KIND, code: "unavailable", message: "itsaplan issue reply carried no KEY-NUMBER identifier" });
      }
      const project = await getJson(config, `/projects/${encodeURIComponent(key.projectKey)}`);
      const columnId = issue.columnId;
      const column = columnsOf(project).find(
        (c) => String(c?.id) === String(columnId) && columnId != null
      );
      // The column is resolved only when the ticket's columnId matches a
      // project column carrying one of the five contract categories. An
      // unresolved column (dangling columnId, missing/unknown stateType)
      // is an unreadable state: category stays null and no usable
      // completed column is handed to markDone, so the after-merge check
      // can still record "advanced" from a linked PR URL but can never
      // write Done on a state it could not resolve.
      const rawStateType = column && typeof column.stateType === "string" ? column.stateType : null;
      const stateResolved =
        column !== undefined &&
        rawStateType !== null &&
        STATE_TYPES.has(rawStateType.toLowerCase());
      const development = Array.isArray(issue.development) ? issue.development : [];
      const linkedUrls = development
        .map((entry) => (entry && typeof entry === "object" ? (entry as { kind?: unknown; url?: unknown }) : null))
        .filter((entry): entry is { kind?: unknown; url?: unknown } => entry !== null && entry.kind === "pull_request")
        .map((entry) => entry.url)
        .filter((url): url is string => typeof url === "string" && url.length > 0);
      return {
        label: identifier,
        url: null,
        state: {
          name: column && typeof column.name === "string" ? column.name : null,
          category: stateResolved ? rawStateType : null,
        },
        linkedUrls,
        context: {
          projectKey: key.projectKey,
          // Only a resolved state may carry a usable completed column;
          // markDone refuses without `stateResolved: true` regardless.
          completedColumnId: stateResolved ? completedColumnIdOf(project) : null,
          stateResolved,
          stateCategory: stateResolved ? rawStateType : null,
        },
      };
    },
    async markDone(id, input) {
      let config: { baseUrl: string; secret: string };
      const resolved = resolveConfig();
      try {
        config = configuredOrThrow(resolved);
      } catch (err) {
        if (err instanceof TicketSourceError) {
          const reason =
            resolved.state === "invalid_setting"
              ? "invalid-setting"
              : resolved.state === "missing_secret"
                ? "missing-secret"
                : "not-configured";
          return { written: false, reason: `unavailable:${reason}` };
        }
        throw err;
      }
      const context = input.context as
        | { completedColumnId?: unknown; projectKey?: unknown; stateResolved?: unknown; stateCategory?: unknown }
        | undefined;
      let completedColumnId: string | number | null;
      if (context && ("completedColumnId" in context || "stateResolved" in context || "stateCategory" in context)) {
        // Defense in depth: a context from an unresolved readState (the
        // ticket's column matched no project column, or carried no known
        // category) must never permit the write, even if it happens to
        // carry a completed column id. The same applies when the resolved
        // category is already advanced (started/completed/canceled): the
        // tracker's integration has demonstrably acted, so Done is never
        // written over it.
        if (context.stateResolved !== true) {
          return { written: false, reason: "unavailable:state-unresolved" };
        }
        if (typeof context.stateCategory === "string") {
          const category = context.stateCategory.toLowerCase();
          if (category !== "backlog" && category !== "unstarted") {
            return { written: false, reason: "unavailable:state-not-stale" };
          }
        } else if (context.stateCategory === null) {
          return { written: false, reason: "unavailable:state-unresolved" };
        }
        completedColumnId =
          typeof context.completedColumnId === "string" || typeof context.completedColumnId === "number"
            ? context.completedColumnId
            : null;
      } else {
        // No readState context: the verifier calls markDone with no context
        // when the ticket could not be read (every read attempt failed).
        // Never write then — a transient read failure must not permit the
        // move when the tracker's own integration may already have advanced
        // the ticket but the read could not observe it. The verifier raises
        // its stale notice for this refusal instead.
        return { written: false, reason: "unavailable:state-unread" };
      }
      if (completedColumnId == null) {
        return { written: false, reason: "unavailable:no-completed-state" };
      }
      try {
        const reply = await send(config, "PATCH", `/issues/${encodeURIComponent(id)}`, { columnId: completedColumnId });
        if (reply.status >= 200 && reply.status < 300) return { written: true };
        const detail = refusalDetail(reply, config.secret);
        return { written: false, reason: `failed:${detail || `HTTP ${reply.status}`}` };
      } catch (err) {
        return {
          written: false,
          reason: `failed:${redactSecret(err instanceof Error ? err.message : String(err), config.secret)}`,
        };
      }
    },
  };
}

/** The registered It's a Plan source. Configuration resolves per call, so
 * `link()` works even while the tracker is unconfigured and a corrected
 * setting takes effect without a restart. */
export const itsaplanTicketSource = createItsaplanTicketSource();
