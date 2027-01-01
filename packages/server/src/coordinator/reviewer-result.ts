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
  /**
   * NOT-1939: the frozen acceptance criterion this blocking finding traces
   * to — the criterion's exact text (tag included) from the task snapshot.
   * Validation checks it against the frozen criteria: a match on an
   * `[agent]` (or untagged) criterion may block; a match on an `[operator]`
   * or `[ci]` criterion is gate-owned advice; no match is untraced.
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
  /** NOT-1939: the frozen criterion / Dealer gate the blocker traced to, when cited. */
  criterionRef?: string;
  contractGate?: string;
  basis?: "regression" | "mandatory_gate";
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
 * NOT-1939: the coordinator-known trace context a blocking finding is
 * checked against — the frozen criteria from the task snapshot plus which
 * Dealer-computed gates actually apply to this review. Supplied by the
 * caller (reviewer effect / commands routing) from the snapshot and the
 * effective visual-review requirement; absent keeps every legacy NOT-1901
 * behavior byte-for-byte.
 */
export interface BlockingTraceContext {
  /** Frozen acceptance-criterion texts (tag included when the ticket tags them). */
  criteria?: readonly string[];
  /** The frozen acceptance-criteria text the criteria were parsed from. */
  acceptanceCriteria?: string;
  /** Effective Dealer visual-review requirement for this head. */
  visualReviewRequired?: boolean;
  /** Whether the red-first gate applies to this contract (feature / bug fix). */
  redFirstGateApplies?: boolean;
}

function normalizeCriterionText(text: string): string {
  return text
    .trim()
    .replace(/^[-*+]\s*\[[ xX]?\]\s*/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/\\([\[\]])/g, "$1")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/** The `[agent]` / `[ci]` / `[operator]` tag a criterion carries, if any. */
export function criterionTagOf(text: string): "agent" | "ci" | "operator" | null {
  const trimmed = text.trim();
  const trailing = trimmed.match(/\\?\[(agent|ci|operator)\\?\]\s*$/i);
  if (trailing) return trailing[1]!.toLowerCase() as "agent" | "ci" | "operator";
  const leading = trimmed.match(/^(?:[-*]\s*\[[ xX]?\]\s*)?\\?\[(agent|ci|operator)\\?\](?:\s+|$)/i);
  if (leading) return leading[1]!.toLowerCase() as "agent" | "ci" | "operator";
  return null;
}

/**
 * NOT-1939: the frozen criterion texts of a task snapshot — the structured
 * contract criteria when present, else the acceptance-criteria checklist
 * lines, else its non-empty prose lines. Pure and shared by the prompt
 * (which shows reviewers what to cite) and validation (which checks cites).
 */
export function frozenCriteriaFromSnapshot(snapshot: {
  acceptanceCriteria: string;
  executionContract?: { acceptanceCriteria?: ReadonlyArray<{ text: string }> } | null;
}): string[] {
  const texts: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    const key = normalizeCriterionText(text);
    if (!key || seen.has(key)) return;
    seen.add(key);
    texts.push(text);
  };
  for (const criterion of snapshot.executionContract?.acceptanceCriteria ?? []) push(criterion.text);
  const lines = (snapshot.acceptanceCriteria ?? "").split("\n");
  const checkboxTexts = lines
    .map((line) => line.match(/^[-*]\s*\[[ xX]?\]\s*(.*)$/)?.[1])
    .filter((t): t is string => Boolean(t?.trim()));
  for (const text of checkboxTexts) push(text);
  if (texts.length === 0) {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || /^evidence\s*:/i.test(trimmed)) continue;
      push(trimmed.replace(/^[-*+]\s+/, ""));
    }
  }
  return texts;
}

/**
 * The frozen criterion a reference names, or undefined. Exact only
 * (tag-stripped, trailing punctuation ignored): the prompt requires the
 * criterion's exact text in `criterionRef`, so a reference that merely
 * contains a criterion plus an unrelated demand (e.g. the criterion
 * followed by "; provide screenshots") names no criterion and traces
 * nothing — substring matching would let that demand block.
 */
export function matchFrozenCriterion(
  ref: string,
  criteria: readonly string[] | undefined
): string | undefined {
  const needle = normalizeCriterionText(ref);
  if (!needle || !criteria?.length) return undefined;
  const stripTag = (normalized: string) =>
    normalized
      .replace(/\s*\\?\[(agent|ci|operator)\\?\]\s*$/, "")
      .replace(/[.;:]\s*$/, "")
      .trim();
  for (const criterion of criteria) {
    const candidate = normalizeCriterionText(criterion);
    if (candidate === needle || stripTag(candidate) === stripTag(needle)) return criterion;
  }
  return undefined;
}

