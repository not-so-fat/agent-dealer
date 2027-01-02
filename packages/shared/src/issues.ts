import { z } from "zod";
import { GitHubRepoInput } from "./github-repo.js";
import { LinearAttachment } from "./linear-intake.js";
import { ExecutionContractV1 } from "./execution-contract.js";

export const IssueStatus = z.enum([
  "ready",
  "developing",
  "reviewing",
  "repairing",
  "final_review",
  "needs_human",
  "done",
  "closed",
]);
export type IssueStatus = z.infer<typeof IssueStatus>;

export const IssueOwner = z.enum(["human", "developer", "reviewer", "system"]);
export type IssueOwner = z.infer<typeof IssueOwner>;

/**
 * NOT-313: default CI-repair budget — a failing CI check is the expected feedback
 * loop, not an infrastructure failure, so it spends `ci_attempts` (bounded by this),
 * never `infra_attempts`. Mirrors the infra default (3) deliberately.
 */
export const DEFAULT_MAX_CI_ATTEMPTS = 3;

/** "agent" covers an issue a coding agent created via the API/CLI (PRD §5).
 * "external" (NOT-1934) covers an issue from a tracker Dealer does not call:
 * the fields below (`externalId`/`externalLabel`/`externalUrl`) identify it,
 * live matching is by `(source, externalId)`, and the tracker's own GitHub
 * integration links/closes via the seeded branch prefix and the closing line
 * (`Fixes <label>`) — Dealer makes no tracker calls for these issues.
 * "itsaplan" (NOT-1953) is a tracker Dealer does call: `externalId` holds its
 * stable numeric id (as a string), `externalLabel` its key (`KEY-1`), and the
 * same seeded branch / closing line let its GitHub integration link and close. */
export const IssueSource = z.enum(["manual", "linear", "external", "agent", "itsaplan"]);
export type IssueSource = z.infer<typeof IssueSource>;

