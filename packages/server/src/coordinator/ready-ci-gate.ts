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
// return a non-proceed outcome that the caller escalates. NOT-1025: while
// required CI is queued/in-progress the wait keeps polling to its ceiling
// (45m by default in auto-merge.ts); it holds only on a completed red check
// or on expiry without green, and each hold names which happened and how
// long the wait actually lasted. This module never reruns, dispatches, or
// pushes — it only reads runs and promotes the PR.
//
// Crash/retry safety: the pre-promotion snapshot lives in a workflow event, so
// a re-entry after `gh pr ready` (crash recovery, or the operator's
// retry_merge) resumes the same wait for the same head instead of treating the
// now-non-draft PR as already verified.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appendWorkflowEvent, listWorkflowEventsForIssue } from "../repository/workflow-events.js";

const run = promisify(execFile);

/** Bound each `gh` read/promotion. Mirrors `GH_MERGE_TIMEOUT_MS` (no import: auto-merge imports this module). */
export const READY_CI_GH_TIMEOUT_MS = 20_000;

export const READY_PROMOTED_EVENT = "auto_merge.ready_promoted" as const;

export interface ReadyCiPrView {
  isDraft: boolean;
  headSha: string;
  state: string;
}

export interface ReadyCiRun {
  id: number;
  status: string | null;
  conclusion: string | null;
  event: string | null;
  name: string | null;
}

/** The `gh`/git reads the gate needs — a seam so tests never shell out. */
export interface ReadyCiGh {
  /** Throws on any `gh` failure. */
  viewPr(opts: { cwd: string; number: number }): Promise<ReadyCiPrView>;
  /** Throws on any `gh` failure (callers decide which are fatal). */
  markReady(opts: { cwd: string; number: number }): Promise<void>;
  /** Actions runs for exactly `headSha`. Throws on any `gh` failure. */
  listRunsForHead(opts: { cwd: string; headSha: string }): Promise<ReadyCiRun[]>;
  /** Base-ref workflows that run on `ready_for_review`. null = unknown. */
  readyWorkflows(opts: { cwd: string; baseRef: string }): Promise<ReadyWorkflow[] | null>;
}

/** A base-ref workflow that runs on `pull_request` `ready_for_review`. */
export interface ReadyWorkflow {
  /** Actions `workflowName`: the top-level `name:`, else the file path (GitHub's fallback). */
  name: string;
  /** Has a `paths`/`paths-ignore` filter on `pull_request`, so it may not run at all. */
  pathFiltered: boolean;
}

export type ReadyCiOutcome =
  | { kind: "proceed"; headSha: string | null; waited: boolean }
  | {
      kind: "ci_failed" | "ci_unavailable" | "head_moved" | "gh_failed";
      reason: string;
      headSha: string | null;
    };

const OK_CONCLUSIONS = new Set(["success", "neutral"]);
/** `skipped` is neither pass nor fail here: a skipped run cannot authorize a merge. */
const NEUTRAL_CONCLUSIONS = new Set(["skipped"]);

function errText(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown; killed?: boolean; signal?: string | null };
  if (e?.killed || e?.signal === "SIGTERM") return `gh timed out after ${READY_CI_GH_TIMEOUT_MS}ms`;
  if (typeof e?.stderr === "string" && e.stderr.trim()) return e.stderr.trim();
  return err instanceof Error ? err.message : String(err);
}

/**
 * Does any workflow in `content` list `ready_for_review` among its
 * `pull_request` activity types? Text scan of the `on:` block, same style as
 * `workflowHasPullRequestTrigger`; leans toward true (waiting) on ambiguity.
 */
