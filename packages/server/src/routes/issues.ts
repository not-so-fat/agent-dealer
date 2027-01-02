// packages/server/src/routes/issues.ts
import { operatorParentIdsFor, operatorRoundSummary } from "../repository/operator-rounds.js";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  CreateIssueInput,
  ExecutionContractError,
  type CreateIssueResult,
  type ExecuteIssueResponse,
  type ExistingIssueConflict,
  type Issue,
  IssueStatus,
  UpdateIssueInput,
} from "@agent-dealer/shared";
import { getDb } from "../db/index.js";
import { createIssue, getIssue, listIssues, findActiveIssueByExternalId, listIssuesByExternalId, queryIssues, updateIssue, listRecentRepos } from "../repository/issues.js";
import { listWorkerSessionsForIssue, getActiveWorkerSessionForIssue } from "../repository/worker-sessions.js";
import { getIssueArtifact, listArtifactsForIssue } from "../repository/artifacts-for-issue.js";
import { listUsageEventsForIssue, summarizeIssueUsage } from "../repository/usage-events.js";
import {
  listWorkflowEventsForIssue,
  appendWorkflowEvent,
  listWorkflowInstancesForIssue,
  getActiveWorkflowInstance,
  listWorkflowFeedForIssue,
  WorkflowFeedCursorError,
  WorkflowFeedUnauthorizedError,
} from "../repository/workflow-events.js";
import { isApiRequestAuthorized, resolveApiToken } from "../config/remote-auth.js";
import { listHumanActionsForIssue, listOpenHumanActions } from "../repository/human-actions.js";
import { listFindingsForIssue } from "../repository/findings.js";
import { abortIssueAsync, applyAutoMergePolicyUpdate, applyParkedEdit, autoMergePolicyEditability, canEditParkedIssue, capWaitForIssue, checkIssueReadiness, closeReadyIssue, diffTaskSnapshotFromLive, parkCapWait, parkIssueWithReason, resumeParkedIssue, parkedEditableFields, parkedEditableFieldsLabel } from "../coordinator/commands.js";
import { deleteDealerIssue } from "../coordinator/delete-issue.js";
import { getAgent, reviewerAssignmentError } from "../repository/agents.js";
import {
  executeIssueNow,
  isStartable,
  queueStatusForIssue,
  refreshQueueWaitReasonForIssue,
  startIssueViaQueue,
} from "../coordinator/admission.js";
import { computeHumanWaitMs } from "../coordinator/metrics.js";
import { enqueueIssue, enqueueIssueWithOutcome, getQueuedEntryForIssue } from "../repository/queue-entries.js";
import { latestSessionFailureForIssue } from "../coordinator/latest-failure.js";
import { getIssueExecutionAnalysis } from "../read-models/execution-analysis.js";
import { reloadIssueSourceFromLinear } from "../coordinator/source-reload.js";
import {
  coordinatorLocalPathOffenseInTaskText,
  formatCoordinatorLocalPathError,
} from "../coordinator/coordinator-local-paths.js";
import {
  discardStaged,
  SourceAttachmentError,
  stageSourceAttachments,
  storeStagedAttachments,
} from "../coordinator/source-attachments.js";
import { listSourceAttachments, replaceSourceAttachments } from "../repository/source-attachments.js";
import { getSourceAttachmentsDir } from "../paths.js";
import { persistLinearBranchForIssue } from "../adapters/linear-inbox.js";
import { deriveLiveProgressFromLog } from "../coordinator/session-progress.js";
import { branchTipStatusForIssue } from "../coordinator/branch-tip-status.js";
import { describeTicketSources, ticketSourceFor } from "../ticket-sources/registry.js";
import { TicketSourceError } from "../ticket-sources/types.js";

const TRACE_DEFAULT_MAX_CHARS = 50_000;
const TRACE_HARD_MAX_CHARS = 200_000;


/** Non-numeric, non-finite, zero, or negative all fall back to the default rather than
 * disabling the cap — `Number("not-a-number")` is NaN, and `Math.min(NaN, N)` is NaN,
 * which made the original `.slice(-NaN)` behave as `.slice(0)` (the whole file). */
function parseTraceMaxChars(raw: string | undefined): number {
  const n = raw !== undefined ? Number(raw) : TRACE_DEFAULT_MAX_CHARS;
  if (!Number.isFinite(n) || n <= 0) return TRACE_DEFAULT_MAX_CHARS;
  return Math.min(Math.floor(n), TRACE_HARD_MAX_CHARS);
}

/** Reads at most the last `maxChars` characters of a file without loading the whole
 * file into memory first: seeks to a byte offset sized for the worst case (4 bytes per
 * UTF-8 char) and reads only that tail, so a very large trace file never blocks the
 * event loop or bloats the response regardless of `maxChars`. */
