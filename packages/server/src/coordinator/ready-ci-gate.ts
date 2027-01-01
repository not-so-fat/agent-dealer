// packages/server/src/coordinator/ready-ci-gate.ts
//
// 2026-12-03-gha-budget: promotion is split from merge.
//
// The CI baseline skips every job on draft PRs and runs the real verify on the
// `ready_for_review` event. A skipped check reads as success to Dealer, so the
// draft head's rollup is all-green while nothing was verified. Marking the PR
// ready and immediately squash-merging (the pre-split `realMergePr`) would
// therefore merge on that skipped snapshot before the ready-head run had even
// been queued.
//
// This gate runs between reviewer approve and `gh pr merge`:
//
//   1. Read the PR. The head must still be the reviewed head (exact SHA).
//   2. Read the base ref's workflows that run on `ready_for_review`
//      ("draft-gated"). Unknown reads as draft-gated (fail closed). Repos whose
//      workflows do not run on ready keep today's behavior: their draft run is
//      the real run, so promotion triggers nothing worth waiting for. The
//      ready-triggered workflows *without* a `paths`/`paths-ignore` filter on
//      `pull_request` (this repo: `CI`) are the *required* ready-head
//      workflows — they always run on promotion, so their absence means CI has
//      not been observed yet. Path-filtered ones (`Visual`) may legitimately
//      not run and are only checked when they appear.
//   3. Draft-gated + draft: snapshot the Actions run ids that already exist for
//      the head (the draft runs), record them durably in an
//      `auto_merge.ready_promoted` event, then `gh pr ready`.
//   4. Poll the existing Actions runs for that exact head until every
//      required workflow has a fresh run (not in the pre-promotion snapshot)
//      that completed success/neutral, and every visible fresh run has
//      completed without failing. A completed failing run holds promptly on
//      the poll that observes it, even while another fresh run is still
//      pending — it is never deferred to (or misreported as) a timeout.
//      Run listing is eventually consistent, so an unrelated fresh green
//      run never authorizes the merge while a required workflow's run is
//      absent or pending; a pre-promotion (skipped) run never can.
//      Unknown/empty required sets hand off (fail closed).
//   5. Re-read the head; the caller merges with `--match-head-commit`.
//
// Failure is a bounded operator handoff: a failed fresh run, Actions never
// starting one inside the bound, an unreadable runs API, or a moved head all
// return a non-proceed outcome that the caller escalates. NOT-1025 raised the
// window (45m by default in auto-merge.ts); NOT-1044 keeps polling the same
// fresh required run past that window: a required run already queued or
// in-progress at the deadline is tracked by id and head, failures and success
// are still evaluated on every poll at the normal cadence, and a different
// run cannot substitute for the tracked one. Missing runs and unavailable
// evidence keep the original window — past the window, extension requires
// every required workflow to be covered on the current poll by either its
// pinned pending run or an authorizing green result, so a pending run for
// one workflow never covers another workflow that never started or whose
// only fresh run completed skipped. Past the window a tracked pending run
// holds only once it has shown no genuine progress (first observation,
// then a status/conclusion change for that same run or job advancement
// within that run) for the
// stall bound (`READY_CI_STALL_TIMEOUT_MS`, default 90m); repeated identical
// reads and unrelated runs never reset that clock. This module never reruns,
// dispatches, or pushes — it only reads runs and promotes the PR.
//
// NOT-1050: promotion history is no longer CI eligibility. The snapshot is
// taken only for an actual draft promotion (never for an already-ready PR),
// and every gated candidate — promoted here, recovered, or a repair/base-sync
// push onto an already-ready PR — waits for the required runs green on the
// exact approved SHA. An already-ready new SHA has no snapshot, so its
// qualifying push run (even one completed before finalize entered) counts.
// Before promotion, again after promotion and before any wait, and again
// after a green wait, the latest base tip must be an ancestor of the head:
// stale yields `base_stale`
// (the caller syncs once within the post-approval budget and re-reviews),
// unknown ancestry fails closed. A failed/cancelled fresh run re-reads the
// head before classification, so a base push that replaced the tracked head
// (its run cancelled by concurrency) is `head_moved`, never `ci_failed`;
// same-head red keeps today's prompt `ci_failed`.
//
// NOT-1406: a concurrency-cancelled run at the ready head is not red CI.
// Two `pull_request` events at the same head can make the workflow's
// concurrency group cancel the first run while its duplicate passes at that
// exact head; the cancelled run then never counts as a failure and the
// successful duplicate counts for its workflow (even when the cancelled run
// was the one first observed pending). A workflow whose only fresh run(s)
// at the head are cancelled never reports "Ready-head CI failed"/red: the
// gate keeps waiting for a fresh run inside the window, and at the deadline
// reports the run as cancelled (`ci_unavailable`), so an operator retry can
// pick up a later run. A genuinely failed (non-cancelled) run at the head
// still holds promptly as `ci_failed`, and a cancelled run whose head has
// moved still routes as `head_moved`.
//
// NOT-1060: every PR view also reads `baseRefName`, and the live target must
// still equal the approved branch (`opts.baseRef`) — at entry (before any
// promotion), on the wait's re-reads, and after a green wait. A maintainer
// retargeting the PR after publication otherwise escapes the saved-branch
// ancestry check entirely: an earlier green run from the old target, or a
// saved branch with no ready workflows, would merge a head that was never
// approved against its live target. Missing or changed identity is
// `base_mismatch` (the caller holds at needs_human; no sync follows it).
//
// NOT-1543: tree-equivalence exemption to the ancestry check above. When
// the latest base tip is not an ancestor of the head but merging the tip
// into the head produces exactly the head's tree (`git merge-tree
// --write-tree` equals `<head>^{tree}`), landing the head produces the
// tested tree, so the gate proceeds instead of forcing a sync + full CI
// cycle whose result tree is identical. The merge site re-verifies the
// same equivalence immediately before the pinned merge, so a base landing
// in between (which changes the merge result) still routes to the
// stale-base sync. A conflicted or different result tree, or an
// undeterminable comparison (null — e.g. git older than 2.38 lacks
// merge-tree --write-tree), keeps the NOT-1050 stale-base behavior
// exactly: sync and re-test; it never degrades to an 'unknown' hold.
//
// Crash/retry safety: the pre-promotion snapshot lives in a workflow event, so
// a re-entry after `gh pr ready` (crash recovery, or the operator's
// retry_merge) resumes the same wait for the same head instead of treating the
// now-non-draft PR as already verified.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseAllDocuments } from "yaml";
import {
  GithubCredentialError,
  githubCredentialChildEnv,
  isGithubCredentialRefusal,
  mergeGithubCredentialChildEnv,
  redactGithubSecrets,
  resolveGithubRepoCredential,
} from "@agent-dealer/shared";
import { fetchRemoteBase } from "../adapters/git-worktree.js";
import {
  boundGithubCredentialForRepo,
  runWithGithubCredential,
  withGithubCredentialEnv,
} from "../adapters/credential-context.js";
import { appendWorkflowEvent, listWorkflowEventsForIssue } from "../repository/workflow-events.js";

const run = promisify(execFile);

/** Bound each `gh` read/promotion. Mirrors `GH_MERGE_TIMEOUT_MS` (no import: auto-merge imports this module). */
export const READY_CI_GH_TIMEOUT_MS = 20_000;

export const READY_PROMOTED_EVENT = "auto_merge.ready_promoted" as const;

/**
 * NOT-1044: default stall bound for a tracked pending ready-head run past
 * the normal wait window. `READY_CI_STALL_TIMEOUT_MS` overrides it; unset or
 * invalid (non-positive-integer) values fall back to this default.
 */
export const READY_CI_DEFAULT_STALL_TIMEOUT_MS = 5_400_000;

/** Statuses that mean a run is still pending (queued or running) rather than decided. */
const PENDING_STATUSES = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);

