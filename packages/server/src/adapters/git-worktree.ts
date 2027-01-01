// packages/server/src/adapters/git-worktree.ts
//
// One worktree manager for the coordinator: developer sessions get a read-write
// checkout on the issue branch, reviewer sessions get a separate detached-HEAD
// checkout pinned to the verified head SHA (design §"Worktree lifecycle and
// concurrency"). Every add/remove/prune for one repo is serialized behind
// withRepoLock so two sessions on the same repo never race `.git` metadata.
//
// Lifted from archive/not-57-full-p0-slice and extended with role-aware creation,
// safe (non-destructive) removal, and leftover inspection for crash recovery.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkerSessionRole } from "@agent-dealer/shared";
import { GithubCredentialError, redactGithubSecrets } from "@agent-dealer/shared";
import { withRepoLock } from "../runners/process-registry.js";
import { credentialErrorFromGitFailure, scrubBoundGithubCredential, withGithubCredentialEnv } from "./credential-context.js";

/** Directory name under the issue repo for coordinator-managed role worktrees.
 * Kept inside the repo (not `$AGENT_DEALER_HOME`) so `agent-deck use` grants cover the
 * worker cwd and `bind_workspace` to that path can succeed. */
export const WORKTREES_DIR_NAME = ".agent-dealer-worktrees";

/** Directory name for coordinator-staged CI visual artifacts inside a reviewer
 * worktree (NOT-384). The directory is untracked and ignored by `isWorktreeClean`
 * below, so staged evidence never reads as reviewer dirt. It only ever exists
 * in detached-HEAD reviewer checkouts (developer sessions never create it); a
 * developer-side file of the same hidden name would be ignored by the clean
 * check too, but salvage (`git add -A`) still sweeps it up, so nothing is lost —
 * and the coordinator never stages it anywhere but a reviewer worktree. */
export const REVIEWER_VISUAL_STAGING_DIR_NAME = ".agent-dealer-visual";

const execFileAsync = promisify(execFile);

/** Sees every `git` command this adapter runs, before it runs (test seam — NOT-355
 * asserts on the whole pre-publish sequence: no force push, no rebase). */
export type GitCommandObserver = (args: readonly string[], cwd: string) => void;

const gitCommandObservers = new Set<GitCommandObserver>();

/** Registers `observer` for every adapter `git` invocation; returns the unsubscribe. */
export function observeGitCommands(observer: GitCommandObserver): () => void {
  gitCommandObservers.add(observer);
  return () => {
    gitCommandObservers.delete(observer);
  };
}

function run(
  file: "git",
  args: string[],
  opts: { cwd: string; timeout?: number; maxBuffer?: number; env?: Record<string, string> }
): Promise<{ stdout: string; stderr: string }> {
  for (const observer of gitCommandObservers) observer(args, opts.cwd);
  // NOT-1933: the flow-bound repository credential (if any) rides every
  // git child — fetch, push, ls-remote included — without touching
  // process.env. Refusals of that credential surface to the caller, whose
  // effect keys park on them; scrub the token out of the rethrown message.
  const env = withGithubCredentialEnv(opts.env);
  return execFileAsync(file, args, { ...opts, env, encoding: "utf8" });
}

async function git(
  cwd: string,
  args: string[],
  options: { timeout?: number; maxBuffer?: number; env?: Record<string, string> } = {}
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await run("git", args, {
      cwd,
      ...options,
      env: options.env ? { ...process.env, ...options.env } as Record<string, string> : undefined,
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    if (err instanceof GithubCredentialError) throw err;
    // A failed push's pre-push hook may verdict on stdout (git keeps the
    // streams separate); include it so the refusal can be surfaced by name.
    const detail =
      args[0] === "push"
        ? [e.stderr?.trim(), e.stdout?.trim()].filter(Boolean).join("\n") || e.message
        : e.stderr?.trim() || e.message;
    throw credentialErrorFromGitFailure(new Error(`git ${args.join(" ")} failed: ${detail}`), detail);
  }
}

/** Default bound for the pre-branch fetch of `origin/<baseBranch>` (NOT-197). */
export const DEFAULT_BASE_FETCH_TIMEOUT_MS = 60_000;

export type FreshBaseFetch =
  /** `ref` is the worktree-add ref a fresh branch must be cut from; `sha` is its tip. */
  | { ok: true; sha: string; ref: string }
  | { ok: false; reason: string };

function clampFetchTimeoutMs(timeoutMs: number | undefined): number {
  return Number.isFinite(timeoutMs) && (timeoutMs as number) > 0
    ? (timeoutMs as number)
    : DEFAULT_BASE_FETCH_TIMEOUT_MS;
}

/** Whether `repo` has the named remote (`origin` by default) at all. */
async function hasOriginRemote(repo: string, remote = "origin"): Promise<boolean> {
  try {
    await git(repo, ["remote", "get-url", remote]);
    return true;
  } catch {
    return false;
  }
}

/**
 * NOT-197: resolve the commit a fresh developer branch must start from. Fetches
 * `origin/<baseBranch>` in the cached clone with a bounded timeout and returns the
 * fetched `origin/<baseBranch>` tip — never the possibly-stale local base branch the
 * cached clone was left on.
 *
 * A repo with no `origin` remote has no fresher truth than its local branches, so the
 * local base is used as-is (legacy local checkouts keep working offline). Any other
 * fetch failure — network down, VPN, timeout — is returned, never silently replaced
 * with the stale local branch: the caller defers the start instead.
 */
export async function fetchFreshBase(
  repo: string,
  baseBranch: string,
  timeoutMs?: number
): Promise<FreshBaseFetch> {
  if (!(await hasOriginRemote(repo))) {
    try {
      const { stdout } = await git(repo, ["rev-parse", baseBranch]);
      return { ok: true, sha: stdout.trim(), ref: baseBranch };
    } catch (err) {
      return { ok: false, reason: `no origin remote and local base ${baseBranch} does not resolve: ${(err as Error).message}` };
    }
  }
  return fetchRemoteBase(repo, baseBranch, timeoutMs);
}

/** Merge checks require remote evidence even when local developer checkouts can work offline. */
export async function fetchRemoteBase(
  repo: string,
  baseBranch: string,
  timeoutMs?: number
): Promise<FreshBaseFetch> {
  // An implicit destination can leave origin/main stale in a single-branch clone.
  const dest = `refs/remotes/origin/${baseBranch}`;
  const refspec = `+refs/heads/${baseBranch}:${dest}`;
  const boundMs = clampFetchTimeoutMs(timeoutMs);
  try {
    await run("git", ["fetch", "--no-write-fetch-head", "--refmap=", "origin", refspec], {
      cwd: repo, timeout: boundMs,
    });
  } catch (err) {
    const e = err as { message?: string; stderr?: string; killed?: boolean };
    const timedOut = e?.killed === true;
    const detail = typeof e?.stderr === "string" && e.stderr.trim() ? e.stderr.trim() : e?.message;
    // NOT-1933: a refused configured credential parks (thrown), never a deferral.
    const wrapped = credentialErrorFromGitFailure(err, detail ?? "");
    if (wrapped instanceof GithubCredentialError) throw wrapped;
    // NOT-1933 repair: the reason below carries the raw child detail — scrub
    // the bound token out of it before it can reach an issue reason or log.
    const safeDetail = detail ? scrubBoundGithubCredential(detail) : detail;
    return {
      ok: false,
      reason: timedOut
        ? `git fetch origin ${baseBranch} timed out after ${boundMs}ms — network or VPN may be down`
        : `git fetch origin ${baseBranch} failed: ${safeDetail}`,
    };
  }
  try {
    const { stdout } = await git(repo, ["rev-parse", "--verify", `${dest}^{commit}`]);
    return { ok: true, sha: stdout.trim(), ref: `origin/${baseBranch}` };
  } catch (err) {
    return { ok: false, reason: `fetched origin ${baseBranch} but origin/${baseBranch} does not resolve: ${(err as Error).message}` };
  }
}

/**
 * NOT-219: what a `git fetch origin <branch>` on the reuse path found.
 * `remoteSha` is the fetched `origin/<branch>` tip, or null when the remote has no
 * such branch yet (or the repo has no origin at all) — in both cases there is nothing
 * to catch up to and the local branch is used as-is.
 */
export type ReusedBranchFetch =
  | { ok: true; remoteSha: string | null }
  | { ok: false; reason: string };

/** `git fetch origin <branch>` output when the remote simply has no such branch. */
const NO_REMOTE_REF_PATTERNS = /couldn't find remote ref|remote ref .* does not exist/i;

function fetchErrorDetail(err: unknown): string {
  const e = err as { message?: string; stderr?: string; killed?: boolean };
  return typeof e?.stderr === "string" && e.stderr.trim() ? e.stderr.trim() : (e?.message ?? String(err));
}

/**
 * NOT-219: fetch `origin/<branch>` before reusing an existing issue branch for a
 * repair round, so the worktree starts at exactly what Dealer pushed (and the
 * reviewer reviewed) — never the managed clone's possibly-stale local ref. The
 * stale-local case is real: a round-1 worker that commits on a side branch leaves
 * the local issue branch at its creation point while Dealer pushes HEAD to
 * `origin/<branch>`, and reusing the local ref then cherry-picks/push-rejects.
 *
 * A fetch that fails (network down, timeout) is returned — never silently replaced
 * with the stale local branch: the caller defers the start like NOT-197's
 * `base_unavailable`. The one fetch failure that is NOT a deferral is a remote with
 * no such branch yet (a same-round retry whose branch was never pushed): there is
 * nothing to catch up to, so the local branch is used as-is.
 */
export async function fetchReusedBranch(
  repo: string,
  branch: string,
  timeoutMs?: number,
  // NOT-1739: a fork PR's head branch lives in the head repository, not the
  // base repository's origin — the landing lane passes its head remote here
  // so the fetched tip is the fork's `<remote>/<branch>`, never a same-named
  // branch in the base repository.
  remote = "origin"
): Promise<ReusedBranchFetch> {
  const boundMs = clampFetchTimeoutMs(timeoutMs);
  if (!(await hasOriginRemote(repo, remote))) {
    return { ok: true, remoteSha: null };
  }
  try {
    await run("git", ["fetch", remote, branch], { cwd: repo, timeout: boundMs });
  } catch (err) {
    const e = err as { killed?: boolean };
    const detail = fetchErrorDetail(err);
    // NOT-1933: a refused configured credential parks (thrown), never a deferral.
    const wrapped = credentialErrorFromGitFailure(err, detail);
    if (wrapped instanceof GithubCredentialError) throw wrapped;
    if (NO_REMOTE_REF_PATTERNS.test(detail)) {
      return { ok: true, remoteSha: null };
    }
    const timedOut = e?.killed === true;
    return {
      ok: false,
      reason: timedOut
        ? `git fetch ${remote} ${branch} timed out after ${boundMs}ms — network or VPN may be down`
        : `git fetch ${remote} ${branch} failed: ${scrubBoundGithubCredential(detail)}`,
    };
  }
  try {
    const { stdout } = await git(repo, ["rev-parse", `${remote}/${branch}`]);
    return { ok: true, remoteSha: stdout.trim() };
  } catch (err) {
    return { ok: false, reason: `fetched ${remote} ${branch} but ${remote}/${branch} does not resolve: ${(err as Error).message}` };
  }
}

/** Whether `ancestor` is an ancestor of (or equal to) `descendant`. */
export async function isAncestor(repo: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(repo, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

/** Named reason a developer-worktree resync was refused: the remote branch was
 * rewritten while the worktree holds commits the remote branch does not have,
 * so resetting to the remote head would destroy unpushed work. Surfaced
 * verbatim in the worktree_conflict escalation (held / needs-human). */
export const DEVELOPER_WORKTREE_UNPUSHED_COMMITS_REASON = "developer_worktree_unpushed_commits";

/** Evidence of a reused developer worktree reset to a rewritten remote head. */
export type DeveloperWorktreeRemoteResync = { fromSha: string; toSha: string };

type LocalOnlyCommit = { sha: string; subject: string };

/** Commits reachable from `inSha` but not `notInSha` (`notInSha..inSha`), newest first. */
async function listCommitsOnlyIn(repo: string, notInSha: string, inSha: string): Promise<LocalOnlyCommit[]> {
  const { stdout } = await git(repo, ["log", "--format=%H%x00%s", `${notInSha}..${inSha}`]);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const sep = line.indexOf("\0");
      return sep >= 0
        ? { sha: line.slice(0, sep), subject: line.slice(sep + 1) }
        : { sha: line, subject: "" };
    });
}

/**
 * Whether every local-only commit (already listed) has a patch-equivalent
 * counterpart on the remote — the operator-rewrote-this-branch shape, where a
 * rebase/cherry-pick minted new SHAs for the same patches. `git cherry
 * <remote> <local>` lists the local-only non-merge commits, `-` when an
 * equivalent patch exists on the remote. Merge commits are invisible to
 * `git cherry`, so any merge in the local-only range fails the proof — a
 * reset must never silently drop one. Throws on git failure; callers treat
 * that as "not proven" (fail closed).
 */
async function localCommitsAllPresentInRemote(
  repo: string,
  remoteSha: string,
  localSha: string,
  localOnly: LocalOnlyCommit[]
): Promise<boolean> {
  if (localOnly.length === 0) return true;
  const { stdout: merges } = await git(repo, ["rev-list", "--merges", `${remoteSha}..${localSha}`]);
  if (merges.trim().length > 0) return false;
  const { stdout } = await git(repo, ["cherry", remoteSha, localSha]);
  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  return lines.length > 0 && lines.every((l) => l.startsWith("-"));
}

/**
 * NOT-1738 (repair round 2), NOT-1882: whether `holderPath` is this Dealer's
 * own *finished* developer checkout — a `<sessionId>-developer` directory
 * whose owning session is a developer session (for `expectedIssueId`, of
 * exactly that issue) and is no longer running. Foreign/operator checkouts,
 * reviewer checkouts, other issues' sessions and live sessions never
 * qualify: publication must never reset a checkout the merge-conflict-sync
 * protections would refuse to release.
 *
 * NOT-1882: eligibility is the DB session's ownership, NOT the parent
 * directory's name. The managed layout roots worktrees at
 * `<executionRoot>/worktrees/github.com/<owner>/<repo>` (see
 * managed-repo.ts), whose parent basename is the repo name — requiring
 * `.agent-dealer-worktrees` there made EVERY managed holder ineligible, so
 * publication fell back to plumbing, moved HEAD, and stranded the managed
 * holder's index at the old tree (the recurrence this ticket fixes). A
 * candidate qualifies only when the DB ties it to this exact path: its
 * recorded `worktreePath` is this holder, or it is the basename session
 * with no path recorded yet (rows created before the path is stamped).
 * The liveness module is imported lazily to avoid a static adapter →
 * coordinator cycle (it imports `sessionIdFromRoleWorktreePath` from
 * here); any lookup failure (e.g. no DB in a bare adapter test) fails
 * closed to "not eligible".
 */
async function isFinishedDealerDeveloperHolder(
  holderPath: string,
  expectedIssueId: string
): Promise<boolean> {
  if (!path.basename(holderPath).endsWith("-developer")) return false;
  try {
    const { listWorkerSessionsOwningWorktree } =
      await import("../coordinator/worktree-owner-liveness.js");
    const candidates = listWorkerSessionsOwningWorktree(holderPath);
    if (candidates.length === 0) return false;
    if (candidates.some((s) => s.status === "running")) return false;
    const fromPath = sessionIdFromRoleWorktreePath(holderPath);
    const real = tryRealpath(holderPath);
    return candidates.some(
      (s) =>
        s.role === "developer" &&
        s.issueId === expectedIssueId &&
        ((s.worktreePath != null && tryRealpath(s.worktreePath) === real) ||
          (s.id === fromPath && !s.worktreePath))
    );
  } catch {
    return false;
  }
}

/** Index tree of the checkout at `holderPath` (`git write-tree`), or null. */
async function indexTreeOf(holderPath: string): Promise<string | null> {
  return git(holderPath, ["write-tree"])
    .then((r) => r.stdout.trim(), () => null);
}

/**
 * Index tree read from a COPY of the index file. `git write-tree` takes
 * `index.lock` (it writes the cache-tree extension), so it cannot run
 * against the real index while the recorded-leftover reset holds that lock
 * itself — measured: it fails "Unable to create index.lock" even with
 * `--no-optional-locks`. Under the held lock the real index file is stable
 * (no git writer can replace it), so copying it and running write-tree
 * against the copy (`GIT_INDEX_FILE`) proves the same tree.
 */
async function indexTreeFromCopy(opts: {
  holderPath: string;
  indexPath: string;
  copyPath: string;
}): Promise<string | null> {
  try {
    fs.copyFileSync(opts.indexPath, opts.copyPath);
  } catch {
    return null;
  }
  return git(opts.holderPath, ["write-tree"], { env: { GIT_INDEX_FILE: opts.copyPath } })
    .then((r) => r.stdout.trim(), () => null);
}

// ---------------------------------------------------------------------------
// NOT-1882: Dealer-recorded stale-index leftovers.
//
// Prevention (NOT-1738) advances a provably finished, clean holder in place
// with the branch ref, so no torn state arises. But a plumbing advance
// (`update-ref`) still moves a branch ref whose holder could not be
// advanced in place (snapshot ineligible for any reason) — and if that
// holder was clean at the previous tip, its HEAD now reads the new tip
// while its index and files still equal the OLD tree: staged inverses of
// the published commit, indistinguishable by tree shape alone from a
// deliberately staged revert. NOT-1738 round 3 removed the tree-equality
// recovery heuristic for exactly that reason, and this ticket forbids
// bringing it back.
//
// Instead, Dealer records the leftover ITSELF, before the ref moves: the
// holder path, the branch, the issue, the old tree left behind, the
// previous sha and the new sha — one JSON file per holder in the shared
// git dir (`dealer-stale-index-leftovers/<sha256(holder path)>.json`).
// Release (merge-conflict-sync's holder release; resolveDeveloperWorktree's
// resume path) is allowed only when the holder's live state EXACTLY
// matches that record — HEAD == recorded new sha, index tree == recorded
// old tree, working tree == index (no unstaged changes, no untracked
// files) — on top of each caller's own eligibility checks (this issue's
// finished developer checkout, owner not live). The identical tree shape
// with no record, or a record whose state has since diverged, is never
// released: it keeps today's hold/salvage behaviour.

export type StaleIndexLeftoverRecord = {
  holderPath: string;
  branch: string;
  issueId: string;
  previousSha: string;
  newSha: string;
  /** Tree the holder's index (and files) still equal after the ref moved. */
  oldTree: string;
};

const STALE_INDEX_LEFTOVER_DIR = "dealer-stale-index-leftovers";

async function gitCommonDirOf(anyPath: string): Promise<string | null> {
  try {
    const { stdout } = await git(anyPath, ["rev-parse", "--git-common-dir"]);
    const resolved = stdout.trim();
    if (!resolved) return null;
    return path.isAbsolute(resolved) ? resolved : path.resolve(anyPath, resolved);
  } catch {
    return null;
  }
}

function staleIndexLeftoverRecordPath(commonDir: string, holderPath: string): string {
  const key = createHash("sha256").update(tryRealpath(holderPath)).digest("hex");
  return path.join(commonDir, STALE_INDEX_LEFTOVER_DIR, `${key}.json`);
}

/** The Dealer-recorded leftover for `holderPath`, or null when Dealer holds none. */
export async function readStaleIndexLeftoverRecord(opts: {
  repo: string;
  holderPath: string;
}): Promise<StaleIndexLeftoverRecord | null> {
  const commonDir = await gitCommonDirOf(opts.repo);
  if (!commonDir) return null;
  try {
    const parsed = JSON.parse(
      fs.readFileSync(staleIndexLeftoverRecordPath(commonDir, opts.holderPath), "utf8")
    ) as Partial<StaleIndexLeftoverRecord>;
    if (
      typeof parsed.holderPath !== "string" ||
      typeof parsed.branch !== "string" ||
      typeof parsed.issueId !== "string" ||
      typeof parsed.previousSha !== "string" ||
      typeof parsed.newSha !== "string" ||
      typeof parsed.oldTree !== "string"
    ) {
      return null;
    }
    return parsed as StaleIndexLeftoverRecord;
  } catch {
    return null;
  }
}

/** Forget a holder's recorded leftover (after it was reset/released). Best-effort. */
export async function clearStaleIndexLeftoverRecord(opts: {
  repo: string;
  holderPath: string;
}): Promise<void> {
  const commonDir = await gitCommonDirOf(opts.repo);
  if (!commonDir) return;
  try {
    fs.rmSync(staleIndexLeftoverRecordPath(commonDir, opts.holderPath), { force: true });
  } catch {
    // A leftover record for a checkout that no longer matches is inert.
  }
}

/**
 * NOT-1882: record the leftover Dealer is about to create by moving
 * `branch` from `previousSha` to `newSha` with plumbing — but only when the
 * attached holder is provably in the exact pre-move shape that produces
 * the stale-index state: HEAD at `previousSha`, index tree == HEAD tree,
 * working tree clean (== index). Eligibility (finished/this-issue/not
 * live) is deliberately NOT required here: the record alone never
 * authorises release — every release path re-verifies it — and a holder
 * whose snapshot failed for a transient reason (live at publication,
 * DB lookup failure) is exactly the one that needs the record once it is
 * finished. A dirty holder records nothing: its index is genuine work
 * Dealer must preserve, and its post-move state can never match a record.
 *
 * Written BEFORE the ref moves, so a crash between the two still leaves
 * the record (inert while HEAD != newSha). A failed write after the
 * candidate shape was proven throws, so the caller aborts the plumbing
 * advance rather than tearing the holder without a record.
 */
async function recordStaleIndexLeftoverIfCandidate(opts: {
  repo: string;
  branch: string;
  previousSha: string;
  newSha: string;
  expectedIssueId: string;
}): Promise<void> {
  const holder = await findWorktreeForBranch(opts.repo, opts.branch).catch(() => null);
  if (!holder || !fs.existsSync(holder)) return;
  const head = await revParseHead(holder).catch(() => null);
  if (head !== opts.previousSha) return;
  const indexTree = await indexTreeOf(holder);
  const headTree = await git(holder, ["rev-parse", "HEAD^{tree}"])
    .then((r) => r.stdout.trim(), () => null);
  if (!indexTree || !headTree || indexTree !== headTree) return;
  if (!(await isWorktreeClean(holder).catch(() => false))) return;
  const commonDir = await gitCommonDirOf(opts.repo);
  if (!commonDir) {
    throw new Error(
      `could not locate the shared git directory to record the stale-index leftover for ${opts.branch} at ${holder}`
    );
  }
  const record: StaleIndexLeftoverRecord = {
    holderPath: tryRealpath(holder),
    branch: opts.branch,
    issueId: opts.expectedIssueId,
    previousSha: opts.previousSha,
    newSha: opts.newSha,
    oldTree: indexTree,
  };
  const file = staleIndexLeftoverRecordPath(commonDir, holder);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup of the temp file
    }
    throw new Error(
      `recording the stale-index leftover for ${opts.branch} at ${holder} failed (${(err as Error).message}); refusing to move the branch ref out from under the checkout without a record`
    );
  }
}

/**
 * NOT-1882: advance `refs/heads/<branch>` with plumbing, recording a
 * stale-index leftover first when the attached holder is in the exact
 * clean-at-previous-tip shape (see {@link recordStaleIndexLeftoverIfCandidate}).
 * With no previous sha there is no holder state to strand.
 */
async function advanceBranchRefWithLeftoverRecord(opts: {
  repo: string;
  branch: string;
  previousSha: string | null;
  newSha: string;
  expectedIssueId: string;
}): Promise<void> {
  if (opts.previousSha !== null) {
    await recordStaleIndexLeftoverIfCandidate({
      repo: opts.repo,
      branch: opts.branch,
      previousSha: opts.previousSha,
      newSha: opts.newSha,
      expectedIssueId: opts.expectedIssueId,
    });
    await git(opts.repo, ["update-ref", `refs/heads/${opts.branch}`, opts.newSha, opts.previousSha]);
  } else {
    await git(opts.repo, ["update-ref", `refs/heads/${opts.branch}`, opts.newSha]);
  }
}

