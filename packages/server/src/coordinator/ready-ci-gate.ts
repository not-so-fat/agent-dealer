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
// NOT-1060: every PR view also reads `baseRefName`, and the live target must
// still equal the approved branch (`opts.baseRef`) — at entry (before any
// promotion), on the wait's re-reads, and after a green wait. A maintainer
// retargeting the PR after publication otherwise escapes the saved-branch
// ancestry check entirely: an earlier green run from the old target, or a
// saved branch with no ready workflows, would merge a head that was never
// approved against its live target. Missing or changed identity is
// `base_mismatch` (the caller holds at needs_human; no sync follows it).
//
// Crash/retry safety: the pre-promotion snapshot lives in a workflow event, so
// a re-entry after `gh pr ready` (crash recovery, or the operator's
// retry_merge) resumes the same wait for the same head instead of treating the
// now-non-draft PR as already verified.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseAllDocuments } from "yaml";
import { fetchRemoteBase } from "../adapters/git-worktree.js";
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
  viewPr(opts: { cwd: string; number: number }): Promise<ReadyCiPrView>;
  /** Throws on any `gh` failure (callers decide which are fatal). */
  markReady(opts: { cwd: string; number: number }): Promise<void>;
  /** Actions runs for exactly `headSha`. Throws on any `gh` failure. */
  listRunsForHead(opts: { cwd: string; headSha: string }): Promise<ReadyCiRun[]>;
  /**
   * Jobs of one run, for stall-progress detection. Optional: implementations
   * without it fall back to run-level status/conclusion progress only.
   * Throws on any `gh` failure (the gate then keeps the last known jobs
   * signature — a failed read is neither progress nor a change).
   */
  listJobsForRun?(opts: { cwd: string; runId: number }): Promise<ReadyCiJob[]>;
  /** Base-ref workflows that run on `ready_for_review`. null = unknown. */
  readyWorkflows(opts: { cwd: string; baseSha: string | null }): Promise<ReadyWorkflow[] | null>;
  /**
   * NOT-1050: the latest observed base tip for `baseRef`, or null when it
   * cannot be observed (unknown ancestry — the gate then fails closed).
   * Optional only so pre-NOT-1050 test fakes keep compiling; the production
   * adapter always implements it, and an absent pair skips the ancestry
   * check exactly like those fakes did before this gate existed.
   */
  latestBaseTip?(opts: { cwd: string; baseRef: string }): Promise<string | null>;
  /**
   * NOT-1050: whether `ancestor` is an ancestor of `descendant` — true/false,
   * or null when ancestry cannot be determined (unknown — fail closed).
   * Throws are treated by the gate as unknown as well.
   */
  isAncestor?(opts: { cwd: string; ancestor: string; descendant: string }): Promise<boolean | null>;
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
  if (typeof e?.stderr === "string" && e.stderr.trim()) return e.stderr.trim();
  return err instanceof Error ? err.message : String(err);
}

/** NOT-1059: YAML comment-only lines carry no indentation and never end a block. */
function isCommentOnlyLine(line: string): boolean {
  return line.trimStart().startsWith("#");
}

/** Block-scalar header value (`|`, `>-`, `|2-`, …) after a mapping colon or `-`. */
function isBlockScalarHeader(value: string): boolean {
  return /^[|>][+-]?\d*$/.test(value) || /^[|>]\d+[+-]?$/.test(value);
}

/**
 * Index of the mapping colon in `text` (colon at flow depth 0, outside
 * quotes, followed by space/tab/EOL), or -1 for a plain scalar. Lets the
 * structural check tell `key: value` from a bare scalar continuation.
 */
function findMappingColon(text: string): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const prev = i === 0 ? "" : text[i - 1]!;
      if (prev === "" || prev === " " || prev === "\t" || prev === ":" || prev === "[" || prev === "{" || prev === "," || prev === "-") {
        if (ch === '"') inDouble = true;
        else inSingle = true;
      }
      continue;
    }
    if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
    else if (ch === ":" && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") return i;
    }
  }
  return -1;
}

