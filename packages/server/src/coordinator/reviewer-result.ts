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
   * `mandatory_gate` requires `contractGate` naming a frozen criterion or a
   * Dealer gate (see {@link BlockingTraceContext}). Absent on pre-freeze and
   * legacy findings — a repeated slug alone never supplies a basis.
   */
  basis: z.enum(["regression", "mandatory_gate"]).optional(),
  diffEvidence: z.string().optional(),
  failedBehavior: z.string().optional(),
  contractGate: z.string().optional(),
  /**
   * NOT-1939: the exact text of the frozen acceptance criterion this finding
   * traces to. Checked against the task snapshot at validation: only a
   * Builder-satisfiable (`[agent]`/untagged) criterion may block; a reference
   * to an `[operator]`/`[ci]` criterion, or to no frozen criterion at all,
   * keeps the finding advisory.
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
 * NOT-1939: what a blocking finding may trace to, computed by the coordinator
 * from the frozen task snapshot and the effective visual-review requirement.
 * Absent entirely (legacy callers/tests) keeps the NOT-1901 behaviour
 * byte-for-byte; present, a blocking finding blocks only when it traces to a
 * Builder-satisfiable frozen criterion (`[agent]`/untagged, via `criterionRef`
 * or an exact `contractGate`) or to an applicable Dealer gate (red-first proof,
 * the required visual review, or the required `[ci]` checks). Evidence behind
 * an `[operator]`/`[ci]` criterion is owned by the operator_verification/CI
 * gates and stays advisory.
 */
export interface BlockingTraceContext {
  /** Frozen criterion texts, tags included (e.g. `"... [agent]"`). */
  criteria?: readonly string[];
  /** Effective required-visual-review flag (`effectiveReviewerVisualReviewRequirement`). */
  visualReviewRequired?: boolean;
  /** The red-first gate applies (feature/bug-fix contract). */
  redFirstGateApplies?: boolean;
  /** Required `[ci]` checks exist for this issue. */
  ciGateRequired?: boolean;
}

type CriterionKind = "agent" | "operator" | "ci";

// Tag classification mirrors operator-criteria.ts (trailing tag decides,
// escaped brackets tolerated; a leading `[ci]` counts unless a trailing
// `[agent]`/`[operator]` tag decides otherwise). Duplicated here so this
// pure module never imports the snapshot/DB readers.
const TRACE_TRAILING_OPERATOR_RE = /\\?\[operator\\?\]\s*$/i;
const TRACE_TRAILING_CI_RE = /\\?\[ci\\?\]\s*$/i;
const TRACE_TRAILING_OTHER_RE = /\\?\[(?:agent|operator)\\?\]\s*$/i;
const TRACE_LEADING_CI_RE = /^(?:[-*]\s*\[[ xX]?\]\s*)?\\?\[ci\\?\](?:\s+|$)/i;

function traceCriterionKind(text: string): CriterionKind {
  const trimmed = text.trim();
  if (TRACE_TRAILING_OPERATOR_RE.test(trimmed)) return "operator";
  if (TRACE_TRAILING_CI_RE.test(trimmed)) return "ci";
  if (TRACE_TRAILING_OTHER_RE.test(trimmed)) return "agent";
  if (TRACE_LEADING_CI_RE.test(trimmed)) return "ci";
  return "agent";
}

function normalizeCriterionForMatch(text: string): string {
  return text
    .trim()
    .replace(/^[-*]\s*\[[ xX]?\]\s*/, "")
    .replace(/\\?\[(?:agent|ci|operator)\\?\]\s*$/i, "")
    .replace(/\s+/g, " ")
    .replace(/[.;]+$/, "")
    .trim()
    .toLowerCase();
}

/** The frozen criterion `ref` names (exact text modulo tag/whitespace/case), or null. */
function traceCriterionKindForRef(
  ref: string,
  criteria: readonly string[]
): CriterionKind | null {
  const needle = normalizeCriterionForMatch(ref);
  if (!needle) return null;
  for (const criterion of criteria) {
    if (normalizeCriterionForMatch(criterion) === needle) return traceCriterionKind(criterion);
  }
  return null;
}

/** Dealer mandatory gates a `mandatory_gate` finding may name, normalized. */
const RED_FIRST_GATE_NAMES = ["red-first", "red-first-proof", "red first", "red-first proof"];
const VISUAL_REVIEW_GATE_NAMES = [
  "required-visual-review",
  "visual-review",
  "required visual review",
  "visual review",
  "dealer-visual-review",
];
const CI_GATE_NAMES = ["required-ci-checks", "required ci checks", "ci-checks", "ci checks", "required-ci"];

function normalizeGateName(raw: string): string {
  return raw.trim().toLowerCase().replace(/_/g, "-").replace(/\s+/g, " ").replace(/[.\s]+$/, "");
}

function gateNameMatches(normalizedGate: string, names: readonly string[]): boolean {
  return names.some((name) => normalizedGate === name || normalizedGate.includes(name));
}