/** Working tree == index: no unstaged changes and no untracked (non-ignored) files. */
async function workingTreeMatchesIndex(holderPath: string): Promise<boolean> {
  try {
    await git(holderPath, ["--no-optional-locks", "diff", "--quiet"]);
  } catch {
    return false;
  }
  try {
    const { stdout } = await git(holderPath, [
      "--no-optional-locks",
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    return stdout.length === 0;
  } catch {
    return false;
  }
}

export type StaleIndexLeftoverMatch =
  | { matched: true; record: StaleIndexLeftoverRecord }
  | { matched: false; reason: string };

/**
 * NOT-1882: whether `holderPath`'s CURRENT state exactly matches the
 * leftover Dealer recorded for it — record exists for this branch (and
 * issue, when given), HEAD == recorded new sha, index tree == recorded
 * old tree, working tree == index. Read-only; eligibility beyond the
 * record (finished checkout of this issue, owner not live) is each
 * caller's own check.
 */
export async function matchRecordedStaleIndexLeftover(opts: {
  repo: string;
  holderPath: string;
  branch: string;
  issueId?: string;
}): Promise<StaleIndexLeftoverMatch> {
  const record = await readStaleIndexLeftoverRecord({ repo: opts.repo, holderPath: opts.holderPath });
  if (!record) {
    return { matched: false, reason: "Dealer holds no stale-index leftover record for this checkout" };
  }
  if (record.branch !== opts.branch) {
    return { matched: false, reason: `the recorded leftover is for branch ${record.branch}, not ${opts.branch}` };
  }
  if (opts.issueId !== undefined && record.issueId !== opts.issueId) {
    return { matched: false, reason: "the recorded leftover belongs to a different issue" };
  }
  if (record.holderPath !== tryRealpath(opts.holderPath)) {
    return { matched: false, reason: "the recorded leftover is for a different checkout path" };
  }
  const head = await revParseHead(opts.holderPath).catch(() => null);
  if (head !== record.newSha) {
    return {
      matched: false,
      reason: `HEAD ${head ? shortSha(head) : "(unreadable)"} is not the recorded new sha ${shortSha(record.newSha)}`,
    };
  }
  const indexTree = await indexTreeOf(opts.holderPath);
  if (indexTree !== record.oldTree) {
    return { matched: false, reason: "the index tree is no longer the recorded old tree" };
  }
  if (!(await workingTreeMatchesIndex(opts.holderPath))) {
    return { matched: false, reason: "the working tree no longer equals the recorded index" };
  }
  return { matched: true, record };
}

/**
 * NOT-1882: bring a holder whose state exactly matches its Dealer-recorded
 * leftover to the recorded tip and forget the record. Caller MUST hold
 * `withRepoLock(repo)` — this runs under the same lock as the callers'
 * eligibility checks (merge-conflict-sync's release; resolveDeveloper-
 * worktree's whole resolution). The exact-match re-verification inside the
 * lock is what makes the reset safe: the only content it discards is the
 * recorded old tree itself, byte-for-byte, with nothing staged, unstaged
 * or untracked on top of it. Ignored files colliding with the new tree
 * still refuse (fail closed, as in {@link advanceCleanBranchHolder}).
 *
 * Repair round 2 (TOCTOU): the repo lock serializes Dealer's own git
 * operations, but an operator can still edit the checkout between the
 * exact-match check and a `git reset --hard HEAD` — and reset never
 * refuses, so work staged or written in that interval was silently
 * discarded (post-reset verification cannot recover it). The mutation
 * therefore runs under git's own per-worktree `index.lock`, held from the
 * FINAL re-verification through the install:
 *
 * 1. Acquire `index.lock` (`wx`, fail closed when already held). Any
 *    concurrent git-mediated change — `add`, `reset`, `checkout`,
 *    `commit` — now refuses with git's own lock error instead of landing
 *    between check and reset. (The lock is the one git itself uses; a
 *    pre-existing lock fails closed rather than being stolen.)
 * 2. Re-verify the exact recorded shape (record, HEAD, index tree,
 *    working-tree==index, untracked/ignored collisions) UNDER the lock,
 *    build the tip's index in a TEMPORARY index (`read-tree HEAD`), and
 *    re-verify the recorded shape once more. This is the last
 *    re-verification that runs before any file moves, and nothing has
 *    been mutated yet — in particular paths the tip DELETES are still
 *    present and matching the old index, as they must be for the check
 *    to pass (repair round 3: removing them first made this very check
 *    fail on a valid leftover).
 * 3. Capture, then write — never overwrite in place. Every path the tip
 *    changes that exists in the old tree is atomically renamed aside
 *    into a staging directory inside the holder, and the staged copies
 *    must still hash (through the repo's own filters) to their recorded
 *    old blobs. Tip content is then produced by `checkout-index
 *    --prefix` into staging (filters applied exactly as a real checkout
 *    would) and installed per path with a no-overwrite link/symlink —
 *    an edit that lands after step 2 therefore either (a) is captured
 *    in a staged copy and caught by its hash, (b) blocks the link with
 *    EEXIST and is left standing at its path, or (c) touches an
 *    unchanged path and is caught by the post-write verification
 *    against the temp index. There is no unconditional-overwrite step
 *    left for a late edit to fall into: the round-2 `checkout-index -f
 *    -a` ran after the final check and silently erased exactly those
 *    edits. On any refusal after capture, staged copies are renamed
 *    back (rollback); work occupying a path is never overwritten by a
 *    rollback either — it stays at its path and the superseded staged
 *    copy is retained under the staging directory, named in the reason.
 * 4. Only when every staged copy still hashes to its old blob, every
 *    written path hashes to its tip blob, the temp index verifies
 *    `write-tree` == HEAD tree and the worktree is clean against it:
 *    discard staging and install the temp index with one atomic
 *    `rename` over the real index — all while `index.lock` is held, so
 *    no git operation can interleave, and the real index is never
 *    half-reset.
 * 5. Release the lock and post-verify as before.
 *
 * A submodule (gitlink) path the tip actually changes refuses rather
 * than guess — the capture/link path cannot update a submodule working
 * tree — so release falls back to today's hold/salvage behaviour there;
 * unchanged gitlinks pass through untouched, as `reset --hard` would
 * leave them.
 */
export async function resetRecordedStaleIndexLeftoverToTip(opts: {
  repo: string;
  holderPath: string;
  branch: string;
  issueId?: string;
}): Promise<{ ok: true; record: StaleIndexLeftoverRecord } | { ok: false; reason: string }> {
  const pre = await matchRecordedStaleIndexLeftover(opts);
  if (!pre.matched) return { ok: false, reason: pre.reason };
  const { record } = pre;
  if (await untrackedConflictsWithTree(opts.holderPath, record.newSha)) {
    return {
      ok: false,
      reason: `checkout at ${opts.holderPath} has untracked or ignored files the recorded tip ${shortSha(record.newSha)} would overwrite`,
    };
  }
  let gitDir: string;
  try {
    gitDir = (await git(opts.holderPath, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  } catch {
    return {
      ok: false,
      reason: `could not locate the git directory of the checkout at ${opts.holderPath}; refusing to reset it to its recorded tip`,
    };
  }
  const indexPath = path.join(gitDir, "index");
  const lockPath = path.join(gitDir, "index.lock");
  let lockFd: number;
  try {
    lockFd = fs.openSync(lockPath, "wx");
    fs.writeFileSync(lockFd, `${process.pid}\n`);
  } catch {
    return {
      ok: false,
      reason: `checkout at ${opts.holderPath} is busy (its index.lock is held by a concurrent git operation); refusing to reset it to its recorded tip`,
    };
  }
  const tmpIndex = path.join(
    gitDir,
    `index.dealer-stale-${process.pid}-${Math.floor(Math.random() * 1e9)}`
  );
  const indexCopy = `${tmpIndex}.copy`;
  // Capture staging lives INSIDE the holder (same filesystem, so capture
  // is a rename) under a random root name: invisible to git except as one
  // untracked directory, which every check below excludes by that name.
  const stagingName = `.dealer-stale-leftover-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
  const stagingDir = path.join(opts.holderPath, stagingName);
  const stagedOldRoot = path.join(stagingDir, "old");
  const stagedNewRoot = path.join(stagingDir, "new");
  // Captured copies are MOVED here (inside the per-worktree git dir, so
  // invisible to checkout status) before the tip index is installed, and
  // re-hashed from this preserved location afterwards. An editor that
  // opened a tracked file before capture can still write through that
  // descriptor into the captured inode after the last pre-install hash;
  // unlinking the staging copy at that point would erase the edit
  // unseen. Preserving the inode at a path through the install lets the
  // post-install re-hash detect exactly that write (and roll back with
  // the edit intact) instead of discarding it.
  const preservedDir = path.join(
    gitDir,
    `dealer-stale-leftover-preserved-${process.pid}-${Math.floor(Math.random() * 1e9)}`
  );
  let preservedMoved = false;
  let stagingRetained = false;
  type ChangedPath = {
    status: string;
    rel: string;
    oldSha: string | null;
    newSha: string | null;
    newMode: string | null;
  };
  const changed: ChangedPath[] = [];
  const stagedOld = new Map<string, string>();
  const lexists = (p: string): boolean => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  const absOf = (rel: string): string => path.join(opts.holderPath, rel);
  /** Blob sha of a worktree file through the repo's clean filters (`--path`
   * pins attribute lookup to the tracked path, so a staged copy hashes as
   * its original path would); symlinks hash their target text directly. */
  const blobShaOf = async (abs: string, rel: string): Promise<string | null> => {
    try {
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) {
        const buf = Buffer.from(fs.readlinkSync(abs), "utf8");
        return createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
      }
      if (!st.isFile()) return null;
      const { stdout } = await git(opts.holderPath, ["hash-object", `--path=${rel}`, "--", abs]);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  };
  const pruneEmptyDirs = (rel: string): void => {
    let dir = path.dirname(absOf(rel));
    while (dir.startsWith(opts.holderPath + path.sep)) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break;
      }
      dir = path.dirname(dir);
    }
  };
  /**
   * Undo the capture: staged old copies go back to their paths so the
   * checkout is exactly as found — EXCEPT a path now occupied by work
   * that is not the tip content we wrote. That work is never overwritten:
   * it stays at its path and the staged copy is retained in staging
   * (named in the refusal reason) for the operator to reconcile.
   */
  const rollback = async (parts: string[]): Promise<void> => {
    for (const ch of changed) {
      const target = absOf(ch.rel);
      const stagedAbs = stagedOld.get(ch.rel);
      try {
        if (stagedAbs && lexists(stagedAbs)) {
          if (!lexists(target)) {
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.renameSync(stagedAbs, target);
          } else if (ch.newSha && (await blobShaOf(target, ch.rel)) === ch.newSha) {
            fs.rmSync(target, { force: true });
            fs.renameSync(stagedAbs, target);
          } else {
            stagingRetained = true;
            parts.push(`preserved staged copy of ${ch.rel} at ${stagedAbs}`);
          }
          continue;
        }
        if (!stagedAbs && ch.status === "A" && ch.newSha && lexists(target)) {
          if ((await blobShaOf(target, ch.rel)) === ch.newSha) {
            fs.rmSync(target, { force: true });
            pruneEmptyDirs(ch.rel);
          }
          // Otherwise the occupant is work created after the final check:
          // leave it exactly where it appeared.
        }
      } catch {
        // Best effort per path; the original refusal is already recorded.
      }
    }
  };
  const failAfterCapture = async (reason: string): Promise<{ ok: false; reason: string }> => {
    const parts = [reason];
    await rollback(parts);
    if (stagingRetained) parts.push(`staged copies retained under ${preservedMoved ? preservedDir : stagingDir}`);
    return { ok: false, reason: parts.join("; ") };
  };
  try {
    // Final exact-match + collision proof, under the index lock. The index
    // tree is read from a copy (see indexTreeFromCopy): write-tree against
    // the real index would deadlock on the lock we now hold. The record's
    // branch/issue/path fields were proven by the pre-lock match and
    // cannot change under the caller's repo lock; HEAD, index tree and
    // working-tree equality are re-proven here against live state.
    const headNow = await revParseHead(opts.holderPath).catch(() => null);
    if (headNow !== record.newSha) {
      return {
        ok: false,
        reason: `HEAD ${headNow ? shortSha(headNow) : "(unreadable)"} is not the recorded new sha ${shortSha(record.newSha)}`,
      };
    }
    if ((await indexTreeFromCopy({ holderPath: opts.holderPath, indexPath, copyPath: indexCopy })) !== record.oldTree) {
      return { ok: false, reason: "the index tree is no longer the recorded old tree" };
    }
    if (!(await workingTreeMatchesIndex(opts.holderPath))) {
      return { ok: false, reason: "the working tree no longer equals the recorded index" };
    }
    if (await untrackedConflictsWithTree(opts.holderPath, record.newSha)) {
      return {
        ok: false,
        reason: `checkout at ${opts.holderPath} has untracked or ignored files the recorded tip ${shortSha(record.newSha)} would overwrite`,
      };
    }
    const env = { GIT_INDEX_FILE: tmpIndex };
    await git(opts.holderPath, ["read-tree", "HEAD"], { env });
    const { stdout: diffOut } = await git(opts.holderPath, [
      "diff",
      "--name-status",
      "-z",
      "--no-renames",
      record.oldTree,
      record.newSha,
    ]);
    const fields = diffOut.split("\0");
    const diffEntries: { status: string; rel: string }[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (fields[i]) diffEntries.push({ status: fields[i], rel: fields[i + 1] });
    }
    const parseLsTree = (out: string): Map<string, { mode: string; sha: string }> => {
      const m = new Map<string, { mode: string; sha: string }>();
      for (const entry of out.split("\0").filter(Boolean)) {
        const tab = entry.indexOf("\t");
        if (tab < 0) continue;
        const meta = entry.slice(0, tab).split(" ");
        if (meta.length >= 3) m.set(entry.slice(tab + 1), { mode: meta[0], sha: meta[2] });
      }
      return m;
    };
    const oldTreeMap = parseLsTree(
      (await git(opts.holderPath, ["ls-tree", "-r", "-z", record.oldTree])).stdout
    );
    const newTreeMap = parseLsTree(
      (await git(opts.holderPath, ["ls-tree", "-r", "-z", record.newSha])).stdout
    );
    // A gitlink the tip actually changes cannot be updated by the
    // capture/link path below (nothing here populates submodules), so
    // refuse rather than guess. An UNCHANGED gitlink — including an
    // embedded checkout some other commit recorded — is not a changed
    // path and passes through untouched, exactly as `reset --hard`
    // would leave it.
    for (const { rel } of diffEntries) {
      if (oldTreeMap.get(rel)?.mode === "160000" || newTreeMap.get(rel)?.mode === "160000") {
        return {
          ok: false,
          reason: `checkout at ${opts.holderPath} involves a submodule at ${rel} that the recorded tip changes; refusing to release it automatically (it keeps today's hold/salvage behaviour)`,
        };
      }
      if (!rel || path.isAbsolute(rel) || rel.split("/").includes("..")) {
        return {
          ok: false,
          reason: `checkout at ${opts.holderPath} has an unsafe path in the recorded diff (${JSON.stringify(rel)}); refusing to reset it`,
        };
      }
    }
    // Last re-verification before anything moves. Deletion/type-change
    // paths are still present and equal to the old index here, so this
    // check passes on a valid leftover; the capture below — not a
    // re-check after removal — is what protects late-arriving work.
    if ((await indexTreeFromCopy({ holderPath: opts.holderPath, indexPath, copyPath: indexCopy })) !== record.oldTree) {
      return {
        ok: false,
        reason: `checkout at ${opts.holderPath} changed while its recorded-leftover release was being prepared; refusing to reset it`,
      };
    }
    if (!(await workingTreeMatchesIndex(opts.holderPath))) {
      return {
        ok: false,
        reason: `checkout at ${opts.holderPath} gained staged, unstaged or untracked changes while its recorded-leftover release was being prepared; refusing to reset it`,
      };
    }
    for (const { status, rel } of diffEntries) {
      changed.push({
        status,
        rel,
        oldSha: oldTreeMap.get(rel)?.sha ?? null,
        newSha: newTreeMap.get(rel)?.sha ?? null,
        newMode: newTreeMap.get(rel)?.mode ?? null,
      });
    }
    // Capture: rename every changed path that exists in the old tree
    // aside (same filesystem — staging is inside the holder). From here
    // on, a refusal rolls these copies back; no file is ever overwritten
    // in place, so a late edit cannot be erased by the write phase.
    fs.mkdirSync(stagedOldRoot, { recursive: true });
    fs.mkdirSync(stagedNewRoot, { recursive: true });
    for (const ch of changed) {
      if (ch.status === "A") continue;
      const src = absOf(ch.rel);
      const stagedAbs = path.join(stagedOldRoot, ch.rel);
      if (!lexists(src)) {
        return await failAfterCapture(
          `checkout at ${opts.holderPath} changed while its recorded-leftover release was being prepared (${ch.rel} vanished); refusing to reset it`
        );
      }
      fs.mkdirSync(path.dirname(stagedAbs), { recursive: true });
      fs.renameSync(src, stagedAbs);
      stagedOld.set(ch.rel, stagedAbs);
    }
    // Directories emptied by the capture (a deleted/type-changed path, or
    // a directory the tip replaces with a file) go away so the write
    // phase can create files/directories at those paths.
    for (const ch of changed) {
      if (ch.status !== "A") pruneEmptyDirs(ch.rel);
    }
    // The staged copies are the last exact image of the old tree the
    // checkout held: any edit that landed after the final check but
    // before its path was captured (or an fd write into a captured
    // inode since) shows up as a hash mismatch here.
    for (const [rel, stagedAbs] of stagedOld) {
      const ch = changed.find((c) => c.rel === rel);
      if (ch?.oldSha && (await blobShaOf(stagedAbs, rel)) !== ch.oldSha) {
        return await failAfterCapture(
          `checkout at ${opts.holderPath} gained changes while its recorded-leftover release was being prepared (${rel} no longer matches the recorded index); refusing to reset it`
        );
      }
    }
    // Produce the tip's content for written paths under staging, with
    // smudge filters applied exactly as a real checkout would.
    const writePaths = changed.filter((c) => c.status !== "D");
    if (writePaths.length > 0) {
      await git(
        opts.holderPath,
        ["checkout-index", "-f", `--prefix=${stagedNewRoot}${path.sep}`, "--", ...writePaths.map((c) => c.rel)],
        { env }
      );
    }
    // Install each written path WITHOUT overwriting: hardlink (regular
    // files, mode preserved through the shared inode) or symlink creation
    // both fail atomically with EEXIST when work appeared at the path
    // after capture — that work is then preserved by the rollback path.
    try {
      for (const ch of writePaths) {
        const srcNew = path.join(stagedNewRoot, ch.rel);
        const target = absOf(ch.rel);
        if (!lexists(srcNew)) {
          throw new Error(`tip content for ${ch.rel} was not produced`);
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (ch.newMode === "120000") {
          fs.symlinkSync(fs.readlinkSync(srcNew), target);
        } else {
          fs.linkSync(srcNew, target);
        }
      }
    } catch (err) {
      return await failAfterCapture(
        `checkout at ${opts.holderPath} gained changes while its recorded-leftover release was being prepared (${(err as Error).message}); refusing to reset it`
      );
    }
    // Post-write verification against the temp index, still under the
    // lock and before the real index is touched. Unchanged paths are
    // verified here too: an edit to one survives capture untouched
    // (preserved at its path by the rollback) and refuses the install.
    for (const ch of writePaths) {
      if (ch.newSha && (await blobShaOf(absOf(ch.rel), ch.rel)) !== ch.newSha) {
        return await failAfterCapture(
          `checkout at ${opts.holderPath} gained changes while its recorded-leftover release was being prepared (${ch.rel} does not verify at its recorded tip content); refusing to reset it`
        );
      }
    }
    for (const ch of changed) {
      if (ch.status === "D" && lexists(absOf(ch.rel))) {
        return await failAfterCapture(
          `checkout at ${opts.holderPath} gained changes while its recorded-leftover release was being prepared (${ch.rel} reappeared); refusing to reset it`
        );
      }
    }
    try {
      await git(opts.holderPath, ["update-index", "--refresh"], { env });
    } catch {
      // Stat-cache refresh is best-effort; the temp index is fully verified
      // (write-tree + clean diff + hashes) before it is installed below.
    }
    const tmpTree = await git(opts.holderPath, ["write-tree"], { env })
      .then((r) => r.stdout.trim(), () => null);
    const headTree = await git(opts.holderPath, ["rev-parse", "HEAD^{tree}"])
      .then((r) => r.stdout.trim(), () => null);
    if (!tmpTree || !headTree || tmpTree !== headTree) {
      return await failAfterCapture(
        `checkout at ${opts.holderPath} does not verify at its recorded tip ${shortSha(record.newSha)} before the reset is installed; refusing`
      );
    }
    const tmpDiff = await git(opts.holderPath, ["--no-optional-locks", "diff", "--quiet"], { env })
      .then(() => "", (err: Error) => err.message);
    if (tmpDiff !== "") {
      return await failAfterCapture(
        `checkout at ${opts.holderPath} gained changes while its recorded-leftover release was being prepared (worktree does not verify clean against the recorded tip); refusing to reset it`
      );
    }
    const { stdout: untrackedOut } = await git(
      opts.holderPath,
      ["--no-optional-locks", "ls-files", "-z", "--others", "--exclude-standard"],
      { env }
    );
    const lateUntracked = untrackedOut
      .split("\0")
      .filter(Boolean)
      .filter((rel) => rel !== stagingName && !rel.startsWith(`${stagingName}/`));
    if (lateUntracked.length > 0) {
      return await failAfterCapture(
        `checkout at ${opts.holderPath} gained untracked changes while its recorded-leftover release was being prepared (${lateUntracked.join(", ")}); refusing to reset it`
      );
    }
    // Final staged-copy hash, immediately before the copies are preserved:
    // an fd write into a captured inode at any point up to here refuses.
    for (const [rel, stagedAbs] of stagedOld) {
      const ch = changed.find((c) => c.rel === rel);
      if (ch?.oldSha && (await blobShaOf(stagedAbs, rel)) !== ch.oldSha) {
        return await failAfterCapture(
          `checkout at ${opts.holderPath} gained changes while its recorded-leftover release was being prepared (${rel} no longer matches the recorded index); refusing to reset it`
        );
      }
    }
    // Preserve — never unlink — the captured copies across the install:
    // move staging out of the checkout into the git dir (one rename;
    // same filesystem for any real worktree) and remap the captured
    // paths, refresh the original-index copy used for rollback, then
    // atomically install the verified tip index, still under index.lock.
    fs.copyFileSync(indexPath, indexCopy);
    fs.renameSync(stagingDir, preservedDir);
    preservedMoved = true;
    for (const [rel, stagedAbs] of stagedOld) {
      stagedOld.set(rel, path.join(preservedDir, "old", rel));
    }
    fs.renameSync(tmpIndex, indexPath);
    // Post-install re-hash of the PRESERVED copies: an editor holding a
    // descriptor opened before capture writes into these inodes, so a
    // write landing after the pre-install hash above (the interval the
    // old unlink-on-discard erased unseen) shows up here. On mismatch,
    // restore the recorded index and roll the preserved copies back —
    // the late edit returns to its path byte-for-byte instead of being
    // unlinked with staging.
    let lateFdRel: string | null = null;
    for (const [rel, stagedAbs] of stagedOld) {
      const ch = changed.find((c) => c.rel === rel);
      if (ch?.oldSha && (await blobShaOf(stagedAbs, rel)) !== ch.oldSha) {
        lateFdRel = rel;
        break;
      }
    }
    if (lateFdRel) {
      try {
        fs.copyFileSync(indexCopy, indexPath);
      } catch {
        // Best effort: the refusal below still preserves the files.
      }
      return await failAfterCapture(
        `checkout at ${opts.holderPath} gained changes while its recorded-leftover release was being prepared (${lateFdRel} was written through an open descriptor after capture); refusing to reset it`
      );
    }
    // Every preserved copy still hashes at the recorded old content
    // after the install spanned it; only now are they discarded.
    fs.rmSync(preservedDir, { recursive: true, force: true });
  } catch (err) {
    const parts = [
      `resetting the checkout at ${opts.holderPath} to its recorded tip ${shortSha(record.newSha)} failed: ${(err as Error).message}`,
    ];
    if (preservedMoved) {
      // The tip index may already be installed; put the recorded index
      // back before rolling the preserved files so a failed release
      // leaves the checkout exactly as found, not half-reset.
      try {
        fs.copyFileSync(indexCopy, indexPath);
      } catch {
        // Best effort; the file rollback below still runs.
      }
    }
    await rollback(parts).catch(() => undefined);
    if (stagingRetained) parts.push(`staged copies retained under ${preservedMoved ? preservedDir : stagingDir}`);
    return { ok: false, reason: parts.join("; ") };
  } finally {
    try {
      fs.closeSync(lockFd);
    } catch {
      // lock already released
    }
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // our lock file; a failure here leaves git's own lock error to surface
    }
    try {
      if (!stagingRetained) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        if (preservedMoved) fs.rmSync(preservedDir, { recursive: true, force: true });
      }
      fs.rmSync(tmpIndex, { force: true });
      fs.rmSync(`${tmpIndex}.lock`, { force: true });
      fs.rmSync(indexCopy, { force: true });
      fs.rmSync(`${indexCopy}.lock`, { force: true });
    } catch {
      // temp index already renamed into place, or best-effort cleanup
    }
  }
  const headAfter = await revParseHead(opts.holderPath).catch(() => null);
  const indexTree = await indexTreeOf(opts.holderPath);
  const headTree = await git(opts.holderPath, ["rev-parse", "HEAD^{tree}"])
    .then((r) => r.stdout.trim(), () => null);
  if (headAfter !== record.newSha || !indexTree || indexTree !== headTree) {
    return {
      ok: false,
      reason: `checkout at ${opts.holderPath} does not verify at its recorded tip ${shortSha(record.newSha)} after the reset`,
    };
  }
  if (!(await isWorktreeClean(opts.holderPath).catch(() => false))) {
    return {
      ok: false,
      reason: `checkout at ${opts.holderPath} is not clean after resetting it to its recorded tip`,
    };
  }
  await clearStaleIndexLeftoverRecord({ repo: opts.repo, holderPath: opts.holderPath });
  return { ok: true, record };
}

