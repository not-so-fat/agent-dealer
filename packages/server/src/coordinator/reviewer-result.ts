import { sessionReport } from "../runners/session-report.js";
import { z } from "zod";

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
 * base/head. Optional for backwards compatibility (legacy verdicts omit
 * it), but when present it is authoritative: an incomplete ledger, a gap,
 * or a ledger recorded for a different head can never approve.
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
 * NOT-1779: why a self-reported coverage ledger fails closed, or undefined
 * when it proves complete coverage of the reviewed head. A ledger for a
 * different head is invalidated wholesale (its first covered/gapped path
 * is named); an incomplete ledger names its first gap's path and range.
 * Absent coverage (legacy verdicts) proves nothing either way here — the
 * prompt requires it going forward, and routing keeps legacy behaviour.
 */
export function coverageGapReason(result: ReviewerResult): string | undefined {
  const coverage = result.coverage;
  if (!coverage) return undefined;
  const gaps = coverage.gaps ?? [];
  if (coverage.headSha !== result.headSha) {
    const named = gaps[0] ?? (coverage.files?.[0] ? { path: coverage.files[0].path, start: coverage.files[0].ranges[0]?.start ?? 1, end: coverage.files[0].ranges[0]?.end ?? 1 } : undefined);
    const where = named ? ` — coverage gap: ${named.path} lines ${named.start}-${named.end}` : "";
    return `not reviewed: incomplete review — coverage recorded for head ${coverage.headSha} does not cover reviewed head ${result.headSha}${where} (changing the head invalidates prior coverage)`;
  }
  if (gaps.length > 0 || coverage.complete === false) {
    const first = gaps[0];
    const where = first ? ` — coverage gap: ${first.path} lines ${first.start}-${first.end}` : "";
    return `not reviewed: incomplete review${where} at head ${result.headSha}`;
  }
  return undefined;
}

/** A findings-free infrastructure report is neither publishable nor a completed review. */
export function incompleteReviewReason(result: ReviewerResult): string | undefined {
  const coverageReason = coverageGapReason(result);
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
export function normalizeReviewerResult(raw: ReviewerResult): ReviewerResult {
  // Infrastructure reports have no findings. Canonicalize before a bare
  // escalation can synthesize one or an approval can escape as shippable.
  const reason = incompleteReviewReason(raw);
  if (reason) {
    const { productScopeQuestion: _drop, ...rest } = raw;
    // NOT-1779: a coverage gap routes to incomplete review with empty
    // findings — partially-read evidence is never published as findings.
    const findings = coverageGapReason(raw) ? [] : raw.findings;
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
  options: { normalize?: boolean } = {}
): ReviewerResult | null {
  const parsed = ReviewerResult.safeParse(sessionReport(text));
  if (!parsed.success) return null;
  return options.normalize === false ? parsed.data : normalizeReviewerResult(parsed.data);
}
