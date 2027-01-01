// packages/server/src/coordinator/checks-rerun.ts
//
// NOT-1845: an interrupted check (cancelled/timed_out) is rerun once instead
// of spending a code-repair round. The rerun is requested on the same head —
// GitHub re-executes the run unchanged — so neither ci_attempts nor a
// developer round is spent proving anything about it. A run cancelled again
// on the same head holds for a human as CI infrastructure.
//
// The "already rerun" marker rides the existing `checks_evidence` artifact:
// the rerunning caller writes `ciRerunRequested: { headSha, runIds,
// requestedAt, runAttempts }` into the artifact it persists for that
// observation, and the next interrupted observation for the same head+run
// scans the issue's evidence artifacts for it. Scanning (not just the latest
// row) matters: a slow rerun outliving one poll window writes a later
// timeout artifact over the marker's row. No new table, counter, or payload
// field — and the marker is only written after `gh run rerun` succeeded, so
// a failed rerun attempt never consumes the one rerun. With several
// interrupted runs, each run's marker is written immediately after its own
// rerun succeeds, before the next run is requested — a partial multi-run
// rerun (a later rerun failing, or the process stopping between calls)
// never leaves a successful rerun unmarked for recovery to rerun again.
//
// NOT-1845 repair (round 3): two ways the marker used to misread reality.
// (1) GitHub can keep reporting the ORIGINAL cancelled attempt for a few
// seconds after `gh run rerun` returns, before the new attempt registers in
// the rollup — the post-sync path re-polls immediately, so that stale report
// is likely there. Treating "marker exists" as proof of a second
// cancellation held the rerun before it had even started. The marker now
// records the attempt observed at rerun time plus when the rerun was
// requested, and a hold requires evidence the new observation belongs to a
// NEWER attempt (higher attempt number, or an attempt that ended after the
// rerun was requested). A stale observation instead waits for the rerun to
// appear. (2) Rerun targets came from the capped diagnostic failed-checks
// list, so a run whose interrupted checks all fell past the cap was never
// rerun — and any overlap with the marker then held it. Targets now come
// from the evidence's full-rollup `interruptedRuns`, and the decision is
// per run: unmarked runs are rerun even when a marked run is also present.
//
// NOT-1902: the same once-per-head/run rerun now also covers genuine
// failures the GitHub adapter confirmed are reproduced identically on the
// exact base tip (`baseComparison` in the evidence). Those runs are
// rerunnable exactly like interrupted ones — the marker, the newer-attempt
// evidence, and the infrastructure hold are shared — and a mixed rollup
// (some failures inherited, some PR-only) is NOT rerunnable-only: it keeps
// the repair path for the PR-only failures.
import {
  classifyChecksFailure,
  extractActionsRunAttempt,
  isInterruptedCheckConclusion,
  type ChecksBaseComparison,
  type ChecksFailureEvidence,
  type FailedCheckInfo,
  type InterruptedRunSummary,
} from "../adapters/github.js";
import { createIssueArtifact } from "../repository/artifacts.js";
import { listArtifactsForIssueByKind } from "../repository/artifacts-for-issue.js";

export const CHECKS_EVIDENCE_ARTIFACT_KIND = "checks_evidence";

/** The attempt a failed check belongs to: its recorded attempt, else the one its URL carries. */
function runAttemptOf(check: FailedCheckInfo): number | undefined {
  return check.runAttempt ?? extractActionsRunAttempt(check.detailsUrl);
}

/**
 * Every interrupted Actions run in this evidence, in first-seen order, with
 * the attempt/timestamp evidence the rerun decision needs. Real evidence
 * carries the full-rollup `interruptedRuns` (uncapped); hand-built fakes
 * without it derive the same summaries from the failed checks.
 */
export function interruptedRunSummaries(evidence: ChecksFailureEvidence): InterruptedRunSummary[] {
  if (evidence.interruptedRuns && evidence.interruptedRuns.length > 0) {
    return evidence.interruptedRuns.filter((run) => typeof run.runId === "string" && run.runId.length > 0);
  }
  const summaries: InterruptedRunSummary[] = [];
  const byRunId = new Map<string, InterruptedRunSummary>();
  for (const check of evidence.failedChecks) {
    if (!check.runId || !isInterruptedCheckConclusion(check.conclusion)) continue;
    const attempt = runAttemptOf(check);
    const existing = byRunId.get(check.runId);
    if (!existing) {
      const summary: InterruptedRunSummary = {
        runId: check.runId,
        ...(attempt != null ? { attempt } : {}),
        ...(check.completedAt ? { completedAt: check.completedAt } : {}),
      };
      byRunId.set(check.runId, summary);
      summaries.push(summary);
      continue;
    }
    if (attempt != null) existing.attempt = Math.max(existing.attempt ?? 0, attempt);
    if (check.completedAt && (!existing.completedAt || Date.parse(check.completedAt) > Date.parse(existing.completedAt))) {
      existing.completedAt = check.completedAt;
    }
  }
  return summaries;
}

