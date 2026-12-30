import { sessionReport } from "../runners/session-report.js";
import { z } from "zod";
import {
  REVIEW_READ_CHUNK_LINES,
  uncoveredRanges,
  type RequiredCoverageFile,
} from "./checkout-coverage.js";

/**
 * NOT-1779: the coordinator-computed coverage expectation for the pinned
 * change — every non-exempt changed text file at the pinned head with its
 * head line count (see `requiredCoverageFiles`). Supplied by the
 * production reviewer path so approval is validated against the change
 * itself, never against the reviewer's self-report alone.
 */
export interface ExpectedCoverage {
  baseSha: string;
  headSha: string;
  files: readonly RequiredCoverageFile[];
}

/** Coverage is mandatory when the pinned change exceeds one bounded read. */
export function coverageRequired(expected: ExpectedCoverage): boolean {
  return (
    expected.files.some((f) => f.unreadable === true) ||
    expected.files.reduce((n, f) => n + f.headLines, 0) > REVIEW_READ_CHUNK_LINES
  );
}

export const ReviewerVerdict = z.enum(["approved", "changes_requested", "escalated"]);
export type ReviewerVerdict = z.infer<typeof ReviewerVerdict>;

export const ReviewerFinding = z.object({
  fingerprint: z.string(),
  severity: z.enum(["blocking", "non_blocking"]),
  title: z.string(),
  rationale: z.string(),
  file: z.string().optional(),
  line: z.number().int().optional(),
});
export type ReviewerFinding = z.infer<typeof ReviewerFinding>;

/**
 * NOT-1779: the reviewer's bounded-read coverage ledger for the pinned
 * base/head. Optional on the wire for backwards compatibility (legacy
 * verdicts omit it), but approval is gated on it whenever the coordinator
 * supplies the expected coverage for the pinned change (see
 * `coverageGapReason`): a missing, incomplete, mismatched or short ledger
 * can never approve a large change.
 */
export const ReviewerCoverage = z.object({
  baseSha: z.string(),
  headSha: z.string(),
  complete: z.boolean(),
  files: z
    .array(
      z.object({
        path: z.string(),
        ranges: z.array(z.object({ start: z.number().int().positive(), end: z.number().int().positive() })),
        // NOT-1779 repair: "base" marks bounded reads of a deleted path's
        // base content (a truncated deletion diff has no head fallback).
        side: z.enum(["head", "base"]).optional(),
      })
    )
    .optional(),
  gaps: z
    .array(z.object({ path: z.string(), start: z.number().int().positive(), end: z.number().int().positive() }))
    .optional(),
});
export type ReviewerCoverage = z.infer<typeof ReviewerCoverage>;

export const ReviewerResult = z.object({
  verdict: ReviewerVerdict,
  baseSha: z.string(),
  headSha: z.string(),
  acceptanceCriteriaAssessment: z.string(),
  evidenceAssessment: z.string(),
  /**
   * NOT-306: whether the frozen exit predicate held at the reviewed tip. The
   * reviewer sets this when the task carries an execution contract; legacy
   * contract-free tasks omit it (optional so older outputs still parse).
   */
  exitPredicateAssessment: z.string().optional(),
  findings: z.array(ReviewerFinding),
  risks: z.array(z.string()),
  /** Present only when verdict is "escalated" and the reviewer identifies a missing product call. */
  productScopeQuestion: z.string().optional(),
  /** NOT-1779: bounded-read coverage for the pinned base/head (see ReviewerCoverage). */
  coverage: ReviewerCoverage.optional(),
});
export type ReviewerResult = z.infer<typeof ReviewerResult>;

/**
 * NOT-1779: why a coverage ledger fails closed, or undefined when it
 * proves complete coverage. Two layers:
 *
 * - Always (self-consistency): a present ledger must be for this result's
 *   base/head, must not claim complete while listing gaps, and a
 *   `complete: true` ledger must list files whose ranges each start at
 *   line 1 contiguously — an empty file list proves nothing.
 * - When `expected` is supplied (the production reviewer path, computed
 *   from the pinned change): the ledger is validated against the change
 *   itself. For a large change (see `coverageRequired`) a missing ledger
 *   is a gap naming the first required file's full range; a present one
 *   must cover every required file's full 1..headLines range and match
 *   the expected base/head — a diff alone or a truncated range claimed
 *   as complete leaves the uncovered range named here.
 *
 * A ledger for a different head is invalidated wholesale (its first
 * covered/gapped path is named).
 */