type DealerGate = "red_first" | "visual_review" | "ci";

/** The Dealer gate `contractGate` names, or null when it names none. */
function dealerGateForContractGate(contractGate: string): DealerGate | null {
  const normalized = normalizeGateName(contractGate);
  if (!normalized) return null;
  if (gateNameMatches(normalized, RED_FIRST_GATE_NAMES)) return "red_first";
  if (gateNameMatches(normalized, VISUAL_REVIEW_GATE_NAMES)) return "visual_review";
  if (gateNameMatches(normalized, CI_GATE_NAMES)) return "ci";
  return null;
}

function dealerGateApplies(gate: DealerGate, ctx: BlockingTraceContext): boolean {
  switch (gate) {
    case "red_first":
      return ctx.redFirstGateApplies !== false;
    case "visual_review":
      return ctx.visualReviewRequired === true;
    case "ci":
      return ctx.ciGateRequired !== false;
  }
}

/**
 * NOT-1939 trace classification of one blocking finding under `ctx`:
 * - `traced` — may block: a demonstrated regression, a reference to a frozen
 *   `[agent]`/untagged criterion, or `mandatory_gate` naming an applicable
 *   Dealer gate (the red-first-proof fingerprints count when that gate applies).
 * - `advisory` — cites a frozen criterion/gate that does not make it a
 *   blocker: an `[operator]`/`[ci]` criterion (its gate owns the evidence),
 *   a criterion reference naming no frozen criterion, or a `mandatory_gate`
 *   whose `contractGate` names no frozen criterion or Dealer gate, or names
 *   a gate that does not apply here.
 * - `untraced` — carries no trace at all (legacy findings). Callers keep the
 *   NOT-1901 handling for these, except visual-evidence requests when visual
 *   review is not required, which demote below.
 */
export type BlockingTraceClass = "traced" | "advisory" | "untraced";

export function classifyBlockingFinding(f: ReviewerFinding, ctx: BlockingTraceContext): BlockingTraceClass {
  if (f.basis === "regression" && f.diffEvidence?.trim() && f.failedBehavior?.trim()) return "traced";
  const criteria = ctx.criteria ?? [];
  const criterionRef = f.criterionRef?.trim();
  if (criterionRef && criteria.length > 0) {
    const kind = traceCriterionKindForRef(criterionRef, criteria);
    if (kind === "agent") return "traced";
    // An [operator]/[ci] criterion is gate-owned evidence; a reference
    // naming no frozen criterion traces to nothing.
    return "advisory";
  }
  const contractGate = f.contractGate?.trim();
  if (contractGate) {
    if (criteria.length > 0) {
      const kind = traceCriterionKindForRef(contractGate, criteria);
      if (kind === "agent") return "traced";
      if (kind) return "advisory";
    }
    const gate = dealerGateForContractGate(contractGate);
    if (gate && dealerGateApplies(gate, ctx)) return "traced";
    // A mandatory_gate claim naming no applicable frozen criterion or
    // Dealer gate (NOT-1939: free text such as "visual evidence" when the
    // required visual review does not apply) is advice, not a blocker.
    if (f.basis === "mandatory_gate") return "advisory";
  }
  if (
    ctx.redFirstGateApplies === true &&
    (f.fingerprint === "red-first-proof-missing" || f.fingerprint === "red-first-proof-weak")
  ) {
    return "traced";
  }
  return "untraced";
}

/** Rendered-defect phrasing is a code finding, never a missing-evidence request. */
const TRACE_RENDERED_DEFECT_RE =
  /\b(overlap\w*|overflow\w*|clip(ped|ping)?|truncat\w*|misalign\w*|broken|distort\w*|obscur\w*|unstyled|misplaced|cramped|squeezed|blank\s+(page|screen)|fails?\s+to\s+render|failing\s+to\s+render|does\s+not\s+render|not\s+rendering|hidden\s+behind|not\s+visible|meta\s+tag|polyfill)\b|\bwrong\s+(color|colour|layout|text|font|sizing)\b|\bincorrect\s+(color|colour|layout|text|font)\b/;
const TRACE_VISUAL_EVIDENCE_NOUN_RE =
  /\b(screenshots?|visual\s+qa|visual\s+evidence|rendered\s+evidence|browser\s+evidence|viewport\s+evidence|screenshot\s+evidence|visual\s+verification|rendered)\b/;
const TRACE_EVIDENCE_REQUEST_RE =
  /\b(missing|absent|unavailable|invalid|stale|incomplete|not\s+run|not\s+provided|not\s+captured|not\s+available|required|require|attach\w*|captur\w*|provid\w*|submit\w*|must|need\w*|without|no\s+(current\s+|valid\s+)?(screenshots?|visual|captures?))\b/;

/**
 * NOT-1939: true when the finding asks for rendered visual evidence (the
 * NOT-1921 shape: "real rendered ... screenshots required", attach/capture
 * demands, missing visual QA) rather than describing a defect in the diff.
 * Fail-closed like rendered-ui-routing's classifier: defect phrasing and a
 * bare evidence mention never count.
 */