/** Distinct interrupted Actions run ids in this evidence, in first-seen order — the rerun targets. */
export function interruptedRunIds(evidence: ChecksFailureEvidence): string[] {
  return interruptedRunSummaries(evidence).map((run) => run.runId);
}

/** True when every failed check was cancelled/timed out — CI never judged this head. */
export function isInterruptedOnlyEvidence(
  evidence: ChecksFailureEvidence | null | undefined
): evidence is ChecksFailureEvidence {
  if (!evidence) return false;
  const kind = evidence.failureKind ?? classifyChecksFailure(evidence.failedChecks);
  return kind === "interrupted";
}

/**
 * NOT-1902: true when this failed check is one the base tip reproduces
 * identically, per the evidence's `baseComparison`. A matched entry with a
 * recorded PR run id must agree on it; a name-only match (hand-built fakes
 * without a run id) matches on the check name.
 */
export function isBaseMatchedCheck(
  evidence: ChecksFailureEvidence,
  check: Pick<FailedCheckInfo, "name" | "runId">
): boolean {
  const matched = evidence.baseComparison?.matchedChecks ?? [];
  return matched.some(
    (m) => m.name === check.name && (m.prRunId == null || check.runId == null || m.prRunId === check.runId)
  );
}

/**
 * NOT-1902: every Actions run in this evidence that may be rerun on the PR
 * head — interrupted runs (NOT-1845, from the full rollup) plus PR runs
 * whose genuine failures are confirmed base matches — in first-seen order,
 * deduped by run id, with the attempt/timestamp evidence the rerun
 * decision needs. Clones summaries so merging never mutates the evidence.
 * Repair round 3: base-matched targets union the evidence's full-rollup
 * `baseMatchedRuns` and `baseComparison.matchedChecks` with the capped
 * `failedChecks` derivation, so a matched run past the diagnostic cap is
 * still dispatched.
 */
export function rerunnableRunSummaries(evidence: ChecksFailureEvidence): InterruptedRunSummary[] {
  const summaries: InterruptedRunSummary[] = interruptedRunSummaries(evidence).map((run) => ({ ...run }));
  const byRunId = new Map<string, InterruptedRunSummary>(summaries.map((run) => [run.runId, run]));
  const addRun = (runId: string, attempt?: number, completedAt?: string): void => {
    const existing = byRunId.get(runId);
    if (!existing) {
      const summary: InterruptedRunSummary = {
        runId,
        ...(attempt != null ? { attempt } : {}),
        ...(completedAt ? { completedAt } : {}),
      };
      byRunId.set(runId, summary);
      summaries.push(summary);
      return;
    }
    if (attempt != null) existing.attempt = Math.max(existing.attempt ?? 0, attempt);
    if (completedAt && (!existing.completedAt || Date.parse(completedAt) > Date.parse(existing.completedAt))) {
      existing.completedAt = completedAt;
    }
  };
  // NOT-1902 repair round 3: matched runs past the ten-check diagnostic cap
  // never appear in `failedChecks`. Real evidence carries them in
  // `baseMatchedRuns` (full rollup, with attempt/completion); hand-built
  // fakes may carry only `baseComparison.matchedChecks` (also full rollup).
  // Union all three sources so no matched run is missed.
  for (const run of evidence.baseMatchedRuns ?? []) {
    if (typeof run.runId === "string" && run.runId.length > 0) addRun(run.runId, run.attempt, run.completedAt);
  }
  for (const matched of evidence.baseComparison?.matchedChecks ?? []) {
    if (matched.prRunId) addRun(matched.prRunId);
  }
  for (const check of evidence.failedChecks) {
    if (!check.runId || isInterruptedCheckConclusion(check.conclusion)) continue;
    if (!isBaseMatchedCheck(evidence, check)) continue;
    addRun(check.runId, runAttemptOf(check), check.completedAt);
  }
  return summaries;
}

/** Distinct rerunnable Actions run ids in this evidence (interrupted + base-matched), in first-seen order. */
export function rerunnableRunIds(evidence: ChecksFailureEvidence): string[] {
  return rerunnableRunSummaries(evidence).map((run) => run.runId);
}