export function coverageGapReason(result: ReviewerResult, expected?: ExpectedCoverage): string | undefined {
  const coverage = result.coverage;
  const gap = (path: string, start: number, end: number): string =>
    `not reviewed: incomplete review — coverage gap: ${path} lines ${start}-${end}`;
  // NOT-1779 repair: a required path whose line count could not be computed
  // at the pinned change (unreadable) is an explicit uncovered path — no
  // ledger, claimed range or diff can complete it, so it fails closed
  // before any self-consistency check.
  const unreadable = expected?.files.find((f) => f.unreadable === true);
  if (unreadable) {
    return `not reviewed: incomplete review — coverage gap: ${unreadable.path} unreadable (line count could not be computed for the pinned change at head ${expected!.headSha})`;
  }
  const sideSuffix = (f: RequiredCoverageFile): string =>
    f.side === "base" ? ` at base ${expected!.baseSha} (deleted path — bounded base-side coverage required)` : ` at head ${result.headSha}`;
  if (!coverage) {
    if (expected && coverageRequired(expected)) {
      const first = expected.files[0];
      return first
        ? `${gap(first.path, 1, first.headLines)}${sideSuffix(first)} (missing coverage ledger)`
        : `not reviewed: incomplete review at head ${expected.headSha} (missing coverage ledger)`;
    }
    return undefined;
  }
  const gaps = coverage.gaps ?? [];
  const firstNamed = gaps[0] ?? (coverage.files?.[0] ? { path: coverage.files[0].path, start: coverage.files[0].ranges[0]?.start ?? 1, end: coverage.files[0].ranges[0]?.end ?? 1 } : undefined);
  if (coverage.baseSha !== result.baseSha || (expected && coverage.baseSha !== expected.baseSha)) {
    const where = firstNamed ? ` — coverage gap: ${firstNamed.path} lines ${firstNamed.start}-${firstNamed.end}` : "";
    return `not reviewed: incomplete review — coverage recorded for base ${coverage.baseSha} does not cover reviewed base ${result.baseSha}${where} (changing the base invalidates prior coverage)`;
  }
  if (coverage.headSha !== result.headSha || (expected && coverage.headSha !== expected.headSha)) {
    const where = firstNamed ? ` — coverage gap: ${firstNamed.path} lines ${firstNamed.start}-${firstNamed.end}` : "";
    return `not reviewed: incomplete review — coverage recorded for head ${coverage.headSha} does not cover reviewed head ${result.headSha}${where} (changing the head invalidates prior coverage)`;
  }
  if (gaps.length > 0 || coverage.complete === false) {
    const first = gaps[0];
    if (first) return `${gap(first.path, first.start, first.end)} at head ${result.headSha}`;
    // complete:false with no enumerated gaps: derive the first uncovered
    // range when the pinned change is known so the gap stays visible.
    if (expected) {
      for (const f of expected.files) {
        const entry = coverage.files?.find((c) => c.path === f.path);
        const uncovered = uncoveredRanges(f.headLines, entry?.ranges ?? []);
        if (uncovered[0]) return `${gap(f.path, uncovered[0].start, uncovered[0].end)}${sideSuffix(f)}`;
      }
    }
    return `not reviewed: incomplete review at head ${result.headSha}`;
  }
  // complete: true with no gaps — the claim itself must be evidenced.
  if (!coverage.files || coverage.files.length === 0) {
    if (expected && expected.files.length === 0) return undefined;
    const first = expected?.files[0];
    return first
      ? `${gap(first.path, 1, first.headLines)} at head ${result.headSha} (complete coverage claimed with no files listed)`
      : `not reviewed: incomplete review at head ${result.headSha} (complete coverage claimed with no files listed)`;
  }
  if (expected) {
    for (const f of expected.files) {
      const entry = coverage.files.find((c) => c.path === f.path);
      // The ledger side must MATCH the required side: an omitted side
      // defaults to "head", so a deleted (base-side) path claimed with no
      // side — or side "head" — does not prove the base content was read,
      // and symmetrically a head path claimed from base reads proves
      // nothing about the head content.
      const expectedSide = f.side ?? "head";
      const ledgerSide = entry?.side ?? "head";
      if (entry && ledgerSide !== expectedSide) {
        return expectedSide === "base"
          ? `${gap(f.path, 1, f.headLines)}${sideSuffix(f)} (ledger covers the head side, not the deleted path's base content — bounded base-side coverage with "side": "base" required)`
          : `${gap(f.path, 1, f.headLines)}${sideSuffix(f)} (ledger covers the base side, not the head content — bounded head-side coverage required)`;
      }
      const uncovered = uncoveredRanges(f.headLines, entry?.ranges ?? []);
      if (uncovered[0]) return `${gap(f.path, uncovered[0].start, uncovered[0].end)}${sideSuffix(f)}`;
    }
    return undefined;
  }
  // No expected change known: ranges must at least start at line 1 and be
  // contiguous (a mid-file range can never be full-file coverage).
  for (const file of coverage.files) {
    const ranges = [...file.ranges].sort((a, b) => a.start - b.start);
    let cursor = 1;
    for (const r of ranges) {
      if (r.start !== cursor) return `${gap(file.path, cursor, Math.max(cursor, r.start - 1))} at head ${result.headSha}`;
      cursor = r.end + 1;
    }
    if (ranges.length === 0) return `${gap(file.path, 1, 1)} at head ${result.headSha} (no ranges listed)`;
  }
  return undefined;
}

