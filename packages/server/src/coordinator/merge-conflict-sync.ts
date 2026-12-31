// packages/server/src/coordinator/merge-conflict-sync.ts
//
// NOT-310: when an approved PR cannot merge because the base moved ("not
// mergeable"), resolve it in the merge path instead of escalating with no way
// forward: bring the PR branch up to date with the base in a coordinator-owned
// worktree, wait for checks, and retry the merge once. A textual conflict
// stages the conflicted merge (`git add -A`) and commits it with both parents
// and its markers intact — never pushed — so the one developer repair round is
// pinned to that exact merge commit (`mergeCommitSha` on the directive): the
// worker starts on the merge, resolves the markers in the listed files, runs
// the suite and commits, with no fetch or re-merge of its own (a Runner
// worker has neither). A still-conflicting merge after that round escalates
// once with the file list. NOT-1384: a head still carrying markers is
// rejected before it can publish (Runner import and the developer push both
// scan with `git diff --check` plus a file-content scan).
//
// "Not mergeable" is broader than staleness (branch policy, dismissed
// approvals), so a retry that still fails only earns the repair round when the
// base actually advanced past the synced tip — otherwise the branch is already
// up to date and Dealer escalates directly with the retry's reason instead of
// spending a round on a false "base moved". Note the sync push itself can
// dismiss the approval the merge depended on in repos with dismiss-stale-
// approvals; that retry failure then takes this same direct-escalation path.
//
// NOT-354 adds a second entry point, `checks_wait`: a developer PR that conflicts
// with its base while Dealer waits for CI never gets checks (GitHub creates no
// merge ref), so the developer effect runs this same sync instead of deferring
// "Waiting for CI (queued)" forever. That entry stops at the push (no checks
// poll, no merge retry — the deferred CI wait re-polls the pushed head) and does
// not queue the repair round itself: the effect still holds its work item's
// lease, so applyCompletion queues it through {@link queueConflictRepairRound}
// while finishing that item. One sync per episode there too — a later conflict
// after a checks-wait sync earns the repair round, never a second sync.
//
// NOT-356 adds `base_advanced`: right after Dealer merges a PR, each idle sibling
// PR on the same repo + base that the probe says now conflicts runs this same
// push-only sync (see base-advanced-scan.ts). It shares the checks-wait shape —
// stop at the push, return `synced` / `repair_needed` — and the same one-sync
// bound: a push-only sync of either entry spends the episode's sync.
//
// Bound: at most one automatic sync + one conflict-repair round per
// merge-failure episode. The episode resets on any resolved human action (a
// retry_merge / repair click starts a fresh episode); the repair-spent marker is
// the append-only `auto_merge.conflict_repair_queued` event, which no
// requeue/defer can rewrite the way a work-item payload could be.
//
// NOT-976 carve-out: a `base_advanced` advance deferred because a worker session
// was running (`deferredBaseSync`) still gets a fresh head-pinned merge attempt
// after that session ends, even when the episode's guards are spent — a clean
// merge spends neither counter. An actual textual conflict keeps the bound:
// repair round spent → escalate with the files; otherwise `repair_needed`
// queues the one repair round.
//
// NOT-1537: agent-box golden regeneration. When the base merge conflicts
// ONLY in declared golden installer traces (sibling version change on the
// base + module change on the branch, both tokens in one trace), Dealer
// resolves the merge itself instead of spending the one conflict-repair
// round: it extracts `core/golden-sync.sh` from the trusted pinned base SHA
// and lets it merge from a clean sync checkout. Mixed conflicts, a
// missing helper, and every repo other than
// `github.com/not-so-fat/agent-box`, follows the existing sync untouched.
//
// NOT-1717: the same pinned helper also runs on CLEAN agent-box syncs
// (the updated NOT-1716 helper regenerates declared traces on clean base
// syncs too). A disjoint advance — base bumps the version input, branch
// changed the module input and its trace — merges cleanly yet leaves the
// declared trace stale, and past the spent post-approval budget that stale
// trace parked the PR for a human on every distinct base tip. A clean
// merge that actually moved the head therefore rewinds to the pre-merge
// tip and lets the trusted helper redo the merge + regeneration, verified
// against the ordinary merge (descends from tip and pinned base, no
// non-golden change, marker-free traces, clean tree) before the usual
// tip-recheck / plain push / pinned-checks / re-review gates. A same-tip
// re-run (head already contains the base) never invokes the helper, so it
// cannot spin; a helper or verification failure pushes nothing.
//
// Safety: the sync checkout starts at exactly what Dealer pushed (NOT-219 reuse
// semantics) and is removed afterwards; the push is always a plain
// `git push -u origin HEAD:refs/heads/<branch>` — never force, never a lease
// retry, never a rebase. An existing checkout holding the branch belongs to
// someone else and fails closed to today's escalation, except our own
// merge-sync leftover from a crashed run (dead owner + clean tree), which is
// adopted. Every refusal or infra failure degrades to today's escalation — the
// sync only ever adds a self-resolution attempt, never removes an outcome.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { parseGitHubRepoInput, type Issue, type IssueStatus } from "@agent-dealer/shared";
import type { MergePr } from "./auto-merge.js";
import type { ConflictRepairDirective } from "./prompts.js";
import {
  MERGE_CONFLICT_FILES_EVIDENCE_KEY,
  MERGE_FAILURE_EVIDENCE_KEY,
} from "./human-resolution.js";
import { getAgent } from "../repository/agents.js";
import { listHumanActionsForIssue, resolveHumanAction } from "../repository/human-actions.js";
import { getActiveWorkerSessionForIssue, getWorkerSession } from "../repository/worker-sessions.js";
import { getDb } from "../db/index.js";
import { getIssue, incrementIssueCiAttempts, incrementIssueRound, isOperatorPaused, operatorPauseReasonForIssue, transitionIssue } from "../repository/issues.js";
import {
  cancelWorkItem,
  enqueueWorkItem,
  finishWorkItem,
  listWorkItemsForIssue,
} from "../repository/work-items.js";
import {
  appendWorkflowEvent,
  getActiveWorkflowInstance,
  listWorkflowEventsForIssue,
} from "../repository/workflow-events.js";
import {
  addWorktree,
  clearStaleIndexLeftoverRecord,
  DEFAULT_BASE_FETCH_TIMEOUT_MS,
  fastForwardLocalBranchToSha,
  fetchFreshBase,
  fetchReusedBranch,
  findWorktreeForBranch,
  isAncestor,
  isWorktreeClean,
  matchRecordedStaleIndexLeftover,
  pruneWorktrees,
  removeWorktree,
  resetRecordedStaleIndexLeftoverToTip,
  revParseHead,
  safeRemoveWorktree,
  sessionIdFromRoleWorktreePath,
} from "../adapters/git-worktree.js";
import {
  classifyIssueRepo,
  worktreesRootForResolution,
} from "../adapters/managed-repo.js";
import {
  ChecksUnreadableError,
  pollPrChecksDetailed,
  realGithubAdapter,
  type GithubAdapter,
  type PollChecksResult,
} from "../adapters/github.js";
import { withRepoLock } from "../runners/process-registry.js";
import {
  ciInfrastructureHoldReason,
  classifyInterruptedRerun,
  interruptedRunIds,
  isInterruptedOnlyEvidence,
  recordCiRerunMarker,
} from "./checks-rerun.js";
import { checkDeveloperWorktreeOwnerLiveness } from "./worktree-owner-liveness.js";
import { buildProfileSnapshot, serializeProfileSnapshot } from "./profile-snapshot.js";

const run = promisify(execFile);

/** `gh pr merge` wording for a branch that no longer merges cleanly. */
const NOT_MERGEABLE_PATTERN = /not mergeable/i;
/** `gh`'s CONFLICTING mergeable state and conflict failure text. */
const CONFLICT_PATTERN = /conflict/i;

/**
 * Whether a merge-failure reason means "the branch conflicts with the base"
 * (worth a base sync) rather than an infra failure (timeout, missing cwd, auth)
 * or a non-staleness rejection (protected branch, failed checks). Either signal
 * from the ticket — `mergeable = CONFLICTING` or the `gh` message — classifies;
 * the message alone suffices because a failed `gh pr merge` already reports it.
 */
export function isMergeConflictFailure(reason: string): boolean {
  return NOT_MERGEABLE_PATTERN.test(reason) || CONFLICT_PATTERN.test(reason);
}

/** The sync's `git` shell-out, as a seam: production execFiles real git, tests
 * inject a recorder (delegating or fake) to assert exact CLI args. */
export type SyncGitExec = (
  args: string[],
  opts: { cwd: string; timeoutMs: number }
) => Promise<{ stdout: string; stderr: string }>;

/** Failure from {@link defaultSyncGitExec} — `killed` marks a timeout kill, as
 * opposed to git itself exiting nonzero (a merge reporting conflicts). */
export class SyncGitError extends Error {
  readonly stdout: string;
  readonly stderr: string;
  readonly killed: boolean;
  constructor(
    message: string,
    opts: { stdout: string; stderr: string; killed: boolean }
  ) {
    super(message);
    this.name = "SyncGitError";
    this.stdout = opts.stdout;
    this.stderr = opts.stderr;
    this.killed = opts.killed;
  }
}

export const defaultSyncGitExec: SyncGitExec = async (args, opts) => {
  try {
    const { stdout, stderr } = await run("git", args, {
      cwd: opts.cwd,
      encoding: "utf8",
      timeout: opts.timeoutMs,
    });
    return { stdout, stderr };
  } catch (err) {
    const e = err as {
      stdout?: string;
      stderr?: string;
      message?: string;
      killed?: boolean;
    };
    const stdout = typeof e.stdout === "string" ? e.stdout : "";
    const stderr = typeof e.stderr === "string" ? e.stderr : "";
    const detail = stderr.trim() || e.message || `git ${args.join(" ")} failed`;
    throw new SyncGitError(detail, {
      stdout,
      stderr,
      killed: e.killed === true,
    });
  }
};

let gitExecImpl: SyncGitExec = defaultSyncGitExec;

/** Test hook — record or fake the sync's merge/push/abort shell-outs. */
export function setConflictSyncGitExecForTests(exec: SyncGitExec | null): void {
  gitExecImpl = exec ?? defaultSyncGitExec;
}

/** The checks poll only ever needs `checksSnapshot` — the seam takes that
 * narrow slice so tests inject one function, while production passes the full
 * real adapter. NOT-1845 adds the optional rerun (absent on legacy fakes,
 * which then hold an interrupted synced head as CI infrastructure). */
export type ConflictSyncGithub = Pick<GithubAdapter, "checksSnapshot" | "fetchChecksFailureEvidence" | "rerunWorkflowRun">;

let githubImpl: ConflictSyncGithub = realGithubAdapter;

/** Test hook — fake the post-push checks poll (never hits real `gh`). */
export function setConflictSyncGithubForTests(adapter: ConflictSyncGithub | null): void {
  githubImpl = adapter ?? realGithubAdapter;
}

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw == null || raw === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * NOT-1467: default bound for the post-sync checks wait. Mirrors
 * `READY_CI_DEFAULT_TIMEOUT_MS` in auto-merge.ts (45 min; kept local because
 * auto-merge imports this module, so a runtime import back would cycle).
 * Orchard's PR CI takes ~21 min, so the old shared 10-minute default always
 * parked a cleanly synced PR as `needs_human` with checks still pending.
 */
export const MERGE_SYNC_CHECKS_DEFAULT_TIMEOUT_MS = 45 * 60_000;

/** Normalize a repo key for the per-repo map: drop scheme/trailing slash/.git, lowercase. */
function normalizeRepoKey(repo: string): string {
  return repo
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .toLowerCase();
}

/** Parse `MERGE_SYNC_CHECKS_TIMEOUT_BY_REPO_MS` (JSON repo → ms). An unset,
 * malformed, or non-object value yields an empty map; non-positive or
 * non-numeric entries are ignored — a bad entry never disables the bound. */
function checksTimeoutByRepoMs(): Map<string, number> {
  const out = new Map<string, number>();
  const raw = process.env.MERGE_SYNC_CHECKS_TIMEOUT_BY_REPO_MS;
  if (!raw?.trim()) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const n = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(n) && n > 0) out.set(normalizeRepoKey(key), n);
  }
  return out;
}

/**
 * NOT-1467: the post-sync checks-wait bound for one issue repo. Precedence,
 * highest first:
 *   1. `MERGE_SYNC_CHECKS_TIMEOUT_BY_REPO_MS` — a JSON repo → ms map keyed by
 *      the issue repo (e.g. `github.com/not-so-fat/orchard`), read per call.
 *   2. `CHECKS_POLL_TIMEOUT_MS` — the legacy global override, kept working
 *      for repos with no per-repo entry.
 *   3. {@link MERGE_SYNC_CHECKS_DEFAULT_TIMEOUT_MS} (45 min).
 */
export function mergeSyncChecksTimeoutMs(repo: string): number {
  const perRepo = checksTimeoutByRepoMs().get(normalizeRepoKey(repo));
  if (perRepo !== undefined) return perRepo;
  return numEnv("CHECKS_POLL_TIMEOUT_MS", MERGE_SYNC_CHECKS_DEFAULT_TIMEOUT_MS);
}

/**
 * Sync bounds. The checks poll interval reads the same env as
 * `developerEffectConfig` (one operator-facing knob for "how long CI may
 * take"); the import is not shared because merge-conflict-sync →
 * developer-effect would cycle through commands/auto-merge. The checks poll
 * *timeout* is per-repo since NOT-1467 — see {@link mergeSyncChecksTimeoutMs}
 * for the precedence; `checksPollTimeoutMs` remains the repo-less fallback
 * (legacy global override, then the 45-minute default).
 */
export const mergeSyncConfig = {
  get syncGitTimeoutMs(): number {
    return numEnv("MERGE_SYNC_GIT_TIMEOUT_MS", DEFAULT_BASE_FETCH_TIMEOUT_MS);
  },
  get checksPollTimeoutMs(): number {
    return numEnv("CHECKS_POLL_TIMEOUT_MS", MERGE_SYNC_CHECKS_DEFAULT_TIMEOUT_MS);
  },
  checksPollTimeoutMsForRepo(repo: string): number {
    return mergeSyncChecksTimeoutMs(repo);
  },
  get checksPollIntervalMs(): number {
    return numEnv("CHECKS_POLL_INTERVAL_MS", 15_000);
  },
};

/** Cap for the conflicting-file list in escalation text/evidence. */
export const CONFLICTING_FILES_MAX = 20;

/** Coordinator-owned sync checkout infix — adoption + stale-dir removal only
 * ever touch paths under this name, never a worker session's checkout. */
const SYNC_PATH_INFIX = "merge-sync-";

/** Explicit identity for the sync's merge commit — coordinator checkouts must
 * not depend on whatever a worker happened to configure (mirrors the salvage
 * commit in git-worktree.ts). The squash-merge erases it anyway. */
const SYNC_GIT_IDENTITY_ARGS = [
  "-c",
  "user.email=agent-dealer@localhost",
  "-c",
  "user.name=Agent Dealer",
];