/**
 * NOT-1902: true when every failure in this evidence is rerunnable — either
 * interrupted-only (NOT-1845) or every genuine failure confirmed reproduced
 * on the base tip (`baseComparison.status === "all_matched"`, which the
 * adapter computes over the FULL rollup, not the capped diagnostic slice).
 * A mixed rollup returns false: its PR-only failures keep the repair path.
 */
export function isRerunnableOnlyEvidence(
  evidence: ChecksFailureEvidence | null | undefined
): evidence is ChecksFailureEvidence {
  if (!evidence) return false;
  const comparison = evidence.baseComparison;
  if (isInterruptedOnlyEvidence(evidence)) return true;
  return comparison?.status === "all_matched";
}

/** NOT-1902: the base comparison carried by this evidence, when it has confirmed matches. */
export function baseComparisonOf(
  evidence: ChecksFailureEvidence | null | undefined
): ChecksBaseComparison | undefined {
  const comparison = evidence?.baseComparison;
  return comparison && comparison.matchedChecks.length > 0 ? comparison : undefined;
}

export interface CiRerunMarker {
  headSha: string;
  runIds: string[];
  /** When the rerun was requested (ISO). Absent on markers written before NOT-1845 round 3. */
  requestedAt?: string;
  /** The attempt each run was cancelled on when the rerun was requested, when known. */
  runAttempts: Record<string, number>;
}

/**
 * Every rerun marker recorded for this head, scanning all `checks_evidence`
 * artifacts newest-first. A later artifact without a marker (a poll-timeout
 * write while a slow rerun is still running) must not hide a marker — the
 * rerun was still requested exactly once.
 */
export function collectCiRerunMarkers(issueId: string, headSha: string): CiRerunMarker[] {
  const markers: CiRerunMarker[] = [];
  for (const artifact of listArtifactsForIssueByKind(issueId, CHECKS_EVIDENCE_ARTIFACT_KIND)) {
    if (!artifact.contentJson) continue;
    let marker: { headSha?: unknown; runIds?: unknown; requestedAt?: unknown; runAttempts?: unknown } | undefined;
    try {
      marker = (JSON.parse(artifact.contentJson) as { ciRerunRequested?: typeof marker }).ciRerunRequested;
    } catch {
      continue;
    }
    if (!marker || marker.headSha !== headSha || !Array.isArray(marker.runIds)) continue;
    const runIds = marker.runIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    if (runIds.length === 0) continue;
    const runAttempts: Record<string, number> = {};
    if (marker.runAttempts && typeof marker.runAttempts === "object") {
      for (const [runId, attempt] of Object.entries(marker.runAttempts as Record<string, unknown>)) {
        if (typeof attempt === "number" && Number.isFinite(attempt)) runAttempts[runId] = attempt;
      }
    }
    markers.push({
      headSha,
      runIds,
      ...(typeof marker.requestedAt === "string" && marker.requestedAt ? { requestedAt: marker.requestedAt } : {}),
      runAttempts,
    });
  }
  return markers;
}

/**
 * The durable rerun marker for this head+run set (newest-first, first marker
 * overlapping the run set). Retained for callers that only need presence;
 * the rerun decision itself is {@link classifyInterruptedRerun}.
 */
export function findCiRerunMarker(
  issueId: string,
  headSha: string,
  runIds: readonly string[]
): CiRerunMarker | null {
  if (runIds.length === 0) return null;
  for (const marker of collectCiRerunMarkers(issueId, headSha)) {
    if (runIds.some((runId) => marker.runIds.includes(runId))) return marker;
  }
  return null;
}

/** True when any marker covers this head+run set — kept for presence checks; routing uses the classifier. */
export function ciRerunAlreadyRequested(
  issueId: string,
  headSha: string,
  runIds: readonly string[]
): boolean {
  return findCiRerunMarker(issueId, headSha, runIds) !== null;
}

/**
 * The `ciRerunRequested` payload to persist for a rerun just requested:
 * the head/run set, when it was requested, and the attempt each run was
 * cancelled on — the evidence a later observation is judged against.
 */
export function ciRerunMarkerPayload(
  headSha: string,
  runIds: readonly string[],
  evidence?: ChecksFailureEvidence | null
): { headSha: string; runIds: string[]; requestedAt: string; runAttempts: Record<string, number> } {
  const runAttempts: Record<string, number> = {};
  if (evidence) {
    // NOT-1902: base-matched genuine runs carry their attempt the same way
    // interrupted runs do, so a stale pre-rerun report of either waits
    // instead of holding.
    for (const run of rerunnableRunSummaries(evidence)) {
      if (runIds.includes(run.runId) && run.attempt != null) runAttempts[run.runId] = run.attempt;
    }
  }
  return { headSha, runIds: [...runIds], requestedAt: new Date().toISOString(), runAttempts };
}