/**
 * NOT-1059 (repair): whole-document structural validation. The trigger scan
 * below is a text scan, so it used to return "ready" the moment it saw
 * `ready_for_review` — a workflow whose `on:` block looked valid but whose
 * `jobs:` held an unterminated flow sequence was still unparseable, yet it
 * joined the required list and a green run on the approved head could
 * authorize the merge. Validate the document shape directly: balanced
 * flow collections and quotes (outside comments and block scalars), no
 * tab indentation, no stray document markers, and every structural line
 * a mapping entry, a sequence entry, or a plain-scalar continuation of
 * the previous line. Anything else is unparseable here and scans as
 * "unknown" (fail closed), never ready. Valid-but-exotic YAML this
 * subset rejects also fails closed (a hold for a human) rather than
 * merging unverified.
 *
 * NOT-1059 (repair 3): shape checks alone missed real YAML grammar —
 * flow-collection entry syntax (`[ready_for_review,, opened]`) and
 * block-mapping indentation (a `steps:` outdented between its parent
 * job's levels) both looked balanced/well-shaped, joined the required
 * list, and let a green run authorize the merge. `hasYamlParseError`
 * below runs the real `yaml` parser over the whole document as well;
 * the structural subset stays as an additional fail-closed layer (it
 * also rejects workflow shapes YAML allows but the text scan cannot
 * cover, e.g. a bare scalar where a mapping key belongs).
 */
function hasUnparseableYaml(content: string): boolean {
  const flowStack: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let blockScalarIndent = -1;
  let seenContent = false;
  let docEnded = false;
  let prev: { indent: number; hasInlineValue: boolean } | null = null;

  for (const rawLine of content.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (blockScalarIndent >= 0) {
      if (!line.trim()) continue;
      if (line.length - line.trimStart().length > blockScalarIndent) continue;
      blockScalarIndent = -1;
    }
    const quoteAtStart = inSingle || inDouble;
    const flowAtStart = flowStack.length > 0;
    let commentIdx = -1;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (inDouble) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (inSingle) {
        if (ch === "'") {
          if (line[i + 1] === "'") i++;
          else inSingle = false;
        }
        continue;
      }
      if (ch === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) {
        commentIdx = i;
        break;
      }
      if (ch === '"' || ch === "'") {
        const prevChar = i === 0 ? "" : line[i - 1]!;
        if (prevChar === "" || prevChar === " " || prevChar === "\t" || prevChar === ":" || prevChar === "[" || prevChar === "{" || prevChar === "," || prevChar === "-") {
          if (ch === '"') inDouble = true;
          else inSingle = true;
        }
        continue;
      }
      if (ch === "[" || ch === "{") flowStack.push(ch);
      else if (ch === "]" || ch === "}") {
        const open = flowStack.pop();
        if ((ch === "]" && open !== "[") || (ch === "}" && open !== "{")) return true;
      }
    }
    const cleaned = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
    if (!cleaned.trim()) continue;
    const leading = /^[ \t]*/.exec(cleaned)![0];
    if (leading.includes("\t")) return true;
    if (docEnded) return true;
    const indent = leading.length;
    let body = cleaned.trim();
    if (!seenContent && indent === 0 && body.startsWith("%")) continue;
    if (body === "..." || body.startsWith("... ")) {
      if (!seenContent) return true;
      docEnded = true;
      continue;
    }
    if (body === "---" || body.startsWith("--- ")) {
      if (seenContent) return true;
      seenContent = true;
      body = body.slice(3).trim();
      if (!body) continue;
    }
    if (quoteAtStart || flowAtStart) {
      seenContent = true;
      continue;
    }
    seenContent = true;
    if (body === "-" || body.startsWith("- ")) {
      const item = body.slice(1).trim();
      if (!item) {
        prev = { indent, hasInlineValue: false };
        continue;
      }
      if (isBlockScalarHeader(item)) blockScalarIndent = indent;
      const colonIdx = findMappingColon(item);
      prev = {
        indent,
        hasInlineValue: colonIdx >= 0 ? item.slice(colonIdx + 1).trim().length > 0 : true,
      };
      continue;
    }
    const colonIdx = findMappingColon(body);
    if (colonIdx >= 0) {
      if (!body.slice(0, colonIdx).trim()) return true;
      const value = body.slice(colonIdx + 1).trim();
      if (isBlockScalarHeader(value)) blockScalarIndent = indent;
      prev = { indent, hasInlineValue: value.length > 0 };
      continue;
    }
    // Bare scalar: only a plain-scalar continuation of the previous
    // mapping/sequence value (deeper indented) is structural YAML here.
    if (prev && prev.hasInlineValue && indent > prev.indent) continue;
    return true;
  }
  return inSingle || inDouble || flowStack.length > 0;
}

/**
 * NOT-1059 (repair 3): whole-document parse with the real YAML parser.
 * Catches what balance/shape checks cannot: flow-collection grammar
 * (empty entries like `[a,, b]` or `[, a]`), block-mapping indentation
 * that dedents to no ancestor level, duplicate keys, unresolved
 * aliases (via `toJS` composition), and multi-document files (a
 * workflow is exactly one document). Any parse/compose failure scans
 * as "unknown" (fail closed), never ready.
 */