function resolveStallTimeoutMs(value: number | undefined): number {
  return value !== undefined && Number.isInteger(value) && value > 0
    ? value
    : READY_CI_DEFAULT_STALL_TIMEOUT_MS;
}

export interface ReadyCiPrView {
  isDraft: boolean;
  headSha: string;
  state: string;
  /**
   * NOT-1060: the PR's live base branch (`baseRefName`). The production
   * adapter always sends a string or null (null = the field was absent —
   * missing identity, which fails closed). Optional only so pre-NOT-1060
   * test fakes keep compiling; an absent (`undefined`) value skips the
   * identity check exactly like those fakes did before it existed.
   */
  baseRefName?: string | null;
}

export interface ReadyCiRun {
  id: number;
  status: string | null;
  conclusion: string | null;
  event: string | null;
  name: string | null;
}

/** One job of a tracked pending run, as read for stall-progress detection. */
export interface ReadyCiJob {
  id: number;
  name: string | null;
  status: string | null;
  conclusion: string | null;
}

/**
 * NOT-1044: stable signature of a run's jobs (sorted by id, then name).
 * A run commonly stays `in_progress` while individual jobs start or finish,
 * so a signature change here is genuine progress even when the run-level
 * status/conclusion never moves; identical job reads never change it.
 */
function jobsSignatureOf(jobs: ReadyCiJob[]): string {
  return [...jobs]
    .sort((a, b) => a.id - b.id || String(a.name ?? "").localeCompare(String(b.name ?? "")))
    .map((j) => `${j.id}:${j.name ?? ""}:${j.status ?? ""}:${j.conclusion ?? ""}`)
    .join(",");
}

/** The `gh`/git reads the gate needs — a seam so tests never shell out. */
export interface ReadyCiGh {
  /** Throws on any `gh` failure. */
  viewPr(opts: { cwd: string; repo?: string; number: number }): Promise<ReadyCiPrView>;
  /** Throws on any `gh` failure (callers decide which are fatal). */
  markReady(opts: { cwd: string; repo?: string; number: number }): Promise<void>;
  /** Actions runs for exactly `headSha`. Throws on any `gh` failure. */
  listRunsForHead(opts: { cwd: string; repo?: string; headSha: string }): Promise<ReadyCiRun[]>;
  /**
   * Jobs of one run, for stall-progress detection. Optional: implementations
   * without it fall back to run-level status/conclusion progress only.
   * Throws on any `gh` failure (the gate then keeps the last known jobs
   * signature — a failed read is neither progress nor a change).
   */
  listJobsForRun?(opts: { cwd: string; repo?: string; runId: number }): Promise<ReadyCiJob[]>;
  /** Base-ref workflows that run on `ready_for_review`. null = unknown. */
  readyWorkflows(opts: { cwd: string; repo?: string; baseSha: string | null }): Promise<ReadyWorkflow[] | null>;
  /**
   * NOT-1050: the latest observed base tip for `baseRef`, or null when it
   * cannot be observed (unknown ancestry — the gate then fails closed).
   * Optional only so pre-NOT-1050 test fakes keep compiling; the production
   * adapter always implements it, and an absent pair skips the ancestry
   * check exactly like those fakes did before this gate existed.
   */
  latestBaseTip?(opts: { cwd: string; repo?: string; baseRef: string }): Promise<string | null>;
  /**
   * NOT-1050: whether `ancestor` is an ancestor of `descendant` — true/false,
   * or null when ancestry cannot be determined (unknown — fail closed).
   * Throws are treated by the gate as unknown as well.
   */
  isAncestor?(opts: { cwd: string; repo?: string; ancestor: string; descendant: string }): Promise<boolean | null>;
  /**
   * NOT-1543: whether merging `baseSha` into `headSha` produces exactly
   * `headSha`'s tree — true/false, or null when it cannot be determined
   * (unknown — fail closed). Optional only so pre-NOT-1543 test fakes keep
   * compiling; an absent seam skips the tree-equivalence exemption exactly
   * like those fakes did before it existed. Production always implements
   * it ({@link mergeTreeMatchesHeadTree}).
   */
  mergeResultTreeMatchesHead?(opts: {
    cwd: string;
    repo?: string;
    baseSha: string;
    headSha: string;
  }): Promise<boolean | null>;
}

/** A base-ref workflow that runs on `pull_request` `ready_for_review`. */
export interface ReadyWorkflow {
  /** Actions `workflowName`: the top-level `name:`, else the file path (GitHub's fallback). */
  name: string;
  /** Has a `paths`/`paths-ignore` filter on `pull_request`, so it may not run at all. */
  pathFiltered: boolean;
}

export type ReadyCiOutcome =
  | { kind: "proceed"; headSha: string | null; waited: boolean; baseSha?: string | null }
  | {
      kind: "ci_failed" | "ci_unavailable" | "head_moved" | "gh_failed";
      reason: string;
      headSha: string | null;
    }
  /**
   * NOT-1050: the latest observed base tip is known and is NOT an ancestor
   * of the approved head (even though the merge may be conflict-free). The
   * caller syncs the base once within the shared post-approval budget,
   * invalidates this approval/CI, and re-reviews the synced head; a spent
   * budget holds for a human instead of pushing again.
   */
  | { kind: "base_stale"; reason: string; headSha: string; baseSha: string }
  /**
   * NOT-1060: the PR's live base target (`baseRefName`) is missing or is no
   * longer the approved base branch — a maintainer retargeted the PR after
   * publication. The saved-branch ancestry/workflow reads cannot detect
   * this, and an earlier green run (or a saved branch with no workflows)
   * must not authorize merging onto a target the approval never covered.
   * The caller holds for a human; there is no promotion, wait, or merge.
   */
  | { kind: "base_mismatch"; reason: string; headSha: string };

const OK_CONCLUSIONS = new Set(["success", "neutral"]);
/** `skipped` is neither pass nor fail here: a skipped run cannot authorize a merge. */
const NEUTRAL_CONCLUSIONS = new Set(["skipped"]);

function errText(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown; killed?: boolean; signal?: string | null };
  if (e?.killed || e?.signal === "SIGTERM") return `gh timed out after ${READY_CI_GH_TIMEOUT_MS}ms`;
  // NOT-1933 repair: token-shaped material never rides child stderr into a
  // persisted hold reason, whatever seam produced the error.
  if (typeof e?.stderr === "string" && e.stderr.trim()) return redactGithubSecrets(e.stderr.trim(), []);
  return redactGithubSecrets(err instanceof Error ? err.message : String(err), []);
}

/** NOT-1059: YAML comment-only lines carry no indentation and never end a block. */
function isCommentOnlyLine(line: string): boolean {
  return line.trimStart().startsWith("#");
}

/**
 * NOT-1059: whole-document validation runs the real YAML parser — syntax,
 * duplicate keys, unresolved aliases (via `toJS`), exactly one document.
 * Shell scalar contents are never lexed: a valid step such as
 * `run: FLAG="[" ./script` carries unmatched brackets inside quotes and
 * is judged by its parsed structure, not character balance. The shape
 * check below rejects documents YAML allows but the text scan cannot
 * cover (a bare scalar where the `jobs:` mapping belongs). Anything the
 * parser rejects scans as "unknown" (fail closed), never ready.
 */
function parseWorkflow(content: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const docs = parseAllDocuments(content);
    if (docs.length !== 1) return { ok: false };
    const doc = docs[0];
    if (!doc || doc.errors.length > 0) return { ok: false };
    return { ok: true, value: doc.toJS() };
  } catch {
    return { ok: false };
  }
}

function isMappingValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasInvalidWorkflowShape(value: unknown): boolean {
  if (!isMappingValue(value)) return true;
  const jobs = value.jobs;
  if (jobs === undefined) return false;
  if (!isMappingValue(jobs)) return true;
  return Object.values(jobs).some((job) => !isMappingValue(job));
}