export const Issue = z.object({
  id: z.string().uuid(),
  source: IssueSource,
  externalId: z.string().nullable(),
  externalLabel: z.string().nullable(),
  externalUrl: z.string().nullable(),
  title: z.string(),
  description: z.string().nullable(),
  acceptanceCriteria: z.string().nullable(),
  /**
   * NOT-306: compiled execution contract derived from the ticket description
   * (canonical `##` headings). Derived data — the description stays the source
   * of truth — null for legacy/contract-free issues. Optional so previously
   * stored rows and existing fixtures parse unchanged.
   */
  executionContract: ExecutionContractV1.nullable().optional(),
  /**
   * Portable GitHub identity (`github.com/owner/repo`) for new issues (NOT-149).
   * Legacy rows may still hold a local filesystem path until explicitly migrated —
   * the coordinator resolves those via an explicit compatibility path, never by guessing.
   */
  repo: z.string(),
  baseBranch: z.string(),
  status: IssueStatus,
  currentOwner: IssueOwner,
  currentIntent: z.string().nullable(),
  /**
   * NOT-1780: operator-imposed hold on an idle issue — the nonblank reason the
   * operator saved when parking it for a human. Null/absent when not paused.
   * The hold is orthogonal to `status`: parking never moves the issue, so
   * branch, queue place, pending work and open human actions all survive
   * until an explicit resume clears it. Optional so previously stored rows
   * and existing fixtures parse unchanged.
   */
  operatorPauseReason: z.string().nullable().optional(),
  developerAgentId: z.string().uuid().nullable(),
  reviewerAgentId: z.string().uuid().nullable(),
  maxReviewRounds: z.number().int().min(1),
  /**
   * NOT-1720: the configured per-retry review allowance — the `maxReviewRounds`
   * the issue was created (or last pre-grant edited) with. `maxReviewRounds`
   * is the cumulative limit and grows by this allowance on every explicit
   * `attempts_exhausted:retry`; the allowance itself never changes across
   * retries, so each retry grants the same full fresh budget. Optional so
   * previously stored rows and existing fixtures parse unchanged.
   */
  reviewAllowance: z.number().int().min(1).optional(),
  currentRound: z.number().int().min(1),
  /** 0 is a valid policy: no automatic infra retry, escalate to a human immediately. */
  maxInfraAttempts: z.number().int().min(0),
  infraAttempts: z.number().int().min(0),
  /**
   * NOT-313: separate CI-repair budget. `checks_failed` spends `ciAttempts`
   * (bounded by `maxCiAttempts`), every other retryable failure spends
   * `infraAttempts`. 0 means no automatic CI repair — escalate immediately.
   * Deliberately absent from CreateIssueInput/UpdateIssueInput (no per-ticket config).
   */
  maxCiAttempts: z.number().int().min(0),
  ciAttempts: z.number().int().min(0),
  branch: z.string().nullable(),
  baseSha: z.string().nullable(),
  headSha: z.string().nullable(),
  prNumber: z.number().int().nullable(),
  prUrl: z.string().nullable(),
  /**
   * When true, reviewer `approved` merges the PR and marks the issue done (skips
   * `final_review`). NOT-489: every create surface (web, API, CLI, agents) defaults
   * this on; `false` is the explicit opt-in to final human review.
   */
  autoMerge: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Issue = z.infer<typeof Issue>;

export const CreateIssueInput = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  acceptanceCriteria: z.string().optional(),
  /** GitHub URL or `owner/repo` — normalized to `github.com/owner/repo` on parse. */
  repo: GitHubRepoInput,
  baseBranch: z.string().min(1).default("main"),
  developerAgentId: z.string().uuid(),
  reviewerAgentId: z.string().uuid(),
  /**
   * Rendered-UI intake routing opt-out: when true, Dealer keeps the requested
   * developer even for an issue that needs rendered evidence from a running
   * app (the server otherwise routes Muse Dev assignments for such issues
   * to Claude Dev at create/import). A create directive, never a stored field.
   */
  keepDeveloper: z.boolean().optional(),
  maxReviewRounds: z.number().int().min(1).default(3),
  maxInfraAttempts: z.number().int().min(0).default(3),
  /**
   * NOT-489: omitted means auto-merge (reviewer approval enters the guarded merge path);
   * only an explicit `false` parks the approved PR at final human review.
   */
  autoMerge: z.boolean().default(true),
  source: IssueSource.default("manual"),
  externalId: z.string().optional(),
  externalLabel: z.string().optional(),
  externalUrl: z.string().optional(),
  /**
   * NOT-118: a create directive, not an issue field — the route enqueues the new issue for
   * admission by default so creating one never starts a workflow behind the queue's back.
   * `false` creates a draft that sits outside the queue until someone adds or starts it.
   */
  enqueue: z.boolean().default(true),
  /**
   * NOT-364: Linear issue attachment metadata captured by the From-Linear form
   * at lookup time. The server snapshots every Linear-hosted file before the
   * issue/queue rows are written (atomic: any download/limit failure refuses
   * the whole create); external links are stored as metadata only. Ignored
   * for non-Linear sources. Never a stored issue field — rows live in
   * `issue_source_attachments`.
   */
  linearAttachments: z.array(LinearAttachment).optional(),
});
/** Wire/API body shape — defaults applied by `CreateIssueInput.parse` / repository. */
export type CreateIssueInput = z.input<typeof CreateIssueInput>;

/** Pre-start (or parked-on-`needs_human`) edits only — the route enforces no active
 * workflow instance; status/owner/intent/branch/SHA/PR stay coordinator-owned. */
export const UpdateIssueInput = z.object({
  title: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  acceptanceCriteria: z.string().nullable().optional(),
  repo: GitHubRepoInput.optional(),
  baseBranch: z.string().min(1).optional(),
  developerAgentId: z.string().uuid().optional(),
  reviewerAgentId: z.string().uuid().optional(),
  maxReviewRounds: z.number().int().min(1).optional(),
  maxInfraAttempts: z.number().int().min(0).optional(),
  autoMerge: z.boolean().optional(),
});
export type UpdateIssueInput = z.infer<typeof UpdateIssueInput>;