const RED_FIRST_GATES = new Set(["red-first", "red-first-proof", "red-first-gate", "redfirst", "red-first-proof-gate"]);
const VISUAL_REVIEW_GATES = new Set([
  "visual-review", "required-visual-review", "dealer-visual-review", "visual-review-gate", "required-visual",
]);
const CI_GATES = new Set(["ci", "ci-checks", "required-ci", "required-ci-checks", "ci-gate", "required-checks"]);

/** The Dealer-computed gate a `contractGate` names, or null for free text naming none. */
export function recognizedDealerGate(
  contractGate: string | undefined
): "red-first" | "visual-review" | "ci" | null {
  if (!contractGate?.trim()) return null;
  const normalized = contractGate.trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "");
  if (RED_FIRST_GATES.has(normalized)) return "red-first";
  if (VISUAL_REVIEW_GATES.has(normalized)) return "visual-review";
  if (CI_GATES.has(normalized)) return "ci";
  return null;
}

// Two demotable shapes, both untraced (traced findings never reach here):
// 1. Rendered-visual evidence requests (screenshot/rendered/visual/
//    capture/viewport + a request/absence marker), mirroring
//    rendered-ui-routing's EVIDENCE_BLOCKER_NOUN_RE.
// 2. Non-visual evidence requests for artifacts produced by running the
//    system rather than by editing the diff — live run logs, recordings,
//    videos, transcripts, live-session output — phrased as a supply
//    request or an absence ("Provide live Orca run logs"). Frozen
//    criteria that require no such artifact cannot be blocked on it.
//    Repo-producible artifacts stay code blockers when they are the
//    artifact asked for (a missing regression test, missing CLI/command
//    output — see rendered-ui-routing repair round 3), as do demonstrated
//    defects in the diff; those block uncited exactly as before. The
//    exemption is scoped to the artifact asked for: merely mentioning
//    tests elsewhere in the rationale does not rescue a run-log request.
const EVIDENCE_NOUN_RE = /screenshot|rendered|visual|capture|viewport/i;
const EVIDENCE_REQUEST_RE =
  /\b(missing|unavailable|pending|needed|needs|need|provide|supply|request|please|without|lack|absent|absence|synthetic|must show|not provided|no usable|no real)\b/i;
const RUN_ARTIFACT_RE =
  /\b(logs?|recordings?|videos?|transcripts?|live\s+(?:\w+\s+){0,3}?(run|session|output|demo|demonstration|evidence|logs?)|run\s+(?:logs?|output|session)|session\s+(?:logs?|output|recordings?)|terminal\s+(output|transcript|logs?)|console\s+output|screen\s+recordings?)\b/i;
const EVIDENCE_ARTIFACT_RE = /\b(evidence|proof|demonstration|logs?|recordings?|videos?|transcripts?)\b/i;
const SUPPLY_REQUEST_RE =
  /\b(provide|supply|attach|include|produce|paste|share|upload|record|capture)\w*/i;
const ABSENCE_REQUEST_RE =
  /\b(missing|unavailable|pending|needed|needs|need|lack\w*|absent|absence|without|not\s+provided|no\s+usable|no\s+real)\b/i;
const REPO_ARTIFACT_RE =
  /\b(regression\s+tests?|unit\s+tests?|tests?|cli\s+output|command\s+output)\b/i;
const DEMONSTRATED_DEFECT_RE =
  /\b(crash\w*|throws?|throwing|broken|overflow\w*|overlap\w*|misalign\w*|truncat\w*|null\s+check|does\s+not\s+render|not\s+rendering|blank\s+(page|screen)|fails?\s+to\s+render)\b/i;

/**
 * NOT-1939: a finding that asks for evidence (rendered or run-produced:
 * a screenshot, a capture, live run logs, a recording) rather than
 * demonstrating a defect in the diff itself.
 */
