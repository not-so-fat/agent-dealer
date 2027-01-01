// packages/shared/src/github-credentials.ts
//
// NOT-1933: per-repository-owner GitHub credentials.
//
// The operator names, in host configuration, which repository patterns use
// which credential — never the secret itself in this setting:
//
//   AGENT_DEALER_GITHUB_REPO_CREDENTIALS={"acme/*":"ACME_GH_TOKEN","acme/special":"SPECIAL_GH_TOKEN"}
//
// Each value is the name of another environment variable holding one
// fine-grained PAT. Resolution is exact `owner/repo` first, then the owner
// default `owner/*`. An owner/repo with no matching pattern is ambient:
// existing login behavior is preserved byte-for-byte (no GH_TOKEN is
// injected). A matched pattern whose secret is missing, or whose token is
// not a fine-grained PAT, resolves to a failure kind — callers must park
// the affected issue and must never fall back to any other login.

/** Host-configuration setting naming per-repository credential env vars. */
export const GITHUB_REPO_CREDENTIALS_ENV = "AGENT_DEALER_GITHUB_REPO_CREDENTIALS";

export type GithubCredentialFailureKind = "missing" | "classic" | "refused" | "invalid_setting";

/**
 * A configured repository credential cannot be used. The message names the
 * owner and pattern and never carries secret material; callers park the
 * issue once with this reason and do not retry or fall back.
 */
export class GithubCredentialError extends Error {
  readonly kind: GithubCredentialFailureKind;
  readonly owner: string;
  readonly pattern: string | null;
  constructor(kind: GithubCredentialFailureKind, owner: string, pattern: string | null, message: string) {
    super(message);
    this.name = "GithubCredentialError";
    this.kind = kind;
    this.owner = owner;
    this.pattern = pattern;
  }
}

export interface GithubRepoCredentialEntry {
  /** Normalized lowercase pattern: `owner/*` or `owner/repo`. */
  pattern: string;
  owner: string;
  repo: string | null;
  /** Name of the env var holding the token (never the token). */
  secretEnv: string;
}

const PATTERN_RE = /^([a-z0-9_.-]+)\/(\*|[a-z0-9_.-]+)$/;
const SECRET_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseRawSetting(raw: string | undefined): { entries: GithubRepoCredentialEntry[]; invalid: boolean } {
  if (raw == null || raw.trim() === "") return { entries: [], invalid: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { entries: [], invalid: true };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { entries: [], invalid: true };
  }
  const entries: GithubRepoCredentialEntry[] = [];
  let invalid = false;
  for (const [rawPattern, rawSecretEnv] of Object.entries(parsed as Record<string, unknown>)) {
    const pattern = rawPattern.trim().toLowerCase();
    const match = PATTERN_RE.exec(pattern);
    if (!match || typeof rawSecretEnv !== "string" || !SECRET_ENV_RE.test(rawSecretEnv.trim())) {
      invalid = true;
      continue;
    }
    entries.push({
      pattern,
      owner: match[1]!,
      repo: match[2] === "*" ? null : match[2]!,
      secretEnv: rawSecretEnv.trim(),
    });
  }
  return { entries, invalid };
}

/** Parsed credential mapping (valid entries only), in setting order. */
export function parseGithubRepoCredentials(
  env: Record<string, string | undefined> = process.env
): GithubRepoCredentialEntry[] {
  return parseRawSetting(env[GITHUB_REPO_CREDENTIALS_ENV]).entries;
}

/** True when the operator configured any credential setting at all. */
export function hasGithubRepoCredentialsSetting(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = env[GITHUB_REPO_CREDENTIALS_ENV];
  return raw != null && raw.trim() !== "";
}

/** Owner/repo lowered out of a slug, identity, or URL; null for local paths. */
export function parseGithubRepoSlug(raw: string | null | undefined): { owner: string; repo: string } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("~") || trimmed.startsWith(".")) return null;
  let text = trimmed;
  const scheme = text.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/i);
  if (scheme) {
    text = scheme[2]!;
  } else if (/^git@[^:]+:/i.test(text)) {
    text = text.replace(/^git@[^:]+:/i, "");
  } else if (/^[^/\s]+\.com\//i.test(text)) {
    text = text.replace(/^[^/\s]+\//, "");
  }
  const parts = text.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0]!.toLowerCase();
  const repo = parts[1]!.toLowerCase();
  if (!/^[a-z0-9_.-]+$/.test(owner) || !/^[a-z0-9_.-]+$/.test(repo)) return null;
  if (owner.includes("..") || repo.includes("..")) return null;
  return { owner, repo };
}