export type ConflictSyncOutcome =
  /** The post-sync merge retry succeeded — the caller runs its success txn.
   * `alreadyMerged` carries the retry's provenance (see MergePrResult). */
  | { outcome: "merged"; alreadyMerged?: boolean }
  /** A conflict-repair developer round was queued; the caller reports repairing. */
  | { outcome: "repair_queued"; workItemId: string; round: number }
  /** Escalate with this reason/evidence (repair spent, or sync infra failed). */
  | { outcome: "escalate"; reason: string; evidence: Record<string, unknown> }
  /** The sync was not applicable — the caller escalates exactly as today. NOT-356:
   * `tip_moved` when origin was not the caller's `expectedHeadSha`, `refused` when
   * its `beforePush` guard declined the push. */
  | { outcome: "skipped"; reason: string; code?: "tip_moved" | "refused" }
  /** NOT-354 `checks_wait` only: the base merged cleanly and was pushed. */
  | { outcome: "synced"; headSha: string | null }
  /** NOT-747 merge entry only: the PR head is no longer the approved SHA — the sync
   * pushed a base merge (and its checks passed), origin was already elsewhere, or
   * the guarded retry reported a move. The caller re-reviews `headSha` (null when
   * it could not be read: fail closed) instead of merging it on the old approval. */
  | { outcome: "head_moved"; headSha: string | null }
  /** NOT-354 `checks_wait` only: a conflict-repair round is due — the caller queues
   * it via {@link queueConflictRepairRound} while finishing its leased item.
   * NOT-1384: `mergeCommitSha` is the coordinator's committed marked merge the
   * repair round is pinned to (absent when no marked merge could be pinned —
   * the worker then merges the base itself, as before). */
  | { outcome: "repair_needed"; files: string[]; mergeCommitSha?: string };

/** NOT-354: which path asked for the sync — see the module doc. NOT-355's
 * `pre_publish` only ever queues the repair round (the probe never syncs); like
 * `checks_wait` it runs in the developer stage with the lease held. NOT-356's
 * `base_advanced` syncs an idle sibling after Dealer merged another PR. */
export type ConflictSyncEntry = "merge" | "checks_wait" | "pre_publish" | "base_advanced";

/** Entries whose sync stops at the push and never retries a merge. */
const PUSH_ONLY_ENTRIES: ReadonlySet<ConflictSyncEntry> = new Set(["checks_wait", "base_advanced"]);

