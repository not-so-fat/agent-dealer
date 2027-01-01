import {
  canTransitionIssue,
  compileExecutionContract,
  CreateIssueInput,
  DEFAULT_MAX_CI_ATTEMPTS,
  looksLikeLocalRepoPath,
  parseGitHubRepoInput,
  resolveIssueContractFields,
  tryCompileContract,
  type Issue,
  type IssueOwner,
  type IssueStatus,
  TERMINAL_ISSUE_STATUSES,
} from "@agent-dealer/shared";
import { v4 as uuid } from "uuid";
import { getDb } from "../db/index.js";
import { getAgent } from "./agents.js";
import { appendWorkflowEvent } from "./workflow-events.js";
import { ticketSourceFor } from "../ticket-sources/registry.js";
import {
  intakeDeveloperRouting,
  INTAKE_RENDERED_UI_SWITCH,
  RENDERED_UI_CLAUDE_DEVELOPER_ID,
  RENDERED_UI_DEVELOPER_SWITCH_KEY,
} from "../coordinator/rendered-ui-routing.js";

/** Wire body or internal create — `repo` may be a GitHub ref or an existing legacy local path. */
type CreateIssueRaw = Omit<import("@agent-dealer/shared").CreateIssueInput, "repo"> & { repo: string };

interface IssueRow {
  id: string;
  source: string;
  external_id: string | null;
  external_label: string | null;
  external_url: string | null;
  title: string;
  description: string | null;
  acceptance_criteria: string | null;
  repo: string;
  base_branch: string;
  status: string;
  current_owner: string;
  current_intent: string | null;
  // NOT-1780: nullable/optional here so a row read from a database that
  // predates the pause migration still maps (rowToIssue reads it as null).
  operator_pause_reason?: string | null;
  developer_agent_id: string | null;
  reviewer_agent_id: string | null;
  max_review_rounds: number;
  // NOT-1720: nullable here so a row read from a database that predates the
  // allowance migration still maps — rowToIssue falls back to max_review_rounds.
  review_allowance: number | null;
  current_round: number;
  max_infra_attempts: number;
  infra_attempts: number;
  // NOT-313: nullable here (not in the DB type) so a row read from a database
  // that predates the CI-budget migration still maps — rowToIssue backfills the
  // defaults below. migrate() adds the columns, so this is only a race window.
  max_ci_attempts: number | null;
  ci_attempts: number | null;
  branch: string | null;
  base_sha: string | null;
  head_sha: string | null;
  pr_number: number | null;
  pr_url: string | null;
  auto_merge: number;
  created_at: string;
  updated_at: string;
}

