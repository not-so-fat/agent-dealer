// NOT-1739: one landing lane per repository. An operator landing request
// (`POST /api/landings`, `agent-dealer land`) hands any open PR Dealer can
// resolve to the existing per-repository finalize queue: the caller vouches
// for the named head with the standing of an operator approval, Dealer
// answers with a Dealer issue id, and the PR goes through the same queue as
// Dealer's own issues — base sync when stale, required checks on the synced
// head, pinned merge. A landing runs no developer round and no reviewer
// round; a clean base sync carries the vouched approval onto the synced
// head (see auto-merge.ts's lane carry-over), and a conflicting sync holds
// on needs_human naming the files with nothing pushed.
//
// Refusals create no issue and push nothing: a closed/merged PR (409), a
// live head different from `expectedHeadSha` (409 naming both SHAs), or a
// repository Dealer cannot resolve (422).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  BUILTIN_AGENT_CLAUDE_ID,
  BUILTIN_AGENT_CURSOR_ID,
  isTerminalIssueStatus,
  looksLikeLocalRepoPath,
  parseGitHubRepoInput,
} from "@agent-dealer/shared";
import { getDb } from "../db/index.js";
import { createIssue, listIssues, normalizeStoredIssueRepo, transitionIssue } from "../repository/issues.js";
import {
  appendWorkflowEvent,
  startWorkflowInstance,
} from "../repository/workflow-events.js";
import { listHumanActionsForIssue, resolveHumanAction } from "../repository/human-actions.js";
import { AUTO_MERGE_INTENT, finalizeAutoMerge, recordMergeApproval, resolveAutoMergeCwd } from "./auto-merge.js";
import { LANDING_HEAD_REMOTE_NAME } from "./merge-conflict-sync.js";
import { isPureStaleBaseMergeFailureHold } from "./stale-base-merge-hold.js";
import { getWorkflow } from "./workflows/registry.js";
import { DEV_REVIEWER_V1_VERSION } from "./workflows/dev-reviewer-v1.js";

const LANDING_WORKFLOW_VERSION = getWorkflow(DEV_REVIEWER_V1_VERSION).version;

const run = promisify(execFile);

export interface LandingRequestInput {
  repo: string;
  prNumber: number;
  expectedHeadSha: string;
  requestedBy: string;
}

export interface LandingPrView {
  state: string;
  headSha: string;
  headRefName: string;
  baseRefName: string;
  url: string;
  /** NOT-1739 (repair round 2): the PR's head repository, resolved before
   * acceptance. A fork PR's head branch lives in the fork — the landing
   * records this URL durably and the sync fetches/pushes the head branch
   * through it, never through the base repository's origin (where a
   * same-named branch may be unrelated). Absent on test fakes = same-repo. */
  isCrossRepository?: boolean;
  headRepositoryUrl?: string;
  headRepositoryNameWithOwner?: string;
  maintainerCanModify?: boolean;
}

export type LandingPrLookup = (opts: { cwd: string; prNumber: number }) => Promise<LandingPrView | null>;

let landingPrLookupOverride: LandingPrLookup | null = null;

/** Test hook — inject a fake PR read so route/integration tests never shell out to `gh`. */
export function setLandingPrLookupForTests(fn: LandingPrLookup | null): void {
  landingPrLookupOverride = fn;
}

async function productionLandingPrLookup(opts: { cwd: string; prNumber: number }): Promise<LandingPrView | null> {
  const { stdout } = await run(
    "gh",
    [
      "pr",
      "view",
      String(opts.prNumber),
      "--json",
      "headRefOid,state,baseRefName,headRefName,url,headRepository,headRepositoryOwner,isCrossRepository,maintainerCanModify",
    ],
    { cwd: opts.cwd, encoding: "utf8", timeout: 20_000 }
  );
  const parsed = JSON.parse(stdout) as {
    headRefOid?: unknown;
    state?: unknown;
    baseRefName?: unknown;
    headRefName?: unknown;
    url?: unknown;
    headRepository?: unknown;
    headRepositoryOwner?: unknown;
    isCrossRepository?: unknown;
    maintainerCanModify?: unknown;
  };
  if (typeof parsed.headRefOid !== "string" || !parsed.headRefOid || typeof parsed.state !== "string") return null;
  // NOT-1739 (repair round 2): resolve the head repository before the
  // landing is accepted — for a fork PR the branch lives in the fork, and
  // `headRepository`/`isCrossRepository` are the only fields that say so.
  const headRepo =
    parsed.headRepository && typeof parsed.headRepository === "object"
      ? (parsed.headRepository as { nameWithOwner?: unknown; url?: unknown })
      : null;
  return {
    state: parsed.state,
    headSha: parsed.headRefOid,
    headRefName: typeof parsed.headRefName === "string" ? parsed.headRefName : "",
    baseRefName: typeof parsed.baseRefName === "string" && parsed.baseRefName ? parsed.baseRefName : "main",
    url: typeof parsed.url === "string" ? parsed.url : "",
    isCrossRepository: parsed.isCrossRepository === true,
    headRepositoryNameWithOwner:
      typeof headRepo?.nameWithOwner === "string" && headRepo.nameWithOwner ? headRepo.nameWithOwner : undefined,
    headRepositoryUrl:
      typeof headRepo?.url === "string" && headRepo.url ? headRepo.url : undefined,
    maintainerCanModify: parsed.maintainerCanModify === true,
  };
}