/** Fine-grained PATs are the only tokens a configured credential may use. */
export function isFineGrainedGithubToken(token: string): boolean {
  return token.startsWith("github_pat_");
}

export type GithubRepoCredentialResolution =
  | { kind: "ambient" }
  | {
      kind: "token";
      owner: string;
      repo: string;
      pattern: string;
      secretEnv: string;
      token: string;
    }
  | { kind: "missing"; owner: string; repo: string; pattern: string; secretEnv: string }
  | { kind: "classic"; owner: string; repo: string; pattern: string; secretEnv: string }
  | { kind: "invalid_setting"; owner: string; repo: string };

function matchEntry(
  entries: GithubRepoCredentialEntry[],
  slug: { owner: string; repo: string }
): GithubRepoCredentialEntry | null {
  const exact = entries.find((e) => e.owner === slug.owner && e.repo === slug.repo);
  if (exact) return exact;
  return entries.find((e) => e.owner === slug.owner && e.repo === null) ?? null;
}

/**
 * Resolve the credential for one repository. Exact `owner/repo` beats the
 * `owner/*` default. No match (or no repository slug) is `ambient` — the
 * caller preserves today's login behavior. A match with an absent/empty
 * secret is `missing`; a present token that is not a fine-grained PAT is
 * `classic`. A malformed setting is `invalid_setting` for every repository
 * with a slug — configured-but-broken never silently falls back.
 */
export function resolveGithubRepoCredential(
  repoInput: string | null | undefined,
  env: Record<string, string | undefined> = process.env
): GithubRepoCredentialResolution {
  const slug = parseGithubRepoSlug(repoInput);
  if (!slug) return { kind: "ambient" };
  const { entries, invalid } = parseRawSetting(env[GITHUB_REPO_CREDENTIALS_ENV]);
  if (invalid && entries.length === 0) return { kind: "invalid_setting", owner: slug.owner, repo: slug.repo };
  const entry = matchEntry(entries, slug);
  if (!entry) return { kind: "ambient" };
  const token = env[entry.secretEnv]?.trim() ?? "";
  if (!token) {
    return { kind: "missing", owner: slug.owner, repo: slug.repo, pattern: entry.pattern, secretEnv: entry.secretEnv };
  }
  if (!isFineGrainedGithubToken(token)) {
    return { kind: "classic", owner: slug.owner, repo: slug.repo, pattern: entry.pattern, secretEnv: entry.secretEnv };
  }
  return {
    kind: "token",
    owner: slug.owner,
    repo: slug.repo,
    pattern: entry.pattern,
    secretEnv: entry.secretEnv,
    token,
  };
}

/** The redacted, owner-naming reason a credential resolution cannot be used. */
export function githubCredentialFailureMessage(
  resolution: Exclude<GithubRepoCredentialResolution, { kind: "ambient" | "token" }>
): string {
  const where = `${resolution.owner}/${resolution.repo}`;
  switch (resolution.kind) {
    case "missing":
      return (
        `GitHub credential for owner ${resolution.owner} (${where}, pattern ${resolution.pattern}) is configured ` +
        `but its secret env var ${resolution.secretEnv} is missing or empty — set it (one fine-grained PAT per owner) ` +
        `and resume. No other login was tried.`
      );
    case "classic":
      return (
        `GitHub credential for owner ${resolution.owner} (${where}, pattern ${resolution.pattern}) is not a ` +
        `fine-grained PAT — classic tokens are not accepted for configured owners. Replace ${resolution.secretEnv} ` +
        `with a fine-grained PAT for ${resolution.owner} and resume. No other login was tried.`
      );
    case "invalid_setting":
      return (
        `GitHub repository credential setting ${GITHUB_REPO_CREDENTIALS_ENV} is malformed, so the credential for ` +
        `owner ${resolution.owner} (${where}) cannot be resolved — fix the setting and resume. No other login was tried.`
      );
  }
}

/**
 * The child-process credential seam: on a token match, `{ GH_TOKEN }` to
 * merge into that child's environment only; on ambient, no env at all
 * (today's login preserved); on a configured failure, throw
 * {@link GithubCredentialError} before any child spawns.
 */
export function githubCredentialChildEnv(
  repoInput: string | null | undefined,
  env: Record<string, string | undefined> = process.env
): { env?: Record<string, string>; tokenResolution?: Extract<GithubRepoCredentialResolution, { kind: "token" }>; secretEnvNames?: string[] } {
  const resolution = resolveGithubRepoCredential(repoInput, env);
  switch (resolution.kind) {
    case "ambient":
      return {};
    case "token":
      return {
        env: { GH_TOKEN: resolution.token },
        tokenResolution: resolution,
        secretEnvNames: githubCredentialSecretEnvNames(env),
      };
    default:
      throw new GithubCredentialError(
        resolution.kind,
        resolution.owner,
        "pattern" in resolution ? resolution.pattern : null,
        githubCredentialFailureMessage(resolution)
      );
  }
}

