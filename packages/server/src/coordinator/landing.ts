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
import { createIssue, getIssue, listIssues, normalizeStoredIssueRepo, transitionIssue } from "../repository/issues.js";
import {
  appendWorkflowEvent,
  getActiveWorkflowInstance,
  startWorkflowInstance,
} from "../repository/workflow-events.js";
import { listHumanActionsForIssue, resolveHumanAction } from "../repository/human-actions.js";
import { AUTO_MERGE_INTENT, finalizeAutoMerge, recordMergeApproval, resolveAutoMergeCwd } from "./auto-merge.js";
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
    ["pr", "view", String(opts.prNumber), "--json", "headRefOid,state,baseRefName,headRefName,url"],
    { cwd: opts.cwd, encoding: "utf8", timeout: 20_000 }
  );
  const parsed = JSON.parse(stdout) as {
    headRefOid?: unknown;
    state?: unknown;
    baseRefName?: unknown;
    headRefName?: unknown;
    url?: unknown;
  };
  if (typeof parsed.headRefOid !== "string" || !parsed.headRefOid || typeof parsed.state !== "string") return null;
  return {
    state: parsed.state,
    headSha: parsed.headRefOid,
    headRefName: typeof parsed.headRefName === "string" ? parsed.headRefName : "",
    baseRefName: typeof parsed.baseRefName === "string" && parsed.baseRefName ? parsed.baseRefName : "main",
    url: typeof parsed.url === "string" ? parsed.url : "",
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
            },
          });
          transitionIssue(existing.id, "final_review", {
            currentOwner: "system",
            currentIntent: AUTO_MERGE_INTENT,
            headSha: input.expectedHeadSha,
          });
        })();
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
      },
    });
  })();

  kickFinalize(issue.id);
  return { issueId: issue.id, created: true };
}

/** Re-export for callers that only need the parked issue read. */
export { getIssue, getActiveWorkflowInstance };
