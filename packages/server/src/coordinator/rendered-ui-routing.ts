// packages/server/src/coordinator/rendered-ui-routing.ts
//
// Rendered-UI developer routing (NOT-303/NOT-1146 follow-up): Muse Dev
// workers have no browser and no loopback in-session, so a ticket whose
// acceptance needs screenshots of a RUNNING app loops on "missing visual
// evidence" review rounds against Muse until needs_human, while the same
// ticket on Claude Dev (headless Chromium, loopback) is approved in 1-2
// rounds. This module is the pure decision layer for the two routing rules:
//
// 1. Intake (`needsRenderedUiEvidence` + `intakeDeveloperRouting`): at
//    issue create/import, a Muse Dev assignment for a ticket that needs
//    rendered evidence from a running app is reassigned to Claude Dev
//    (`BUILTIN_AGENT_CLAUDE_ID`). The reviewer is never touched, and an
//    explicit `keepDeveloper` opt-out keeps the requested developer.
// 2. Evidence-only review (`assessEvidenceOnlyReview`): a Muse-developed
//    issue whose review has zero code blockers and whose only blockers are
//    missing/invalid rendered visual evidence switches its developer to
//    Claude Dev for the next attempt (once per issue, same branch/PR).
//    The missing/invalid evidence state itself comes from the existing
//    reviewer-visual-evidence / visual-qa classification
//    (`readVisualEvidenceHold`, `readLatestVisualQa`, and the named
//    `visual QA: not run` assessment pattern, reused here via
//    `VISUAL_QA_NOT_RUN_RE`) — callers pass that state in. Per-finding text
//    classification is absence-gated: a finding counts only when it reports
//    a rendered-visual evidence noun (screenshots, Visual QA,
//    visual/rendered/browser/viewport evidence, …) as
//    missing/invalid/stale/unavailable. Bare `evidence` with no visual noun
//    never counts ("no test evidence", "missing CLI output evidence" are
//    code blockers), and rendered-defect phrasing ("button overlaps",
//    "nav overflowing", "missing viewport meta tag") never counts — a mere
//    screenshot/visual-QA mention is not missing evidence. Any code blocker (a blocking finding that is not a
//    visual-evidence blocker) disables the switch, and the reviewer is
//    never changed — never to Codex Dev
//    (`BUILTIN_AGENT_CODEX_ID`, usage-capped) either.
import { BUILTIN_AGENT_CLAUDE_ID } from "@agent-dealer/shared";
import {
  checkMuseVisualQa,
  type MuseVisualQaStatus,
} from "../adapters/muse-visual-qa.js";
import { developerVisualQaPolicy } from "./visual-qa.js";
import { VISUAL_QA_NOT_RUN_RE } from "./reviewer-visual-evidence.js";
import type { ReviewerFinding, ReviewerResult } from "./reviewer-result.js";

/** Claude Dev — the only developer target either routing rule ever assigns. */
export const RENDERED_UI_CLAUDE_DEVELOPER_ID = BUILTIN_AGENT_CLAUDE_ID;

/** Payload key marking a developer reassignment this module caused. The
 * evidence-only rule reads it back to guarantee at most one switch per issue. */
export const RENDERED_UI_DEVELOPER_SWITCH_KEY = "developerSwitch";

/** Payload value for the intake (create/import) reassignment. */
export const INTAKE_RENDERED_UI_SWITCH = "intake-rendered-ui";

/** Payload value for the evidence-only-review reassignment. */
export const EVIDENCE_ONLY_REVIEW_SWITCH = "evidence-only-review";

export interface RenderedUiIssueText {
  title?: string | null;
  description?: string | null;
  acceptanceCriteria?: string | null;
}

// ---------------------------------------------------------------------------
// Intake classifier
// ---------------------------------------------------------------------------

