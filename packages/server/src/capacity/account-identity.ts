// packages/server/src/capacity/account-identity.ts
//
// NOT-733: sanitized per-runtime account identity for usage-cap observations.
//
// A stored cap belongs to the account that was logged in when the cap was
// observed. When the operator switches accounts (the Codex Dev incident that
// motivated this ticket), the new account must not inherit the old account's
// wait. Every identity below is:
// - local and cheap (a small JSON file read, never a subprocess or network),
// - best-effort: null (unknown) when no file or no identifier is present.
//   Unknown never invalidates a stored cap; the live capacity probe is the
//   backstop for identity-less runtimes.
//
// Two views of one login (round 2): the masked display label
// (`currentAccountIdentity`) is all the API, UI, and logs ever see, while the
// stable full key (`currentAccountKey`) is what rows persist and comparisons
// use. The masked label must never be compared for equality — distinct
// emails such as `operator@example.com` and `other@example.com` collapse to
// the same `o***@example.com` display. Token/secret-shaped values are never
// read, persisted, or logged under either view.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Runtime } from "@agent-dealer/shared";
import { resolveAmbientCodexHome, resolveMuseAuthFile } from "../cli-env.js";
import { claudeCacheFilePath } from "./claude-local-cache.js";

/** Explicit Cursor Agent auth-file override (tests point this at a fixture). */
export const CURSOR_AGENT_AUTH_FILE_ENV = "CURSOR_AGENT_AUTH_FILE";

/** Default Cursor Agent login file (community-observed, undocumented). */
export const CURSOR_AGENT_DEFAULT_RELATIVE_PATH = path.join(".cursor", "auth.json");

/**
 * Allowlisted identifier keys. Deliberately narrow: only fields that name an
 * account or user. Token/secret-shaped keys (`token`, `accessToken`,
 * `apiKey`, `jwt`, `authToken`, …) are NEVER read here — an identity source
 * that only carries secrets yields null, not a credential leak.
 */
const IDENTITY_KEYS = [
  "email",
  "user_email",
  "userEmail",
  "account_id",
  "accountId",
  "accountUuid",
  "account_uuid",
  "login_owner_id",
  "loginOwnerId",
  "user_id",
  "userId",
  "user",
  "login",
  "username",
  "sub",
] as const;

/**
 * Nested containers searched recursively (same key allowlist applies at every
 * level). `tokens` carries the observed Codex `account_id`/`login_owner_id`
 * beside secrets that are never allowlisted; `providers.meta` carries the
 * observed Muse `user_email`.
 */
const NESTED_KEYS = ["user", "account", "auth", "data", "tokens", "providers", "meta"] as const;

/** Recursion bound for nested-container search (providers.meta.user_email is depth 2). */
const MAX_IDENTITY_DEPTH = 3;

const EMAIL_LIKE_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._@+~-]*$/;
const MAX_IDENTITY_LEN = 64;
/** Comparison keys keep far more than the display label so truncation cannot collide them. */
const MAX_KEY_LEN = 128;

function stripControls(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, "").trim();
}

/** Validate an allowlisted field's raw value without masking or display truncation. */
function cleanRawIdentity(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = stripControls(raw);
  if (!clean) return null;
  if (clean.includes("@") && !EMAIL_LIKE_RE.test(clean) && !SAFE_ID_RE.test(clean)) return null;
  if (!clean.includes("@") && !SAFE_ID_RE.test(clean)) return null;
  return clean;
}

/**
 * Mask `operator@example.com` as `o***@example.com`. Non-email ids pass
 * through truncated (they are opaque account/user ids, never secrets —
 * callers must only feed allowlisted identifier fields here). Display-only:
 * never compare masked labels for equality (distinct accounts collide).
 */
export function sanitizeAccountIdentity(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = stripControls(raw);
  if (!clean) return null;
  if (clean.includes("@") && EMAIL_LIKE_RE.test(clean)) {
    const [local, domain] = clean.split("@") as [string, string];
    const masked = `${local.slice(0, 1).toLowerCase()}***@${domain.toLowerCase()}`;
    return masked.slice(0, MAX_IDENTITY_LEN);
  }
  if (!SAFE_ID_RE.test(clean)) return null;
  return clean.slice(0, MAX_IDENTITY_LEN);
}

/**
 * Stable comparison/persistence key for one login: full lowercased email or
 * full opaque id. Unlike the masked display label, distinct accounts never
 * share a key (up to a 128-char truncation no real identifier reaches).
 */
export function normalizeAccountKey(raw: unknown): string | null {
  const clean = cleanRawIdentity(raw);
  if (!clean) return null;
  const key = clean.includes("@") && EMAIL_LIKE_RE.test(clean) ? clean.toLowerCase() : clean;
  return key.slice(0, MAX_KEY_LEN);
}