function parseRepairFiles(payloadJson: string | null): string[] {
  if (!payloadJson) return [];
  try {
    const parsed = JSON.parse(payloadJson) as { files?: unknown };
    return Array.isArray(parsed.files)
      ? parsed.files.filter((f): f is string => typeof f === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * Whether a conflict-repair round already ran for this merge-failure episode:
 * the latest `auto_merge.conflict_repair_queued` event for this instance with
 * no `human_action.resolved` after it. A human resolution (retry_merge, repair,
 * or anything else) starts a fresh episode. Returns the spent round's file list
 * for the escalation.
 */
export function conflictRepairSpent(
  issueId: string,
  instanceId: string
): { spent: boolean; files: string[] } {
  const events = listWorkflowEventsForIssue(issueId).filter(
    (e) => e.workflowInstanceId === instanceId
  );
  let lastRepair = -1;
  let lastResolved = -1;
  let files: string[] = [];
  events.forEach((e, index) => {
    if (e.type === "auto_merge.conflict_repair_queued") {
      lastRepair = index;
      files = parseRepairFiles(e.payloadJson);
    } else if (e.type === "human_action.resolved") {
      lastResolved = index;
    }
  });
  return lastRepair > lastResolved
    ? { spent: true, files }
    : { spent: false, files: [] };
}

/** NOT-1050: post-approval base-sync budget — at most one merge-time update. */
export const POST_APPROVAL_SYNC_LIMIT = 1;

/**
 * Clean stale-base re-sync (NOT-1534): once the one post-approval update is
 * spent, the merge entry may still sync a stale base again — but only when the
 * base merges into the approved head without conflicts. There is no total
 * count cap on clean re-syncs: parking a green, cleanly-synced PR solely
 * because the count reached an arbitrary cap forced a human to sync main and
 * retry_merge while main kept moving (the NOT-1496 3-of-3 park). The bound
 * against spinning is progress, not count: a sync only runs when the base
 * actually advanced past the approved head, each charge is keyed to a
 * distinct base tip, and a conflicting merge past the one update still holds
 * before any push or repair round.
 */

/**
 * Whether the merge entry may still run a clean-only re-sync: the one
 * post-approval update is spent. Clean-only mode (below) is what bounds it —
 * no count cap applies to a clean merge onto a new base tip.
 */
export function cleanResyncAvailable(issueId: string, instanceId: string): boolean {
  const budget = postApprovalSyncBudget(issueId, instanceId);
  return budget.used >= budget.limit;
}

/**
 * NOT-1050: the shared post-approval sync + re-review budget for this workflow
 * instance, counted from the same durable audit events as
 * {@link mergeSyncRereviewSpent}. A merge-entry base update is charged the
 * moment its push succeeds (`base_update_pushed`, audited before the fallible
 * post-push checks poll), and the later `rereview_queued` audit for the same
 * tip dedupes against it — so an update whose checks then fail, time out, or
 * cannot be confirmed still spends the one update, and a retry that routes
 * the pushed head through review cannot earn a second automatic push.
 * Successful base updates count once per distinct base tip synced; a verified
 * no-op merge ("Already up to date", head unchanged) is never charged.
 * Finalizes, recovery sweeps, and replays re-read the same events, so the
 * count persists across retries and can never double-spend. `used` is the
 * number of distinct tips already synced onto a pushed head.
 *
 * Repair round 2: the budget is per workflow instance, not per episode — a
 * `human_action.resolved` (retry_merge after a hold, a repair click, …) does
 * NOT refund it. Discarding syncs at or before the latest resolution let one
 * automatic sync + re-review be spent again after every resolution, looping
 * sync → re-review whenever the base kept moving. Unlike
 * {@link conflictRepairSpent} / {@link checksWaitSyncSpent}, this count spans
 * the instance's whole life.
 *
 * Repair round 5: the budget binds in both directions. A push-only sync
 * (`base_advanced` scan, `checks_wait`) that replaces the currently approved
 * head is a post-approval base update: {@link runMergeConflictSync} audits it
 * with `postApproval: true` at the push, and this count charges it by tip
 * exactly like a merge-entry push — so scan-first ordering spends the one
 * update and the later finalize holds at 1 of 1 instead of syncing again.
 * Push-only syncs made before any approval (the head they replace was never
 * approved) never charge, and a verified no-op merge never charges either.
 *
 * Repair round 6: {@link runMergeConflictSync} also enforces the budget at
 * its own mutation boundary — a push-only sync that would replace the
 * approved head on a different tip than the one already spent refuses
 * before pushing, so no caller can bypass the scan's pre-check.
 */

/**
 * Mirrors auto-merge.ts's `readMergeApproval` (kept local: auto-merge imports
 * this module, so the reverse runtime import would cycle). The latest
 * recorded approval's head for this workflow instance, or null.
 */
function latestApprovedHeadSha(issueId: string, instanceId: string): string | null {
  const events = listWorkflowEventsForIssue(issueId).filter(
    (e) => e.workflowInstanceId === instanceId
  );
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== "auto_merge.approved") continue;
    try {
      const payload = JSON.parse(e.payloadJson ?? "{}") as { headSha?: unknown };
      return typeof payload.headSha === "string" && payload.headSha ? payload.headSha : null;
    } catch {
      return null;
    }
  }
  return null;
}
export function postApprovalSyncBudget(
  issueId: string,
  instanceId: string
): { used: number; limit: number; tips: string[] } {
  const events = listWorkflowEventsForIssue(issueId).filter(
    (e) => e.workflowInstanceId === instanceId
  );
  const tips = new Set<string>();
  for (const e of events) {
    if (e.type !== "auto_merge.conflict_sync") continue;
    try {
      const payload = JSON.parse(e.payloadJson ?? "{}") as {
        outcome?: unknown;
        entry?: unknown;
        baseSha?: unknown;
        postApproval?: unknown;
        mergeChangedHead?: unknown;
      };
      if (payload.entry === undefined) {
        if (payload.outcome !== "rereview_queued" && payload.outcome !== "base_update_pushed")
          continue;
      } else if (
        payload.outcome !== "synced" ||
        payload.postApproval !== true ||
        payload.mergeChangedHead === false
      ) {
        // Push-only entries charge only when the pushed sync replaced the
        // approved head (audited `postApproval` at the push); every other
        // push-only sync is pre-approval or a verified no-op.
        continue;
      }
      tips.add(typeof payload.baseSha === "string" && payload.baseSha ? payload.baseSha : "(unknown tip)");
    } catch {
      // unreadable audit payload cannot mark a sync
    }
  }
  return { used: tips.size, limit: POST_APPROVAL_SYNC_LIMIT, tips: [...tips] };
}

/**
 * NOT-747: whether a merge-entry sync already pushed a base merge and sent it to
 * re-review. A second not-mergeable failure then holds for a human instead of
 * syncing again, so sync → re-review cannot cycle while the base keeps moving.
 * NOT-1050: derived from the shared {@link postApprovalSyncBudget} so the
 * merge-failure path and the stale-base path spend one and the same budget —
 * one update per workflow instance, never refunded by a human resolution.
 */
export function mergeSyncRereviewSpent(issueId: string, instanceId: string): boolean {
  const budget = postApprovalSyncBudget(issueId, instanceId);
  return budget.used >= budget.limit;
}

/**
 * NOT-354: whether a checks-wait sync already pushed the base this episode (same
 * episode rule as {@link conflictRepairSpent}). Merge-entry syncs never count —
 * they are bounded by {@link mergeSyncRereviewSpent} instead.
 * NOT-356: a `base_advanced` sync counts too — one push-only sync per episode,
 * whichever path ran it.
 */
export function checksWaitSyncSpent(issueId: string, instanceId: string): boolean {
  const events = listWorkflowEventsForIssue(issueId).filter(
    (e) => e.workflowInstanceId === instanceId
  );
  let lastSync = -1;
  let lastResolved = -1;
  events.forEach((e, index) => {
    if (e.type === "auto_merge.conflict_sync") {
      try {
        const payload = JSON.parse(e.payloadJson ?? "{}") as { outcome?: unknown; entry?: unknown };
        if (
          typeof payload.entry === "string" &&
          PUSH_ONLY_ENTRIES.has(payload.entry as ConflictSyncEntry) &&
          payload.outcome === "synced"
        ) {
          lastSync = index;
        }
      } catch {
        // unreadable audit payload cannot mark a sync
      }
    } else if (e.type === "human_action.resolved") {
      lastResolved = index;
    }
  });
  return lastSync > lastResolved;
}

/**
 * NOT-976: a `base.advanced` scan that found a worker session running recorded
 * `active_worker` and dropped the sync — the session's own paths only pick the
 * base up on a textual conflict, so a clean advance (new tests/workflows on
 * the base, no conflict) was lost and CI repair attempts were spent on a
 * branch that could never pass. The deferred event is the durable pending
 * marker: the latest `active_worker` advance in this instance that no later
 * resolution consumed. A push-only sync (or merge-entry sync) that pushed a
 * base merge after it, a `synced` / `repair_queued` / `repair_spent` /
 * `hand_edited` scan outcome after it, or a human resolution (new episode)
 * clears it; `clean` / `failed` / `skipped` scan outcomes do not — a clean
 * textual probe never proved the branch carries the new base.
 */
export function pendingDeferredBaseSync(
  issueId: string,
  instanceId: string
): { baseSha: string } | null {
  const events = listWorkflowEventsForIssue(issueId).filter(
    (e) => e.workflowInstanceId === instanceId
  );
  let pending: { baseSha: string } | null = null;
  for (const e of events) {
    if (e.type === "human_action.resolved") {
      pending = null;
    } else if (e.type === "base.advanced") {
      try {
        const payload = JSON.parse(e.payloadJson ?? "{}") as { action?: unknown; baseSha?: unknown };
        if (payload.action === "active_worker" && typeof payload.baseSha === "string" && payload.baseSha) {
          pending = { baseSha: payload.baseSha };
        } else if (
          payload.action === "synced" ||
          payload.action === "repair_queued" ||
          payload.action === "repair_spent" ||
          payload.action === "hand_edited"
        ) {
          pending = null;
        }
      } catch {
        // unreadable audit payload cannot mark or clear a pending sync
      }
    } else if (e.type === "auto_merge.conflict_sync") {
      try {
        const payload = JSON.parse(e.payloadJson ?? "{}") as { outcome?: unknown };
        if (
          payload.outcome === "synced" ||
          payload.outcome === "merged" ||
          payload.outcome === "rereview_queued" ||
          payload.outcome === "base_update_pushed"
        ) {
          pending = null;
        }
      } catch {
        // unreadable audit payload cannot clear a pending sync
      }
    }
  }
  return pending;
}

/**
 * Mirrors commands.ts's `queuedProfileSnapshot` (kept local: auto-merge →
 * commands would close an import cycle — commands already imports auto-merge).
 */
function queuedDeveloperProfileSnapshot(issue: Issue): string | null {
  const agent = issue.developerAgentId ? getAgent(issue.developerAgentId) : null;
  return agent ? serializeProfileSnapshot(buildProfileSnapshot(agent, "developer")) : null;
}

/** Mirrors commands.ts's `resumeWorkItemKey` collision scan for the same reason. */
function conflictRepairWorkItemKey(issueId: string, instanceId: string, round: number): string {
  const taken = new Set(listWorkItemsForIssue(issueId).map((w) => w.idempotencyKey));
  const base = `${instanceId}:developer:conflict-repair:${round}`;
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}:${n}`)) n++;
  return `${base}:${n}`;
}

function auditSync(
  input: {
    issueId: string;
    instanceId: string;
    branch: string;
    baseBranch: string;
    entry: ConflictSyncEntry;
  },
  outcome: string,
  detail?: Record<string, unknown>
): void {
  try {
    const issue = getIssue(input.issueId);
    appendWorkflowEvent({
      issueId: input.issueId,
      workflowInstanceId: input.instanceId,
      workerSessionId: null,
      type: "auto_merge.conflict_sync",
      actorType: "system",
      stage: input.entry === "merge" ? "final_review" : (issue?.status ?? "developing"),
      round: issue?.currentRound ?? null,
      payload: {
        outcome,
        branch: input.branch,
        baseBranch: input.baseBranch,
        ...(input.entry === "merge" ? {} : { entry: input.entry }),
        ...(detail ?? {}),
      },
    });
  } catch {
    // Audit only — observability must never fail the merge path.
  }
}

function formatFileList(files: string[]): string {
  const shown = files.slice(0, CONFLICTING_FILES_MAX);
  const extra = files.length - shown.length;
  return shown.join(", ") + (extra > 0 ? ` (and ${extra} more)` : "");
}

/**
 * Queues the conflict-repair developer round: final_review → repairing (a
 * genuine repair cycle spending a review round, like merge-failure "repair"),
 * with the conflict directive on the work-item payload for exactly this round.
 * Null when the issue left the merge park first (a racer won) — the caller
 * then falls back to today's escalation, which no-ops off-park itself.
 *
 * NOT-354 `checks_wait`: the issue is still in its developer stage (developing
 * or repairing, which it keeps), and `finish` names the leased developer item
 * the CI wait ran in — it is CAS-finished in the same transaction, so a lost
 * lease queues nothing (null). NOT-355 `pre_publish` queues the same way.
 *
 * NOT-356 `base_advanced`: the sibling is idle (no lease, no running session —
 * re-checked here, in the same transaction), so its parked next step is
 * superseded: pending work items (a deferred CI wait, a queued reviewer) are
 * cancelled and its open human gates (final_review, a needs_human escalation) are
 * dismissed. A developer-stage issue keeps its status; a reviewing / final_review /
 * needs_human one moves to repairing. `guard` re-checks the caller's idleness rule
 * inside the transaction (a non-null reason queues nothing).
 */
export function queueConflictRepairRound(input: {
  issueId: string;
  instanceId: string;
  baseBranch: string;
  branch: string;
  files: string[];
  /** NOT-1384: the coordinator's marked merge commit the round is pinned to. */
  mergeCommitSha?: string;
  entry?: ConflictSyncEntry;
  finish?: { workItemId: string; leaseToken: string; result: unknown };
  guard?: () => string | null;
}): { id: string; round: number } | null {
  return getDb().transaction(() => {
    const current = getIssue(input.issueId);
    if (!current) return null;
    // NOT-1780: an operator hold is honored before anything is superseded or
    // queued — the pending item and open actions stay exactly as parked.
    if (isOperatorPaused(current)) return null;
    const baseAdvanced = input.entry === "base_advanced";
    const developerStage =
      input.entry === "checks_wait" ||
      input.entry === "pre_publish" ||
      (baseAdvanced && (current.status === "developing" || current.status === "repairing"));
    const fromStatuses: IssueStatus[] = baseAdvanced
      ? BASE_ADVANCED_STATUSES
      : developerStage
        ? ["developing", "repairing"]
        : ["final_review"];
    if (!fromStatuses.includes(current.status)) return null;
    const active = getActiveWorkflowInstance(input.issueId);
    if (!active || active.id !== input.instanceId) return null;
    if (baseAdvanced) {
      if (!siblingIdle(input.issueId, input.guard)) return null;
      supersedeParkedStep(
        input.issueId,
        `superseded: ${input.baseBranch} advanced and the PR now conflicts; conflict-repair round queued`
      );
    }
    if (
      input.finish &&
      !finishWorkItem(input.finish.workItemId, input.finish.leaseToken, {
        status: "done",
        result: input.finish.result,
      })
    ) {
      return null;
    }
    const toStatus: IssueStatus = developerStage ? current.status : "repairing";
    const round = current.currentRound + 1;
    incrementIssueRound(input.issueId);
    transitionIssue(input.issueId, toStatus, {
      currentOwner: "developer",
      currentIntent: `Resolving merge conflict with ${input.baseBranch} (round ${round})`,
    });
    appendWorkflowEvent({
      issueId: input.issueId,
      workflowInstanceId: active.id,
      workerSessionId: null,
      type: "repair.started",
      actorType: "system",
      stage: toStatus,
      round,
    });
    const directive: ConflictRepairDirective = {
      baseBranch: input.baseBranch,
      branch: input.branch,
      files: input.files,
      ...(input.mergeCommitSha ? { mergeCommitSha: input.mergeCommitSha } : {}),
    };
    const item = enqueueWorkItem({
      issueId: input.issueId,
      workflowInstanceId: active.id,
      kind: "developer",
      round,
      payload: {
        profileSnapshot: queuedDeveloperProfileSnapshot(current),
        conflictRepair: directive,
      },
      idempotencyKey: conflictRepairWorkItemKey(input.issueId, active.id, round),
    });
    appendWorkflowEvent({
      issueId: input.issueId,
      workflowInstanceId: active.id,
      workerSessionId: null,
      type: "auto_merge.conflict_repair_queued",
      actorType: "system",
      stage: toStatus,
      round,
      payload: {
        baseBranch: input.baseBranch,
        branch: input.branch,
        files: input.files,
        ...(input.mergeCommitSha ? { mergeCommitSha: input.mergeCommitSha } : {}),
        round,
        workItemId: item.id,
      },
    });
    return { id: item.id, round };
  })();
}

/**
 * NOT-1534: marker carried on the one developer work item queued when checks
 * fail terminally on a head Dealer itself just synced. `failedHeadSha` is the
 * exact merged SHA whose required checks failed (the poll is pinned to it, so
 * pending or prior-head verdicts can never queue this round); commands.ts
 * reads it back off the repair item's payload to decide whether the repaired
 * head preserved the approval or needs re-review.
 */
export interface PostSyncCiRepairMarker {
  approvedHeadSha: string;
  approvedSource: "reviewer" | "final_review" | "operator";
  syncedHeadSha: string;
  failedHeadSha: string;
  baseSha: string;
  baseBranch: string;
  branch: string;
  details: string;
}

/** Parse a work item's `postSyncCiRepair` payload marker (null when absent/malformed). */
export function parsePostSyncCiRepairMarker(payloadJson: string | null): PostSyncCiRepairMarker | null {
  if (!payloadJson) return null;
  try {
    const payload = JSON.parse(payloadJson) as { postSyncCiRepair?: unknown };
    const m = payload.postSyncCiRepair;
    if (!m || typeof m !== "object") return null;
    const r = m as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    const approvedHeadSha = str(r.approvedHeadSha);
    const syncedHeadSha = str(r.syncedHeadSha);
    const failedHeadSha = str(r.failedHeadSha);
    const baseSha = str(r.baseSha);
    const baseBranch = str(r.baseBranch);
    const branch = str(r.branch);
    if (!approvedHeadSha || !syncedHeadSha || !failedHeadSha || !baseSha || !baseBranch || !branch) return null;
    const approvedSource =
      r.approvedSource === "final_review" || r.approvedSource === "operator" ? r.approvedSource : "reviewer";
    return {
      approvedHeadSha,
      approvedSource,
      syncedHeadSha,
      failedHeadSha,
      baseSha,
      baseBranch,
      branch,
      details: typeof r.details === "string" ? r.details : "",
    };
  } catch {
    return null;
  }
}

/** The latest recorded approval's source for this instance (defaults to reviewer). */
function latestApprovalSource(
  issueId: string,
  instanceId: string
): "reviewer" | "final_review" | "operator" {
  const events = listWorkflowEventsForIssue(issueId).filter(
    (e) => e.workflowInstanceId === instanceId
  );
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== "auto_merge.approved") continue;
    try {
      const payload = JSON.parse(e.payloadJson ?? "{}") as { source?: unknown };
      if (payload.source === "final_review" || payload.source === "operator" || payload.source === "reviewer") {
        return payload.source;
      }
      return "reviewer";
    } catch {
      return "reviewer";
    }
  }
  return "reviewer";
}

/**
 * NOT-1534: queue the one developer repair round for terminally failed checks
 * on a just-synced head, charging the normal CI-repair budget
 * (`ci_attempts`, the same budget a `checks_failed` developer retry spends)
 * exactly once per failed SHA. A duplicate callback for the same synced head
 * finds the durable `post_sync_ci_repair_queued` audit and returns the same
 * round without charging or queueing again. At the budget limit it queues
 * nothing and reports the exhausted counters so the caller can hold for a
 * human with used/allowed, the failing SHA, and the failure details.
 */
export function queuePostSyncCiRepairRound(input: {
  issueId: string;
  instanceId: string;
  baseBranch: string;
  branch: string;
  approvedHeadSha: string;
  syncedHeadSha: string;
  baseSha: string;
  details: string;
}):
  | { outcome: "repair_queued"; workItemId: string; round: number; deduped?: boolean }
  | { outcome: "exhausted"; used: number; allowed: number }
  | null {
  return getDb().transaction(() => {
    const current = getIssue(input.issueId);
    if (!current) return null;
    // NOT-1780: never queue a repair round behind an operator hold.
    if (isOperatorPaused(current)) return null;
    const active = getActiveWorkflowInstance(input.issueId);
    if (!active || active.id !== input.instanceId) return null;
    // Dedupe: this exact synced head already queued its one repair round.
    for (const e of listWorkflowEventsForIssue(input.issueId)) {
      if (e.workflowInstanceId !== active.id || e.type !== "auto_merge.post_sync_ci_repair_queued") continue;
      try {
        const payload = JSON.parse(e.payloadJson ?? "{}") as { failedHeadSha?: unknown; workItemId?: unknown; round?: unknown };
        if (payload.failedHeadSha === input.syncedHeadSha && typeof payload.workItemId === "string") {
          return {
            outcome: "repair_queued" as const,
            workItemId: payload.workItemId,
            round: typeof payload.round === "number" ? payload.round : current.currentRound,
            deduped: true,
          };
        }
      } catch {
        // unreadable audit payload proves nothing — keep scanning
      }
    }
    if (current.status !== "final_review") return null;
    if (current.ciAttempts >= current.maxCiAttempts) {
      return { outcome: "exhausted" as const, used: current.ciAttempts, allowed: current.maxCiAttempts };
    }
    const marker: PostSyncCiRepairMarker = {
      approvedHeadSha: input.approvedHeadSha,
      approvedSource: latestApprovalSource(input.issueId, active.id),
      syncedHeadSha: input.syncedHeadSha,
      failedHeadSha: input.syncedHeadSha,
      baseSha: input.baseSha,
      baseBranch: input.baseBranch,
      branch: input.branch,
      details: input.details,
    };
    incrementIssueCiAttempts(input.issueId);
    transitionIssue(input.issueId, "repairing", {
      currentOwner: "developer",
      currentIntent:
        `Post-sync CI repair: checks failed on synced head ${input.syncedHeadSha.slice(0, 12)}; ` +
        `developer repair round queued (CI attempt ${current.ciAttempts + 1} of ${current.maxCiAttempts})`,
      headSha: input.syncedHeadSha,
    });
    appendWorkflowEvent({
      issueId: input.issueId,
      workflowInstanceId: active.id,
      workerSessionId: null,
      type: "repair.started",
      actorType: "system",
      stage: "repairing",
      round: current.currentRound,
    });
    const directive: ConflictRepairDirective = {
      baseBranch: input.baseBranch,
      branch: input.branch,
      files: [],
      failedHeadSha: input.syncedHeadSha,
      syncedHeadSha: input.syncedHeadSha,
      failureDetails: input.details,
    };
    const taken = new Set(listWorkItemsForIssue(input.issueId).map((w) => w.idempotencyKey));
    const keyBase = `${active.id}:developer:post-sync-ci-repair:${input.syncedHeadSha}`;
    let idempotencyKey = keyBase;
    for (let n = 2; taken.has(idempotencyKey); n++) idempotencyKey = `${keyBase}:${n}`;
    const item = enqueueWorkItem({
      issueId: input.issueId,
      workflowInstanceId: active.id,
      kind: "developer",
      round: current.currentRound,
      payload: {
        profileSnapshot: queuedDeveloperProfileSnapshot(current),
        conflictRepair: directive,
        postSyncCiRepair: marker,
      },
      idempotencyKey,
    });
    appendWorkflowEvent({
      issueId: input.issueId,
      workflowInstanceId: active.id,
      workerSessionId: null,
      type: "auto_merge.post_sync_ci_repair_queued",
      actorType: "system",
      stage: "repairing",
      round: current.currentRound,
      payload: {
        failedHeadSha: input.syncedHeadSha,
        syncedHeadSha: input.syncedHeadSha,
        approvedHeadSha: input.approvedHeadSha,
        baseSha: input.baseSha,
        details: input.details,
        ciAttemptsUsed: current.ciAttempts + 1,
        ciAttemptsAllowed: current.maxCiAttempts,
        round: current.currentRound,
        workItemId: item.id,
      },
    });
    return { outcome: "repair_queued" as const, workItemId: item.id, round: current.currentRound };
  })();
}

/**
 * NOT-1534: whether `repairedHeadSha` carries no change beyond the base merge
 * Dealer synced onto `approvedHeadSha` — i.e. the approved PR diff, recomputed
 * against the synced base tip, is unchanged. Fails closed (false → re-review)
 * on any unreadable object or non-descendant repair: approval is preserved
 * only on positive proof the PR-side patch is identical.
 */
export async function prDiffPreservedBeyondBaseMerge(opts: {
  cwd: string;
  approvedHeadSha: string;
  syncedHeadSha: string;
  repairedHeadSha: string;
}): Promise<boolean> {
  const git = async (...args: string[]): Promise<string> => {
    const { stdout } = await run("git", args, { cwd: opts.cwd, encoding: "utf8", timeout: 20_000 });
    return stdout;
  };
  try {
    if (opts.repairedHeadSha === opts.syncedHeadSha) return true;
    // The repair must descend from the synced head (or be it, handled above).
    try {
      await git("merge-base", "--is-ancestor", opts.syncedHeadSha, opts.repairedHeadSha);
    } catch {
      return false;
    }
    const treeOf = async (sha: string) => (await git("rev-parse", `${sha}^{tree}`)).trim();
    if (opts.syncedHeadSha === opts.approvedHeadSha) {
      // No base merge happened (already up to date): only an identical tree
      // proves no change beyond what was approved.
      return (await treeOf(opts.repairedHeadSha)) === (await treeOf(opts.syncedHeadSha));
    }
    const parents = (await git("rev-list", "--parents", "-n", "1", opts.syncedHeadSha)).trim().split(/\s+/).filter(Boolean);
    const baseTip = parents[2];
    if (!baseTip) return false;
    const normalizePatch = (patch: string) =>
      patch
        .split("\n")
        .filter((line) => !line.startsWith("index "))
        .join("\n")
        .trim();
    const approvedBase = (await git("merge-base", opts.approvedHeadSha, baseTip)).trim();
    const repairedBase = (await git("merge-base", opts.repairedHeadSha, baseTip)).trim();
    const approvedPatch = normalizePatch(await git("diff", approvedBase, opts.approvedHeadSha));
    const repairedPatch = normalizePatch(await git("diff", repairedBase, opts.repairedHeadSha));
    return approvedPatch !== "" && approvedPatch === repairedPatch;
  } catch {
    return false;
  }
}

/** NOT-356: the stages an idle sibling PR can be parked in when its base advances. */
export const BASE_ADVANCED_STATUSES: IssueStatus[] = [
  "developing",
  "repairing",
  "reviewing",
  "final_review",
  "needs_human",
];

/** No leased item, no running worker session, no operator hold (NOT-1780),
 * and the caller's guard has no objection. */
function siblingIdle(issueId: string, guard?: () => string | null): boolean {
  if (isOperatorPaused(issueId)) return false;
  if (listWorkItemsForIssue(issueId).some((w) => w.status === "leased")) return false;
  if (getActiveWorkerSessionForIssue(issueId)) return false;
  return !guard?.();
}

/** Cancel the sibling's pending work and dismiss its open human gates. The dismissal
 * writes no `human_action.resolved` event, so it never resets the episode bound. */
function supersedeParkedStep(issueId: string, note: string): void {
  for (const w of listWorkItemsForIssue(issueId)) {
    if (w.status === "pending") cancelWorkItem(w.id);
  }
  for (const action of listHumanActionsForIssue(issueId)) {
    if (action.status === "open") resolveHumanAction(action.id, "system", { choice: "dismissed", note });
  }
}

function publishOnlyPayload(item: { payloadJson: string | null }): Record<string, unknown> | null {
  if (!item.payloadJson) return null;
  try {
    const payload = JSON.parse(item.payloadJson) as Record<string, unknown>;
    return payload.publishOnly === true ? payload : null;
  } catch {
    return null;
  }
}

/**
 * NOT-356: a clean `base_advanced` sync pushed a new head onto an idle sibling, so
 * whatever it was parked on (a reviewer pinned to the old head, a final_review or
 * needs_human gate, a deferred CI wait) is stale. Re-enter the normal checks wait
 * on the pushed head: supersede the parked step and queue a no-agent publish-only
 * developer item at the current round (no round spent) — it verifies the PR, polls
 * CI on the new head, and hands off to review exactly like a NOT-354 re-poll. A
 * deferred CI wait's `checksWaitStartedAt` carries over so its ceiling is never
 * reset. A queued agent developer round (a repair round not yet started) is kept:
 * it starts from the synced origin tip and runs its own checks wait.
 *
 * Null when the sibling is no longer idle or left its stage (the push already
 * happened; that worker's own probe / CI wait sees the new head).
 */
export function queueChecksWaitAfterBaseSync(input: {
  issueId: string;
  instanceId: string;
  baseBranch: string;
  branch: string;
  prNumber: number;
  headSha: string | null;
  guard?: () => string | null;
}): { id: string; kept: boolean } | null {
  return getDb().transaction(() => {
    const current = getIssue(input.issueId);
    if (!current || !BASE_ADVANCED_STATUSES.includes(current.status)) return null;
    const active = getActiveWorkflowInstance(input.issueId);
    if (!active || active.id !== input.instanceId) return null;
    if (!siblingIdle(input.issueId, input.guard)) return null;
    const pending = listWorkItemsForIssue(input.issueId).filter((w) => w.status === "pending");
    const agentRound = pending.find((w) => w.kind === "developer" && !publishOnlyPayload(w));
    if (agentRound) return { id: agentRound.id, kept: true };
    const priorWait = pending
      .map((w) => publishOnlyPayload(w))
      .find((p) => p != null && typeof p.checksWaitStartedAt === "string");

    const head = input.headSha ? input.headSha.slice(0, 12) : "the synced head";
    supersedeParkedStep(
      input.issueId,
      `superseded: Dealer synced ${input.baseBranch} into PR #${input.prNumber}; waiting for CI on ${head}`
    );
    const developerStage = current.status === "developing" || current.status === "repairing";
    transitionIssue(input.issueId, developerStage ? current.status : "repairing", {
      currentOwner: "developer",
      currentIntent: `Synced ${input.baseBranch} into PR #${input.prNumber}; waiting for CI on ${head} (no agent)`,
    });
    const taken = new Set(listWorkItemsForIssue(input.issueId).map((w) => w.idempotencyKey));
    const keyBase = `${active.id}:developer:base-advanced-sync:${input.headSha ?? current.currentRound}`;
    let key = keyBase;
    for (let n = 2; taken.has(key); n++) key = `${keyBase}:${n}`;
    const item = enqueueWorkItem({
      issueId: input.issueId,
      workflowInstanceId: active.id,
      kind: "developer",
      round: current.currentRound,
      payload: {
        publishOnly: true,
        branch: input.branch,
        profileSnapshot: queuedDeveloperProfileSnapshot(current),
        ...(priorWait ? { checksWaitStartedAt: priorWait.checksWaitStartedAt } : {}),
      },
      idempotencyKey: key,
    });
    return { id: item.id, kept: false };
  })();
}

