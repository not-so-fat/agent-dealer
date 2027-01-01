// packages/server/src/adapters/managed-repo.ts
//
// NOT-149: Dealer owns local clones and session worktrees. Issues store a portable
// GitHub identity (`github.com/owner/repo`); this module resolves that into a
// deterministic checkout under executionRoot. Legacy issue.repo values that are still
// local filesystem paths are recoverable only when the path still exists — never by
// guessing a remote from a missing origin.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkerSessionRole } from "@agent-dealer/shared";
import {
  looksLikeLocalRepoPath,
  parseGitHubRepoInput,
  type GitHubRepoIdentity,
  type ParsedGitHubRepo,
} from "@agent-dealer/shared";
import { getExecutionRoot } from "../paths.js";
import { withRepoLock } from "../runners/process-registry.js";
import { GithubCredentialError } from "@agent-dealer/shared";
import { credentialErrorFromGitFailure, withGithubCredentialEnv } from "./credential-context.js";
import {
  adoptRunnerAttemptRef,
  cleanupRunnerAttemptRef,
  importRunnerAttemptRef,
  type RunnerAttemptAdoptResult,
  type RunnerAttemptImportResult,
} from "./git-worktree.js";

const run = promisify(execFile);

async function git(cwd: string | undefined, args: string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    // NOT-1933: a flow-bound repository credential rides clone/fetch children.
    const env = withGithubCredentialEnv(undefined);
    const result = await run("git", args, { ...(cwd ? { cwd } : {}), ...(env ? { env } : {}), encoding: "utf8" });
    return { stdout: String(result.stdout), stderr: String(result.stderr) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    if (err instanceof GithubCredentialError) throw err;
    const detail = e.stderr?.trim() || e.message;
    throw credentialErrorFromGitFailure(new Error(`git ${args.join(" ")} failed: ${detail}`), detail);
  }
}

export function managedRepoPath(identity: GitHubRepoIdentity): string {
  return path.join(getExecutionRoot(), "repos", identity);
}

/**
 * Git 2.48 fixed the partial-clone repack bug (repack now packs objects
 * reachable only through a promisor pack into the promisor pack instead of
 * dropping locally created commits whose ref moved to a fetched child).
 * Dealer must not let automatic gc/repack run over a `--filter=blob:none`
 * managed clone on an older git: on 2.43 a single successful `git gc --auto`
 * deleted live local commits (observed 2027-01-01), after which every walk
 * failed with `Could not read <sha>` / `fatal: bad tree object`.
 */
export const PARTIAL_CLONE_REPACK_FIX_VERSION: readonly [number, number, number] = [2, 48, 0];