/** Evidence demands a ticket explicitly waives ("no screenshots required",
 * "Visual QA: not_required", "without browser evidence", …) — stripped
 * before clause scoring so negated mentions never count as demands. */
const NEGATED_EVIDENCE_PATTERNS: RegExp[] = [
  /\bvisual\s+qa\s*:\s*(not\s+required|not\s+run|unavailable|not\s+available)\b[^.\n;]*/gi,
  /\b(no|not|never|without)\s+(any\s+)?(screenshots?|visual\s+qa|visual\s+evidence|rendered\s+evidence|browser\s+evidence|viewport\s+evidence)\b(\s+(is|are|was|were))?\s*(required|needed|necessary|available)\b/gi,
  /\b(screenshots?|visual\s+qa|visual\s+evidence|rendered\s+evidence|browser\s+evidence)\s+(is\s+|are\s+)?not\s+(required|needed|necessary|available)\b/gi,
  /\bwithout\s+(screenshots?|visual\s+evidence|browser\s+evidence|visual\s+qa)\b/gi,
  /\bno\s+(browser|headless|viewport)\b[^.\n;]{0,30}?\b(required|needed|necessary)\b/gi,
];

const RUNNING_APP_RE =
  /\b(running\s+(app|application|server|backend|frontend|code)|real\s+(app|application)|live\s+(app|application)|dev\s+server|development\s+server|local\s+server|localhost|loopback|backend\s+and\s+frontend|full\s+stack\s+app|served\s+(app|page|ui|by)|against\s+the\s+app)\b/;
const SCREENSHOT_RE = /\bscreenshots?\b/;
const VISUAL_QA_RE = /\bvisual\s+qa\b/;
const VISUAL_EVIDENCE_RE = /\bvisual\s+(evidence|verification|proof|checks?)\b/;
const VIEWPORT_WORD_RE = /\bviewports?\b/;
// The mobile viewport widths the task names (375px/390px) are themselves
// viewport-evidence markers; an arbitrary px width (a CSS constraint such
// as `max-width: 1200px`) is not evidence demand on its own and needs
// evidence context (browser/viewport/running/verify) in the same clause.
const MOBILE_VIEWPORT_DIM_RE = /\b(375|390)\s?px\b|\b(375|390)x\d{3,4}\b/;
const PX_DIM_RE = /\b\d{3,4}\s?px\b/;
const WH_DIM_RE = /\b\d{3,4}\s*x\s*\d{3,4}\b/;
const BROWSER_WORD_RE = /\b(browsers?|headless|chromium)\b/;
// Evidence-production context for a bare browser/viewport/dimension/running
// mention: demanding visual proof ("verify in a browser", "capture …",
// "browser evidence"), never merely naming browser-adjacent work such as a
// flaky browser test in CI or a browser crash.
const EVIDENCE_CONTEXT_VERB_RE = /\b(verify|verification|captur\w*|evidence|qa)\b/;
const VERIFY_VERB_RE = /\b(verify|verification|check|captur\w*|demonstrat\w*|show|shows|showing)\b/;
// Imperative evidence-supply demands for screenshots. The exact form
// `attach` counts; `attached` does not — "see attached screenshot of the
// 500 error" is a reporter-supplied bug attachment, not a demand that the
// developer produce running-app evidence.
const SCREENSHOT_DEMAND_VERB_RE =
  /\b(captur\w*|attach|provid\w*|submit\w*|includ\w*|record\w*|upload\w*|add)\b/;
const RENDERED_OBJECT_RE =
  /\brendered\s+(ui|page|app|application|screen|view|interface|output|evidence|result|dashboard|chart|table|form|widget|dialog|modal|menu|layout)\b|\brendering\s+of\s+the\s+(ui|page|app|screen|dashboard)\b/;
const UNIT_MARKER_RE = /\bunit\s+tests?\b|\bunit\s+only\b|\bonly\s+unit\b|\bsnapshots?\s+tests?\b/;
const STATIC_MARKER_RE = /\bstatic\b|file:\/\//;