function rowToIssue(row: IssueRow): Issue {
  return {
    id: row.id,
    source: row.source as Issue["source"],
    externalId: row.external_id,
    externalLabel: row.external_label,
    externalUrl: row.external_url,
    title: row.title,
    description: row.description,
    acceptanceCriteria: row.acceptance_criteria,
    // NOT-306: the contract is derived from the stored description on every
    // read — the description stays the untouched source of truth, so no
    // migration or second authoring surface exists. A description that fails
    // validation (written before validation existed) reads as a legacy null.
    executionContract: tryCompileContract(row.description),
    repo: row.repo,
    baseBranch: row.base_branch,
    status: row.status as IssueStatus,
    currentOwner: row.current_owner as IssueOwner,
    currentIntent: row.current_intent,
    operatorPauseReason: row.operator_pause_reason ?? null,
    developerAgentId: row.developer_agent_id,
    reviewerAgentId: row.reviewer_agent_id,
    maxReviewRounds: row.max_review_rounds,
    reviewAllowance: row.review_allowance ?? row.max_review_rounds,
    currentRound: row.current_round,
    maxInfraAttempts: row.max_infra_attempts,
    infraAttempts: row.infra_attempts,
    maxCiAttempts: row.max_ci_attempts ?? DEFAULT_MAX_CI_ATTEMPTS,
    ciAttempts: row.ci_attempts ?? 0,
    branch: row.branch,
    baseSha: row.base_sha,
    headSha: row.head_sha,
    prNumber: row.pr_number,
    prUrl: row.pr_url,
    autoMerge: row.auto_merge !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Persistable `issues.repo` value (NOT-149):
 * - GitHub URL / owner/repo → canonical `github.com/owner/repo`
 * - Local filesystem path → kept as-is for in-flight recovery / tests (existence is
 *   checked at checkout resolve time via classifyIssueRepo — never guess a remote)
 */
export function normalizeStoredIssueRepo(repoRaw: string): string {
  const trimmed = repoRaw.trim();
  if (looksLikeLocalRepoPath(trimmed)) {
    return trimmed;
  }
  return parseGitHubRepoInput(trimmed).identity;
}

/**
 * `opts.id` (internal only — never from the API) lets an idempotent caller pin the new
 * issue's UUID to a key it persisted beforehand, so a replay after a crash finds the
 * issue it already created instead of creating another (NOT-961 operator follow-ups).
 */
export function createIssue(raw: CreateIssueRaw, opts?: { id?: string }): Issue {
  const { repo: repoRaw, ...rest } = raw;
  const input = CreateIssueInput.omit({ repo: true }).parse(rest);
  const repo = normalizeStoredIssueRepo(repoRaw);
  // NOT-306: validate the ticket's execution contract here so every creation
  // path (web, API, CLI-via-API, Linear import) shares one compiler — an
  // ambiguous/malformed contract throws instead of silently dropping fields.
  // A missing explicit acceptanceCriteria is filled from the description; an
  // explicit value always wins and the description is stored untouched.
  const resolved = resolveIssueContractFields(input.description, input.acceptanceCriteria);
  // Rendered-UI intake routing: a Muse Dev assignment for a ticket whose
  // evidence must come from a running app is stored as Claude Dev instead
  // (Muse sessions cannot render it in-session), unless the creator opted
  // out with `keepDeveloper`. The reviewer assignment is never touched.
  // Resolved here so every create/import surface (web, API, CLI-via-API,
  // Linear import, operator follow-ups) shares the one decision; the
  // `issue.reassigned` audit event below commits with the row.
  const intakeRouting = intakeDeveloperRouting({
    issue: {
      title: input.title,
      description: input.description ?? null,
      acceptanceCriteria: resolved.acceptanceCriteria,
    },
    developerRuntime: getAgent(input.developerAgentId)?.runtime ?? null,
    reviewerAgentId: input.reviewerAgentId,
    keepDeveloper: input.keepDeveloper === true,
  });
  const effectiveDeveloperAgentId = intakeRouting.switchToClaude
    ? RENDERED_UI_CLAUDE_DEVELOPER_ID
    : input.developerAgentId;
  const db = getDb();
  const now = new Date().toISOString();
  const id = opts?.id ?? uuid();
  // NOT-1950: seed the branch at creation (before admission ever reads it)
  // from the issue's own source through the ticket-source registry — an
  // `external` issue gets its label-prefixed name, a later pass on the same
  // ticket a distinct one, and a source with no registry entry (manual,
  // agent, unknown) seeds nothing, exactly as before. Linear's branch name
  // is not known at create (its one read happens after creation, in
  // `persistLinearBranchForIssue`), so its `link()` defers here rather than
  // seeding a conventional branch that would pre-empt that read. No tracker
  // call: the name derives purely from the create payload.
  let seededBranch: string | null = null;
  const ticketSource = ticketSourceFor(input.source);
  if (ticketSource) {
    const priorPasses = input.externalId
      ? listIssuesByExternalId(input.source, input.externalId).length
      : 0;
    seededBranch = ticketSource.link(
      {
        issueId: id,
        externalId: input.externalId ?? null,
        label: input.externalLabel ?? null,
        title: input.title,
      },
      { prior: priorPasses }
    ).branchName;
  }
  const row: IssueRow = {
    id,
    source: input.source,
    external_id: input.externalId ?? null,
    external_label: input.externalLabel ?? null,
    external_url: input.externalUrl ?? null,
    title: input.title,
    description: input.description ?? null,
    acceptance_criteria: resolved.acceptanceCriteria,
    repo,
    base_branch: input.baseBranch,
    status: "ready",
    current_owner: "system",
    current_intent: null,
    developer_agent_id: effectiveDeveloperAgentId,
    reviewer_agent_id: input.reviewerAgentId,
    max_review_rounds: input.maxReviewRounds,
    // NOT-1720: the configured allowance the first exhaustion retry will grant.
    review_allowance: input.maxReviewRounds,
    current_round: 1,
    max_infra_attempts: input.maxInfraAttempts,
    infra_attempts: 0,
    // NOT-313: no per-ticket config (stays out of CreateIssueInput) — every new
    // issue opens with the full default CI-repair budget, unspent.
    max_ci_attempts: DEFAULT_MAX_CI_ATTEMPTS,
    ci_attempts: 0,
    branch: seededBranch,
    base_sha: null,
    head_sha: null,
    pr_number: null,
    pr_url: null,
    auto_merge: input.autoMerge ? 1 : 0,
    created_at: now,
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO issues (
      id, source, external_id, external_label, external_url, title, description,
      acceptance_criteria, repo, base_branch, status, current_owner, current_intent,
      developer_agent_id, reviewer_agent_id, max_review_rounds, review_allowance, current_round,
      max_infra_attempts, infra_attempts, max_ci_attempts, ci_attempts,
      branch, base_sha, head_sha, pr_number, pr_url, auto_merge, created_at, updated_at
    ) VALUES (
      @id, @source, @external_id, @external_label, @external_url, @title, @description,
      @acceptance_criteria, @repo, @base_branch, @status, @current_owner, @current_intent,
      @developer_agent_id, @reviewer_agent_id, @max_review_rounds, @review_allowance, @current_round,
      @max_infra_attempts, @infra_attempts, @max_ci_attempts, @ci_attempts,
      @branch, @base_sha, @head_sha, @pr_number, @pr_url, @auto_merge, @created_at, @updated_at
    )
  `).run(row);
  if (intakeRouting.switchToClaude) {
    appendWorkflowEvent({
      issueId: id,
      type: "issue.reassigned",
      actorType: "system",
      stage: "ready",
      round: 1,
      payload: {
        [RENDERED_UI_DEVELOPER_SWITCH_KEY]: INTAKE_RENDERED_UI_SWITCH,
        fromDeveloperAgentId: input.developerAgentId,
        toDeveloperAgentId: effectiveDeveloperAgentId,
        reviewerAgentId: input.reviewerAgentId,
        reason: intakeRouting.reason,
        needsRenderedUiEvidence: true,
        ...(intakeRouting.developerEqualsReviewer ? { developerEqualsReviewer: true } : {}),
      },
    });
  }
  return rowToIssue(row);
}

export function getIssue(id: string): Issue | null {
  const row = getDb().prepare("SELECT * FROM issues WHERE id = ?").get(id) as IssueRow | undefined;
  return row ? rowToIssue(row) : null;
}

export function listIssues(status?: IssueStatus | IssueStatus[]): Issue[] {
  const db = getDb();
  if (!status) {
    const rows = db
      .prepare("SELECT * FROM issues ORDER BY updated_at DESC, rowid DESC")
      .all() as IssueRow[];
    return rows.map(rowToIssue);
  }
  const statuses = Array.isArray(status) ? status : [status];
  const placeholders = statuses.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT * FROM issues WHERE status IN (${placeholders}) ORDER BY updated_at DESC, rowid DESC`)
    .all(...statuses) as IssueRow[];
  return rows.map(rowToIssue);
}

/** NOT-228: page-size bounds for the Issues list (matches the report default/max). */
export const ISSUES_LIST_DEFAULT_LIMIT = 25;
export const ISSUES_LIST_MAX_LIMIT = 100;

/**
 * NOT-385: Issues history direction — `latest` (the only sort key) maps to
 * `updated_at`; `desc` is newest-first (the default) and `asc` is the
 * oldest-first reverse.
 */
export type IssuesListDirection = "asc" | "desc";
export const DEFAULT_ISSUES_LIST_DIRECTION: IssuesListDirection = "desc";

export interface IssuesListQuery {
  /** Free text matched case-insensitively against title and external label. */
  search?: string;
  status?: IssueStatus | IssueStatus[];
  /** Exact repository identity (the stored canonical `github.com/owner/repo`). */
  repo?: string;
  /** Only issues with at least one open human action. */
  needsAttention?: boolean;
  /** 1-based; values below 1 clamp to 1. */
  page?: number;
  /** Values outside 1..100 fall back to the default / clamp to the max. */
  limit?: number;
  /** `asc` reverses to oldest-first; anything else means newest-first. */
  direction?: IssuesListDirection;
}

export interface IssuesListResult {
  rows: Issue[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

/** Escape the LIKE metacharacters in a user query so `%`/`_` match literally. */
function escapeLikePattern(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * NOT-228: server-side filtering + stable pagination for the Issues list.
 * Ordering is `updated_at DESC, rowid DESC` so pages are repeatable when many
 * rows share a timestamp; the filter applies before pagination so `total` and
 * `totalPages` describe the full matching cohort.
 * NOT-385: `direction: "asc"` reverses both to `updated_at ASC, rowid ASC` —
 * the tie-breaker always follows the timestamp direction so equal-timestamp
 * rows paginate without duplicates or skips in either direction.
 */
export function queryIssues(query: IssuesListQuery = {}): IssuesListResult {
  const db = getDb();
  const conditions: string[] = [];
  const params: unknown[] = [];

  const rawStatuses = query.status === undefined ? [] : Array.isArray(query.status) ? query.status : [query.status];
  const statuses = rawStatuses.map((s) => String(s).trim()).filter(Boolean);
  if (statuses.length > 0) {
    conditions.push(`status IN (${statuses.map(() => "?").join(",")})`);
    params.push(...statuses);
  }

  const search = query.search?.trim();
  if (search) {
    const pattern = `%${escapeLikePattern(search).toLowerCase()}%`;
    conditions.push(
      `(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(external_label, '')) LIKE ? ESCAPE '\\')`
    );
    params.push(pattern, pattern);
  }

  const repo = query.repo?.trim();
  if (repo) {
    conditions.push(`repo = ?`);
    params.push(repo);
  }

  if (query.needsAttention) {
    conditions.push(
      `EXISTS (SELECT 1 FROM human_actions ha WHERE ha.issue_id = issues.id AND ha.status = 'open')`
    );
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const rawLimit = query.limit === undefined ? ISSUES_LIST_DEFAULT_LIMIT : Math.floor(query.limit);
  const limit =
    !Number.isFinite(rawLimit) || rawLimit < 1
      ? ISSUES_LIST_DEFAULT_LIMIT
      : Math.min(rawLimit, ISSUES_LIST_MAX_LIMIT);
  const rawPage = query.page === undefined ? 1 : Math.floor(query.page);
  const page = !Number.isFinite(rawPage) || rawPage < 1 ? 1 : rawPage;

  const { total } = db
    .prepare(`SELECT COUNT(*) AS total FROM issues ${where}`)
    .get(...params) as { total: number };
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
  const offset = (page - 1) * limit;
  // NOT-385: the direction is a ternary over literals, never interpolated —
  // anything but an explicit "asc" orders newest-first.
  const dir = query.direction === "asc" ? "ASC" : "DESC";
  const rows = db
    .prepare(`SELECT * FROM issues ${where} ORDER BY updated_at ${dir}, rowid ${dir} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as IssueRow[];
  return { rows: rows.map(rowToIssue), page, limit, total, totalPages };
}

/**
 * Every issue ever imported for this external id, newest first. `(source, external_id)` is
 * deliberately non-unique (`idx_issues_external` is a plain index): one ticket may need a
 * second pass after the first ended terminally (NOT-141).
 */
export function listIssuesByExternalId(source: string, externalId: string): Issue[] {
  const rows = getDb()
    .prepare(
      "SELECT * FROM issues WHERE source = ? AND external_id = ? ORDER BY created_at DESC, rowid DESC"
    )
    .all(source, externalId) as IssueRow[];
  return rows.map(rowToIssue);
}

/**
 * NOT-141: the import guard — the issues-model analog of runs' `findActiveByExternalId`.
 * It exists to stop two live workflows racing on one ticket, not to make a ticket
 * single-use: a `done`/`closed` row no longer matches, so a re-import after a terminal pass
 * creates a new issue instead of silently returning the old one.
 */
export function findActiveIssueByExternalId(source: string, externalId: string): Issue | null {
  const placeholders = TERMINAL_ISSUE_STATUSES.map(() => "?").join(",");
  const row = getDb()
    .prepare(
      `SELECT * FROM issues
       WHERE source = ? AND external_id = ? AND status NOT IN (${placeholders})
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`
    )
    .get(source, externalId, ...TERMINAL_ISSUE_STATUSES) as IssueRow | undefined;
  return row ? rowToIssue(row) : null;
}

export interface TransitionIssuePatch {
  currentOwner?: IssueOwner;
  currentIntent?: string | null;
  branch?: string | null;
  baseSha?: string | null;
  headSha?: string | null;
  prNumber?: number | null;
  prUrl?: string | null;
}

export function transitionIssue(id: string, to: IssueStatus, patch?: TransitionIssuePatch): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  if (!canTransitionIssue(current.status, to)) {
    throw new Error(`Invalid transition: ${current.status} → ${to}`);
  }
  const now = new Date().toISOString();
  getDb()
    .prepare(`
      UPDATE issues SET
        status = @status,
        current_owner = @current_owner,
        current_intent = @current_intent,
        branch = @branch,
        base_sha = @base_sha,
        head_sha = @head_sha,
        pr_number = @pr_number,
        pr_url = @pr_url,
        updated_at = @updated_at
      WHERE id = @id
    `)
    .run({
      id,
      status: to,
      current_owner: patch?.currentOwner ?? current.currentOwner,
      current_intent: patch?.currentIntent !== undefined ? patch.currentIntent : current.currentIntent,
      branch: patch?.branch !== undefined ? patch.branch : current.branch,
      base_sha: patch?.baseSha !== undefined ? patch.baseSha : current.baseSha,
      head_sha: patch?.headSha !== undefined ? patch.headSha : current.headSha,
      pr_number: patch?.prNumber !== undefined ? patch.prNumber : current.prNumber,
      pr_url: patch?.prUrl !== undefined ? patch.prUrl : current.prUrl,
      updated_at: now,
    });
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

/**
 * NOT-197: record the commit a freshly created issue branch was cut from (the fetched
 * `origin/<base>` tip). Coordinator-owned like the handoff-time base_sha write in
 * transitionIssue — but that path requires a status transition while the branch is cut
 * before any transition happens, so this bare update exists for the creation moment.
 * The verified handoff later overwrites it with the merge-base.
 */
export function recordIssueBaseSha(id: string, baseSha: string): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  getDb()
    .prepare(`UPDATE issues SET base_sha = @base_sha, updated_at = @updated_at WHERE id = @id`)
    .run({ id, base_sha: baseSha, updated_at: new Date().toISOString() });
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

/**
 * NOT-779: durably record the branch and PR number an in-flight attempt has already
 * published, before the verified handoff writes them. Fill-only (COALESCE): it never
 * replaces a PR identity the coordinator already holds, so it cannot launder a
 * different PR into the row — that mismatch stays a recovery/identity failure. No status
 * change, and head_sha is deliberately untouched: it is the *verified* head the review
 * and merge gates key on, which a pending-CI publish has not earned.
 */
export function recordIssuePublication(id: string, pub: { branch: string; prNumber: number; prUrl?: string | null }): Issue {
  getDb()
    .prepare(
      `UPDATE issues SET
         branch = COALESCE(branch, @branch),
         pr_number = COALESCE(pr_number, @pr_number),
         pr_url = CASE WHEN pr_number IS NULL THEN COALESCE(@pr_url, pr_url) ELSE pr_url END,
         updated_at = @updated_at
       WHERE id = @id`
    )
    .run({ id, branch: pub.branch, pr_number: pub.prNumber, pr_url: pub.prUrl ?? null, updated_at: new Date().toISOString() });
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue not found: ${id}`);
  return updated;
}

/**
 * Rendered-UI evidence-only switch: reassign ONLY the developer profile on
 * an in-flight issue (same branch/PR/head, reviewer untouched). Bare update
 * like `recordIssueBaseSha` — `updateIssue` would recompile the contract and
 * rewrite editable fields a running workflow owns. Caller emits the audit
 * event in the same transaction.
 */
/** NOT-1257: reviewer mirror of `setIssueDeveloperAgentId` for a usage-cap reroute. */
export function setIssueReviewerAgentId(id: string, reviewerAgentId: string): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  getDb()
    .prepare(`UPDATE issues SET reviewer_agent_id = @reviewer_agent_id, updated_at = @updated_at WHERE id = @id`)
    .run({ id, reviewer_agent_id: reviewerAgentId, updated_at: new Date().toISOString() });
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

export function setIssueDeveloperAgentId(id: string, developerAgentId: string): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  getDb()
    .prepare(`UPDATE issues SET developer_agent_id = @developer_agent_id, updated_at = @updated_at WHERE id = @id`)
    .run({ id, developer_agent_id: developerAgentId, updated_at: new Date().toISOString() });
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

export interface UpdateIssuePatch {
  title?: string;
  description?: string | null;
  acceptanceCriteria?: string | null;
  repo?: string;
  baseBranch?: string;
  developerAgentId?: string;
  reviewerAgentId?: string;
  maxReviewRounds?: number;
  maxInfraAttempts?: number;
  autoMerge?: boolean;
}

/** Pre-start (or parked-on-`needs_human`) edits only — the route enforces no active
 * workflow instance. Never touches status/owner/intent/branch/SHA/PR fields, which are
 * coordinator-owned (see transitionIssue). */
export function updateIssue(id: string, patch: UpdateIssuePatch): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  // NOT-306: an edited description recompiles through the same compiler as
  // creation — an ambiguous/malformed contract throws instead of landing
  // half-parsed. A missing acceptanceCriteria is backfilled from the new
  // description only when the issue has none; an explicit value always wins.
  // Validation runs only when the patch touches the description, so unrelated
  // updates (e.g. a base-branch-only sync) never fail on a stored description
  // that predates validation.
  const nextDescription = patch.description !== undefined ? patch.description : current.description;
  const compiled = patch.description !== undefined ? compileExecutionContract(nextDescription) : null;
  const nextAcceptanceCriteria =
    patch.acceptanceCriteria !== undefined
      ? patch.acceptanceCriteria
      : current.acceptanceCriteria?.trim()
        ? current.acceptanceCriteria
        : (compiled?.acceptanceCriteria ?? current.acceptanceCriteria);
  const now = new Date().toISOString();
  // NOT-1720: an explicit maxReviewRounds edit redefines the configured
  // allowance only while no exhaustion grant has been spent (limit still
  // equals allowance). After a grant the allowance stays stable across
  // retries — editing the cumulative limit must not silently re-size the
  // per-retry grant.
  const currentAllowance = current.reviewAllowance ?? current.maxReviewRounds;
  const nextAllowance =
    patch.maxReviewRounds !== undefined && current.maxReviewRounds === currentAllowance
      ? patch.maxReviewRounds
      : currentAllowance;
  getDb()
    .prepare(`
      UPDATE issues SET
        title = @title,
        description = @description,
        acceptance_criteria = @acceptance_criteria,
        repo = @repo,
        base_branch = @base_branch,
        developer_agent_id = @developer_agent_id,
        reviewer_agent_id = @reviewer_agent_id,
        max_review_rounds = @max_review_rounds,
        review_allowance = @review_allowance,
        max_infra_attempts = @max_infra_attempts,
        auto_merge = @auto_merge,
        updated_at = @updated_at
      WHERE id = @id
    `)
    .run({
      id,
      title: patch.title ?? current.title,
      description: nextDescription,
      acceptance_criteria: nextAcceptanceCriteria,
      repo: patch.repo !== undefined ? normalizeStoredIssueRepo(patch.repo) : current.repo,
      base_branch: patch.baseBranch ?? current.baseBranch,
      developer_agent_id: patch.developerAgentId ?? current.developerAgentId,
      reviewer_agent_id: patch.reviewerAgentId ?? current.reviewerAgentId,
      max_review_rounds: patch.maxReviewRounds ?? current.maxReviewRounds,
      review_allowance: nextAllowance,
      max_infra_attempts: patch.maxInfraAttempts ?? current.maxInfraAttempts,
      auto_merge: (patch.autoMerge !== undefined ? patch.autoMerge : current.autoMerge) ? 1 : 0,
      updated_at: now,
    });
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

/** Distinct portable GitHub repo identities from prior issues, most recently used first.
 * Legacy local filesystem rows are excluded from create/recent surfaces (NOT-149) —
 * recovery for those issues remains at checkout time only. */
export function listRecentRepos(limit = 20): string[] {
  const rows = getDb()
    .prepare(
      `SELECT repo, MAX(updated_at) AS last_used
       FROM issues
       WHERE repo IS NOT NULL AND TRIM(repo) != ''
       GROUP BY repo
       ORDER BY last_used DESC
       LIMIT ?`
    )
    .all(Math.max(limit * 4, 40)) as Array<{ repo: string }>;
  const out: string[] = [];
  for (const r of rows) {
    if (looksLikeLocalRepoPath(r.repo)) continue;
    out.push(r.repo);
    if (out.length >= limit) break;
  }
  return out;
}

export function incrementIssueRound(id: string): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  const now = new Date().toISOString();
  getDb()
    .prepare("UPDATE issues SET current_round = current_round + 1, updated_at = ? WHERE id = ?")
    .run(now, id);
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

/** Spends one infra attempt — a session/git/gh/Agent Deck/publish failure that is being
 * retried automatically, never a reviewer's `changes_requested`. See incrementIssueRound. */
export function incrementIssueInfraAttempts(id: string): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  const now = new Date().toISOString();
  getDb()
    .prepare("UPDATE issues SET infra_attempts = infra_attempts + 1, updated_at = ? WHERE id = ?")
    .run(now, id);
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

/** NOT-313: spends one CI-repair attempt — a `checks_failed` being retried
 * automatically. Never touches `infra_attempts`; see incrementIssueInfraAttempts. */
export function incrementIssueCiAttempts(id: string): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  const now = new Date().toISOString();
  getDb()
    .prepare("UPDATE issues SET ci_attempts = ci_attempts + 1, updated_at = ? WHERE id = ?")
    .run(now, id);
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

/** A human resuming past a `policy_escalation` gets a fresh infra-attempt budget. */
export function resetIssueInfraAttempts(id: string): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  const now = new Date().toISOString();
  getDb()
    .prepare("UPDATE issues SET infra_attempts = 0, updated_at = ? WHERE id = ?")
    .run(now, id);
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

/** NOT-313: a human resuming past a CI-checks `policy_escalation` gets a fresh
 * CI-repair budget alongside the infra one (commands.ts resets both together). */
export function resetIssueCiAttempts(id: string): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  const now = new Date().toISOString();
  getDb()
    .prepare("UPDATE issues SET ci_attempts = 0, updated_at = ? WHERE id = ?")
    .run(now, id);
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

/** NOT-1720: `attempts_exhausted:retry` grants a FULL fresh review budget —
 * the issue's configured allowance — instead of one round: current_round
 * advances by one (monotonic history) while the cumulative limit grows by
 * the whole allowance (3/3 → 4/6, then 6/6 → 7/9). The allowance column is
 * never touched here, so every explicit retry grants the same amount and
 * the grant survives process reloads (it is persisted, not derived from
 * the already-grown limit). Infra counting is separate and untouched. */
export function grantReviewRetry(id: string): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  const grant = current.reviewAllowance ?? current.maxReviewRounds;
  const now = new Date().toISOString();
  getDb()
    .prepare(
      "UPDATE issues SET current_round = current_round + 1, max_review_rounds = max_review_rounds + @grant, updated_at = @now WHERE id = @id"
    )
    .run({ grant, now, id });
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

/**
 * NOT-1780: the operator pause reason held on an issue, or null when it is
 * not paused. This is the single read every scheduling guard uses — journaled
 * on the issue row itself, so it survives restart with no derived state.
 */
export function operatorPauseReasonForIssue(issue: Issue | string): string | null {
  const resolved = typeof issue === "string" ? getIssue(issue) : issue;
  const reason = resolved?.operatorPauseReason?.trim();
  return reason ? reason : null;
}

/** NOT-1780: true while an operator hold blocks admission/dispatch for this issue. */
export function isOperatorPaused(issue: Issue | string): boolean {
  return operatorPauseReasonForIssue(issue) !== null;
}

/** NOT-1780: set the operator hold (reason already trimmed by the caller). Status,
 * owner/intent, branch and every other column are untouched — the hold is the
 * only change, so the saved step resumes exactly where it parked. */
export function setIssueOperatorPause(id: string, reason: string): Issue {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  getDb()
    .prepare(`UPDATE issues SET operator_pause_reason = @reason, updated_at = @updated_at WHERE id = @id`)
    .run({ id, reason, updated_at: new Date().toISOString() });
  const updated = getIssue(id);
  if (!updated) throw new Error(`Issue vanished: ${id}`);
  return updated;
}

/**
 * NOT-1780: clear the operator hold. Returns the cleared reason, or null when
 * the issue was not paused — so a repeated resume is a no-op that writes and
 * audits nothing ("clears the hold once").
 */
export function clearIssueOperatorPause(id: string): string | null {
  const current = getIssue(id);
  if (!current) throw new Error(`Issue not found: ${id}`);
  const reason = operatorPauseReasonForIssue(current);
  if (reason === null) return null;
  getDb()
    .prepare(`UPDATE issues SET operator_pause_reason = NULL, updated_at = @updated_at WHERE id = @id`)
    .run({ updated_at: new Date().toISOString(), id });
  return reason;
}