/** What an interrupted-only observation should do next, per run. */
export type InterruptedRerunDecision =
  /** At least one run was never rerun on this head — rerun exactly these runs. */
  | { action: "rerun"; runIds: string[] }
  /**
   * Every run was rerun once, but this observation still belongs to the
   * pre-rerun attempt (GitHub has not reported the rerun yet) — wait for the
   * rerun to appear instead of holding. Bounded by the caller's wait ceiling.
   */
  | { action: "wait_for_rerun"; runIds: string[] }
  /**
   * Every run was rerun once and this observation proves the rerun itself
   * was cancelled/timed out (a newer attempt) — hold as CI infrastructure.
   * `alreadyRerun` is false only for the no-run-id case, which cannot rerun.
   */
  | { action: "hold"; alreadyRerun: boolean };

/**
 * NOT-1845 repair: classify an interrupted-only observation against the
 * durable rerun markers for this head. The decision is per run:
 *
 * - a run with no marker is rerun (even if another run was already rerun —
 *   overlap no longer holds the whole observation);
 * - a marked run holds only when this observation carries evidence of a
 *   NEWER attempt than the one that was cancelled when the rerun was
 *   requested — a higher attempt number, or an attempt that ended after the
 *   rerun was requested. The same attempt (or one ending before the request)
 *   is the stale pre-rerun report and waits;
 * - a legacy marker without attempt/request-time evidence (written before
 *   this repair) keeps the old behaviour — any later cancelled observation
 *   of its run is treated as the rerun's own cancellation.
 */
export function classifyInterruptedRerun(
  issueId: string,
  headSha: string,
  evidence: ChecksFailureEvidence
): InterruptedRerunDecision {
  return classifyRerunSummaries(issueId, headSha, interruptedRunSummaries(evidence));
}

/**
 * NOT-1902: classify a rerunnable observation (interrupted and/or
 * base-matched failures) against the durable rerun markers for this head.
 * Identical per-run semantics to {@link classifyInterruptedRerun}: unmarked
 * runs rerun, a still-stale pre-rerun attempt waits, and only a NEWER
 * attempt's own failure holds as CI infrastructure.
 */
export function classifyCiRerun(
  issueId: string,
  headSha: string,
  evidence: ChecksFailureEvidence
): InterruptedRerunDecision {
  return classifyRerunSummaries(issueId, headSha, rerunnableRunSummaries(evidence));
}

/** Shared per-run rerun decision over an explicit run-summary set. */
function classifyRerunSummaries(
  issueId: string,
  headSha: string,
  summaries: InterruptedRunSummary[]
): InterruptedRerunDecision {
  const runIds = summaries.map((run) => run.runId);
  if (runIds.length === 0) return { action: "hold", alreadyRerun: false };

  const markers = collectCiRerunMarkers(issueId, headSha);
  const markedRunIds = new Set<string>();
  const attemptByRunId = new Map<string, number>();
  const requestedAtByRunId = new Map<string, string>();
  for (const marker of markers) {
    for (const runId of marker.runIds) {
      markedRunIds.add(runId);
      if (!attemptByRunId.has(runId) && marker.runAttempts[runId] != null) {
        attemptByRunId.set(runId, marker.runAttempts[runId]);
      }
      if (!requestedAtByRunId.has(runId) && marker.requestedAt) {
        requestedAtByRunId.set(runId, marker.requestedAt);
      }
    }
  }

  const unmarked = runIds.filter((runId) => !markedRunIds.has(runId));
  if (unmarked.length > 0) return { action: "rerun", runIds: unmarked };

  const summaryByRunId = new Map(summaries.map((run) => [run.runId, run]));
  const everyRunShowsNewerAttempt = runIds.every((runId) => {
    const markedAttempt = attemptByRunId.get(runId);
    const requestedAt = requestedAtByRunId.get(runId);
    // Legacy marker (pre-repair): no attempt/request-time evidence was
    // recorded, so this observation cannot be recognised as stale — keep
    // the previous any-later-cancellation-holds behaviour for it.
    if (markedAttempt == null && !requestedAt) return true;
    const current = summaryByRunId.get(runId);
    if (current?.attempt != null && markedAttempt != null && current.attempt > markedAttempt) return true;
    if (
      current?.completedAt &&
      requestedAt &&
      Date.parse(current.completedAt) > Date.parse(requestedAt)
    ) {
      return true;
    }
    return false;
  });
  return everyRunShowsNewerAttempt
    ? { action: "hold", alreadyRerun: true }
    : { action: "wait_for_rerun", runIds };
}