type ReadyTriggerScan = "ready" | "not-ready" | "unknown";

/**
 * Scan the `on:` block for `ready_for_review`. Text scan, same style as
 * `workflowHasPullRequestTrigger` elsewhere; leans toward ready (waiting) on
 * ambiguity inside the block.
 *
 * NOT-1059: blank and comment-only lines are skipped before any indentation
 * check. A column-one comment between `push:` and `pull_request:` previously
 * ended the scan, dropped the workflow from discovery, and let finalize
 * merge without ever reading its CI. A block that cannot be scanned
 * confidently — no `on:` key, tab indentation, or a document marker inside
 * the block — is "unknown" so discovery fails closed instead of dropping
 * the workflow.
 *
 * NOT-1059 (repair): the whole document is validated first (see
 * `parseWorkflow` above). Returning "ready" on sight of
 * `ready_for_review` without checking the remainder let an unparseable
 * workflow join the required list, where a green run could authorize the
 * merge. Unparseable documents are always "unknown"; the early returns
 * below are safe only because validation already passed.
 */
function scanReadyTrigger(content: string): ReadyTriggerScan {
  const parsed = parseWorkflow(content);
  if (!parsed.ok || hasInvalidWorkflowShape(parsed.value)) return "unknown";
  const lines = content.split("\n");
  const onIdx = lines.findIndex((l) => /^\s*["']?on["']?\s*:/.test(l));
  if (onIdx < 0) return "unknown";
  // Flow-style triggers can carry the type on the `on:` line itself.
  if (/\bready_for_review\b/.test(lines[onIdx]!.replace(/#.*$/, ""))) return "ready";
  for (let i = onIdx + 1; i < lines.length; i++) {
    const raw = lines[i]!;
    if (!raw.trim() || isCommentOnlyLine(raw)) continue;
    if (/^(---|\.\.\.)(\s|$)/.test(raw)) return "unknown";
    if (/^[ \t]*\t/.test(raw)) return "unknown";
    if (/^\S/.test(raw)) break;
    if (/\bready_for_review\b/.test(raw.replace(/#.*$/, ""))) return "ready";
  }
  return "not-ready";
}

/**
 * Does any workflow in `content` list `ready_for_review` among its
 * `pull_request` activity types? Unparseable blocks read as false here;
 * `baseRefReadyWorkflows` uses the tri-state scan and fails closed on them.
 */
export function workflowRunsOnReadyForReview(content: string): boolean {
  return scanReadyTrigger(content) === "ready";
}

/** Top-level `name:` of a workflow file (what Actions reports as `workflowName`), else null. */
export function workflowName(content: string): string | null {
  for (const line of content.split("\n")) {
    const m = /^name\s*:\s*(.*?)\s*$/.exec(line.replace(/\s+#.*$/, ""));
    if (!m) continue;
    const v = m[1]!.replace(/^(["'])(.*)\1$/, "$2").trim();
    return v || null;
  }
  return null;
}

/** Does the `pull_request` trigger in the `on:` block carry a `paths`/`paths-ignore` filter? */
export function workflowPullRequestPathFiltered(content: string): boolean {
  const lines = content.split("\n");
  const onIdx = lines.findIndex((l) => /^\s*["']?on["']?\s*:/.test(l));
  if (onIdx < 0) return false;
  let prIndent = -1;
  for (let i = onIdx + 1; i < lines.length; i++) {
    const raw = lines[i]!;
    // NOT-1059: comment-only lines never end the block or reset the
    // pull_request indent, whatever column they start at.
    if (isCommentOnlyLine(raw)) continue;
    const line = raw.replace(/#.*$/, "");
    if (!line.trim()) continue;
    if (/^\S/.test(line)) break;
    const indent = line.length - line.trimStart().length;
    if (prIndent >= 0 && indent <= prIndent) prIndent = -1;
    if (prIndent < 0) {
      if (/^\s*pull_request\s*:/.test(line)) prIndent = indent;
      continue;
    }
    if (/^\s*paths(-ignore)?\s*:/.test(line)) return true;
  }
  return false;
}

/**
 * NOT-1933 repair: the gate's own `git` children (ls-tree/show, merge-base,
 * merge-tree, rev-parse) must carry the selected repository credential too.
 * An explicit `repo` resolves here (a configured-but-unusable credential
 * throws before any child spawns); otherwise a flow-bound credential from
 * the async context applies. Ambient repositories spawn exactly as before.
 */
function gateGitEnv(repo?: string): Record<string, string> | undefined {
  if (repo) {
    const { env } = githubCredentialChildEnv(repo);
    return env ? mergeGithubCredentialChildEnv(process.env, env) : undefined;
  }
  return withGithubCredentialEnv(undefined);
}

/** Run `fn` with `repo`'s credential bound to every git child beneath it. */
async function withRepoCredential<T>(repo: string | undefined, fn: () => Promise<T>): Promise<T> {
  return runWithGithubCredential(boundGithubCredentialForRepo(repo), fn);
}

/** Scrub the selected token (literal + token-shaped) from a gate child error in place. */
function scrubGateError(err: unknown, token?: string): unknown {
  if (!(err instanceof Error)) return err;
  const secrets = token ? [token] : [];
  err.message = redactGithubSecrets(err.message, secrets);
  const holder = err as { stderr?: unknown; stdout?: unknown };
  if (typeof holder.stderr === "string") holder.stderr = redactGithubSecrets(holder.stderr, secrets);
  if (typeof holder.stdout === "string") holder.stdout = redactGithubSecrets(holder.stdout, secrets);
  return err;
}

async function baseRefReadyWorkflows(cwd: string, baseSha: string, repo?: string): Promise<ReadyWorkflow[] | null> {
  let listing: string;
  try {
    listing = (
      await run("git", ["ls-tree", "-r", baseSha, "--name-only", ".github/workflows"], {
        cwd,
        timeout: READY_CI_GH_TIMEOUT_MS,
        env: gateGitEnv(repo),
      })
    ).stdout;
  } catch {
    return null;
  }
  const files = listing
    .split("\n")
    .map((s) => s.trim())
    .filter((f) => f && /\.ya?ml$/i.test(f));
  const out: ReadyWorkflow[] = [];
  for (const file of files) {
    let content: string;
    try {
      content = (await run("git", ["show", `${baseSha}:${file}`], { cwd, timeout: READY_CI_GH_TIMEOUT_MS, env: gateGitEnv(repo) }))
        .stdout;
    } catch {
      return null;
    }
    // NOT-1059: an unparseable workflow (no scannable `on:` block) makes the
    // whole discovery unknown — fail closed rather than dropping the file
    // and possibly proceeding with an empty workflow list.
    const scan = scanReadyTrigger(content);
    if (scan === "unknown") return null;
    if (scan === "not-ready") continue;
    out.push({ name: workflowName(content) ?? file, pathFiltered: workflowPullRequestPathFiltered(content) });
  }
  return out;
}

function parseRuns(stdout: string): ReadyCiRun[] {
  const rows = JSON.parse(stdout) as unknown;
  if (!Array.isArray(rows)) throw new Error("gh run list returned non-array JSON");
  const out: ReadyCiRun[] = [];
  for (const raw of rows) {
    const r = raw as Record<string, unknown>;
    if (typeof r.databaseId !== "number") continue;
    const str = (v: unknown) => (typeof v === "string" && v ? v.toLowerCase() : null);
    out.push({
      id: r.databaseId,
      status: str(r.status),
      conclusion: str(r.conclusion),
      event: str(r.event),
      name: typeof r.workflowName === "string" ? r.workflowName : null,
    });
  }
  return out;
}

function parseJobs(stdout: string): ReadyCiJob[] {
  const rows = JSON.parse(stdout) as unknown;
  const jobsRaw =
    rows != null && typeof rows === "object" && !Array.isArray(rows) && Array.isArray((rows as { jobs?: unknown }).jobs)
      ? ((rows as { jobs: unknown[] }).jobs)
      : Array.isArray(rows)
        ? rows
        : null;
  if (jobsRaw == null) throw new Error("gh run view returned no jobs array");
  const out: ReadyCiJob[] = [];
  for (const raw of jobsRaw) {
    const j = raw as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v ? v.toLowerCase() : null);
    out.push({
      id: typeof j.databaseId === "number" ? j.databaseId : typeof j.id === "number" ? j.id : 0,
      status: str(j.status),
      conclusion: str(j.conclusion),
      name: typeof j.name === "string" ? j.name : null,
    });
  }
  return out;
}

/**
 * NOT-1543: tree equivalence between a head and the merge result of the
 * latest base into it. `git merge-tree --write-tree <base> <head>` exits 0
 * with the result tree on a clean merge and 1 (still printing a tree with
 * conflict markers) on conflicts; any other failure is unknown (null).
 * True means landing this head onto that base produces exactly the head's
 * already-tested tree, so ancestry is the only thing missing — the exact
 * situation NOT-1543's speculative batch creates when a predecessor lands
 * as a squash commit whose tree the successor's speculatively synced head
 * already carries. False (conflict, or a different result tree) and null
 * both keep the NOT-1050 stale-base behavior: sync and re-test.
 */
export async function mergeTreeMatchesHeadTree(opts: {
  cwd: string;
  baseSha: string;
  headSha: string;
  timeoutMs?: number;
  /** NOT-1933 repair: repository identity selecting the credential for these git children. */
  repo?: string;
}): Promise<boolean | null> {
  const headTree = await revParseTree(opts.cwd, opts.headSha, opts.timeoutMs, opts.repo).catch(() => null);
  if (headTree === null) return null;
  return mergeTreeEqualsTree({ ...opts, expectedTreeSha: headTree });
}

/**
 * NOT-1543: whether merging `baseSha` into `headSha` produces exactly
 * `expectedTreeSha`. Same null/false contract as
 * {@link mergeTreeMatchesHeadTree}. The speculative-batch landing in
 * auto-merge.ts compares the live merge result against the batch
 * integration prefix tree that the one stack CI run actually tested —
 * a base landing outside the batch changes the result tree, the
 * comparison fails, and the normal stale-base sync owns the PR.
 */
export async function mergeTreeEqualsTree(opts: {
  cwd: string;
  baseSha: string;
  headSha: string;
  expectedTreeSha: string;
  timeoutMs?: number;
  /** NOT-1933 repair: repository identity selecting the credential for these git children. */
  repo?: string;
}): Promise<boolean | null> {
  const timeoutMs = opts.timeoutMs ?? READY_CI_GH_TIMEOUT_MS;
  let stdout: string;
  try {
    stdout = (
      await run("git", ["merge-tree", "--write-tree", opts.baseSha, opts.headSha], {
        cwd: opts.cwd,
        encoding: "utf8",
        timeout: timeoutMs,
        env: gateGitEnv(opts.repo),
      })
    ).stdout;
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    // Exit 1 is git reporting merge conflicts — a proven non-match, not an
    // unknown. Anything else (bad object, no merge-tree support, timeout)
    // proves nothing and fails closed as unknown.
    return code === 1 ? false : null;
  }
  const resultTree = stdout.split("\n")[0]?.trim();
  if (!resultTree) return null;
  return resultTree === opts.expectedTreeSha;
}

async function revParseTree(cwd: string, sha: string, timeoutMs?: number, repo?: string): Promise<string> {
  const { stdout } = await run("git", ["rev-parse", `${sha}^{tree}`], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs ?? READY_CI_GH_TIMEOUT_MS,
    env: gateGitEnv(repo),
  });
  return stdout.trim();
}

/**
 * NOT-1933: bind one repository's credential to a gate `gh` seam — every
 * method receives `repo` only when a credential is actually configured for
 * it (ambient repositories pass through untouched). The bound call then
 * spawns its `gh` children with that repository's `GH_TOKEN` only.
 */
export function readyCiGhForRepo(gh: ReadyCiGh, repo: string | undefined): ReadyCiGh {
  if (!repo || resolveGithubRepoCredential(repo).kind === "ambient") return gh;
  const bind = <T extends object>(fn: ((opts: T) => Promise<unknown>) | undefined) =>
    fn
      ? async (opts: T) => fn({ ...opts, repo })
      : undefined;
  return {
    viewPr: bind(gh.viewPr) as ReadyCiGh["viewPr"],
    markReady: bind(gh.markReady) as ReadyCiGh["markReady"],
    listRunsForHead: bind(gh.listRunsForHead) as ReadyCiGh["listRunsForHead"],
    ...(gh.listJobsForRun
      ? { listJobsForRun: bind(gh.listJobsForRun) as NonNullable<ReadyCiGh["listJobsForRun"]> }
      : {}),
    readyWorkflows: bind(gh.readyWorkflows) as ReadyCiGh["readyWorkflows"],
    ...(gh.latestBaseTip
      ? { latestBaseTip: bind(gh.latestBaseTip) as NonNullable<ReadyCiGh["latestBaseTip"]> }
      : {}),
    ...(gh.isAncestor ? { isAncestor: bind(gh.isAncestor) as NonNullable<ReadyCiGh["isAncestor"]> } : {}),
    ...(gh.mergeResultTreeMatchesHead
      ? {
          mergeResultTreeMatchesHead: bind(gh.mergeResultTreeMatchesHead) as NonNullable<
            ReadyCiGh["mergeResultTreeMatchesHead"]
          >,
        }
      : {}),
  };
}

/**
 * NOT-1933: run one gate `gh` child under `repo`'s credential. A configured
 * refusal surfaces as {@link GithubCredentialError} (the gate's hold reason
 * names the owner, redacted); ambient repositories spawn exactly as before.
 */
async function runGateGh(
  args: string[],
  opts: { cwd: string; repo?: string; timeout?: number }
): Promise<{ stdout: string }> {
  const { env, tokenResolution } = githubCredentialChildEnv(opts.repo ?? null);
  try {
    const result = await run("gh", args, {
      cwd: opts.cwd,
      encoding: "utf8",
      timeout: opts.timeout ?? READY_CI_GH_TIMEOUT_MS,
      ...(env ? { env: mergeGithubCredentialChildEnv(process.env, env) } : {}),
    });
    return { stdout: String(result.stdout) };
  } catch (err) {
    if (tokenResolution) {
      const text = errText(err);
      if (isGithubCredentialRefusal(text)) {
        throw new GithubCredentialError(
          "refused",
          tokenResolution.owner,
          tokenResolution.pattern,
          `GitHub credential for owner ${tokenResolution.owner} (${tokenResolution.owner}/${tokenResolution.repo}, pattern ${tokenResolution.pattern}) was refused by GitHub: ${redactGithubSecrets(text.trim().split("\n")[0] ?? "", [tokenResolution.token]).slice(0, 200)}. No other login was tried.`
        );
      }
    }
    // NOT-1933 repair: a permission/transport error that echoes the selected
    // token must be scrubbed before it leaves this seam into a hold reason.
    throw scrubGateError(err, tokenResolution?.token);
  }
}

export const realReadyCiGh: ReadyCiGh = {
  async viewPr({ cwd, repo, number }) {
    const { stdout } = await runGateGh(
      ["pr", "view", String(number), "--json", "isDraft,headRefOid,state,baseRefName"],
      { cwd, repo }
    );
    const raw = JSON.parse(stdout) as { isDraft?: unknown; headRefOid?: unknown; state?: unknown; baseRefName?: unknown };
    if (typeof raw.headRefOid !== "string" || !raw.headRefOid) throw new Error("gh pr view returned no headRefOid");
    // NOT-1060: missing/empty baseRefName maps to null (missing identity —
    // the gate fails closed), never to undefined (the legacy-fake skip).
    const baseRefName = typeof raw.baseRefName === "string" && raw.baseRefName ? raw.baseRefName : null;
    return { isDraft: raw.isDraft === true, headSha: raw.headRefOid, state: String(raw.state ?? ""), baseRefName };
  },
  async markReady({ cwd, repo, number }) {
    await runGateGh(["pr", "ready", String(number)], { cwd, repo });
  },
  async listRunsForHead({ cwd, repo, headSha }) {
    const { stdout } = await runGateGh(
      ["run", "list", "--commit", headSha, "--limit", "50", "--json", "databaseId,status,conclusion,event,workflowName"],
      { cwd, repo }
    );
    return parseRuns(stdout);
  },
  async listJobsForRun({ cwd, repo, runId }) {
    const { stdout } = await runGateGh(["run", "view", String(runId), "--json", "jobs"], { cwd, repo });
    return parseJobs(stdout);
  },
  readyWorkflows: async ({ cwd, repo, baseSha }) =>
    baseSha ? withRepoCredential(repo, () => baseRefReadyWorkflows(cwd, baseSha, repo)) : null,
  // NOT-1050: latest base tip via the shared fresh-fetch (bounded, never a
  // stale local ref when an origin exists); null = unknown (fail closed).
  // NOT-1933 repair: the fetch runs inside this repo's credential context —
  // `fetchRemoteBase` spawns through the worktree adapter, which only sees
  // a credential bound to the async flow. A refused/missing configured
  // credential propagates (the gate parks naming the owner), never null.
  async latestBaseTip({ cwd, repo, baseRef }) {
    const fresh = await withRepoCredential(repo, () => fetchRemoteBase(cwd, baseRef, READY_CI_GH_TIMEOUT_MS)).catch(
      (err) => {
        if (err instanceof GithubCredentialError) throw err;
        return null;
      }
    );
    return fresh?.ok ? fresh.sha : null;
  },
  // NOT-1050: tri-state ancestry. `git merge-base --is-ancestor` exits 0
  // (ancestor) or 1 (not an ancestor); any other failure (unknown object,
  // unreadable repo) is unknown, never a silent "not an ancestor" — the
  // adapter-level `isAncestor` collapses those, so read the exit code here.
  async isAncestor({ cwd, repo, ancestor, descendant }) {
    try {
      await run("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
        cwd,
        encoding: "utf8",
        timeout: READY_CI_GH_TIMEOUT_MS,
        env: gateGitEnv(repo),
      });
      return true;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      return code === 1 ? false : null;
    }
  },
  // NOT-1543: tree equivalence via `git merge-tree --write-tree` (see
  // mergeTreeMatchesHeadTree). null = unknown (fail closed).
  async mergeResultTreeMatchesHead({ cwd, repo, baseSha, headSha }) {
    return mergeTreeMatchesHeadTree({ cwd, repo, baseSha, headSha, timeoutMs: READY_CI_GH_TIMEOUT_MS });
  },
};

/**
 * The pre-promotion run ids recorded for `headSha`, or null when this head was never promoted by the gate.
 * NOT-1050: the *earliest* record for the head wins, so retries always reuse
 * the original exclusion set taken at promotion — a later duplicate record
 * (there should never be one) can never widen what the wait excludes.
 */
export function readPromotionRecord(issueId: string, headSha: string): number[] | null {
  const events = listWorkflowEventsForIssue(issueId);
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.type !== READY_PROMOTED_EVENT) continue;
    let payload: { headSha?: unknown; preRunIds?: unknown } = {};
    try {
      payload = ev.payloadJson ? (JSON.parse(ev.payloadJson) as typeof payload) : {};
    } catch {
      continue;
    }
    if (payload.headSha !== headSha) continue;
    return Array.isArray(payload.preRunIds) ? payload.preRunIds.filter((n): n is number => typeof n === "number") : [];
  }
  return null;
}

export interface ReadyCiGateOpts {
  issueId: string;
  workflowInstanceId: string;
  round: number | null;
  cwd: string;
  number: number;
  /** The reviewed head. null = no recorded head; the live head is used. */
  expectedHeadSha: string | null;
  baseRef: string;
  /** NOT-1933: issue repository identity selecting its GitHub credential. */
  repo?: string;
  timeoutMs: number;
  /**
   * NOT-1044: past-window stall bound for a tracked pending required run.
   * Optional for direct callers; production passes
   * `readyCiConfig.stallTimeoutMs`. Unset or non-positive-integer falls back
   * to `READY_CI_DEFAULT_STALL_TIMEOUT_MS`.
   */
  stallTimeoutMs?: number;
  intervalMs: number;
  gh?: ReadyCiGh;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function short(sha: string): string {
  return sha.slice(0, 12);
}

const NO_AUTOMATIC_RETRY =
  "The PR stays unmerged; Dealer did not rerun or dispatch Actions and did not push.";

/**
 * NOT-1060: does this view's live base target still match the approved base
 * branch? Returns the hold outcome, or null when the target matches (or the
 * seam does not provide the field — `undefined`, pre-NOT-1060 fakes only;
 * the production adapter sends null for a missing identity, which holds).
 * Applied to every PR view the gate takes: the entry read (before any
 * promotion), the failure-classification re-reads during the wait, and the
 * post-wait read — so a retarget landing at any point in the wait holds
 * instead of merging on the earlier evidence.
 */
function baseIdentityBlocked(
  view: ReadyCiPrView,
  approvedBaseRef: string,
  headSha: string
): Extract<ReadyCiOutcome, { kind: "base_mismatch" }> | null {
  if (view.baseRefName === undefined || view.baseRefName === approvedBaseRef) return null;
  const live = view.baseRefName;
  return {
    kind: "base_mismatch",
    reason:
      live === null || live === ""
        ? `Cannot read the PR base target (baseRefName is missing) to verify it still matches the approved ` +
          `base branch ${approvedBaseRef} for head ${short(headSha)}. ${NO_AUTOMATIC_RETRY} ` +
          `An authorized operator can merge by hand once the PR target and CI for this head are verified.`
        : `PR base target changed from the approved ${approvedBaseRef} to ${live} (baseRefName), so this head ` +
          `was not approved or verified against its live target. ${NO_AUTOMATIC_RETRY} ` +
          `An authorized operator can merge by hand once the PR target and CI for this head are verified.`,
    headSha,
  };
}

/**
 * NOT-1025: human elapsed wait for a hold reason — `0s`, `45s`, `1m 0s`,
 * `12m 27s`. Measured by the caller from the start of the ready-head wait
 * (never from the configured ceiling).
 */
export function formatReadyCiElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

/**
 * Promote the PR (when draft) and wait for existing CI on the exact unchanged
 * head. See the module header for the full contract.
 */
export async function promoteAndAwaitReadyCi(opts: ReadyCiGateOpts): Promise<ReadyCiOutcome> {
  const gh = readyCiGhForRepo(opts.gh ?? realReadyCiGh, opts.repo);
  let view: ReadyCiPrView;
  try {
    view = await gh.viewPr({ cwd: opts.cwd, number: opts.number });
  } catch (err) {
    return { kind: "gh_failed", reason: `gh pr view failed: ${errText(err)}`, headSha: opts.expectedHeadSha };
  }
  // Already merged (crash after merge, or a human merged it): the merge call reports alreadyMerged.
  if (view.state.toUpperCase() === "MERGED") return { kind: "proceed", headSha: null, waited: false };
  // NOT-1060: the live base target must still be the approved branch before
  // any promotion, snapshot, ancestry read, or wait — checked first, so a
  // retargeted PR holds here even when the head is unchanged and an earlier
  // green run (or a workflow-less saved branch) would otherwise authorize.
  const baseBlocked = baseIdentityBlocked(view, opts.baseRef, view.headSha);
  if (baseBlocked) return baseBlocked;
  if (opts.expectedHeadSha && view.headSha !== opts.expectedHeadSha) {
    return {
      kind: "head_moved",
      reason:
        `PR head moved from reviewed ${short(opts.expectedHeadSha)} to ${short(view.headSha)} before merge. ` +
        NO_AUTOMATIC_RETRY,
      headSha: view.headSha,
    };
  }
  const head = view.headSha;
  // NOT-1050: latest-base ancestry, checked before any promotion or wait and
  // (below) again immediately before the merge may proceed. A clean textual
  // merge is not enough: a head missing the latest base tip was never
  // reviewed or verified against it. Seam absent (pre-NOT-1050 test fakes)
  // skips the check; a present seam that cannot answer fails closed.
  type AncestryCheck =
    | { state: "ok"; baseSha: string | null }
    | { state: "stale"; baseSha: string }
    | { state: "unknown"; reason: string };
  const checkAncestry = async (): Promise<AncestryCheck> => {
    if (!gh.latestBaseTip || !gh.isAncestor) return { state: "ok", baseSha: null };
    let tip: string | null;
    try {
      tip = await gh.latestBaseTip({ cwd: opts.cwd, baseRef: opts.baseRef });
    } catch (err) {
      return { state: "unknown", reason: errText(err) };
    }
    if (!tip) return { state: "unknown", reason: `latest ${opts.baseRef} tip could not be read` };
    let ancestor: boolean | null;
    try {
      ancestor = await gh.isAncestor({ cwd: opts.cwd, ancestor: tip, descendant: head });
    } catch (err) {
      return { state: "unknown", reason: errText(err) };
    }
    if (ancestor === null) {
      return { state: "unknown", reason: `ancestry of ${opts.baseRef} tip ${short(tip)} in ${short(head)} could not be determined` };
    }
    if (ancestor) return { state: "ok", baseSha: tip };
    // NOT-1543: the tip is not an ancestor, but merging it into the head may
    // still produce exactly the head's tree (the head already carries the
    // tip's changes tree-wise — e.g. a head synced onto a base whose tip
    // then landed as a squash commit with the same tree). Landing then
    // produces the tested head tree, so the ancestry miss alone does not
    // invalidate this head; the merge site re-verifies the same equivalence
    // immediately before merging. Any other answer — different tree,
    // conflict, or undeterminable (null, e.g. a git too old for
    // merge-tree --write-tree) — keeps the NOT-1050 stale-base path (sync +
    // retest) exactly as before this exemption existed: undeterminable
    // must not turn a previously-'stale' base into an 'unknown' hold.
    if (gh.mergeResultTreeMatchesHead) {
      let matches: boolean | null = null;
      try {
        matches = await gh.mergeResultTreeMatchesHead({ cwd: opts.cwd, baseSha: tip, headSha: head });
      } catch {
        matches = null;
      }
      if (matches === true) return { state: "ok", baseSha: tip };
    }
    return { state: "stale", baseSha: tip };
  };
  const ancestryBlocked = (check: Exclude<AncestryCheck, { state: "ok" }>): ReadyCiOutcome => {
    if (check.state === "stale") {
      return {
        kind: "base_stale",
        reason:
          `Latest ${opts.baseRef} tip ${short(check.baseSha)} is not an ancestor of approved head ${short(head)} ` +
          `(stale base), so this head was not reviewed against the latest base. ${NO_AUTOMATIC_RETRY}`,
        headSha: head,
        baseSha: check.baseSha,
      };
    }
    return {
      kind: "ci_unavailable",
      reason:
        `Cannot verify that the latest ${opts.baseRef} tip is an ancestor of approved head ${short(head)}: ${check.reason}. ` +
        `${NO_AUTOMATIC_RETRY} An authorized operator can merge by hand once ancestry and CI for this head are verified.`,
      headSha: head,
    };
  };

  const before = await checkAncestry();
  if (before.state !== "ok") return ancestryBlocked(before);
  const discover = (baseSha: string | null) => gh.readyWorkflows({ cwd: opts.cwd, baseSha });
  let workflows = await discover(before.baseSha);

  let preRunIds: number[] | null = readPromotionRecord(opts.issueId, head);

  if (view.isDraft) {
    if (workflows?.length !== 0 && preRunIds == null) {
      let pre: ReadyCiRun[];
      try {
        pre = await gh.listRunsForHead({ cwd: opts.cwd, headSha: head });
      } catch (err) {
        return {
          kind: "ci_unavailable",
          reason:
            `Cannot read GitHub Actions runs for ${short(head)} before marking the PR ready: ${errText(err)}. ` +
            NO_AUTOMATIC_RETRY,
          headSha: head,
        };
      }
      preRunIds = pre.map((r) => r.id);
      appendWorkflowEvent({
        issueId: opts.issueId,
        workflowInstanceId: opts.workflowInstanceId,
        workerSessionId: null,
        type: READY_PROMOTED_EVENT,
        actorType: "system",
        stage: "final_review",
        round: opts.round,
        payload: { headSha: head, prNumber: opts.number, preRunIds },
      });
    }
    try {
      await gh.markReady({ cwd: opts.cwd, number: opts.number });
    } catch (err) {
      return { kind: "gh_failed", reason: `gh pr ready failed: ${errText(err)}`, headSha: head };
    }
  }

  // NOT-1050 (repair round 5): re-read latest-base ancestry after any
  // promotion and before any wait (or proceed, for non-gated repos). A base
  // landing while `gh pr ready` was in flight must not start — or sustain —
  // a wait on the now-stale head, only to discover staleness after its CI
  // turns green; this same re-read is the non-gated path's pre-proceed check.
  let current = await checkAncestry();
  if (current.state !== "ok") return ancestryBlocked(current);
  if (current.baseSha !== before.baseSha) workflows = await discover(current.baseSha);

  // Even an ancestor of the approved head can introduce new requirements.
  // Allow one fresh wait after green, then fail closed on continued churn.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (workflows?.length === 0) return { kind: "proceed", headSha: head, waited: false, baseSha: current.baseSha };
    const blocked = await waitForRequiredRuns(opts, gh, head, workflows, preRunIds);
    if (blocked) return blocked;
    const latest = await checkAncestry();
    if (latest.state !== "ok") return ancestryBlocked(latest);
    if (latest.baseSha === current.baseSha) {
      return { kind: "proceed", headSha: head, waited: true, baseSha: latest.baseSha };
    }
    current = latest;
    workflows = await discover(current.baseSha);
  }
  return { kind: "ci_unavailable", headSha: head, reason: "Base kept changing during ready-head CI." };
}

async function waitForRequiredRuns(
  opts: ReadyCiGateOpts,
  gh: ReadyCiGh,
  head: string,
  readyWorkflows: ReadyWorkflow[] | null,
  preRunIds: number[] | null
): Promise<ReadyCiOutcome | null> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;

  const required = [...new Set((readyWorkflows ?? []).filter((w) => !w.pathFiltered).map((w) => w.name))];
  // NOT-1050: a gated, non-draft PR with no promotion record for this head
  // (a repair/base-sync push, a human promotion, or a pre-gate PR) waits
  // below with an empty exclusion set — its qualifying push run counts even
  // if it started or completed before finalize entered. Promotion history
  // no longer doubles as CI eligibility.

  if (required.length === 0) {
    return {
      kind: "ci_unavailable",
      reason:
        (readyWorkflows == null
          ? `Cannot read the ${opts.baseRef} workflows to identify the ready-head CI for ${short(head)}`
          : `No ${opts.baseRef} workflow always runs on ready_for_review (only path-filtered ones), so ` +
            `ready-head CI for ${short(head)} cannot be identified`) +
        `. ${NO_AUTOMATIC_RETRY} An authorized operator can merge by hand once CI for this head is verified.`,
      headSha: head,
    };
  }

  // Promoted-in-this-gate or recovered heads exclude their recorded draft
  // runs; already-ready heads (preRunIds null) exclude nothing — never
  // snapshot their push run away after the fact.
  const pre = new Set(preRunIds ?? []);
  const requiredSet = new Set(required);
  const stallTimeoutMs = resolveStallTimeoutMs(opts.stallTimeoutMs);
  const pollIntervalMs =
    Number.isFinite(opts.intervalMs) && opts.intervalMs > 0 ? opts.intervalMs : 15_000;
  // NOT-1044: elapsed hold time is measured from the start of this wait.
  const waitStartedAt = now();
  const deadline = waitStartedAt + opts.timeoutMs;
  // NOT-1050: re-read the head before classifying a failure. A base push
  // during the wait replaces the tracked head and concurrency-cancels its
  // run — that is `head_moved` (route to re-review), never `ci_failed`
  // (spurious repair/escalation on a head nobody approved anymore). An
  // unreadable re-read proves nothing, so the original verdict stands
  // (still non-proceed: fail closed either way). Same-head red is unchanged.
  const headMovedOutcome = async (context: string): Promise<ReadyCiOutcome | null> => {
    try {
      const after = await gh.viewPr({ cwd: opts.cwd, number: opts.number });
      // NOT-1060: a retarget during the wait holds as base_mismatch even when
      // this re-read was only classifying a failed run — the live target is
      // no longer the approved branch either way.
      const baseBlocked = baseIdentityBlocked(after, opts.baseRef, head);
      if (baseBlocked) return baseBlocked;
      if (after.headSha !== head) {
        return {
          kind: "head_moved",
          reason:
            `PR head moved from ${short(head)} to ${short(after.headSha)} ${context}. ` +
            NO_AUTOMATIC_RETRY,
          headSha: after.headSha,
        };
      }
    } catch {
      // Unreadable head: keep the caller's verdict (never a merge).
    }
    return null;
  };
  // NOT-1044 past-window tracking, keyed by run id for this exact head:
  // `trackedPending` holds the required runs observed queued/in-progress and
  // not yet observed completed; `pinnedIdByName` pins the single run id
  // first observed pending per required workflow — only that run's verdict
  // satisfies the workflow, so a different run can never substitute for it.
  // Genuine progress for a tracked run is its first observation here and then
  // a status/conclusion signature change for that same id, or job advancement
  // within that same run (jobs starting/finishing while the run-level status
  // stays in_progress) — identical polls and unrelated runs never move
  // `lastProgressAt`. `jobsSignature` is the last *successful* jobs read
  // (null until one succeeds); a failed jobs read keeps it unchanged.
  const trackedPending = new Map<
    number,
    { id: number; name: string | null; signature: string; jobsSignature: string | null; lastProgressAt: number }
  >();
  const pinnedIdByName = new Map<string, number>();
  let lastFresh: ReadyCiRun[] = [];
  let lastError: string | null = null;
  let lastReadOk = false;
  // NOT-1406 (review nit): the cancelled-head re-read below only needs to run
  // when the set of cancelled run ids changes — a same-head concurrency
  // cancellation otherwise persists for the whole window and would cost one
  // extra PR read per poll. A head that moves later with the cancelled set
  // unchanged is still caught by the deadline / green-break re-reads.
  let lastCheckedCancelledKey: string | null = null;
  for (;;) {
    try {
      const runs = await gh.listRunsForHead({ cwd: opts.cwd, headSha: head });
      lastError = null;
      lastReadOk = true;
      lastFresh = runs.filter((r) => !pre.has(r.id) && (r.event == null || r.event === "pull_request"));
      const polledAt = now();
      // NOT-1406: release pins for cancelled runs in a separate pass BEFORE
      // the pin loop below. GitHub lists newest runs first, so on the poll
      // where the pinned run is first seen cancelled, the pending duplicate
      // is iterated before the cancelled run — releasing only in the pin
      // loop would skip the duplicate (old pin still present) and pin it
      // only on the next poll, which past the deadline (NOT-1044 past-window
      // tracking) would leave `presentTracked` empty and fall through to a
      // `ci_unavailable` timeout while the duplicate is still running.
      // Releasing here lets the duplicate pin on this same poll. A settled
      // non-cancelled verdict (green or red) keeps its pin exactly as before.
      for (const r of lastFresh) {
        if (r.status === "completed" && r.conclusion === "cancelled") {
          trackedPending.delete(r.id);
          for (const [name, pinnedId] of pinnedIdByName) {
            if (pinnedId === r.id) pinnedIdByName.delete(name);
          }
        }
      }
      for (const r of lastFresh) {
        if (r.status === "completed") {
          trackedPending.delete(r.id);
          continue;
        }
        if (r.name == null || !requiredSet.has(r.name) || !PENDING_STATUSES.has(r.status ?? "")) continue;
        // Pin the first pending run observed for this workflow; a later run
        // for the same workflow is neither tracked nor able to substitute.
        const pinnedId = pinnedIdByName.get(r.name);
        if (pinnedId === undefined) {
          pinnedIdByName.set(r.name, r.id);
        } else if (pinnedId !== r.id) {
          continue;
        }
        const signature = `${r.status}|${r.conclusion ?? ""}`;
        const tracked = trackedPending.get(r.id);
        // Job advancement for this same pinned run is genuine progress even
        // when its run-level status never moves. A failed jobs read keeps the
        // last successful signature: neither progress nor a spurious change
        // when a later read succeeds. The first successful read only sets
        // the baseline — it does not by itself reset the clock.
        let jobsSignature = tracked?.jobsSignature ?? null;
        let jobsAdvanced = false;
        if (gh.listJobsForRun) {
          try {
            const computed = jobsSignatureOf(await gh.listJobsForRun({ cwd: opts.cwd, runId: r.id }));
            jobsAdvanced = jobsSignature !== null && computed !== jobsSignature;
            jobsSignature = computed;
          } catch {
            // Keep the previous jobs signature; verdicts below still apply.
          }
        }
        if (!tracked) {
          trackedPending.set(r.id, { id: r.id, name: r.name, signature, jobsSignature, lastProgressAt: polledAt });
        } else if (tracked.signature !== signature || jobsAdvanced) {
          tracked.signature = signature;
          tracked.name = r.name;
          tracked.jobsSignature = jobsSignature;
          tracked.lastProgressAt = polledAt;
        } else {
          tracked.jobsSignature = jobsSignature;
        }
      }
      // NOT-1025 repair: a completed red run holds promptly on the poll that
      // observes it, even while another fresh run (e.g. path-filtered Visual)
      // is still queued/in-progress. Nesting this under "all fresh completed"
      // delayed the hold to the ceiling and misreported it as a timeout.
      // NOT-1406: a `cancelled` conclusion is excluded — a concurrency
      // cancellation at this head (its duplicate superseded it) is not red
      // CI. Genuinely failed conclusions still hold promptly below.
      const failed = lastFresh.filter(
        (r) =>
          r.status === "completed" &&
          r.conclusion !== "cancelled" &&
          !OK_CONCLUSIONS.has(r.conclusion ?? "") &&
          !NEUTRAL_CONCLUSIONS.has(r.conclusion ?? "")
      );
      if (failed.length > 0) {
        const moved = await headMovedOutcome("while ready-head CI ran (a failed run no longer belongs to the approved head)");
        if (moved) return moved;
        const names = failed.map((r) => `${r.name ?? "run"} #${r.id} (${r.conclusion ?? "no conclusion"})`);
        const elapsed = formatReadyCiElapsed(now() - waitStartedAt);
        return {
          kind: "ci_failed",
          reason:
            `Ready-head CI failed for ${short(head)}: ${names.join(", ")} ` +
            `after waiting ${elapsed} (red CI). ${NO_AUTOMATIC_RETRY}`,
          headSha: head,
        };
      }
      const cancelled = lastFresh.filter((r) => r.status === "completed" && r.conclusion === "cancelled");
      const completed = lastFresh.every((r) => r.status === "completed");
      // NOT-1044: once a required workflow's pending run is pinned, only
      // that exact run id completing green satisfies it — a different run
      // for the same workflow cannot substitute. Workflows never observed
      // pending keep the existing any-green rule.
      const requiredGreen = required.every((name) => {
        const pinnedId = pinnedIdByName.get(name);
        return lastFresh.some(
          (r) =>
            r.name === name &&
            OK_CONCLUSIONS.has(r.conclusion ?? "") &&
            (pinnedId === undefined || r.id === pinnedId)
        );
      });
      if (lastFresh.length > 0 && completed && requiredGreen) break;
      // NOT-1406/NOT-1050: a cancelled run alone never holds as red — the
      // wait continues for a fresh (duplicate) run, and the deadline verdict
      // below reports it as cancelled. But a cancellation because the head
      // moved keeps its existing prompt `head_moved` routing (checked here
      // so it is never delayed to the deadline); on the same head this
      // re-read proves nothing and the wait simply continues. When the
      // green break above fires, the post-wait re-read checks the head.
      // Only re-read when the cancelled id set changed since the last check
      // (see `lastCheckedCancelledKey`): an unchanged same-head cancellation
      // set has already proven the head is still this one.
      if (cancelled.length > 0) {
        const cancelledKey = cancelled.map((r) => r.id).sort((a, b) => a - b).join(",");
        if (cancelledKey !== lastCheckedCancelledKey) {
          lastCheckedCancelledKey = cancelledKey;
          const moved = await headMovedOutcome("while ready-head CI ran (a cancelled run no longer belongs to the approved head)");
          if (moved) return moved;
        }
      }
    } catch (err) {
      lastError = errText(err);
      lastReadOk = false;
    }
    if (now() < deadline) {
      await sleep(Math.max(0, Math.min(pollIntervalMs, deadline - now())));
      continue;
    }
    // NOT-1044: past the normal window, a tracked pending required run keeps
    // the wait alive at the normal cadence. Only sustained inactivity for
    // the stall bound (from first observation or the tracked run's last
    // genuine progress) holds — never a merge, rerun, dispatch, or push.
    // With no tracked pending run (missing run, skipped/unavailable
    // evidence, unreadable API), the original window verdict below stands.
    // Extension also requires the current poll to be a successful read that
    // still shows a tracked run pending — an unreadable or vanished run at
    // the deadline is unavailable evidence, not a stall, and keeps the
    // original window verdict instead of polling on to the stall bound.
    // It further requires every required workflow to be covered on this
    // poll by either its pinned pending run or an authorizing green result
    // (the same pinned-id rule as `requiredGreen` above): mere presence is
    // not coverage — a completed skipped (or otherwise non-green) run for
    // a sibling required workflow is unavailable evidence and keeps the
    // original window, as does a missing run.
    const missingRequired = required.filter((name) => !lastFresh.some((r) => r.name === name));
    const uncoveredRequired = required.filter((name) => {
      const pinnedId = pinnedIdByName.get(name);
      const coveredByPending =
        pinnedId !== undefined &&
        lastFresh.some((r) => r.id === pinnedId && r.name === name && PENDING_STATUSES.has(r.status ?? ""));
      const coveredByGreen = lastFresh.some(
        (r) =>
          r.name === name &&
          OK_CONCLUSIONS.has(r.conclusion ?? "") &&
          (pinnedId === undefined || r.id === pinnedId)
      );
      return !coveredByPending && !coveredByGreen;
    });
    const presentTracked = lastReadOk
      ? [...trackedPending.values()].filter((t) =>
          lastFresh.some((r) => r.id === t.id && PENDING_STATUSES.has(r.status ?? ""))
        )
      : [];
    if (presentTracked.length > 0 && uncoveredRequired.length === 0) {
      const current = now();
      const stale = presentTracked
        .filter((t) => current - t.lastProgressAt >= stallTimeoutMs)
        .sort((a, b) => a.lastProgressAt - b.lastProgressAt)[0];
      if (stale) {
        const moved = await headMovedOutcome("while ready-head CI ran (the tracked run stalled on a superseded head)");
        if (moved) return moved;
        const inactive = formatReadyCiElapsed(current - stale.lastProgressAt);
        const elapsed = formatReadyCiElapsed(current - waitStartedAt);
        return {
          kind: "ci_unavailable",
          reason:
            `Ready-head CI stalled for ${short(head)}: ${stale.name ?? "run"} run #${stale.id} ` +
            `for head ${short(head)} showed no progress for ${inactive} ` +
            `(inactive ${inactive}, stall bound ${formatReadyCiElapsed(stallTimeoutMs)}), ` +
            `after waiting ${elapsed} past the ${Math.round(opts.timeoutMs / 60_000)} min ready-head window` +
            `${lastError ? `; last Actions read failed: ${lastError}` : ""} (stalled CI, not a failed check). ` +
            `${NO_AUTOMATIC_RETRY} ` +
            `An authorized operator can merge by hand once CI for this head is verified.`,
          headSha: head,
        };
      }
      await sleep(pollIntervalMs);
      continue;
    }
    const movedOnTimeout = await headMovedOutcome("while ready-head CI ran without finishing green");
    if (movedOnTimeout) return movedOnTimeout;
    const minutes = Math.round(opts.timeoutMs / 60_000);
    const elapsed = formatReadyCiElapsed(now() - waitStartedAt);
    // NOT-1406: when a required workflow's only fresh run(s) at this head
    // were cancelled, the deadline verdict reports them as cancelled —
    // never as a failed/red check. (A genuinely failed run would already
    // have held promptly as `ci_failed` above.)
    const cancelledAtTimeout = lastFresh.filter(
      (r) => r.status === "completed" && r.conclusion === "cancelled" && r.name != null && requiredSet.has(r.name)
    );
    const cancelledNote =
      cancelledAtTimeout.length > 0
        ? `; ${cancelledAtTimeout.map((r) => `${r.name} #${r.id} (cancelled)`).join(", ")} reported as cancelled, not a failed check`
        : "";
    const what =
      lastFresh.length === 0
        ? `GitHub Actions did not start a ready-head run for ${short(head)} within ${minutes} min ` +
          `(draft runs were skipped and cannot authorize the merge)`
        : missingRequired.length > 0
          ? `GitHub Actions did not start a ready-head run of ${missingRequired.join(", ")} for ${short(head)} ` +
            `within ${minutes} min (other workflows' runs cannot authorize the merge)`
          : `the ready-head run of ${required.join(", ")} for ${short(head)} did not finish green within ${minutes} min`;
    return {
      kind: "ci_unavailable",
      reason:
        `${what} — timed out after waiting ${elapsed} without green (timeout expiry, not a failed check)` +
        `${cancelledNote}` +
        `${lastError ? `; last Actions read failed: ${lastError}` : ""}. ${NO_AUTOMATIC_RETRY} ` +
        `An authorized operator can merge by hand once CI for this head is verified.`,
      headSha: head,
    };
  }

  // The head must not have moved while CI ran — the merge is pinned to it too.
  // NOT-1060: the live base target must also still be the approved branch
  // after the green wait, before the caller may merge.
  try {
    const after = await gh.viewPr({ cwd: opts.cwd, number: opts.number });
    const baseBlocked = baseIdentityBlocked(after, opts.baseRef, head);
    if (baseBlocked) return baseBlocked;
    if (after.headSha !== head) {
      return {
        kind: "head_moved",
        reason: `PR head moved from ${short(head)} to ${short(after.headSha)} while ready-head CI ran. ${NO_AUTOMATIC_RETRY}`,
        headSha: after.headSha,
      };
    }
  } catch (err) {
    return { kind: "gh_failed", reason: `gh pr view failed: ${errText(err)}`, headSha: head };
  }
  return null;
}