function clauseNeedsRenderedUiEvidence(rawClause: string): boolean {
  const c = rawClause.toLowerCase();
  if (!c.trim()) return false;

  const hasRunning = RUNNING_APP_RE.test(c);
  const hasScreenshot = SCREENSHOT_RE.test(c);
  const hasVisual =
    VISUAL_QA_RE.test(c) || VISUAL_EVIDENCE_RE.test(c);
  const hasBrowser = BROWSER_WORD_RE.test(c);
  const hasViewport = VIEWPORT_WORD_RE.test(c);
  const hasMobileDim = MOBILE_VIEWPORT_DIM_RE.test(c);
  const hasDimension = hasMobileDim || PX_DIM_RE.test(c) || WH_DIM_RE.test(c);
  const hasDesktopMobile = /\bdesktop\b/.test(c) && /\bmobile\b/.test(c);
  const hasRenderedObject = RENDERED_OBJECT_RE.test(c);
  const hasVerify = VERIFY_VERB_RE.test(c);
  const hasScreenshotDemand = SCREENSHOT_DEMAND_VERB_RE.test(c);
  // A browser mention counts only with evidence-production context in the
  // same clause — never for incidental browser work ("flaky browser test
  // in CI", "browser crash").
  const hasBrowserEvidence =
    hasBrowser &&
    (hasScreenshot ||
      hasVisual ||
      hasViewport ||
      hasDimension ||
      hasRunning ||
      EVIDENCE_CONTEXT_VERB_RE.test(c));

  // Unit-only clauses name rendered/UI subjects as test fixtures, not as
  // evidence demands ("unit test for the 375px breakpoint") — they never
  // count unless the clause also demands screenshots/visual proof or a
  // running app.
  if (UNIT_MARKER_RE.test(c) && !hasScreenshot && !hasVisual && !hasRunning) {
    return false;
  }
  // Static-only clauses (a static `file://` build or static text) are the
  // one rendered surface Muse can still serve itself; a running-app or
  // browser-server demand in the same clause overrides the static marker.
  if (STATIC_MARKER_RE.test(c) && !hasRunning && !hasBrowserEvidence) {
    return false;
  }

  // Every rule below requires evidence that must come from a running app:
  // a lone incidental mention (an attached bug-report screenshot, an
  // arbitrary px CSS width, a browser test/crash, a bare localhost API)
  // never counts on its own.
  if (hasVisual) return true;
  if (
    hasScreenshot &&
    (hasRunning ||
      hasBrowser ||
      hasViewport ||
      hasDimension ||
      hasScreenshotDemand ||
      hasDesktopMobile)
  ) {
    return true;
  }
  if (hasMobileDim) return true;
  if (
    hasDimension &&
    (hasBrowser || hasViewport || hasRunning || hasVerify || hasDesktopMobile)
  ) {
    return true;
  }
  if (hasViewport && (hasBrowser || hasRunning || hasVerify || hasRenderedObject)) {
    return true;
  }
  if (hasBrowserEvidence) return true;
  if (hasRunning && (hasVerify || hasRenderedObject || hasDesktopMobile)) return true;
  if (hasDesktopMobile) return true;
  if (
    hasRenderedObject &&
    (hasMobileDim ||
      hasDimension ||
      /\b(mobile|desktop)\b/.test(c) ||
      hasViewport ||
      hasRunning ||
      hasBrowser ||
      hasVerify)
  ) {
    return true;
  }
  return false;
}

/**
 * Pure intake classifier: true only when the issue's title/description/
 * acceptance criteria demand rendered evidence that must come from a
 * running app (screenshots with running-app/browser/viewport context,
 * 375px/390px viewports, browser verification, Visual QA against the real
 * app) — not for non-UI work, not for static/unit-only UI text whose
 * evidence is unit tests or a static build, and not for incidental
 * mentions that demand no running-app evidence (an attached bug-report
 * screenshot, an arbitrary px CSS width, a browser test or crash).
 */
