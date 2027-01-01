import { sessionReport } from "../runners/session-report.js";
import type { ExecutionContractV1 } from "@agent-dealer/shared";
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
  /**
   * NOT-1939: the frozen criterion this blocking finding traces to — the
   * `criterion-N` reference shown in the reviewer prompt (or the criterion's
   * exact text), checked against the task snapshot. A finding citing an
   * `[agent]` (or untagged) criterion may block; one citing an `[operator]`
   * or `[ci]` criterion is advisory, because the operator_verification / CI
   * gates already own that evidence.
   */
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
  /** NOT-1901/NOT-1939: the trace the first-pass finding declared, preserved so later reviews judge the same claim. */
  basis?: "regression" | "mandatory_gate";
  contractGate?: string;
  criterionRef?: string;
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

// ---------------------------------------------------------------------------
// NOT-1939: blocking-finding traceability.
//
// A blocking finding may block only when it traces to a frozen acceptance
// criterion the Builder can satisfy (`[agent]`, or untagged legacy criteria)
// or to a Dealer-computed gate (red-first proof, the required visual review,
// required `[ci]` checks). An evidence request tied to no frozen criterion
// or gate — rendered screenshots the frozen criteria never required, or
// evidence behind an `[operator]`/`[ci]` criterion whose gate already owns
// it — is advice: visible as `non_blocking`, never frozen, and it never
// starts a developer round. This is the NOT-1921 replay guard: five rounds
// were spent chasing Orca screenshots no frozen `[agent]` criterion asked
// for, each under a new fingerprint.
// ---------------------------------------------------------------------------

/** The snapshot facts a blocking finding's trace is checked against. */
export interface ReviewerTraceContext {
  acceptanceCriteria?: string | null;
  executionContract?: ExecutionContractV1 | null;
  /** Dealer's effective visual-review requirement for this head
   * (`effectiveReviewerVisualReviewRequirement`); undefined when the caller
   * never resolved visual evidence — the visual gate then counts as possibly
   * applicable, never as proven-absent. */
  visualReviewRequired?: boolean;
  /** Whether the red-first gate applies (feature/bug-fix contracts);
   * undefined derives it from `executionContract` when present. */
  redFirstGateApplies?: boolean;
}

export type FrozenCriterionTag = "agent" | "operator" | "ci" | "untagged";

export interface FrozenCriterion {
  /** Stable prompt reference, e.g. `criterion-1` (1-based, in snapshot order). */
  ref: string;
  text: string;
  tag: FrozenCriterionTag;
}

const TRAILING_TAG_RE = /\\?\[(agent|operator|ci)\\?\]\s*$/i;
const LEADING_CI_TAG_RE = /^\\?\[ci\\?\](?:\s+|$)/i;

function frozenCriterionTag(text: string): FrozenCriterionTag {
  const trailing = text.trim().match(TRAILING_TAG_RE);
  if (trailing) return trailing[1]!.toLowerCase() as FrozenCriterionTag;
  if (LEADING_CI_TAG_RE.test(text.trim())) return "ci";
  return "untagged";
}

function normalizeCriterionText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

const TOP_LEVEL_CHECKBOX_RE = /^[-*]\s*\[[ xX]?\]\s*(.*)$/;

/**
 * The frozen criteria of a task snapshot, in order, unioned over the
 * acceptance-criteria text and the structured execution contract (deduped by
 * text) — the same union the operator/CI gates classify. Numbered
 * `criterion-N` so the reviewer prompt and this validation share one
 * reference scheme.
 */
export function parseFrozenCriteria(snapshot: {
  acceptanceCriteria?: string | null;
  executionContract?: ExecutionContractV1 | null;
}): FrozenCriterion[] {
  const texts: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const text = raw.trim();
    if (!text) return;
    const key = normalizeCriterionText(text);
    if (seen.has(key)) return;
    seen.add(key);
    texts.push(text);
  };
  for (const line of (snapshot.acceptanceCriteria ?? "").split("\n")) {
    const top = line.match(TOP_LEVEL_CHECKBOX_RE);
    if (top) push(top[1] ?? "");
  }
  for (const criterion of snapshot.executionContract?.acceptanceCriteria ?? []) {
    push(criterion.text);
  }
  return texts.map((text, index) => ({ ref: `criterion-${index + 1}`, text, tag: frozenCriterionTag(text) }));
}

/** Resolve a reviewer's `criterionRef` — by `criterion-N` reference or by exact criterion text — against the frozen criteria. */
export function resolveFrozenCriterion(
  ref: string | undefined,
  criteria: readonly FrozenCriterion[]
): FrozenCriterion | null {
  const wanted = ref?.trim();
  if (!wanted) return null;
  const byRef = criteria.find((c) => c.ref === wanted.toLowerCase());
  if (byRef) return byRef;
  const wantedText = normalizeCriterionText(wanted);
  const wantedBare = normalizeCriterionText(wanted.replace(TRAILING_TAG_RE, ""));
  return (
    criteria.find(
      (c) => normalizeCriterionText(c.text) === wantedText || normalizeCriterionText(c.text.replace(TRAILING_TAG_RE, "")) === wantedBare
    ) ?? null
  );
}

