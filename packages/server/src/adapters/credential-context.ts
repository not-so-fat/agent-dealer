// packages/server/src/adapters/credential-context.ts
//
// NOT-1933: carries one issue's resolved GitHub credential through the
// async flow that issued it, so every `git` child spawned deep inside the
// worktree/managed-repo helpers receives that repository's token. Ambient
// flows run with no store and spawn exactly as before. Concurrent issues
// each run in their own async context — nothing process-wide is mutated.
import { AsyncLocalStorage } from "node:async_hooks";
import {
  GithubCredentialError,
  githubCredentialChildEnv,
  isGithubCredentialRefusal,
  mergeGithubCredentialChildEnv,
  redactGithubSecrets,
} from "@agent-dealer/shared";

export interface BoundGithubCredential {
  env: Record<string, string>;
  token: string;
  owner: string;
  pattern: string;
  repoSlug: string;
  /** Every PAT-bearing env var name in the setting, captured at resolution. */
  secretEnvNames: string[];
}

const githubCredentialStore = new AsyncLocalStorage<BoundGithubCredential>();

/** Run `fn` with one repository credential bound to its `git` children. */
export function runWithGithubCredential<T>(credential: BoundGithubCredential | undefined, fn: () => T): T {
  if (!credential) return fn();
  return githubCredentialStore.run(credential, fn);
}

/**
 * Resolve `repo`'s configured credential into a bindable credential, or
 * undefined for ambient repositories. A configured-but-unusable credential
 * (missing secret, classic token, malformed setting) throws
 * {@link GithubCredentialError} before any child spawns.
 */
export function boundGithubCredentialForRepo(repo: string | null | undefined): BoundGithubCredential | undefined {
  if (!repo) return undefined;
  const { env, tokenResolution, secretEnvNames } = githubCredentialChildEnv(repo);
  if (!tokenResolution || !env) return undefined;
  return {
    env,
    token: tokenResolution.token,
    owner: tokenResolution.owner,
    pattern: tokenResolution.pattern,
    repoSlug: `${tokenResolution.owner}/${tokenResolution.repo}`,
    secretEnvNames: secretEnvNames ?? [],
  };
}

/** The credential bound to this async flow, if any. */
export function boundGithubCredential(): BoundGithubCredential | undefined {
  return githubCredentialStore.getStore();
}

/**
 * Merge the bound credential into a child env. The merged env is scrubbed of
 * every configured PAT-bearing variable name: spreading the host env raw
 * would leak each owner's PAT to every other owner's child under its
 * original name, even with the correct `GH_TOKEN` present.
 */
export function withGithubCredentialEnv(
  env: Record<string, string> | undefined
): Record<string, string> | undefined {
  const bound = githubCredentialStore.getStore();
  if (!bound) return env;
  return mergeGithubCredentialChildEnv(
    { ...process.env, ...env },
    bound.env,
    process.env,
    bound.secretEnvNames.length > 0 ? bound.secretEnvNames : undefined
  );
}

/**
 * Map a `git` child failure under a bound credential: a refusal of that
 * credential becomes a {@link GithubCredentialError} (the effect parks the
 * issue once naming the owner); any other failure is scrubbed of the token
 * and returned unchanged.
 */
export function credentialErrorFromGitFailure(err: unknown, text: string): unknown {
  const bound = githubCredentialStore.getStore();
  if (!bound) return err;
  if (isGithubCredentialRefusal(text)) {
    const detail = redactGithubSecrets(text.trim().split("\n")[0] ?? "", [bound.token]).slice(0, 200);
    return new GithubCredentialError(
      "refused",
      bound.owner,
      bound.pattern,
      `GitHub credential for owner ${bound.owner} (${bound.repoSlug}, pattern ${bound.pattern}) was refused by GitHub` +
        `${detail ? `: ${detail}` : ""}. Replace the fine-grained PAT for ${bound.owner} and resume. No other login was tried.`
    );
  }
  if (err instanceof Error) {
    err.message = redactGithubSecrets(err.message, [bound.token]);
  }
  // execFile errors also carry the child's stderr/stdout, which callers
  // commonly copy into reasons — scrub those too, or the raw token rides
  // along on an otherwise-handled failure.
  const holder = err as { stderr?: unknown; stdout?: unknown };
  if (typeof holder.stderr === "string") holder.stderr = redactGithubSecrets(holder.stderr, [bound.token]);
  if (typeof holder.stdout === "string") holder.stdout = redactGithubSecrets(holder.stdout, [bound.token]);
  return err;
}

/** Scrub the bound token (literal + token-shaped) from error text. */
export function scrubBoundGithubCredential(text: string): string {
  const bound = githubCredentialStore.getStore();
  return bound ? redactGithubSecrets(text, [bound.token]) : text;
}