/** A landing refusal: HTTP status plus the reason the caller sees verbatim. */
export class LandingRefusal extends Error {
  readonly status: number;
  constructor(status: number, reason: string) {
    super(reason);
    this.name = "LandingRefusal";
    this.status = status;
  }
}

export interface LandingResult {
  issueId: string;
  created: boolean;
}

/** Normalize a caller repo input to the stored issue.repo form, or null when unresolvable as a shape. */
function normalizeLandingRepo(repoRaw: string): string | null {
  const trimmed = repoRaw.trim();
  if (!trimmed) return null;
  if (looksLikeLocalRepoPath(trimmed)) return trimmed;
  try {
    return parseGitHubRepoInput(trimmed).identity;
  } catch {
    return null;
  }
}

/**
 * NOT-1739 (repair round 2): resolve a PR's head repository before the
 * landing is accepted. Same-repository PRs resolve to no head remote
 * (today's origin path). A fork PR resolves to its head repository URL —
 * recorded durably on the landing event and handed to the sync, which
 * fetches/pushes the head branch there instead of origin. A cross-
 * repository PR whose head repository cannot be resolved is refused
 * (409, no issue, nothing pushed) rather than accepted onto a guessed
 * branch in the base repository.
 */
function resolveForkHead(
  pr: LandingPrView,
  storedRepo: string
): { isFork: false; headRemoteUrl: null } | { isFork: true; headRemoteUrl: string } {
  const identityOf = (value: string | undefined): string | null => {
    if (!value) return null;
    try {
      return parseGitHubRepoInput(value).identity.toLowerCase();
    } catch {
      return null;
    }
  };
  const headIdentity =
    identityOf(pr.headRepositoryNameWithOwner ? `github.com/${pr.headRepositoryNameWithOwner}` : undefined) ??
    identityOf(pr.headRepositoryUrl);
  const storedIdentity = identityOf(storedRepo);
  const isFork =
    pr.isCrossRepository === true ||
    (headIdentity !== null && storedIdentity !== null && headIdentity !== storedIdentity);
  if (!isFork) return { isFork: false, headRemoteUrl: null };
  const url =
    pr.headRepositoryUrl?.trim() ||
    (pr.headRepositoryNameWithOwner ? `https://github.com/${pr.headRepositoryNameWithOwner}.git` : "");
  return { isFork: true, headRemoteUrl: url };
}

/**
 * Fetch a fork PR's head branch into the base clone (through the same
 * {@link LANDING_HEAD_REMOTE_NAME} remote the sync uses) so the finalize's
 * ancestry gate can see the head objects. Best-effort: a failed fetch
 * leaves the gate to fail closed at finalize instead of guessing.
 */
async function fetchForkHead(cwd: string, headRemoteUrl: string, branch: string): Promise<void> {
  try {
    let exists = true;
    try {
      await run("git", ["remote", "get-url", LANDING_HEAD_REMOTE_NAME], { cwd, encoding: "utf8", timeout: 20_000 });
    } catch {
      exists = false;
    }
    if (exists) {
      await run("git", ["remote", "set-url", LANDING_HEAD_REMOTE_NAME, headRemoteUrl], {
        cwd,
        encoding: "utf8",
        timeout: 20_000,
      });
    } else {
      await run("git", ["remote", "add", LANDING_HEAD_REMOTE_NAME, headRemoteUrl], {
        cwd,
        encoding: "utf8",
        timeout: 20_000,
      });
    }
    if (branch) {
      await run("git", ["fetch", LANDING_HEAD_REMOTE_NAME, branch], { cwd, encoding: "utf8", timeout: 20_000 });
    }
  } catch {
    // Best-effort — the finalize gate fails closed on unseeable objects.
  }
}