/** The Dealer-computed gates a `mandatory_gate` finding may cite — canonical names only. */
export const DEALER_CONTRACT_GATES = ["red-first", "visual-review", "ci-checks"] as const;
export type DealerContractGate = (typeof DEALER_CONTRACT_GATES)[number];

/**
 * Canonicalize a free-text `contractGate` to a Dealer gate, or null when it
 * names none. Squashing separators means `red_first`, `Red-First proof` and
 * `required visual-review` canonicalize, while a demand like "real rendered
 * Orca screenshots" names no gate and returns null (NOT-1939: any non-empty
 * free text previously passed as a mandatory gate).
 */
export function canonicalDealerContractGate(raw: string | undefined): DealerContractGate | null {
  if (!raw?.trim()) return null;
  const squashed = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (squashed.includes("redfirst")) return "red-first";
  if (squashed.includes("visualreview") || squashed.includes("requiredvisual")) return "visual-review";
  if (
    squashed.includes("cichecks") ||
    squashed.includes("prchecks") ||
    squashed.includes("requiredci") ||
    squashed === "ci"
  ) {
    return "ci-checks";
  }
  return null;
}

function dealerGateApplies(gate: DealerContractGate, ctx?: ReviewerTraceContext): boolean {
  if (gate === "red-first") {
    if (ctx?.redFirstGateApplies === false) return false;
    if (ctx?.redFirstGateApplies === true) return true;
    if (ctx?.executionContract) {
      return ctx.executionContract.executionMode === "feature" || ctx.executionContract.executionMode === "bug fix";
    }
    return true;
  }
  if (gate === "visual-review") return ctx?.visualReviewRequired !== false;
  return true; // ci-checks: the PR-checks gate is Dealer-computed on every head
}

/** Rendered/code *defect* phrasing — a defect description is a code blocker even when it mentions evidence. */
const RENDERED_DEFECT_RE =
  /\b(overlap\w*|overflow\w*|clip(ped|ping)?|truncat\w*|misalign\w*|broken|distort\w*|obscur\w*|unstyled|misplaced|cramped|squeezed|blank\s+(page|screen)|fails?\s+to\s+render|failing\s+to\s+render|does\s+not\s+render|not\s+rendering|hidden\s+behind|not\s+visible|meta\s+tag|polyfill|null\s+check)\b|\bwrong\s+(color|colour|layout|text|font|sizing)\b|\bincorrect\s+(color|colour|layout|text|font)\b|\bcover(s|ed|ing)?\s+the\b/;
const VISUAL_EVIDENCE_NOUN_RE =
  /\b(screenshots?|visual\s+qa|visual\s+evidence|rendered\s+evidence|browser\s+evidence|viewport\s+evidence|screenshot\s+evidence|visual\s+verification|captures?)\b/;
const GENERIC_EVIDENCE_NOUN_RE = /\b(evidence|proof|test\s+output|command\s+output|verification\s+output)\b/;
const EVIDENCE_ABSENCE_RE =
  /\b(missing|absent|unavailable|invalid|stale|outdated|incomplete|not\s+(run|provided|attached|captured|available|submitted)|no\s+(current\s+|valid\s+|usable\s+)?(screenshots?|visual|captures?|evidence)|without\s+(screenshots?|visual|browser|captures?|evidence))\b/;
const EVIDENCE_DEMAND_VERB_RE = /\b(provide|attach|submit|capture|include|upload|supply|record|show)\b/;

/**
 * True when a finding asks for evidence rather than reporting a code defect:
 * a visual-evidence noun (screenshots, visual QA, rendered evidence, …) or a
 * generic evidence noun paired with an absence marker or a supply demand,
 * and never when the text describes a rendered/code defect. Fail-closed on
 * defect phrasing, mirroring `textIsVisualEvidenceBlockerText`.
 */
function evidenceRequestKind(finding: ReviewerFinding): "visual" | "generic" | null {
  const text = `${finding.fingerprint ?? ""} ${finding.title ?? ""} ${finding.rationale ?? ""}`
    .toLowerCase()
    .replace(/[-_]/g, " ");
  if (RENDERED_DEFECT_RE.test(text)) return null;
  if (VISUAL_EVIDENCE_NOUN_RE.test(text)) {
    return EVIDENCE_ABSENCE_RE.test(text) || EVIDENCE_DEMAND_VERB_RE.test(text) ? "visual" : null;
  }
  return GENERIC_EVIDENCE_NOUN_RE.test(text) && (EVIDENCE_ABSENCE_RE.test(text) || EVIDENCE_DEMAND_VERB_RE.test(text))
    ? "generic"
    : null;
}

export function findingIsEvidenceRequest(finding: ReviewerFinding): boolean {
  return evidenceRequestKind(finding) !== null;
}

/**
 * NOT-1939: true when a blocking finding is an evidence request Dealer keeps
 * as advice — it cites an `[operator]`/`[ci]` criterion (its gate owns the
 * evidence), cites a criterion that does not exist in the frozen snapshot,
 * claims a `mandatory_gate` naming no (applicable) Dealer gate, asks for
 * evidence with no trace at all, or asks for rendered/visual evidence while
 * Dealer's visual review is not required for the head.
 */