function hasYamlParseError(content: string): boolean {
  try {
    const docs = parseAllDocuments(content);
    if (docs.length !== 1) return true;
    const doc = docs[0];
    if (!doc || doc.errors.length > 0) return true;
    doc.toJS();
    return false;
  } catch {
    return true;
  }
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
 * NOT-1059 (repair): the whole document is validated first. Returning
 * "ready" on sight of `ready_for_review` without checking the remainder
 * let an unparseable workflow (e.g. an unterminated flow sequence under
 * `jobs:`) join the required list, where a green run could authorize the
 * merge. Unparseable documents are now always "unknown"; the early
 * returns below are safe only because validation already passed.
 */
function scanReadyTrigger(content: string): ReadyTriggerScan {
  if (hasUnparseableYaml(content) || hasYamlParseError(content)) return "unknown";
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

async function baseRefReadyWorkflows(cwd: string, baseSha: string): Promise<ReadyWorkflow[] | null> {
  let listing: string;
  try {
    listing = (
      await run("git", ["ls-tree", "-r", baseSha, "--name-only", ".github/workflows"], {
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
      content = (await run("git", ["show", `${baseSha}:${file}`], { cwd, timeout: READY_CI_GH_TIMEOUT_MS }))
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

export const realReadyCiGh: ReadyCiGh = {
  async viewPr({ cwd, number }) {
    const { stdout } = await run(
      "gh",
      ["pr", "view", String(number), "--json", "isDraft,headRefOid,state,baseRefName"],
      {
        cwd,
        encoding: "utf8",
        timeout: READY_CI_GH_TIMEOUT_MS,
      }
    );
    const raw = JSON.parse(stdout) as { isDraft?: unknown; headRefOid?: unknown; state?: unknown; baseRefName?: unknown };
    if (typeof raw.headRefOid !== "string" || !raw.headRefOid) throw new Error("gh pr view returned no headRefOid");
    // NOT-1060: missing/empty baseRefName maps to null (missing identity —
    // the gate fails closed), never to undefined (the legacy-fake skip).
    const baseRefName = typeof raw.baseRefName === "string" && raw.baseRefName ? raw.baseRefName : null;
    return { isDraft: raw.isDraft === true, headSha: raw.headRefOid, state: String(raw.state ?? ""), baseRefName };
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
  async listJobsForRun({ cwd, runId }) {
    const { stdout } = await run("gh", ["run", "view", String(runId), "--json", "jobs"], {
      cwd,
      encoding: "utf8",
      timeout: READY_CI_GH_TIMEOUT_MS,
    });
    return parseJobs(stdout);
  },
  readyWorkflows: async ({ cwd, baseSha }) => baseSha ? baseRefReadyWorkflows(cwd, baseSha) : null,
  // NOT-1050: latest base tip via the shared fresh-fetch (bounded, never a
  // stale local ref when an origin exists); null = unknown (fail closed).
  async latestBaseTip({ cwd, baseRef }) {
    const fresh = await fetchRemoteBase(cwd, baseRef, READY_CI_GH_TIMEOUT_MS).catch(() => null);
    return fresh?.ok ? fresh.sha : null;
  },
  // NOT-1050: tri-state ancestry. `git merge-base --is-ancestor` exits 0
  // (ancestor) or 1 (not an ancestor); any other failure (unknown object,
  // unreadable repo) is unknown, never a silent "not an ancestor" — the
  // adapter-level `isAncestor` collapses those, so read the exit code here.
  async isAncestor({ cwd, ancestor, descendant }) {
    try {
      await run("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
        cwd,
        encoding: "utf8",
        timeout: READY_CI_GH_TIMEOUT_MS,
      });
      return true;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      return code === 1 ? false : null;
    }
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
  const gh = opts.gh ?? realReadyCiGh;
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
    return ancestor ? { state: "ok", baseSha: tip } : { state: "stale", baseSha: tip };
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
  for (;;) {
    try {
      const runs = await gh.listRunsForHead({ cwd: opts.cwd, headSha: head });
      lastError = null;
      lastReadOk = true;
      lastFresh = runs.filter((r) => !pre.has(r.id) && (r.event == null || r.event === "pull_request"));
      const polledAt = now();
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
      const failed = lastFresh.filter(
        (r) =>
          r.status === "completed" &&
          !OK_CONCLUSIONS.has(r.conclusion ?? "") &&
          !NEUTRAL_CONCLUSIONS.has(r.conclusion ?? "")
      );
      if (failed.length > 0) {
        const moved = await headMovedOutcome("while ready-head CI ran (a failed/cancelled run no longer belongs to the approved head)");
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