/** Parse `git version 2.43.0` (also `git version 2.54.0 (Apple Git-157)`). */
export function parseGitVersion(output: string): readonly [number, number, number] | null {
  const m = output.match(/git version (\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

function compareVersion(
  a: readonly [number, number, number],
  b: readonly [number, number, number]
): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

async function gitVersion(): Promise<readonly [number, number, number] | null> {
  try {
    const { stdout } = await git(undefined, ["--version"]);
    return parseGitVersion(stdout);
  } catch {
    return null;
  }
}

/** True when `dest` is a real git repo (Dealer test stubs create a bare `.git` dir). */
async function isGitRepository(dest: string): Promise<boolean> {
  try {
    await git(dest, ["rev-parse", "--git-dir"]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Disable automatic gc/maintenance in a Dealer-managed clone. Auto gc is the
 * trigger for the partial-clone repack bug above, and `git fetch`/`commit`
 * can run it in the background, so this is applied to pre-existing clones on
 * next use (before the fetch) as well as to fresh clones (via `clone -c`).
 * Idempotent; a non-repo path (test stub) is left alone.
 */
export async function applyManagedCloneGcSafety(dest: string): Promise<void> {
  if (!(await isGitRepository(dest))) return;
  await git(dest, ["config", "gc.auto", "0"]);
  await git(dest, ["config", "maintenance.auto", "false"]);
}

export type PartialCloneState = "partial" | "full" | "unknown";

/**
 * Classify a `git config --get-regexp ^remote\..*\.promisor$` result.
 * Exit 1 is git's "no match" (a full clone); exit 0 with no `true` line is
 * an explicit non-promisor remote. Any other exit means the clone type
 * cannot be established — callers must fail closed (no repacking gc),
 * because running gc on an undetected partial clone on git older than
 * the 2.48 repack fix deletes local commits (see above).
 */
export function classifyPartialCloneConfig(exitCode: number, stdout: string): PartialCloneState {
  if (exitCode === 1) return "full";
  if (exitCode !== 0) return "unknown";
  return stdout
    .split("\n")
    .some((line) => line.trim().endsWith("true"))
    ? "partial"
    : "full";
}

/** Raw git run that reports the exit code instead of throwing on non-zero. */
async function gitRaw(
  cwd: string | undefined,
  args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const env = withGithubCredentialEnv(undefined);
    const result = await run("git", args, {
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
      encoding: "utf8",
    });
    return { code: 0, stdout: String(result.stdout), stderr: String(result.stderr) };
  } catch (err) {
    if (err instanceof GithubCredentialError) throw err;
    const e = err as { stdout?: string; stderr?: string; code?: unknown };
    const code = typeof e.code === "number" ? e.code : 128;
    return { code, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

async function detectPartialClone(dest: string): Promise<PartialCloneState> {
  const { code, stdout } = await gitRaw(dest, [
    "config",
    "--get-regexp",
    String.raw`^remote\..*\.promisor$`,
  ]);
  return classifyPartialCloneConfig(code, stdout);
}

/**
 * Dealer's own maintenance for a managed clone — the only gc/repack allowed
 * to run there. A partial clone on git older than the 2.48 repack fix gets
 * prune-only maintenance (no repack walk can drop a local commit); on fixed
 * git, and for full clones on any git, an explicit gc is safe. An
 * unparseable git version fails safe to prune-only for partial clones.
 */
export async function maintainManagedClone(dest: string): Promise<void> {
  if (!(await isGitRepository(dest))) return;
  const cloneState = await detectPartialClone(dest);
  if (cloneState === "unknown") {
    // Fail closed: the clone type could not be established (config query
    // failed for a reason other than "no match"), so a repacking gc might
    // run over an undetected partial clone on an affected git. Prune-only
    // maintenance cannot drop reachable-looking objects.
    await git(dest, ["prune", "--expire", "2.weeks.ago"]);
    return;
  }
  if (cloneState === "partial") {
    const version = await gitVersion();
    if (!version || compareVersion(version, PARTIAL_CLONE_REPACK_FIX_VERSION) < 0) {
      await git(dest, ["prune", "--expire", "2.weeks.ago"]);
      return;
    }
  }
  await git(dest, ["gc", "--prune=2.weeks.ago"]);
}

/**
 * Test helper: mark a managed identity as having a local clone so merge cwd resolution
 * (and similar) does not fail closed. Does not create a real git repo.
 */
export function stubManagedCloneForTests(repoInput: string): string {
  const classified = classifyIssueRepo(repoInput);
  if (classified.kind === "managed") {
    fs.mkdirSync(path.join(classified.repoPath, ".git"), { recursive: true });
  }
  return classified.repoPath;
}

export function managedWorktreePath(
  identity: GitHubRepoIdentity,
  sessionId: string,
  role: WorkerSessionRole
): string {
  return path.join(getExecutionRoot(), "worktrees", identity, `${sessionId}-${role}`);
}

export function managedWorktreesRoot(identity: GitHubRepoIdentity): string {
  return path.join(getExecutionRoot(), "worktrees", identity);
}

export type IssueRepoResolution =
  | {
      kind: "managed";
      identity: GitHubRepoIdentity;
      parsed: ParsedGitHubRepo;
      /** Local bare-ish clone / cache used as the worktree add parent. */
      repoPath: string;
    }
  | {
      kind: "legacy_local";
      /** Explicit compatibility: recorded local path still present on disk. */
      repoPath: string;
      identity: null;
    };

/**
 * Classify an issue.repo value without cloning. Throws when a legacy local path is
 * gone or when a non-local value is not a valid GitHub identity.
 */
export function classifyIssueRepo(repoField: string): IssueRepoResolution {
  const trimmed = repoField.trim();
  if (looksLikeLocalRepoPath(trimmed)) {
    if (!fs.existsSync(trimmed)) {
      throw new Error(
        `Legacy issue repo path is missing (${trimmed}). Re-create the issue with a GitHub URL, or restore the checkout — Dealer will not guess a remote.`
      );
    }
    return { kind: "legacy_local", repoPath: trimmed, identity: null };
  }
  const parsed = parseGitHubRepoInput(trimmed);
  return {
    kind: "managed",
    identity: parsed.identity,
    parsed,
    repoPath: managedRepoPath(parsed.identity),
  };
}

/**
 * Ensure a managed clone exists and is fetched; return the local path to use as the
 * git worktree parent. For legacy local-path issues, returns the existing path as-is.
 *
 * When `cloneUrlOverride` is set (tests), clones from that URL/path instead of GitHub.
 */
export async function ensureIssueRepoCheckout(
  repoField: string,
  opts?: { cloneUrlOverride?: string; fetchDefaultBranch?: boolean }
): Promise<IssueRepoResolution & { defaultBranch?: string }> {
  const classified = classifyIssueRepo(repoField);
  if (classified.kind === "legacy_local") {
    return classified;
  }

  const dest = classified.repoPath;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const cloneUrl = opts?.cloneUrlOverride ?? classified.parsed.cloneUrl;

  // Serialize clone/fetch against the shared managed clone — same lock createRoleWorktree
  // uses — so two issues on one GitHub repo cannot race the first clone or prune fetch.
  return withRepoLock(dest, async () => {
    if (!fs.existsSync(path.join(dest, ".git")) && !fs.existsSync(path.join(dest, "HEAD"))) {
      // Prefer a regular clone (not bare) so existing worktree helpers that expect a
      // working tree + .git directory keep working; worktrees still hang off this repo.
      // `-c gc.auto=0 -c maintenance.auto=false` lands in the new clone's config so no
      // automatic maintenance can repack it before Dealer applies its own (see
      // applyManagedCloneGcSafety — the 2.43 partial-clone repack bug deletes local commits).
      await git(undefined, [
        "clone",
        "-c", "gc.auto=0",
        "-c", "maintenance.auto=false",
        "--filter=blob:none",
        cloneUrl,
        dest,
      ]);
    } else {
      // Existing clones get the safe setting on next use, before the fetch below
      // can trigger background auto-gc/maintenance.
      await applyManagedCloneGcSafety(dest);
      // Refresh remotes; ignore failure when offline — local objects may still suffice.
      try {
        await git(dest, ["fetch", "--prune", "origin"]);
      } catch (err) {
        // NOT-1933: a refused configured credential parks; only offline/cache misses fall back.
        if (err instanceof GithubCredentialError) throw err;
        /* keep cached clone */
      }
    }

    await applyManagedCloneGcSafety(dest);
    // Dealer's own safe maintenance (prune-only for a partial clone on git
    // older than the 2.48 repack fix) replaces automatic gc in managed clones.
    await maintainManagedClone(dest);

    let defaultBranch: string | undefined;
    if (opts?.fetchDefaultBranch !== false) {
      defaultBranch = await resolveRemoteDefaultBranch(dest);
    }
    return { ...classified, defaultBranch };
  });
}

/** Read origin/HEAD or fall back to main/master. */
export async function resolveRemoteDefaultBranch(repoPath: string): Promise<string> {
  try {
    const { stdout } = await git(repoPath, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
    const m = stdout.trim().match(/refs\/remotes\/origin\/(.+)$/);
    if (m?.[1]) return m[1];
  } catch {
    /* fall through */
  }
  for (const candidate of ["main", "master"]) {
    try {
      await git(repoPath, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
      return candidate;
    } catch {
      /* try next */
    }
  }
  try {
    const { stdout } = await git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = stdout.trim();
    if (branch && branch !== "HEAD") return branch;
  } catch {
    /* fall through */
  }
  return "main";
}

/**
 * Try to derive a portable GitHub identity from a legacy local checkout's `origin`.
 * Returns null when origin is missing or not GitHub — callers must surface that to the
 * operator instead of inventing a remote.
 */
export async function tryResolveOriginGitHubIdentity(
  localRepoPath: string
): Promise<GitHubRepoIdentity | null> {
  try {
    const { stdout } = await git(localRepoPath, ["remote", "get-url", "origin"]);
    const url = stdout.trim();
    if (!url) return null;
    return parseGitHubRepoInput(url).identity;
  } catch {
    return null;
  }
}

/**
 * Where role worktrees live for a resolved issue checkout (managed or legacy).
 * Managed: `<executionRoot>/worktrees/github.com/<owner>/<repo>`
 * Legacy: `<repo>/.agent-dealer-worktrees` (pre-NOT-149 layout, still recoverable).
 */
export function worktreesRootForResolution(resolution: IssueRepoResolution): string {
  if (resolution.kind === "managed") {
    return managedWorktreesRoot(resolution.identity);
  }
  return path.join(resolution.repoPath, ".agent-dealer-worktrees");
}

export function roleWorktreePathForResolution(
  resolution: IssueRepoResolution,
  sessionId: string,
  role: WorkerSessionRole
): string {
  if (resolution.kind === "managed") {
    return managedWorktreePath(resolution.identity, sessionId, role);
  }
  return path.join(worktreesRootForResolution(resolution), `${sessionId}-${role}`);
}

/**
 * Single base-branch rule for worktree cut, PR create/identity, and review merge-base (NOT-149).
 * Managed checkouts use the freshly fetched remote default; legacy local paths keep
 * `issue.baseBranch`. Call sites must not invent a second rule.
 */
export function resolveCheckoutBaseBranch(
  issueBaseBranch: string,
  checkout: { kind: "managed" | "legacy_local"; defaultBranch?: string }
): string {
  if (checkout.kind === "managed" && checkout.defaultBranch) {
    return checkout.defaultBranch;
  }
  return issueBaseBranch;
}

/**
 * NOT-1301: import a worker's fenced temporary attempt ref
 * (`refs/heads/runner/<issue>/<attempt>`, exported worker-side per
 * `runnerAttemptExportInstructions` in git-worktree.ts) into this resolved
 * managed (or legacy local) checkout. All verification — fence, exact head,
 * descendant-of-base — and the real-branch advance happen in
 * `importRunnerAttemptRef`; this entry point only binds the checkout the
 * coordinator already resolved for the issue, so no caller can import into
 * an arbitrary path by accident. Real-branch/PR publication stays with the
 * coordinator's existing push paths.
 */
export async function importRunnerAttemptForCheckout(opts: {
  checkout: IssueRepoResolution;
  remote?: string;
  ref: string;
  expectedIssueId: string;
  expectedAttemptId: string;
  expectedBaseSha: string;
  /** The exact SHA the worker returned; required, never optional. */
  expectedHeadSha: string;
  realBranch: string;
  timeoutMs?: number;
}): Promise<RunnerAttemptImportResult> {
  return importRunnerAttemptRef({
    repo: opts.checkout.repoPath,
    remote: opts.remote,
    ref: opts.ref,
    expectedIssueId: opts.expectedIssueId,
    expectedAttemptId: opts.expectedAttemptId,
    expectedBaseSha: opts.expectedBaseSha,
    expectedHeadSha: opts.expectedHeadSha,
    realBranch: opts.realBranch,
    timeoutMs: opts.timeoutMs,
  });
}

/**
 * NOT-1546: adopt a completed Runner attempt's fenced ref into this resolved
 * checkout (`adoptRunnerAttemptRef` in git-worktree.ts): the fenced import,
 * or — when the branch was re-cut from a newer base in the meantime — a clean
 * plumbing merge of the verified head onto the current branch tip.
 */
export async function adoptRunnerAttemptForCheckout(opts: {
  checkout: IssueRepoResolution;
  remote?: string;
  ref: string;
  expectedIssueId: string;
  expectedAttemptId: string;
  expectedBaseSha: string;
  expectedHeadSha: string;
  realBranch: string;
  timeoutMs?: number;
}): Promise<RunnerAttemptAdoptResult> {
  return adoptRunnerAttemptRef({
    repo: opts.checkout.repoPath,
    remote: opts.remote,
    ref: opts.ref,
    expectedIssueId: opts.expectedIssueId,
    expectedAttemptId: opts.expectedAttemptId,
    expectedBaseSha: opts.expectedBaseSha,
    expectedHeadSha: opts.expectedHeadSha,
    realBranch: opts.realBranch,
    timeoutMs: opts.timeoutMs,
  });
}

/** NOT-1301: idempotent temporary-ref cleanup for a resolved checkout — see
 * `cleanupRunnerAttemptRef` in git-worktree.ts. Safe to call after every
 * durable import and again on recovery; a missing ref is success. */
export async function cleanupRunnerAttemptForCheckout(opts: {
  checkout: IssueRepoResolution;
  remote?: string;
  ref: string;
  timeoutMs?: number;
}): Promise<{ ok: true; deleted: boolean } | { ok: false; reason: string }> {
  return cleanupRunnerAttemptRef({
    repo: opts.checkout.repoPath,
    remote: opts.remote,
    ref: opts.ref,
    timeoutMs: opts.timeoutMs,
  });
}

export type { RunnerAttemptImportResult, RunnerAttemptAdoptResult };