/**
 * Every env var name the setting treats as PAT-bearing, in setting order.
 * A child selected for one owner must never see any of these names — not
 * other owners' secrets, and not even its own owner's under the original
 * name (the token rides `GH_TOKEN` only).
 */
export function githubCredentialSecretEnvNames(
  env: Record<string, string | undefined> = process.env
): string[] {
  return [...new Set(parseRawSetting(env[GITHUB_REPO_CREDENTIALS_ENV]).entries.map((e) => e.secretEnv))];
}

/**
 * Build one selected credential's child environment: `baseEnv` overlaid with
 * `credentialEnv`, with every configured PAT-bearing name removed. Spreading
 * the host env unscrubbed would hand a child for one owner every other
 * owner's PAT under its original variable name, even with the correct
 * `GH_TOKEN` set — this merge is the isolation seam every child-env site
 * must use (the explicit `secretEnvNames`, when given, are the names captured
 * when the credential was resolved).
 */
export function mergeGithubCredentialChildEnv(
  baseEnv: Record<string, string | undefined>,
  credentialEnv: Record<string, string>,
  sourceEnv: Record<string, string | undefined> = process.env,
  secretEnvNames?: string[]
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...baseEnv, ...credentialEnv })) {
    if (value !== undefined) merged[key] = value;
  }
  for (const name of secretEnvNames ?? githubCredentialSecretEnvNames(sourceEnv)) {
    delete merged[name];
  }
  return merged;
}

/**
 * True when a child failure text says the credential itself was refused
 * (GitHub rejected the token) rather than a permission or transport error.
 * Generic 403 permission denials are not refusals — they keep their own
 * handling (e.g. the checks-read fallback).
 */
export function isGithubCredentialRefusal(text: string): boolean {
  return (
    /\b401\b/.test(text) ||
    /bad credentials/i.test(text) ||
    /invalid token|token is invalid|token.*\b(revoked|expired|invalid)\b/i.test(text) ||
    /authentication failed/i.test(text) ||
    /\bunauthorized\b/i.test(text)
  );
}

/** Scrub literal secrets (and token-shaped values) out of error text. */
export function redactGithubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED]");
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]+\b/g, "[REDACTED]");
  return out;
}

export type GithubRepoCredentialStatus = "configured" | "missing" | "classic" | "invalid";

export interface GithubRepoCredentialOwnerStatus {
  owner: string;
  status: GithubRepoCredentialStatus;
}

/**
 * One status per configured owner, in first-configured order. An owner's
 * status follows its `owner/*` default when present, else its first exact
 * pattern. Owner and status only — never secret names or values.
 */
export function describeGithubRepoCredentialOwners(
  env: Record<string, string | undefined> = process.env
): GithubRepoCredentialOwnerStatus[] {
  const { entries, invalid } = parseRawSetting(env[GITHUB_REPO_CREDENTIALS_ENV]);
  if (invalid && entries.length === 0) return [];
  const byOwner = new Map<string, GithubRepoCredentialOwnerStatus>();
  const entryFor = (owner: string): GithubRepoCredentialEntry | undefined => {
    const exactDefault = entries.find((e) => e.owner === owner && e.repo === null);
    return exactDefault ?? entries.find((e) => e.owner === owner);
  };
  for (const entry of entries) {
    if (byOwner.has(entry.owner)) continue;
    const representative = entryFor(entry.owner)!;
    const token = env[representative.secretEnv]?.trim() ?? "";
    const status: GithubRepoCredentialStatus = !token
      ? "missing"
      : !isFineGrainedGithubToken(token)
        ? "classic"
        : "configured";
    byOwner.set(entry.owner, { owner: entry.owner, status });
  }
  return [...byOwner.values()];
}

/** One health line per configured owner: owner and status only. */
export function formatGithubRepoCredentialHealthLines(
  env: Record<string, string | undefined> = process.env
): string[] {
  return describeGithubRepoCredentialOwners(env).map(({ owner, status }) => {
    switch (status) {
      case "configured":
        return `✓ GitHub repo credential ${owner}: configured`;
      case "missing":
        return `✗ GitHub repo credential ${owner}: missing secret`;
      case "classic":
        return `✗ GitHub repo credential ${owner}: classic token (fine-grained PAT required)`;
      case "invalid":
        return `✗ GitHub repo credential ${owner}: invalid`;
    }
  });
}