/** The live (non-terminal) Dealer issue already owning this repo+PR, if any. */
function findLiveIssueForPr(storedRepo: string, prNumber: number) {
  for (const issue of listIssues()) {
    if (issue.prNumber !== prNumber) continue;
    if (isTerminalIssueStatus(issue.status)) continue;
    let existingRepo: string;
    try {
      existingRepo = normalizeStoredIssueRepo(issue.repo);
    } catch {
      continue;
    }
    if (existingRepo === storedRepo || existingRepo.toLowerCase() === storedRepo.toLowerCase()) return issue;
  }
  return null;
}

function kickFinalize(issueId: string): void {
  // Fire-and-forget: the route answers at once (the check wait takes minutes
  // in production); the finalize runs inside the existing per-repository
  // queue, so a landing registered behind another finalize on the same repo
  // does no base work until its turn.
  void finalizeAutoMerge(issueId).catch((err) => {
    console.error("[landing] finalize failed", issueId, err);
  });
}

/**
 * Hand one open PR to the landing lane. Throws {@link LandingRefusal} for
 * every refusal (no issue created, nothing pushed in those cases).
 */
export async function requestLanding(input: LandingRequestInput): Promise<LandingResult> {
  const storedRepo = normalizeLandingRepo(input.repo);
  if (!storedRepo) {
    throw new LandingRefusal(422, `Repository "${input.repo}" is not resolvable by Dealer.`);
  }
  const resolved = resolveAutoMergeCwd(storedRepo);
  if (!resolved.ok) {
    throw new LandingRefusal(422, `Repository "${input.repo}" is not resolvable by Dealer: ${resolved.reason}`);
  }

  let pr: LandingPrView | null;
  try {
    pr = landingPrLookupOverride
      ? await landingPrLookupOverride({ cwd: resolved.cwd, prNumber: input.prNumber })
      : await productionLandingPrLookup({ cwd: resolved.cwd, prNumber: input.prNumber });
  } catch (err) {
    throw new LandingRefusal(
      409,
      `PR #${input.prNumber} in ${input.repo} could not be read (${err instanceof Error ? err.message : String(err)}), so nothing was landed.`
    );
  }
  if (!pr) {
    throw new LandingRefusal(409, `PR #${input.prNumber} in ${input.repo} was not found open, so nothing was landed.`);
  }
  if (pr.state.toUpperCase() !== "OPEN") {
    throw new LandingRefusal(
      409,
      `PR #${input.prNumber} in ${input.repo} is ${pr.state.toLowerCase()}, not open, so it cannot land through Dealer.`
    );
  }
  if (pr.headSha !== input.expectedHeadSha) {
    throw new LandingRefusal(
      409,
      `PR #${input.prNumber} live head ${pr.headSha} differs from expectedHeadSha ${input.expectedHeadSha}; nothing was landed.`
    );
  }

  // NOT-1739 (repair round 2): resolve the head repository before
  // accepting. A fork PR's branch lives in the fork — accepting it as a
  // base-repository branch would sync (and push) a same-named base branch
  // or hold after acceptance. Unresolvable fork head = refusal, no issue.
  const fork = resolveForkHead(pr, storedRepo);
  if (fork.isFork && !fork.headRemoteUrl) {
    throw new LandingRefusal(
      409,
      `PR #${input.prNumber} in ${input.repo} is a fork PR whose head repository could not be resolved, so Dealer cannot sync its head branch safely; nothing was landed.`
    );
  }
  const forkPayload = fork.isFork
    ? {
        isCrossRepository: true,
        headRepository: pr.headRepositoryNameWithOwner ?? null,
        headRemoteUrl: fork.headRemoteUrl,
        maintainerCanModify: pr.maintainerCanModify ?? null,
      }
    : {};

  const existing = findLiveIssueForPr(storedRepo, input.prNumber);
  if (existing) {
    // Already Dealer's PR: no second issue. Only a stale-base merge-failure
    // hold re-enters the lane (the effect of retry_merge); every other live
    // state is left exactly as it is.
    if (existing.status === "needs_human") {
      const hold = listHumanActionsForIssue(existing.id).find(
        (a) => a.status === "open" && a.actionType === "policy_escalation" && isPureStaleBaseMergeFailureHold(a)
      );
      if (hold) {
        getDb().transaction(() => {
          resolveHumanAction(hold.id, input.requestedBy, { choice: "retry_merge", note: "" });
          appendWorkflowEvent({
            issueId: existing.id,
            workflowInstanceId: hold.workflowInstanceId,
            type: "human_action.resolved",
            actorType: "human",
            actorRef: input.requestedBy,
            stage: "needs_human",
            round: existing.currentRound,
            payload: {
              actionType: "policy_escalation",
              choice: "retry_merge",
              pendingMerge: true,
              via: "landing",
              prNumber: input.prNumber,
              expectedHeadSha: input.expectedHeadSha,
            },
          });
          appendWorkflowEvent({
            issueId: existing.id,
            workflowInstanceId: hold.workflowInstanceId,
            type: "landing.requested",
            actorType: "human",
            actorRef: input.requestedBy,
            stage: "final_review",
            round: existing.currentRound,
            payload: {
              repo: storedRepo,
              prNumber: input.prNumber,
              expectedHeadSha: input.expectedHeadSha,
              requestedBy: input.requestedBy,
              created: false,
              ...forkPayload,
            },
          });
          transitionIssue(existing.id, "final_review", {
            currentOwner: "system",
            currentIntent: AUTO_MERGE_INTENT,
            headSha: input.expectedHeadSha,
          });
        })();
        if (fork.isFork) await fetchForkHead(resolved.cwd, fork.headRemoteUrl, pr!.headRefName);
        kickFinalize(existing.id);
      }
    }
    return { issueId: existing.id, created: false };
  }

  const issue = createIssue({
    title: `Land PR #${input.prNumber}`,
    description:
      `Landing request for ${storedRepo} PR #${input.prNumber} at head ${input.expectedHeadSha} ` +
      `requested by ${input.requestedBy}. Dealer lands it through the per-repository merge lane: ` +
      `base sync when stale, required checks on the synced head, pinned merge.`,
    acceptanceCriteria: "The vouched PR head lands through Dealer's per-repository merge lane.",
    repo: storedRepo,
    baseBranch: pr.baseRefName || "main",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
    autoMerge: true,
  });

  // Park directly at the auto-merge merge park with the vouched head as the
  // recorded approval — no workflow work items are ever enqueued for a
  // landing (no developer round, no reviewer round). The ready → developing
  // → reviewing → final_review walk only satisfies the transition table; no
  // stage ever runs work.
  getDb().transaction(() => {
    const instance = startWorkflowInstance(issue.id, LANDING_WORKFLOW_VERSION);
    appendWorkflowEvent({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      type: "workflow.started",
      actorType: "system",
      actorRef: input.requestedBy,
      stage: "ready",
      round: 1,
    });
    transitionIssue(issue.id, "developing", {
      currentOwner: "system",
      currentIntent: AUTO_MERGE_INTENT,
      branch: pr!.headRefName || null,
      headSha: input.expectedHeadSha,
      prNumber: input.prNumber,
      prUrl: pr!.url || null,
    });
    transitionIssue(issue.id, "reviewing", {
      currentOwner: "system",
      currentIntent: AUTO_MERGE_INTENT,
      headSha: input.expectedHeadSha,
    });
    transitionIssue(issue.id, "final_review", {
      currentOwner: "system",
      currentIntent: AUTO_MERGE_INTENT,
      headSha: input.expectedHeadSha,
    });
    recordMergeApproval({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      headSha: input.expectedHeadSha,
      source: "land",
      stage: "final_review",
      round: 1,
      actorType: "human",
      actorRef: input.requestedBy,
    });
    appendWorkflowEvent({
      issueId: issue.id,
      workflowInstanceId: instance.id,
      type: "landing.requested",
      actorType: "human",
      actorRef: input.requestedBy,
      stage: "final_review",
      round: 1,
      payload: {
        repo: storedRepo,
        prNumber: input.prNumber,
        expectedHeadSha: input.expectedHeadSha,
        requestedBy: input.requestedBy,
        created: true,
        ...forkPayload,
      },
    });
  })();

  if (fork.isFork) await fetchForkHead(resolved.cwd, fork.headRemoteUrl, pr!.headRefName);
  kickFinalize(issue.id);
  return { issueId: issue.id, created: true };
}
