// packages/server/src/coordinator/external-merge.ts
//
// NOT-196: a PR merged outside Dealer leaves no trace in the DB — the issue still sits
// in a pre-merge status with only "Resume development" or "Close" offered, and Close
// parks it at `closed`, on which every dependent waits forever (blockerVerdict releases
// a Dealer-tracked blocker only on dealer `done`, deliberately ignoring Linear's Done).
//
// This module is the bounded read that closes that gap: when a close/abort resolution
// lands, the caller checks the recorded PR or looks up the issue branch on GitHub
// first. MERGED upgrades the close to `done` (landed); anything else — open,
// closed-unmerged, no PR, or unreadable — keeps today's `closed`. An unreadable state
// (gh error, timeout, unresolvable checkout) NEVER guesses `done`: it fails closed to
// `closed` and says so in the event payload.
//
// The check runs outside any DB transaction (async, like finalizeAutoMerge's `gh`
// merge) and is hard-bounded so a hung `gh` cannot stall the HTTP response behind it.

import type { Issue } from "@agent-dealer/shared";
import { developerBranchName } from "./branch-progress.js";
import { readRemote } from "./remote-pr.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveAutoMergeCwd, GH_MERGE_TIMEOUT_MS } from "./auto-merge.js";

const run = promisify(execFile);

/**
 * What the close/abort decision needs to know about the issue's PR.
 *
 * - "merged" → the code landed outside Dealer: finish as `done`.
 * - "open" | "closed-unmerged" → today's `closed`.
 * - "unknown" → `gh` errored, timed out, or no checkout could answer: today's `closed`,
 *   with the event recording that the merge state was unknown. Never `done`.
 * - "no-pr" → the issue has no PR number at all: today's `closed`, no `gh` call.
 */
export type ExternalMergeState = "merged" | "open" | "closed-unmerged" | "unknown" | "no-pr";

/** Raw `gh pr view --json state` values. Anything unrecognized maps to "unknown". */
export function parsePrState(rawState: unknown): Exclude<ExternalMergeState, "no-pr"> {
  if (rawState === "MERGED") return "merged";
  if (rawState === "OPEN") return "open";
  if (rawState === "CLOSED") return "closed-unmerged";
  return "unknown";
}

export type PrStateReader = (opts: { cwd: string; number: number }) => Promise<unknown>;

const realPrStateReader: PrStateReader = async ({ cwd, number }) => {
  const { stdout } = await run("gh", ["pr", "view", String(number), "--json", "state"], {
    cwd,
    encoding: "utf8",
    // Reuses the merge path's bound: a hung `gh` (auth prompt, outage) fails closed
    // to "unknown" instead of holding the operator's close request hostage.
    timeout: GH_MERGE_TIMEOUT_MS,
  });
  return (JSON.parse(stdout) as { state?: unknown }).state;
};

let prStateReader: PrStateReader = realPrStateReader;

/** Test hook — inject a fake so unit tests never shell out to `gh`. */
export function setPrStateReaderForTests(fn: PrStateReader | null): void {
  prStateReader = fn ?? realPrStateReader;
}

export function resetExternalMergeForTests(): void {
  prStateReader = realPrStateReader;
}

/**
 * The pre-read for a close/abort resolution. Pure decision input: never throws — every
 * failure mode (no PR, no checkout, `gh` error/timeout, unparsable state) maps to a
 * non-"merged" state, so the caller can only reach `done` on a confirmed MERGED.
 */
/**
 * NOT-1816 (repair): the recorded-PR read with its failure cause kept.
 * `externalMergeStateForIssue` keeps the state-only contract its existing
 * callers use, but the recheck caller needs the *cause* behind an "unknown"
 * (unresolvable checkout, `gh` error/timeout, unrecognized state) so a
 * failure is surfaced with its reason instead of silently reading as an
 * unmerged PR on every tick.
 */
async function externalMergeStateWithError(issue: {
  prNumber: number | null | undefined;
  repo: string;
}): Promise<{ state: ExternalMergeState; error?: string }> {
  if (issue.prNumber == null) return { state: "no-pr" };
  const resolvedCwd = resolveAutoMergeCwd(issue.repo);
  if (!resolvedCwd.ok) return { state: "unknown", error: resolvedCwd.reason };
  try {
    const raw = await prStateReader({ cwd: resolvedCwd.cwd, number: issue.prNumber });
    const state = parsePrState(raw);
    return state === "unknown"
      ? {
          state,
          error: `gh returned unrecognized PR state ${JSON.stringify(raw) ?? String(raw)} for PR #${issue.prNumber}`,
        }
      : { state };
  } catch (err) {
    return {
      state: "unknown",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function externalMergeStateForIssue(issue: {
  prNumber: number | null | undefined;
  repo: string;
}): Promise<ExternalMergeState> {
  return (await externalMergeStateWithError(issue)).state;
}

export interface ExternalMergeCheck {
  externalMergeState?: ExternalMergeState;
  /** NOT-1816 (repair): why the recorded-PR read is unreadable, when it is. */
  externalMergeError?: string;
  externalMergePrNumber?: number | null;
  discoveredPr?: { repo: string; branch: string; baseBranch: string; prNumber: number; prUrl: string };
}

/** An operator can publish and merge before Dealer records the number. Query PR
 * history, which survives deletion of the head ref, just as startup recovery does. */
export async function checkExternalMerge(issue: Issue): Promise<ExternalMergeCheck> {
  if (issue.prNumber != null) {
    const { state, error } = await externalMergeStateWithError(issue);
    return {
      externalMergePrNumber: issue.prNumber,
      externalMergeState: state,
      ...(error ? { externalMergeError: error } : {}),
    };
  }
  const remote = await readRemote(issue);
  if (remote.kind !== "pr") {
    // NOT-1816 (repair): an unreadable discovery read keeps today's empty
    // result for existing callers, but no longer drops its cause.
    return remote.kind === "unknown" ? { externalMergeError: remote.reason } : {};
  }
  const { pr } = remote;
  const branch = developerBranchName(issue);
  if (
    pr.state !== "MERGED" || pr.headRefName !== branch || pr.baseRefName !== issue.baseBranch ||
    pr.isCrossRepository !== false || !Number.isSafeInteger(pr.number) || pr.number <= 0 ||
    !pr.url || !pr.mergedAt || !(Date.parse(pr.mergedAt) >= Date.parse(issue.createdAt))
  ) return {};
  return {
    externalMergeState: "merged",
    externalMergePrNumber: pr.number,
    discoveredPr: { repo: issue.repo, branch, baseBranch: issue.baseBranch, prNumber: pr.number, prUrl: pr.url },
  };
}

/** Recheck identity after the async read. Persist only with the terminal transition. */
export function matchingDiscovery(issue: Issue, check?: ExternalMergeCheck) {
  const pr = check?.discoveredPr;
  if (!pr || issue.prNumber != null || issue.repo !== pr.repo ||
      developerBranchName(issue) !== pr.branch || issue.baseBranch !== pr.baseBranch ||
      (issue.prUrl && issue.prUrl !== pr.prUrl)) return undefined;
  return { branch: pr.branch, prNumber: pr.prNumber, prUrl: pr.prUrl };
}