export function workflowRunsOnReadyForReview(content: string): boolean {
  const lines = content.split("\n");
  const onIdx = lines.findIndex((l) => /^\s*["']?on["']?\s*:/.test(l));
  if (onIdx < 0) return false;
  for (let i = onIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (i > onIdx && /^\S/.test(line)) break;
    if (/\bready_for_review\b/.test(line.replace(/#.*$/, ""))) return true;
  }
  return false;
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
    const line = lines[i]!.replace(/#.*$/, "");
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

async function baseRefReadyWorkflows(cwd: string, baseRef: string): Promise<ReadyWorkflow[] | null> {
  let listing: string;
  try {
    listing = (
      await run("git", ["ls-tree", "-r", `origin/${baseRef}`, "--name-only", ".github/workflows"], {
        cwd,
        timeout: READY_CI_GH_TIMEOUT_MS,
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
      content = (await run("git", ["show", `origin/${baseRef}:${file}`], { cwd, timeout: READY_CI_GH_TIMEOUT_MS }))
        .stdout;
    } catch {
      return null;
    }
    if (!workflowRunsOnReadyForReview(content)) continue;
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

export const realReadyCiGh: ReadyCiGh = {
  async viewPr({ cwd, number }) {
    const { stdout } = await run("gh", ["pr", "view", String(number), "--json", "isDraft,headRefOid,state"], {
      cwd,
      encoding: "utf8",
      timeout: READY_CI_GH_TIMEOUT_MS,
    });
    const raw = JSON.parse(stdout) as { isDraft?: unknown; headRefOid?: unknown; state?: unknown };
    if (typeof raw.headRefOid !== "string" || !raw.headRefOid) throw new Error("gh pr view returned no headRefOid");
    return { isDraft: raw.isDraft === true, headSha: raw.headRefOid, state: String(raw.state ?? "") };
  },
  async markReady({ cwd, number }) {
    await run("gh", ["pr", "ready", String(number)], { cwd, encoding: "utf8", timeout: READY_CI_GH_TIMEOUT_MS });
  },
  async listRunsForHead({ cwd, headSha }) {
    const { stdout } = await run(
      "gh",
      ["run", "list", "--commit", headSha, "--limit", "50", "--json", "databaseId,status,conclusion,event,workflowName"],
      { cwd, encoding: "utf8", timeout: READY_CI_GH_TIMEOUT_MS }
    );
    return parseRuns(stdout);
  },
  readyWorkflows: ({ cwd, baseRef }) => baseRefReadyWorkflows(cwd, baseRef),
};

/** The pre-promotion run ids recorded for `headSha`, or null when this head was never promoted by the gate. */
export function readPromotionRecord(issueId: string, headSha: string): number[] | null {
  const events = listWorkflowEventsForIssue(issueId);
  for (let i = events.length - 1; i >= 0; i--) {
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
  timeoutMs: number;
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
  const gh = opts.gh ?? realReadyCiGh;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;

  let view: ReadyCiPrView;
  try {
    view = await gh.viewPr({ cwd: opts.cwd, number: opts.number });
  } catch (err) {
    return { kind: "gh_failed", reason: `gh pr view failed: ${errText(err)}`, headSha: opts.expectedHeadSha };
  }
  // Already merged (crash after merge, or a human merged it): the merge call reports alreadyMerged.
  if (view.state.toUpperCase() === "MERGED") return { kind: "proceed", headSha: null, waited: false };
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
  const readyWorkflows = await gh.readyWorkflows({ cwd: opts.cwd, baseRef: opts.baseRef });
  const gated = readyWorkflows == null || readyWorkflows.length > 0;
  // The workflows whose fresh ready-head run must be observed green. Empty
  // while gated (unknown, or only path-filtered ready workflows) = nothing
  // identifies the ready-head CI, so the gate hands off after promotion.
  const required = [...new Set((readyWorkflows ?? []).filter((w) => !w.pathFiltered).map((w) => w.name))];

  let preRunIds: number[] | null = readPromotionRecord(opts.issueId, head);

  if (view.isDraft) {
    if (gated && preRunIds == null) {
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

  // Not draft-gated, or a non-draft PR this gate never promoted (made ready by
  // a human or before the gate existed): its CI already ran on a ready head.
  if (!gated || preRunIds == null) return { kind: "proceed", headSha: head, waited: false };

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

  const pre = new Set(preRunIds);
  // NOT-1025: elapsed hold time is measured from the start of this wait.
  const waitStartedAt = now();
  const deadline = waitStartedAt + opts.timeoutMs;
  let lastFresh: ReadyCiRun[] = [];
  let lastError: string | null = null;
  for (;;) {
    try {
      const runs = await gh.listRunsForHead({ cwd: opts.cwd, headSha: head });
      lastError = null;
      lastFresh = runs.filter((r) => !pre.has(r.id) && (r.event == null || r.event === "pull_request"));
      // NOT-1025 repair: a completed red run holds promptly on the poll that
      // observes it, even while another fresh run (e.g. path-filtered Visual)
      // is still queued/in-progress. Nesting this under "all fresh completed"
      // delayed the hold to the ceiling and misreported it as a timeout.
      const failed = lastFresh.filter(
        (r) =>
          r.status === "completed" &&
          !OK_CONCLUSIONS.has(r.conclusion ?? "") &&
          !NEUTRAL_CONCLUSIONS.has(r.conclusion ?? "")
      );
      if (failed.length > 0) {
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
      const completed = lastFresh.every((r) => r.status === "completed");
      const requiredGreen = required.every((name) =>
        lastFresh.some((r) => r.name === name && OK_CONCLUSIONS.has(r.conclusion ?? ""))
      );
      if (lastFresh.length > 0 && completed && requiredGreen) break;
    } catch (err) {
      lastError = errText(err);
    }
    if (now() >= deadline) {
      const minutes = Math.round(opts.timeoutMs / 60_000);
      const elapsed = formatReadyCiElapsed(now() - waitStartedAt);
      const missing = required.filter((name) => !lastFresh.some((r) => r.name === name));
      const what =
        lastFresh.length === 0
          ? `GitHub Actions did not start a ready-head run for ${short(head)} within ${minutes} min ` +
            `(draft runs were skipped and cannot authorize the merge)`
          : missing.length > 0
            ? `GitHub Actions did not start a ready-head run of ${missing.join(", ")} for ${short(head)} ` +
              `within ${minutes} min (other workflows' runs cannot authorize the merge)`
            : `the ready-head run of ${required.join(", ")} for ${short(head)} did not finish green within ${minutes} min`;
      return {
        kind: "ci_unavailable",
        reason:
          `${what} — timed out after waiting ${elapsed} without green (timeout expiry, not a failed check)` +
          `${lastError ? `; last Actions read failed: ${lastError}` : ""}. ${NO_AUTOMATIC_RETRY} ` +
          `An authorized operator can merge by hand once CI for this head is verified.`,
        headSha: head,
      };
    }
    await sleep(Math.max(0, Math.min(opts.intervalMs, deadline - now())));
  }

  // The head must not have moved while CI ran — the merge is pinned to it too.
  try {
    const after = await gh.viewPr({ cwd: opts.cwd, number: opts.number });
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
  return { kind: "proceed", headSha: head, waited: true };
}