export function isEvidenceRequestFinding(f: ReviewerFinding): boolean {
  const text = `${f.fingerprint} ${f.title} ${f.rationale}`;
  if (EVIDENCE_NOUN_RE.test(text) && EVIDENCE_REQUEST_RE.test(text)) return true;
  const requested =
    SUPPLY_REQUEST_RE.test(text) || ABSENCE_REQUEST_RE.test(text) || EVIDENCE_REQUEST_RE.test(text);
  if (!requested) return false;
  // A demonstrated defect that merely mentions the artifact ("logs show
  // the handler crashes") keeps blocking; an imperative supply request
  // for the artifact ("provide live run logs") is advice even when it
  // names the failure it wants evidenced.
  if (DEMONSTRATED_DEFECT_RE.test(text) && !SUPPLY_REQUEST_RE.test(text)) return false;
  // A run-produced artifact (live run logs/output, a recording, a
  // transcript) is advice regardless of any repo artifact the rationale
  // also mentions — "the frozen criteria are fixture tests only; provide
  // live Orca run logs" still asks only for the unproducible artifact.
  // The repo-artifact exemption below applies when the artifact asked
  // for IS the repo-producible one (a regression test, CLI output).
  if (RUN_ARTIFACT_RE.test(text)) return true;
  if (REPO_ARTIFACT_RE.test(text)) return false;
  return EVIDENCE_ARTIFACT_RE.test(text);
}

/**
 * NOT-1939 repair round 4: the evidence kinds a text asks for or requires.
 * Specific kinds (visual, run-produced) must match specifically; a bare
 * generic "evidence/proof" ask is satisfied by any kind the criterion
 * itself requires.
 */
function evidenceKindsOf(text: string): Set<"visual" | "run" | "evidence"> {
  const kinds = new Set<"visual" | "run" | "evidence">();
  if (EVIDENCE_NOUN_RE.test(text)) kinds.add("visual");
  if (RUN_ARTIFACT_RE.test(text)) kinds.add("run");
  if (EVIDENCE_ARTIFACT_RE.test(text)) kinds.add("evidence");
  return kinds;
}

/**
 * NOT-1939 repair round 4: an exact criterion cite traces an evidence
 * request only when the cited criterion itself requires that evidence.
 * A finding asking for "real rendered Orca screenshots" beside an exact
 * cite of a fixture-test criterion demands evidence the criterion never
 * required — the cite is accurate but the demand is unrelated, so the
 * finding is advice, exactly as if it were uncited.
 */
function criterionRequiresRequestedEvidence(criterion: string, f: ReviewerFinding): boolean {
  const needed = evidenceKindsOf(`${f.fingerprint} ${f.title} ${f.rationale}`);
  const offered = evidenceKindsOf(criterion);
  const specific = [...needed].filter((kind) => kind !== "evidence");
  if (specific.length > 0) return specific.every((kind) => offered.has(kind));
  return offered.size > 0;
}

/**
 * NOT-1939: true when a blocking finding traces to a frozen `[agent]` (or
 * untagged) criterion the Builder can satisfy, a demonstrated regression,
 * or a Dealer-computed gate that actually applies (red-first, required
 * visual review, required CI checks). A cite of an `[operator]`/`[ci]`
 * criterion traces to a gate-owned criterion and is NOT traced here.
 */
export function isTracedBlockingFinding(f: ReviewerFinding, context: BlockingTraceContext): boolean {
  if (f.basis === "regression" && f.diffEvidence?.trim() && f.failedBehavior?.trim()) return true;
  if (
    (f.fingerprint === "red-first-proof-missing" || f.fingerprint === "red-first-proof-weak") &&
    context.redFirstGateApplies !== false
  ) {
    return true;
  }
  const criteria = context.criteria?.length
    ? context.criteria
    : context.acceptanceCriteria
      ? frozenCriteriaFromSnapshot({ acceptanceCriteria: context.acceptanceCriteria })
      : undefined;
  const tracedByCriterion = (matched: string): boolean => {
    const tag = criterionTagOf(matched);
    if (tag === "ci" || tag === "operator") return false;
    // Repair round 4: an evidence request traces only when the cited
    // criterion itself requires that evidence (see above).
    return !(isEvidenceRequestFinding(f) && !criterionRequiresRequestedEvidence(matched, f));
  };
  if (f.criterionRef?.trim()) {
    const matched = matchFrozenCriterion(f.criterionRef, criteria);
    if (!matched) return false;
    return tracedByCriterion(matched);
  }
  if (f.basis === "mandatory_gate") {
    const gate = recognizedDealerGate(f.contractGate);
    if (gate === "red-first") return context.redFirstGateApplies !== false;
    if (gate === "visual-review") return context.visualReviewRequired !== false;
    if (gate === "ci") return true;
    // A contractGate naming a frozen criterion traces the same way a
    // criterionRef does; anything else is free text naming no gate.
    if (f.contractGate?.trim()) {
      const matched = matchFrozenCriterion(f.contractGate, criteria);
      if (matched) return tracedByCriterion(matched);
    }
    return false;
  }
  return false;
}