/**
 * NOT-1539: whether `holder` is one of this issue's own developer checkouts —
 * a `<sessionId>-developer` directory directly under the coordinator's
 * worktrees root whose session row belongs to `issueId`. Operator checkouts,
 * other issues' sessions and reviewer checkouts never qualify.
 */
function isIssueDeveloperWorktree(holder: string, issueId: string, worktreesRoot: string): boolean {
  if (tryRealpath(path.dirname(holder)) !== tryRealpath(worktreesRoot)) return false;
  if (!path.basename(holder).endsWith("-developer")) return false;
  const sessionId = sessionIdFromRoleWorktreePath(holder);
  const session = sessionId ? getWorkerSession(sessionId) : null;
  return session !== null && session.issueId === issueId && session.role === "developer";
}

/**
 * NOT-1539: remove a finished developer checkout that still holds the issue
 * branch so the post-approval sync can check the branch out. Requires HEAD to
 * equal the fetched origin tip (nothing unpushed is lost) and re-checks owner
 * liveness and cleanliness under the repo lock; the plain `git worktree
 * remove` (never `--force`) refuses any dirt that appeared in between.
 *
 * NOT-1882: a holder that is "dirty" only because Dealer's own branch
 * advance moved HEAD to the tip and left index/files at the old tree is
 * recognised by its Dealer-written leftover record (exact match, this
 * issue) and reset to the tip under the same lock before removal. The
 * identical shape without a record still refuses as dirty, untouched.
 */