export function needsRenderedUiEvidence(issue: RenderedUiIssueText | string): boolean {
  const parts =
    typeof issue === "string"
      ? [issue]
      : [issue?.title, issue?.description, issue?.acceptanceCriteria];
  const joined = parts
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n");
  if (!joined.trim()) return false;
  // Normalize compounds so `visual-qa`, `rendered-ui`, and `375px-wide`
  // score like their spaced forms, then drop negated evidence demands.
  let text = joined.replace(/[-_]/g, " ");
  for (const pattern of NEGATED_EVIDENCE_PATTERNS) {
    text = text.replace(pattern, " ");
  }
  return text
    .split(/[.\n;]+/)
    .some((clause) => clauseNeedsRenderedUiEvidence(clause));
}

// ---------------------------------------------------------------------------
// Intake decision
// ---------------------------------------------------------------------------

export interface IntakeDeveloperRouting {
  /** True when Dealer must store Claude Dev instead of the requested Muse Dev. */
  switchToClaude: boolean;
  /** Why (event payload + `issue show` audit text); null when not switching. */
  reason: string | null;
  /** Whether the intake classifier fired, regardless of opt-out/runtime. */
  classifierMatched: boolean;
  /** True when switching makes developer == reviewer (reviewer still kept). */
  developerEqualsReviewer: boolean;
}

/**
 * Decide the stored developer at create/import. Switches only when every
 * gate holds: the classifier fired, the caller did not opt out
 * (`keepDeveloper`), and the requested developer runtime takes the Muse
 * visual-QA path (`developerVisualQaPolicy`) — Muse can render static
 * `file://` builds with a headless shell but cannot produce running-app
 * evidence (loopback `listen()` is unavailable in its sandbox), so a
 * capable `checkMuseVisualQa` verdict for static builds is not a capable
 * verdict for this kind of evidence. The reviewer is returned untouched
 * by construction (this function never proposes one); when the switch
 * would make developer == reviewer the reason says so instead of ever
 * substituting Codex Dev.
 */
export function intakeDeveloperRouting(opts: {
  issue: RenderedUiIssueText;
  developerRuntime: string | null | undefined;
  reviewerAgentId?: string | null;
  keepDeveloper?: boolean;
  /** Injected verdict for tests; production probes via `checkMuseVisualQa`. */
  museVisualQa?: MuseVisualQaStatus;
}): IntakeDeveloperRouting {
  const classifierMatched = needsRenderedUiEvidence(opts.issue);
  const noSwitch: IntakeDeveloperRouting = {
    switchToClaude: false,
    reason: null,
    classifierMatched,
    developerEqualsReviewer: false,
  };
  if (!classifierMatched) return noSwitch;
  if (opts.keepDeveloper === true) return noSwitch;
  if (developerVisualQaPolicy(opts.developerRuntime) !== "muse") return noSwitch;

  const status = opts.museVisualQa ?? checkMuseVisualQa();
  const developerEqualsReviewer =
    !!opts.reviewerAgentId && opts.reviewerAgentId === RENDERED_UI_CLAUDE_DEVELOPER_ID;
  const museLimit = status.usable
    ? "its headless shell renders only static file:// builds and loopback listen is unavailable (EPERM) for a running app"
    : status.reason;
  const reason =
    `Rendered-UI evidence routing: this issue needs screenshots/viewport/browser ` +
    `evidence from a running app, which Muse Dev cannot produce in-session (${museLimit}); ` +
    `developer routed to Claude Dev (${RENDERED_UI_CLAUDE_DEVELOPER_ID}). ` +
    `Reviewer unchanged.` +
    (developerEqualsReviewer
      ? ` Developer and reviewer are now both Claude Dev; the reviewer was kept unchanged and Codex Dev was not substituted.`
      : "");
  return { switchToClaude: true, reason, classifierMatched, developerEqualsReviewer };
}

