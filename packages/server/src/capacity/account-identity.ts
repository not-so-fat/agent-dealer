// packages/server/src/capacity/account-identity.ts
//
// NOT-733: sanitized per-runtime account identity for usage-cap observations.
//
// A stored cap belongs to the account that was logged in when the cap was
// observed. When the operator switches accounts (the Codex Dev incident that
// motivated this ticket), the new account must not inherit the old account's
// wait. Every identity below is:
// - local and cheap (a small JSON file read, never a subprocess or network),
// - sanitized before it leaves this module (masked email or truncated opaque
//   id — token/secret-shaped values are never read, persisted, or logged),
// - best-effort: null (unknown) when no file or no identifier is present.
//   Unknown never invalidates a stored cap; the live capacity probe is the
//   backstop for identity-less runtimes.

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
  "user_id",
  "userId",
  "user",
  "login",
  "username",
  "sub",
] as const;

/** Nested objects tolerated one level deep (same key allowlist applies). */
const NESTED_KEYS = ["user", "account", "auth", "data"] as const;

const EMAIL_LIKE_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._@+~-]*$/;
const MAX_IDENTITY_LEN = 64;

function stripControls(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, "").trim();
}

/**
 * Mask `operator@example.com` as `o***@example.com`. Non-email ids pass
 * through truncated (they are opaque account/user ids, never secrets —
 * callers must only feed allowlisted identifier fields here).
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

function identityFromObject(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  for (const key of IDENTITY_KEYS) {
    const id = sanitizeAccountIdentity(obj[key]);
    if (id) return id;
  }
  for (const nested of NESTED_KEYS) {
    const child = obj[nested];
    if (!child || typeof child !== "object" || Array.isArray(child)) continue;
    for (const key of IDENTITY_KEYS) {
      const id = sanitizeAccountIdentity((child as Record<string, unknown>)[key]);
      if (id) return id;
    }
  }
  return null;
}

/** Read one JSON file and extract only allowlisted identifier fields. */
export function identityFromAuthFile(filePath: string): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  if (raw.length > 1024 * 1024) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return identityFromObject(parsed);
}

function codexAuthFilePath(): string {
  return process.env.AGENT_DEALER_CODEX_AUTH_FILE?.trim() || path.join(resolveAmbientCodexHome(), "auth.json");
}

function cursorAgentAuthFilePath(): string {
  const override = process.env[CURSOR_AGENT_AUTH_FILE_ENV]?.trim();
  if (override) return override;
  return path.join(process.env.HOME ?? os.homedir(), CURSOR_AGENT_DEFAULT_RELATIVE_PATH);
}

/** Test seam — per-runtime identity stub. Null restores file-backed reads. */
let identityStubForTests: Partial<Record<Runtime, string | null>> | null = null;

export function setAccountIdentityForTests(stub: Partial<Record<Runtime, string | null>> | null): void {
  identityStubForTests = stub;
}

/**
 * Current sanitized account identity for a runtime, or null when unknown.
 * Synchronous and local-only: file reads, never subprocess or network.
 */
export function currentAccountIdentity(runtime: Runtime): string | null {
  if (identityStubForTests && runtime in identityStubForTests) {
    return identityStubForTests[runtime] ?? null;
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
