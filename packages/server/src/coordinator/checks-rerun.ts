// packages/server/src/coordinator/checks-rerun.ts
//
// NOT-1845: an interrupted check (cancelled/timed_out) is rerun once instead
// of spending a code-repair round. The rerun is requested on the same head —
// GitHub re-executes the run unchanged — so neither ci_attempts nor a
// developer round is spent proving anything about it. A run cancelled again
// on the same head holds for a human as CI infrastructure.
//
// The "already rerun" marker rides the existing `checks_evidence` artifact:
// the rerunning caller writes `ciRerunRequested: { headSha, runIds }` into
// the artifact it persists for that observation, and the next interrupted
// observation for the same head+run scans the issue's evidence artifacts for
// it. Scanning (not just the latest row) matters: a slow rerun outliving one
// poll window writes a later timeout artifact over the marker's row. No new
// table, counter, or payload field — and the marker is only written after
// `gh run rerun` succeeded, so a failed rerun attempt never consumes the one
// rerun.
import { classifyChecksFailure, type ChecksFailureEvidence } from "../adapters/github.js";
import { createIssueArtifact } from "../repository/artifacts.js";
import { listArtifactsForIssueByKind } from "../repository/artifacts-for-issue.js";

export const CHECKS_EVIDENCE_ARTIFACT_KIND = "checks_evidence";

/** Distinct Actions run ids from interrupted failed checks, in first-seen order. */
export function interruptedRunIds(evidence: ChecksFailureEvidence): string[] {
  const seen = new Set<string>();
  const runIds: string[] = [];
  for (const check of evidence.failedChecks) {
    if (check.runId && !seen.has(check.runId)) {
      seen.add(check.runId);
      runIds.push(check.runId);
    }
  }
  return runIds;
}

/** True when every failed check was cancelled/timed out — CI never judged this head. */
export function isInterruptedOnlyEvidence(
  evidence: ChecksFailureEvidence | null | undefined
): evidence is ChecksFailureEvidence {
  if (!evidence) return false;
  const kind = evidence.failureKind ?? classifyChecksFailure(evidence.failedChecks);
  return kind === "interrupted";
}

export interface CiRerunMarker {
  headSha: string;
  runIds: string[];
}

/**
 * The durable rerun marker for this head+run set, scanning every
 * `checks_evidence` artifact newest-first. A later artifact without a marker
 * (a poll-timeout write while a slow rerun is still running) must not hide
 * the marker — the rerun was still requested exactly once.
 */
export function findCiRerunMarker(
  issueId: string,
  headSha: string,
  runIds: readonly string[]
): CiRerunMarker | null {
  if (runIds.length === 0) return null;
  for (const artifact of listArtifactsForIssueByKind(issueId, CHECKS_EVIDENCE_ARTIFACT_KIND)) {
    if (!artifact.contentJson) continue;
    let marker: { headSha?: unknown; runIds?: unknown } | undefined;
    try {
      marker = (JSON.parse(artifact.contentJson) as { ciRerunRequested?: typeof marker }).ciRerunRequested;
    } catch {
      continue;
    }
    if (!marker || marker.headSha !== headSha || !Array.isArray(marker.runIds)) continue;
    const markedRunIds = marker.runIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    if (runIds.some((runId) => markedRunIds.includes(runId))) {
      return { headSha, runIds: markedRunIds };
    }
  }
  return null;
}

/** True when this head's run(s) were already rerun once — a second cancellation holds instead of looping. */
export function ciRerunAlreadyRequested(
  issueId: string,
  headSha: string,
  runIds: readonly string[]
): boolean {
  return findCiRerunMarker(issueId, headSha, runIds) !== null;
}

/**
 * Persist the rerun marker for a head/run set whose `gh run rerun` calls all
 * succeeded. Callers that already write a `checks_evidence` artifact for the
 * observation fold the marker into that row instead (see developer-effect);
 * this standalone write serves the merge-conflict sync, which writes none.
 */
export function recordCiRerunMarker(opts: {
  issueId: string;
  workerSessionId?: string | null;
  headSha: string;
  prNumber?: number;
  runIds: string[];
  failedChecks: ChecksFailureEvidence["failedChecks"];
}): void {
  createIssueArtifact({
    issueId: opts.issueId,
    workerSessionId: opts.workerSessionId ?? null,
    kind: CHECKS_EVIDENCE_ARTIFACT_KIND,
    author: "system",
    content: {
      snapshot: "interrupted",
      headSha: opts.headSha,
      ...(opts.prNumber != null ? { prNumber: opts.prNumber } : {}),
      failedChecks: opts.failedChecks,
      ciInterrupted: {
        conclusions: [...new Set(opts.failedChecks.map((c) => c.conclusion))],
        runIds: opts.runIds,
      },
      ciRerunRequested: { headSha: opts.headSha, runIds: opts.runIds },
    },
  });
}

/**
 * NOT-1845: the hold reason for an interrupted check that cannot be rerun
 * (again) — names CI infrastructure (never a code failure), the head, and
 * the interrupted run's link when GitHub reported one.
 */
export function ciInfrastructureHoldReason(opts: {
  headSha: string;
  prNumber?: number;
  failedChecks: ChecksFailureEvidence["failedChecks"];
  alreadyRerun?: boolean;
  rerunError?: string;
}): string {
  const conclusions = [...new Set(opts.failedChecks.map((c) => c.conclusion))].join(", ");
  const links = [
    ...new Set(
      opts.failedChecks
        .map((c) => c.detailsUrl)
        .filter((url): url is string => typeof url === "string" && url.length > 0)
    ),
  ];
  const scope = opts.prNumber != null ? `PR #${opts.prNumber} @ ${opts.headSha}` : `head ${opts.headSha}`;
  const lead = opts.alreadyRerun
    ? `CI infrastructure: the interrupted check (${conclusions}) on ${scope} was rerun once and cancelled/timed out again on the same head, so it holds here instead of spending a repair round on code CI never judged.`
    : opts.rerunError
      ? `CI infrastructure: the interrupted check (${conclusions}) on ${scope} could not be rerun (${opts.rerunError}), so it holds here instead of spending a repair round on code CI never judged.`
      : `CI infrastructure: the interrupted check (${conclusions}) on ${scope} cannot be rerun, so it holds here instead of spending a repair round on code CI never judged.`;
  return links.length > 0 ? `${lead} Run: ${links.join(", ")}` : lead;
}