/**
 * Persist the rerun marker for a head/run set whose `gh run rerun` calls
 * succeeded. Callers rerunning several runs call this after EACH successful
 * run (with the runs succeeded so far), before requesting the next one, so
 * a partial multi-run rerun never leaves a succeeded rerun unmarked.
 * Callers that already write a `checks_evidence` artifact for the
 * observation fold {@link ciRerunMarkerPayload} into that row instead (see
 * developer-effect); this standalone write serves the merge-conflict sync,
 * which writes none.
 */
export function recordCiRerunMarker(opts: {
  issueId: string;
  workerSessionId?: string | null;
  headSha: string;
  prNumber?: number;
  runIds: string[];
  failedChecks: ChecksFailureEvidence["failedChecks"];
  evidence?: ChecksFailureEvidence | null;
}): void {
  createIssueArtifact({
    issueId: opts.issueId,
    workerSessionId: opts.workerSessionId ?? null,
    kind: CHECKS_EVIDENCE_ARTIFACT_KIND,
    author: "system",
    content: {
      // NOT-1902: a base-matched genuine failure is a failure snapshot, not
      // an interrupted one — only cancelled/timed_out conclusions read so.
      snapshot: opts.failedChecks.every((c) => isInterruptedCheckConclusion(c.conclusion)) ? "interrupted" : "failure",
      headSha: opts.headSha,
      ...(opts.prNumber != null ? { prNumber: opts.prNumber } : {}),
      failedChecks: opts.failedChecks,
      ciInterrupted: {
        conclusions: [...new Set(opts.failedChecks.map((c) => c.conclusion))],
        runIds: opts.runIds,
      },
      // NOT-1902: the base evidence behind a base-matched rerun rides the
      // same artifact as its marker (both SHAs, run IDs, match reasons).
      ...(opts.evidence?.baseComparison ? { baseComparison: opts.evidence.baseComparison } : {}),
      ciRerunRequested: ciRerunMarkerPayload(opts.headSha, opts.runIds, opts.evidence),
    },
  });
}

/**
 * NOT-1845: the hold reason for an interrupted check that cannot be rerun
 * (again) — names CI infrastructure (never a code failure), the head, and
 * the interrupted run's link when GitHub reported one.
 *
 * NOT-1902: when the evidence carries a confirmed base match, the hold
 * instead names the inherited failure — both SHAs, both run IDs, and the
 * match reason — because the base tip itself fails identically and another
 * same-head rerun or repair round cannot change that.
 */
export function ciInfrastructureHoldReason(opts: {
  headSha: string;
  prNumber?: number;
  failedChecks: ChecksFailureEvidence["failedChecks"];
  alreadyRerun?: boolean;
  rerunError?: string;
  baseComparison?: ChecksBaseComparison;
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
  const inherited = opts.baseComparison?.matchedChecks?.[0];
  const inheritedLead = inherited
    ? opts.alreadyRerun
      ? `CI infrastructure: the failure on ${scope} was rerun once on the same head and failed again with the same evidence, and that evidence is reproduced identically on base ${inherited.baseSha} (${inherited.reason}), so it holds here instead of spending a repair round on a failure the base already has.`
      : opts.rerunError
        ? `CI infrastructure: the failure on ${scope} is reproduced identically on base ${inherited.baseSha} (${inherited.reason}) and its rerun could not be requested (${opts.rerunError}), so it holds here instead of spending a repair round on a failure the base already has.`
        : `CI infrastructure: the failure on ${scope} is reproduced identically on base ${inherited.baseSha} (${inherited.reason}) and cannot be rerun, so it holds here instead of spending a repair round on a failure the base already has.`
    : undefined;
  const lead =
    inheritedLead ??
    (opts.alreadyRerun
      ? `CI infrastructure: the interrupted check (${conclusions}) on ${scope} was rerun once and cancelled/timed out again on the same head, so it holds here instead of spending a repair round on code CI never judged.`
      : opts.rerunError
        ? `CI infrastructure: the interrupted check (${conclusions}) on ${scope} could not be rerun (${opts.rerunError}), so it holds here instead of spending a repair round on code CI never judged.`
        : `CI infrastructure: the interrupted check (${conclusions}) on ${scope} cannot be rerun, so it holds here instead of spending a repair round on code CI never judged.`);
  return links.length > 0 ? `${lead} Run: ${links.join(", ")}` : lead;
}