/**
 * Guard rails only — which status the coordinator may move an issue to next.
 * The *specific* target within an allowed set (e.g. which needs_human resolution
 * leads where) is coordinator business logic, not encoded here, mirroring how
 * VALID_TRANSITIONS works for the legacy RunStatus table today.
 */
export const ISSUE_STATUS_TRANSITIONS: Record<IssueStatus, IssueStatus[]> = {
  // NOT-734: every active status carries a →done edge so a confirmed external merge
  // lands the issue as done (releasing dependents) from anywhere active — a PR merged
  // by hand during reviewing must not park the issue at `closed`. The edge is only
  // ever taken by the close/abort external-merge upgrade, which additionally requires
  // a confirmed MERGED read of the issue's own PR; no routing projection targets done.
  ready: ["developing", "done", "closed"],
  developing: ["developing", "reviewing", "needs_human", "done", "closed"],
  // Self-loop matches developing/repairing below: a stale-review retry re-queues a fresh
  // reviewer at a newly verified head without leaving the "reviewing" stage.
  reviewing: ["reviewing", "repairing", "final_review", "needs_human", "done", "closed"],
  // NOT-961: "final_review" — the one automatic operator round hands its validated,
  // CI-green head straight to the merge park (or final review when auto-merge is off)
  // without another review loop.
  repairing: ["repairing", "reviewing", "final_review", "needs_human", "done", "closed"],
  // "reviewing" lets a reviewer-side infra escalation (session_failed/publish_failed
  // exhausted) resume with a fresh reviewer session at the still-valid pinned head,
  // instead of always routing back through the developer.
  needs_human: ["developing", "reviewing", "repairing", "final_review", "done", "closed"],
  // Self-loop: human complete parks owner/intent for undraft+merge without leaving the stage.
  // NOT-747: "reviewing" — the PR head moved off the approved SHA while parked for
  // merge, so the approval does not cover it; one reviewer re-reviews the new head.
  final_review: ["final_review", "done", "repairing", "reviewing", "needs_human", "closed"],
  done: [],
  closed: [],
};

export function canTransitionIssue(from: IssueStatus, to: IssueStatus): boolean {
  return ISSUE_STATUS_TRANSITIONS[from].includes(to);
}

/**
 * The statuses a pass can never leave — derived from the transition table so the two cannot
 * drift. "Terminal" is a property of the *local* issue row, not of the upstream ticket: a
 * closed dealer issue for a still-open Linear ticket is the normal case a re-import serves
 * (NOT-141).
 */
export const TERMINAL_ISSUE_STATUSES: readonly IssueStatus[] = (
  Object.keys(ISSUE_STATUS_TRANSITIONS) as IssueStatus[]
).filter((status) => ISSUE_STATUS_TRANSITIONS[status].length === 0);

/** Membership test for {@link TERMINAL_ISSUE_STATUSES} — false means the pass can still move. */
export function isTerminalIssueStatus(status: IssueStatus): boolean {
  return TERMINAL_ISSUE_STATUSES.includes(status);
}

/** Git-branch-safe slug: lowercase, every run of non `[a-z0-9]` → one `-`, no edge `-`. */
function slugifyBranchPart(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .replace(/-{2,}/g, "-");
}

/**
 * NOT-1934: the branch name seeded for an `external` issue at creation — the
 * slugified external label first (`KEY-12` → branch starts `key-12`), then a
 * slug of the title, so the tracker's GitHub integration can link the branch
 * even though a title key alone cannot link the PR. `null` when neither label
 * nor external id yields a slug (the caller then keeps the conventional
 * `issue-<id>` branch). Pure derivation from the issue's own fields — no
 * tracker call, and identical on every machine that reads the same row.
 */
