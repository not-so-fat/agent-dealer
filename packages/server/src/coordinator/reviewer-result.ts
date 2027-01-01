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
  /**
   * NOT-1901: why a NEW blocking finding (one not in the frozen first-blocking
   * set) may still block. `regression` requires `diffEvidence` + `failedBehavior`;
   * `mandatory_gate` requires `contractGate`. Absent on pre-freeze and legacy
   * findings — a repeated slug alone never supplies a basis.
   */
  basis: z.enum(["regression", "mandatory_gate"]).optional(),
  diffEvidence: z.string().optional(),
  failedBehavior: z.string().optional(),
  contractGate: z.string().optional(),
});
export type ReviewerFinding = z.infer<typeof ReviewerFinding>;

/**
 * NOT-1901: one explicit disposition per frozen (first-pass) blocker. Every
 * subsequent review must disposition each frozen fingerprint exactly once
 * with evidence; `unresolved` additionally requires `failedBehavior`.
 */
export const FrozenBlockerDisposition = z.object({
  fingerprint: z.string(),
  disposition: z.enum(["resolved", "unresolved"]),
  evidence: z.string(),
  failedBehavior: z.string().optional(),
});
export type FrozenBlockerDisposition = z.infer<typeof FrozenBlockerDisposition>;

/**
 * NOT-1901: a blocker frozen from the first valid substantive review of a
 * pass. Recovered from persisted reviews (workflow events), never from the
 * current reviewer's memory, so a restart or a reviewer change recovers the
 * identical set.
 */
export interface FrozenBlocker {
  fingerprint: string;
  severity: "blocking";
  title: string;
  rationale: string;
  file?: string;
  line?: number;
  firstHeadSha: string;
  firstRound: number | null;
}

export interface FrozenReviewState {
  blockers: FrozenBlocker[];
  /** Head SHA of the most recent valid substantive review, or null. */
  lastReviewedSha: string | null;
  lastBaseSha: string | null;
}

export interface FrozenValidation {
  valid: boolean;
  reasons: string[];
  legitimateBlockingFingerprints: string[];
  unsupportedBlockingFingerprints: string[];
  unresolvedFingerprints: string[];
  advisoryFingerprints: string[];
}

/**
 * NOT-1901: derive the frozen set by scanning persisted reviews in order.
 * The first valid substantive `changes_requested` (blocking findings, not an
 * incomplete/bootstrap report) freezes its blocking set; later reviews —
 * valid, contradictory, or invalid — never reset or extend it. A valid
 * approval (no blocking findings) closes the pass, so the next pass freezes
 * afresh. Pure: reviewer identity is deliberately not an input.
 */
export function deriveFrozenBlockersFromReviews(
  reviews: ReadonlyArray<{ round?: number | null; result: ReviewerResult }>
): FrozenReviewState {
  let blockers: FrozenBlocker[] = [];
  let lastReviewedSha: string | null = null;
  let lastBaseSha: string | null = null;
  for (const { round, result } of reviews) {
    if (incompleteReviewReason(result)) continue;
    const normalized = normalizeReviewerResult(result);
    lastReviewedSha = normalized.headSha;
    lastBaseSha = normalized.baseSha;
    const blocking = normalized.findings.filter((f) => f.severity === "blocking");
    if (normalized.verdict === "approved" && blocking.length === 0) {
      blockers = [];
      continue;
    }
    if (blockers.length === 0 && normalized.verdict === "changes_requested" && blocking.length > 0) {
      blockers = blocking.map((f) => ({
        fingerprint: f.fingerprint,
        severity: "blocking" as const,
        title: f.title,
        rationale: f.rationale,
        ...(f.file ? { file: f.file } : {}),
        ...(f.line != null ? { line: f.line } : {}),
        firstHeadSha: normalized.headSha,
        firstRound: round ?? null,
      }));
    }
  }
  return { blockers, lastReviewedSha, lastBaseSha };
}

/**
 * NOT-1901: validate a later review against the frozen set. A repair may be
 * requested again only for unresolved originals (dispositioned `unresolved`
 * with `failedBehavior`), demonstrated regressions introduced by the repair
 * (`basis: "regression"` with `diffEvidence` + `failedBehavior`), or an
 * unmet mandatory contract gate (`basis: "mandatory_gate"` with
 * `contractGate`). Every other blocking claim — a new nit, an unsupported
 * reversal/undo of a frozen fix, a repeated slug without evidence — is
 * unsupported and must return as advisory. An approval is valid only with
 * explicit dispositions for every frozen blocker, no unresolved original,
 * no blocking finding, and the exact expected SHAs.
 */