/**
 * Untracked paths in the checkout — including IGNORED files — that collide
 * with `treeSha`'s tree: advancing the checkout to that tree would overwrite
 * them (or remove a directory to write a file over it), so they block it.
 * `git ls-files --others` WITHOUT `--exclude-standard` lists ignored files
 * too (measured: `--exclude-standard` hides exactly the ignored file a
 * published tree may newly track, and `git merge --ff-only` silently
 * overwrites ignored files, unlike plain untracked ones). Every failure
 * fails closed (reports a conflict): a check that could not run must never
 * read as "no conflict".
 *
 * The collision test is path-relational, not exact-path only, because a
 * directory/file (D/F) collision loses local work in EITHER direction:
 * an ignored file at `foo/bar` while the new tree tracks `foo` as a file
 * (an exact `ls-tree <tree> -- foo/bar` finds nothing under the blob `foo`,
 * yet writing `foo` must remove the `foo/` directory — and `foo/bar` with
 * it), and a local file at `foo` while the new tree tracks paths beneath
 * `foo/`. So the whole tree is listed once (`ls-tree -r` gives every tracked
 * blob/submodule path) and a local path conflicts when it is tracked, is an
 * ancestor directory of a tracked path, or sits beneath a tracked file.
 * A local path merely sharing a tracked DIRECTORY ancestor (the tree tracks
 * `foo/other` beside ignored `foo/bar`) does not conflict.
 */
async function untrackedConflictsWithTree(holderPath: string, treeSha: string): Promise<boolean> {
  let stdout: string;
  let treeStdout: string;
  try {
    stdout = (await git(holderPath, ["--no-optional-locks", "ls-files", "-z", "--others"])).stdout;
    treeStdout = (await git(holderPath, ["ls-tree", "-r", "-z", treeSha])).stdout;
  } catch {
    return true;
  }
  const tracked = new Set<string>();
  const trackedAncestors = new Set<string>();
  for (const entry of treeStdout.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    if (tab < 0) return true;
    const trackedPath = entry.slice(tab + 1);
    tracked.add(trackedPath);
    const parts = trackedPath.split("/");
    for (let i = 1; i < parts.length; i++) trackedAncestors.add(parts.slice(0, i).join("/"));
  }
  for (const p of stdout.split("\0").filter(Boolean)) {
    if (tracked.has(p) || trackedAncestors.has(p)) return true;
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (tracked.has(parts.slice(0, i).join("/"))) return true;
    }
  }
  return false;
}

type CleanBranchHolder = { path: string; oldTree: string; expectedIssueId: string };

/**
 * NOT-1738: a linked checkout still holding `branch` at `expectedSha` that
 * publication may safely fast-forward in place, or null. Only ONE shape
 * qualifies: this issue's finished Dealer developer checkout (see
 * {@link isFinishedDealerDeveloperHolder}) that is provably clean at
 * `expectedSha` — index tree == HEAD tree and status empty.
 *
 * Repair round 3 removed the round-2 "stale-index recovery" shape (index ==
 * a first-parent ancestor's tree, working tree == index). Tree equality
 * cannot distinguish a crashed publication's leftover parent index from a
 * genuine intentionally staged revert (`read-tree`/`reset --soft` to the
 * parent tree, materialized): both are byte-identical states, and treating
 * one as the other discards real staged work — exactly the heuristic discard
 * the ticket forbids. No recovery shape is needed anymore: the advance is a
 * single `git merge --ff-only` inside the holder (see
 * {@link advanceCleanBranchHolder}), so publication can no longer tear the
 * branch ref away from the holder's index in the first place. Anything that
 * is not provably the clean shape snapshots null and is never touched:
 * genuine staged/unstaged edits survive the advance exactly as found.
 *
 * NOT-1882: when a null-snapshot holder was nevertheless clean at the
 * previous tip (ineligible only for the finished-holder proof), the
 * plumbing advance records its exact leftover before moving the ref
 * ({@link recordStaleIndexLeftoverIfCandidate}) — release later keys on
 * that Dealer-written record, never on tree shape alone.
 */
async function snapshotCleanBranchHolder(opts: {
  repo: string;
  branch: string;
  expectedSha: string;
  expectedIssueId: string;
}): Promise<CleanBranchHolder | null> {
  const holder = await findWorktreeForBranch(opts.repo, opts.branch).catch(() => null);
  if (!holder || !fs.existsSync(holder)) return null;
  const head = await revParseHead(holder).catch(() => null);
  if (head !== opts.expectedSha) return null;
  const indexTree = await indexTreeOf(holder);
  const headTree = await git(holder, ["rev-parse", "HEAD^{tree}"])
    .then((r) => r.stdout.trim(), () => null);
  if (!indexTree || !headTree || indexTree !== headTree) return null;
  if (!(await isWorktreeClean(holder).catch(() => false))) return null;
  if (!(await isFinishedDealerDeveloperHolder(holder, opts.expectedIssueId))) return null;
  return { path: holder, oldTree: indexTree, expectedIssueId: opts.expectedIssueId };
}

/**
 * NOT-1738: advance `branch` to `newSha` AND bring the snapshotted clean
 * holder to the new tip in ONE git operation inside the holder:
 * `git merge --ff-only <newSha>` on the attached branch moves the branch ref
 * and updates index + working files together, under git's own index lock.
 * That single process is the check-and-mutate critical section: if edits
 * land after the cleanliness snapshot — even in the instant before this
 * command runs — git itself refuses ("local changes would be overwritten by
 * merge", or untracked files in the way), leaving BOTH the branch ref and
 * the checkout exactly as found, and the refusal propagates as a failed
 * publication the caller retries. There is no separate check-then-`reset
 * --hard` window for edits to slip through, and no torn state (ref moved,
 * index left behind) for a retry to heuristically repair.
 *
 * Two pre-checks run first, because merge does not cover them: eligibility
 * is re-verified (still this issue's finished developer checkout), and
 * untracked files — including ignored ones — that the new tree would
 * clobber refuse the advance
 * ({@link untrackedConflictsWithTree}, fail-closed). A null snapshot (no
 * holder, or a dirty/foreign/live/other-issue one) is a no-op by design;
 * callers advance the ref with plumbing instead and leave the holder be.
 *
 * The pre-scan is NOT the safety mechanism for ignored files: it finishes
 * before the merge starts, so an ignored file landing at a newly tracked
 * path in that interval is invisible to it — and `git merge` overwrites
 * ignored files silently by default. The merge therefore runs with
 * `--no-overwrite-ignore`, which puts the untracked/ignored collision
 * check inside the merge process itself (the same critical section that
 * writes the files): a collision present when the merge runs aborts it
 * whole, branch and checkout untouched, whatever ignore source
 * (`.gitignore`, `info/exclude`, global excludes) hid the file from the
 * pre-scan. The pre-scan stays only as an early, clearer refusal.
 *
 * After a successful merge the checkout must verify consistent (HEAD at the
 * new tip, index tree == HEAD tree, clean). One legitimate exception: edits
 * raced into files the fast-forward does not touch are preserved by git —
 * the merge advances and the edits remain, so verification fails and the
 * publication reports failure; the idempotent retry then sees a genuinely
 * dirty holder, snapshots null, and succeeds around it without touching the
 * edits. Nothing is ever discarded here.
 */
async function advanceCleanBranchHolder(
  holder: CleanBranchHolder | null,
  newSha: string
): Promise<void> {
  if (!holder) return;
  if (!(await isFinishedDealerDeveloperHolder(holder.path, holder.expectedIssueId))) {
    throw new Error(
      `checkout at ${holder.path} is no longer this issue's finished Dealer developer checkout; refusing to fast-forward it`
    );
  }
  if (await untrackedConflictsWithTree(holder.path, newSha)) {
    throw new Error(
      `checkout at ${holder.path} has untracked or ignored files the published tree would overwrite; refusing to fast-forward it`
    );
  }
  try {
    await git(holder.path, [
      "-c",
      "merge.verifySignatures=false",
      "-c",
      "core.hooksPath=/dev/null",
      "merge",
      "--ff-only",
      // NOT-1738 (operator round): without this, git merge silently
      // overwrites IGNORED files at paths the new tree tracks — and the
      // pre-scan above cannot see a file that lands after it ran. With it,
      // the untracked/ignored check happens inside this same git process,
      // so a raced ignored file aborts the merge with branch and checkout
      // untouched instead of being clobbered.
      "--no-overwrite-ignore",
      "-q",
      newSha,
    ]);
  } catch (err) {
    throw new Error(
      `fast-forwarding the checkout at ${holder.path} to ${shortSha(newSha)} was refused (${(err as Error).message}); the branch and the checkout were left untouched`
    );
  }
  const headAfter = await revParseHead(holder.path).catch(() => null);
  if (headAfter !== newSha) {
    throw new Error(
      `checkout at ${holder.path} is at ${headAfter ? shortSha(headAfter) : "(unreadable)"} after the fast-forward, expected ${shortSha(newSha)}`
    );
  }
  const indexTree = await indexTreeOf(holder.path);
  const headTree = await git(holder.path, ["rev-parse", "HEAD^{tree}"])
    .then((r) => r.stdout.trim(), () => null);
  if (!indexTree || indexTree !== headTree) {
    throw new Error(
      `checkout at ${holder.path} index tree != HEAD tree after the fast-forward (local edits, if any, were preserved)`
    );
  }
  if (!(await isWorktreeClean(holder.path).catch(() => false))) {
    throw new Error(
      `checkout at ${holder.path} is not clean after the fast-forward (local edits, if any, were preserved)`
    );
  }
}

export type RemoteResyncOutcome =
  | { kind: "resynced" }
  | { kind: "refused"; detail: string };

/**
 * Operator-rewrite resync (NOT-1754, race repair): land a clean leftover
 * worktree on `remoteSha` — a rewritten head that is NOT a descendant of
 * `expectedSha` — without a check-then-`reset --hard` window.
 *
 * `reset --hard` never refuses: any edit, ignored file, or commit landing
 * between the caller's safety proofs and the reset was silently erased by
 * it. This mutation instead puts the rejection INSIDE git's own operations
 * (the same principle as {@link advanceCleanBranchHolder}'s merge):
 *
 * 1. Revalidate at mutation time: HEAD and the branch ref must still be
 *    exactly `expectedSha`, the checkout clean, and no untracked/ignored
 *    file colliding with the remote tree. A commit that landed since the
 *    proofs moved HEAD/the ref — refuse before touching anything.
 * 2. `git checkout --no-overwrite-ignore <remoteSha>` (detached) is the
 *    single worktree-mutating operation: git itself refuses — leaving
 *    HEAD, the branch ref, and files exactly as found — when a local edit
 *    on a file the rewrite changes, or an untracked/ignored file at a newly
 *    tracked path, would be overwritten. An edit on a file identical in
 *    both trees is carried over, not lost; step 3 catches that.
 * 3. Verify the detached state is exactly the expected clean resync
 *    (HEAD == remote, branch ref still == expected, clean). Anything else
 *    (carried edit, a commit made on the detached HEAD) switches back to
 *    the branch — which preserves the carried edit and any late commit,
 *    since neither was ever moved off the branch ref.
 * 4. Move the branch with a compare-and-swap
 *    `git update-ref refs/heads/<branch> <remote> <expected>`, which git
 *    atomically refuses if the branch moved after step 1, then reattach
 *    HEAD to the branch with `symbolic-ref` (no file/index writes, so no
 *    destructive operation remains after the CAS). There is no
 *    `reset --hard` anywhere: after the CAS the only writes left cannot
 *    erase worktree files.
 *
 * Every refusal leaves the worktree and its commits exactly as found and
 * reports `refused` with a detail naming what raced in.
 */
export async function resyncCleanWorktreeToRemoteHead(opts: {
  worktreePath: string;
  branch: string;
  expectedSha: string;
  remoteSha: string;
}): Promise<RemoteResyncOutcome> {
  const { worktreePath, branch, expectedSha, remoteSha } = opts;
  const branchRef = `refs/heads/${branch}`;
  const switchBackToBranch = async (): Promise<void> => {
    await git(worktreePath, ["checkout", "-q", branch]).catch(() => undefined);
  };
  const headNow = await revParseHead(worktreePath).catch(() => null);
  const branchNow = await revParseRef(worktreePath, branchRef).catch(() => null);
  if (headNow !== expectedSha || branchNow !== expectedSha) {
    return {
      kind: "refused",
      detail:
        `the checkout at ${worktreePath} is at ${headNow ? shortSha(headNow) : "(unreadable)"} ` +
        `(branch ${branchNow ? shortSha(branchNow) : "(unreadable)"}), expected ${shortSha(expectedSha)} — ` +
        `work landed while the resync was being prepared, so the worktree was left untouched`,
    };
  }
  if (!(await isWorktreeClean(worktreePath).catch(() => false))) {
    return {
      kind: "refused",
      detail: `the checkout at ${worktreePath} has uncommitted or untracked changes, so the worktree was left untouched`,
    };
  }
  if (await untrackedConflictsWithTree(worktreePath, remoteSha)) {
    return {
      kind: "refused",
      detail:
        `the checkout at ${worktreePath} has untracked or ignored files the rewritten tree at ${shortSha(remoteSha)} would overwrite, ` +
        `so the worktree was left untouched`,
    };
  }
  try {
    await git(worktreePath, ["checkout", "-q", "--no-overwrite-ignore", remoteSha]);
  } catch (err) {
    return {
      kind: "refused",
      detail:
        `git refused to check out the rewritten head ${shortSha(remoteSha)} (${(err as Error).message}) — ` +
        `changes that landed while the resync was being prepared would be overwritten, so the checkout was left at ${shortSha(expectedSha)}`,
    };
  }
  const refusedAfterCheckout = async (detail: string): Promise<RemoteResyncOutcome> => {
    await switchBackToBranch();
    return { kind: "refused", detail: `${detail}; switching back to ${branch} preserved the late work` };
  };
  const detachedHead = await revParseHead(worktreePath).catch(() => null);
  const branchAfterCheckout = await revParseRef(worktreePath, branchRef).catch(() => null);
  const cleanAfterCheckout = await isWorktreeClean(worktreePath).catch(() => false);
  if (detachedHead !== remoteSha || branchAfterCheckout !== expectedSha || !cleanAfterCheckout) {
    return refusedAfterCheckout(
      `the checkout at ${worktreePath} changed while resyncing to ${shortSha(remoteSha)} ` +
        `(HEAD ${detachedHead ? shortSha(detachedHead) : "(unreadable)"}, branch ${branchAfterCheckout ? shortSha(branchAfterCheckout) : "(unreadable)"}, clean ${cleanAfterCheckout})`
    );
  }
  try {
    await git(worktreePath, ["update-ref", branchRef, remoteSha, expectedSha]);
  } catch (err) {
    return refusedAfterCheckout(
      `moving ${branch} from ${shortSha(expectedSha)} to ${shortSha(remoteSha)} was refused (${(err as Error).message}) — the branch moved while the resync was being prepared`
    );
  }
  await git(worktreePath, ["symbolic-ref", "HEAD", branchRef]).catch(async () => {
    await switchBackToBranch();
  });
  const headAfter = await revParseHead(worktreePath).catch(() => null);
  const branchAfter = await revParseRef(worktreePath, branchRef).catch(() => null);
  if (headAfter !== remoteSha || branchAfter !== remoteSha) {
    return {
      kind: "refused",
      detail:
        `the branch was moved to ${shortSha(remoteSha)} but the checkout at ${worktreePath} could not be verified attached at that head ` +
        `(HEAD ${headAfter ? shortSha(headAfter) : "(unreadable)"}, branch ${branchAfter ? shortSha(branchAfter) : "(unreadable)"}); no files were reset`,
    };
  }
  return { kind: "resynced" };
}

/**
 * NOT-219: fast-forward the managed clone's local `branch` ref to `sha` (the SHA a
 * developer push just published). Strictly a fast-forward — when the local ref has
 * commits the pushed SHA lacks (diverged or ahead), it is preserved untouched and
 * this returns false. Best-effort: returns false instead of throwing, so a caller
 * can safely ignore bookkeeping it cannot complete — the next repair round's fetch
 * heals a ref this missed anyway.
 *
 * NOT-1738: when a linked checkout provably holds the branch clean at the old
 * tip, it is fast-forwarded in place with the ref (see
 * {@link snapshotCleanBranchHolder}); a dirty holder is left exactly as found.
 */
export async function fastForwardLocalBranchToSha(opts: {
  repo: string;
  branch: string;
  sha: string;
  /** NOT-1738: required at every call site — only this issue's finished
   * developer checkout may be fast-forwarded in place with the ref. A caller
   * that cannot name its issue must not be able to mutate any checkout. */
  expectedIssueId: string;
}): Promise<boolean> {
  return withRepoLock(opts.repo, async () => {
    try {
      if (!(await branchExists(opts.repo, opts.branch))) {
        await git(opts.repo, ["branch", opts.branch, opts.sha]);
        return true;
      }
      const localSha = await revParseRef(opts.repo, `refs/heads/${opts.branch}`);
      if (localSha === opts.sha) {
        // Already at the target: a provably clean holder is by definition
        // consistent (verified by the merge no-op); any other holder shape
        // (genuine edits, a stale-looking index) is preserved untouched —
        // the branch tip is already correct, which is all this reports.
        const holder = await snapshotCleanBranchHolder({
          repo: opts.repo,
          branch: opts.branch,
          expectedSha: opts.sha,
          expectedIssueId: opts.expectedIssueId,
        });
        await advanceCleanBranchHolder(holder, opts.sha);
        return true;
      }
      if (!(await isAncestor(opts.repo, localSha, opts.sha))) return false;
      const holder = await snapshotCleanBranchHolder({
        repo: opts.repo,
        branch: opts.branch,
        expectedSha: localSha,
        expectedIssueId: opts.expectedIssueId,
      });
      if (holder) {
        // Single-operation advance inside the holder: branch ref, index and
        // working files move together or not at all.
        await advanceCleanBranchHolder(holder, opts.sha);
      } else {
        // Plumbing moves the ref alone; record a clean holder's exact
        // leftover first so a later release can recognise it (NOT-1882).
        await advanceBranchRefWithLeftoverRecord({
          repo: opts.repo,
          branch: opts.branch,
          previousSha: localSha,
          newSha: opts.sha,
          expectedIssueId: opts.expectedIssueId,
        });
      }
      return true;
    } catch {
      return false;
    }
  });
}

/** Max object ids per promisor fetch, so a large tree never overflows argv. */
const MATERIALIZE_BATCH = 500;

/** Object ids reachable from `sha`'s own tree that the (partial) clone lacks. Never
 * lazy-fetches: `--missing=print` lists them instead of fetching them one by one. */
async function missingTreeObjects(repo: string, sha: string): Promise<string[]> {
  const { stdout } = await git(repo, ["rev-list", "--objects", "--no-walk", "--missing=print", sha]);
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("?"))
    .map((line) => line.slice(1).trim())
    .filter((oid) => oid.length > 0);
}

export type TreeMaterialization = { ok: true; fetched: number } | { ok: false; reason: string };

/**
 * NOT-917: fetch every blob `sha`'s tree needs into the shared object store now, while
 * Dealer still has network and write access. A partial (`--filter=blob:none`) clone
 * otherwise fetches them lazily on first read — from inside the developer sandbox, where
 * networking and shared `.git` writes are denied, so the read fails and the session
 * burns a retry. A full clone has nothing missing and this is a no-op.
 */
export async function materializeTreeBlobs(
  repo: string,
  sha: string,
  timeoutMs?: number
): Promise<TreeMaterialization> {
  let missing: string[];
  try {
    missing = await missingTreeObjects(repo, sha);
  } catch (err) {
    return { ok: false, reason: `listing missing objects for ${shortSha(sha)} failed: ${(err as Error).message}` };
  }
  if (missing.length === 0) return { ok: true, fetched: 0 };
  if (!(await hasOriginRemote(repo))) {
    return { ok: false, reason: `${missing.length} object(s) of ${shortSha(sha)} are missing and the repo has no origin remote to fetch them from` };
  }
  const boundMs = clampFetchTimeoutMs(timeoutMs);
  for (let i = 0; i < missing.length; i += MATERIALIZE_BATCH) {
    const batch = missing.slice(i, i + MATERIALIZE_BATCH);
    try {
      // The same promisor fetch git runs for a lazy read, done up front and batched.
      await run(
        "git",
        [
          "-c",
          "fetch.negotiationAlgorithm=noop",
          "fetch",
          "origin",
          "--no-tags",
          "--no-write-fetch-head",
          "--recurse-submodules=no",
          "--filter=blob:none",
          ...batch,
        ],
        { cwd: repo, timeout: boundMs }
      );
    } catch (err) {
      const timedOut = (err as { killed?: boolean })?.killed === true;
      return {
        ok: false,
        reason: timedOut
          ? `fetching ${missing.length} missing object(s) of ${shortSha(sha)} timed out after ${boundMs}ms`
          : `fetching ${missing.length} missing object(s) of ${shortSha(sha)} failed: ${fetchErrorDetail(err)}`,
      };
    }
  }
  try {
    const still = await missingTreeObjects(repo, sha);
    if (still.length > 0) {
      return { ok: false, reason: `${still.length} object(s) of ${shortSha(sha)} are still missing after fetching them` };
    }
  } catch (err) {
    return { ok: false, reason: `re-checking objects of ${shortSha(sha)} failed: ${(err as Error).message}` };
  }
  return { ok: true, fetched: missing.length };
}

/**
 * NOT-917: what refreshing a reused retry branch against its configured base decided.
 * - `current`: the branch already contains the fresh base — left exactly alone.
 * - `divergent`: the branch carries commits of its own AND lacks the base — not a
 *   fast-forward, so the branch is never moved by the plan itself. The base's blobs
 *   are always materialized now (NOT-987): under `"integrate"` (a round whose own job
 *   is merging the base) the caller launches on the preserved branch so that merge
 *   works offline; under the default `"stop"` the caller attempts a noninteractive
 *   merge of `baseSha` in the owned clean retry worktree before launch and holds
 *   only when that merge genuinely conflicts.
 * - `advance`: the branch has nothing of its own beyond the base (an unmodified retry
 *   branch) and is behind it; `baseSha`'s blobs are already materialized, so the
 *   caller may fast-forward to it.
 * - `failed`: the base fetch or blob materialization failed — stop before launch.
 */
export type RetryBaseRefreshPlan =
  | { kind: "current"; baseSha: string }
  | { kind: "divergent"; baseSha: string; baseRef: string; materializedObjects: number }
  | { kind: "advance"; baseSha: string; baseRef: string; materializedObjects: number }
  | { kind: "failed"; step: "fetch_base" | "materialize"; reason: string };