/** First allowlisted identifier under `value` (raw, unmasked); null when none. */
function rawIdentityFromObject(value: unknown, depth = 0): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  for (const key of IDENTITY_KEYS) {
    const id = cleanRawIdentity(obj[key]);
    if (id) return id;
  }
  if (depth >= MAX_IDENTITY_DEPTH) return null;
  for (const nested of NESTED_KEYS) {
    const id = rawIdentityFromObject(obj[nested], depth + 1);
    if (id) return id;
  }
  return null;
}

/** Read one JSON file (null when missing, huge, or malformed). */
function readAuthJson(filePath: string): unknown {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  if (raw.length > 1024 * 1024) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** Read one JSON file and extract the masked display label. */
export function identityFromAuthFile(filePath: string): string | null {
  return sanitizeAccountIdentity(rawIdentityFromObject(readAuthJson(filePath)));
}

/** Read one JSON file and extract the stable comparison key. */
export function accountKeyFromAuthFile(filePath: string): string | null {
  return normalizeAccountKey(rawIdentityFromObject(readAuthJson(filePath)));
}

function codexAuthFilePath(): string {
  return process.env.AGENT_DEALER_CODEX_AUTH_FILE?.trim() || path.join(resolveAmbientCodexHome(), "auth.json");
}

function cursorAgentAuthFilePath(): string {
  const override = process.env[CURSOR_AGENT_AUTH_FILE_ENV]?.trim();
  if (override) return override;
  return path.join(process.env.HOME ?? os.homedir(), CURSOR_AGENT_DEFAULT_RELATIVE_PATH);
}

/** Test seam — per-runtime raw identity stub (key + label derive from it). Null restores file reads. */
let identityStubForTests: Partial<Record<Runtime, string | null>> | null = null;

export function setAccountIdentityForTests(stub: Partial<Record<Runtime, string | null>> | null): void {
  identityStubForTests = stub;
}

/**
 * Current masked display label for a runtime, or null when unknown.
 * Synchronous and local-only: file reads, never subprocess or network.
 * Display-only — comparisons use {@link currentAccountKey}.
 */
export function currentAccountIdentity(runtime: Runtime): string | null {
  if (identityStubForTests && runtime in identityStubForTests) {
    return sanitizeAccountIdentity(identityStubForTests[runtime]);
  }
  switch (runtime) {
    case "codex_local":
      return identityFromAuthFile(codexAuthFilePath());
    case "claude_code":
      return identityFromAuthFile(claudeCacheFilePath());
    case "cursor_local":
      return identityFromAuthFile(cursorAgentAuthFilePath());
    case "muse_code":
      return identityFromAuthFile(resolveMuseAuthFile());
    default:
      return null;
  }
}

/**
 * Current stable comparison key for a runtime, or null when unknown.
 * Full lowercased email or full opaque id — what rows persist and what
 * account-switch comparisons use. Never leaves the server unwrapped:
 * API/UI/log surfaces show {@link currentAccountIdentity} instead.
 */
export function currentAccountKey(runtime: Runtime): string | null {
  if (identityStubForTests && runtime in identityStubForTests) {
    return normalizeAccountKey(identityStubForTests[runtime]);
  }
  switch (runtime) {
    case "codex_local":
      return accountKeyFromAuthFile(codexAuthFilePath());
    case "claude_code":
      return accountKeyFromAuthFile(claudeCacheFilePath());
    case "cursor_local":
      return accountKeyFromAuthFile(cursorAgentAuthFilePath());
    case "muse_code":
      return accountKeyFromAuthFile(resolveMuseAuthFile());
    default:
      return null;
  }
}

/** Mask a persisted key (or legacy label, idempotently) for display/logs. */
export function displayAccountIdentity(stored: string | null): string | null {
  return sanitizeAccountIdentity(stored);
}

/** Round-1 rows persisted the masked display label — recognizable by the mask. */
function isMaskedIdentityLabel(value: string): boolean {
  return value.includes("***");
}

export type StoredAccountRelation = "same" | "different" | "unknown";

/**
 * Relate a persisted cap account to whoever is logged in now.
 *
 * - `unknown` (either side missing) never invalidates; the live probe decides.
 * - Current rows hold full keys: exact comparison, no collisions.
 * - Round-1 rows hold masked labels. Masking is deterministic, so a
 *   display-label match is the same account (the key is adopted on the next
 *   write) and anything else is a different account. Same-label collisions
 *   (`operator@` vs `other@`) resolve as `same` — the safe direction: the
 *   stored wait is kept and the live probe clears it once capacity verifies.
 *   Round-1 opaque ids truncated at 64 chars are adopted on prefix match.
 */
export function compareStoredAccount(stored: string | null, runtime: Runtime): StoredAccountRelation {
  if (!stored) return "unknown";
  const key = currentAccountKey(runtime);
  if (!key) return "unknown";
  if (stored === key) return "same";
  if (isMaskedIdentityLabel(stored)) {
    return stored === currentAccountIdentity(runtime) ? "same" : "different";
  }
  if (key.slice(0, MAX_IDENTITY_LEN) === stored) return "same";
  return "different";
}