export function externalIssueBranchName(input: {
  externalLabel?: string | null;
  externalId?: string | null;
  title?: string | null;
}): string | null {
  const labelSlug = slugifyBranchPart(input.externalLabel?.trim() || input.externalId?.trim() || "");
  if (!labelSlug) return null;
  const titleSlug = slugifyBranchPart(input.title ?? "").slice(0, 48).replace(/-+$/, "");
  return titleSlug ? `${labelSlug}-${titleSlug}` : labelSlug;
}

/**
 * NOT-1934: the closing line an `external` issue's PR body must end with
 * (`Fixes KEY-12`) so the tracker's GitHub integration closes the ticket on a
 * default-branch merge. `null` for every non-external source (Linear links
 * via its own branchName/integration and stays untouched) and for an external
 * issue carrying neither label nor id.
 */
export function externalClosingLine(issue: {
  source: string;
  externalLabel?: string | null;
  externalId?: string | null;
}): string | null {
  if (issue.source !== "external") return null;
  const label = issue.externalLabel?.trim() || issue.externalId?.trim();
  return label ? `Fixes ${label}` : null;
}

/**
 * NOT-1934: end a PR body with the external closing line — on creation and on
 * every rewrite. Idempotent across rounds: any existing line equal to the
 * closing phrase (wherever a round left it) is removed first, so the emitted
 * body always carries exactly one, as its final line. Non-external issues and
 * external issues without a label/id pass through unchanged (`null`/`undefined`
 * bodies become the closing line alone for external issues, whose PR must link).
 */
export function withExternalClosingLine(
  issue: { source: string; externalLabel?: string | null; externalId?: string | null },
  body: string | null | undefined
): string {
  const line = externalClosingLine(issue);
  if (!line) return body ?? "";
  const kept = (body ?? "")
    .split("\n")
    .filter((l) => l.trim().toLowerCase() !== line.toLowerCase())
    .join("\n")
    .replace(/\s+$/, "");
  return kept ? `${kept}\n\n${line}` : line;
}

/**
 * What the request did to the admission queue — the *mutation*, not the intent. `enqueue`
 * is idempotent, so a re-import of an already-queued issue changes nothing; reporting that
 * as "queued" is how the CLI came to announce a queue action for a request that queued
 * nothing (NOT-141).
 */
export const QueueOutcome = z.enum(["enqueued", "already_queued", "not_queued"]);
export type QueueOutcome = z.infer<typeof QueueOutcome>;

/**
 * NOT-141: `POST /api/issues` answers with the issue *plus* what the server did with it.
 * `created: false` means the request matched a live issue for the same `(source,
 * externalId)` and re-enqueued it instead of making a second row — without these flags a
 * caller cannot tell an import from a no-op, and the CLI printed "Queued for admission" for
 * requests that queued nothing.
 */
export const CreateIssueResult = Issue.extend({
  created: z.boolean(),
  queue: QueueOutcome,
  /**
   * How many issues already existed for this `(source, externalId)` before the request (0
   * for a manual create). With `created: true` they are all terminal, so a non-zero count
   * means this import opened a *second* pass on a ticket dealer has already finished once —
   * callers should say that out loud instead of presenting it as a first import.
   */
  priorPasses: z.number().int().min(0),
});
export type CreateIssueResult = z.infer<typeof CreateIssueResult>;

/** 409 body when a re-import collides with a live issue — mirrors the runs promote path. */
export interface ExistingIssueConflict {
  error: string;
  existingIssueId: string;
  existingIssueStatus: IssueStatus;
}

/**
 * Issue-scoped artifact. Distinct from the legacy run-scoped `Artifact`: it is keyed
 * by `issueId` (+ optional `workerSessionId`), never a `runId`, so it validates on its
 * own terms rather than failing `Artifact.runId`'s UUID check.
 */
export const IssueArtifact = z.object({
  id: z.string(),
  issueId: z.string().nullable(),
  workerSessionId: z.string().nullable(),
  kind: z.string(),
  contentJson: z.string().nullable(),
  blobPath: z.string().nullable(),
  author: z.enum(["human", "agent", "system"]),
  createdAt: z.string(),
});
export type IssueArtifact = z.infer<typeof IssueArtifact>;