// ---------------------------------------------------------------------------
// Evidence-only review assessment
// ---------------------------------------------------------------------------

/** Evidence nouns a blocker finding can report as missing/invalid. Bare
 * `viewport`/`browser` never count alone: "missing viewport meta tag" and
 * "missing browser polyfill" are code defects, not evidence absence. */
const EVIDENCE_BLOCKER_NOUN_RE =
  /\b(screenshots?|visual\s+qa|visual\s+evidence|rendered\s+evidence|browser\s+evidence|viewport\s+evidence|screenshot\s+evidence|visual\s+verification)\b/;

/** Absence/invalidity markers for evidence. A mere mention of an evidence
 * noun ("375px screenshot shows …", "Visual QA: button overlaps …") has
 * none of these and never counts. The `no`/`without` alternatives name a
 * visual object (screenshots/visual/captures) — never bare `evidence`:
 * "no test evidence" and "missing CLI output evidence" are code blockers,
 * not missing rendered visual evidence (repair round 3). */
const EVIDENCE_ABSENCE_RE =
  /\b(missing|absent|unavailable|invalid|stale|outdated|incomplete|expired|rejected|not\s+run|not\s+provided|not\s+attached|not\s+submitted|not\s+captured|not\s+available|never\s+(captured|provided|run|taken)|failed\s+to\s+(capture|provide|run|take)|no\s+(current\s+|valid\s+|usable\s+)?(screenshots?|visual|captures?)|without\s+(screenshots?|visual|browser|captures?))\b/;

/** Rendered/code *defect* phrasing. A finding that describes a defect is a
 * code blocker even when it mentions screenshots or Visual QA — fail
 * closed so such a review never triggers the evidence-only switch. */
const RENDERED_DEFECT_RE =
  /\b(overlap\w*|overflow\w*|clip(ped|ping)?|truncat\w*|misalign\w*|broken|distort\w*|obscur\w*|unstyled|misplaced|cramped|squeezed|blank\s+(page|screen)|fails?\s+to\s+render|failing\s+to\s+render|does\s+not\s+render|not\s+rendering|hidden\s+behind|not\s+visible|meta\s+tag|polyfill|null\s+check)\b|\bwrong\s+(color|colour|layout|text|font|sizing)\b|\bincorrect\s+(color|colour|layout|text|font)\b|\bcover(s|ed|ing)?\s+the\b/;

/** Evidence-absence check over arbitrary review text (a finding's
 * title/rationale, or assessment prose). True only when the text reports
 * rendered visual evidence as missing/invalid/stale/unavailable: the
 * reused `visual QA: not run` assessment pattern
 * (`VISUAL_QA_NOT_RUN_RE` from reviewer-visual-evidence), or a
 * rendered-visual evidence noun (`EVIDENCE_BLOCKER_NOUN_RE`: screenshots,
 * Visual QA, visual/rendered/browser/viewport evidence, …) paired with an
 * absence/invalidity marker — and never when the text describes a
 * rendered/code defect. Bare `evidence` with no visual noun never counts
 * ("no test evidence", "missing CLI output evidence", "missing evidence
 * for AC2 command output" are code blockers), so a review whose only
 * blocker is non-visual evidence cannot trigger the switch. The
 * coordinator's own hold/receipt state (`readVisualEvidenceHold` /
 * `readLatestVisualQa`, passed in by callers via
 * `assessEvidenceOnlyReview`) remains the authoritative signal; this
 * text check only classifies finding/assessment prose, fail-closed. */
export function textIsVisualEvidenceBlockerText(raw: string): boolean {
  const text = (raw ?? "").toLowerCase().replace(/[-_]/g, " ");
  if (RENDERED_DEFECT_RE.test(text)) return false;
  if (VISUAL_QA_NOT_RUN_RE.test(text)) return true;
  return EVIDENCE_BLOCKER_NOUN_RE.test(text) && EVIDENCE_ABSENCE_RE.test(text);
}