export function findingIsVisualEvidenceRequest(f: ReviewerFinding): boolean {
  const text = `${f.fingerprint ?? ""} ${f.title ?? ""} ${f.rationale ?? ""}`.toLowerCase().replace(/[-_]/g, " ");
  if (TRACE_RENDERED_DEFECT_RE.test(text)) return false;
  return TRACE_VISUAL_EVIDENCE_NOUN_RE.test(text) && TRACE_EVIDENCE_REQUEST_RE.test(text);
}

/**
 * NOT-1939: demote blocking findings that trace to no frozen criterion or
 * Dealer gate to visible `non_blocking` advice — advisory-classified
 * findings, and untraced visual-evidence requests when Dealer's required
 * visual review does not apply. When no blocking finding remains a
 * `changes_requested` verdict becomes `approved` (the exit-predicate shape:
 * zero developer rounds). Untraced non-evidence findings keep their
 * NOT-1901 handling (freeze on first review, corrected verdict later), and
 * fingerprints in `exemptFingerprints` (the frozen set) are never demoted.
 * Without `ctx` the result is returned unchanged (legacy behaviour).
 */
export function demoteUntracedBlockingFindings(
  result: ReviewerResult,
  ctx?: BlockingTraceContext | null,
  opts: { exemptFingerprints?: ReadonlySet<string> | readonly string[] } = {}
): ReviewerResult {
  if (!ctx) return result;
  const exempt = new Set(opts.exemptFingerprints ?? []);
  let demotedAny = false;
  const findings = result.findings.map((f) => {
    if (f.severity !== "blocking" || exempt.has(f.fingerprint)) return f;
    const cls = classifyBlockingFinding(f, ctx);
    const demotable =
      cls === "advisory" ||
      (cls === "untraced" && ctx.visualReviewRequired === false && findingIsVisualEvidenceRequest(f));
    if (!demotable) return f;
    demotedAny = true;
    return { ...f, severity: "non_blocking" as const };
  });
  // Only a verdict whose blockers were demoted here flips to approved — a
  // findings-free `changes_requested` keeps its legacy route (round-limit
  // exhaustion), it did not ask for evidence beyond the criteria.
  const verdict =
    demotedAny && result.verdict === "changes_requested" && !findings.some((f) => f.severity === "blocking")
      ? "approved"
      : result.verdict;
  return { ...result, findings, verdict };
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
  ctx?: BlockingTraceContext
): FrozenReviewState {
  let blockers: FrozenBlocker[] = [];
  let lastReviewedSha: string | null = null;
  let lastBaseSha: string | null = null;
  for (const { round, result } of reviews) {
    if (incompleteReviewReason(result)) continue;
    // NOT-1939: demote before the freeze so an evidence request the frozen
    // criteria do not require is never frozen as a real blocker — not even
    // when it arrives in the first substantive review.
    const normalized = normalizeReviewerResult(demoteUntracedBlockingFindings(result, ctx));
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
  expected: { baseSha?: string | null; headSha?: string | null } = {},
  ctx?: BlockingTraceContext
): FrozenValidation {
  const reasons: string[] = [];
  // NOT-1939: judge the demoted verdict — a blocking finding tracing to no
  // frozen [agent] criterion or applicable Dealer gate is advisory here too
  // (never legitimate, never unsupported), in later reviews alike. Frozen
  // fingerprints are exempt: their dispositions decide, not the trace.
  const effective = demoteUntracedBlockingFindings(result, ctx, {
    exemptFingerprints: frozen.map((b) => b.fingerprint),
  });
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
      advisoryFingerprints: effective.findings.filter((f) => f.severity === "non_blocking").map((f) => f.fingerprint),
    };
  }

  // NOT-1901 repair: judge the RAW verdict, not its normalization. An
  // `approved` verdict carrying a blocking finding is contradictory on its
  // face — normalizeReviewerResult would rewrite it to `changes_requested`
  // and an unresolved frozen blocker would then read as a legitimate repair
  // request, spending a developer round on a verdict that never validly
  // requested changes. It must take the corrected-verdict path instead.
  // NOT-1939: findings demoted to advisory above no longer contradict an
  // approval — only findings still blocking after demotion do.
  if (effective.verdict === "approved" && effective.findings.some((f) => f.severity === "blocking")) {
    reasons.push(
      `approved verdict contradicts its blocking finding(s) ${effective.findings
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

  const normalized = normalizeReviewerResult(effective);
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
    } else if (ctx) {
      // NOT-1939: with a trace context, a still-blocking new finding is
      // legitimate only when it traces to a frozen [agent] criterion or an
      // applicable Dealer gate. (Advisory-classified findings were demoted
      // above and already landed in `advisory`.)
      if (classifyBlockingFinding(f, ctx) === "traced") legitimate.push(f.fingerprint);
      else unsupported.push(f.fingerprint);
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
