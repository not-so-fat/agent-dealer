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
   * `mandatory_gate` requires `contractGate` naming a Dealer-computed gate or a
   * frozen `[agent]` criterion. Absent on pre-freeze and legacy findings — a
   * repeated slug alone never supplies a basis.
   *
   * NOT-1939: `criterion` ties the finding to one frozen criterion the Builder
   * can satisfy, named verbatim in `criterionRef` and checked against the task
   * snapshot by the coordinator — free text alone never blocks.
   */
  basis: z.enum(["regression", "mandatory_gate", "criterion"]).optional(),
  diffEvidence: z.string().optional(),
  failedBehavior: z.string().optional(),
  contractGate: z.string().optional(),
  /** NOT-1939: exact frozen criterion text this blocking finding traces to. */
  criterionRef: z.string().optional(),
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
 * NOT-1939: what a blocking finding must trace to, computed by the
 * coordinator from the frozen task snapshot (never by the reviewer).
 * `agentCriteria` are the frozen criteria the Builder can satisfy (`[agent]`
 * or untagged); `operatorCriteria` / `ciCriteria` are owned by the
 * operator_verification / CI gates, so an evidence request behind one is
 * advice, never a developer round. `visualReviewRequired` is Dealer's
 * effective requirement (UI files plus a Visual workflow); `redFirstGate`
 * is the feature/bug-fix red-first gate. Absent fields mean "not computed
 * by this caller" — callers that cannot compute a fact must say so rather
 * than guess, and demotion stays conservative on unknown facts.
 */
export interface BlockingBasisContext {
  agentCriteria?: readonly string[];
  operatorCriteria?: readonly string[];
  ciCriteria?: readonly string[];
  visualReviewRequired?: boolean;
  redFirstGate?: boolean;
  ciGateRequired?: boolean;
}

/** Dealer-computed gates a `mandatory_gate` finding may name (normalized: lowercase, spaces/hyphens → `_`). */
const DEALER_GATE_KEYS = new Map<string, "red_first" | "visual" | "ci">([
  ["red_first", "red_first"],
  ["red_first_proof", "red_first"],
  ["required_visual_review", "visual"],
  ["visual_review", "visual"],
  ["ci_checks", "ci"],
  ["required_ci_checks", "ci"],
  ["ci_gate", "ci"],
]);

function dealerGateKey(contractGate: string | undefined): "red_first" | "visual" | "ci" | null {
  if (!contractGate?.trim()) return null;
  const key = contractGate.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return DEALER_GATE_KEYS.get(key) ?? null;
}