export function validateFrozenReview(
  result: ReviewerResult,
  frozen: readonly FrozenBlocker[],
  expected: { baseSha?: string | null; headSha?: string | null } = {}
): FrozenValidation {
  const reasons: string[] = [];
  if (expected.headSha && result.headSha !== expected.headSha) {
    reasons.push(`stale headSha "${result.headSha}" does not match the reviewed head "${expected.headSha}"`);
  }
  if (expected.baseSha && result.baseSha !== expected.baseSha) {
    reasons.push(`stale baseSha "${result.baseSha}" does not match the reviewed base "${expected.baseSha}"`);
  }
  if (frozen.length === 0) {
    return {
      valid: reasons.length === 0,
      reasons,
      legitimateBlockingFingerprints: [],
      unsupportedBlockingFingerprints: [],
      unresolvedFingerprints: [],
      advisoryFingerprints: result.findings.filter((f) => f.severity === "non_blocking").map((f) => f.fingerprint),
    };
  }

  // NOT-1901 repair: judge the RAW verdict, not its normalization. An
  // `approved` verdict carrying a blocking finding is contradictory on its
  // face — normalizeReviewerResult would rewrite it to `changes_requested`
  // and an unresolved frozen blocker would then read as a legitimate repair
  // request, spending a developer round on a verdict that never validly
  // requested changes. It must take the corrected-verdict path instead.
  if (result.verdict === "approved" && result.findings.some((f) => f.severity === "blocking")) {
    reasons.push(
      `approved verdict contradicts its blocking finding(s) ${result.findings
        .filter((f) => f.severity === "blocking")
        .map((f) => `"${f.fingerprint}"`)
        .join(", ")}: an approval cannot carry blocking findings — return one corrected verdict`
    );
  }

  const frozenByFp = new Map(frozen.map((b) => [b.fingerprint, b]));
  const dispositions = new Map<string, FrozenBlockerDisposition>();
  for (const d of result.frozenDispositions ?? []) {
    if (dispositions.has(d.fingerprint)) reasons.push(`duplicate disposition for frozen blocker "${d.fingerprint}"`);
    dispositions.set(d.fingerprint, d);
    if (!frozenByFp.has(d.fingerprint)) reasons.push(`disposition for non-frozen fingerprint "${d.fingerprint}"`);
  }
  const unresolved: string[] = [];
  for (const blocker of frozen) {
    const d = dispositions.get(blocker.fingerprint);
    if (!d) {
      reasons.push(`missing disposition for frozen blocker "${blocker.fingerprint}"`);
      continue;
    }
    if (!d.evidence.trim()) reasons.push(`disposition for "${blocker.fingerprint}" carries no evidence`);
    if (d.disposition === "unresolved") {
      unresolved.push(blocker.fingerprint);
      if (!d.failedBehavior?.trim()) {
        reasons.push(
          `unresolved frozen blocker "${blocker.fingerprint}" cites no failedBehavior (a request to undo the fix needs demonstrated regression evidence: diff + failed behavior)`
        );
      }
    }
  }

  const normalized = normalizeReviewerResult(result);
  const legitimate: string[] = [];
  const unsupported: string[] = [];
  const advisory: string[] = [];
  for (const f of normalized.findings) {
    if (f.severity !== "blocking") {
      advisory.push(f.fingerprint);
      continue;
    }
    if (frozenByFp.has(f.fingerprint)) {
      // A repeated slug alone proves nothing: the disposition decides.
      const d = dispositions.get(f.fingerprint);
      if (d?.disposition === "unresolved" && d.failedBehavior?.trim()) legitimate.push(f.fingerprint);
      else unsupported.push(f.fingerprint);
      continue;
    }
    if (f.basis === "regression" && f.diffEvidence?.trim() && f.failedBehavior?.trim()) {
      legitimate.push(f.fingerprint);
    } else if (f.basis === "mandatory_gate" && f.contractGate?.trim()) {
      legitimate.push(f.fingerprint);
    } else {
      unsupported.push(f.fingerprint);
    }
  }
  if (unsupported.length > 0) {
    reasons.push(
      `unsupported blocking finding(s) ${unsupported.map((fp) => `"${fp}"`).join(", ")}: not an unresolved frozen blocker, a demonstrated regression (diffEvidence + failedBehavior), or a mandatory contract gate — keep as advisory`
    );
  }

  const valid =
    reasons.length === 0 &&
    (normalized.verdict === "approved"
      ? legitimate.length === 0 && unresolved.length === 0
      : normalized.verdict === "changes_requested"
        ? legitimate.length > 0
        : false);
  if (!valid && reasons.length === 0) {
    reasons.push(
      normalized.verdict === "approved"
        ? "approved verdict contradicted by unresolved frozen blockers or blocking findings"
        : "changes_requested verdict with no legitimate blocker (unresolved original, demonstrated regression, or mandatory gate)"
    );
  }
  return {
    valid,
    reasons,
    legitimateBlockingFingerprints: legitimate,
    unsupportedBlockingFingerprints: unsupported,
    unresolvedFingerprints: unresolved,
    advisoryFingerprints: advisory,
  };
}

/** NOT-1901: reason carried by the session_failed outcome when a corrected verdict stays contradictory. */
export const REVIEWER_CONTRADICTORY_VERDICT_REASON = "reviewer_contradictory_verdict";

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
  /** NOT-1901: per-frozen-blocker dispositions; required by validation on every review after the freeze. */
  frozenDispositions: z.array(FrozenBlockerDisposition).optional(),
  risks: z.array(z.string()),
  /** Present only when verdict is "escalated" and the reviewer identifies a missing product call. */
  productScopeQuestion: z.string().optional(),
});
export type ReviewerResult = z.infer<typeof ReviewerResult>;

/** A findings-free infrastructure report is neither publishable nor a completed review. */
export function incompleteReviewReason(result: ReviewerResult): string | undefined {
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
    return { ...rest, verdict: "changes_requested", acceptanceCriteriaAssessment: reason };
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