/**
 * NOT-917: what a retry branch that diverged from its base means for the launch.
 * - `stop` (default, NOT-987): the coordinator merges the freshly fetched base into
 *   the owned clean retry worktree before launch; a clean merge launches from the
 *   merged HEAD, a genuine conflict aborts back to the original tip and stops before
 *   launch as a worktree conflict — branch preserved, no retry spent.
 * - `integrate`: the round itself owns integrating the base (a NOT-355 conflict-repair
 *   round, or a repair round on a published PR whose base drift NOT-354/310 base sync
 *   owns), so launch on the preserved branch with the base's blobs materialized.
 */
export type DivergentBasePolicy = "stop" | "integrate";

/** Evidence of a stale retry branch fast-forwarded to its base before launch (NOT-917). */
export type RetryBaseRefresh = {
  fromSha: string;
  toSha: string;
  baseRef: string;
  materializedObjects: number;
};

export async function planRetryBaseRefresh(opts: {
  repo: string;
  tipSha: string;
  baseBranch: string;
  timeoutMs?: number;
  divergentBase?: DivergentBasePolicy;
}): Promise<RetryBaseRefreshPlan> {
  const fresh = await fetchFreshBase(opts.repo, opts.baseBranch, opts.timeoutMs);
  if (!fresh.ok) return { kind: "failed", step: "fetch_base", reason: fresh.reason };
  if (await isAncestor(opts.repo, fresh.sha, opts.tipSha)) return { kind: "current", baseSha: fresh.sha };
  if (!(await isAncestor(opts.repo, opts.tipSha, fresh.sha))) {
    // NOT-987: materialize under both policies — `"integrate"` launches on the
    // preserved branch for its own merge, `"stop"` merges `baseSha` here before
    // launch; either way the merge must work offline in the sandbox's checkout.
    const forMerge = await materializeTreeBlobs(opts.repo, fresh.sha, opts.timeoutMs);
    if (!forMerge.ok) return { kind: "failed", step: "materialize", reason: forMerge.reason };
    return { kind: "divergent", baseSha: fresh.sha, baseRef: fresh.ref, materializedObjects: forMerge.fetched };
  }
  const materialized = await materializeTreeBlobs(opts.repo, fresh.sha, opts.timeoutMs);
  if (!materialized.ok) return { kind: "failed", step: "materialize", reason: materialized.reason };
  return { kind: "advance", baseSha: fresh.sha, baseRef: fresh.ref, materializedObjects: materialized.fetched };
}

/** Operator-facing reason for a refresh that stopped the launch (NOT-917). */
function refreshStopReason(branch: string, step: string, detail: string): string {
  return `Developer launch stopped while refreshing retry branch ${branch} (${step}): ${detail}`;
}

/** Explicit identity for the pre-launch merge commit — coordinator-managed
 * worktrees may lack user.name/email, and the merge must not depend on whatever
 * a worker happened to configure (mirrors the salvage commit above). The same
 * per-invocation `-c` overrides keep this autonomous merge independent of the
 * repository's interactive policy: a required signing key or a rejecting
 * pre-merge/commit hook must never turn a cleanly mergeable divergence into a
 * launch failure (the merge flags below repeat the intent at the command
 * level as well). Nothing here persists — the repo config is untouched. */
const RETRY_MERGE_ARGS = [
  "-c",
  "user.email=agent-dealer@localhost",
  "-c",
  "user.name=Agent Dealer",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
];

export type RetryBaseMergeAttempt =
  | { kind: "merged"; mergeSha: string }
  | { kind: "conflict"; conflictedFiles: string[]; detail: string }
  /** The merge failed for an operational reason (hook/signing policy is bypassed
   * above, so: timeout, a missing-object fetch failure, another transient Git
   * error) with NO unmerged paths, and the checkout was restored to the
   * original tip clean. Not a conflict — the caller defers via
   * `base_unavailable` so a later retry can attempt the merge again. */
  | { kind: "failed"; detail: string };

/**
 * NOT-987: merge the exact fetched `baseSha` into the owned clean retry worktree
 * before launch, noninteractively. The caller verified the checkout clean at
 * `tipSha` immediately beforehand (under the repo lock), so any state this
 * creates is ours alone: on failure the merge is aborted and the checkout is
 * restored to `tipSha` clean — the branch tip never moves on a failed merge.
 * A successful merge is verified to descend from both tips with a clean index
 * before it is reported, so a launch can never start from a half-merged tree.
 * Never throws. A failure with actual unmerged paths is a genuine `conflict`
 * for the caller to hold; a failure with none (after restoration to the clean
 * original tip) is `failed`, so the caller follows the retryable
 * `base_unavailable` path instead of creating a human conflict hold for what
 * may be a transient Git error. A failure that could not even restore the
 * clean tip stays a `conflict` — the checkout state is unknown/dirty, which
 * only a human should untangle.
 */
async function attemptRetryBaseMerge(opts: {
  worktreePath: string;
  baseSha: string;
  tipSha: string;
  timeoutMs?: number;
}): Promise<RetryBaseMergeAttempt> {
  const boundMs = clampFetchTimeoutMs(opts.timeoutMs);
  let mergeError: string | null = null;
  try {
    await git(
      opts.worktreePath,
      [
        ...RETRY_MERGE_ARGS,
        "merge",
        "--no-edit",
        "--no-verify",
        "--no-gpg-sign",
        "--no-verify-signatures",
        opts.baseSha,
      ],
      { timeout: boundMs }
    );
  } catch (err) {
    mergeError = (err as Error).message;
  }
  if (mergeError === null) {
    const head = await revParseHead(opts.worktreePath).catch(() => null);
    const clean = await isWorktreeClean(opts.worktreePath).catch(() => false);
    if (
      head !== null &&
      head !== opts.tipSha &&
      (await isAncestor(opts.worktreePath, opts.tipSha, head)) &&
      (await isAncestor(opts.worktreePath, opts.baseSha, head)) &&
      clean
    ) {
      return { kind: "merged", mergeSha: head };
    }
    mergeError = "merge reported success but HEAD did not become a clean descendant of both tips";
  }
  // Failure: name the conflicted paths before undoing the merge, then restore
  // the checkout to the original tip. `merge --abort` is the undo; when it has
  // nothing to undo (tool failure before git started), a hard reset to the tip
  // is equivalent — the checkout was verified clean at that tip before merging,
  // so the reset can only discard this attempt's own merge state.
  const conflictedFiles = await git(opts.worktreePath, ["diff", "--name-only", "--diff-filter=U"])
    .then((r) =>
      r.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    )
    .catch((): string[] | null => null);
  try {
    await git(opts.worktreePath, ["merge", "--abort"]);
  } catch {
    // No merge in progress — fall through to the reset below.
  }
  const headBeforeReset = await revParseHead(opts.worktreePath).catch(() => null);
  const cleanBeforeReset = await isWorktreeClean(opts.worktreePath).catch(() => false);
  if (headBeforeReset !== opts.tipSha || !cleanBeforeReset) {
    await git(opts.worktreePath, ["reset", "--hard", "-q", opts.tipSha]).catch(() => {});
  }
  const headAfter = await revParseHead(opts.worktreePath).catch(() => null);
  const cleanAfter = await isWorktreeClean(opts.worktreePath).catch(() => false);
  const restored = headAfter === opts.tipSha && cleanAfter;
  // Only actual unmerged paths are a genuine conflict. A nonzero merge with
  // none — a hook/signing rejection the bypassed policy somehow still caused,
  // a timeout, a missing-object fetch failure, any other transient Git error —
  // is operational: once the checkout above is restored clean, the caller
  // defers (`base_unavailable`) instead of holding for a human. When the
  // unmerged-path listing itself failed (null) we cannot prove a conflict, so
  // a restored checkout is likewise operational, not a hold. Restoration
  // failure stays a conflict either way (see the helper doc).
  const genuineConflict = conflictedFiles !== null && conflictedFiles.length > 0;
  const baseDetail =
    conflictedFiles !== null && conflictedFiles.length > 0
      ? `conflicted in ${conflictedFiles.join(", ")}`
      : conflictedFiles === null
        ? `failed (its unmerged paths could not be listed): ${mergeError}`
        : `failed without unmerged paths: ${mergeError}`;
  const detail = restored
    ? `${baseDetail} and was aborted, restoring ${shortSha(opts.tipSha)} clean`
    : `${baseDetail}; aborting it could not fully restore the checkout (HEAD ${headAfter ? shortSha(headAfter) : "unreadable"}, clean ${cleanAfter})`;
  if (genuineConflict || !restored) {
    return { kind: "conflict", conflictedFiles: conflictedFiles ?? [], detail };
  }
  return { kind: "failed", detail };
}

/**
 * NOT-917: a divergent retry branch lacks the required base and cannot be fast-forwarded
 * to it. Preserved exactly as found; the launch stops as a worktree conflict (no developer
 * retry is spent) with the commands to integrate the base outside the sandbox.
 * NOT-987: `mergeDetail` (from {@link attemptRetryBaseMerge}) records that the
 * automatic pre-launch merge was attempted and aborted back to the original tip.
 */
async function divergentRefreshConflict(opts: {
  path: string;
  branch: string;
  baseBranch: string;
  tipSha: string;
  baseSha: string;
  mergeDetail?: string;
}): Promise<Extract<DeveloperWorktreeResolution, { kind: "conflict" }>> {
  const reason = refreshStopReason(
    opts.branch,
    "divergent from base",
    opts.mergeDetail
      ? `${opts.branch} at ${shortSha(opts.tipSha)} has commits of its own and lacks origin/${opts.baseBranch} ${shortSha(opts.baseSha)}; an automatic noninteractive merge of origin/${opts.baseBranch} ${shortSha(opts.baseSha)} ${opts.mergeDetail}; the branch was preserved unchanged and the developer was not launched`
      : `${opts.branch} at ${shortSha(opts.tipSha)} has commits of its own and lacks origin/${opts.baseBranch} ${shortSha(opts.baseSha)}, so it cannot be fast-forwarded; the branch was preserved unchanged and the developer was not launched`
  );
  return {
    kind: "conflict",
    path: opts.path,
    reason,
    recoveryCommands: [
      `git -C ${opts.path} fetch origin ${opts.baseBranch}`,
      `# in a checkout of ${opts.branch}: git merge origin/${opts.baseBranch}, resolve, commit, git push origin ${opts.branch}`,
      "# then Resume",
    ],
    fingerprint: await leftoverFingerprint(opts.path, reason),
  };
}

export async function addWorktree(opts: {
  repo: string;
  path: string;
  ref: string;
  detach?: boolean;
  newBranch?: string;
}): Promise<void> {
  const args = ["worktree", "add"];
  if (opts.detach) args.push("--detach");
  if (opts.newBranch) args.push("-b", opts.newBranch);
  args.push(opts.path, opts.ref);
  await git(opts.repo, args);
}

export async function removeWorktree(opts: { repo: string; path: string; force?: boolean }): Promise<void> {
  const args = ["worktree", "remove"];
  if (opts.force) args.push("--force");
  args.push(opts.path);
  await git(opts.repo, args);
}

/**
 * NOT-280: `git status --porcelain` without the opportunistic index refresh — plain status
 * rewrites a stale-stat index, which would mutate a checkout a refusal path must leave
 * untouched (outside root, wrong branch, unknown owner).
 */
async function readOnlyStatus(worktreePath: string): Promise<string> {
  return (await git(worktreePath, ["--no-optional-locks", "status", "--porcelain"])).stdout;
}

/** True when a `git status --porcelain` line names only the coordinator-staged
 * visual-evidence directory (NOT-384) — `?? .agent-dealer-visual/` for the
 * untracked dir, or a path under it. Anything else on the line means real dirt. */
function isVisualStagingStatusLine(line: string): boolean {
  const entry = line.slice(0, 2);
  if (entry !== "??") return false;
  const shown = line.slice(3).trim().replace(/^"|"$/g, "");
  return shown === REVIEWER_VISUAL_STAGING_DIR_NAME || shown.startsWith(`${REVIEWER_VISUAL_STAGING_DIR_NAME}/`);
}

export async function isWorktreeClean(worktreePath: string): Promise<boolean> {
  const out = (await readOnlyStatus(worktreePath)).trim();
  if (!out) return true;
  return out
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .every(isVisualStagingStatusLine);
}

/** Repo-relative paths changed between `baseSha` and `headSha` (NOT-384: the
 * UI-affecting classifier's input; NOT-1251: the red-first stale-proof
 * evidence). Empty when the SHAs match.
 *
 * NOT-1251 repair: BOTH sides of a rename are listed. `diff --name-only`
 * with rename detection reports only the destination, so a caller checking
 * membership of the old path (e.g. "is the proof's listed test file
 * unchanged since the recorded head?") falsely read a renamed-away file as
 * unchanged. `--name-status -z` names both paths of an `R` (old, new) and
 * the deleted path of a `D`, so absence from the result really does mean
 * the path is identical in both trees. `-z` keeps paths containing spaces
 * or newlines intact. A copy (`C`) lists only its destination — the source
 * is unchanged by being copied. `--find-renames` pins rename detection on
 * regardless of local config, so the `R` shape never silently degrades. */
export async function listChangedFiles(opts: {
  worktreePath: string;
  baseSha: string;
  headSha: string;
}): Promise<string[]> {
  const { stdout } = await git(opts.worktreePath, [
    "diff",
    "--name-status",
    "-z",
    "--find-renames",
    opts.baseSha,
    opts.headSha,
  ]);
  const tokens = stdout.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i];
    if (!status) break;
    if (status.startsWith("R")) {
      // Rename: <status>\0<old path>\0<new path> — include BOTH sides.
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath) paths.push(oldPath);
      if (newPath) paths.push(newPath);
      i += 3;
    } else if (status.startsWith("C")) {
      // Copy: <status>\0<source path>\0<destination path> — only the
      // destination changed; the source is identical in both trees.
      const newPath = tokens[i + 2];
      if (newPath) paths.push(newPath);
      i += 3;
    } else {
      // A/M/D/T/…: <status>\0<path>
      const filePath = tokens[i + 1];
      if (filePath) paths.push(filePath);
      i += 2;
    }
  }
  return paths;
}

/** Commit message for a timeout salvage tip (NOT-145). */
export const SALVAGE_TIMEOUT_MESSAGE = "wip: timeout salvage";
/** Commit message for a crash/non-zero exit salvage tip (NOT-145). */
export const SALVAGE_CRASH_MESSAGE = "wip: crash salvage";
/** Commit message for a dead predecessor's dirt salvaged before a new attempt (NOT-280). */
export const SALVAGE_RESUME_MESSAGE = "wip: resume salvage";

export type SalvageResult =
  | { ok: true; commitSha: string; message: string }
  | { ok: false; reason: string };

const SALVAGE_MESSAGES = {
  timeout: SALVAGE_TIMEOUT_MESSAGE,
  crash: SALVAGE_CRASH_MESSAGE,
  resume: SALVAGE_RESUME_MESSAGE,
} as const;

/**
 * NOT-145: stage everything and commit a clearly marked salvage tip so a timeout/crash
 * can remove the worktree for retry without silently discarding uncommitted WIP.
 * Prefer this over leaving dirt behind — the durable checkpoint is the branch tip
 * (parent NOT-143), not a preserved dirty checkout the next attempt cannot adopt.
 */