/** Normalize a criterion reference and a frozen criterion the same way for matching. */
export function normalizeCriterionText(text: string): string {
  return text
    .trim()
    .replace(/^[-*]\s*\[[ xX]?\]\s*/, "")
    .replace(/\\?\[(?:agent|ci|operator)\\?\]\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function criterionListMatches(ref: string | undefined, criteria: readonly string[] | undefined): boolean {
  if (!ref?.trim() || !criteria?.length) return false;
  const needle = normalizeCriterionText(ref);
  if (!needle) return false;
  return criteria.some((criterion) => {
    const haystack = normalizeCriterionText(criterion);
    return haystack === needle || (needle.length >= 12 && (haystack.includes(needle) || needle.includes(haystack)));
  });
}

/**
 * True when the finding traces to a Dealer-computed gate that is actually
 * in force. A gate whose context flag is `false` does not count; red-first
 * with no computed flag keeps its legacy acceptance (existing gate findings
 * predate the context), while visual/CI gates need the computed `true`
 * because their applicability is exactly what NOT-1939 must not guess.
 */
function tracesToAvailableDealerGate(finding: ReviewerFinding, context: BlockingBasisContext): boolean {
  if (finding.basis !== "mandatory_gate") return false;
  const gate = dealerGateKey(finding.contractGate);
  if (gate === "red_first") return context.redFirstGate !== false;
  if (gate === "visual") return context.visualReviewRequired === true;
  if (gate === "ci") return context.ciGateRequired === true;
  return false;
}

function tracesToAgentCriterion(finding: ReviewerFinding, context: BlockingBasisContext): boolean {
  return (
    criterionListMatches(finding.criterionRef, context.agentCriteria) ||
    criterionListMatches(finding.contractGate, context.agentCriteria)
  );
}

function tracesToOwnedCriterion(finding: ReviewerFinding, context: BlockingBasisContext): boolean {
  const ref = finding.criterionRef ?? finding.contractGate;
  return (
    criterionListMatches(ref, context.operatorCriteria) ||
    criterionListMatches(ref, context.ciCriteria)
  );
}

/** Rendered/code *defect* phrasing — a defect is never a mere evidence request. */
const EVIDENCE_REQUEST_DEFECT_RE =
  /\b(overlap\w*|overflow\w*|clip(ped|ping)?|truncat\w*|misalign\w*|broken|distort\w*|obscur\w*|unstyled|misplaced|cramped|squeezed|blank\s+(page|screen)|fails?\s+to\s+render|failing\s+to\s+render|does\s+not\s+render|not\s+rendering|hidden\s+behind|not\s+visible|meta\s+tag|polyfill)\b|\bwrong\s+(color|colour|layout|text|font|sizing)\b|\bincorrect\s+(color|colour|layout|text|font)\b/;

/** A rendered-visual evidence noun reported as missing, or demanded. */
const VISUAL_EVIDENCE_NOUN_RE =
  /\b(screenshots?|visual\s+qa|visual\s+evidence|rendered\s+(evidence|screenshots?)|browser\s+evidence|viewport\s+evidence|screenshot\s+evidence|visual\s+verification)\b/;
const EVIDENCE_ABSENCE_OR_DEMAND_RE =
  /\b(missing|absent|unavailable|invalid|stale|outdated|incomplete|pending|required|needed|not\s+(run|provided|attached|submitted|captured|available|included)|never\s+(captured|provided|run|taken)|failed\s+to\s+(capture|provide|run|take)|no\s+(current\s+|valid\s+|usable\s+)?(screenshots?|visual|captures?)|without\s+(screenshots?|visual|browser|captures?))\b|\b(provide|supply|attach|capture|submit|include|produce|show)\w*\b[^.\n]{0,60}\b(screenshots?|visual\s+qa|visual\s+evidence|rendered\s+evidence|evidence|screenshots?)\b|\b(real|actual)\b[^.\n]{0,40}\bscreenshots?\b/;

/**
 * NOT-1939: true when a finding asks for rendered evidence (its absence, or
 * production of it) rather than reporting a defect in the reviewed code.
 * Defect phrasing always wins (fail closed, like the rendered-UI routing
 * classifier): "screenshots show the nav overflowing" is a code blocker,
 * "screenshots of the Sessions screen are missing" is an evidence request.
 */
export function findingIsEvidenceRequest(finding: ReviewerFinding): boolean {
  const text = `${finding.fingerprint ?? ""} ${finding.title ?? ""} ${finding.rationale ?? ""}`
    .toLowerCase()
    .replace(/[-_]/g, " ");
  if (EVIDENCE_REQUEST_DEFECT_RE.test(text)) return false;
  return VISUAL_EVIDENCE_NOUN_RE.test(text) && EVIDENCE_ABSENCE_OR_DEMAND_RE.test(text);
}

function agentCriteriaMentionVisualEvidence(context: BlockingBasisContext): boolean {
  return (context.agentCriteria ?? []).some((criterion) =>
    /\b(screenshots?|visual\s+qa|visual\s+evidence|rendered|browser|viewport)\b/i.test(criterion)
  );
}

/**
 * NOT-1939: demote blocking findings that ask for evidence no frozen
 * criterion or Dealer gate requires to `non_blocking` advice — before the
 * freeze and before routing, so they are never frozen and never start a
 * developer round. A finding is demoted only when it is an evidence request
 * that traces to nothing the Builder must satisfy:
 * - it cites an `[operator]`/`[ci]` criterion (those gates own the evidence), or
 * - it cites a criterion/gate that matches no `[agent]` criterion and no
 *   in-force Dealer gate (a bogus `mandatory_gate` included), provided no
 *   `[agent]` criterion itself demands visual evidence, or
 * - Dealer's visual review is computed not required, the request is for
 *   rendered evidence, and no `[agent]` criterion demands visual evidence.
 * Findings tied to a failing `[agent]` criterion, an in-force Dealer gate
 * (red-first, required visual review, required CI checks), or a frozen
 * blocker (whose disposition decides) keep blocking. With no context the
 * result is returned unchanged (legacy callers keep legacy behavior); the
 * verdict becomes `approved` only when demotion leaves no blocking finding
 * on a `changes_requested` verdict.
 */
export function demoteUnsupportedBlockingFindings(
  result: ReviewerResult,
  context: BlockingBasisContext | undefined,
  frozenFingerprints?: ReadonlySet<string>
): ReviewerResult {
  if (!context) return result;
  let demotedAny = false;
  const findings = result.findings.map((finding) => {
    if (finding.severity !== "blocking") return finding;
    if (frozenFingerprints?.has(finding.fingerprint)) return finding;
    if (!findingIsEvidenceRequest(finding)) return finding;
    if (tracesToAgentCriterion(finding, context)) return finding;
    if (tracesToAvailableDealerGate(finding, context)) return finding;
    const citedSomething = Boolean(finding.criterionRef?.trim() || finding.contractGate?.trim()) ||
      finding.basis === "mandatory_gate" || finding.basis === "criterion";
    const visualNotRequired =
      context.visualReviewRequired === false && !agentCriteriaMentionVisualEvidence(context);
    if (tracesToOwnedCriterion(finding, context) || (citedSomething && !agentCriteriaMentionVisualEvidence(context)) || visualNotRequired) {
      demotedAny = true;
      return { ...finding, severity: "non_blocking" as const };
    }
    return finding;
  });
  if (!demotedAny) return result;
  const verdict =
    result.verdict === "changes_requested" && !findings.some((f) => f.severity === "blocking")
      ? "approved"
      : result.verdict;
  return { ...result, verdict, findings };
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
  reviews: ReadonlyArray<{ round?: number | null; result: ReviewerResult }>,
  context?: BlockingBasisContext
): FrozenReviewState {
  let blockers: FrozenBlocker[] = [];
  let lastReviewedSha: string | null = null;
  let lastBaseSha: string | null = null;
  for (const { round, result } of reviews) {
    if (incompleteReviewReason(result)) continue;
    // NOT-1939: demote before freezing — an evidence request no frozen
    // criterion or Dealer gate requires is advice and is never frozen.
    const normalized = normalizeReviewerResult(demoteUnsupportedBlockingFindings(result, context));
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
  rawResult: ReviewerResult,
  frozen: readonly FrozenBlocker[],
  expected: { baseSha?: string | null; headSha?: string | null } = {},
  context?: BlockingBasisContext
): FrozenValidation {
  // NOT-1939: demote evidence requests no frozen criterion or Dealer gate
  // requires before judging legitimacy — a bogus `mandatory_gate` free-text
  // claim or an `[operator]`/`[ci]` evidence request is advisory here, not
  // an unsupported blocker that spends a corrected verdict. Frozen
  // fingerprints are exempt: their disposition decides, never this rule.
  const frozenFingerprints = new Set(frozen.map((b) => b.fingerprint));
  const result = demoteUnsupportedBlockingFindings(rawResult, context, frozenFingerprints);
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
    } else if (
      // NOT-1939: a criterion-tied blocker must name a frozen `[agent]`
      // criterion verbatim; a mandatory_gate must name an in-force Dealer
      // gate (or such a criterion) — free text no longer suffices. Without
      // a computed context the legacy gate-name check stands (callers that
      // know the snapshot always pass one).
      (f.basis === "criterion" && context && tracesToAgentCriterion(f, context)) ||
      (f.basis === "mandatory_gate" &&
        f.contractGate?.trim() &&
        (!context || tracesToAvailableDealerGate(f, context) || tracesToAgentCriterion(f, context)))
    ) {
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