/** True when one blocking finding is about missing/invalid rendered visual
 * evidence rather than code (see `textIsVisualEvidenceBlockerText`). */
export function findingIsVisualEvidenceBlocker(finding: ReviewerFinding): boolean {
  return textIsVisualEvidenceBlockerText(
    `${finding.fingerprint ?? ""} ${finding.title ?? ""} ${finding.rationale ?? ""}`
  );
}

export interface EvidenceOnlyReviewAssessment {
  /** True when zero code blockers exist and every blocker is missing/invalid
   * rendered visual evidence (or there are no findings and the coordinator /
   * assessment evidence state says the visual evidence is missing). */
  evidenceOnly: boolean;
  blockingFingerprints: string[];
  visualEvidenceFingerprints: string[];
  codeBlockingFingerprints: string[];
  coordinatorMissingOrInvalid: boolean;
  assessmentRecordsNotRun: boolean;
  assessmentIsVisualEvidence: boolean;
}

/**
 * Pure evidence-only assessment over a normalized review result plus the
 * coordinator's own evidence state (from `readVisualEvidenceHold` /
 * `readLatestVisualQa` / the reviewer's recorded `visual QA: not run`
 * assessment — computed by the caller, never re-derived from prose here).
 * A single code blocker (any blocking finding that is not a
 * visual-evidence blocker) makes the whole review not evidence-only.
 */
export function assessEvidenceOnlyReview(opts: {
  result: ReviewerResult;
  coordinatorMissingOrInvalid: boolean;
  assessmentRecordsNotRun: boolean;
  assessmentIsVisualEvidence?: boolean;
}): EvidenceOnlyReviewAssessment {
  const blocking = opts.result.findings.filter((f) => f.severity === "blocking");
  const visual = blocking.filter((f) => findingIsVisualEvidenceBlocker(f));
  const code = blocking.filter((f) => !findingIsVisualEvidenceBlocker(f));
  const everyBlockerVisual = code.length === 0;
  const assessmentIsVisualEvidence = opts.assessmentIsVisualEvidence === true;
  const hasVisualSignal =
    visual.length > 0 ||
    opts.coordinatorMissingOrInvalid ||
    opts.assessmentRecordsNotRun ||
    assessmentIsVisualEvidence;
  return {
    evidenceOnly: everyBlockerVisual && hasVisualSignal,
    blockingFingerprints: blocking.map((f) => f.fingerprint),
    visualEvidenceFingerprints: visual.map((f) => f.fingerprint),
    codeBlockingFingerprints: code.map((f) => f.fingerprint),
    coordinatorMissingOrInvalid: opts.coordinatorMissingOrInvalid,
    assessmentRecordsNotRun: opts.assessmentRecordsNotRun,
    assessmentIsVisualEvidence,
  };
}

/** True when any prior workflow event already records a rendered-UI
 * developer switch for the issue (either rule) — the once-per-issue guard
 * for the evidence-only switch, durable across manual agent swaps. */
export function hasRenderedUiDeveloperSwitch(
  events: ReadonlyArray<{ payloadJson: string | null }>
): boolean {
  for (const event of events) {
    if (!event.payloadJson) continue;
    try {
      const payload = JSON.parse(event.payloadJson) as Record<string, unknown>;
      if (
        payload[RENDERED_UI_DEVELOPER_SWITCH_KEY] === INTAKE_RENDERED_UI_SWITCH ||
        payload[RENDERED_UI_DEVELOPER_SWITCH_KEY] === EVIDENCE_ONLY_REVIEW_SWITCH
      ) {
        return true;
      }
    } catch {
      // Unreadable payloads cannot prove a prior switch.
    }
  }
  return false;
}