export async function salvageDirtyWorktree(
  worktreePath: string,
  kind: keyof typeof SALVAGE_MESSAGES
): Promise<SalvageResult> {
  const message = SALVAGE_MESSAGES[kind];
  try {
    await git(worktreePath, ["add", "-A"]);
    // Explicit identity: coordinator-managed worktrees may lack user.name/email, and a
    // salvage commit must not depend on whatever the agent happened to configure.
    await git(worktreePath, [
      "-c",
      "user.email=agent-dealer@localhost",
      "-c",
      "user.name=Agent Dealer",
      "commit",
      "-q",
      "-m",
      message,
    ]);
    // Lens (NOT-145): never report ok while the tree is still dirty — residual dirt would
    // make bestEffortRemove preserve the checkout and the next retry collide on the branch.
    const clean = await isWorktreeClean(worktreePath);
    if (!clean) {
      return {
        ok: false,
        reason: "salvage commit succeeded but the worktree is still dirty",
      };
    }
    const { stdout } = await git(worktreePath, ["rev-parse", "HEAD"]);
    return { ok: true, commitSha: stdout.trim(), message };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

/** Actionable recovery lines for a preserved dirty developer checkout (NOT-137 / NOT-145). */
export function dirtyWorktreeRecoveryCommands(repo: string, worktreePath: string): string[] {
  return [
    `cd ${worktreePath}`,
    "git status",
    "git log --oneline -5",
    "git stash list",
    `git -C ${repo} worktree remove ${worktreePath}  # only after the work is saved`,
  ];
}

export async function mergeBase(opts: { repo: string; base: string; head: string }): Promise<string> {
  const { stdout } = await git(opts.repo, ["merge-base", opts.base, opts.head]);
  return stdout.trim();
}

/** Updates the local `origin/<ref>` remote-tracking branch — call before resolving a base SHA against it. */
export async function fetchRef(worktreePath: string, ref: string): Promise<void> {
  await git(worktreePath, ["fetch", "origin", ref]);
}

/** The worktree's actual local HEAD — compared against what `gh` reports to catch a stale/wrong view. */
export async function revParseHead(worktreePath: string): Promise<string> {
  const { stdout } = await git(worktreePath, ["rev-parse", "HEAD"]);
  return stdout.trim();
}

/** Resolve any ref (e.g. `origin/issue-…`) — used by publish-only retries that have no worktree. */
export async function revParseRef(repo: string, ref: string): Promise<string> {
  const { stdout } = await git(repo, ["rev-parse", ref]);
  return stdout.trim();
}

export async function pruneWorktrees(repo: string): Promise<void> {
  await git(repo, ["worktree", "prune"]);
}

/** Whether a local branch already exists — a retry must reuse it, never re-create with -b. */
export async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

export { withRepoLock };

/**
 * Legacy layout: worktrees under `<repo>/.agent-dealer-worktrees/` (pre-NOT-149).
 * New managed checkouts use `roleWorktreePathForResolution` from managed-repo.ts;
 * callers that still pass a local repo path keep this helper for recovery.
 */
export function worktreesRoot(repo: string): string {
  return path.join(repo, WORKTREES_DIR_NAME);
}

export function roleWorktreePath(repo: string, sessionId: string, role: WorkerSessionRole): string {
  return path.join(worktreesRoot(repo), `${sessionId}-${role}`);
}

function ensureParentDir(worktreePath: string): void {
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
}

/** @deprecated use ensureParentDir — kept so any stray call sites compile during migration. */
function ensureWorktreesRoot(repo: string): void {
  fs.mkdirSync(worktreesRoot(repo), { recursive: true });
}

export interface RoleWorktree {
  path: string;
  role: WorkerSessionRole;
  ref: string;
  detached: boolean;
}

/** RFC 2606 reserved TLD — guaranteed never to resolve. */
const BLOCKED_PUSH_URL = "https://push-blocked.invalid/policy-denied.git";

/**
 * Redirects `remote.origin.pushurl` for one worktree, scoped to that worktree only
 * (requires `extensions.worktreeConfig`). This is HYGIENE, not a security boundary: a
 * review round proved it bypassable by the very process it would restrict — `git push
 * <remote-url>` skips the named remote entirely, and a worker with ordinary write access
 * to its own worktree can simply `git config --worktree --unset-all
 * remote.origin.pushurl` before pushing. Applied unconditionally to reviewer worktrees
 * (which have no write/Bash grant to begin with — see `args.ts` — so this never needs to
 * hold on its own) to make an accidental `git push` from a read-only session fail
 * immediately instead of silently succeeding. There is no `push`-capability parameter
 * here: see `profile-snapshot.ts`'s `PermissionPolicy` doc comment for why `push` is not
 * modeled as a profile-tunable capability at all.
 */
async function blockPush(repo: string, worktreePath: string): Promise<void> {
  await git(repo, ["config", "extensions.worktreeConfig", "true"]);
  await git(worktreePath, ["config", "--worktree", "remote.origin.pushurl", BLOCKED_PUSH_URL]);
}

/**
 * Create the checkout for one worker session. Developer = branch checkout the session
 * can commit/push; reviewer = detached HEAD at the exact SHA it must not mutate (and is
 * additionally push-blocked as hygiene — see `blockPush`). Serialized per repo.
 *
 * `newBranch` creates a fresh branch off `ref` (round 1 of a developer session, where the
 * issue has no branch yet) instead of checking out an existing one (repair rounds 2+).
 */
export async function createRoleWorktree(opts: {
  repo: string;
  role: WorkerSessionRole;
  sessionId: string;
  /** Existing branch name or exact SHA to check out, or the base ref when `newBranch` is set. */
  ref: string;
  /** Developer round 1 only: create this branch off `ref` instead of checking it out. */
  newBranch?: string;
  /**
   * Explicit worktree path (NOT-149 managed layout). When omitted, falls back to the
   * legacy `<repo>/.agent-dealer-worktrees/<sessionId>-<role>` layout for recovery.
   */
  worktreePath?: string;
}): Promise<RoleWorktree> {
  const detached = opts.role === "reviewer";
  const worktreePath =
    opts.worktreePath ?? roleWorktreePath(opts.repo, opts.sessionId, opts.role);
  await withRepoLock(opts.repo, async () => {
    await pruneWorktrees(opts.repo);
    ensureParentDir(worktreePath);
    await addWorktree({
      repo: opts.repo,
      path: worktreePath,
      ref: opts.ref,
      detach: detached,
      newBranch: opts.newBranch,
    });
    if (detached) await blockPush(opts.repo, worktreePath);
  });
  return { path: tryRealpath(worktreePath), role: opts.role, ref: opts.newBranch ?? opts.ref, detached };
}

/**
 * Divergence facts gathered after a non-fast-forward (or equivalent) push rejection
 * (NOT-137). Attached so a `unpushed_commit` escalation is actionable — raw git stderr
 * alone repeats a misleading `git pull` hint for rewritten/diverged histories.
 */
export type PushRejectionFacts = {
  localSha: string;
  remoteSha: string;
  /** Commits reachable from local but not remote (`A...B` left count). */
  ahead: number;
  /** Commits reachable from remote but not local (`A...B` right count). */
  behind: number;
  /** `diverged` when both sides have unique commits; `behind` when only remote does. */
  relationship: "diverged" | "behind";
  /** Human-readable diagnosis — never git's `use 'git pull'` hint for diverged. */
  summary: string;
  recoveryCommands: string[];
};

export type PushResult =
  | { ok: true; leasePush?: { oldSha: string; newSha: string } }
  | {
      ok: false;
      reason: string;
      rejected: boolean;
      facts?: PushRejectionFacts;
      /** A pre-push/pre-receive hook deterministically refused the push: never
       * divergence, never an infra retry — `hookReason` is the redacted line. */
      hookRefused?: boolean;
      hookReason?: string;
    };

const PUSH_REJECTION_PATTERNS = /rejected|non-fast-forward|fetch first|stale info/i;

/**
 * A pre-push hook refusal is deterministic: retrying it as infrastructure
 * burns the attempt budget on a verdict that will not change, and the push
 * never reached the transport, so divergence facts are meaningless. Thrown
 * by `publishRunnerBasePin` (instead of its fixed failure message) and
 * recognised by the developer effect, which parks it as a human action
 * naming the redacted hook line.
 */
export class PushHookRefusedError extends Error {
  readonly code = "push_hook_refused" as const;
  readonly hookReason: string;
  constructor(hookReason: string) {
    super(`push_hook_refused: ${hookReason}`);
    this.name = "PushHookRefusedError";
    this.hookReason = hookReason;
  }
}

export function isPushHookRefusedError(err: unknown): err is PushHookRefusedError {
  return err instanceof PushHookRefusedError;
}

/** Lines that name a hook as the refusing party (client or server side). */
const PUSH_HOOK_MARKER =
  /pre-push hook|pre-receive hook|hook (?:declined|refused|rejected|failed)|push-guard|gitleaks|secret detected/i;

/** Transport/refusal failures that are never hook output (unless a hook marker also appears). */
const PUSH_TRANSPORT_FAILURE =
  /cannot lock ref|stale info|fetch first|non-fast-forward|\[rejected\]|rpc failed|unable to access|could not resolve host|connection (?:refused|reset|timed out)|network is unreachable|timed out/i;

/** git's own push chatter, never hook output. */
const PUSH_BOILERPLATE = [
  /^error: failed to push some refs\b/i,
  /^hint:/i,
  /^To \S+$/,
  /^(?:\*|!|>|<|\+|=|-)\s*\[/,
  /^[0-9a-f]{7,40}(?:\.\.\.?[0-9a-f]{7,40})?\s+\S+\s+->\s+\S+$/,
  /^fatal:/i,
  /^error: (?:src refspec|failed to (?:push|connect|fetch)|unexpected disconnect|remote end hung)/i,
  /^(?:Counting|Writing|Compressing) objects/i,
  /^Total \d+/,
];

function redactPushHookLine(line: string): string {
  let out = scrubBoundGithubCredential(line);
  out = redactGithubSecrets(out, []);
  out = out.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]");
  out = out.replace(/\b(password|passwd|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, "$1=[REDACTED]");
  return out.slice(0, 300);
}

/**
 * Extract the redacted pre-push hook line(s) from a failed push's stderr.
 * Returns null when nothing hook-shaped is present. Unmarked lines (a hook
 * that prints no recognisable marker) only count when `strictlyAhead` is
 * set — the caller has proven local is a strict fast-forward of the remote,
 * so a local refusal with no transport failure is the hook. Transport
 * failures are never reported as hook refusals without an explicit marker.
 */
export function extractPushHookRefusal(
  message: string,
  opts?: { strictlyAhead?: boolean }
): string | null {
  const scrubbed = scrubBoundGithubCredential(message);
  // Our `git()` wrapper glues the first stderr line onto `git push … failed: `.
  const text = scrubbed.replace(/^git .*? failed: /, "");
  const lines: string[] = [];
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const candidate = trimmed.replace(/^remote:\s*/, "");
    if (!PUSH_HOOK_MARKER.test(candidate)) {
      if (PUSH_BOILERPLATE.some((re) => re.test(candidate))) continue;
      // Generic `remote:` chatter without a hook marker is server progress, not a verdict.
      if (candidate !== trimmed) continue;
    }
    lines.push(redactPushHookLine(candidate));
  }
  if (lines.length === 0) return null;
  const firstExplicit = lines.findIndex((l) => PUSH_HOOK_MARKER.test(l));
  if (firstExplicit >= 0) {
    // The explicit verdict leads: earlier diagnostics (e.g. object-read errors
    // from the hook's own git walk) must not crowd it out of the line limit.
    // Lines after the verdict (file:line, rule detail) are kept after it.
    return lines.slice(firstExplicit, firstExplicit + 3).join(" ");
  }
  if (!opts?.strictlyAhead) return null;
  if (PUSH_TRANSPORT_FAILURE.test(scrubbed)) return null;
  return lines.slice(0, 3).join(" ");
}

function hookRefusedResult(hookReason: string): Extract<PushResult, { ok: false }> {
  return {
    ok: false,
    reason: `Pre-push hook refused the push: ${hookReason}`,
    rejected: false,
    hookRefused: true,
    hookReason,
  };
}

function shortSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

/**
 * After a rejected push, fetch the remote tip and classify local vs origin/<branch>.
 * Best-effort: returns null when the remote tip cannot be resolved (facts stay out of
 * the escalation rather than inventing them).
 */
async function gatherPushRejectionFacts(opts: {
  cwd: string;
  branch: string;
  /** Local tip to compare — `HEAD` in a worktree, or `refs/heads/<branch>` for pushBranchRef. */
  localRef: string;
}): Promise<PushRejectionFacts | null> {
  try {
    // Refresh origin/<branch> so left/right counts reflect the tip that rejected us, not a
    // stale remote-tracking ref left over from an earlier fetch.
    await fetchRef(opts.cwd, opts.branch).catch(() => {});
    const remoteRef = `origin/${opts.branch}`;
    if (!(await refExists(opts.cwd, remoteRef))) return null;

    const localSha = await revParseRef(opts.cwd, opts.localRef);
    const remoteSha = await revParseRef(opts.cwd, remoteRef);
    const { stdout } = await git(opts.cwd, [
      "rev-list",
      "--left-right",
      "--count",
      `${localSha}...${remoteSha}`,
    ]);
    const parts = stdout.trim().split(/\s+/);
    const ahead = Number(parts[0]);
    const behind = Number(parts[1]);
    if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return null;

    // A non-fast-forward rejection always means remote has commits we lack (behind > 0).
    // When we also have unique commits, histories diverged — git's pull hint is wrong.
    const relationship: "diverged" | "behind" = ahead > 0 && behind > 0 ? "diverged" : "behind";

    const localShort = shortSha(localSha);
    const remoteShort = shortSha(remoteSha);

    let summary: string;
    let recoveryCommands: string[];
    if (relationship === "diverged") {
      summary =
        `local and origin/${opts.branch} have diverged: local ${localShort} is ${ahead} commit(s) ahead, ` +
        `remote ${remoteShort} is ${behind} commit(s) ahead. ` +
        `Do not git pull — that integrates the wrong history for a rewritten branch.`;
      recoveryCommands = [
        `# Confirm the remote tip is still ${remoteShort}, then publish local with a lease pin:`,
        `git push --force-with-lease=refs/heads/${opts.branch}:${remoteSha} origin ${localSha}:refs/heads/${opts.branch}`,
      ];
    } else {
      summary =
        `local ${localShort} is behind origin/${opts.branch} at ${remoteShort} ` +
        `(remote is ${behind} commit(s) ahead; local is ${ahead} commit(s) ahead).`;
      recoveryCommands = [
        `git fetch origin ${opts.branch}`,
        `git rebase origin/${opts.branch}`,
        `git push origin HEAD:refs/heads/${opts.branch}`,
      ];
    }

    return {
      localSha,
      remoteSha,
      ahead,
      behind,
      relationship,
      summary,
      recoveryCommands,
    };
  } catch {
    return null;
  }
}

/**
 * NOT-220: whether a rejected diverged push is provably safe to recover with a
 * lease-pinned force push. Returns the remote SHA to pin the lease to, or null
 * when today's `unpushed_commit` escalation must stand. ALL must hold:
 *
 * 1. The fetched remote tip is exactly the last head Dealer verified/pushed
 *    (`lastKnownHeadSha`) — anyone else having pushed since rules recovery out.
 * 2. Every remote-only commit has a patch-equivalent local counterpart:
 *    `git cherry <local> <remote>` lists the remote-only non-merge commits, one
 *    line each, `-` when an equivalent patch exists locally. (Note the argument
 *    order: head must be the remote so the lines enumerate remote-only commits.)
 * 3. The output is non-empty AND the remote-only range holds no merge commits —
 *    `git cherry` never lists merges, so a pure-merge range would otherwise be
 *    vacuously "all equivalent" with nothing actually proven.
 */
async function leasePushExpectedRemoteSha(opts: {
  cwd: string;
  localSha: string;
  remoteSha: string;
  lastKnownHeadSha: string | null | undefined;
}): Promise<string | null> {
  try {
    if (!opts.lastKnownHeadSha || opts.remoteSha !== opts.lastKnownHeadSha) return null;
    const { stdout } = await git(opts.cwd, ["cherry", opts.localSha, opts.remoteSha]);
    const lines = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) return null;
    if (!lines.every((l) => l.startsWith("-"))) return null;
    const { stdout: merges } = await git(opts.cwd, [
      "rev-list",
      "--merges",
      `${opts.localSha}..${opts.remoteSha}`,
    ]);
    if (merges.trim().length > 0) return null;
    return opts.remoteSha;
  } catch {
    return null;
  }
}

/**
 * NOT-220: the single lease-pinned retry. Pins the lease to the fetched remote
 * SHA — a race where origin moves between fetch and push makes this fail instead
 * of overwriting anyone's work. Same `-u` upstream tracking as the plain push.
 */
export async function pushWithLease(opts: {
  cwd: string;
  branch: string;
  localRef: string;
  expectedRemoteSha: string;
}): Promise<{ ok: true; newSha: string } | { ok: false; reason: string }> {
  try {
    await git(opts.cwd, [
      "push",
      "-u",
      "origin",
      `--force-with-lease=refs/heads/${opts.branch}:${opts.expectedRemoteSha}`,
      `${opts.localRef}:refs/heads/${opts.branch}`,
    ]);
    return { ok: true, newSha: await revParseRef(opts.cwd, opts.localRef) };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

async function pushFailureResult(
  cwd: string,
  branch: string,
  localRef: string,
  message: string,
  lastKnownHeadSha?: string | null
): Promise<PushResult> {
  // A hook refusal never reached the transport: surface its redacted line
  // verbatim instead of classifying the (unchanged) remote as divergence.
  const explicitHook = extractPushHookRefusal(message);
  if (explicitHook) return hookRefusedResult(explicitHook);
  const rejected = PUSH_REJECTION_PATTERNS.test(message);
  if (!rejected) {
    // Not a transport rejection either — but a strictly-ahead local branch
    // whose push failed locally is a hook refusal even when the hook prints
    // no recognisable marker. Prove the fast-forward before claiming that.
    const facts = await gatherPushRejectionFacts({ cwd, branch, localRef }).catch(() => null);
    if (facts && facts.ahead > 0 && facts.behind === 0) {
      const hook = extractPushHookRefusal(message, { strictlyAhead: true });
      if (hook) return hookRefusedResult(hook);
    }
    return { ok: false, reason: message, rejected: false };
  }
  const facts = await gatherPushRejectionFacts({ cwd, branch, localRef });
  if (!facts) return { ok: false, reason: message, rejected: true };
  if (facts.ahead > 0 && facts.behind === 0) {
    // A strict fast-forward cannot be a divergence rejection ("behind" with
    // 0 behind): the refusal happened before the transport — the hook.
    const hook = extractPushHookRefusal(message, { strictlyAhead: true });
    if (hook) return hookRefusedResult(hook);
    return { ok: false, reason: message, rejected: true };
  }
  // NOT-220: a divergence Dealer can prove safe to resolve (remote tip is the
  // last verified head, every remote-only commit patch-equivalent locally) is
  // retried once with the lease pin — no human action needed.
  if (facts.relationship === "diverged") {
    const pin = await leasePushExpectedRemoteSha({
      cwd,
      localSha: facts.localSha,
      remoteSha: facts.remoteSha,
      lastKnownHeadSha,
    });
    if (pin !== null) {
      const retried = await pushWithLease({ cwd, branch, localRef, expectedRemoteSha: pin });
      if (retried.ok) return { ok: true, leasePush: { oldSha: pin, newSha: retried.newSha } };
      // The lease lost its race (or the retry failed another way): re-gather so
      // the escalation names the tip that actually beat us, not the stale one.
      const fresh = await gatherPushRejectionFacts({ cwd, branch, localRef });
      if (fresh) return { ok: false, reason: fresh.summary, rejected: true, facts: fresh };
    }
  }
  // Prefer the classified summary over raw git stderr so the escalation never carries
  // git's misleading `use 'git pull'` hint for a diverged branch (NOT-137).
  return { ok: false, reason: facts.summary, rejected: true, facts };
}

/**
 * The coordinator — never the developer worker — pushes the branch, after the worker's
 * session has already ended (design §"Role permissions": the credentialed push effect
 * never runs inside the worker's own process; see profile-snapshot.ts's PermissionPolicy
 * doc comment for why this could never be an enforceable worker-side policy toggle).
 * Distinguishes a clean rejection (remote diverged — `unpushed_commit`, a policy_escalation
 * a human resolves) from an unexpected tooling failure (`adapter_failure`).
 */
export async function pushBranch(opts: {
  worktreePath: string;
  branch: string;
  /** NOT-220: the last head Dealer verified/pushed — enables the proven-equivalent lease retry. */
  lastKnownHeadSha?: string | null;
}): Promise<PushResult> {
  try {
    await git(opts.worktreePath, ["push", "-u", "origin", `HEAD:refs/heads/${opts.branch}`]);
    return { ok: true };
  } catch (err) {
    return pushFailureResult(
      opts.worktreePath,
      opts.branch,
      "HEAD",
      (err as Error).message,
      opts.lastKnownHeadSha
    );
  }
}

/**
 * Push an existing local branch by ref, from the repo itself rather than a checkout. The
 * republish path (NOT-129) recovers commits a dead attempt left on the branch, and by then
 * there is no worktree whose HEAD `pushBranch` could use — the branch ref in the shared repo
 * is the only durable handle on that work.
 */
export async function pushBranchRef(opts: {
  repo: string;
  branch: string;
  /** NOT-220: the last head Dealer verified/pushed — enables the proven-equivalent lease retry. */
  lastKnownHeadSha?: string | null;
}): Promise<PushResult> {
  try {
    await git(opts.repo, ["push", "-u", "origin", `refs/heads/${opts.branch}:refs/heads/${opts.branch}`]);
    return { ok: true };
  } catch (err) {
    return pushFailureResult(
      opts.repo,
      opts.branch,
      `refs/heads/${opts.branch}`,
      (err as Error).message,
      opts.lastKnownHeadSha
    );
  }
}

/**
 * NOT-221: publish already-finished commits over a diverged remote with a lease pinned
 * to the exact remote tip the operator reviewed (`remoteSha`, stored in the
 * push_with_lease action's evidence). The explicit `<localSha>:refs/heads/<branch>`
 * refspec pushes the recorded local tip even when the checkout's HEAD has since moved
 * (or the push runs from the repo rather than the preserved worktree).
 *
 * When origin no longer matches the pin the push fails and nothing is published — the
 * caller leaves the action open and shows the freshly observed tip instead.
 */
/**
 * NOT-1303: export one exact commit to a (temporary) ref on origin —
 * `git push origin <sha>:<ref>` — so a disposable checkout elsewhere can
 * fetch a SHA the coordinator has not pushed to its real branch yet.
 * Verification runs before the real-branch push, and its pinned tip may
 * be a freshly committed/salvaged local commit (or the attempt ref may
 * already have been cleaned up); without this export the pinned SHA is
 * simply unavailable to the verification job. The ref is disposable
 * per-attempt, so the push forces to land the pin exactly.
 */
export async function pushCommitToRef(opts: {
  cwd: string;
  sha: string;
  ref: string;
}): Promise<{ ok: true } | { ok: false; reason: string; hookRefused?: boolean; hookReason?: string }> {
  const sha = opts.sha.trim().toLowerCase();
  const ref = opts.ref.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) return { ok: false, reason: `invalid SHA: ${opts.sha}` };
  if (!ref.startsWith("refs/heads/")) return { ok: false, reason: `invalid ref: ${opts.ref}` };
  try {
    await git(opts.cwd, ["push", "--force", "origin", `${sha}:${ref}`]);
    return { ok: true };
  } catch (err) {
    const reason = (err as Error).message;
    const hookReason = extractPushHookRefusal(reason, { strictlyAhead: true });
    if (hookReason) {
      return { ok: false, reason: `Pre-push hook refused the push: ${hookReason}`, hookRefused: true, hookReason };
    }
    return { ok: false, reason };
  }
}

export async function pushLeaseToSha(opts: {
  cwd: string;
  branch: string;
  localSha: string;
  remoteSha: string;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await git(opts.cwd, [
      "push",
      `--force-with-lease=refs/heads/${opts.branch}:${opts.remoteSha}`,
      "origin",
      `${opts.localSha}:refs/heads/${opts.branch}`,
    ]);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
}

/**
 * NOT-221: read origin's live tip for a branch without touching local refs — shown on
 * the still-open action after a lease push fails, so the operator sees what moved.
 * Null when the branch cannot be resolved remotely (deleted, renamed, unreachable, or
 * — when `timeoutMs` is given — the read stalled past that bound).
 */
export async function readRemoteTip(opts: { cwd: string; branch: string; timeoutMs?: number }): Promise<string | null> {
  try {
    const { stdout } = await git(opts.cwd, ["ls-remote", "origin", `refs/heads/${opts.branch}`], { timeout: opts.timeoutMs });
    const sha = stdout.trim().split(/\s+/)[0];
    return sha && /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/** Commits on HEAD not on `baseRef` — zero means the developer produced nothing to push/PR. */
export async function commitsAhead(opts: { worktreePath: string; baseRef: string }): Promise<number> {
  const { stdout } = await git(opts.worktreePath, ["rev-list", "--count", `${opts.baseRef}..HEAD`]);
  return Number(stdout.trim());
}

/**
 * NOT-355: what merging `baseRef` into `headRef` would do, without touching the
 * working tree or any ref. `skipped` is only ever an installed git without
 * `merge-tree --write-tree` (callers fail open on that alone); `error` is any other
 * failure — the probe established nothing, so callers must not publish on it.
 */
export type BaseConflictProbe =
  | { state: "clean" }
  | { state: "conflict"; files: string[] }
  | { state: "skipped"; reason: string }
  | { state: "error"; reason: string };

/** The probe's `git` shell-out, as a seam: rejects with `{ code, stdout, stderr }`
 * on a nonzero exit, like `promisify(execFile)`. Tests inject a fake old git. */
export type ProbeGitExec = (args: string[], opts: { cwd: string }) => Promise<{ stdout: string; stderr: string }>;

const defaultProbeGitExec: ProbeGitExec = (args, opts) => run("git", args, { cwd: opts.cwd });

/** git < 2.38 rejects `--write-tree` with exit 129 and the old usage dump. */
const MERGE_TREE_UNSUPPORTED = /unknown option|usage: git merge-tree/i;

/**
 * NOT-355: `git merge-tree --write-tree --name-only --no-messages <baseRef> <headRef>`
 * — a pure in-object-store merge. Exit 0 is clean; exit 1 is a conflict whose stdout
 * is the (partial) tree OID followed by one conflicted path per line. Never a merge
 * commit, never a rebase, never a working-tree change.
 */
export async function probeBaseConflict(opts: {
  /** Worktree (with `headRef` HEAD) or the repo itself (with `headRef` a branch). */
  worktreePath: string;
  baseRef: string;
  headRef?: string;
  exec?: ProbeGitExec;
}): Promise<BaseConflictProbe> {
  const exec = opts.exec ?? defaultProbeGitExec;
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", opts.baseRef, opts.headRef ?? "HEAD"];
  try {
    await exec(args, { cwd: opts.worktreePath });
    return { state: "clean" };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: string };
    const stdout = typeof e.stdout === "string" ? e.stdout : "";
    const stderr = typeof e.stderr === "string" ? e.stderr : "";
    if (e.code === 1) {
      const files = [
        ...new Set(
          stdout
            .split("\n")
            .slice(1)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
        ),
      ];
      if (files.length > 0) return { state: "conflict", files };
      return {
        state: "error",
        reason: `git merge-tree exited 1 without naming a conflicted path${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
      };
    }
    if (e.code === 129 && MERGE_TREE_UNSUPPORTED.test(stderr)) {
      return { state: "skipped", reason: "git merge-tree --write-tree is not supported by the installed git" };
    }
    return { state: "error", reason: `git merge-tree failed: ${stderr.trim() || e.message || String(err)}` };
  }
}

/** Line-start conflict-marker shape `git diff --check` reports (7 chars). */
export const CONFLICT_MARKER_GREP_PATTERN =
  "^(<<<<<<<( .*)?|>>>>>>>( .*)?|\\|\\|\\|\\|\\|\\|\\|( .*)?|=======)$";

/**
 * NOT-1384: the files still carrying unresolved conflict markers in `headSha`,
 * over the change `baseSha..headSha` — `git diff --check` findings plus a
 * content scan of every changed file at the head. When `baseSha` is itself a
 * merge commit, the change that merge introduced is scanned too, so a worker
 * head that simply never touched a still-marked file still rejects. Throws on
 * a git failure — callers fail closed (reject the publish) rather than
 * publishing unverified.
 */
export async function findUnresolvedConflictMarkers(opts: {
  repo: string;
  baseSha: string;
  headSha: string;
  timeoutMs?: number;
}): Promise<string[]> {
  const timeout = clampFetchTimeoutMs(opts.timeoutMs);
  const baseSha = opts.baseSha.toLowerCase();
  const headSha = opts.headSha.toLowerCase();
  const ranges: Array<{ from: string }> = [{ from: baseSha }];
  const { stdout: parentsOut } = await run("git", ["rev-list", "--parents", "-n", "1", baseSha], {
    cwd: opts.repo,
    timeout,
  });
  const parents = parentsOut.trim().split(/\s+/).filter(Boolean);
  if (parents.length >= 3) ranges.push({ from: parents[1]! });

  const changed = new Set<string>();
  const findings = new Set<string>();
  for (const { from } of ranges) {
    const { stdout } = await run("git", ["diff", "--name-only", "-z", from, headSha], {
      cwd: opts.repo,
      timeout,
    });
    for (const file of stdout.split("\0")) if (file) changed.add(file);
    try {
      const { stdout: checkOut } = await run("git", ["diff", "--check", from, headSha], {
        cwd: opts.repo,
        timeout,
      });
      collectDiffCheckMarkers(checkOut, findings);
    } catch (err) {
      const e = err as { stdout?: unknown };
      if (typeof e.stdout === "string" && e.stdout) collectDiffCheckMarkers(e.stdout, findings);
      else throw err;
    }
  }
  if (changed.size > 0) {
    const files = [...changed];
    const { stdout: presentOut } = await run(
      "git",
      ["ls-tree", "-r", "--name-only", "-z", headSha, "--", ...files],
      { cwd: opts.repo, timeout }
    );
    const present = presentOut.split("\0").filter(Boolean);
    if (present.length > 0) {
      try {
        const { stdout } = await run(
          "git",
          ["grep", "-I", "-l", "-z", "-E", CONFLICT_MARKER_GREP_PATTERN, headSha, "--", ...present],
          { cwd: opts.repo, timeout }
        );
        for (const file of stdout.split("\0")) if (file) findings.add(file);
      } catch (err) {
        const e = err as { code?: unknown };
        if (e.code !== 1) throw err; // grep exit 1 = no matches
      }
    }
  }
  return [...findings].sort();
}

function collectDiffCheckMarkers(output: string, into: Set<string>): void {
  for (const line of output.split("\n")) {
    const m = /^(.+?):\d+: leftover conflict marker/.exec(line);
    if (m) into.add(m[1]!);
  }
}

/** `commitsAhead` between two arbitrary refs — no worktree, no HEAD (see `pushBranchRef`). */
export async function countCommitsBetween(opts: {
  repo: string;
  base: string;
  head: string;
}): Promise<number> {
  const { stdout } = await git(opts.repo, ["rev-list", "--count", `${opts.base}..${opts.head}`]);
  return Number(stdout.trim());
}

/** Whether any ref (SHA, `origin/<branch>`, branch name) resolves to a commit in this repo. */
export async function refExists(repo: string, ref: string): Promise<boolean> {
  try {
    await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** Constant-size checkout evidence for the Runner reviewer. */
export async function diffShortstat(opts: { worktreePath: string; baseSha: string; headSha: string }): Promise<string> {
  const { stdout } = await git(opts.worktreePath, ["diff", "--shortstat", opts.baseSha, opts.headSha]);
  return stdout.trim();
}

/**
 * NOT-1301: a disposable-workspace worker never writes the real issue branch or
 * a PR. It exports exactly one descendant commit to the fenced temporary ref
 * `refs/heads/runner/<issue>/<attempt>` on its per-run bare remote (NOT-1291),
 * and the coordinator — the only publisher — fetches, verifies and advances
 * the real branch locally. The `<attempt>` segment is the fence: an import
 * whose ref was minted for any other attempt is a stale-fence rejection,
 * however valid its history looks. No remote access is enabled by default;
 * the fetch/push here run against whatever `origin` the managed checkout (or
 * the disposable workspace) was already configured with — a local bare remote
 * in tests and offline setups.
 */
export const RUNNER_ATTEMPT_REF_PREFIX = "refs/heads/runner/";

/** Local scratch ref an import lands in before verification — never published. */
const RUNNER_IMPORT_REF_PREFIX = "refs/dealer/runner-import/";

const RUNNER_ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FULL_SHA = /^[0-9a-f]{40}$/i;

/** Whether one `<issue>`/`<attempt>` segment is safe to embed in a ref: a
 * single allow-listed segment (no `/`, traversal, or ref punctuation), so a
 * validated id can never escape the `runner/` namespace or forge another ref. */
export function isValidRunnerAttemptSegment(id: string): boolean {
  return (
    id.length >= 1 &&
    id.length <= 128 &&
    RUNNER_ID_SEGMENT.test(id) &&
    !id.includes("..") &&
    !id.endsWith(".") &&
    !id.endsWith(".lock")
  );
}

/** Whether `branch` is a plain issue branch the coordinator may publish:
 * the complete `refs/heads/<branch>` must satisfy Git ref-format rules
 * (`git check-ref-format`), slashes included — Dealer branches such as
 * `dealer/not-405` are legitimate — and it must never enter the reserved
 * `runner/` namespace. A leading `-` stays rejected so a claimed branch can
 * never be read as a git option. */
export function isValidRealBranch(branch: string): boolean {
  if (!branch || branch.startsWith("-") || branch === "runner" || branch.startsWith("runner/")) return false;
  if (branch.startsWith("/") || branch.endsWith("/") || branch.endsWith(".")) return false;
  if (branch.includes("..") || branch.includes("//") || branch.includes("@{")) return false;
  if (/[\x00-\x20\x7f~^:?*\[\\]/.test(branch)) return false;
  return !branch
    .split("/")
    .some((component) => !component || component.startsWith(".") || component.endsWith(".lock"));
}

function assertRunnerSegment(id: string, kind: "issue" | "attempt"): void {
  if (!isValidRunnerAttemptSegment(id)) {
    throw new Error(`invalid runner ${kind} id ${JSON.stringify(id)}: expected a single ref-safe segment`);
  }
}

/** The fenced temporary ref for one attempt. Throws on an unvalidated id. */
export function runnerAttemptRef(issueId: string, attemptId: string): string {
  assertRunnerSegment(issueId, "issue");
  assertRunnerSegment(attemptId, "attempt");
  return `${RUNNER_ATTEMPT_REF_PREFIX}${issueId}/${attemptId}`;
}

/** Parse a claimed temporary ref back to its ids, or null when it is not exactly
 * `refs/heads/runner/<issue>/<attempt>` with validated segments. */
export function parseRunnerAttemptRef(
  ref: string
): { issueId: string; attemptId: string } | null {
  if (!ref.startsWith(RUNNER_ATTEMPT_REF_PREFIX)) return null;
  const parts = ref.slice(RUNNER_ATTEMPT_REF_PREFIX.length).split("/");
  if (parts.length !== 2) return null;
  const [issueId, attemptId] = parts;
  if (!isValidRunnerAttemptSegment(issueId) || !isValidRunnerAttemptSegment(attemptId)) return null;
  return { issueId, attemptId };
}

/**
 * NOT-1301: the exact worker-side export for a disposable workspace. The
 * worker's only write is `HEAD` → the temporary ref on its per-run remote;
 * the returned SHA (`git rev-parse HEAD`) is what the coordinator expects
 * back. Real-branch and PR writes stay with the coordinator.
 */
export function runnerAttemptExportInstructions(opts: {
  issueId: string;
  attemptId: string;
  remote?: string;
}): { ref: string; remote: string; commands: string[] } {
  const ref = runnerAttemptRef(opts.issueId, opts.attemptId);
  const remote = opts.remote ?? "origin";
  return {
    ref,
    remote,
    commands: [
      `git push ${remote} HEAD:${ref}`,
      "git rev-parse HEAD",
    ],
  };
}

export type RunnerAttemptRejectCode =
  | "invalid_id"
  | "stale_fence"
  | "head_mismatch"
  | "wrong_base"
  | "conflict_markers"
  | "fetch_failed"
  | "publish_failed";

/** Diagnostic metadata carried by every rejected import — enough to inspect
 * the preserved temporary ref without re-reading the remote. */
export type RunnerAttemptDiagnostics = {
  ref: string | null;
  issueId: string;
  attemptId: string;
  expectedBaseSha: string;
  expectedHeadSha: string | null;
  observedSha: string | null;
};

export type RunnerAttemptImportResult =
  | { ok: true; sha: string; ref: string; realBranch: string; previousRealBranchSha: string | null }
  | { ok: false; code: RunnerAttemptRejectCode; reason: string; diagnostics: RunnerAttemptDiagnostics };

function runnerReject(opts: {
  code: RunnerAttemptRejectCode;
  reason: string;
  ref: string | null;
  issueId: string;
  attemptId: string;
  expectedBaseSha: string;
  expectedHeadSha: string | null;
  observedSha: string | null;
}): RunnerAttemptImportResult {
  return {
    ok: false,
    code: opts.code,
    reason: opts.reason,
    diagnostics: {
      ref: opts.ref,
      issueId: opts.issueId,
      attemptId: opts.attemptId,
      expectedBaseSha: opts.expectedBaseSha,
      expectedHeadSha: opts.expectedHeadSha,
      observedSha: opts.observedSha,
    },
  };
}

/** Result of reading a remote ref's tip without touching local refs
 * (`ls-remote`). Absent and failed inspections stay distinct: an auth,
 * network or timeout failure must never read as "the ref is already gone". */
type RemoteRefTip =
  | { status: "present"; sha: string }
  | { status: "absent" }
  | { status: "error"; reason: string };

async function readRemoteRefTip(
  repo: string,
  remote: string,
  ref: string,
  timeoutMs?: number
): Promise<RemoteRefTip> {
  const boundMs = clampFetchTimeoutMs(timeoutMs);
  try {
    const { stdout } = await run("git", ["ls-remote", remote, ref], {
      cwd: repo,
      timeout: boundMs,
    });
    const trimmed = stdout.trim();
    if (!trimmed) return { status: "absent" };
    const sha = trimmed.split(/\s+/)[0];
    if (!sha || !FULL_SHA.test(sha)) {
      return { status: "error", reason: `unexpected ls-remote output for ${ref} on ${remote}: ${JSON.stringify(trimmed)}` };
    }
    return { status: "present", sha: sha.toLowerCase() };
  } catch (err) {
    const timedOut = (err as { killed?: boolean })?.killed === true;
    const detail = fetchErrorDetail(err);
    return {
      status: "error",
      reason: timedOut
        ? `git ls-remote ${remote} ${ref} timed out after ${boundMs}ms: ${detail}`
        : `git ls-remote ${remote} ${ref} failed: ${detail}`,
    };
  }
}

/**
 * NOT-1301: coordinator-side import of one fenced temporary attempt ref into
 * the managed checkout. Verification order is reject-before-publish:
 * validated ids and fence, remote head vs the exact expected head, then the
 * expected base must be an ancestor of the fetched head, the head must be
 * free of unresolved conflict markers (NOT-1384), and the real branch
 * must fast-forward to it — only then is the real branch advanced
 * (compare-and-swap on its previous tip). Every
 * rejection leaves the real branch untouched, preserves the temporary ref
 * on the remote for inspection, and returns its diagnostics. Never throws
 * for an expected rejection.
 */
export async function importRunnerAttemptRef(opts: {
  /** Managed checkout (or legacy local checkout) holding the real branch. */
  repo: string;
  remote?: string;
  /** Claimed worker ref, e.g. `refs/heads/runner/<issue>/<attempt>`. */
  ref: string;
  expectedIssueId: string;
  /** The fence: the attempt this import is authorized for. */
  expectedAttemptId: string;
  expectedBaseSha: string;
  /** The exact SHA the worker returned (`git rev-parse HEAD`); the exported
   * head must equal it exactly — there is no accept-whatever-is-on-the-ref path. */
  expectedHeadSha: string;
  /** The real branch only the coordinator may advance. */
  realBranch: string;
  timeoutMs?: number;
}): Promise<RunnerAttemptImportResult> {
  const remote = opts.remote ?? "origin";
  const expectedHeadSha = opts.expectedHeadSha ? opts.expectedHeadSha.toLowerCase() : null;
  const base = {
    ref: opts.ref,
    issueId: opts.expectedIssueId,
    attemptId: opts.expectedAttemptId,
    expectedBaseSha: opts.expectedBaseSha,
    expectedHeadSha,
  };
  const reject = (code: RunnerAttemptRejectCode, reason: string, observedSha: string | null) =>
    runnerReject({ code, reason, observedSha, ...base });

  if (!isValidRunnerAttemptSegment(opts.expectedIssueId) || !isValidRunnerAttemptSegment(opts.expectedAttemptId)) {
    return reject(
      "invalid_id",
      `invalid runner ids (issue ${JSON.stringify(opts.expectedIssueId)}, attempt ${JSON.stringify(opts.expectedAttemptId)}): expected single ref-safe segments`,
      null
    );
  }
  if (!FULL_SHA.test(opts.expectedBaseSha) || expectedHeadSha === null || !FULL_SHA.test(expectedHeadSha)) {
    return reject(
      "invalid_id",
      "expected base/head must be full 40-hex SHAs",
      null
    );
  }
  if (!isValidRealBranch(opts.realBranch)) {
    return reject(
      "invalid_id",
      `invalid real branch ${JSON.stringify(opts.realBranch)}: expected a valid Git branch name (slashes allowed), never the runner namespace`,
      null
    );
  }
  const parsed = parseRunnerAttemptRef(opts.ref);
  if (!parsed) {
    return reject("invalid_id", `ref ${opts.ref} is not a fenced runner attempt ref (refs/heads/runner/<issue>/<attempt>)`, null);
  }
  if (parsed.issueId !== opts.expectedIssueId || parsed.attemptId !== opts.expectedAttemptId) {
    return reject(
      "stale_fence",
      `stale fence: ref ${opts.ref} was minted for issue ${parsed.issueId} attempt ${parsed.attemptId}, but this import is fenced to attempt ${opts.expectedAttemptId}`,
      null
    );
  }

  return withRepoLock(opts.repo, async (): Promise<RunnerAttemptImportResult> => {
    const tip = await readRemoteRefTip(opts.repo, remote, opts.ref, opts.timeoutMs);
    if (tip.status === "error") {
      return reject(
        "fetch_failed",
        `inspecting temporary ref ${opts.ref} on remote ${remote} failed: ${tip.reason}`,
        null
      );
    }
    if (tip.status === "absent") {
      // NOT-1302 idempotent re-import: a crash after a durable import +
      // temp-ref cleanup but before attempt completion leaves the real
      // branch exactly at the verified head with the temp ref gone. A
      // successor adopting the succeeded job re-imports; recognize that
      // durable advance (fence already validated above; base-ancestry
      // re-verified against the local objects the branch points at) and
      // succeed as a no-op instead of rejecting the absent ref forever.
      const currentRealSha = await revParseRef(opts.repo, `refs/heads/${opts.realBranch}`).catch(() => null);
      if (
        currentRealSha !== null &&
        currentRealSha.toLowerCase() === expectedHeadSha &&
        (await isAncestor(opts.repo, opts.expectedBaseSha.toLowerCase(), expectedHeadSha))
      ) {
        // NOT-1384: idempotency is not a bypass. The real branch may already
        // sit at expectedHeadSha (e.g. a crash after a partial import), so
        // equality alone can describe that unverified head — run the same
        // conflict-marker verification as the present-ref path before
        // accepting, failing closed on any error.
        let markerFiles: string[];
        try {
          markerFiles = await findUnresolvedConflictMarkers({
            repo: opts.repo,
            baseSha: opts.expectedBaseSha,
            headSha: expectedHeadSha,
            timeoutMs: opts.timeoutMs,
          });
        } catch (err) {
          return reject(
            "conflict_markers",
            `could not verify ${shortSha(expectedHeadSha)} is free of conflict markers before accepting the idempotent re-import: ${(err as Error).message}`,
            expectedHeadSha
          );
        }
        if (markerFiles.length > 0) {
          return reject(
            "conflict_markers",
            `unresolved conflict markers in ${markerFiles.slice(0, 20).join(", ")}${markerFiles.length > 20 ? ` (and ${markerFiles.length - 20} more)` : ""} at ${shortSha(expectedHeadSha)} (${opts.ref}); refusing to accept the absent-ref re-import`,
            expectedHeadSha
          );
        }
        // NOT-1738 (repair round 3): the durable advance was a single
        // in-holder fast-forward, so a retained checkout cannot have been
        // torn from its index by this publication. A holder that is not
        // provably clean at this tip — genuine edits, or an index that
        // merely *looks* stale (indistinguishable from an intentionally
        // staged revert) — is preserved exactly as found; the branch tip
        // is already correct, which is what this success reports.
        return {
          ok: true,
          sha: expectedHeadSha,
          ref: opts.ref,
          realBranch: opts.realBranch,
          previousRealBranchSha: currentRealSha.toLowerCase(),
        };
      }
      return reject(
        "fetch_failed",
        `temporary ref ${opts.ref} does not resolve on remote ${remote} — the worker export never landed or was already cleaned up`,
        null
      );
    }
    const observedSha = tip.sha;
    if (observedSha !== expectedHeadSha) {
      return reject(
        "head_mismatch",
        `mismatched head: ${opts.ref} is at ${shortSha(observedSha)} on ${remote}, expected ${shortSha(expectedHeadSha)}`,
        observedSha
      );
    }
    const scratchRef = `${RUNNER_IMPORT_REF_PREFIX}${parsed.issueId}/${parsed.attemptId}`;
    try {
      await run(
        "git",
        ["fetch", "--no-write-fetch-head", remote, `+${opts.ref}:${scratchRef}`],
        { cwd: opts.repo, timeout: clampFetchTimeoutMs(opts.timeoutMs) }
      );
    } catch (err) {
      return reject(
        "fetch_failed",
        `fetching ${opts.ref} from ${remote} failed: ${fetchErrorDetail(err)}`,
        observedSha
      );
    }
    try {
      const fetchedSha = await revParseRef(opts.repo, scratchRef).catch(() => null);
      if (fetchedSha !== observedSha) {
        return reject(
          "fetch_failed",
          `fetched ${opts.ref} landed at ${fetchedSha ? shortSha(fetchedSha) : "no commit"}, expected the observed ${shortSha(observedSha)}`,
          observedSha
        );
      }
      if (!(await isAncestor(opts.repo, opts.expectedBaseSha, observedSha))) {
        return reject(
          "wrong_base",
          `wrong base: expected base ${shortSha(opts.expectedBaseSha)} is not an ancestor of ${shortSha(observedSha)} (${opts.ref})`,
          observedSha
        );
      }
      // NOT-1384: reject before publishing when the imported head still
      // carries unresolved conflict markers (e.g. a session that committed a
      // conflicted merge tree as-is). The scan covers the expected-base..head
      // change (plus the change a merge-commit base itself introduced) via
      // `git diff --check` and a file-content scan; an unverifiable scan
      // fails closed — nothing is published unverified.
      let markerFiles: string[];
      try {
        markerFiles = await findUnresolvedConflictMarkers({
          repo: opts.repo,
          baseSha: opts.expectedBaseSha,
          headSha: observedSha,
          timeoutMs: opts.timeoutMs,
        });
      } catch (err) {
        return reject(
          "conflict_markers",
          `could not verify ${shortSha(observedSha)} is free of conflict markers before publishing it: ${(err as Error).message}`,
          observedSha
        );
      }
      if (markerFiles.length > 0) {
        return reject(
          "conflict_markers",
          `unresolved conflict markers in ${markerFiles.slice(0, 20).join(", ")}${markerFiles.length > 20 ? ` (and ${markerFiles.length - 20} more)` : ""} at ${shortSha(observedSha)} (${opts.ref}); refusing to publish`,
          observedSha
        );
      }
      const realRef = `refs/heads/${opts.realBranch}`;
      const previousRealBranchSha = await revParseRef(opts.repo, realRef).catch(() => null);
      // Fast-forward only: the current real-branch tip must be the expected
      // base or an ancestor of the imported head. A tip that already advanced
      // divergently (descends from the base but is not on the worker's line)
      // is never discarded by replacing it with the imported head.
      if (
        previousRealBranchSha !== null &&
        !(await isAncestor(opts.repo, previousRealBranchSha, observedSha))
      ) {
        return reject(
          "wrong_base",
          `stale base: real branch ${opts.realBranch} is at ${shortSha(previousRealBranchSha)}, which is not an ancestor of ${shortSha(observedSha)} (${opts.ref}) — refusing to discard it; expected base ${shortSha(opts.expectedBaseSha)}, expected a fast-forward`,
          observedSha
        );
      }
      try {
        // NOT-1738: snapshot a provably-clean linked holder of the real branch
        // BEFORE advancing it. With a clean holder the advance is a single
        // `git merge --ff-only` inside the holder (ref + index + working
        // files together, edits raced in meanwhile refuse it whole);
        // otherwise plumbing `update-ref` moves the ref alone and the holder
        // — dirty, foreign, live, or another issue's — is left exactly as
        // found. A plumbing advance alone would leave a clean holder's index
        // at the previous tip, reading as staged inverses of this commit.
        const cleanHolder =
          previousRealBranchSha === null
            ? null
            : await snapshotCleanBranchHolder({
                repo: opts.repo,
                branch: opts.realBranch,
                expectedSha: previousRealBranchSha,
                expectedIssueId: opts.expectedIssueId,
              });
        if (cleanHolder) {
          await advanceCleanBranchHolder(cleanHolder, observedSha);
        } else {
          // Plumbing moves the ref alone; record a clean holder's exact
          // leftover first so a later release can recognise it (NOT-1882).
          await advanceBranchRefWithLeftoverRecord({
            repo: opts.repo,
            branch: opts.realBranch,
            previousSha: previousRealBranchSha,
            newSha: observedSha,
            expectedIssueId: opts.expectedIssueId,
          });
        }
      } catch (err) {
        return reject(
          "publish_failed",
          `advancing ${opts.realBranch} to ${shortSha(observedSha)} failed: ${(err as Error).message}`,
          observedSha
        );
      }
      return {
        ok: true,
        sha: observedSha,
        ref: opts.ref,
        realBranch: opts.realBranch,
        previousRealBranchSha,
      };
    } finally {
      // The scratch ref is import bookkeeping only; the durable handle is the
      // advanced real branch. Deleting it never touches the remote ref.
      await git(opts.repo, ["update-ref", "-d", scratchRef]).catch(() => undefined);
    }
  });
}

export type RunnerAttemptAdoptResult =
  | {
      ok: true;
      /** The real-branch tip after adoption (the imported head, or the merge commit). */
      sha: string;
      ref: string;
      realBranch: string;
      previousRealBranchSha: string | null;
      integrated: "fast_forward" | "merged" | "already_adopted";
      /** Commits the attempt added on top of its recorded base, when measurable. */
      commits: number | null;
    }
  | { ok: false; code: RunnerAttemptRejectCode; reason: string; diagnostics: RunnerAttemptDiagnostics };

/**
 * NOT-1546: adopt a completed Runner attempt's fenced ref onto the real branch.
 *
 * The plain fenced import (`importRunnerAttemptRef`) fast-forwards only, so it
 * rejects `wrong_base` when the real branch was re-cut from a newer base
 * between the job's completion and the successor's import (the 02:10 PT
 * incident: the ref descends from base A while the branch already sits at the
 * newer main B). Adoption first tries that same verified import; on a
 * `wrong_base` rejection — and only there — it integrates the verified head
 * onto the current branch tip with a plumbing merge (`merge-tree` +
 * `commit-tree`, never a working-tree change and never a rebase), provided
 * the recorded base is an ancestor of both the head and the current tip and
 * the merge is clean. A head already contained in the branch tip (a prior
 * adoption whose merge is durable) succeeds idempotently. Every other
 * rejection — fence, head mismatch, conflict markers, a conflicting merge —
 * fails closed with the branch untouched and the temporary ref preserved.
 */
export async function adoptRunnerAttemptRef(opts: {
  repo: string;
  remote?: string;
  ref: string;
  expectedIssueId: string;
  expectedAttemptId: string;
  expectedBaseSha: string;
  expectedHeadSha: string;
  realBranch: string;
  timeoutMs?: number;
}): Promise<RunnerAttemptAdoptResult> {
  const imported = await importRunnerAttemptRef(opts);
  const countCommits = async (): Promise<number | null> => {
    try {
      return await countCommitsBetween({
        repo: opts.repo,
        base: opts.expectedBaseSha,
        head: opts.expectedHeadSha,
      });
    } catch {
      return null;
    }
  };
  if (imported.ok) {
    return { ...imported, integrated: "fast_forward", commits: await countCommits() };
  }
  if (imported.code !== "wrong_base" || !FULL_SHA.test(opts.expectedHeadSha)) return imported;

  const remote = opts.remote ?? "origin";
  const parsed = parseRunnerAttemptRef(opts.ref);
  if (!parsed) return imported;
  const expectedHeadSha = opts.expectedHeadSha.toLowerCase();
  const realRef = `refs/heads/${opts.realBranch}`;
  const scratchRef = `${RUNNER_IMPORT_REF_PREFIX}${parsed.issueId}/${parsed.attemptId}`;
  return withRepoLock(opts.repo, async (): Promise<RunnerAttemptAdoptResult> => {
    try {
      await run("git", ["fetch", "--no-write-fetch-head", remote, `+${opts.ref}:${scratchRef}`], {
        cwd: opts.repo,
        timeout: clampFetchTimeoutMs(opts.timeoutMs),
      });
    } catch (err) {
      return {
        ok: false,
        code: "fetch_failed",
        reason: `adopting ${opts.ref} onto ${opts.realBranch}: fetching the ref to merge it failed: ${fetchErrorDetail(err)}`,
        diagnostics: imported.diagnostics,
      };
    }
    try {
      const observedSha = (await revParseRef(opts.repo, scratchRef).catch(() => null))?.toLowerCase();
      if (observedSha !== expectedHeadSha) {
        return {
          ok: false,
          code: "head_mismatch",
          reason: `adopting ${opts.ref} onto ${opts.realBranch}: fetched head ${observedSha ? shortSha(observedSha) : "none"}, expected ${shortSha(expectedHeadSha)}`,
          diagnostics: imported.diagnostics,
        };
      }
      if (!(await isAncestor(opts.repo, opts.expectedBaseSha, observedSha))) return imported;
      const realTip = (await revParseRef(opts.repo, realRef).catch(() => null))?.toLowerCase();
      if (!realTip) return imported;
      if (await isAncestor(opts.repo, observedSha, realTip)) {
        // NOT-1738 (repair round 3): adoption's advance is a single
        // in-holder fast-forward, so no torn holder can need repair here;
        // a holder that is not provably clean at this tip is preserved
        // exactly as found (see the absent-ref import path).
        return {
          ok: true,
          sha: realTip,
          ref: opts.ref,
          realBranch: opts.realBranch,
          previousRealBranchSha: realTip,
          integrated: "already_adopted",
          commits: await countCommits(),
        };
      }
      // Only a branch that itself descends from the attempt's recorded base
      // (main advanced A -> B and the branch was cut at B) may receive the
      // merge; anything else is a divergence adoption must not paper over.
      if (!(await isAncestor(opts.repo, opts.expectedBaseSha, realTip))) return imported;

      let tree: string;
      try {
        const { stdout } = await run(
          "git",
          ["merge-tree", "--write-tree", "--name-only", "--no-messages", realTip, observedSha],
          { cwd: opts.repo, timeout: clampFetchTimeoutMs(opts.timeoutMs) }
        );
        tree = stdout.split("\n")[0]?.trim() ?? "";
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string };
        const conflicted = (e.stdout ?? "")
          .split("\n")
          .slice(1)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, 20)
          .join(", ");
        return {
          ok: false,
          code: "wrong_base",
          reason:
            `adopting completed Runner work onto ${opts.realBranch} at ${shortSha(realTip)} does not merge cleanly ` +
            `(${opts.ref} at ${shortSha(observedSha)} on recorded base ${shortSha(opts.expectedBaseSha)})` +
            `${conflicted ? `: conflicts in ${conflicted}` : ""}; refusing to discard either side`,
          diagnostics: imported.diagnostics,
        };
      }
      if (!FULL_SHA.test(tree)) {
        return {
          ok: false,
          code: "wrong_base",
          reason: `adopting ${opts.ref} onto ${opts.realBranch}: merge-tree produced no tree`,
          diagnostics: imported.diagnostics,
        };
      }
      let mergeSha: string;
      try {
        const { stdout } = await run(
          "git",
          [
            "-c",
            "user.name=Agent Dealer",
            "-c",
            "user.email=agent-dealer@localhost",
            "commit-tree",
            tree,
            "-p",
            realTip,
            "-p",
            observedSha,
            "-m",
            `Merge completed Runner attempt ${parsed.attemptId} (${shortSha(observedSha)}) from ${opts.ref} onto ${opts.realBranch}`,
          ],
          { cwd: opts.repo, timeout: clampFetchTimeoutMs(opts.timeoutMs) }
        );
        mergeSha = stdout.trim().toLowerCase();
      } catch (err) {
        return {
          ok: false,
          code: "publish_failed",
          reason: `adopting ${opts.ref} onto ${opts.realBranch}: creating the merge commit failed: ${fetchErrorDetail(err)}`,
          diagnostics: imported.diagnostics,
        };
      }
      try {
        // NOT-1738: same holder consistency as the fenced import above — a
        // clean linked checkout of the real branch is fast-forwarded to the
        // merge commit in a single in-holder operation; any other holder is
        // left exactly as found while plumbing moves the ref.
        const cleanHolder = await snapshotCleanBranchHolder({
          repo: opts.repo,
          branch: opts.realBranch,
          expectedSha: realTip,
          expectedIssueId: opts.expectedIssueId,
        });
        if (cleanHolder) {
          await advanceCleanBranchHolder(cleanHolder, mergeSha);
        } else {
          // Plumbing moves the ref alone; record a clean holder's exact
          // leftover first so a later release can recognise it (NOT-1882).
          await advanceBranchRefWithLeftoverRecord({
            repo: opts.repo,
            branch: opts.realBranch,
            previousSha: realTip,
            newSha: mergeSha,
            expectedIssueId: opts.expectedIssueId,
          });
        }
      } catch (err) {
        return {
          ok: false,
          code: "publish_failed",
          reason: `adopting ${opts.ref} onto ${opts.realBranch} at ${shortSha(mergeSha)} failed: ${(err as Error).message}`,
          diagnostics: imported.diagnostics,
        };
      }
      return {
        ok: true,
        sha: mergeSha,
        ref: opts.ref,
        realBranch: opts.realBranch,
        previousRealBranchSha: realTip,
        integrated: "merged",
        commits: await countCommits(),
      };
    } finally {
      await git(opts.repo, ["update-ref", "-d", scratchRef]).catch(() => undefined);
    }
  });
}

/**
 * NOT-1301: delete the temporary attempt ref after its import is durable.
 * Idempotent: a ref that is already gone (a repeated cleanup, or an import
 * that raced its own cleanup) is success with `deleted: false`, never an
 * error — and cleanup never moves the real branch or the imported commit.
 * A genuine remote failure — including being unable to inspect the remote
 * at all — reports `ok: false` and preserves the ref; only a confirmed
 * absent ref is the idempotent `deleted: false` success.
 */
export async function cleanupRunnerAttemptRef(opts: {
  repo: string;
  remote?: string;
  ref: string;
  timeoutMs?: number;
}): Promise<{ ok: true; deleted: boolean } | { ok: false; reason: string }> {
  const parsed = parseRunnerAttemptRef(opts.ref);
  if (!parsed) {
    return { ok: false, reason: `ref ${opts.ref} is not a fenced runner attempt ref (refs/heads/runner/<issue>/<attempt>)` };
  }
  const remote = opts.remote ?? "origin";
  return withRepoLock(opts.repo, async () => {
    let deleted = false;
    const tip = await readRemoteRefTip(opts.repo, remote, opts.ref, opts.timeoutMs);
    if (tip.status === "error") {
      return { ok: false, reason: `inspecting ${opts.ref} on ${remote} failed: ${tip.reason}` };
    }
    if (tip.status === "present") {
      try {
        await run("git", ["push", remote, `:${opts.ref}`], {
          cwd: opts.repo,
          timeout: clampFetchTimeoutMs(opts.timeoutMs),
        });
        deleted = true;
      } catch (err) {
        return { ok: false, reason: `deleting ${opts.ref} on ${remote} failed: ${fetchErrorDetail(err)}` };
      }
    }
    const scratchRef = `${RUNNER_IMPORT_REF_PREFIX}${parsed.issueId}/${parsed.attemptId}`;
    await git(opts.repo, ["update-ref", "-d", scratchRef]).catch(() => undefined);
    await git(opts.repo, ["update-ref", "-d", `refs/remotes/${remote}/runner/${parsed.issueId}/${parsed.attemptId}`]).catch(
      () => undefined
    );
    return { ok: true as const, deleted };
  });
}

export type WorktreeRemoval =
  | { removed: true }
  | { removed: false; preserved: true; path: string; reason: string; recoveryCommands: string[] };

/**
 * Remove a worktree only when it is safe to. A reviewer checkout can always go once
 * its evidence is stored; a developer checkout is removed only when it is clean AND its
 * branch is pushed. Anything else is preserved and handed back so the caller can raise
 * a policy_escalation — the coordinator never force-removes potentially valuable work
 * (design §"Worktree lifecycle and concurrency").
 */
export async function safeRemoveWorktree(opts: {
  repo: string;
  path: string;
  role: WorkerSessionRole;
  /** Developer only: whether the issue branch has been pushed to the remote. */
  branchPushed?: boolean;
}): Promise<WorktreeRemoval> {
  const clean = await isWorktreeClean(opts.path).catch(() => false);
  const safe = clean && (opts.role === "reviewer" || opts.branchPushed === true);
  if (!safe) {
    return {
      removed: false,
      preserved: true,
      path: opts.path,
      reason: !clean ? "worktree has uncommitted changes" : "issue branch is not pushed",
      recoveryCommands: [
        `cd ${opts.path}`,
        "git status",
        "git stash list",
        `git -C ${opts.repo} worktree remove ${opts.path}  # only after the work is saved`,
      ],
    };
  }
  await withRepoLock(opts.repo, async () => {
    await removeWorktree({ repo: opts.repo, path: opts.path });
    await pruneWorktrees(opts.repo);
  });
  return { removed: true };
}

export type LeftoverState = "missing" | "clean" | "dirty_or_unpushed";

/** Classify a worktree left behind by a crash so recovery can decide what to do. */
export async function inspectLeftoverWorktree(worktreePath: string): Promise<LeftoverState> {
  try {
    const clean = await isWorktreeClean(worktreePath);
    return clean ? "clean" : "dirty_or_unpushed";
  } catch {
    return "missing";
  }
}

/**
 * The checkout path currently holding `branch` in `repo`'s worktree list, if any — `git
 * worktree add`/checkout refuses a branch already checked out elsewhere, and the failure
 * message alone doesn't tell the caller whether that other checkout is safe to reuse. Reads
 * `git worktree list --porcelain`: entries are blank-line-separated blocks of `worktree
 * <path>` / `HEAD <sha>` / `branch refs/heads/<name>` (omitted entirely for a detached
 * checkout, which can never be the collision this looks for).
 */
export async function findWorktreeForBranch(repo: string, branch: string): Promise<string | null> {
  const { stdout } = await git(repo, ["worktree", "list", "--porcelain"]);
  const ref = `refs/heads/${branch}`;
  let currentPath: string | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("worktree ")) currentPath = line.slice("worktree ".length).trim();
    else if (line.startsWith("branch ") && line.slice("branch ".length).trim() === ref) return currentPath;
  }
  return null;
}

/** `git worktree list` resolves symlinks in the paths it reports (e.g. macOS's /tmp →
 * /private/tmp); comparing that against a literally-constructed path would misclassify a
 * coordinator-owned worktree as external. Falls back to the raw path if it doesn't exist. */
function tryRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export type DeveloperWorktreeResolution =
  /**
   * A worktree was created. `baseSha`/`baseRef` name the commit a NEW branch was cut
   * from (NOT-197: the freshly fetched `origin/<base>`, recorded so the issue's base
   * SHA reflects the true branch point); both are null when no new branch was cut —
   * a fresh checkout of an already-existing branch for a retry.
   */
  | {
      kind: "created";
      path: string;
      baseSha: string | null;
      baseRef: string | null;
      /** NOT-917: set when a stale unmodified retry branch was fast-forwarded to its base. */
      baseRefresh?: RetryBaseRefresh;
    }
  /**
   * `salvage` (NOT-280) is set when the reused checkout's tip is a resume-salvage commit of
   * a proven-dead predecessor's dirt — either landed just now, or (`recovered`) found
   * already landed by an earlier resolution that died before the attempt continued.
   */
  | {
      kind: "reused";
      path: string;
      salvage?: PredecessorSalvage;
      baseRefresh?: RetryBaseRefresh;
      /** The remote branch had been rewritten (not a fast-forward) and the clean
       * worktree — proven to hold no commits absent from the remote — was reset
       * to the new remote head before reuse. */
      remoteResync?: DeveloperWorktreeRemoteResync;
    }
  /**
   * `fingerprint` (NOT-280) identifies the blocker's exact state (path, failing step/stderr,
   * HEAD, status) so an unchanged blocker on a repeated Resume can land on the same human
   * action instead of opening an identical one.
   */
  | { kind: "conflict"; path: string; reason: string; recoveryCommands: string[]; fingerprint?: string }
  /** NOT-127: leftover is still owned by a session whose CLI is live — do not adopt or escalate. */
  | { kind: "live_owner"; path: string; ownerSessionId: string; reason: string }
  /**
   * NOT-197: the pre-branch `git fetch origin <base>` failed or timed out, so no fresh
   * branch could be cut from a known-current base — and no branch was created. The
   * caller defers the start instead of falling back to the stale local base.
   * NOT-219: the reuse path produces this too, when its pre-checkout
   * `git fetch origin <branch>` fails — starting from the stale local branch is
   * exactly the false-divergence bug, so the start is deferred the same way.
   * NOT-917: so does a failed retry-branch refresh (base fetch, blob materialization
   * or fast-forward) — the developer never launches on the stale checkout.
   * NOT-987: so does an operational failure of the pre-launch base merge (no
   * unmerged paths, checkout restored clean) — a genuine merge conflict is a
   * `conflict` hold instead.
   */
  | { kind: "base_unavailable"; reason: string };

/**
 * Session id encoded in a coordinator-managed role worktree path
 * (`…/.agent-dealer-worktrees/<sessionId>-developer`). Returns null when the basename is
 * not that shape (external checkouts, hand-renamed dirs).
 */
export function sessionIdFromRoleWorktreePath(worktreePath: string): string | null {
  const base = path.basename(worktreePath);
  const m = /^(.*)-(developer|reviewer)$/.exec(base);
  return m?.[1] ?? null;
}

/** Whether a leftover worktree's owning session still has a live process (NOT-127). */
export type WorktreeOwnerLiveness =
  /** `sessionId` (NOT-280) names a known Dealer session proven to own the path and be
   * dead. Absent means no owner was found at all — dirt then stays fail-closed. */
  | { state: "dead"; sessionId?: string }
  | { state: "alive"; sessionId: string };

/** NOT-280: a dead predecessor's dirt committed on the issue branch before a new attempt. */
export type PredecessorSalvage = {
  commitSha: string;
  message: string;
  predecessorSessionId: string;
  /** True when the commit was found already landed (restart after salvage), not made now. */
  recovered: boolean;
};

function sha256Hex(parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

/**
 * NOT-280: stable identity of a leftover's blocking state. Best-effort reads of HEAD and
 * status: an unreadable checkout still fingerprints (by path + reason), so repeated
 * Resumes against the same corrupt tree dedupe too.
 */
export async function leftoverFingerprint(worktreePath: string, reason: string): Promise<string> {
  const head = await git(worktreePath, ["rev-parse", "HEAD"]).then((r) => r.stdout.trim(), () => "");
  const status = await readOnlyStatus(worktreePath).catch(() => "");
  return sha256Hex([tryRealpath(worktreePath), reason, head, status]);
}

/** Unmerged index entries (`git status --porcelain` XY codes) — a half-resolved merge. */
const UNMERGED_STATUS = /^(DD|AU|UD|UA|DU|AA|UU) /m;

type PredecessorSalvageAttempt =
  | { ok: true; commitSha: string; message: string }
  | { ok: false; reason: string };

/**
 * NOT-280: commit a proven-dead predecessor's dirty managed checkout on the issue branch
 * so the next attempt can continue from that tip. Inspects before touching anything:
 * the checkout must be on exactly `refs/heads/<branch>` with no in-progress merge/
 * cherry-pick/revert and no unmerged entries — anything else fails closed. A failed
 * commit (e.g. a rejecting hook) restores the index it staged, so the checkout is left
 * exactly as found.
 */
export async function salvagePredecessorWorktree(
  worktreePath: string,
  branchName: string
): Promise<PredecessorSalvageAttempt> {
  let headRef: string;
  let status: string;
  let indexTree: string;
  // Branch identity first, so a wrong-branch checkout is refused before any status read.
  try {
    headRef = (await git(worktreePath, ["symbolic-ref", "-q", "HEAD"])).stdout.trim();
  } catch (err) {
    return { ok: false, reason: `inspection failed: ${(err as Error).message}` };
  }
  if (headRef !== `refs/heads/${branchName}`) {
    return { ok: false, reason: `checkout is on ${headRef || "a detached HEAD"}, not refs/heads/${branchName}` };
  }
  try {
    status = await readOnlyStatus(worktreePath);
  } catch (err) {
    return { ok: false, reason: `inspection failed: ${(err as Error).message}` };
  }
  if (UNMERGED_STATUS.test(status)) {
    return { ok: false, reason: "checkout has unmerged paths (an unfinished merge/rebase)" };
  }
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    if (await refExists(worktreePath, marker)) {
      return { ok: false, reason: `checkout has an in-progress operation (${marker} exists)` };
    }
  }
  try {
    indexTree = (await git(worktreePath, ["write-tree"])).stdout.trim();
  } catch (err) {
    return { ok: false, reason: `inspection failed: ${(err as Error).message}` };
  }
  const headBefore = await revParseHead(worktreePath);
  const salvaged = await salvageDirtyWorktree(worktreePath, "resume");
  if (salvaged.ok) return salvaged;
  // Undo the `git add -A` staging when the commit itself did not land; a landed commit
  // with residual dirt keeps its commit (the work is saved) and still fails closed.
  // A failed rollback leaves the salvage's staging in place, so it is reported alongside
  // the commit failure rather than claiming the checkout was left as found.
  const headAfter = await revParseHead(worktreePath).catch(() => null);
  if (headAfter === headBefore) {
    try {
      await git(worktreePath, ["read-tree", indexTree]);
    } catch (err) {
      return {
        ok: false,
        reason: `${salvaged.reason}; restoring the index afterwards also failed (git read-tree ${indexTree}): ${(err as Error).message} — files in ${worktreePath} are untouched but \`git add -A\` staging remains`,
      };
    }
  }
  return { ok: false, reason: salvaged.reason };
}

/** Whether HEAD's subject is a resume-salvage tip (restart after the commit landed). */
async function headIsResumeSalvage(worktreePath: string): Promise<string | null> {
  try {
    const { stdout } = await git(worktreePath, ["log", "-1", "--format=%H%x00%s"]);
    const [sha, subject] = stdout.trim().split("\0");
    return subject === SALVAGE_RESUME_MESSAGE && sha ? sha : null;
  } catch {
    return null;
  }
}

/**
 * The developer-setup half of design §"Worktree lifecycle and concurrency"'s crash-recovery
 * requirement: a leftover worktree from an earlier round/escalation on the SAME issue branch
 * must be detected before a fresh `git worktree add` collides with it, not left to surface as
 * an opaque git error. A clean leftover under this coordinator's own worktrees root is reused
 * in place (whatever commits it already carries are preserved); a dirty/unpushed one, or one
 * outside the coordinator's management, is reported as a conflict for a human to resolve
 * instead of being blindly retried — reusing or force-removing it here would silently discard
 * or hide work exactly like the dirty-handoff case this mirrors (`safeRemoveWorktree`).
 *
 * NOT-127: before reuse or conflict, `ownerLiveness` (when provided) asks whether the
 * session that owns the leftover still has a live process. A live owner is neither adopted
 * nor escalated as a worktree conflict — that is the same-worker case. Omitting the check
 * preserves the pre-NOT-127 filesystem-only behaviour (dead owner).
 */
export async function resolveDeveloperWorktree(opts: {
  repo: string;
  sessionId: string;
  branchName: string;
  baseBranch: string;
  reuseBranch: boolean;
  /**
   * NOT-149: managed worktree path. When set, new checkouts use this path and leftover
   * detection looks under its parent directory instead of `<repo>/.agent-dealer-worktrees`.
   */
  worktreePath?: string;
  ownerLiveness?: (worktreePath: string) => WorktreeOwnerLiveness | Promise<WorktreeOwnerLiveness>;
  /**
   * NOT-197: bound for the pre-branch `git fetch origin <baseBranch>` on the
   * fresh-branch path (and NOT-219: for the pre-checkout
   * `git fetch origin <branchName>` on the reuse path).
   * Defaults to {@link DEFAULT_BASE_FETCH_TIMEOUT_MS}.
   */
  fetchTimeoutMs?: number;
  /** NOT-917: see {@link DivergentBasePolicy}. Defaults to `stop`. */
  divergentBase?: DivergentBasePolicy;
  /**
   * The last head Dealer itself pushed/verified for this branch (the issue's
   * recorded `headSha`). Its presence scopes the operator-rewrite resync to
   * branches with a previously published head (an existing PR branch): when
   * the remote tip is not a descendant of the developer worktree HEAD but IS
   * an ancestor of it (local simply ahead — no rewrite happened), the local
   * tip is pushed to fast-forward the remote and the round continues from
   * local HEAD. Only when the remote tip is NOT an ancestor of local HEAD was
   * the branch really rewritten: then the worktree is reset to the new remote
   * head only when that loses no unpushed
   * work — either HEAD is exactly this SHA (everything it holds is work Dealer
   * already published, so the operator's rewrite supersedes it wholesale), or
   * every local-only commit has a patch-equivalent counterpart on the remote —
   * and otherwise the resync is refused with
   * `developer_worktree_unpushed_commits`, leaving the worktree (or, when none
   * exists, the local branch ref, with no worktree created) untouched. When
   * absent/null, the legacy behavior stands (fast-forward when possible, reuse
   * a diverged leftover as-is): no published head exists for a rewrite to have
   * superseded, and diverged local commits are the ordinary retry shape.
   */
  lastKnownHeadSha?: string | null;
}): Promise<DeveloperWorktreeResolution> {
  return withRepoLock(opts.repo, async () => {
    // NOT-280: no up-front `git worktree prune` — it deletes `.git/worktrees/*` admin
    // entries, so it runs only once no refusal (outside root, live owner, dirt, unreadable
    // checkout) applies: for a vanished leftover here, otherwise right before the add below.
    // NOT-219: a repair round reuses an existing issue branch, so fetch
    // `origin/<branch>` — the worktree must start at exactly what Dealer pushed,
    // never the managed clone's possibly-stale local ref. A failed fetch defers the
    // start (`base_unavailable`) instead of falling back to the stale local branch.
    // NOT-280: the fetch runs only once every refusal check (outside root, live owner,
    // unknown-owner dirt, unreadable checkout) has passed, so a refused leftover leaves
    // the shared repository's refs, FETCH_HEAD and objects untouched.
    const fetchReuse = async (): Promise<ReusedBranchFetch> =>
      opts.reuseBranch
        ? fetchReusedBranch(opts.repo, opts.branchName, opts.fetchTimeoutMs)
        : { ok: true, remoteSha: null };
    let reuseRemoteSha: string | null = null;
    let existing = await findWorktreeForBranch(opts.repo, opts.branchName);
    if (existing && !fs.existsSync(existing)) {
      // A registered checkout whose directory is gone is a stale administrative entry
      // (pre-NOT-280 this was pruned before the lookup): prune it and look again.
      await pruneWorktrees(opts.repo);
      existing = await findWorktreeForBranch(opts.repo, opts.branchName);
    }
    if (existing) {
      const managedRoot = opts.worktreePath
        ? tryRealpath(path.dirname(opts.worktreePath))
        : tryRealpath(worktreesRoot(opts.repo));
      const underRoot = tryRealpath(existing).startsWith(managedRoot + path.sep);
      if (!underRoot) {
        const reason = `Branch ${opts.branchName} is already checked out at ${existing}, outside the coordinator's managed worktrees — it cannot be safely reused or removed automatically.`;
        return {
          kind: "conflict",
          path: existing,
          reason,
          recoveryCommands: [`git -C ${opts.repo} worktree list`, `# free the branch, then Resume: cd ${existing} && git status`],
          fingerprint: await leftoverFingerprint(existing, reason),
        };
      }
      // Live owner first — clean/dirty are only meaningful once the predecessor is gone.
      const owner = opts.ownerLiveness ? await opts.ownerLiveness(existing) : { state: "dead" as const };
      if (owner.state === "alive") {
        return {
          kind: "live_owner",
          path: tryRealpath(existing),
          ownerSessionId: owner.sessionId,
          reason: `Developer worktree for branch ${opts.branchName} at ${existing} is still in use by session ${owner.sessionId} (live process) — refusing to adopt it or escalate as a worktree conflict.`,
        };
      }
      // NOT-280: only a known Dealer session proven dead may have its dirt salvaged.
      const deadPredecessor = owner.state === "dead" ? (owner.sessionId ?? null) : null;
      let state = await inspectLeftoverWorktree(existing);
      let salvage: PredecessorSalvage | undefined;
      let salvageFailure: string | null = null;
      // NOT-1882: a dirty leftover whose state EXACTLY matches a leftover
      // Dealer itself recorded (its own branch advance moved HEAD to the
      // new tip and left index/files at the old tree) is reset to the tip
      // instead of being salvaged — a `wip: resume salvage` commit here
      // would revert the published commits. Eligibility beyond the record
      // is already proven above: under the managed root, owner proven
      // dead (`deadPredecessor`). A reset that refuses (state diverged
      // since the match) falls through to today's salvage untouched.
      // This whole resolution already holds the repo lock the reset
      // requires.
      if (state === "dirty_or_unpushed" && deadPredecessor) {
        const leftover = await matchRecordedStaleIndexLeftover({
          repo: opts.repo,
          holderPath: existing,
          branch: opts.branchName,
        });
        if (leftover.matched) {
          const reset = await resetRecordedStaleIndexLeftoverToTip({
            repo: opts.repo,
            holderPath: existing,
            branch: opts.branchName,
          });
          if (reset.ok) state = await inspectLeftoverWorktree(existing);
        }
      }
      if (state === "dirty_or_unpushed" && deadPredecessor) {
        const salvaged = await salvagePredecessorWorktree(existing, opts.branchName);
        if (salvaged.ok) {
          salvage = {
            commitSha: salvaged.commitSha,
            message: salvaged.message,
            predecessorSessionId: deadPredecessor,
            recovered: false,
          };
          state = await inspectLeftoverWorktree(existing);
        } else {
          salvageFailure = salvaged.reason;
        }
      } else if (state === "clean" && deadPredecessor) {
        // Restart after the salvage commit landed but before the attempt continued: the
        // saved tip is detected, never re-committed.
        const landed = await headIsResumeSalvage(existing);
        if (landed) {
          salvage = {
            commitSha: landed,
            message: SALVAGE_RESUME_MESSAGE,
            predecessorSessionId: deadPredecessor,
            recovered: true,
          };
        }
      }
      if (state === "clean") {
        const reused = await fetchReuse();
        if (!reused.ok) {
          return { kind: "base_unavailable", reason: reused.reason };
        }
        reuseRemoteSha = reused.remoteSha;
        let remoteResync: DeveloperWorktreeRemoteResync | undefined;
        // NOT-219: a clean leftover holding a stale local branch advances to the
        // fetched remote tip when that is a strict fast-forward (nothing unique to
        // lose — the local tip is already an ancestor of the remote one).
        //
        // Operator-rewrite resync (NOT-1754 shape): when the remote tip is NOT a
        // descendant of the worktree HEAD AND NOT an ancestor of it either, the
        // branch was rewritten on the remote
        // while the issue was held (rebase, cherry-pick, force-push). The worktree
        // is reset to the new remote head ONLY when that loses no unpushed work:
        // either HEAD is exactly the last head Dealer pushed/verified
        // (`lastKnownHeadSha`), or every local-only commit has a patch-equivalent
        // counterpart on the remote. Anything else refuses with
        // `developer_worktree_unpushed_commits`, names the local commits, and
        // leaves the worktree exactly as found — held for a human instead of
        // silently discarding them (or, as before, launching stale and re-diverging).
        //
        // Scoped to issues with a previously pushed head (`lastKnownHeadSha`
        // provided — an existing PR branch): without one there is no published
        // head the rewrite could have superseded, and a diverged leftover is the
        // ordinary retry/crash shape (local commits awaiting their first push),
        // which keeps the legacy reuse-as-is behavior below.
        if (reuseRemoteSha !== null) {
          const localSha = await revParseHead(existing).catch(() => null);
          if (localSha !== null && localSha !== reuseRemoteSha) {
            if (await isAncestor(opts.repo, localSha, reuseRemoteSha)) {
              // NOT-917: surfaced, never swallowed — a silently failed catch-up launched
              // the developer on the stale checkout it then could not update itself.
              try {
                await git(existing, ["merge", "--ff-only", "-q", `origin/${opts.branchName}`]);
              } catch (err) {
                return {
                  kind: "base_unavailable",
                  reason: refreshStopReason(opts.branchName, `fast-forward to origin/${opts.branchName}`, (err as Error).message),
                };
              }
            } else if (
              opts.lastKnownHeadSha &&
              (await isAncestor(opts.repo, reuseRemoteSha, localSha))
            ) {
              // Local simply ahead: origin/<branch> is a strict ancestor of the
              // worktree HEAD (localSha !== reuseRemoteSha here), so the remote
              // was NOT rewritten. Push the evaluated local tip — a plain
              // (non-force) push, so the remote only fast-forwards — and reuse
              // the worktree at local HEAD. A rejected push (the remote moved
              // after the fetch, a network failure, ...) defers as
              // `base_unavailable` so the next retry re-fetches and
              // re-classifies instead of reporting a spurious rewrite.
              try {
                await git(existing, ["push", "-u", "origin", `${localSha}:refs/heads/${opts.branchName}`], {
                  timeout: clampFetchTimeoutMs(opts.fetchTimeoutMs),
                });
              } catch (err) {
                return {
                  kind: "base_unavailable",
                  reason: refreshStopReason(opts.branchName, `push to origin/${opts.branchName}`, (err as Error).message),
                };
              }
              const afterPush = await revParseHead(existing).catch(() => null);
              if (afterPush !== localSha) {
                return {
                  kind: "base_unavailable",
                  reason: refreshStopReason(
                    opts.branchName,
                    `push to origin/${opts.branchName}`,
                    `the checkout at ${existing} moved from ${shortSha(localSha)} while its local-ahead commits were being pushed, so the round was not launched from it`
                  ),
                };
              }
              reuseRemoteSha = localSha;
            } else if (opts.lastKnownHeadSha) {
              const localOnly = await listCommitsOnlyIn(opts.repo, reuseRemoteSha, localSha).catch(() => null);
              const provenByKnownHead =
                !!opts.lastKnownHeadSha && localSha === opts.lastKnownHeadSha.trim().toLowerCase();
              const provenByPatches =
                localOnly !== null &&
                (await localCommitsAllPresentInRemote(opts.repo, reuseRemoteSha, localSha, localOnly).catch(() => false));
              if (!provenByKnownHead && !provenByPatches) {
                const named = localOnly
                  ? localOnly.slice(0, 20).map((c) => `${c.sha} ${c.subject}`.trim()).join(", ")
                  : "(the local commits could not be listed)";
                const extra = localOnly && localOnly.length > 20 ? ` (and ${localOnly.length - 20} more)` : "";
                const reason =
                  `${DEVELOPER_WORKTREE_UNPUSHED_COMMITS_REASON}: branch ${opts.branchName} was rewritten on the remote ` +
                  `(origin/${opts.branchName} is at ${shortSha(reuseRemoteSha)}, not a descendant of the developer worktree at ${existing} ` +
                  `holding ${shortSha(localSha)}), and the worktree holds ${localOnly?.length ?? "unknown"} commit(s) not present on the remote branch: ${named}${extra}. ` +
                  `The resync was refused and the worktree was left untouched, so no local work is lost.`;
                return {
                  kind: "conflict",
                  path: existing,
                  reason,
                  recoveryCommands: [
                    `cd ${existing}`,
                    "git log --oneline -5",
                    `git fetch origin ${opts.branchName}`,
                    "# push the local commits above (or intentionally discard them), then Resume",
                  ],
                  fingerprint: await leftoverFingerprint(existing, reason),
                };
              }
              // Proven safe to resync — but the proofs are only a snapshot.
              // Materialize the rewritten tree's blobs FIRST (the long await
              // that used to sit between these checks and a `reset --hard`,
              // silently erasing any edit/commit that landed meanwhile), then
              // re-run the cleanliness and collision checks, and let
              // `resyncCleanWorktreeToRemoteHead` perform the mutation with
              // git's own refusing checkout + CAS branch update (see its doc).
              const materialized = await materializeTreeBlobs(opts.repo, reuseRemoteSha, opts.fetchTimeoutMs);
              if (!materialized.ok) {
                return {
                  kind: "base_unavailable",
                  reason: refreshStopReason(opts.branchName, `resync to origin/${opts.branchName}`, materialized.reason),
                };
              }
              if (!(await isWorktreeClean(existing).catch(() => false))) {
                const reason = refreshStopReason(
                  opts.branchName,
                  "unsafe update",
                  `the checkout at ${existing} has uncommitted or untracked changes, so it was not reset to the rewritten origin/${opts.branchName} ${shortSha(reuseRemoteSha)}`
                );
                return {
                  kind: "conflict",
                  path: existing,
                  reason,
                  recoveryCommands: [`cd ${existing}`, "git status", `# commit or remove the changes, then Resume`],
                  fingerprint: await leftoverFingerprint(existing, reason),
                };
              }
              if (await untrackedConflictsWithTree(existing, reuseRemoteSha)) {
                const reason = refreshStopReason(
                  opts.branchName,
                  "unsafe update",
                  `the checkout at ${existing} has untracked or ignored files the rewritten origin/${opts.branchName} ${shortSha(reuseRemoteSha)} tree would overwrite, so it was not reset to that head`
                );
                return {
                  kind: "conflict",
                  path: existing,
                  reason,
                  recoveryCommands: [`cd ${existing}`, "git status", `# commit or remove the conflicting files, then Resume`],
                  fingerprint: await leftoverFingerprint(existing, reason),
                };
              }
              const resync = await resyncCleanWorktreeToRemoteHead({
                worktreePath: existing,
                branch: opts.branchName,
                expectedSha: localSha,
                remoteSha: reuseRemoteSha,
              });
              if (resync.kind === "refused") {
                const reason = refreshStopReason(
                  opts.branchName,
                  "unsafe update",
                  `${resync.detail}, so it was not reset to the rewritten origin/${opts.branchName} ${shortSha(reuseRemoteSha)}`
                );
                return {
                  kind: "conflict",
                  path: existing,
                  reason,
                  recoveryCommands: [
                    `cd ${existing}`,
                    "git status",
                    "git log --oneline -5",
                    "# preserve the changes above (push or intentionally discard them), then Resume",
                  ],
                  fingerprint: await leftoverFingerprint(existing, reason),
                };
              }
              remoteResync = { fromSha: localSha, toSha: reuseRemoteSha };
            }
          }
        }
        // NOT-917: the remote issue branch can itself still lack the configured base
        // (a no_pr retry pushed nothing), so refresh the checkout against a freshly
        // fetched base before launch — the developer sandbox can neither fetch nor
        // write the shared `.git` to do it.
        let baseRefresh: RetryBaseRefresh | undefined;
        try {
          const tipSha = await revParseHead(existing);
          const plan = await planRetryBaseRefresh({
            repo: opts.repo,
            tipSha,
            baseBranch: opts.baseBranch,
            timeoutMs: opts.fetchTimeoutMs,
            divergentBase: opts.divergentBase,
          });
          if (plan.kind === "failed") {
            return { kind: "base_unavailable", reason: refreshStopReason(opts.branchName, plan.step, plan.reason) };
          }
          // NOT-987: an ordinary retry merges the fetched base here before launch —
          // the sandbox can neither fetch nor write the shared `.git` to do it itself.
          // A genuine conflict aborts back to `tipSha` clean and holds as before.
          // `"integrate"` rounds fall through and launch on the preserved branch.
          if (plan.kind === "divergent" && (opts.divergentBase ?? "stop") === "stop") {
            // Re-checked right before touching the checkout: never merge over dirt.
            if (!(await isWorktreeClean(existing))) {
              const reason = refreshStopReason(
                opts.branchName,
                "unsafe update",
                `the checkout at ${existing} has uncommitted or untracked changes, so origin/${opts.baseBranch} ${shortSha(plan.baseSha)} was not merged into it`
              );
              return {
                kind: "conflict",
                path: existing,
                reason,
                recoveryCommands: [`cd ${existing}`, "git status", `# commit or remove the changes, then Resume`],
                fingerprint: await leftoverFingerprint(existing, reason),
              };
            }
            const attempt = await attemptRetryBaseMerge({
              worktreePath: existing,
              baseSha: plan.baseSha,
              tipSha,
              timeoutMs: opts.fetchTimeoutMs,
            });
            if (attempt.kind === "conflict") {
              return await divergentRefreshConflict({
                path: existing,
                branch: opts.branchName,
                baseBranch: opts.baseBranch,
                tipSha,
                baseSha: plan.baseSha,
                mergeDetail: attempt.detail,
              });
            }
            if (attempt.kind === "failed") {
              // Operational failure, no unmerged paths, checkout already
              // restored to the clean original tip by the helper: defer like
              // a failed base fetch instead of holding for a human.
              return {
                kind: "base_unavailable",
                reason: refreshStopReason(opts.branchName, `merge origin/${opts.baseBranch}`, attempt.detail),
              };
            }
            baseRefresh = {
              fromSha: tipSha,
              toSha: attempt.mergeSha,
              baseRef: plan.baseRef,
              materializedObjects: plan.materializedObjects,
            };
          }
          if (plan.kind === "advance") {
            // Re-checked right before touching the checkout: never fast-forward over dirt.
            if (!(await isWorktreeClean(existing))) {
              const reason = refreshStopReason(
                opts.branchName,
                "unsafe update",
                `the checkout at ${existing} has uncommitted or untracked changes, so it was not fast-forwarded to ${opts.baseBranch} ${shortSha(plan.baseSha)}`
              );
              return {
                kind: "conflict",
                path: existing,
                reason,
                recoveryCommands: [`cd ${existing}`, "git status", `# commit or remove the changes, then Resume`],
                fingerprint: await leftoverFingerprint(existing, reason),
              };
            }
            await git(existing, ["merge", "--ff-only", "-q", plan.baseSha]);
            const after = await revParseHead(existing);
            if (after !== plan.baseSha) {
              throw new Error(`HEAD is ${shortSha(after)} after the fast-forward, expected ${shortSha(plan.baseSha)}`);
            }
            baseRefresh = { fromSha: tipSha, toSha: plan.baseSha, baseRef: plan.baseRef, materializedObjects: plan.materializedObjects };
          }
        } catch (err) {
          return {
            kind: "base_unavailable",
            reason: refreshStopReason(opts.branchName, `fast-forward to ${opts.baseBranch}`, (err as Error).message),
          };
        }
        return {
          kind: "reused",
          path: tryRealpath(existing),
          ...(salvage ? { salvage } : {}),
          ...(baseRefresh ? { baseRefresh } : {}),
          ...(remoteResync ? { remoteResync } : {}),
        };
      }
      if (state === "dirty_or_unpushed") {
        const base = `A previous developer worktree for branch ${opts.branchName} still holds it at ${existing} with uncommitted changes.`;
        const reason = salvageFailure
          ? `${base} Automatic salvage of dead session ${deadPredecessor}'s work failed and the checkout was preserved (not removed or reset): ${salvageFailure}`
          : salvage
            ? `${base} Salvage tip ${salvage.commitSha.slice(0, 7)} landed but the checkout is still dirty.`
            : base;
        return {
          kind: "conflict",
          path: existing,
          reason,
          recoveryCommands: [
            `cd ${existing}`,
            "git status",
            "git log --oneline -5",
            `# once the work there is safe (pushed or intentionally discarded): git -C ${opts.repo} worktree remove ${existing} --force`,
          ],
          fingerprint: await leftoverFingerprint(existing, reason),
        };
      }
      // inspectLeftoverWorktree reports "missing" for ANY `git status` failure, not just a
      // deleted directory (a review round flagged this: a corrupt/unreadable checkout that's
      // still on disk and still registered would otherwise be silently reinterpreted as a
      // harmless stale entry, pruned as a no-op, and immediately re-collide on the `addWorktree`
      // below — a narrower repeat of the exact loop this function exists to close). Only a
      // truly gone directory is safe to treat as a stale administrative entry.
      if (fs.existsSync(existing)) {
        const reason = `A previous developer worktree for branch ${opts.branchName} exists at ${existing} but its status could not be determined.`;
        return {
          kind: "conflict",
          path: existing,
          reason,
          recoveryCommands: [
            `cd ${existing}`,
            "git status",
            `# once resolved: git -C ${opts.repo} worktree remove ${existing} --force`,
          ],
          fingerprint: await leftoverFingerprint(existing, reason),
        };
      }
    }
    // Clear stale registrations (e.g. a vanished checkout at the target path) before the
    // add — every refusal path above has already returned without mutating anything.
    await pruneWorktrees(opts.repo);
    // NOT-197: a fresh issue branch starts from the freshly fetched
    // `origin/<baseBranch>` tip — never the cached clone's possibly-stale local base.
    // A failed fetch returns `base_unavailable` (no branch is created) instead of
    // silently falling back to the stale local branch.
    if (opts.reuseBranch) {
      const reused = await fetchReuse();
      if (!reused.ok) {
        return { kind: "base_unavailable", reason: reused.reason };
      }
      reuseRemoteSha = reused.remoteSha;
    }
    let ref: string;
    let newBranch: string | undefined;
    let baseSha: string | null = null;
    let baseRef: string | null = null;
    if (!opts.reuseBranch) {
      const fresh = await fetchFreshBase(opts.repo, opts.baseBranch, opts.fetchTimeoutMs);
      if (!fresh.ok) {
        return { kind: "base_unavailable", reason: fresh.reason };
      }
      ref = fresh.ref;
      newBranch = opts.branchName;
      baseSha = fresh.sha;
      baseRef = fresh.ref;
    } else if (reuseRemoteSha !== null && !(await branchExists(opts.repo, opts.branchName))) {
      // NOT-219: the remote has the issue branch but the clone has no local ref for
      // it (e.g. round 1 committed on a side branch and never created the local
      // issue branch) — cut it at the fetched `origin/<branch>` tip.
      ref = `origin/${opts.branchName}`;
      newBranch = opts.branchName;
    } else if (reuseRemoteSha === null && !(await branchExists(opts.repo, opts.branchName))) {
      // NOT-362: the reuse path was taken for a branch that exists nowhere — a
      // freshly seeded Linear `branchName` (or `issue-<id>` fallback) has no
      // local ref and the remote never saw it (`git worktree add <path>
      // <branch>` would reject the unknown ref). Cut it fresh from the base
      // instead of checking out a branch that does not exist.
      const fresh = await fetchFreshBase(opts.repo, opts.baseBranch, opts.fetchTimeoutMs);
      if (!fresh.ok) {
        return { kind: "base_unavailable", reason: fresh.reason };
      }
      ref = fresh.ref;
      newBranch = opts.branchName;
      baseSha = fresh.sha;
      baseRef = fresh.ref;
    } else {
      // NOT-219: when the remote tip is known and the local ref is strictly behind
      // it (an ancestor of it), advance the local ref to the pushed tip before
      // checking it out — the repair worktree then starts at HEAD == origin/<branch>.
      // A local ref with commits the remote lacks (ahead or diverged) is preserved
      // untouched when no previously pushed head is known: it is checked out
      // as-is, exactly like the pre-NOT-219 behavior.
      //
      // Local-ahead (no leftover worktree to reset): when origin/<branch> is a
      // strict ancestor of the local ref, the remote was NOT rewritten — local
      // is simply ahead. Push the evaluated local tip (a plain, non-force push,
      // so origin only fast-forwards) and check the ref out as-is below; a
      // rejected push defers as `base_unavailable` for a re-fetch/re-classify
      // on the next retry instead of reporting a spurious rewrite.
      //
      // Operator-rewrite resync (no leftover worktree to reset): when the remote
      // was rewritten and the same proofs as the reused path show the local ref
      // holds nothing absent from the remote (HEAD is the last pushed head, or
      // every local-only patch is present remotely), move the local ref to the
      // rewritten tip instead of checking out the stale diverged history.
      // Without a proof, the local ref is still preserved exactly as before —
      // but the round must NOT launch from it: creation is refused as a
      // `conflict` naming `developer_worktree_unpushed_commits` and the local
      // commits (held/needs-human upstream, mirroring the leftover-worktree
      // refusal), so no worktree is created on unpushed divergent commits.
      if (reuseRemoteSha !== null && (await branchExists(opts.repo, opts.branchName))) {
        const localSha = await revParseRef(opts.repo, `refs/heads/${opts.branchName}`);
        if (localSha !== reuseRemoteSha && (await isAncestor(opts.repo, localSha, reuseRemoteSha))) {
          await git(opts.repo, ["update-ref", `refs/heads/${opts.branchName}`, reuseRemoteSha, localSha]);
        } else if (
          localSha !== reuseRemoteSha &&
          opts.lastKnownHeadSha &&
          (await isAncestor(opts.repo, reuseRemoteSha, localSha))
        ) {
          try {
            await git(opts.repo, ["push", "-u", "origin", `${localSha}:refs/heads/${opts.branchName}`], {
              timeout: clampFetchTimeoutMs(opts.fetchTimeoutMs),
            });
          } catch (err) {
            return {
              kind: "base_unavailable",
              reason: refreshStopReason(opts.branchName, `push to origin/${opts.branchName}`, (err as Error).message),
            };
          }
          const afterPush = await revParseRef(opts.repo, `refs/heads/${opts.branchName}`).catch(() => null);
          if (afterPush !== localSha) {
            return {
              kind: "base_unavailable",
              reason: refreshStopReason(
                opts.branchName,
                `push to origin/${opts.branchName}`,
                `the local branch ${opts.branchName} moved from ${shortSha(localSha)} while its local-ahead commits were being pushed, so no worktree was created from it`
              ),
            };
          }
          reuseRemoteSha = localSha;
        } else if (localSha !== reuseRemoteSha && opts.lastKnownHeadSha) {
          const localOnly = await listCommitsOnlyIn(opts.repo, reuseRemoteSha, localSha).catch(() => null);
          const provenByKnownHead =
            !!opts.lastKnownHeadSha && localSha === opts.lastKnownHeadSha.trim().toLowerCase();
          const provenByPatches =
            localOnly !== null &&
            (await localCommitsAllPresentInRemote(opts.repo, reuseRemoteSha, localSha, localOnly).catch(() => false));
          if (provenByKnownHead || provenByPatches) {
            try {
              await git(opts.repo, ["update-ref", `refs/heads/${opts.branchName}`, reuseRemoteSha, localSha]);
            } catch (err) {
              return {
                kind: "base_unavailable",
                reason: refreshStopReason(opts.branchName, `resync to origin/${opts.branchName}`, (err as Error).message),
              };
            }
          } else {
            // No reset proof: the local ref holds commits absent from the
            // rewritten remote. Preserve the ref untouched and refuse before
            // creating a worktree — checking it out as-is would launch the
            // next round on those unpushed divergent commits (the NOT-1754
            // re-divergence, via a fresh checkout instead of a leftover).
            // `path` is the shared clone, as in the no-checkout divergent-base
            // conflict: there is no developer checkout to point at.
            const named = localOnly
              ? localOnly.slice(0, 20).map((c) => `${c.sha} ${c.subject}`.trim()).join(", ")
              : "(the local commits could not be listed)";
            const extra = localOnly && localOnly.length > 20 ? ` (and ${localOnly.length - 20} more)` : "";
            const reason =
              `${DEVELOPER_WORKTREE_UNPUSHED_COMMITS_REASON}: branch ${opts.branchName} was rewritten on the remote ` +
              `(origin/${opts.branchName} is at ${shortSha(reuseRemoteSha)}, not a descendant of the local branch at ${shortSha(localSha)}), and the local branch ref holds ${localOnly?.length ?? "unknown"} commit(s) not present on the remote branch: ${named}${extra}. ` +
              `The resync was refused, no developer worktree was created, and the local branch ref was left untouched, so no local work is lost.`;
            return {
              kind: "conflict",
              path: opts.repo,
              reason,
              recoveryCommands: [
                `git -C ${opts.repo} log --oneline origin/${opts.branchName}..${opts.branchName}`,
                `# push the local commits above (or intentionally discard them), then Resume`,
              ],
              fingerprint: sha256Hex([tryRealpath(opts.repo), reason, localSha, reuseRemoteSha, opts.branchName]),
            };
          }
        }
      }
      ref = opts.branchName;
      newBranch = undefined;
    }
    // NOT-917: a reused branch (local, or cut at origin/<branch>) can still lack the
    // configured base — refresh it before the checkout exists, so `worktree add` itself
    // already lands on the base with every blob present. Fresh cuts above start at the
    // fetched base and need nothing.
    let baseRefresh: RetryBaseRefresh | undefined;
    // NOT-987: a divergent ordinary retry merges after its checkout is created
    // below (there is no owned worktree to merge in yet); `"integrate"` launches
    // on the preserved branch instead.
    let pendingMerge: {
      tipSha: string;
      baseSha: string;
      baseRef: string;
      materializedObjects: number;
    } | null = null;
    if (opts.reuseBranch && baseRef === null) {
      const tipSha = await revParseRef(opts.repo, newBranch ? ref : `refs/heads/${opts.branchName}`);
      const plan = await planRetryBaseRefresh({
        repo: opts.repo,
        tipSha,
        baseBranch: opts.baseBranch,
        timeoutMs: opts.fetchTimeoutMs,
        divergentBase: opts.divergentBase,
      });
      if (plan.kind === "failed") {
        return { kind: "base_unavailable", reason: refreshStopReason(opts.branchName, plan.step, plan.reason) };
      }
      if (plan.kind === "divergent" && (opts.divergentBase ?? "stop") === "stop") {
        pendingMerge = {
          tipSha,
          baseSha: plan.baseSha,
          baseRef: plan.baseRef,
          materializedObjects: plan.materializedObjects,
        };
      }
      if (plan.kind === "advance") {
        if (newBranch) {
          ref = plan.baseSha;
        } else {
          try {
            // Compare-and-swap on the tip just classified: only ever a fast-forward.
            await git(opts.repo, ["update-ref", `refs/heads/${opts.branchName}`, plan.baseSha, tipSha]);
          } catch (err) {
            return {
              kind: "base_unavailable",
              reason: refreshStopReason(opts.branchName, `fast-forward to ${opts.baseBranch}`, (err as Error).message),
            };
          }
        }
        baseRefresh = { fromSha: tipSha, toSha: plan.baseSha, baseRef: plan.baseRef, materializedObjects: plan.materializedObjects };
      }
    }
    const worktreePath =
      opts.worktreePath ?? roleWorktreePath(opts.repo, opts.sessionId, "developer");
    ensureParentDir(worktreePath);
    await addWorktree({
      repo: opts.repo,
      path: worktreePath,
      ref,
      detach: false,
      newBranch,
    });
    // NOT-987: the checkout just created at the divergent tip is clean by
    // construction, so the pending base merge can run in it directly. On
    // conflict the attempt is aborted inside the helper; removing this
    // just-created checkout then restores the no-checkout state a stopped
    // launch previously left, and the conflict points at the shared clone.
    if (pendingMerge !== null) {
      const attempt = await attemptRetryBaseMerge({
        worktreePath,
        baseSha: pendingMerge.baseSha,
        tipSha: pendingMerge.tipSha,
        timeoutMs: opts.fetchTimeoutMs,
      });
      if (attempt.kind === "conflict") {
        let conflictPath = opts.repo;
        try {
          await removeWorktree({ repo: opts.repo, path: worktreePath });
          await pruneWorktrees(opts.repo);
        } catch {
          conflictPath = tryRealpath(worktreePath);
        }
        return await divergentRefreshConflict({
          path: conflictPath,
          branch: opts.branchName,
          baseBranch: opts.baseBranch,
          tipSha: pendingMerge.tipSha,
          baseSha: pendingMerge.baseSha,
          mergeDetail: attempt.detail,
        });
      }
      if (attempt.kind === "failed") {
        // Operational failure, no unmerged paths: the helper already restored
        // this just-created checkout to the clean original tip. Removing it
        // restores the no-checkout state, then defer like a failed base fetch
        // instead of holding for a human; a later retry recreates the
        // checkout and re-attempts the merge. (If removal itself fails, the
        // clean leftover is simply reused by that later retry.)
        try {
          await removeWorktree({ repo: opts.repo, path: worktreePath });
          await pruneWorktrees(opts.repo);
        } catch {
          // Fall through: still deferred, never launched from here.
        }
        return {
          kind: "base_unavailable",
          reason: refreshStopReason(opts.branchName, `merge origin/${opts.baseBranch}`, attempt.detail),
        };
      }
      baseRefresh = {
        fromSha: pendingMerge.tipSha,
        toSha: attempt.mergeSha,
        baseRef: pendingMerge.baseRef,
        materializedObjects: pendingMerge.materializedObjects,
      };
    }
    return {
      kind: "created",
      path: tryRealpath(worktreePath),
      baseSha,
      baseRef,
      ...(baseRefresh ? { baseRefresh } : {}),
    };
  });
}