/**
 * NOT-1939: true when a blocking finding must be demoted to advisory under
 * the trace context — an untraced evidence request, an evidence request
 * behind an `[operator]`/`[ci]` criterion, a bogus criterion cite, or a
 * `mandatory_gate` cite naming no frozen criterion or Dealer gate. Plain
 * defect findings with no cite keep their legacy blocking force (the
 * prompt now instructs reviewers to cite; uncited defects are unchanged).
 */
export function shouldDemoteBlockingFinding(f: ReviewerFinding, context: BlockingTraceContext): boolean {
  if (f.severity !== "blocking") return false;
  if (isTracedBlockingFinding(f, context)) return false;
  if (f.criterionRef?.trim()) return true;
  if (f.basis === "mandatory_gate") return true;
  return isEvidenceRequestFinding(f);
}

/**
 * NOT-1939: demote every `shouldDemoteBlockingFinding` finding to
 * `non_blocking` (visible advice, never a developer round, never frozen).
 * A `changes_requested` verdict left with no blocking finding approves.
 * Without a trace context the result is returned unchanged (legacy calls).
 */
export function demoteUntracedBlockingFindings(
  result: ReviewerResult,
  context?: BlockingTraceContext | null
): ReviewerResult {
  if (!context) return result;
  let demotedAny = false;
  const findings = result.findings.map((f) => {
    if (!shouldDemoteBlockingFinding(f, context)) return f;
    demotedAny = true;
    return { ...f, severity: "non_blocking" as const };
  });
  if (!demotedAny) return result;
  const verdict =
    result.verdict === "changes_requested" && !findings.some((f) => f.severity === "blocking")
      ? ("approved" as const)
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
  traceContext?: BlockingTraceContext | null
): FrozenReviewState {
  let blockers: FrozenBlocker[] = [];
  let lastReviewedSha: string | null = null;
  let lastBaseSha: string | null = null;
  for (const { round, result } of reviews) {
    if (incompleteReviewReason(result)) continue;
    // NOT-1939: demote before the freeze — an untraced evidence request is
    // never frozen, so it can never anchor a repair loop in later rounds.
    const normalized = demoteUntracedBlockingFindings(normalizeReviewerResult(result), traceContext);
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
        ...(f.criterionRef ? { criterionRef: f.criterionRef } : {}),
        ...(f.contractGate ? { contractGate: f.contractGate } : {}),
        ...(f.basis ? { basis: f.basis } : {}),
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
  traceContext?: BlockingTraceContext | null
): FrozenValidation {
  const reasons: string[] = [];
  if (expected.headSha && result.headSha !== expected.headSha) {
    reasons.push(`stale headSha "${result.headSha}" does not match the reviewed head "${expected.headSha}"`);
  }
  if (expected.baseSha && result.baseSha !== expected.baseSha) {
    reasons.push(`stale baseSha "${result.baseSha}" does not match the reviewed base "${expected.baseSha}"`);
  }
  if (frozen.length === 0) {
    // NOT-1939: with a trace context, untraced evidence findings are
    // advisory here too (never legitimate blockers); without one the
    // legacy shape stands.
    const effective = demoteUntracedBlockingFindings(result, traceContext);
    return {
      valid: reasons.length === 0,
      reasons,
      legitimateBlockingFingerprints: traceContext
        ? effective.findings.filter((f) => f.severity === "blocking").map((f) => f.fingerprint)
        : [],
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
  // NOT-1939: untraced evidence findings demote to advisory before this
  // judgment — an `approved` verdict carrying only such a finding is not
  // contradictory (the demoted finding is advice on an approval).
  const demotedResult = demoteUntracedBlockingFindings(result, traceContext);
  if (result.verdict === "approved" && demotedResult.findings.some((f) => f.severity === "blocking")) {
    reasons.push(
      `approved verdict contradicts its blocking finding(s) ${demotedResult.findings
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

  const normalized = normalizeReviewerResult(demotedResult);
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
    } else if (traceContext ? isTracedBlockingFinding(f, traceContext) : f.basis === "mandatory_gate" && f.contractGate?.trim()) {
      // NOT-1939: with a trace context a mandatory_gate cite must name a
      // recognized Dealer gate or a frozen [agent] criterion; a traced
      // criterionRef (no basis) legitimates the same way.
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