async function releaseFinishedDeveloperWorktree(opts: {
  repoPath: string;
  holder: string;
  branch: string;
  remoteSha: string;
  issueId: string;
}): Promise<{ ok: true; sessionId: string | null } | { ok: false; reason: string }> {
  const head = await revParseHead(opts.holder).catch(() => null);
  if (head !== opts.remoteSha) {
    return { ok: false, reason: `its HEAD ${head ?? "(unreadable)"} is not the fetched ${opts.branch} tip ${opts.remoteSha}` };
  }
  try {
    return await withRepoLock(opts.repoPath, async () => {
      const liveness = checkDeveloperWorktreeOwnerLiveness(opts.holder);
      if (liveness.state === "alive") {
        return { ok: false as const, reason: `owner session ${liveness.sessionId} is live` };
      }
      if (!(await isWorktreeClean(opts.holder).catch(() => false))) {
        const reset = await resetRecordedStaleIndexLeftoverToTip({
          repo: opts.repoPath,
          holderPath: opts.holder,
          branch: opts.branch,
          issueId: opts.issueId,
        });
        if (!reset.ok) {
          return { ok: false as const, reason: "the checkout is dirty" };
        }
      }
      await removeWorktree({ repo: opts.repoPath, path: opts.holder });
      await pruneWorktrees(opts.repoPath);
      await clearStaleIndexLeftoverRecord({ repo: opts.repoPath, holderPath: opts.holder });
      return { ok: true as const, sessionId: liveness.sessionId ?? null };
    });
  } catch (err) {
    return { ok: false, reason: `release failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function tryRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

async function listUnmergedFiles(syncPath: string, timeoutMs: number): Promise<string[]> {
  const { stdout } = await gitExecImpl(["diff", "--name-only", "--diff-filter=U"], {
    cwd: syncPath,
    timeoutMs,
  });
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

// ---------------------------------------------------------------------------
/** Golden-sync helper path at the pinned base (NOT-1536 contract). */
export const GOLDEN_SYNC_HELPER_PATH = "core/golden-sync.sh";

/** The only repo golden regeneration applies to (NOT-1537 scope). */
const GOLDEN_SYNC_REPO_IDENTITY = "github.com/not-so-fat/agent-box";

type GoldenRegenAttempt =
  /** Every conflict was golden: traces regenerated and the two-parent merge committed. */
  | { kind: "resolved"; files: string[] }
  /** Not applicable (unrelated repo, missing helper) or mixed (tree restored): existing sync. */
  | { kind: "not-applicable" }
  /** Generator error / contract violation: escalate with paths, push nothing. */
  | { kind: "failed"; detail: string; files: string[] };

function readWorktreeFile(syncPath: string, rel: string): Buffer | null {
  try {
    return fs.readFileSync(path.join(syncPath, rel));
  } catch {
    return null;
  }
}

function hasConflictMarkers(content: Buffer): boolean {
  const text = content.toString("utf8");
  return (
    /^<{7}( |$)/m.test(text) ||
    /^={7}( |$)/m.test(text) ||
    /^>{7}( |$)/m.test(text) ||
    /^\|{7}( |$)/m.test(text)
  );
}

/**
 * The issue repo's GitHub identity for the golden gate: the managed identity
 * when classified, else the RAW configured `remote.origin.url` parsed as a
 * GitHub identity (config `get` does not apply `url.insteadOf` rewriting,
 * so a locally-redirected transport still reports its configured identity).
 * Null when neither resolves — the gate stays closed.
 */
async function goldenRepoIdentity(
  repoPath: string,
  managedIdentity: string | null,
  timeoutMs: number
): Promise<string | null> {
  if (managedIdentity) return managedIdentity.toLowerCase();
  try {
    const { stdout } = await gitExecImpl(["config", "--get", "remote.origin.url"], {
      cwd: repoPath,
      timeoutMs,
    });
    const raw = stdout.trim();
    if (!raw) return null;
    return parseGitHubRepoInput(raw).identity.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * NOT-1537/NOT-1717: try to put a base merge through golden regeneration
 * with the helper extracted from the pinned base SHA. Two modes:
 * `conflictedFiles` set — a conflicted merge whose every conflict is a
 * declared trace; `null` — a clean merge (NOT-1717) whose declared traces
 * may be stale, where the helper redoes the merge from the pre-merge tip.
 * Runs in the coordinator's isolated checkout. Leave the initial merge
 * intact for normal repair unless every conflict is declared by the
 * trusted base. Never executes the PR head's own helper copy: only the
 * pinned-base script text is fed to bash.
 */
async function tryGoldenRegeneration(opts: {
  repoPath: string;
  syncPath: string;
  baseSha: string;
  managedIdentity: string | null;
  conflictedFiles: string[] | null;
  tipSha: string | null;
  timeoutMs: number;
}): Promise<GoldenRegenAttempt> {
  const cleanMerge = opts.conflictedFiles === null;
  let declared: string[] = [];
  const allowedFiles = (): string[] => opts.conflictedFiles ?? declared;
  const failed = (detail: string): GoldenRegenAttempt => ({
    kind: "failed",
    detail,
    files: allowedFiles(),
  });

  const identity = await goldenRepoIdentity(opts.repoPath, opts.managedIdentity, opts.timeoutMs);
  if (identity !== GOLDEN_SYNC_REPO_IDENTITY) return { kind: "not-applicable" };

  const prefix = "tests/fixtures/golden/";
  if (
    opts.conflictedFiles &&
    (!opts.conflictedFiles.length ||
      opts.conflictedFiles.some((rel) => !rel.startsWith(prefix)))
  ) {
    return { kind: "not-applicable" };
  }
  const git = (args: string[]) => gitExecImpl(args, { cwd: opts.syncPath, timeoutMs: opts.timeoutMs });
  try {
    const { stdout } = await git(["show", `${opts.baseSha}:${prefix}REGENERATE`]);
    declared = [...new Set(stdout.split("\n").map((line) => line.trim()).filter(Boolean))];
  } catch {
    return { kind: "not-applicable" };
  }
  if (cleanMerge) {
    // No declared traces at the pinned base → nothing to regenerate; the
    // ordinary clean sync stands. Declared paths outside the golden
    // prefix are not bounded regeneration targets either.
    if (!declared.length || declared.some((rel) => !rel.startsWith(prefix))) {
      return { kind: "not-applicable" };
    }
  } else if (!opts.conflictedFiles!.every((rel) => declared.includes(rel))) {
    return { kind: "not-applicable" };
  }

  const helperAtBase = `${opts.baseSha}:${GOLDEN_SYNC_HELPER_PATH}`;
  try {
    await gitExecImpl(["cat-file", "-e", helperAtBase], { cwd: opts.repoPath, timeoutMs: opts.timeoutMs });
  } catch {
    return { kind: "not-applicable" }; // missing helper → existing sync
  }
  let helperScript: string;
  try {
    const { stdout } = await gitExecImpl(["show", helperAtBase], {
      cwd: opts.repoPath,
      timeoutMs: opts.timeoutMs,
    });
    helperScript = stdout;
  } catch (err) {
    return failed(
      `could not read ${GOLDEN_SYNC_HELPER_PATH} from the pinned base ${opts.baseSha.slice(0, 12)}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  if (!helperScript.trim()) {
    return failed(`${GOLDEN_SYNC_HELPER_PATH} at the pinned base ${opts.baseSha.slice(0, 12)} is empty`);
  }

  const tip = opts.tipSha;
  if (!tip) return failed("could not resolve the pre-merge tip");
  const allowed = allowedFiles();
  // Compare staged blob IDs and modes with the original merge, excluding
  // only the paths the helper is allowed to resolve. Conflicted mode reads
  // the staged merge against the tip; clean mode reads the ordinary merge
  // commit Dealer already made against the tip.
  const otherChanges = async () =>
    (await git(
      cleanMerge
        ? [
            "diff", "--raw", "--no-abbrev", "--no-renames", "-z", tip, "HEAD", "--",
            ...allowed.map((rel) => `:(exclude,literal)${rel}`),
          ]
        : [
            "diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z", tip, "--",
            ...allowed.map((rel) => `:(exclude,literal)${rel}`),
          ]
    )).stdout;
  const expected = await otherChanges();
  // golden-sync owns the entire merge, including the commit. Feed Bash
  // trusted source while giving dirname "$0" the expected worktree path.
  // Clean mode first rewinds Dealer's ordinary merge commit to the tip so
  // the helper performs the merge itself (NOT-1716 contract); the expected
  // diff above pins everything outside the declared traces to that merge.
  if (cleanMerge) await git(["reset", "--hard", tip]);
  else await git(["merge", "--abort"]);
  try {
    await run("bash", ["-c", helperScript, path.join(opts.syncPath, GOLDEN_SYNC_HELPER_PATH), opts.baseSha], {
      cwd: opts.syncPath,
      encoding: "utf8",
      timeout: opts.timeoutMs,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Agent Dealer",
        GIT_AUTHOR_EMAIL: "agent-dealer@localhost",
        GIT_COMMITTER_NAME: "Agent Dealer",
        GIT_COMMITTER_EMAIL: "agent-dealer@localhost",
      },
    });
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    return failed(`${GOLDEN_SYNC_HELPER_PATH} failed: ${e.stderr?.trim() || e.stdout?.trim() || e.message}`);
  }

  if (cleanMerge) {
    // The helper may land the regeneration as the merge commit itself or
    // as a follow-up commit on it; either shape must descend from both the
    // pre-merge tip and the pinned base and must have moved past the tip.
    const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
    if (!head || head === tip) return failed("golden helper made no progress past the pre-merge tip");
    try {
      await git(["merge-base", "--is-ancestor", tip, "HEAD"]);
      await git(["merge-base", "--is-ancestor", opts.baseSha, "HEAD"]);
    } catch {
      return failed("golden helper head does not descend from the pre-merge tip and the pinned base");
    }
  } else {
    const parents = (await git(["show", "-s", "--format=%P", "HEAD"])).stdout.trim();
    if (parents !== `${tip} ${opts.baseSha}`) return failed("unexpected golden merge parents");
  }
  if ((await git(["status", "--porcelain"])).stdout.trim()) return failed("dirty tree after golden merge");
  if ((await otherChanges()) !== expected) return failed("golden merge changed non-conflicting paths");
  for (const rel of allowed) {
    const content = readWorktreeFile(opts.syncPath, rel);
    if (!content) {
      if (cleanMerge) continue; // declared trace absent from the merged tree
      return failed(`unresolved golden trace: ${rel}`);
    }
    if (hasConflictMarkers(content)) return failed(`unresolved golden trace: ${rel}`);
  }
  return { kind: "resolved", files: allowed };
}

/**
 * Undo a failed merge. The sync checkout was verified clean with HEAD at the
 * fetched origin tip before the merge, so it carries no unique commits and
 * resetting its uncommitted merge state cannot lose work.
 */
async function abortMergeState(syncPath: string, timeoutMs: number): Promise<void> {
  try {
    await gitExecImpl(["merge", "--abort"], { cwd: syncPath, timeoutMs });
    return;
  } catch {
    // No merge in progress (tool failure before git started merging), or an
    // abort that itself failed — fall through to the equivalent reset.
  }
  await gitExecImpl(["reset", "--hard", "HEAD"], { cwd: syncPath, timeoutMs });
}

/**
 * Whether `origin/<base>` advanced past the synced tip since the sync fetched
 * it. Only a descendant counts — a rewritten base (force-push) is a human
 * call, not new staleness a repair round should merge. A failed re-fetch
 * fails closed to "not advanced": the repair round is the expensive action,
 * so an unreadable base escalates instead of spending it.
 */
async function checkBaseAdvanced(
  repoPath: string,
  baseBranch: string,
  syncedSha: string,
  timeoutMs: number
): Promise<{ advanced: boolean; freshSha: string | null; fetchFailed: boolean }> {
  const fresh = await fetchFreshBase(repoPath, baseBranch, timeoutMs);
  if (!fresh.ok) return { advanced: false, freshSha: null, fetchFailed: true };
  if (fresh.sha === syncedSha) return { advanced: false, freshSha: fresh.sha, fetchFailed: false };
  const advanced = await isAncestor(repoPath, syncedSha, fresh.sha).catch(() => false);
  return { advanced, freshSha: fresh.sha, fetchFailed: false };
}

/** Origin's current tip of `branch` (`sha: null` when the branch is gone),
 * read straight from the remote so no local ref can mask a move. */
async function readRemoteTip(
  cwd: string,
  branch: string,
  timeoutMs: number,
  // NOT-1739: fork PRs read the head remote (the fork), never origin.
  remote = "origin"
): Promise<{ ok: true; sha: string | null } | { ok: false; reason: string }> {
  try {
    const { stdout } = await gitExecImpl(["ls-remote", remote, `refs/heads/${branch}`], { cwd, timeoutMs });
    const sha = stdout.trim().split(/\s+/)[0];
    return { ok: true, sha: sha ? sha : null };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Best-effort removal of our own sync checkout. `branchPushed: true` is
 * truthful on the abort path (the branch never moved off the fetched origin
 * tip), safe on the failed-push path (the only unpushed state possible is
 * our own reproducible base merge, which the repair round re-does), and on
 * the NOT-1384 marked-merge path (the commit already advanced the local
 * branch ref, so removing the checkout loses nothing). */
async function cleanupSyncCheckout(repoPath: string, syncPath: string): Promise<void> {
  try {
    await safeRemoveWorktree({ repo: repoPath, path: syncPath, role: "developer", branchPushed: true });
  } catch {
    // Leave it: the next repair round's worktree resolution reuses or reports it.
  }
}

/** NOT-1739: remote name for a fork PR's head repository inside the base
 * clone. The sync fetches and pushes the PR branch through this remote —
 * never `origin`, where a same-named base branch may be an unrelated branch.
 * NOT-1739 (repair round 3): the name is per-issue, not one shared remote —
 * a second fork landing can never repoint the remote an earlier fork turn
 * is fetching/pushing through, even outside the serialized lane turn. */
export const LANDING_HEAD_REMOTE_NAME = "dealer-head";

/** The isolated head-remote name for one issue's fork PR (see above). */
export function landingHeadRemoteName(issueId: string): string {
  const safe = issueId.replace(/[^A-Za-z0-9_-]/g, "-");
  return `${LANDING_HEAD_REMOTE_NAME}-${safe || "issue"}`;
}

/** Point the clone's per-issue head remote at `url` (add once, then keep it pointed at
 * the resolved fork). Returns an error string, or null when configured. */
async function ensureHeadRemote(
  repoPath: string,
  url: string,
  timeoutMs: number,
  remoteName: string
): Promise<string | null> {
  try {
    let exists = true;
    try {
      await gitExecImpl(["remote", "get-url", remoteName], { cwd: repoPath, timeoutMs });
    } catch {
      exists = false;
    }
    if (exists) {
      await gitExecImpl(["remote", "set-url", remoteName, url], { cwd: repoPath, timeoutMs });
    } else {
      await gitExecImpl(["remote", "add", remoteName, url], { cwd: repoPath, timeoutMs });
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * NOT-1800: the verdict of the post-push checks wait on a Dealer-synced head.
 * `green` — checks passed on the exact synced head and it is still the PR
 * tip. `checks_failed` — terminal failures on that head, already handled the
 * way the sync handles them (post-sync CI repair round queued, or a landing
 * / exhausted-budget hold); `outcome` is what to return. `unproven` — the
 * wait timed out, the checks could not be read, or the tip could not be
 * confirmed; `outcome` is the sync's own escalation for that case.
 */
export type SyncedHeadChecksVerdict =
  | { kind: "green" }
  | { kind: "checks_failed"; outcome: ConflictSyncOutcome }
  | { kind: "unproven"; outcome: ConflictSyncOutcome };

/**
 * The post-push checks wait of the merge-entry sync: poll required checks
 * pinned to `syncedHeadSha` (per-repo bound, {@link mergeSyncChecksTimeoutMs}),
 * route terminal failures, and re-confirm the tip. Shared by
 * {@link runMergeConflictSync} and {@link awaitDealerSyncedHeadChecks} so a
 * resumed wait after a restart behaves exactly like the in-sync wait.
 */
async function awaitSyncedHeadChecksIn(input: {
  cwd: string;
  issueId: string;
  instanceId: string;
  repo: string;
  branch: string;
  baseBranch: string;
  prNumber: number;
  approvedHeadSha: string;
  syncedHeadSha: string;
  baseSha: string;
  holdOnConflict: boolean;
  headRemote: string;
  auditInput: Parameters<typeof auditSync>[0];
  lead: string;
  escalationEvidence: Record<string, unknown>;
  failed: (detail: string) => ConflictSyncOutcome;
}, staleRerunDeadlineMs?: number): Promise<SyncedHeadChecksVerdict> {
  const { cwd, syncedHeadSha: headAfterMerge, auditInput, lead, escalationEvidence } = input;
  const timeoutMs = mergeSyncConfig.syncGitTimeoutMs;
  const unproven = (detail: string): SyncedHeadChecksVerdict => ({ kind: "unproven", outcome: input.failed(detail) });
  let checks: PollChecksResult;
  // NOT-1845 repair: keep the poll detail — the collapsed result alone loses
  // an interrupted-only verdict (`lastSnapshot: "interrupted"`), which the
  // failure routing below must preserve when enrichment is unavailable.
  let pollDetail: Awaited<ReturnType<typeof pollPrChecksDetailed>> | null = null;
  try {
    pollDetail = await pollPrChecksDetailed(githubImpl, {
      cwd,
      number: input.prNumber,
      // NOT-1373: pin to the head just pushed; the PR can still report the
      // previous head (and its red checks) for a moment after the push.
      expectedHeadSha: headAfterMerge,
      // NOT-1467: per-repo bound (default 45 min) — a repo whose CI legitimately
      // runs past the old shared 10 minutes must not park with checks pending.
      timeoutMs: mergeSyncConfig.checksPollTimeoutMsForRepo(input.repo),
      intervalMs: mergeSyncConfig.checksPollIntervalMs,
    });
    checks = pollDetail.result;
  } catch (err) {
    // NOT-670: surface the missing-permission message as-is so the operator
    // sees what to grant, not a generic poll error.
    if (err instanceof ChecksUnreadableError) return unproven(err.message);
    const detail = err instanceof Error ? err.message : String(err);
    return unproven(`checks poll errored: ${detail}`);
  }
  if (checks === "failure") {
    // NOT-1534: terminal failures on this exact merged head (the poll above is
    // pinned to `headAfterMerge`, so pending or prior-head verdicts never
    // reach here) are the developer's to repair, not a human park: queue one
    // repair round charging the normal CI budget, carrying the failing SHA
    // and failure details. Only an exhausted budget holds for a human.
    let details = `PR checks failed on the synced head ${headAfterMerge}`;
    let evidence: Awaited<ReturnType<NonNullable<GithubAdapter["fetchChecksFailureEvidence"]>>> = null;
    try {
      evidence =
        (await githubImpl.fetchChecksFailureEvidence?.({
          cwd,
          number: input.prNumber,
          branch: input.branch,
          expectedHeadSha: headAfterMerge,
          prNumber: input.prNumber,
        })) ?? null;
      if (evidence?.details?.trim()) details = evidence.details.trim();
      else if (evidence && evidence.failedChecks.length > 0) {
        details = `Failed checks on ${headAfterMerge}: ${evidence.failedChecks.map((c) => c.name).join(", ")}`;
      }
    } catch {
      // Best-effort enrichment — the generic detail above still names the SHA.
    }
    // NOT-1845: interrupted-only failures on the synced head (cancelled/
    // timed out) never judged the merged code, so they must not queue a
    // repair round either. Rerun the interrupted run(s) once on this head
    // and re-enter the wait (the durable marker bounds it to one rerun);
    // cancelled again on the same head — or a rerun that cannot be
    // requested — escalates as CI infrastructure with the run link. A
    // genuine failure falls through to the repair routing below, log in hand.
    // NOT-1845 repair: the decision is per run, and a hold requires evidence
    // the cancellation belongs to a NEWER attempt than the one rerun — the
    // recursive re-poll below otherwise reads GitHub's stale pre-rerun
    // report (still showing the original cancelled attempt) as a second
    // cancellation and holds a rerun that has not even started.
    if (isInterruptedOnlyEvidence(evidence)) {
      const runIds = interruptedRunIds(evidence);
      const decision = classifyInterruptedRerun(input.issueId, headAfterMerge, evidence);
      const interruptedHold = (holdOpts: { alreadyRerun?: boolean; rerunError?: string }) => {
        auditSync(auditInput, "post_sync_ci_interrupted_hold", {
          failedHeadSha: headAfterMerge,
          baseSha: input.baseSha,
          runIds,
        });
        return {
          kind: "checks_failed" as const,
          outcome: {
            outcome: "escalate" as const,
            reason:
              `${lead} synced ${input.baseBranch} ${input.baseSha} but PR checks were interrupted on the merged head ` +
              `${headAfterMerge}: ${ciInfrastructureHoldReason({
                headSha: headAfterMerge,
                prNumber: input.prNumber,
                failedChecks: evidence!.failedChecks,
                ...holdOpts,
              })} No repair round was queued. The PR stays unmerged.`,
            evidence: escalationEvidence,
          },
        };
      };
      if (decision.action === "rerun" && githubImpl.rerunWorkflowRun) {
        const rerunSucceeded: string[] = [];
        try {
          for (const runId of decision.runIds) {
            await githubImpl.rerunWorkflowRun({ cwd, runId });
            rerunSucceeded.push(runId);
            // NOT-1845: persist this run's marker BEFORE requesting the next
            // rerun, so a later rerun failing (or the process stopping)
            // between calls never leaves a succeeded rerun unmarked for
            // recovery to rerun a second time.
            recordCiRerunMarker({
              issueId: input.issueId,
              headSha: headAfterMerge,
              prNumber: input.prNumber,
              runIds: [...rerunSucceeded],
              failedChecks: evidence.failedChecks,
              evidence,
            });
          }
          auditSync(auditInput, "post_sync_ci_interrupted_rerun", {
            failedHeadSha: headAfterMerge,
            baseSha: input.baseSha,
            runIds: decision.runIds,
          });
          return await awaitSyncedHeadChecksIn(input, staleRerunDeadlineMs);
        } catch (err) {
          return interruptedHold({ rerunError: err instanceof Error ? err.message : String(err) });
        }
      }
      if (decision.action === "wait_for_rerun") {
        // The rerun was requested but GitHub still reports the pre-rerun
        // attempt. Wait one poll interval and re-enter the wait — bounded by
        // the per-repo checks-poll timeout, after which the standing
        // cancelled rollup holds as CI infrastructure like any second
        // cancellation (the rerun never materialised visibly).
        const deadlineMs = staleRerunDeadlineMs ?? Date.now() + mergeSyncConfig.checksPollTimeoutMsForRepo(input.repo);
        if (Date.now() >= deadlineMs) return interruptedHold({ alreadyRerun: true });
        auditSync(auditInput, "post_sync_ci_interrupted_rerun_wait", {
          failedHeadSha: headAfterMerge,
          baseSha: input.baseSha,
          runIds,
        });
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(mergeSyncConfig.checksPollIntervalMs, Math.max(0, deadlineMs - Date.now())))
        );
        return await awaitSyncedHeadChecksIn(input, deadlineMs);
      }
      return interruptedHold({ alreadyRerun: decision.action === "hold" ? decision.alreadyRerun : undefined });
    }
    if (!evidence && pollDetail?.lastSnapshot === "interrupted") {
      // NOT-1845 repair: the poll observed an interrupted-only rollup on the
      // synced head, but the enrichment re-read is unavailable (null or
      // thrown), so there are no run ids to rerun. Preserve the poll's
      // interrupted verdict — CI never judged the merged code — and hold as
      // CI infrastructure instead of falling through to the repair routing
      // below, which would spend the CI budget on a repair round. Fresher
      // genuine evidence, when the re-read succeeds, still repairs below.
      auditSync(auditInput, "post_sync_ci_interrupted_hold", {
        failedHeadSha: headAfterMerge,
        baseSha: input.baseSha,
        runIds: [],
        evidenceUnavailable: true,
      });
      return {
        kind: "checks_failed" as const,
        outcome: {
          outcome: "escalate" as const,
          reason:
            `${lead} synced ${input.baseBranch} ${input.baseSha} but PR checks were interrupted on the merged head ` +
            `${headAfterMerge}: CI infrastructure: the interrupted check (cancelled/timed_out) could not be rerun ` +
            `because its failure evidence was unavailable, so it holds here instead of spending a repair round on ` +
            `code CI never judged. No repair round was queued. The PR stays unmerged.`,
          evidence: escalationEvidence,
        },
      };
    }
    // The repair round is pinned to the synced head: if the branch tip moved
    // since the push, that head is no longer what's being repaired.
    const tipNow = await readRemoteTip(cwd, input.branch, timeoutMs, input.headRemote);
    if (!tipNow.ok || tipNow.sha !== headAfterMerge) {
      return unproven(
        `synced ${input.baseBranch} ${input.baseSha.slice(0, 12)} but the PR tip moved before its failed checks on ${headAfterMerge.slice(0, 12)} could be returned to the developer`
      );
    }
    // NOT-1739: a landing request runs no developer round, so failed checks
    // on its synced head hold for a human instead of queueing a CI repair.
    if (input.holdOnConflict) {
      auditSync(auditInput, "post_sync_ci_hold", { failedHeadSha: headAfterMerge, baseSha: input.baseSha });
      return {
        kind: "checks_failed",
        outcome: {
          outcome: "escalate",
          reason:
            `${lead} synced ${input.baseBranch} ${input.baseSha} but PR checks failed on the merged head ` +
            `${headAfterMerge}: ${details} No repair round was queued for this landing. The PR stays unmerged.`,
          evidence: escalationEvidence,
        },
      };
    }
    const queued = queuePostSyncCiRepairRound({
      issueId: input.issueId,
      instanceId: input.instanceId,
      baseBranch: input.baseBranch,
      branch: input.branch,
      approvedHeadSha: input.approvedHeadSha,
      syncedHeadSha: headAfterMerge,
      baseSha: input.baseSha,
      details,
    });
    if (queued?.outcome === "repair_queued") {
      auditSync(auditInput, "post_sync_ci_repair_queued", {
        failedHeadSha: headAfterMerge,
        baseSha: input.baseSha,
        deduped: queued.deduped === true,
      });
      return {
        kind: "checks_failed",
        outcome: { outcome: "repair_queued", workItemId: queued.workItemId, round: queued.round },
      };
    }
    if (queued?.outcome === "exhausted") {
      auditSync(auditInput, "post_sync_ci_repair_exhausted", {
        failedHeadSha: headAfterMerge,
        baseSha: input.baseSha,
        ciAttemptsUsed: queued.used,
        ciAttemptsAllowed: queued.allowed,
      });
      return {
        kind: "checks_failed",
        outcome: {
          outcome: "escalate",
          reason:
            `${lead} synced ${input.baseBranch} ${input.baseSha.slice(0, 12)} but PR checks failed on the merged head ` +
            `${headAfterMerge}: ${details} The CI repair budget is exhausted ` +
            `(used ${queued.used} of ${queued.allowed} attempts), so no further repair round was queued. ` +
            `The PR stays unmerged.`,
          evidence: {
            ...escalationEvidence,
            postSyncCiRepairExhausted: {
              failedHeadSha: headAfterMerge,
              syncedHeadSha: headAfterMerge,
              baseSha: input.baseSha,
              ciAttemptsUsed: queued.used,
              ciAttemptsAllowed: queued.allowed,
              details,
            },
          },
        },
      };
    }
    return {
      kind: "checks_failed",
      outcome: input.failed(
        `synced ${input.baseBranch} ${input.baseSha.slice(0, 12)} but PR checks failed on the merged head ${headAfterMerge.slice(0, 12)} and the issue left the merge park before a repair round could queue`
      ),
    };
  }
  if (checks === "timeout") {
    return unproven(
      `synced ${input.baseBranch} ${input.baseSha.slice(0, 12)} but timed out waiting for PR checks on the merged head`
    );
  }
  const checkedTip = await readRemoteTip(cwd, input.branch, timeoutMs, input.headRemote);
  if (!checkedTip.ok || checkedTip.sha !== headAfterMerge) {
    return unproven("could not confirm the synced head is still the PR tip after polling checks");
  }
  return { kind: "green" };
}

/**
 * NOT-1800: resume the post-push checks wait on a head Dealer's own merge-entry
 * sync pushed (`base_update_pushed`) when the sync never reached its
 * `rereview_queued` audit (a restart mid-wait). Same poll, pin, bound and
 * failure routing as the in-sync wait; spends no base-sync budget (the push
 * already charged it) and writes no `failed` audit for an unproven wait —
 * the caller holds exactly as before.
 */
export async function awaitDealerSyncedHeadChecks(input: {
  cwd: string;
  issueId: string;
  instanceId: string;
  repo: string;
  branch: string;
  baseBranch: string;
  prNumber: number;
  approvedHeadSha: string;
  syncedHeadSha: string;
  baseSha: string;
  holdOnConflict: boolean;
  headRemoteUrl?: string;
  mergeReason: string;
}): Promise<SyncedHeadChecksVerdict> {
  const lead = `Auto-merge failed: ${input.mergeReason}`;
  const escalationEvidence: Record<string, unknown> = { [MERGE_FAILURE_EVIDENCE_KEY]: true };
  const failed = (detail: string): ConflictSyncOutcome => ({
    outcome: "escalate",
    reason: `${lead} (base sync ${input.baseBranch}: ${detail})`,
    evidence: escalationEvidence,
  });
  const headRemote = input.headRemoteUrl ? landingHeadRemoteName(input.issueId) : "origin";
  if (input.headRemoteUrl) {
    const remoteError = await ensureHeadRemote(
      input.cwd,
      input.headRemoteUrl,
      mergeSyncConfig.syncGitTimeoutMs,
      headRemote
    );
    if (remoteError) return { kind: "unproven", outcome: failed(`could not configure the head remote: ${remoteError}`) };
  }
  return awaitSyncedHeadChecksIn({
    ...input,
    headRemote,
    auditInput: {
      issueId: input.issueId,
      instanceId: input.instanceId,
      branch: input.branch,
      baseBranch: input.baseBranch,
      entry: "merge",
    },
    lead,
    escalationEvidence,
    failed,
  });
}

/**
 * Runs the NOT-310 self-resolution for one not-mergeable failure. See the
 * module doc for the bound, the safety invariant, and the fail-closed shape:
 * every refusal returns `skipped` so the caller escalates exactly as today.
 *
 * `entry` defaults to the merge path; `checks_wait` (NOT-354) and
 * `base_advanced` (NOT-356) need no `mergePr`, and their `mergeReason` is the
 * whole escalation lead-in (there is no "Auto-merge failed" to report).
 */
export async function runMergeConflictSync(opts: {
  issueId: string;
  instanceId: string;
  repo: string;
  branch: string;
  baseBranch: string;
  prNumber: number;
  mergeReason: string;
  mergePr?: MergePr;
  entry?: ConflictSyncEntry;
  /** NOT-356: the origin tip the caller validated; any other tip is not synced. */
  expectedHeadSha?: string;
  /** NOT-976: the `base_advanced` scan deferred this advance because a worker
   * session was running (`active_worker`); the session has since ended. The
   * episode's historical guards (a spent conflict-repair round, an earlier
   * push-only sync) must not block the merge attempt itself: a textually
   * clean merge spends neither counter. Only ever attempted head-pinned
   * (`expectedHeadSha` required — otherwise ignored) and only on the
   * `base_advanced` entry. The bound still applies to an actual conflict:
   * repair round already spent → escalate with the conflicting files;
   * otherwise the push-only `repair_needed` (the one repair round). */
  deferredBaseSync?: boolean;
  /** NOT-356: re-checked right before the push — a non-null reason refuses it. */
  beforePush?: () => string | null;
  /** NOT-747 merge entry: the head the approval covers. The sync only starts from
   * it, the retry merge is pinned to it, and a pushed base merge (a new SHA) is
   * returned as `head_moved` for re-review instead of merged. Required for the
   * merge entry — without it the sync is skipped (fail closed). */
  approvedHeadSha?: string;
  /** NOT-1739: a landing-lane request (no developer round may run for it) —
   * a conflicting base merge holds on needs_human naming the files and pushes
   * nothing instead of queueing the conflict-repair round, and terminally
   * failed post-sync checks likewise escalate instead of queueing the
   * post-sync CI repair round. Clean syncs are unaffected. */
  holdOnConflict?: boolean;
  /** NOT-1739: for a fork PR, the resolved head repository's git URL. The
   * sync fetches the head branch from (and pushes the synced merge back to)
   * this repository via the {@link LANDING_HEAD_REMOTE_NAME} remote instead
   * of `origin` — the branch name alone identifies nothing in the base
   * repository, where a same-named branch may be unrelated. The base branch
   * still syncs from `origin`. Absent = same-repository PR (today's path). */
  headRemoteUrl?: string;
}): Promise<ConflictSyncOutcome> {
  const entry: ConflictSyncEntry = opts.entry ?? "merge";
  // NOT-356: `base_advanced` takes the checks-wait shape (push-only, caller queues).
  const pushOnly = PUSH_ONLY_ENTRIES.has(entry);
  // NOT-976: a deferred base advance (worker was running at scan time) gets a
  // fresh head-pinned merge attempt despite the episode's spent guards below.
  const deferred = opts.deferredBaseSync === true && entry === "base_advanced" && !!opts.expectedHeadSha;
  const auditInput = {
    issueId: opts.issueId,
    instanceId: opts.instanceId,
    branch: opts.branch,
    baseBranch: opts.baseBranch,
    entry,
  };
  const lead = pushOnly ? opts.mergeReason : `Auto-merge failed: ${opts.mergeReason}`;
  // A merge failure's escalation offers retry_merge; a pre-review conflict has
  // nothing to retry, so it keeps the default policy_escalation choices.
  const escalationEvidence: Record<string, unknown> = pushOnly
    ? entry === "base_advanced"
      ? { baseAdvanced: true }
      : { checksConflict: true }
    : { [MERGE_FAILURE_EVIDENCE_KEY]: true };
  const skip = (reason: string, code?: "tip_moved" | "refused"): ConflictSyncOutcome => {
    auditSync(auditInput, "skipped", { reason, ...(code ? { code } : {}) });
    return code ? { outcome: "skipped", reason, code } : { outcome: "skipped", reason };
  };
  const failed = (detail: string): ConflictSyncOutcome => {
    auditSync(auditInput, "failed", { detail });
    return {
      outcome: "escalate",
      reason: `${lead} (base sync ${opts.baseBranch}: ${detail})`,
      evidence: escalationEvidence,
    };
  };

  // NOT-1780: an operator-paused issue is never synced — no checkout, no
  // merge, no push, and (via the queue guards below) no superseded step, on
  // any entry. The base may advance any number of times; the saved step
  // stays parked until an explicit resume. The hold is re-read at every
  // mutation boundary below (before the marked-merge commit, before any
  // escalate that would move the issue, and right before the push): a park
  // that lands while this sync is in flight — the issue is idle, so the
  // operator park happily succeeds mid-sync — must stop the sync before it
  // changes the PR branch or schedules anything.
  const pausedNow = (): string | null => {
    const held = getIssue(opts.issueId);
    return held ? operatorPauseReasonForIssue(held) : null;
  };
  const pauseReason = pausedNow();
  if (pauseReason !== null) {
    return skip(`issue is paused by the operator: ${pauseReason}`);
  }

  // The conflict-repair round already ran for this episode and the merge still
  // conflicts — escalate once with the file list, never sync again. NOT-976: a
  // deferred base sync is exempt from this pre-check — it attempts the merge
  // and only escalates here if the merge actually conflicts (below).
  const spent = conflictRepairSpent(opts.issueId, opts.instanceId);
  if (spent.spent && !deferred) {
    auditSync(auditInput, "conflict_spent", { files: spent.files });
    const filesText =
      spent.files.length > 0
        ? `Conflicting files: ${formatFileList(spent.files)}.`
        : "The conflicting files are unknown — the retry failed without a local merge.";
    return {
      outcome: "escalate",
      reason:
        `${lead} ` +
        `Dealer already synced ${opts.baseBranch} and ran one conflict-repair round; ` +
        `the PR still conflicts. ${filesText}`,
      evidence: {
        ...escalationEvidence,
        [MERGE_CONFLICT_FILES_EVIDENCE_KEY]: spent.files,
      },
    };
  }

  // NOT-354: a checks-wait sync already pushed this episode and the PR conflicts
  // again (the base moved under it) — the one repair round re-syncs and resolves,
  // never a second automatic sync. NOT-976: a deferred base advance still gets
  // its merge attempt (head-pinned above); an actual conflict below returns
  // the same `repair_needed` this guard would have returned blind.
  if (pushOnly && !deferred && checksWaitSyncSpent(opts.issueId, opts.instanceId)) {
    auditSync(auditInput, "repair_needed", { files: [], baseMovedAgain: true });
    return { outcome: "repair_needed", files: [] };
  }
  if (!pushOnly && !opts.mergePr) return skip("merge entry requires mergePr");
  if (entry === "merge" && !opts.approvedHeadSha) return skip("merge entry requires the approved head SHA");

  // NOT-747 + NOT-1050 (repair round 2): a merge-entry sync already sent a
  // synced head to re-review and the approved re-review still is not
  // mergeable — the shared post-approval budget is spent, so hold for a
  // human BEFORE any push or repair round. Queueing a conflict-repair round
  // here (the old behavior) let a base landing racing the final ancestry
  // read buy a second automated update + re-review past the 1-of-1 limit.
  //
  // Clean stale-base re-sync (NOT-1534): once the one update is spent, the
  // merge entry proceeds in clean-only mode instead — a conflicting merge
  // below holds here-equivalently (no push, no repair round), a clean one
  // pushes however many distinct base tips were already synced. The
  // budget_spent hold below is retained as a fail-closed guard for any
  // caller that reaches the merge entry without clean-only mode.
  const cleanOnly = entry === "merge" && (cleanResyncAvailable(opts.issueId, opts.instanceId) || opts.holdOnConflict === true);
  if (entry === "merge" && !cleanOnly && mergeSyncRereviewSpent(opts.issueId, opts.instanceId)) {
    const budget = postApprovalSyncBudget(opts.issueId, opts.instanceId);
    const limit = budget.limit;
    auditSync(auditInput, "budget_spent", {
      used: budget.used,
      limit,
      tips: budget.tips,
      resyncAfterRereview: true,
    });
    return {
      outcome: "escalate",
      reason:
        `${lead} ` +
        `Dealer already used ${budget.used} of ${limit} post-approval base sync(s) for this PR, ` +
        `so it will not sync, repair, or re-review again. The PR stays unmerged and no push was made. ` +
        `The approved head may still be behind the latest ${opts.baseBranch} tip (stale base).`,
      evidence: escalationEvidence,
    };
  }

  if (!opts.branch.trim()) return skip("issue has no branch to sync");
  let repoPath: string;
  let syncPath: string;
  let worktreesRoot: string;
  let managedIdentity: string | null = null;
  try {
    const resolution = classifyIssueRepo(opts.repo);
    if (resolution.kind === "managed") managedIdentity = resolution.identity;
    repoPath = resolution.repoPath;
    worktreesRoot = worktreesRootForResolution(resolution);
    syncPath = path.join(
      worktreesRoot,
      `${SYNC_PATH_INFIX}${opts.issueId.slice(0, 8)}`
    );
  } catch (err) {
    return skip(`repo did not classify: ${err instanceof Error ? err.message : String(err)}`);
  }
  const timeoutMs = mergeSyncConfig.syncGitTimeoutMs;

  // An existing checkout holding the branch belongs to someone else — except
  // our own merge-sync leftover from a crashed run, which a dead owner + clean
  // tree lets us adopt instead of failing closed.
  let existing: string | null;
  try {
    existing = await findWorktreeForBranch(repoPath, opts.branch);
  } catch (err) {
    return skip(`could not list worktrees: ${err instanceof Error ? err.message : String(err)}`);
  }
  let adopted = false;
  // NOT-1539: this issue's own finished developer checkout (dead owner, clean
  // tree) is released below once its HEAD is proven equal to the fetched
  // origin tip. Anything else holding the branch still fails closed.
  let releaseHolder: string | null = null;
  if (existing && tryRealpath(existing) !== tryRealpath(syncPath)) {
    const held = `branch already checked out at ${existing}`;
    if (!isIssueDeveloperWorktree(existing, opts.issueId, worktreesRoot)) return skip(held);
    const liveness = checkDeveloperWorktreeOwnerLiveness(existing);
    if (liveness.state === "alive") {
      return skip(`${held} (owner session ${liveness.sessionId} is live)`);
    }
    const clean = await isWorktreeClean(existing).catch(() => false);
    if (!clean) {
      // NOT-1882: a holder whose state exactly matches a leftover Dealer
      // itself recorded (own branch advance stranded its index at the old
      // tree) is released below — reset to the tip under the repo lock —
      // instead of holding dirty. No record, no release: genuine staged
      // or unstaged work keeps the hold exactly as before.
      const leftover = await matchRecordedStaleIndexLeftover({
        repo: repoPath,
        holderPath: existing,
        branch: opts.branch,
        issueId: opts.issueId,
      });
      if (!leftover.matched) return skip(`${held} (the checkout is dirty)`);
    }
    releaseHolder = existing;
  } else if (existing) {
    const liveness = checkDeveloperWorktreeOwnerLiveness(existing);
    if (liveness.state === "alive") {
      return skip(
        `sync checkout owned by a live session${liveness.sessionId ? ` (${liveness.sessionId})` : ""}`
      );
    }
    const clean = await isWorktreeClean(existing).catch(() => false);
    if (!clean) return skip("sync checkout is dirty");
    adopted = true;
  }

  // NOT-1739: a fork PR's head branch lives in the head repository. Fetch
  // and push it through the resolved head remote — never origin, where the
  // same-named branch may be unrelated (and its tip here is verified
  // against the approved head below before anything merges onto it).
  const headRemote = opts.headRemoteUrl ? landingHeadRemoteName(opts.issueId) : "origin";
  if (opts.headRemoteUrl) {
    const remoteError = await ensureHeadRemote(repoPath, opts.headRemoteUrl, timeoutMs, headRemote);
    if (remoteError) {
      return skip(`could not configure the head repository remote (${opts.headRemoteUrl}): ${remoteError}`);
    }
  }

  // Start at exactly what Dealer pushed (NOT-219 reuse semantics): fetch
  // <headRemote>/<branch> and fast-forward the local ref — never merge onto a stale
  // or diverged local branch.
  const reused = await fetchReusedBranch(repoPath, opts.branch, timeoutMs, headRemote);
  if (!reused.ok) return skip(`fetch ${headRemote}/${opts.branch} failed: ${reused.reason}`);
  if (reused.remoteSha == null) return skip(`${headRemote}/${opts.branch} does not exist`);
  // NOT-747: the head remote is not the approved head — confirmed movement; re-review it.
  if (entry === "merge" && reused.remoteSha !== opts.approvedHeadSha) {
    auditSync(auditInput, "head_moved", { approvedHeadSha: opts.approvedHeadSha, headSha: reused.remoteSha });
    return { outcome: "head_moved", headSha: reused.remoteSha };
  }
  if (opts.expectedHeadSha && reused.remoteSha !== opts.expectedHeadSha) {
    return skip(
      `${headRemote}/${opts.branch} moved to ${reused.remoteSha} (expected ${opts.expectedHeadSha})`,
      "tip_moved"
    );
  }
  if (releaseHolder) {
    const released = await releaseFinishedDeveloperWorktree({
      repoPath,
      holder: releaseHolder,
      branch: opts.branch,
      remoteSha: reused.remoteSha,
      issueId: opts.issueId,
    });
    if (!released.ok) return skip(`branch already checked out at ${releaseHolder} (${released.reason})`);
    auditSync(auditInput, "holder_released", { path: releaseHolder, sessionId: released.sessionId });
  }
  if (!adopted) {
    const ff = await fastForwardLocalBranchToSha({
      repo: repoPath,
      branch: opts.branch,
      sha: reused.remoteSha,
      expectedIssueId: opts.issueId,
    });
    if (!ff) return skip(`local ${opts.branch} is ahead of or diverged from ${headRemote}/${opts.branch}`);
  } else {
    // Never move a checked-out branch's ref — require the adopted checkout's
    // HEAD to already equal the fetched tip (a crashed run's partial merge
    // fails closed instead of being reinterpreted).
    const head = await revParseHead(existing!).catch(() => null);
    if (head !== reused.remoteSha) {
      return skip("adopted sync checkout is not at the fetched tip");
    }
  }
  const base = await fetchFreshBase(repoPath, opts.baseBranch, timeoutMs);
  if (!base.ok) return skip(`fetch origin/${opts.baseBranch} failed: ${base.reason}`);

  // NOT-1050 (repair round 6): enforce the shared post-approval budget at the
  // mutation boundary, not only in the scan caller. A push-only sync that
  // would replace the currently approved head is a post-approval base update
  // (charged by tip at its push below); when the budget is already spent on a
  // different tip, refuse BEFORE creating the checkout or pushing, whatever
  // the entry (`base_advanced` scan, deferred sync, `checks_wait`). A replay
  // of the already-charged tip stays allowed — it is the same update, counted
  // once. Pre-approval syncs (the head they replace was never approved) and
  // the merge entry (guarded at the top of this function) are unaffected.
  if (pushOnly) {
    const approvedNow = latestApprovedHeadSha(opts.issueId, opts.instanceId);
    if (approvedNow !== null && approvedNow === reused.remoteSha) {
      const budget = postApprovalSyncBudget(opts.issueId, opts.instanceId);
      if (budget.used >= budget.limit && !budget.tips.includes(base.sha)) {
        auditSync(auditInput, "budget_spent", {
          used: budget.used,
          limit: budget.limit,
          tips: budget.tips,
          postApproval: true,
          approvedHeadSha: approvedNow,
          attemptedBaseSha: base.sha,
        });
        return {
          outcome: "escalate",
          reason:
            `${lead} ` +
            `Dealer already used ${budget.used} of ${budget.limit} post-approval base sync(s) for this PR, ` +
            `so it will not sync again. The PR stays unmerged and no push was made.`,
          evidence: escalationEvidence,
        };
      }
    }
  }

  if (!adopted) {
    try {
      await withRepoLock(repoPath, async () => {
        // Our deterministic path with no registered checkout (crashed cleanup):
        // it can only hold a previous sync's reproducible state — clear it so
        // the add below cannot collide on the directory.
        if (fs.existsSync(syncPath)) fs.rmSync(syncPath, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(syncPath), { recursive: true });
        await pruneWorktrees(repoPath);
        await addWorktree({ repo: repoPath, path: syncPath, ref: opts.branch });
      });
    } catch (err) {
      return skip(`could not create sync checkout: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Merge the freshly fetched base. A nonzero exit with unmerged entries is a
  // textual conflict (repair round); a nonzero exit without them — or a
  // timeout kill — is a tool failure (escalate with the detail). HEAD around
  // the merge tells an "Already up to date" no-op from a real sync apart for
  // the retry-failure decision below.
  const headBeforeMerge = await revParseHead(syncPath).catch(() => null);
  let mergeError: SyncGitError | null = null;
  try {
    await gitExecImpl([...SYNC_GIT_IDENTITY_ARGS, "merge", "--no-edit", base.ref], {
      cwd: syncPath,
      timeoutMs,
    });
  } catch (err) {
    mergeError =
      err instanceof SyncGitError
        ? err
        : new SyncGitError(err instanceof Error ? err.message : String(err), {
            stdout: "",
            stderr: "",
            killed: false,
          });
  }
  if (mergeError) {
    const unmerged = await listUnmergedFiles(syncPath, timeoutMs).catch(() => null);
    // Drop the in-progress merge and our checkout without touching the branch:
    // the checkout was verified clean at the fetched origin tip before the
    // merge, so this loses nothing reproducible.
    const abandonSyncCheckout = async (): Promise<void> => {
      await abortMergeState(syncPath, timeoutMs).catch(() => {});
      const clean = await isWorktreeClean(syncPath).catch(() => false);
      if (!clean) {
        try {
          await withRepoLock(repoPath, async () => {
            await removeWorktree({ repo: repoPath, path: syncPath, force: true });
            await pruneWorktrees(repoPath);
          });
        } catch {
          // Leave it; the repair round reports it through the normal path.
        }
      } else {
        await cleanupSyncCheckout(repoPath, syncPath);
      }
    };
    // NOT-1780: a park that landed during the merge/fetches above stops the
    // sync here — no repair round, no escalate moving the issue, nothing
    // pushed; the saved step stays exactly as parked.
    const heldDuringMerge = pausedNow();
    if (heldDuringMerge !== null) {
      await abandonSyncCheckout();
      return skip(`issue is paused by the operator: ${heldDuringMerge}`);
    }
    if (mergeError.killed) {
      await abandonSyncCheckout();
      return failed(`merge of origin/${opts.baseBranch} timed out after ${timeoutMs}ms`);
    }
    if (unmerged === null) {
      await abandonSyncCheckout();
      return failed(`merge failed and the conflict list was unreadable: ${mergeError.message}`);
    }
    if (unmerged.length === 0) {
      await abandonSyncCheckout();
      return failed(`merge failed: ${mergeError.message}`);
    }
    // NOT-1739 (repair round 3): a landing request runs no developer round,
    // so ANY conflicting base merge holds here — naming the files, pushing
    // nothing — before golden regeneration gets a chance to resolve it.
    // A golden-only textual conflict is still a conflicting landing sync:
    // regenerating traces and pushing would land a head the vouched-for
    // landing never named, contrary to the landing contract. Non-landing
    // syncs keep the NOT-1537/NOT-1717 regeneration flow below.
    if (opts.holdOnConflict === true) {
      await abandonSyncCheckout();
      auditSync(auditInput, "conflict_hold", { files: unmerged, baseSha: base.sha });
      return {
        outcome: "escalate",
        reason:
          `${lead} ` +
          `the latest ${opts.baseBranch} ${base.sha} conflicts with the PR head ` +
          `(conflicting files: ${formatFileList(unmerged)}), so the landing holds for a human. ` +
          `No push was made and no repair round was queued. The PR stays unmerged.`,
        evidence: {
          ...escalationEvidence,
          [MERGE_CONFLICT_FILES_EVIDENCE_KEY]: unmerged.slice(0, CONFLICTING_FILES_MAX),
        },
      };
    }
    // NOT-1537: agent-box golden-only conflicts resolve here by regenerating
    // the declared traces with the helper from the trusted pinned base —
    // no repair round is spent and the merge below flows through the same
    // clean-merge gates (tip recheck, plain push, checks, re-review). A
    // generator failure escalates with the conflicting paths and pushes
    // nothing; mixed/unrelated/missing-helper falls through untouched.
    const golden = await tryGoldenRegeneration({
      repoPath,
      syncPath,
      baseSha: base.sha,
      managedIdentity,
      conflictedFiles: unmerged,
      tipSha: headBeforeMerge ?? (await revParseHead(syncPath).catch(() => null)),
      timeoutMs,
    }).catch(
      (err): GoldenRegenAttempt => ({
        kind: "failed",
        files: unmerged,
        detail: err instanceof Error ? err.message : String(err),
      })
    );
    if (golden.kind === "failed") {
      // NOT-1780: a park landing during golden regeneration stops the sync
      // before any escalate can move the parked issue.
      const heldDuringGolden = pausedNow();
      if (heldDuringGolden !== null) {
        await abandonSyncCheckout();
        return skip(`issue is paused by the operator: ${heldDuringGolden}`);
      }
      await abandonSyncCheckout();
      auditSync(auditInput, "golden_failed", { files: golden.files, baseSha: base.sha, detail: golden.detail });
      return {
        outcome: "escalate",
        reason:
          `${lead} ` +
          `agent-box golden regeneration (${GOLDEN_SYNC_HELPER_PATH} from the pinned ${opts.baseBranch} ${base.sha.slice(0, 12)}) failed for conflicting files ${formatFileList(golden.files)}: ${golden.detail} ` +
          `No push was made.`,
        evidence: {
          ...escalationEvidence,
          [MERGE_CONFLICT_FILES_EVIDENCE_KEY]: golden.files.slice(0, CONFLICTING_FILES_MAX),
        },
      };
    }
    if (golden.kind === "resolved") {
      auditSync(auditInput, "golden_synced", {
        files: golden.files,
        baseSha: base.sha,
        headSha: await revParseHead(syncPath).catch(() => null),
      });
    }
    // NOT-1739: the landing hold for a conflicting sync already returned
    // above (repair round 3), before golden regeneration could resolve it.
    // Clean stale-base re-sync: past the one post-approval update only a
    // conflict-free base merge may sync. A conflict holds for a human exactly
    // like the spent budget did — no marked merge, no repair round, no push.
    // (A golden-regenerated merge is conflict-free by construction and skips
    // this hold, flowing into the normal clean-merge gates below.)
    if (golden.kind !== "resolved" && cleanOnly) {
      await abandonSyncCheckout();
      const budget = postApprovalSyncBudget(opts.issueId, opts.instanceId);
      auditSync(auditInput, "budget_spent", {
        used: budget.used,
        limit: budget.limit,
        tips: budget.tips,
        resyncAfterRereview: true,
        cleanResyncConflict: true,
        files: unmerged,
      });
      return {
        outcome: "escalate",
        reason:
          `${lead} ` +
          `Dealer already used ${budget.used} of ${budget.limit} post-approval base sync(s) for this PR, ` +
          `and the latest ${opts.baseBranch} no longer merges cleanly (conflicting files: ${formatFileList(unmerged)}), ` +
          `so it will not sync, repair, or re-review again. The PR stays unmerged and no push was made. ` +
          `The approved head may still be behind the latest ${opts.baseBranch} tip (stale base).`,
        // Same evidence as the spent-budget hold, so the hold keeps its
        // manual-merge + retry_merge choices instead of offering a repair round.
        evidence: escalationEvidence,
      };
    }
    // NOT-976: the deferred merge really conflicts and this episode already
    // spent its conflict-repair round — the bound holds: escalate once with
    // the actual conflicting files, never a second repair round (and no
    // marked merge is pinned for a round that will not run).
    if (golden.kind !== "resolved" && pushOnly && deferred && spent.spent) {
      await abandonSyncCheckout();
      auditSync(auditInput, "conflict_spent", { files: unmerged });
      return {
        outcome: "escalate",
        reason:
          `${lead} ` +
          `Dealer already synced ${opts.baseBranch} and ran one conflict-repair round; ` +
          `the PR still conflicts. Conflicting files: ${formatFileList(unmerged)}.`,
        evidence: {
          ...escalationEvidence,
          [MERGE_CONFLICT_FILES_EVIDENCE_KEY]: unmerged.slice(0, CONFLICTING_FILES_MAX),
        },
      };
    }
    // NOT-1384: stage the conflicted merge and commit it with both parents
    // and its markers intact instead of aborting. The commit advances the
    // local issue branch and pins the repair round to it: the worker starts
    // on this exact merge (no fetch, no re-merge — a Runner worker can do
    // neither), resolves the markers in the listed files, runs the suite
    // and commits. The marked merge itself is never pushed; the marker
    // gates (Runner import, developer push) reject a head that still
    // carries markers before anything publishes. Skipped when NOT-1537
    // golden regeneration already committed the (marker-free) merge above.
    if (golden.kind !== "resolved") {
      // NOT-1780: a park that landed while the conflict was being classified
      // (or golden regeneration was attempted) stops the sync before the
      // marked merge is committed or any repair round is queued/returned —
      // the queue helper would refuse, but a `repair_needed` outcome must
      // not escape either.
      const heldBeforeRepair = pausedNow();
      if (heldBeforeRepair !== null) {
        await abandonSyncCheckout();
        return skip(`issue is paused by the operator: ${heldBeforeRepair}`);
      }
      let mergeCommitSha: string | null = null;
      try {
        await gitExecImpl(["add", "-A"], { cwd: syncPath, timeoutMs });
        await gitExecImpl([...SYNC_GIT_IDENTITY_ARGS, "commit", "-q", "--no-edit"], {
          cwd: syncPath,
          timeoutMs,
        });
        mergeCommitSha = await revParseHead(syncPath).catch(() => null);
        if (!mergeCommitSha) throw new Error("the marked merge commit did not resolve");
        const { stdout } = await gitExecImpl(["rev-list", "--parents", "-n", "1", "HEAD"], {
          cwd: syncPath,
          timeoutMs,
        });
        const parents = stdout.trim().split(/\s+/).filter(Boolean);
        if (parents.length !== 3 || parents[0] !== mergeCommitSha) {
          throw new Error("the marked merge commit does not have both parents");
        }
      } catch (err) {
        await abandonSyncCheckout().catch(() => {});
        return failed(
          `could not commit the marked merge of origin/${opts.baseBranch}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      // Pin only while origin is still the tip we merged onto; a moved tip
      // resets the local branch and falls back to the unpinned repair round.
      const tipAfterMark = await readRemoteTip(syncPath, opts.branch, timeoutMs, headRemote);
      if (!tipAfterMark.ok || tipAfterMark.sha !== reused.remoteSha) {
        mergeCommitSha = null;
        await gitExecImpl(["reset", "--hard", reused.remoteSha], { cwd: syncPath, timeoutMs }).catch(() => {});
      }
      const files = unmerged.slice(0, CONFLICTING_FILES_MAX);
      if (pushOnly) {
        await cleanupSyncCheckout(repoPath, syncPath);
        auditSync(auditInput, "repair_needed", {
          files: unmerged,
          ...(mergeCommitSha ? { mergeCommitSha } : {}),
        });
        return mergeCommitSha
          ? { outcome: "repair_needed", files, mergeCommitSha }
          : { outcome: "repair_needed", files };
      }
      const queued = queueConflictRepairRound({
        issueId: opts.issueId,
        instanceId: opts.instanceId,
        baseBranch: opts.baseBranch,
        branch: opts.branch,
        files,
        ...(mergeCommitSha ? { mergeCommitSha } : {}),
      });
      if (!queued) {
        await gitExecImpl(["reset", "--hard", reused.remoteSha], { cwd: syncPath, timeoutMs }).catch(() => {});
        await cleanupSyncCheckout(repoPath, syncPath);
        return skip("issue left the merge park before the repair round queued");
      }
      await cleanupSyncCheckout(repoPath, syncPath);
      auditSync(auditInput, "repair_queued", {
        files: unmerged,
        ...(mergeCommitSha ? { mergeCommitSha } : {}),
      });
      return { outcome: "repair_queued", workItemId: queued.id, round: queued.round };
    }
  }

  // NOT-1717: a CLEAN merge can still leave declared golden traces stale
  // (disjoint inputs merged from opposite sides), so for agent-box the
  // pinned helper from the trusted base redoes the merge and regenerates
  // them before anything pushes — the same verified gates as the conflict
  // path, then the same tip recheck / plain push / pinned checks below.
  // Only a merge that actually moved the head attempts it: an already
  // up-to-date branch (same tip re-run) is a verified no-op and must never
  // spin the helper. Not-applicable (unrelated repo, no declared traces,
  // missing helper) keeps the ordinary clean merge untouched; a helper or
  // verification failure escalates with nothing pushed.
  if (!mergeError && headBeforeMerge !== null) {
    const headAfterOrdinaryMerge = await revParseHead(syncPath).catch(() => null);
    if (headAfterOrdinaryMerge !== null && headAfterOrdinaryMerge !== headBeforeMerge) {
      const golden = await tryGoldenRegeneration({
        repoPath,
        syncPath,
        baseSha: base.sha,
        managedIdentity,
        conflictedFiles: null,
        tipSha: headBeforeMerge,
        timeoutMs,
      }).catch(
        (err): GoldenRegenAttempt => ({
          kind: "failed",
          files: [],
          detail: err instanceof Error ? err.message : String(err),
        })
      );
      if (golden.kind === "failed") {
        // NOT-1780: a park landing during golden regeneration stops the sync
        // before any escalate can move the parked issue.
        const heldDuringGolden = pausedNow();
        await gitExecImpl(["reset", "--hard", reused.remoteSha], { cwd: syncPath, timeoutMs }).catch(() => {});
        await cleanupSyncCheckout(repoPath, syncPath);
        if (heldDuringGolden !== null) return skip(`issue is paused by the operator: ${heldDuringGolden}`);
        auditSync(auditInput, "golden_failed", {
          files: golden.files,
          baseSha: base.sha,
          detail: golden.detail,
          cleanMerge: true,
        });
        return {
          outcome: "escalate",
          reason:
            `${lead} ` +
            `agent-box golden regeneration (${GOLDEN_SYNC_HELPER_PATH} from the pinned ${opts.baseBranch} ${base.sha.slice(0, 12)}) failed for files ${formatFileList(golden.files)}: ${golden.detail} ` +
            `No push was made.`,
          evidence: {
            ...escalationEvidence,
            [MERGE_CONFLICT_FILES_EVIDENCE_KEY]: golden.files.slice(0, CONFLICTING_FILES_MAX),
          },
        };
      }
      if (golden.kind === "resolved") {
        auditSync(auditInput, "golden_synced", {
          files: golden.files,
          baseSha: base.sha,
          cleanMerge: true,
          headSha: await revParseHead(syncPath).catch(() => null),
        });
      }
    }
  }
  const headAfterMerge = await revParseHead(syncPath).catch(() => null);
  // Null when a rev-parse failed — unknown, never "unchanged". (A successful
  // merge + push means the branch contains the base either way; only the
  // already-up-to-date claim needs a verified-unchanged HEAD.)
  const mergeChangedHead =
    headBeforeMerge === null || headAfterMerge === null
      ? null
      : headBeforeMerge !== headAfterMerge;

  // NOT-356: re-pin origin's tip right before the push. The plain push rejects
  // divergent or forward movement on its own, but a hand reset to an ancestor
  // of the fetched tip would let our merge fast-forward over it and silently
  // undo the edit — any tip other than the one we merged onto is not ours.
  const tipNow = await readRemoteTip(syncPath, opts.branch, timeoutMs, headRemote);
  if (!tipNow.ok || tipNow.sha !== reused.remoteSha) {
    await gitExecImpl(["reset", "--hard", reused.remoteSha], { cwd: syncPath, timeoutMs }).catch(() => {});
    await cleanupSyncCheckout(repoPath, syncPath);
    return !tipNow.ok
      ? skip(`could not re-read ${headRemote}/${opts.branch} before the push: ${tipNow.reason}`)
      : skip(
          `${headRemote}/${opts.branch} moved to ${tipNow.sha ?? "(deleted)"} during the sync (fetched ${reused.remoteSha})`,
          "tip_moved"
        );
  }
  // NOT-356: the caller's ownership/idleness rule, re-checked at the mutation
  // boundary — after the last await, so nothing can close the issue or start a
  // worker between this check and the push starting.
  const refusal = opts.beforePush?.() ?? null;
  if (refusal) {
    // Drop our unpushed base merge so the branch ref is back at the fetched tip.
    await gitExecImpl(["reset", "--hard", reused.remoteSha], { cwd: syncPath, timeoutMs }).catch(() => {});
    await cleanupSyncCheckout(repoPath, syncPath);
    return skip(refusal, "refused");
  }
  // NOT-1780: the operator hold is re-read here, at the mutation boundary,
  // synchronously before the push starts — a park that landed at any await
  // above (fetches, checkout, merge, golden regeneration) must not let this
  // sync change the PR branch while the issue reads Paused. Internal to the
  // sync, so callers that pass no `beforePush` guard are covered too. The
  // unpushed base merge is dropped exactly like a refused push above.
  const heldBeforePush = pausedNow();
  if (heldBeforePush !== null) {
    await gitExecImpl(["reset", "--hard", reused.remoteSha], { cwd: syncPath, timeoutMs }).catch(() => {});
    await cleanupSyncCheckout(repoPath, syncPath);
    return skip(`issue is paused by the operator: ${heldBeforePush}`, "refused");
  }

  // Plain push, never force — the refspec mirrors pushBranch exactly.
  let pushError: string | null = null;
  try {
    await gitExecImpl(["push", "-u", headRemote, `HEAD:refs/heads/${opts.branch}`], {
      cwd: syncPath,
      timeoutMs,
    });
  } catch (err) {
    pushError = err instanceof Error ? err.message : String(err);
  }
  if (pushError !== null) {
    // NOT-1050 (repair round 4): a push error is ambiguous — the update may
    // have landed before the failure (timeout, dropped connection). Re-read
    // the remote tip: only a tip verified to be our merged head counts as
    // pushed (and is charged below); anything else fails closed uncharged,
    // exactly as a refused push did. An unreadable merged head cannot be
    // verified either way, so it stays uncharged — the finalize gate still
    // routes the moved remote head to re-review instead of merging it.
    const tip = headAfterMerge
      ? await readRemoteTip(syncPath, opts.branch, timeoutMs, headRemote).catch(() => ({ ok: false as const, reason: "unreadable" }))
      : null;
    if (!tip?.ok || !headAfterMerge || tip.sha !== headAfterMerge) {
      await cleanupSyncCheckout(repoPath, syncPath);
      return failed(`could not push the synced branch: ${pushError}`);
    }
  }

  // NOT-1050 (repair round 3): charge the post-approval budget NOW, at the
  // successful push — before the fallible checks poll and tip confirmation
  // below. Counting only the later `rereview_queued` audit let a pushed head
  // whose checks failed (or timed out, or could not be confirmed) spend
  // nothing, so a retry routing that head through review could earn a second
  // automatic base update in the same instance. A verified no-op merge
  // (`mergeChangedHead === false`, head unchanged) pushes nothing new and is
  // never charged; an unreadable head (`null`) is not verified no-op, so it
  // charges by base tip. The success path's `rereview_queued` audit below
  // names the same tip and dedupes in {@link postApprovalSyncBudget}.
  if (!pushOnly && mergeChangedHead !== false) {
    auditSync(auditInput, "base_update_pushed", {
      baseSha: base.sha,
      approvedHeadSha: opts.approvedHeadSha,
      headSha: headAfterMerge,
      mergeChangedHead,
    });
    // NOT-1050 (repair round 4): auditSync is best-effort (it swallows append
    // failures), but this charge is budget, not observability — a lost append
    // would let a retry earn a second automatic update. Re-read the durable
    // budget and fail closed (before any checks poll or retry merge) when the
    // pushed tip is not recorded as spent.
    const charged = postApprovalSyncBudget(opts.issueId, opts.instanceId);
    if (!charged.tips.includes(base.sha)) {
      await cleanupSyncCheckout(repoPath, syncPath);
      return failed(
        `pushed the ${opts.baseBranch} ${base.sha.slice(0, 12)} update but could not durably record the post-approval sync budget; not proceeding until a human checks`
      );
    }
  }

  // NOT-354: the push-only entries stop at the push — the deferred CI wait
  // re-polls the pushed head through the normal publish-only path.
  if (pushOnly) {
    // NOT-1050 (repair round 5): a push-only sync that replaces the currently
    // approved head is a post-approval base update even though no merge entry
    // ran it (a `base_advanced` scan on a final_review / needs_human sibling
    // pushes a new head, invalidates the approval, and queues checks plus
    // re-review). Charge the shared budget at this push — audited
    // `postApproval` on the `synced` event, counted by tip in
    // {@link postApprovalSyncBudget} — so scan-first ordering spends the one
    // update and a later finalize holds at 1 of 1 instead of syncing again.
    // A sync onto a never-approved head, and a verified no-op merge, never
    // charge. Like the merge-entry charge above, a lost audit append fails
    // closed instead of leaving the pushed update uncounted.
    const approvedHeadSha = latestApprovedHeadSha(opts.issueId, opts.instanceId);
    const postApproval =
      approvedHeadSha !== null && approvedHeadSha === reused.remoteSha && mergeChangedHead !== false;
    await cleanupSyncCheckout(repoPath, syncPath);
    auditSync(auditInput, "synced", {
      baseSha: base.sha,
      headSha: headAfterMerge,
      mergeChangedHead,
      ...(postApproval ? { postApproval: true, approvedHeadSha } : {}),
    });
    if (postApproval) {
      const charged = postApprovalSyncBudget(opts.issueId, opts.instanceId);
      if (!charged.tips.includes(base.sha)) {
        return failed(
          `pushed the ${opts.baseBranch} ${base.sha.slice(0, 12)} update but could not durably record the post-approval sync budget; not proceeding until a human checks`
        );
      }
    }
    return { outcome: "synced", headSha: headAfterMerge };
  }

  if (headAfterMerge === null) {
    await cleanupSyncCheckout(repoPath, syncPath);
    return failed("could not identify the synced head for a pinned merge");
  }

  // Wait for checks on the new head exactly as the developer effect does, then
  // retry the merge once. A failed/timed-out poll escalates directly — retrying
  // the merge against red or unknown checks cannot succeed.
  const verdict = await awaitSyncedHeadChecksIn({
    cwd: syncPath,
    issueId: opts.issueId,
    instanceId: opts.instanceId,
    repo: opts.repo,
    branch: opts.branch,
    baseBranch: opts.baseBranch,
    prNumber: opts.prNumber,
    approvedHeadSha: opts.approvedHeadSha!,
    syncedHeadSha: headAfterMerge,
    baseSha: base.sha,
    holdOnConflict: opts.holdOnConflict === true,
    headRemote,
    auditInput,
    lead,
    escalationEvidence,
    failed,
  });
  await cleanupSyncCheckout(repoPath, syncPath);
  if (verdict.kind !== "green") return verdict.outcome;

  // NOT-747: the pushed base merge is a new head the approval never covered —
  // re-review it (its checks just passed) instead of merging on the old approval.
  // Only a verified no-op merge ("Already up to date") keeps the approved head.
  if (mergeChangedHead !== false) {
    auditSync(auditInput, "rereview_queued", {
      baseSha: base.sha,
      approvedHeadSha: opts.approvedHeadSha,
      headSha: headAfterMerge,
    });
    return { outcome: "head_moved", headSha: headAfterMerge };
  }

  // NOT-1050: re-read the latest base ancestry immediately before the retry
  // merge. A landing between the sync fetch and this retry would otherwise
  // merge the approved head onto a base it no longer contains; an advanced
  // base takes the same repair round a post-retry conflict earns, and an
  // unreadable base fails closed — never a stale pinned merge.
  const preRetryAdvance = await checkBaseAdvanced(repoPath, opts.baseBranch, base.sha, timeoutMs);
  if (preRetryAdvance.fetchFailed) {
    return failed(`could not re-check ${opts.baseBranch} ancestry before the retry merge`);
  }
  // NOT-1050 (repair round 4): `advanced` only recognizes a descendant of the
  // synced tip. A rewritten base (sideways force-push) is neither a descendant
  // nor contained in the approved head, yet the descendant check alone would
  // let the pinned retry merge the approved head onto that rewritten base —
  // the exact stale-base merge this gate exists to prevent. A fresh tip the
  // approved head does not contain fails closed here (escalate, no retry, no
  // repair round); a rewound tip the head already contains is safe to retry.
  if (!preRetryAdvance.advanced && preRetryAdvance.freshSha !== base.sha) {
    const contained = await isAncestor(repoPath, preRetryAdvance.freshSha!, opts.approvedHeadSha!).catch(
      () => false
    );
    if (!contained) {
      return failed(
        `${opts.baseBranch} moved to ${preRetryAdvance.freshSha!.slice(0, 12)} in a way the approved head does not contain (rewritten base); not retrying the merge onto it`
      );
    }
  }
  if (preRetryAdvance.advanced) {
    // NOT-1739: a landing holds instead of queueing a repair round.
    if (opts.holdOnConflict === true) {
      return {
        outcome: "escalate",
        reason:
          `${lead} ${opts.baseBranch} advanced to ${preRetryAdvance.freshSha} before the retry merge, ` +
          `so the landing holds for a human. No repair round was queued. The PR stays unmerged.`,
        evidence: escalationEvidence,
      };
    }
    const queued = queueConflictRepairRound({
      issueId: opts.issueId,
      instanceId: opts.instanceId,
      baseBranch: opts.baseBranch,
      branch: opts.branch,
      files: [],
    });
    if (!queued) return skip("issue left the merge park before the repair round queued");
    auditSync(auditInput, "repair_queued", { files: [], baseMovedAgain: true });
    return { outcome: "repair_queued", workItemId: queued.id, round: queued.round };
  }

  const retry = await opts.mergePr!({
    cwd: repoPath,
    number: opts.prNumber,
    expectedHeadSha: opts.approvedHeadSha!,
  });
  if (!retry.ok && retry.headMoved) {
    auditSync(auditInput, "head_moved", {
      approvedHeadSha: opts.approvedHeadSha,
      headSha: retry.headMoved.currentHeadSha,
    });
    return { outcome: "head_moved", headSha: retry.headMoved.currentHeadSha };
  }
  if (retry.ok) {
    auditSync(auditInput, "merged", { baseSha: base.sha });
    return retry.alreadyMerged ? { outcome: "merged", alreadyMerged: true } : { outcome: "merged" };
  }
  if (isMergeConflictFailure(retry.reason)) {
    // The retry failed the same way. Only a base that actually advanced past
    // the synced tip is new staleness worth a repair round — anything else (a
    // policy block, a dismissed approval, GitHub's stale mergeability cache)
    // is not something a merge-resolve round can fix, so escalate directly
    // with the retry's reason instead of spending a round on a false
    // "base moved". This also covers the "Already up to date" no-op merge:
    // the branch already contains the base, so there is nothing to resolve.
    const advance = await checkBaseAdvanced(repoPath, opts.baseBranch, base.sha, timeoutMs);
    if (!advance.advanced) {
      const short = (sha: string) => sha.slice(0, 12);
      const note = advance.fetchFailed
        ? `could not re-check ${opts.baseBranch} after the retry, so no repair round was queued`
        : advance.freshSha === base.sha
          ? mergeChangedHead === false
            ? `branch already contains ${opts.baseBranch} ${short(base.sha)} — not a staleness conflict`
            : `branch now contains ${opts.baseBranch} ${short(base.sha)} — not a staleness conflict`
          : `${opts.baseBranch} was rewritten since the sync (${short(base.sha)} → ${short(advance.freshSha!)}); needs a human look`;
      auditSync(auditInput, "failed", {
        detail: retry.reason,
        mergeChangedHead,
        baseSha: base.sha,
        freshBaseSha: advance.freshSha,
      });
      return {
        outcome: "escalate",
        reason: `Auto-merge failed: ${retry.reason} (${note})`,
        evidence: { [MERGE_FAILURE_EVIDENCE_KEY]: true },
      };
    }
    // The base moved again under us — the one repair round re-syncs + resolves.
    // NOT-1739: a landing holds instead of queueing that round.
    if (opts.holdOnConflict === true) {
      return {
        outcome: "escalate",
        reason:
          `${lead} ${opts.baseBranch} advanced to ${advance.freshSha} during the retry, ` +
          `so the landing holds for a human. No repair round was queued. The PR stays unmerged.`,
        evidence: escalationEvidence,
      };
    }
    const queued = queueConflictRepairRound({
      issueId: opts.issueId,
      instanceId: opts.instanceId,
      baseBranch: opts.baseBranch,
      branch: opts.branch,
      files: [],
    });
    if (!queued) return skip("issue left the merge park before the repair round queued");
    auditSync(auditInput, "repair_queued", { files: [], baseMovedAgain: true });
    return { outcome: "repair_queued", workItemId: queued.id, round: queued.round };
  }
  auditSync(auditInput, "failed", { detail: retry.reason });
  return {
    outcome: "escalate",
    reason:
      `Auto-merge failed: ${retry.reason} ` +
      `(after syncing ${opts.baseBranch} ${base.sha.slice(0, 12)})`,
    evidence: { [MERGE_FAILURE_EVIDENCE_KEY]: true },
  };
}