export function isAdvisoryEvidenceBlockingFinding(
  finding: ReviewerFinding,
  ctx?: ReviewerTraceContext
): boolean {
  if (finding.severity !== "blocking") return false;
  if (finding.criterionRef?.trim()) {
    const criterion = resolveFrozenCriterion(finding.criterionRef, parseFrozenCriteria(ctx ?? {}));
    if (!criterion) return true;
    return criterion.tag === "operator" || criterion.tag === "ci";
  }
  if (finding.basis === "mandatory_gate") {
    const gate = canonicalDealerContractGate(finding.contractGate);
    return gate === null || !dealerGateApplies(gate, ctx);
  }
  // NOT-1939: a visual-evidence request is advice only when Dealer's visual
  // review is NOT required for this head. When it is required (or the caller
  // never resolved it), the finding keeps today's route — the required
  // visual-review hold, and the rendered-UI evidence-only developer switch,
  // both still engage exactly as before.
  const kind = evidenceRequestKind(finding);
  if (kind === "visual") return ctx?.visualReviewRequired === false;
  return kind === "generic";
}

/**
 * NOT-1939: true when a blocking finding traces to a failing frozen
 * `[agent]`/untagged criterion, a demonstrated regression, or an applicable
 * Dealer gate — the only claims that may block.
 */
export function isTracedBlockingFinding(finding: ReviewerFinding, ctx?: ReviewerTraceContext): boolean {
  if (finding.severity !== "blocking") return false;
  if (finding.criterionRef?.trim()) {
    const criterion = resolveFrozenCriterion(finding.criterionRef, parseFrozenCriteria(ctx ?? {}));
    return criterion !== null && criterion.tag !== "operator" && criterion.tag !== "ci";
  }
  if (finding.basis === "regression") return Boolean(finding.diffEvidence?.trim() && finding.failedBehavior?.trim());
  if (finding.basis === "mandatory_gate") {
    const gate = canonicalDealerContractGate(finding.contractGate);
    return gate !== null && dealerGateApplies(gate, ctx);
  }
  return false;
}

/**
 * NOT-1939: demote advisory evidence findings to `non_blocking` before the
 * freeze and before routing. When demotion removes the verdict's last
 * blocker, a `changes_requested` verdict becomes `approved` — the review
 * ends on the ticket's own criteria with zero developer rounds. Escalated
 * verdicts and genuine code blockers are untouched.
 */
export function demoteUntracedEvidenceFindings(
  result: ReviewerResult,
  ctx?: ReviewerTraceContext
): ReviewerResult {
  let demotedAny = false;
  const findings = result.findings.map((f) => {
    if (!isAdvisoryEvidenceBlockingFinding(f, ctx)) return f;
    demotedAny = true;
    return { ...f, severity: "non_blocking" as const };
  });
  if (!demotedAny) return result;
  const demoted: ReviewerResult = { ...result, findings };
  if (result.verdict === "changes_requested" && !findings.some((f) => f.severity === "blocking")) {
    const { productScopeQuestion: _drop, ...rest } = demoted;
    return { ...rest, verdict: "approved" };
  }
  return demoted;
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
  ctx?: ReviewerTraceContext
): FrozenReviewState {
  let blockers: FrozenBlocker[] = [];
  let lastReviewedSha: string | null = null;
  let lastBaseSha: string | null = null;
  for (const { round, result } of reviews) {
    if (incompleteReviewReason(result)) continue;
    // NOT-1939: demote untraced evidence requests before the freeze so a
    // first-pass screenshot/evidence demand the frozen criteria never
    // required is advice from the start — never a frozen blocker.
    const normalized = normalizeReviewerResult(demoteUntracedEvidenceFindings(result, ctx));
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
        ...(f.basis ? { basis: f.basis } : {}),
        ...(f.contractGate ? { contractGate: f.contractGate } : {}),
        ...(f.criterionRef ? { criterionRef: f.criterionRef } : {}),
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
  expected: { baseSha?: string | null; headSha?: string | null } = {},
  ctx?: ReviewerTraceContext
): FrozenValidation {
  // NOT-1939: untraced evidence requests (bogus mandatory gates, evidence
  // behind [operator]/[ci] criteria, uncited rendered-evidence demands) are
  // demoted to advisory before judging — they neither invalidate the verdict
  // nor need a corrected-verdict round-trip.
  result = demoteUntracedEvidenceFindings(result, ctx);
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
    if (isTracedBlockingFinding(f, ctx)) {
      legitimate.push(f.fingerprint);
    } else {
      unsupported.push(f.fingerprint);
    }
  }
  if (unsupported.length > 0) {
    reasons.push(
      `unsupported blocking finding(s) ${unsupported.map((fp) => `"${fp}"`).join(", ")}: not an unresolved frozen blocker, a demonstrated regression (diffEvidence + failedBehavior), a failing frozen [agent] criterion (criterionRef), or a mandatory contract gate (contractGate: red-first | visual-review | ci-checks) — keep as advisory`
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