/** A findings-free infrastructure report is neither publishable nor a completed review. */
export function incompleteReviewReason(result: ReviewerResult, expected?: ExpectedCoverage): string | undefined {
  const coverageReason = coverageGapReason(result, expected);
  if (coverageReason) return coverageReason;
  if (result.findings.length) return undefined;
  return [
    result.acceptanceCriteriaAssessment,
    result.evidenceAssessment,
    result.exitPredicateAssessment,
    result.productScopeQuestion,
  ].find((field) => /^not reviewed: (checkout failure|incomplete review)\b/i.test(field?.trim() ?? ""))?.trim();
}

/** Legacy fingerprint retained for historical findings. */
export const INCOMPLETE_REVIEW_FINGERPRINT = "diff-truncated-incomplete-review";

/** Stable fingerprint when bare escalate is remapped without a product question (NOT-150). */
export const BARE_ESCALATE_REMAP_FINGERPRINT = "escalated-without-product-scope-question";

/**
 * Enforce PRD §6.4 / design NOT-150 invariants:
 * - `escalated` requires a non-empty `productScopeQuestion` (else remap to `changes_requested`
 *   with a blocking finding — never empty-findings repair)
 * - any `blocking` finding forbids `approved` (remap to `changes_requested`)
 * - bare escalate is never a valid routing input (avoids Resume|Close `policy_escalation`)
 */
export function normalizeReviewerResult(raw: ReviewerResult, expected?: ExpectedCoverage): ReviewerResult {
  // Infrastructure reports have no findings. Canonicalize before a bare
  // escalation can synthesize one or an approval can escape as shippable.
  const reason = incompleteReviewReason(raw, expected);
  if (reason) {
    const { productScopeQuestion: _drop, ...rest } = raw;
    // NOT-1779: a coverage gap routes to incomplete review with empty
    // findings — partially-read evidence is never published as findings.
    const findings = coverageGapReason(raw, expected) ? [] : raw.findings;
    return { ...rest, verdict: "changes_requested", findings, acceptanceCriteriaAssessment: reason };
  }

  const hasBlocking = raw.findings.some((f) => f.severity === "blocking");
  const question = raw.productScopeQuestion?.trim() || undefined;

  if (raw.verdict === "escalated") {
    if (question) {
      return { ...raw, productScopeQuestion: question };
    }
    const { productScopeQuestion: _drop, ...rest } = raw;
    if (hasBlocking) {
      return { ...rest, verdict: "changes_requested" };
    }
    return {
      ...rest,
      verdict: "changes_requested",
      findings: [
        ...raw.findings,
        {
          fingerprint: BARE_ESCALATE_REMAP_FINGERPRINT,
          severity: "blocking",
          title: "Escalated without a product scope question",
          rationale:
            "Reviewer returned escalated without productScopeQuestion. Remapped to changes_requested so a coding repair can proceed; escalate only for true product ambiguity with a concrete question.",
        },
      ],
    };
  }

  // Drop a stray productScopeQuestion on non-escalate verdicts.
  const withoutQuestion = question
    ? (() => {
        const { productScopeQuestion: _drop, ...rest } = raw;
        return rest;
      })()
    : raw;

  if (withoutQuestion.verdict === "approved" && hasBlocking) {
    return { ...withoutQuestion, verdict: "changes_requested" };
  }

  return withoutQuestion;
}

export function parseReviewerResult(
  text: string,
  options: { normalize?: boolean; expectedCoverage?: ExpectedCoverage } = {}
): ReviewerResult | null {
  const parsed = ReviewerResult.safeParse(sessionReport(text));
  if (!parsed.success) return null;
  return options.normalize === false ? parsed.data : normalizeReviewerResult(parsed.data, options.expectedCoverage);
}