function readTraceTail(filePath: string, maxChars: number): string {
  const size = fs.statSync(filePath).size;
  const start = Math.max(0, size - maxChars * 4);
  const length = size - start;
  if (length <= 0) return "";
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(filePath, "r");
  try {
    fs.readSync(fd, buf, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  return buf.toString("utf8").slice(-maxChars);
}

export async function registerIssueRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/issues", { logLevel: "warn" }, async (req) => {
    const query = req.query as {
      status?: string;
      q?: string;
      repo?: string;
      needsAttention?: string;
      page?: string;
      limit?: string;
      direction?: string;
    };
    // NOT-961: rows filed by an operator round expose their parent (null otherwise).
    const toRow = (openActionIssueIds: Set<string | null>, operatorParents: Map<string, string>) => (issue: {
      id: string;
      title: string;
      status: IssueStatus;
      source?: string;
      externalLabel?: string | null;
      currentOwner: string;
      currentIntent: string | null;
      operatorPauseReason?: string | null;
      updatedAt: string;
    }) => ({
      id: issue.id,
      title: issue.title,
      status: issue.status,
      // NOT-1953: the list shows an itsaplan/external ticket's key from the
      // row alone (no detail fetch); absent on legacy row shapes.
      source: issue.source ?? null,
      externalLabel: issue.externalLabel ?? null,
      currentOwner: issue.currentOwner,
      currentIntent: issue.currentIntent,
      operatorPauseReason: issue.operatorPauseReason ?? null,
      updatedAt: issue.updatedAt,
      hasOpenHumanAction: openActionIssueIds.has(issue.id),
      operatorParentId: operatorParents.get(issue.id) ?? null,
    });
    // NOT-228: paginated web requests pass `page` and/or `limit` and get rows
    // plus `{ page, limit, total, totalPages }`. Legacy callers (notably the
    // CLI status query) omit both and keep the existing unpaginated array.
    if (query.page !== undefined || query.limit !== undefined) {
      // NOT-239: the default Issues view is the *active* list — `closed` work
      // leaves it and is found through an explicit status filter (`closed` or a
      // list naming it) or the direct issue URL, never by hard delete. `done`
      // stays in the default view (done semantics are unchanged).
      const requested = query.status
        ? query.status.split(",").map((s) => s.trim()).filter(Boolean)
        : [];
      const statuses =
        requested.length > 0
          ? requested
          : IssueStatus.options.filter((s) => s !== "closed");
      // NOT-385: the direction is allowlisted — only an explicit `asc` reverses
      // to oldest-first; an absent or unknown value renders newest-first
      // instead of failing the list.
      const direction = query.direction?.trim() === "asc" ? "asc" : "desc";
      const result = queryIssues({
        search: query.q,
        status: statuses as IssueStatus[] | undefined,
        repo: query.repo,
        needsAttention: query.needsAttention === "1" || query.needsAttention === "true",
        page: query.page !== undefined ? Number(query.page) : undefined,
        limit: query.limit !== undefined ? Number(query.limit) : undefined,
        direction,
      });
      const openActionIssueIds = new Set(listOpenHumanActions().map((a) => a.issueId));
      return {
        issues: result.rows.map(toRow(openActionIssueIds, operatorParentIdsFor(result.rows.map((r) => r.id)))),
        page: result.page,
        limit: result.limit,
        total: result.total,
        totalPages: result.totalPages,
      };
    }
    const status = query.status;
    const issues = status ? listIssues(status.split(",") as IssueStatus[]) : listIssues();
    const openActionIssueIds = new Set(listOpenHumanActions().map((a) => a.issueId));
    return issues.map(toRow(openActionIssueIds, operatorParentIdsFor(issues.map((i) => i.id))));
  });

  /** Recent portable GitHub repo identities (legacy local paths excluded from create UI). */
  app.get("/api/issues/recent-repos", async () => {
    return { repos: listRecentRepos() };
  });

  app.get("/api/issues/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const issue = getIssue(id);
    if (!issue) return reply.status(404).send({ error: "Not found" });
    const humanActions = listHumanActionsForIssue(id);
    const instances = listWorkflowInstancesForIssue(id);
    const activeWorkerSession = getActiveWorkerSessionForIssue(id);
    const latestSessionFailure = latestSessionFailureForIssue(issue);
    // NOT-148: commits-ahead / restart-risk / dirty-preserve next to live progress while developing/retrying.
    const branchTipStatus = await branchTipStatusForIssue(issue, {
      hadFailedAttempt: issue.infraAttempts > 0 || latestSessionFailure != null,
      activeWorktreePath:
        activeWorkerSession?.status === "running" ? activeWorkerSession.worktreePath : null,
    });
    return {
      // NOT-961: `operatorRound` — the one automatic operator round's persisted result
      // (outcome, followUpIds, dispositions/validation report) or null; and
      // `operatorParentId` when this issue was itself filed by a parent's round.
      issue: {
        ...issue,
        operatorRound: operatorRoundSummary(id),
        operatorParentId: operatorParentIdsFor([id]).get(id) ?? null,
      },
      timeline: listWorkflowEventsForIssue(id),
      humanActions,
      findings: listFindingsForIssue(id),
      usageSummary: summarizeIssueUsage(id),
      readiness: checkIssueReadiness(issue),
      humanWaitMs: computeHumanWaitMs(humanActions),
      interventionCount: humanActions.length,
      // Last element, not the active one: a completed/closed issue's duration is still
      // wall-clock start→completion of its (now-finished) workflow instance.
      latestWorkflowInstance: instances.length ? instances[instances.length - 1] : null,
      // NOT-109: live session strip while developing/reviewing.
      activeWorkerSession,
      // NOT-120: concrete log-tail progress for the live strip (null when idle / unparseable).
      liveProgress:
        activeWorkerSession?.status === "running" && activeWorkerSession.logPath
          ? deriveLiveProgressFromLog(activeWorkerSession.logPath)
          : null,
      // NOT-113: latest session failure reason without opening evidence JSON.
      latestSessionFailure,
      // NOT-148: tip progress + restart risk for the live / failure strip.
      branchTipStatus,
      // NOT-103: whether this issue is in the admission queue.
      queued: getQueuedEntryForIssue(id) != null,
      // NOT-118: position + current wait reason so a queued `ready` issue never reads as idle.
      queueEntry: queueStatusForIssue(id),
      // NOT-358: usage-cap wait behind an availability window, if any —
      // the dashboard offers "Park for human" next to the wait notice.
      capWait: capWaitForIssue(id),
      // NOT-364: durable Linear source attachments — files with safe name, size
      // and checksum plus Dealer blob path; links as labeled metadata only.
      sourceAttachments: listSourceAttachments(id),
      // NOT-422: live-vs-frozen task diff — the fields a parked resume would
      // re-freeze into a new task snapshot (empty = in sync, or pre-freeze).
      // Issue Detail renders the pending-snapshot notice off this.
      pendingSnapshotChangedFields: diffTaskSnapshotFromLive(issue),
      // NOT-490: whether the auto-merge policy may still change (queued or active,
      // before the reviewer decision commits) — Issue Detail gates its toggle on this.
      autoMergePolicy: autoMergePolicyEditability(issue),
    };
  });

  /** NOT-173: stable issue-level execution read model. The existing
   * `GET /api/issues/:id` response is unchanged (backward compatible). */
  app.get("/api/issues/:id/execution-analysis", async (req, reply) => {
    const { id } = req.params as { id: string };
    const analysis = getIssueExecutionAnalysis(id);
    if (!analysis) return reply.status(404).send({ error: "Not found" });
    return analysis;
  });

  /**
   * NOT-1308: replayable workflow-event feed subscription. `?afterCursor=`
   * is the monotonic rowid cursor from a previous page (omit/0 for a full
   * replay of retained transitions); an expired cursor answers `resync`
   * with a snapshot instead of a gap. The global NOT-1307 hook already
   * gates remote `/api` callers — this handler re-checks with the same
   * predicate so the subscription fails closed however it is mounted, and
   * the feed itself carries sanitized reasons only (no payload/logs/secrets).
   */
  app.get<{ Params: { id: string }; Querystring: { afterCursor?: string; limit?: string } }>(
    "/api/issues/:id/workflow-feed",
    async (req, reply) => {
      const { id } = req.params;
      // Authorize before any lookup: unauthorized callers get a uniform 401
      // whether or not the issue exists (no DB read, no existence leak).
      const peer = req.ip || req.socket?.remoteAddress || "";
      const authorized = isApiRequestAuthorized(peer, req.headers.authorization, resolveApiToken());
      if (!authorized) return reply.status(401).send({ error: "Unauthorized" });
      const issue = getIssue(id);
      if (!issue) return reply.status(404).send({ error: "Not found" });
      const afterRaw = req.query.afterCursor;
      const afterCursor = afterRaw === undefined ? 0 : Number(afterRaw);
      const limitRaw = req.query.limit;
      const limit = limitRaw === undefined ? undefined : Number(limitRaw);
      if (!Number.isInteger(afterCursor) || afterCursor < 0 || (limit !== undefined && (!Number.isInteger(limit) || limit < 1))) {
        return reply.status(400).send({ error: "Invalid cursor" });
      }
      try {
        return listWorkflowFeedForIssue(id, { afterCursor, limit, authorized: true });
      } catch (err) {
        if (err instanceof WorkflowFeedCursorError) return reply.status(400).send({ error: "Invalid cursor" });
        if (err instanceof WorkflowFeedUnauthorizedError) return reply.status(401).send({ error: "Unauthorized" });
        throw err;
      }
    }
  );

  app.get("/api/issues/:id/evidence", async (req, reply) => {
    const { id } = req.params as { id: string };
    const issue = getIssue(id);
    if (!issue) return reply.status(404).send({ error: "Not found" });
    const { limit, before } = req.query as { limit?: string; before?: string };
    return {
      workerSessions: listWorkerSessionsForIssue(id),
      artifacts: listArtifactsForIssue(id, { limit: limit ? Number(limit) : undefined, before }),
      usageEvents: listUsageEventsForIssue(id),
    };
  });

  /** Tail an artifact's raw trace file (developer/reviewer transcript, etc.) — the
   * issue-scoped analog of GET /api/runs/:id/log-tail, which only serves legacy run ids.
   * The blobPath is never client-supplied: it's looked up from the artifact row, which
   * this codebase's own runner/effect code writes (paths under the temporal logs dir),
   * so this cannot be used to read an arbitrary file off the caller's request. */
  app.get("/api/issues/:id/artifacts/:artifactId/trace", async (req, reply) => {
    const { id, artifactId } = req.params as { id: string; artifactId: string };
    const artifact = getIssueArtifact(id, artifactId);
    if (!artifact) return reply.status(404).send({ error: "Not found" });
    if (!artifact.blobPath) return reply.status(404).send({ error: "This artifact has no raw trace" });
    if (!fs.existsSync(artifact.blobPath)) return reply.status(404).send({ error: "Trace file missing on disk" });
    const max = parseTraceMaxChars((req.query as { max?: string }).max);
    return { content: readTraceTail(artifact.blobPath, max), path: artifact.blobPath, kind: artifact.kind };
  });

  /**
   * NOT-1953: one entry per known ticket-source kind (`linear`, `external`,
   * `itsaplan`) — configuration only, no network call, never any secret.
   */
  app.get("/api/ticket-sources", async () => describeTicketSources());

  app.post("/api/issues", async (req, reply) => {
    // NOT-1953: an `itsaplan` create may name only the ticket key — Dealer
    // reads the ticket once here (before the live-issue match below), fills
    // `externalId` from the tracker's stable id, and fills title/description
    // only where the request omitted them. A failed read creates nothing.
    // Every other source keeps the schema's required title and no tracker
    // call is added.
    let body: unknown = req.body;
    if (
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      (body as { source?: unknown }).source === "itsaplan" &&
      typeof (body as { externalLabel?: unknown }).externalLabel === "string" &&
      ((body as { externalLabel: string }).externalLabel.trim() !== "")
    ) {
      const rawBody = body as Record<string, unknown>;
      const label = (rawBody.externalLabel as string).trim();
      try {
        const source = ticketSourceFor("itsaplan");
        if (!source?.read) throw new TicketSourceError({ kind: "itsaplan", code: "not_configured" });
        const ticket = await source.read(label);
        // Only a missing/non-string field counts as omitted: a supplied
        // empty string is the caller's explicit value and is kept verbatim.
        const omitted = (value: unknown) => typeof value !== "string";
        body = {
          ...rawBody,
          externalId: ticket.id,
          ...(omitted(rawBody.title) ? { title: ticket.title } : {}),
          ...(omitted(rawBody.description) && ticket.description != null
            ? { description: ticket.description }
            : {}),
        };
      } catch (err) {
        if (err instanceof TicketSourceError) {
          return reply
            .status(err.code === "not_found" ? 404 : 503)
            .send({ error: err.message, code: err.code, source: "itsaplan" });
        }
        throw err;
      }
    }
    const parsed = CreateIssueInput.safeParse(body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.message });
    const input = parsed.data;
    // Terminal passes already on record for this ticket — 0 for a manual create. Reported
    // back so "this is the second pass on NOT-128" never reads like a first import.
    let priorPasses = 0;
    if (input.externalId) {
      // NOT-141: the guard is scoped to *live* issues, mirroring runs' findActiveByExternalId.
      // A terminal (`done`/`closed`) row falls through to create a second, independent issue
      // for the same ticket — a regression, a follow-up, or a retry of an abandoned pass —
      // rather than making the ticket single-use for the lifetime of the database.
      const existing = findActiveIssueByExternalId(input.source, input.externalId);
      priorPasses = listIssuesByExternalId(input.source, input.externalId).length;
      if (existing) {
        // Re-import of a ticket already in flight: never a duplicate row, and never a bare
        // 200 the caller cannot interpret. A still-startable issue goes back in the queue, so
        // a repeated "kick from Linear" is not a silent no-op; `isStartable` is admission's
        // own predicate — enqueueing anything it would reject (a running issue, a
        // `final_review` one awaiting a merge call) parks a row that can never be admitted.
        if (input.enqueue && isStartable(existing)) {
          // `queue` is the mutation, not the request: enqueue is idempotent, so an issue that
          // was already waiting is reported as `already_queued`. Saying "enqueued" there is
          // the same lie the CLI used to tell off the request flag.
          const { created: queued } = enqueueIssueWithOutcome(existing.id);
          return {
            ...existing,
            created: false,
            queue: queued ? "enqueued" : "already_queued",
            priorPasses,
          } satisfies CreateIssueResult;
        }
        // Anything else is a real conflict: say which issue holds the ticket and in what
        // state, the way POST /api/intake/linear/:issueId/promote answers with its run id.
        return reply.status(409).send({
          error: `Issue ${existing.id} is already tracking ${input.source} ${input.externalId} (${existing.status})`,
          existingIssueId: existing.id,
          existingIssueStatus: existing.status,
        } satisfies ExistingIssueConflict);
      }
    }
    // The reviewer assignment is validated on the create path only — a re-import
    // of a live issue returns above and ignores the payload's agents, so a stale
    // reviewer id there must never block the re-enqueue. A reviewer that cannot
    // review (developer-only Muse Code) or does not exist is a 400 naming the
    // agent and why, before any row or staged byte exists.
    const reviewerError = reviewerAssignmentError(input.reviewerAgentId);
    if (reviewerError) return reply.status(400).send({ error: reviewerError });
    // NOT-1741: reject coordinator-local paths at intake — the same check
    // `checkIssueReadiness` enforces at start/admission and the spawn-time
    // self-contained guard enforces at dispatch. Failing here creates no row
    // (and spends no infra attempt); the diagnostic quotes the offending
    // substring and suggests a portable placeholder. The Linear ticket text
    // itself is never rewritten — fix it there and re-import.
    const localPathOffense = coordinatorLocalPathOffenseInTaskText(input);
    if (localPathOffense) {
      return reply.status(400).send({ error: formatCoordinatorLocalPathError(localPathOffense) });
    }
    // NOT-364: snapshot Linear-hosted files BEFORE any row exists. The
    // From-Linear form sends the lookup-time attachment metadata; every hosted
    // file streams into the staging dir here, so an HTTP failure, timeout, or
    // limit breach refuses the whole create with zero issue/queue/attachment
    // rows. External links pass through as metadata (never downloaded).
    // Non-Linear sources ignore the field; re-imports of a live issue return
    // above and never re-download (use Reload from Linear pre-execution).
    const snapshotAttachments =
      input.source === "linear" && (input.linearAttachments?.length ?? 0) > 0;
    let staged: Awaited<ReturnType<typeof stageSourceAttachments>> | null = null;
    if (snapshotAttachments) {
      try {
        staged = await stageSourceAttachments(input.linearAttachments ?? []);
      } catch (err) {
        if (err instanceof SourceAttachmentError) {
          return reply.status(err.httpStatus).send({ error: err.message });
        }
        throw err;
      }
    }
    // NOT-306: an ambiguous/malformed execution contract in the ticket
    // description is a 400 with an actionable message, never a silent drop.
    let issue: Issue;
    // The issue id minted inside the transaction, so a throw after the blob
    // copy can remove the orphaned bytes (rows roll back; files do not).
    let createdIssueId: string | null = null;
    try {
      // The issue row and its attachment rows commit in one transaction — a
      // throw below the staging point (contract error, blob-store failure)
      // rolls back to zero rows, never a partially hydrated issue.
      issue = getDb().transaction((): Issue => {
        const created = createIssue(input);
        createdIssueId = created.id;
        if (staged) {
          replaceSourceAttachments(created.id, storeStagedAttachments(created.id, staged));
        }
        return created;
      })();
    } catch (err) {
      if (staged) discardStaged(staged);
      if (createdIssueId) {
        try {
          const orphanDir = path.resolve(getSourceAttachmentsDir(), createdIssueId);
          if (orphanDir.startsWith(path.resolve(getSourceAttachmentsDir()) + path.sep)) {
            fs.rmSync(orphanDir, { recursive: true, force: true });
          }
        } catch {
          // orphan blobs are retained history, never a correctness issue
        }
      }
      if (err instanceof ExecutionContractError) {
        return reply.status(400).send({ error: err.message });
      }
      if (err instanceof SourceAttachmentError) {
        return reply.status(err.httpStatus).send({ error: err.message });
      }
      throw err;
    }
    if (staged) discardStaged(staged);
    // NOT-362: seed the issue branch from Linear's own `branchName` (source
    // `linear` only; manual issues untouched). Best-effort and awaited — the
    // developer round reads the branch at admission, so it must be stored
    // before the enqueue below. Never fails the import.
    if (input.source === "linear" && input.externalId) {
      await persistLinearBranchForIssue(issue.id).catch(() => null);
      issue = getIssue(issue.id) ?? issue;
    }
    appendWorkflowEvent({ issueId: issue.id, type: "issue.created", actorType: "human", stage: issue.status });
    // NOT-118: create enqueues, it never starts. Server-side so the UI, CLI and agents all
    // behave the same — callers hold no workflow logic. `enqueue: false` creates a draft.
    // A row this request just wrote cannot already be queued, so the outcome is decided by
    // the directive alone.
    if (input.enqueue) enqueueIssue(issue.id);
    return {
      ...issue,
      created: true,
      queue: input.enqueue ? "enqueued" : "not_queued",
      priorPasses,
    } satisfies CreateIssueResult;
  });

  app.patch("/api/issues/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const issue = getIssue(id);
    if (!issue) return reply.status(404).send({ error: "Not found" });
    const parsed = UpdateIssueInput.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.message });
    // NOT-490: an `autoMerge`-only patch is the policy command — allowed while queued or
    // active until the reviewer decision commits, race-safe against `applyReviewer`.
    // Any other key (even alongside autoMerge) falls through to the frozen-input guard
    // below, so a mixed patch on a live issue still fails closed with no partial write.
    //
    // The discriminator reads the RAW body keys, not `parsed.data`: the schema is
    // non-strict and strips unknown properties, so `{autoMerge, branch}` would otherwise
    // parse to `{autoMerge}` and slip into the policy path. Any key outside the editable
    // schema (branch, status, SHA, PR, queue fields, …) — other than the `updatedBy`
    // actor metadata — names a coordinator-owned field and fails closed before any write.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawKeys = Object.keys(body).filter((k) => k !== "updatedBy");
    const ownedKeys = rawKeys.filter((k) => !Object.prototype.hasOwnProperty.call(UpdateIssueInput.shape, k));
    if (ownedKeys.length > 0) {
      return reply.status(409).send({ error: `Cannot edit coordinator-owned field(s): ${ownedKeys.join(", ")}` });
    }
    if (rawKeys.length === 1 && rawKeys[0] === "autoMerge" && parsed.data.autoMerge !== undefined) {
      const actor = typeof body.updatedBy === "string" && body.updatedBy.trim() ? body.updatedBy.trim() : "human";
      const result = applyAutoMergePolicyUpdate(id, parsed.data.autoMerge, actor);
      if (!result.ok) return reply.status(result.code).send({ error: result.error });
      return result.issue;
    }
    // Editable only pre-start or parked back on needs_human — the same statuses
    // startWorkflow itself accepts (commands.ts). A running workflow owns the frozen
    // task snapshot (freezeTaskSnapshot), so an edit must never race or diverge from
    // what a queued/running session already saw — and "no active instance" alone isn't
    // enough to allow it: a completed/closed issue also has none, but its history must
    // stay immutable too.
    //
    // NOT-217: the guard runs twice — once here for the fast path, once inside the
    // write transaction below. An admission between the two (the editor open while the
    // issue starts elsewhere) must answer 409 and never mutate the frozen snapshot.
    const guardConflict = (fresh: Issue): string | null => {
      if (fresh.status !== "ready" && fresh.status !== "needs_human") {
        return `Cannot edit an issue that is ${fresh.status}`;
      }
      // NOT-358: an agent swap must never race a live worker — a running session
      // owns the frozen profile snapshot the next spawn would read.
      if (getActiveWorkerSessionForIssue(id)) {
        return "Cannot edit an issue with an actively running session";
      }
      // NOT-185: the active-workflow exception — parked at an open attempts_exhausted,
      // policy_escalation, or (NOT-422) product_scope_decision action with nothing
      // pending/leased. A resume re-freezes the snapshot (task fields) and, at an
      // attempts/policy park, the next round's profile snapshot (agent fields).
      if (getActiveWorkflowInstance(id)) {
        if (!canEditParkedIssue(fresh)) {
          return "Cannot edit an issue with an active workflow";
        }
        // Only the re-frozen inputs may change at the park: repo/base branch, the review
        // budget and autoMerge stay as the running workflow saw them — and at a pure
        // product-scope pause the agents stay too (task text only).
        const allowed = parkedEditableFields(id);
        const blocked = Object.keys(parsed.data).filter((k) => !allowed.has(k));
        if (blocked.length > 0) {
          return `Only ${parkedEditableFieldsLabel(id)} can be edited while parked (got: ${blocked.join(", ")})`;
        }
      }
      return null;
    };
    const fastPath = guardConflict(issue);
    if (fastPath) return reply.status(409).send({ error: fastPath });

    // An active workflow instance here is a parked edit — the fast-path guard already
    // established it is editable. The kernel command re-checks that guard inside its own
    // transaction, so an edit that races a resume fails closed instead of landing on a
    // live snapshot. Queue order is untouched — position is preserved by construction.
    if (getActiveWorkflowInstance(id)) {
      const result = applyParkedEdit(id, parsed.data);
      if (!result.ok) return reply.status(result.code).send({ error: result.error });
      // NOT-217: re-derive the visible wait reason now that admission may see a
      // different (e.g. healthy) agent.
      await refreshQueueWaitReasonForIssue(id);
      return result.issue;
    }

    // Guard re-check + row write + `issue.reassigned` audit in one transaction, so an
    // edit that races admission fails closed instead of landing on a live snapshot.
    // Queue order is untouched (updateIssue never writes queue_entries) — position is
    // preserved by construction.
    let updated: Issue;
    try {
      updated = getDb().transaction((): Issue => {
        const fresh = getIssue(id);
        if (!fresh) throw Object.assign(new Error("Not found"), { code: 404 });
        const conflict = guardConflict(fresh);
        if (conflict) throw Object.assign(new Error(conflict), { code: 409 });
        // NOT-358: an agent assignment must reference an existing profile — a dangling
        // id would only surface later as a failed admission or a broken resume.
        // The reviewer must additionally be able to review (developer-only Muse
        // Code is a 400 naming the agent and why).
        const developerId = parsed.data.developerAgentId;
        if (developerId !== undefined && !getAgent(developerId)) {
          throw Object.assign(new Error(`Unknown agent profile: ${developerId}`), { code: 400 });
        }
        const nextReviewerId = parsed.data.reviewerAgentId;
        if (nextReviewerId !== undefined) {
          const assignmentError = reviewerAssignmentError(nextReviewerId);
          if (assignmentError) {
            throw Object.assign(new Error(assignmentError), { code: 400 });
          }
        }
        const next = updateIssue(id, parsed.data);
        // NOT-217/NOT-240: durable configuration audit — only when an execution input
        // actually changed, comparing against the freshly read row so a concurrent edit
        // is attributed exactly. Repository changes ride the same `issue.reassigned`
        // event (extended with from/to repo) rather than silently changing where the
        // issue will run.
        // NOT-490: a pre-start auto-merge change in a mixed edit rides the same event.
        const autoMergeChanged = fresh.autoMerge !== next.autoMerge;
        if (
          fresh.repo !== next.repo ||
          fresh.developerAgentId !== next.developerAgentId ||
          fresh.reviewerAgentId !== next.reviewerAgentId ||
          autoMergeChanged
        ) {
          appendWorkflowEvent({
            issueId: id,
            type: "issue.reassigned",
            actorType: "human",
            stage: next.status,
            payload: {
              fromRepo: fresh.repo,
              toRepo: next.repo,
              fromDeveloperAgentId: fresh.developerAgentId,
              toDeveloperAgentId: next.developerAgentId,
              fromReviewerAgentId: fresh.reviewerAgentId,
              toReviewerAgentId: next.reviewerAgentId,
              ...(autoMergeChanged ? { fromAutoMerge: fresh.autoMerge, toAutoMerge: next.autoMerge } : {}),
            },
          });
        }
        return next;
      })();
    } catch (err) {
      // NOT-306: a contract edit that turns ambiguous/malformed is a 400 —
      // the guard above already answered the 409s (wrong status / active
      // workflow / parked-field allowlist).
      if (err instanceof ExecutionContractError) {
        return reply.status(400).send({ error: err.message });
      }
      const code = (err as { code?: number }).code;
      const message = err instanceof Error ? err.message : String(err);
      if (code === 400) return reply.status(400).send({ error: message });
      if (code === 404) return reply.status(404).send({ error: message });
      if (code === 409) return reply.status(409).send({ error: message });
      throw err;
    }
    // NOT-217: a queued issue keeps its position; re-derive the visible wait reason now
    // that admission may see a different (e.g. healthy) agent.
    await refreshQueueWaitReasonForIssue(id);
    return updated;
  });

  /**
   * NOT-363: reload a Linear-sourced issue's task text from its linked ticket.
   * Only while `ready` with no active workflow or running worker — a race
   * with admission fails closed with 409. NOT-422 adds the parked exception:
   * a `needs_human` product-scope pause (open `product_scope_decision`, no
   * running session, nothing pending/leased) reloads the same way and keeps
   * the action open for an explicit Resume. Replaces title + description
   * atomically, recompiles the execution contract, and swaps the acceptance
   * criteria for the freshly derived ones; repo, agents, policy fields,
   * auto-merge, queue position, and coordinator-owned fields are preserved.
   * Queue order is untouched (the write never touches queue_entries) — the
   * position is preserved by construction.
   */
  app.post("/api/issues/:id/reload-source", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await reloadIssueSourceFromLinear(id);
    if (!result.ok) return reply.status(result.code).send({ error: result.error });
    // A queued issue keeps its position; re-derive the visible wait reason now
    // that admission may see a different (e.g. healthy) description.
    await refreshQueueWaitReasonForIssue(id);
    return result.issue;
  });

  /**
   * NOT-118: Start = move to front of the admission queue, then admit if a slot is free.
   * No bypass — a busy or not-yet-eligible issue answers `{ state: "queued", ... }` and is
   * the next one admitted, instead of piling up as another "in progress" issue.
   */
  app.post("/api/issues/:id/start", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await startIssueViaQueue(id);
    if (result.state === "error") return reply.status(result.code).send({ error: result.error });
    return result;
  });

  /**
   * NOT-217 Execute now: strict direct admission — bypasses queue order only, never
   * capacity, readiness, blockers, agent health, or the frozen-snapshot guard. Refuses
   * with the reason (and the untouched queue state) instead of degrading into Run next:
   * no enqueue, no move, no reorder on any failure path.
   */
  app.post("/api/issues/:id/execute", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await executeIssueNow(id);
    if (result.state === "error") return reply.status(result.code).send({ error: result.error });
    if (result.state === "admitted") {
      return {
        state: "admitted",
        instance: result.instance,
        workItem: result.workItem,
      } satisfies ExecuteIssueResponse;
    }
    const queued = queueStatusForIssue(id);
    return reply.status(409).send({
      error: result.reason,
      state: "refused",
      reason: result.reason,
      queued: queued != null,
      position: queued?.position ?? null,
      waitReason: queued?.waitReason ?? null,
    } satisfies ExecuteIssueResponse & { error: string });
  });

  /**
   * NOT-358: park an issue that is waiting on a usage-cap window for a
   * human. Cancels the wait without touching the worktree, moves the issue to
   * `needs_human` with one open `policy_escalation` naming the cap and its `until`,
   * and answers the updated issue plus the new action id. A `resume` of that action
   * continues with whichever agents are then set.
   */
  app.post("/api/issues/:id/park", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { parkedBy?: string; reason?: unknown };
    const parkedBy = typeof body.parkedBy === "string" && body.parkedBy.trim() ? body.parkedBy.trim() : "human";
    // NOT-1780: a supplied reason is the operator hold — park any idle issue
    // until an explicit resume, touching nothing else. No reason keeps the
    // NOT-358 usage-cap park exactly as before (including agent swap on the
    // resumed round). A supplied-but-blank reason is a client error, never a
    // silent fall-through to the cap park.
    if (body.reason !== undefined) {
      if (typeof body.reason !== "string" || !body.reason.trim()) {
        return reply.status(400).send({ error: "A nonblank reason is required to park an issue for a human" });
      }
      const result = parkIssueWithReason(id, body.reason, parkedBy);
      if (!result.ok) return reply.status(result.code).send({ error: result.error });
      return result.issue;
    }
    const result = parkCapWait(id, parkedBy);
    if (!result.ok) return reply.status(result.code).send({ error: result.error });
    return { ...getIssue(id)!, humanActionId: result.humanActionId };
  });

  /**
   * NOT-1780: clear the operator hold from the paused area. Only the hold is
   * cleared — the saved step (queue place, pending work, open human actions)
   * is preserved for its own normal progression / Resume. Idempotent.
   */
  app.post("/api/issues/:id/resume-park", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { resumedBy?: string };
    const resumedBy = typeof body.resumedBy === "string" && body.resumedBy.trim() ? body.resumedBy.trim() : "human";
    const result = resumeParkedIssue(id, resumedBy);
    if (!result.ok) return reply.status(result.code).send({ error: result.error });
    return { ...result.issue, clearedReason: result.clearedReason };
  });

  app.post("/api/issues/:id/abort", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { resolvedBy?: string } | undefined;
    const result = await abortIssueAsync(id, body?.resolvedBy?.trim() || "human");
    if (!result.ok) return reply.status(result.code).send({ error: result.error });
    return { issueStatus: result.issueStatus, alreadyClosed: result.alreadyClosed };
  });

  /**
   * NOT-239: intentionally retire a `ready` issue that should never run — the
   * pre-execution counterpart to abort, never an alias for it. Only `ready`
   * with no active workflow may close (anything else answers 409 and keeps
   * Abort workflow as the stop for running work). Atomically transitions to
   * `closed`, removes any queue entry, and appends one human-authored
   * `issue.closed` event. Idempotent: repeating on `done`/`closed` answers
   * 200 with `alreadyClosed: true` and writes nothing.
   */
  app.post("/api/issues/:id/close", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { closedBy?: string } | undefined;
    const result = closeReadyIssue(id, body?.closedBy?.trim() || "human");
    if (!result.ok) return reply.status(result.code).send({ error: result.error });
    return { issueStatus: result.issueStatus, alreadyClosed: result.alreadyClosed };
  });

  /**
   * NOT-365: permanently delete a Dealer-local issue and its Dealer-owned data.
   * Only `ready`/`done`/`closed` with no active workflow, running session,
   * leased/pending work, active authority attempt, or on-disk worktree — anything
   * else answers 409 naming the blocker and changes nothing. A queued `ready`
   * issue loses its live queue row in the same transaction. The linked Linear
   * ticket is never touched: this path makes no Linear or GitHub call.
   *
   * File cleanup runs after the commit and stays inside AGENT_DEALER_HOME;
   * anything it could not (or would not) remove is reported as `residualPaths`
   * on the successful deletion rather than resurrecting the row.
   */
  app.delete("/api/issues/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = deleteDealerIssue(id);
    if (!result.ok) return reply.status(result.code).send({ error: result.error });
    return { deleted: true, issueId: id, removedQueueEntry: result.removedQueueEntry, residualPaths: result.residualPaths };
  });

  app.post("/api/issues/:id/guidance", async (req, reply) => {
    const { id } = req.params as { id: string };
    const issue = getIssue(id);
    if (!issue) return reply.status(404).send({ error: "Not found" });
    const { markdown } = req.body as { markdown: string };
    if (!markdown?.trim()) return reply.status(400).send({ error: "markdown is required" });
    const event = appendWorkflowEvent({ issueId: id, type: "guidance.added", actorType: "human", stage: issue.status, payload: { markdown } });
    return event;
  });
}
