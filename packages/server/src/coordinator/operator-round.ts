// packages/server/src/coordinator/operator-round.ts
//
// NOT-961: the one automatic operator round. When the last allowed review still ends
// without approval, routing (routing.ts `operator_round`) queues a fresh developer
// session on the configured developer runtime — same branch, current PR head, frozen
// criteria, every last-review finding. That session classifies each finding, fixes only
// reproducible blocking defects once, validates locally and ends with a structured
// ````operator-round block. This module:
//   - parses and evaluates that report against the carried findings and the
//     coordinator-verified head (never trusting a failed validation or an unresolved
//     blocker as success),
//   - stops safely (one needs_human action, one plain question) on an exception,
//   - files each coding non-blocker once as a linked follow-up (resumable, IDs
//     persisted before completion and reused on replay), and records each
//     operator-only non-blocker once on the parent issue's round handoff
//     (NOT-1757: redacted, keyed by finding fingerprint — no file, no child),
//   - hands the validated head to the existing guarded merge policy.
import { lastReportObject, sessionBlocks, tryParseJson, type SessionFence } from "../runners/session-report.js";
import { z } from "zod";
import {
  OperatorRoundReport,
  validationCommandsPair,
  type ExecutionContractV1,
  type Issue,
  type OperatorException,
  type OperatorFindingResult,
} from "@agent-dealer/shared";
import { getDb } from "../db/index.js";
import { getIssue, listIssues, transitionIssue } from "../repository/issues.js";
import { appendWorkflowEvent, getActiveWorkflowInstance } from "../repository/workflow-events.js";
import { createHumanAction, getHumanAction } from "../repository/human-actions.js";
import {
  getOperatorFollowUp,
  getOperatorRoundForIssue,
  linkOperatorFollowUp,
  listOperatorFollowUps,
  OPERATOR_REPLACEMENT_KEY,
  reserveOperatorFollowUpKey,
  updateOperatorRound,
  type OperatorCarriedFinding,
  type OperatorRound,
} from "../repository/operator-rounds.js";
import { operatorIntake } from "./operator-intake.js";
import { redactOperatorReport, redactProposal, redactSensitive } from "./operator-redact.js";

export { redactOperatorReport, redactSensitive };
import { AUTO_MERGE_INTENT, finalizeAutoMerge, recordMergeApproval } from "./auto-merge.js";
import {
  OPERATOR_VERIFICATION_RESPONSE_OPTIONS,
  ciCriteriaForSnapshot,
  isCiOwnedCommand,
  isOperatorOnly,
  operatorVerificationRequestId,
  snapshotAcceptanceCriteria,
  snapshotExecutionContract,
  type OperatorCriterion,
} from "./operator-criteria.js";
import { DEFAULT_VISUAL_QA_VIEWPORTS } from "./visual-qa.js";

/** Work-item payload marker for the operator developer item (and its infra retries). */
export const OPERATOR_ROUND_PAYLOAD_KEY = "operatorRound";
/** Human-action evidence key for a hold raised by the operator round. */
export const OPERATOR_ROUND_EVIDENCE_KEY = "operatorRound";
/** Follow-up filing is retried by recovery this many times before it holds for a human. */
export const MAX_OPERATOR_FILING_ATTEMPTS = 3;
/** Issue intent while follow-ups are filed (recovery re-drives issues parked on it). */
export const OPERATOR_FILING_INTENT = "Operator round: filing follow-ups";

export function isOperatorRoundPayload(payloadJson: string | null | undefined): boolean {
  if (!payloadJson) return false;
  try {
    return (JSON.parse(payloadJson) as Record<string, unknown>)[OPERATOR_ROUND_PAYLOAD_KEY] === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Report parsing + evaluation (pure)

/**
 * NOT-991: renders one schema issue as `findings[0].followUp: expected object,
 * received null` — the failing field path plus type names only. Never the raw
 * Zod message or any payload value, so a malformed report cannot echo session
 * text (which may carry secrets) into the hold reason.
 */
function formatOperatorReportIssue(issue: z.ZodIssue): string {
  let where = "";
  for (const seg of issue.path) {
    where += typeof seg === "number" ? `[${seg}]` : where ? `.${seg}` : `${seg}`;
  }
  let detail: string;
  switch (issue.code) {
    case "invalid_type":
      detail = `expected ${issue.expected}, received ${issue.received}`;
      break;
    case "invalid_enum_value":
      detail = `expected one of ${issue.options.join(", ")}`;
      break;
    case "invalid_literal":
      detail = `expected ${String(issue.expected)}`;
      break;
    case "too_small":
      detail = issue.type === "string" ? `shorter than ${issue.minimum} character(s)` : "too small";
      break;
    case "too_big":
      detail = issue.type === "string" ? `longer than ${issue.maximum} character(s)` : "too big";
      break;
    case "custom":
      // NOT-1081: our own schema refinements carry static, payload-free messages.
      detail = issue.message;
      break;
    default:
      detail = "invalid value";
  }
  return `${where || "(root)"}: ${detail}`;
}

// ---------------------------------------------------------------------------
// NOT-1024: report extraction from the operator's final message. Sessions wrap
// the report in prose, Markdown summaries and extra fences often enough that
// the strict four-backtick ````operator-round block alone lost finished PRs
// (NOT-1016/NOT-1017 held for a human over a valid report in the wrong fence).
// Selection: the last report candidate fence in document order — an
// ````operator-round fence (canonical), any other fence whose content is a
// report-shaped JSON object (a ````pr-description fence carrying the report
// JSON counts; one carrying Markdown does not), or a fence that looks like a
// broken report attempt — regardless of whether it parses; failing that, the
// last top-level JSON object in the unfenced text. Earlier candidates,
// unrelated fences and nested objects never win.
// Diagnostics stay payload-free (field paths and error class only).

const REPORT_OBJECT_KEYS = ["findings", "validation", "finalSha", "exception"] as const;

/**
 * Report-shaped: any object carrying at least one report key. A sparse valid
 * report (`{"findings":[]}`, an exception-only object) reaches the handoff
 * checks, which hold immediately for missing validation or honor an
 * exception; a sparse schema-invalid attempt (`{"findings":"bad"}`) is still
 * the operator's final attempt and must reach contract validation so it
 * spends the one re-ask instead of losing to a stale earlier report.
 * Objects with no report keys are unrelated (the schema would strip them
 * to an empty report, so key presence is the gate).
 */
function isReportLikeObject(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return REPORT_OBJECT_KEYS.some((key) => key in record);
}

/** The same report-key test over raw (possibly unparseable) text: one key brands a malformed attempt. */
function hasReportKeyText(text: string): boolean {
  const found = new Set<string>();
  for (const match of text.matchAll(/"(findings|validation|finalSha|exception)"\s*:/g)) found.add(match[1]!);
  return found.size >= 1;
}

/**
 * Strong: an ````operator-round fence (canonical, content judged as-is), or a
 * fence whose content parses to a report-shaped object — including a
 * ````pr-description fence the operator filled with the report JSON instead of
 * prose. Weak: a fence whose content does not parse but still reads as a
 * broken report attempt (unlabeled/```json, or report JSON in a
 * ````pr-description fence). Strong and weak are both candidates; document
 * order picks the winner. Everything else (bash/text fences, Markdown PR
 * descriptions, unrelated JSON) is not a report fence.
 */
function classifyOperatorFence(fence: SessionFence): "strong" | "weak" | null {
  const info = fence.info.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (info === "operator-round") return "strong";
  if (info === "pr-description") {
    const parsed = tryParseJson(fence.content);
    if (parsed.ok) return isReportLikeObject(parsed.value) ? "strong" : null;
    // A pr-description fence filled with broken report JSON is a report
    // attempt; Markdown prose (anything not starting a JSON object) is not.
    return fence.content.trim().startsWith("{") && hasReportKeyText(fence.content) ? "weak" : null;
  }
  if (info === "" || info === "json") {
    const parsed = tryParseJson(fence.content);
    if (parsed.ok) return isReportLikeObject(parsed.value) ? "strong" : null;
    return hasReportKeyText(fence.content) ? "weak" : null;
  }
  return null;
}

/** The last fenced JSON report in the transcript — or, absent a matching fence, the last top-level object — schema-validated. */
export function extractOperatorReport(transcript: string): { report: OperatorRoundReport | null; error?: string } {
  const validate = (json: unknown): { report: OperatorRoundReport | null; error?: string } => {
    const parsed = OperatorRoundReport.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const detail = issue ? formatOperatorReportIssue(issue) : "invalid";
      return { report: null, error: `the operator-round report does not match the contract (${detail})` };
    }
    return { report: parsed.data };
  };
  // A selected fence whose content is not pure JSON (prose wrapped around the
  // object) still yields its last top-level report object; a content that
  // parses as-is is judged as-is, so nested objects never substitute for it.
  // No parser snippet in the invalid-JSON diagnostic: V8 echoes part of the
  // input there.
  const fromFenceContent = (text: string): { report: OperatorRoundReport | null; error?: string } => {
    const direct = tryParseJson(text);
    if (direct.ok) return validate(direct.value);
    const recovered = lastReportObject(text, isReportLikeObject, hasReportKeyText);
    if (recovered?.kind === "parsed") return validate(recovered.value);
    return { report: null, error: "the operator-round report is not valid JSON" };
  };

  const { fences, prose } = sessionBlocks(transcript);
  // Document order decides, regardless of parse success: the last report
  // candidate (strong or weak) is the operator's final attempt. A later
  // malformed fence must supersede an earlier valid one so the failure
  // spends the one re-ask instead of proceeding on the stale report.
  let lastCandidate: SessionFence | null = null;
  for (const fence of fences) {
    if (classifyOperatorFence(fence) !== null) lastCandidate = fence;
  }
  if (lastCandidate) return fromFenceContent(lastCandidate.content);

  const bare = lastReportObject(prose.join("\n"), isReportLikeObject, hasReportKeyText);
  if (bare?.kind === "parsed") return validate(bare.value);
  if (bare?.kind === "unparseable") return { report: null, error: "the operator-round report is not valid JSON" };
  return { report: null, error: "the operator session ended without an operator-round report" };
}

const EXCEPTION_LABEL: Record<OperatorException["kind"], string> = {
  wrong_spec: "the frozen spec is wrong",
  contradictory_spec: "the frozen criteria contradict each other",
  unbuildable_spec: "the frozen spec cannot be built as written",
  needs_production_data: "the repair needs production data",
  needs_secrets: "the repair needs secrets",
};

/** NOT-1081: a validation command the sandbox could not run, for the operator-verification hold. */
export interface OperatorUnavailableCommand {
  command: string;
  summary: string;
}

/**
 * A sandbox-unavailable command a `[ci]` acceptance criterion owns: no
 * operator hold opens for it — the round records it as deferred to CI at the
 * verified head and the existing green PR-checks gate on that head decides.
 */
export interface OperatorDeferredToCiCommand extends OperatorUnavailableCommand {
  headSha: string;
}

export type OperatorDecision =
  | {
      kind: "proceed";
      followUps: Array<OperatorFindingResult & { finding: OperatorCarriedFinding | null }>;
      /** Sandbox-unavailable commands owned by a `[ci]` criterion, deferred to the PR-checks gate. */
      deferredToCi?: OperatorDeferredToCiCommand[];
    }
  /**
   * NOT-1008: the report is repairable — a missing/invalid disposition, a duplicate
   * fingerprint, or a fingerprint the last review did not raise. The coordinator
   * re-asks the operator once with `error` (payload-free) instead of holding for a
   * human. `reason` is the hold reason the same report would have produced.
   */
  | { kind: "reask"; error: string; reason: string }
  | {
      kind: "hold";
      reason: string;
      question: string;
      exception?: OperatorException;
      repairable?: boolean;
      /**
       * NOT-1081: the report otherwise proceeds, but one or more commands are
       * sandbox-unavailable. The hold opens an `operator_verification` action
       * (NOT-314 verified/waive/repair semantics), never a generic escalation.
       */
      unavailable?: { commands: OperatorUnavailableCommand[]; headSha: string };
      /** CI-owned unavailable commands deferred alongside the hold (never named by it). */
      deferredToCi?: OperatorDeferredToCiCommand[];
    };

const OPERATOR_DISPOSITIONS: ReadonlySet<string> = new Set(["fixed", "follow_up", "rejected"]);

/**
 * NOT-1008 + NOT-1024: classifies a payload-free report error string as repairable.
 * Repairable is every report-shape failure the operator can fix by resubmitting
 * the report on the same pinned head with no edits: the extraction errors
 * `extractOperatorReport` produces (no report found, invalid JSON, contract
 * validation — which includes the `findings[N].disposition` schema failure), plus
 * duplicate fingerprints and fingerprints the last review did not raise. All of
 * these are payload-free strings, so the one persisted re-ask can carry them.
 * Semantic failures are never classified here — failed or missing local checks,
 * SHA mismatches, unresolved blockers and scope violations are detected in
 * `evaluateOperatorHandoff` after the schema passes and hold immediately.
 */
export function isRepairableOperatorReportError(error: string | null | undefined): boolean {
  if (!error) return false;
  return (
    /findings\[\d+\]\.disposition\b/.test(error) ||
    error.includes("classified more than once") ||
    error.includes("classifies finding(s) the last review did not raise") ||
    error.includes("classify finding(s) the last review did not raise") ||
    error.includes("the operator-round report is not valid JSON") ||
    error.includes("the operator session ended without an operator-round report") ||
    error.includes("the operator-round report does not match the contract")
  );
}

function shaMatches(reported: string | undefined, verified: string): boolean {
  if (!reported) return false;
  const r = reported.trim().toLowerCase();
  const v = verified.toLowerCase();
  return r === v || (r.length >= 7 && v.startsWith(r));
}

/**
 * NOT-1802: the Visual QA capability probe (a screenshot of `about:blank`,
 * optionally at the probe's temp path) is a capability check, not a
 * validation command — a real capture against the app URL is not a probe.
 * Distinguished by TARGET alone, fail-closed: the probe output path
 * (`dealer-visual-probe`) never classifies a command by itself — a builder
 * may reuse `/tmp/dealer-visual-probe.png` for a real app capture, and that
 * capture keeps the ordinary unavailable-command hold naming the exact
 * command. So a command is a probe only when EVERY capture target it names
 * is `about:blank`: every positional token other than `about:blank` (a
 * scheme URL, a bare host, a relative page path, a plain word, a `$VAR`,
 * a target before the flags, a target in a chained second command) and
 * every target-like `--flag=<value>` makes it a real capture. The only
 * tolerated non-target tokens are the executable (and any env/wrapper
 * prefix), flags, the separate value token of a flag that takes one
 * (`--screenshot <png>`, `--window-size 800,600`, …), purely numeric
 * flag values, and shell redirects. Any doubt resolves to "real
 * capture", never to the probe branch.
 */
const PROBE_VALUE_FLAGS = new Set([
  "--screenshot",
  "--window-size",
  "--virtual-time-budget",
  "--timeout",
  "--user-data-dir",
  "--profile-directory",
  "--force-device-scale-factor",
  "--default-background-color",
]);
/** `--flag=<value>` forms whose value is a file, size, or number — never a capture target. */
const PROBE_EQUALS_VALUE_FLAGS = new Set([
  ...PROBE_VALUE_FLAGS,
  "--print-to-pdf",
  "--log-file",
  "--crash-dumps-dir",
  "--disk-cache-dir",
  "--download-default-directory",
]);

/** A `--flag=<value>` value that names a page/host target rather than a file or number. */
function isTargetLikeFlagValue(value: string): boolean {
  if (!value || value === "about:blank") return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(value)) return true;
  if (/^(?:file|data|blob|chrome|chrome-extension|devtools|view-source):/.test(value)) return true;
  if (/(?:^|[\s'"`=])(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::|\/|\s|$)/.test(value)) return true;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/:].*)?$/.test(value)) return true;
  if (/\.html?$/.test(value)) return true;
  return false;
}

function isBrowserProbeCommand(command: string): boolean {
  const c = command.toLowerCase();
  if (!c.includes("--screenshot")) return false;
  const clean = (raw: string): string =>
    raw.replace(/^['"]+|['"]+$/g, "").replace(/;+$/, "");
  let sawScreenshot = false;
  let sawAboutBlank = false;
  let expectExecutable = true;
  let skipNext = false;
  for (const raw of shellTokens(c)) {
    const t = clean(raw);
    if (!t) continue;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (t === "&&" || t === "||" || t === "|" || t === ";") {
      expectExecutable = true;
      continue;
    }
    if (expectExecutable && !t.startsWith("-")) {
      // Env assignments and launch wrappers precede the real executable.
      if (/^[a-z_][a-z0-9_]*=/.test(t)) continue;
      if (t === "env" || t === "sudo" || t === "nice" || t === "time" || t === "command") continue;
      expectExecutable = false;
      continue;
    }
    expectExecutable = false;
    // Shell redirects and their targets are not capture targets.
    if (/^\d*>>?$/.test(t) || t === "<") {
      skipNext = true;
      continue;
    }
    if (/^\d*>\S/.test(t) || /^\d*>&\d+$/.test(t) || /^<\S/.test(t)) continue;
    if (t.startsWith("-")) {
      const eq = t.indexOf("=");
      const name = eq >= 0 ? t.slice(0, eq) : t;
      if (name === "--screenshot") sawScreenshot = true;
      if (eq >= 0) {
        if (PROBE_EQUALS_VALUE_FLAGS.has(name)) continue;
        const value = clean(t.slice(eq + 1));
        if (value === "about:blank") {
          sawAboutBlank = true;
          continue;
        }
        if (isTargetLikeFlagValue(value)) return false;
        continue;
      }
      if (PROBE_VALUE_FLAGS.has(name)) skipNext = true;
      continue;
    }
    // A positional token: in a screenshot command this is a capture
    // target. Only `about:blank` (and purely numeric flag values that
    // ride along without their flag, e.g. a spaced `--window-size`) may
    // appear; anything else is a real capture target.
    if (t === "about:blank") {
      sawAboutBlank = true;
      continue;
    }
    if (/^[\d.,]+$/.test(t)) continue;
    return false;
  }
  return sawScreenshot && sawAboutBlank;
}

/** Whitespace tokenization that keeps quoted spans (which may contain spaces) in one token. */
function shellTokens(command: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let has = false;
  for (const ch of command) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) {
        tokens.push(cur);
        cur = "";
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) tokens.push(cur);
  return tokens;
}

const VISUAL_CRITERION_RE = /screenshot|visual|viewport|browser|render/i;
const VIEWPORT_RE = /(\d{3,4})\s*[x×]\s*(\d{3,4})/g;

/**
 * NOT-1802: what a probe-only hold asks the operator to capture — the
 * viewports named by the ticket's visual `[ci]` criterion (then any `[ci]`
 * criterion, then the frozen criteria/contract text), normalized to `WxH`,
 * falling back to the default Visual QA viewports.
 */
function visualViewportsForHold(input: {
  acceptanceCriteria?: string;
  executionContract?: ExecutionContractV1 | null;
}, ciCriteria: OperatorCriterion[]): string[] {
  const visual = ciCriteria.filter((c) =>
    VISUAL_CRITERION_RE.test(`${c.text} ${c.commands.join(" ")}`)
  );
  // Collect across every criterion in a tier before falling back to the next:
  // two visual [ci] criteria may each name one viewport (1440×900 in one,
  // 390×844 in another) and the hold must ask for both, not just the first.
  const tiers: string[][] = [
    visual.map((c) => `${c.text} ${c.commands.join(" ")}`),
    ciCriteria.map((c) => `${c.text} ${c.commands.join(" ")}`),
  ];
  if (input.acceptanceCriteria) tiers.push([input.acceptanceCriteria]);
  tiers.push(
    (input.executionContract?.acceptanceCriteria ?? []).map(
      (c) => `${c.text} ${c.evidence ?? ""}`
    )
  );
  const found: string[] = [];
  for (const tier of tiers) {
    for (const source of tier) {
      for (const m of source.matchAll(VIEWPORT_RE)) {
        const vp = `${m[1]}x${m[2]}`;
        if (!found.includes(vp)) found.push(vp);
      }
    }
    if (found.length > 0) break;
  }
  return found.length > 0 ? found : [...DEFAULT_VISUAL_QA_VIEWPORTS];
}

/**
 * The `[ci]` visual criteria a probe-only hold names, when the ticket has any.
 * Every matching criterion contributes its text — two criteria may each name
 * one capture target (the board at 1440×900, the tack panel at 390×844) and
 * the hold must say what to capture for each, not just the first.
 */
function visualCriteriaForHold(ciCriteria: OperatorCriterion[]): string[] {
  const texts: string[] = [];
  for (const c of ciCriteria) {
    if (!VISUAL_CRITERION_RE.test(`${c.text} ${c.commands.join(" ")}`)) continue;
    // The hold never names a probe command line, even if a criterion quoted one.
    if (/chromium --headless|--screenshot/i.test(c.text)) continue;
    const text = c.text.trim();
    if (text && !texts.includes(text)) texts.push(text);
  }
  return texts;
}

/**
 * Decides what the coordinator may do with an operator handoff. Only a report that
 * classifies every carried finding, leaves no blocker unresolved, passed local
 * validation and names the exact verified head may proceed toward a merge.
 */
export function evaluateOperatorHandoff(input: {
  report: OperatorRoundReport | null;
  reportError?: string;
  findings: OperatorCarriedFinding[];
  verifiedHeadSha: string;
  /** The PR head the round started from (the last review's head). */
  startHeadSha: string | null;
  /**
   * NOT-1008: how many corrected-report re-asks this round has already spent
   * (persisted on the round record). Repairable report errors re-ask only while
   * this is 0; at 1 they hold. Defaults to 0 for direct/unit evaluation.
   */
  reportReaskAttempts?: number;
  /**
   * NOT-1008: the head the round's first clean handoff verified (persisted as
   * `validatedHeadSha`), when one is already pinned. A corrected-report re-ask
   * must land on exactly this head: a different verified head means the re-ask
   * session committed (or the branch advanced), so its report is rejected even
   * when it names that new head. Null/absent on the first handoff.
   */
  pinnedHeadSha?: string | null;
  /**
   * The frozen snapshot's acceptance criteria + execution contract. A
   * sandbox-unavailable command named by a criterion tagged `[ci]` is
   * deferred to CI instead of holding (see the NOT-1081 block below);
   * absent/undefined keeps every unavailable command on the hold.
   */
  acceptanceCriteria?: string;
  executionContract?: ExecutionContractV1 | null;
}): OperatorDecision {
  const report = input.report ? redactOperatorReport(input.report) : null;
  const reasksSpent = input.reportReaskAttempts ?? 0;
  const hold = (detail: string): OperatorDecision => {
    const reason = `Operator round held: ${detail}.`;
    return { kind: "hold", reason, question: `${reason} Resume development, or close the issue?` };
  };
  // NOT-1008: a repairable report error re-asks once (carrying the payload-free
  // `error`) and holds only when that one re-ask was already spent. The hold
  // reason says so, so a human sees the correction was already tried.
  const repairable = (detail: string, error: string): OperatorDecision => {
    if (reasksSpent < 1) {
      return { kind: "reask", error, reason: `Operator round held: ${detail}.` };
    }
    const reason = `Operator round held: ${detail}. A re-ask for a corrected operator-round report was already tried once.`;
    return {
      kind: "hold",
      reason,
      question: `${reason} Resume development, or close the issue?`,
      repairable: true,
    };
  };
  // NOT-1008: the re-ask resubmits a report on the head the first handoff
  // verified — it authorizes no new edits. A handoff whose coordinator-verified
  // head differs from that pinned head is a SHA mismatch (genuine hold, never a
  // further re-ask), even if the report itself is valid and names the new head;
  // otherwise a re-ask session's own commit could be filed and merged unchecked.
  const pinnedHeadSha = input.pinnedHeadSha ?? null;
  if (
    pinnedHeadSha &&
    !shaMatches(input.verifiedHeadSha, pinnedHeadSha) &&
    !shaMatches(pinnedHeadSha, input.verifiedHeadSha)
  ) {
    return hold(
      `the corrected-report re-ask landed on a different head (${input.verifiedHeadSha.slice(0, 12)}) than the ` +
        `pinned operator-round head (${pinnedHeadSha.slice(0, 12)}); the re-ask must resubmit the report on the ` +
        `same head with no new edits`
    );
  }
  if (!report) {
    const error = input.reportError ?? "no operator-round report";
    return isRepairableOperatorReportError(error) ? repairable(error, error) : hold(error);
  }
  if (report.exception) {
    const ex = report.exception;
    // Stop-before-edits is verified by the coordinator, not taken on the session's word:
    // an exception is only honored (and closure offered) when the published head is the
    // head the round started from. An exception on a moved head is an ordinary hold.
    if (!input.startHeadSha || !shaMatches(input.verifiedHeadSha, input.startHeadSha)) {
      return hold(
        `the operator reported that ${EXCEPTION_LABEL[ex.kind]}, but the branch moved from ` +
          `${input.startHeadSha ? input.startHeadSha.slice(0, 12) : "(unknown start head)"} to ` +
          `${input.verifiedHeadSha.slice(0, 12)} — it did not stop before editing`
      );
    }
    return {
      kind: "hold",
      reason: `Operator round stopped before any edit: ${EXCEPTION_LABEL[ex.kind]}.`,
      question: ex.question,
      exception: ex,
    };
  }
  // Genuine holds are checked before any repairable-report re-ask below: failed
  // or missing local validation and a SHA mismatch hold immediately, even when
  // the same report also has a duplicate or unknown fingerprint.
  const validation = report.validation;
  const failed = validation?.commands.filter((c) => c.result === "fail") ?? [];
  // NOT-1081: an `expected_fail` is a before-fix reproduction, never a failure of the
  // published head — but only when the same test command also passed at the final
  // head. Without that passing pair the reproduction proves nothing and holds.
  // NOT-1407: pairing ignores any leading setup steps on either run (e.g. a red
  // `git checkout <sha> -- <files> && <cmd>` pairs with a green `<cmd>`); a
  // different test command still never pairs.
  // NOT-1700: pairing compares the entries' executable `command`s only — the
  // optional `setup` metadata (base SHA / reverted paths) is ignored, so a red
  // entry whose setup lives in metadata pairs with the bare passing command.
  // Trailing prose annotated onto `command` itself never pairs (no arbitrary
  // shell text is stripped); that hold below tells the reporter to resubmit a
  // clean pair with setup moved into metadata.
  const passingCommands = (validation?.commands ?? []).filter((c) => c.result === "pass");
  const unpairedExpectedFails = (validation?.commands ?? []).filter(
    (c) =>
      c.result === "expected_fail" &&
      !passingCommands.some((p) => validationCommandsPair(c, p))
  );
  if (
    !validation ||
    validation.commands.length === 0 ||
    !validation.passed ||
    failed.length > 0 ||
    unpairedExpectedFails.length > 0
  ) {
    const detail = !validation || validation.commands.length === 0
      ? "no local validation was recorded"
      : failed.length > 0
        ? `local validation failed (${failed.map((c) => c.command).join("; ")})`
        : unpairedExpectedFails.length > 0
          ? `expected-fail reproduction(s) have no passing run of the same command at the final head (${unpairedExpectedFails
              .map((c) => c.command)
              .join("; ")}); resubmit a clean pair — keep \`command\` to the executable test command only (preserving its path, selector and arguments), move any reproduction setup into separate \`setup\` metadata (baseSha, revertedPaths, description), and pair it with a passing run of that same command at the final head`
          : "local validation did not pass";
    const reason = `Operator round held: ${detail}.`;
    return { kind: "hold", reason, question: `${reason} Resume development, or close the issue?` };
  }
  if (!shaMatches(report.finalSha, input.verifiedHeadSha)) {
    const reason =
      `Operator round held: the validated SHA ${report.finalSha ?? "(none)"} is not the published head ` +
      `${input.verifiedHeadSha.slice(0, 12)}.`;
    return { kind: "hold", reason, question: `${reason} Resume development, or close the issue?` };
  }
  // NOT-1008: a schema-valid report always carries a real disposition, but a
  // programmatically built report that bypassed extraction can still omit or
  // invent one. That is the same repairable shape failure as NOT-1004 — name
  // only the field path and the expected values, never the payload value.
  for (let i = 0; i < report.findings.length; i++) {
    const disposition = report.findings[i]!.disposition as unknown;
    if (typeof disposition !== "string" || !OPERATOR_DISPOSITIONS.has(disposition)) {
      const detail =
        `the operator-round report does not match the contract ` +
        `(findings[${i}].disposition: expected one of fixed, follow_up, rejected)`;
      return repairable(detail, detail);
    }
  }
  // NOT-991: a follow_up finding is filed from its proposal, so a missing or null
  // proposal holds here even for a report that bypassed the schema (the schema
  // already rejects both at extraction: missing at `followUp` as undefined, null
  // as a non-object). Fixed findings need no proposal — null there is normalized.
  const nullProposal = report.findings.filter(
    (f) => f.disposition === "follow_up" && (f.followUp as unknown) === null
  );
  if (nullProposal.length > 0) {
    return hold(
      `follow_up finding(s) carry followUp: null instead of a proposal object (${nullProposal
        .map((f) => f.fingerprint)
        .join(", ")})`
    );
  }
  const missingProposal = report.findings.filter(
    (f) => f.disposition === "follow_up" && f.followUp === undefined
  );
  if (missingProposal.length > 0) {
    return hold(
      `follow_up finding(s) have no followUp proposal object (${missingProposal
        .map((f) => f.fingerprint)
        .join(", ")})`
    );
  }
  // Only reproducible blocking defects may be fixed — a "fixed" non-blocker is out-of-scope work.
  const outOfScope = report.findings.filter((f) => f.disposition === "fixed" && f.blocking !== true);
  if (outOfScope.length > 0) {
    return hold(
      `non-blocking finding(s) were changed instead of filed (${outOfScope.map((f) => f.fingerprint).join(", ")}); ` +
        "only reproducible blocking defects may be fixed in this round"
    );
  }
  const unresolved = report.findings.filter((f) => f.blocking === true && f.disposition !== "fixed");
  if (unresolved.length > 0) {
    const reason = `Operator round held: blocking finding(s) not fixed (${unresolved
      .map((f) => f.fingerprint)
      .join(", ")}).`;
    return { kind: "hold", reason, question: `${reason} Resume development, or close the issue?` };
  }
  if (
    !report.findings.some((f) => f.disposition === "fixed") &&
    (!input.startHeadSha || input.verifiedHeadSha !== input.startHeadSha)
  ) {
    return hold("a report with no fixed findings requires an unchanged, verified starting head");
  }
  // The report must classify exactly the carried findings: once each, nothing invented.
  const carriedKeys = new Set(input.findings.map((f) => f.fingerprint));
  const seen = new Set<string>();
  const duplicated = new Set<string>();
  for (const f of report.findings) {
    if (seen.has(f.fingerprint)) duplicated.add(f.fingerprint);
    seen.add(f.fingerprint);
  }
  // NOT-1008 (repair round 3): counts only, never the report's fingerprint
  // values — the error is persisted, emitted, and carried into the re-ask
  // prompt, and `redactSensitive` cannot scrub arbitrary operator-controlled
  // payload. The carried fingerprints reach the re-ask separately.
  if (duplicated.size > 0) {
    const detail = `finding(s) classified more than once (${duplicated.size} duplicated fingerprint(s))`;
    return repairable(detail, detail);
  }
  const invented = report.findings.filter((f) => !carriedKeys.has(f.fingerprint));
  if (invented.length > 0) {
    const unknownCount = new Set(invented.map((f) => f.fingerprint)).size;
    const detail = `the report classifies finding(s) the last review did not raise (${unknownCount} unknown fingerprint(s))`;
    return repairable(detail, detail);
  }
  const missing = input.findings.filter((f) => !seen.has(f.fingerprint));
  if (missing.length > 0) {
    return hold(`${missing.length} finding(s) have no disposition (${missing.map((f) => f.fingerprint).join(", ")})`);
  }
  // NOT-1081: every finding check passed, but a command the sandbox cannot run
  // (no network, Postgres, browser or listening sockets) still needs evidence only
  // an operator can collect. Hold for `operator_verification` (NOT-314 semantics)
  // naming each command and the verified head — never the generic resume/close hold.
  // Exception: a command a `[ci]`-tagged acceptance criterion owns is CI's
  // evidence, not the operator's — defer it (recorded on the round and the
  // timeline) and let the round continue to the existing PR-checks gate on
  // the final head, which holds or repairs exactly as it does today when
  // checks are red or missing. Only the remaining commands hold, unchanged.
  const unavailableCommands = (validation?.commands ?? [])
    .filter((c) => c.result === "unavailable")
    .map((c) => ({ command: c.command, summary: c.summary ?? "" }));
  const ciCriteria =
    input.acceptanceCriteria !== undefined || input.executionContract
      ? ciCriteriaForSnapshot({
          acceptanceCriteria: input.acceptanceCriteria ?? "",
          executionContract: input.executionContract ?? null,
        })
      : [];
  const deferredToCi: OperatorDeferredToCiCommand[] = unavailableCommands
    .filter((c) => isCiOwnedCommand(c.command, ciCriteria))
    .map((c) => ({ ...c, headSha: input.verifiedHeadSha }));
  const heldCommands = unavailableCommands.filter((c) => !isCiOwnedCommand(c.command, ciCriteria));
  // NOT-1802: when the only held command(s) are the browser capability probe,
  // the probe verifies nothing — the hold names the visual criterion (what to
  // capture, at which viewports) and the exact head, never the probe line.
  if (heldCommands.length > 0 && heldCommands.every((c) => isBrowserProbeCommand(c.command))) {
    const headSha = input.verifiedHeadSha;
    const viewports = visualViewportsForHold(input, ciCriteria);
    const list = viewports.join(", ");
    const criterionTexts = visualCriteriaForHold(ciCriteria);
    const criterionPhrase =
      criterionTexts.length === 1
        ? `the visual criterion "${criterionTexts[0]}"`
        : criterionTexts.length > 1
          ? `the visual criteria ${criterionTexts.map((t) => `"${t}"`).join(", ")}`
          : "the visual criterion";
    const reason =
      `Operator round held: browser capture is unavailable in the sandbox, so ${criterionPhrase} ` +
      `still needs screenshots at ${list} at head ${headSha}.`;
    return {
      kind: "hold",
      reason,
      question:
        `${reason} Capture screenshots at ${list} at head ${headSha} outside the sandbox ` +
        `and attach them to verify, waive it with a reason, or request another repair round.`,
      unavailable: {
        commands: [
          { command: `Capture screenshots at ${list}`, summary: "browser capture unavailable in the sandbox" },
        ],
        headSha,
      },
      ...(deferredToCi.length > 0 ? { deferredToCi } : {}),
    };
  }
  if (heldCommands.length > 0) {
    const headSha = input.verifiedHeadSha;
    const list = heldCommands.map((c) => `${c.command} (${c.summary})`).join("; ");
    const reason =
      `Operator round held: the sandbox cannot run local validation command(s) ${list} at head ${headSha}.`;
    return {
      kind: "hold",
      reason,
      question:
        `${reason} Run each command at head ${headSha} outside the sandbox and paste the output ` +
        `to verify, waive it with a reason, or request another repair round.`,
      unavailable: { commands: heldCommands, headSha },
      ...(deferredToCi.length > 0 ? { deferredToCi } : {}),
    };
  }
  const carried = new Map(input.findings.map((f) => [f.fingerprint, f]));
  return {
    kind: "proceed",
    followUps: report.findings
      .filter((f) => f.disposition === "follow_up")
      .map((f) => ({ ...f, finding: carried.get(f.fingerprint) ?? null })),
    ...(deferredToCi.length > 0 ? { deferredToCi } : {}),
  };
}

// ---------------------------------------------------------------------------
// Holds (run inside the caller's transaction)

const HOLD_RESPONSE_OPTIONS = [
  { choice: "resume", label: "Resume development" },
  { choice: "close", label: "Close" },
];
const EXCEPTION_RESPONSE_OPTIONS = [{ choice: "close", label: "Close and propose a corrected replacement" }];

/**
 * Opens the round's one needs_human hold. Idempotent: a round already held returns
 * null and creates nothing (repeated callbacks never open a second action).
 */
export function holdOperatorRoundTx(input: {
  issue: Issue;
  workflowInstanceId: string;
  reason: string;
  question: string;
  exception?: OperatorException;
  stage: "handoff" | "ci" | "filing" | "session" | "merge";
  /**
   * NOT-1081: sandbox-unavailable validation commands. Present only on the
   * otherwise-proceeding report that needs operator evidence — the hold then
   * opens an `operator_verification` action (NOT-314 semantics), never the
   * generic resume/close `policy_escalation`.
   */
  unavailable?: { commands: OperatorUnavailableCommand[]; headSha: string };
}): { humanActionId: string | null } {
  const round = getOperatorRoundForIssue(input.issue.id);
  if (round?.outcome === "needs_human") return { humanActionId: null };
  const current = getIssue(input.issue.id)!;
  const reason = redactSensitive(input.reason);
  const question = redactSensitive(input.question);
  const unavailable = input.unavailable
    ? {
        headSha: redactSensitive(input.unavailable.headSha),
        commands: input.unavailable.commands.map((c) => ({
          command: redactSensitive(c.command),
          summary: redactSensitive(c.summary),
        })),
      }
    : undefined;
  if (current.status !== "needs_human") {
    transitionIssue(input.issue.id, "needs_human", { currentOwner: "human", currentIntent: reason });
  }
  // NOT-314: a verified/waive resolution parks for merge through the existing
  // finalize, which requires a recorded approval for the exact head — record
  // the operator round's approval now so the resolution can merge (a `repair`
  // resolution queues a fresh developer round and never reaches the merge).
  if (unavailable) {
    recordMergeApproval({
      issueId: input.issue.id,
      workflowInstanceId: input.workflowInstanceId,
      headSha: unavailable.headSha,
      source: "operator",
      stage: "final_review",
      round: current.currentRound,
    });
  }
  const action = createHumanAction({
    issueId: input.issue.id,
    workflowInstanceId: input.workflowInstanceId,
    actionType: unavailable ? "operator_verification" : "policy_escalation",
    reason,
    question,
    evidence: {
      [OPERATOR_ROUND_EVIDENCE_KEY]: {
        reason,
        stage: input.stage,
        ...(input.exception ? { exception: input.exception } : {}),
        ...(unavailable ? { unavailable } : {}),
      },
      // NOT-1081 + NOT-314: the resolve path reads the gated criteria off this
      // evidence and records the result against exactly them (each unavailable
      // command as its own item, head-pinned) — a result for these commands
      // never releases frozen `[operator]` criteria it does not list.
      ...(unavailable
        ? {
            operatorVerification: {
              criteria: unavailable.commands.map((c) => ({
                text: c.command,
                commands: [c.summary ? `${c.command} (${c.summary})` : c.command],
              })),
              headSha: unavailable.headSha,
              unavailable: unavailable.commands,
            },
          }
        : {}),
    },
    responseOptions: unavailable
      ? [...OPERATOR_VERIFICATION_RESPONSE_OPTIONS]
      : input.exception
        ? [...EXCEPTION_RESPONSE_OPTIONS]
        : [...HOLD_RESPONSE_OPTIONS],
    ...(unavailable ? { requestId: operatorVerificationRequestId(unavailable.headSha) } : {}),
  });
  if (round) updateOperatorRound(input.issue.id, { outcome: "needs_human", holdReason: reason });
  const emit = (type: "operator_round.held" | "human_action.requested", payload: unknown) =>
    appendWorkflowEvent({
      issueId: input.issue.id,
      workflowInstanceId: input.workflowInstanceId,
      workerSessionId: null,
      type,
      actorType: "system",
      stage: "needs_human",
      round: current.currentRound,
      payload,
    });
  emit("operator_round.held", {
    reason,
    stage: input.stage,
    ...(input.exception ? { question, exceptionKind: input.exception.kind } : {}),
    ...(unavailable ? { unavailable, headSha: unavailable.headSha } : {}),
    actionId: action.id,
  });
  emit("human_action.requested", {
    actionType: unavailable ? "operator_verification" : "policy_escalation",
    actionId: action.id,
    operatorRound: true,
    ...(unavailable ? { headSha: unavailable.headSha } : {}),
  });
  return { humanActionId: action.id };
}

/** Parses an action's operator-round evidence (null for every other action). */
export function parseOperatorHoldEvidence(
  evidenceJson: string | null
): {
  reason: string;
  stage: string;
  exception?: OperatorException;
  unavailable?: { commands: OperatorUnavailableCommand[]; headSha: string };
} | null {
  if (!evidenceJson) return null;
  try {
    const e = (JSON.parse(evidenceJson) as Record<string, unknown>)[OPERATOR_ROUND_EVIDENCE_KEY] as
      | {
          reason?: unknown;
          stage?: unknown;
          exception?: OperatorException;
          unavailable?: { commands?: unknown; headSha?: unknown };
        }
      | undefined;
    if (!e || typeof e.reason !== "string") return null;
    const unavailable =
      e.unavailable && Array.isArray(e.unavailable.commands) && typeof e.unavailable.headSha === "string"
        ? {
            commands: e.unavailable.commands.filter(
              (c): c is OperatorUnavailableCommand =>
                !!c &&
                typeof c === "object" &&
                typeof (c as { command?: unknown }).command === "string" &&
                typeof (c as { summary?: unknown }).summary === "string"
            ),
            headSha: e.unavailable.headSha,
          }
        : undefined;
    return {
      reason: e.reason,
      stage: String(e.stage ?? ""),
      ...(e.exception ? { exception: e.exception } : {}),
      ...(unavailable ? { unavailable } : {}),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Follow-up filing + merge hand-off (async, outside the routing transaction)

export type OperatorFinalizeResult = {
  applied: true;
  issueStatus: Issue["status"];
  nextWorkItemId: string | null;
  humanActionId: string | null;
  instanceCompleted: boolean;
  triggerReflect?: boolean;
};

const finalizeInflight = new Map<string, Promise<OperatorFinalizeResult>>();

function snapshot(issueId: string): OperatorFinalizeResult {
  const issue = getIssue(issueId)!;
  return {
    applied: true,
    issueStatus: issue.status,
    nextWorkItemId: null,
    humanActionId: null,
    instanceCompleted: issue.status === "done" || issue.status === "closed",
  };
}

function followUpEvidence(f: OperatorFindingResult & { finding: OperatorCarriedFinding | null }): string {
  const finding = f.finding;
  const where = finding?.file ? ` (${finding.file}${finding.line ? `:${finding.line}` : ""})` : "";
  const reviewer = finding ? `Reviewer: [${finding.severity}] ${finding.title}${where}: ${finding.rationale}` : "";
  return redactSensitive([reviewer, `Operator: ${f.rationale}`].filter(Boolean).join(" — "));
}

/**
 * Files every follow-up of a `filing` round once, then parks the validated head for
 * the guarded merge (or final review when auto-merge is off). Single-flight per issue;
 * a replay after a crash or partial failure reuses every child already linked.
 */
export function finalizeOperatorRound(issueId: string): Promise<OperatorFinalizeResult> {
  const existing = finalizeInflight.get(issueId);
  if (existing) return existing;
  const p = finalizeOperatorRoundOnce(issueId).finally(() => {
    if (finalizeInflight.get(issueId) === p) finalizeInflight.delete(issueId);
  });
  finalizeInflight.set(issueId, p);
  return p;
}

async function finalizeOperatorRoundOnce(issueId: string): Promise<OperatorFinalizeResult> {
  const round = getOperatorRoundForIssue(issueId);
  const parent = getIssue(issueId);
  if (!round || !parent || round.outcome !== "filing") return snapshot(issueId);
  const instance = getActiveWorkflowInstance(issueId);
  if (!instance || instance.id !== round.workflowInstanceId) return snapshot(issueId);

  const decision = evaluateOperatorHandoff({
    report: round.report,
    findings: round.findings,
    verifiedHeadSha: round.validatedHeadSha ?? "",
    startHeadSha: round.startHeadSha,
    reportReaskAttempts: round.reportReaskAttempts,
    // Filing re-evaluates the stored report against the pinned head itself.
    pinnedHeadSha: round.validatedHeadSha,
    // `[ci]`-owned unavailable commands defer from the frozen snapshot, never
    // from live issue edits made after the round started.
    acceptanceCriteria: snapshotAcceptanceCriteria(parent),
    executionContract: snapshotExecutionContract(parent),
  });
  // CI-deferred unavailable commands ride the round's timeline record
  // (follow_ups_filed below) so the handoff shows what was left to CI.
  const deferredToCi: OperatorDeferredToCiCommand[] =
    decision.kind === "proceed" || decision.kind === "hold" ? (decision.deferredToCi ?? []) : [];
  // Persist them on the round record too (re-evaluated here on filing replay
  // or recovery), so getOperatorRoundForIssue carries the deferred list
  // alongside the timeline event.
  if (deferredToCi.length > 0) {
    updateOperatorRound(issueId, { deferredToCi });
  }
  // NOT-1081: an unavailable-commands hold is an otherwise-proceeding report, so
  // its follow-ups are still filed exactly once before the operator-verification
  // hold opens — verifying or waiving the commands merges the head without
  // silently dropping the filed follow-ups. Every other non-proceed holds now.
  const unavailableHold =
    decision.kind === "hold" && decision.unavailable ? decision.unavailable : undefined;
  if (decision.kind !== "proceed" && !unavailableHold) {
    // A stored report that no longer evaluates cleanly (should not happen) still holds safely.
    // Filing never spawns a re-ask session, so a reask decision here holds on its reason.
    const reason = decision.reason;
    const question =
      decision.kind === "hold" ? decision.question : `${reason} Resume development, or close the issue?`;
    return getDb().transaction(() => {
      const held = holdOperatorRoundTx({
        issue: parent,
        workflowInstanceId: instance.id,
        reason,
        question,
        stage: "filing",
      });
      return { ...snapshot(issueId), humanActionId: held.humanActionId };
    })();
  }
  const followUpsToFile: Array<OperatorFindingResult & { finding: OperatorCarriedFinding | null }> =
    decision.kind === "proceed"
      ? decision.followUps
      : (round.report?.findings ?? [])
          .filter((f) => f.disposition === "follow_up")
          .map((f) => ({
            ...f,
            finding: round.findings.find((carried) => carried.fingerprint === f.fingerprint) ?? null,
          }));

  // NOT-1757: operator-only findings (every criterion `[operator]`-tagged) are
  // recorded once on this parent issue's round handoff — redacted proposal +
  // evidence keyed by the stable finding fingerprint. No leader file is
  // written or read, and no coding follow-up/child is scheduled for them.
  // The list is built for EVERY operator-only finding up front, independently
  // of the coding intake loop below: an intake failure breaks that loop at the
  // failing coding finding, so a finding built only while iterating would be
  // lost whenever it sorts after the failure — and the filing-exhaustion hold
  // (NOT-1757 repair) must still persist it, because recovery never
  // re-finalizes a held round. Emitted only by a follow_ups_filed transaction
  // (the merge-park below, the unavailable-command hold, or the
  // filing-exhaustion hold), each guarded on the round still being `filing`,
  // so a partial-failure replay can never duplicate a finding.
  const operatorFindings: Array<{
    findingKey: string;
    title: string;
    description: string;
    acceptanceCriteria: string;
    evidence: string;
  }> = followUpsToFile.flatMap((f) => {
    const proposal = f.followUp;
    if (!proposal || !isOperatorOnly(proposal.acceptanceCriteria)) return [];
    const redacted = redactProposal(proposal);
    return [
      {
        findingKey: f.fingerprint,
        title: redacted.title,
        description: redacted.description,
        acceptanceCriteria: redacted.acceptanceCriteria,
        evidence: followUpEvidence(f),
      },
    ];
  });
  const intake = operatorIntake();
  let failure: string | null = null;
  for (const f of followUpsToFile) {
    if (getOperatorFollowUp(issueId, f.fingerprint)) continue; // persisted earlier — reuse
    // evaluateOperatorHandoff holds a follow_up finding with no proposal, so a
    // proceed decision always carries one. Guard anyway: never synthesize a
    // proposal the operator did not write — fail closed through the filing hold.
    const proposal = f.followUp;
    if (!proposal) {
      failure = `could not file the follow-up for ${f.fingerprint}: missing followUp proposal`;
      break;
    }
    // Operator-only findings are already collected above; scheduling them
    // through coding intake (or reserving a child key for them) is exactly
    // what NOT-1757 removed.
    if (isOperatorOnly(proposal.acceptanceCriteria)) continue;
    try {
      // The key is durable before any child exists; a replay after a crash between
      // creating the child and linking it below lands on that same child.
      const idempotencyKey = reserveOperatorFollowUpKey(issueId, f.fingerprint);
      const request = {
        parent,
        findingKey: f.fingerprint,
        idempotencyKey,
        proposal: redactProposal(proposal),
        evidence: followUpEvidence(f),
        kind: "follow_up" as const,
      };
      const child = await intake.file(request);
      // Linked immediately; even if this never runs, the replay reuses the keyed child.
      linkOperatorFollowUp(issueId, f.fingerprint, child.issueId);
    } catch (err) {
      failure = `could not file the follow-up for ${f.fingerprint}: ${redactSensitive(String(err)).slice(0, 300)}`;
      break;
    }
  }

  if (failure) {
    const attempts = round.filingAttempts + 1;
    if (attempts < MAX_OPERATOR_FILING_ATTEMPTS) {
      updateOperatorRound(issueId, { filingAttempts: attempts });
      // Stays `filing`: recovery re-drives it; already-linked children are reused.
      return snapshot(issueId);
    }
    // NOT-1757 (repair): retries are exhausted, so this hold is terminal for
    // the round — recovery does not re-finalize a held round. Persist the
    // operator-only findings (and any coding follow-ups filed before the
    // failure) on the Dealer round handoff BEFORE the hold, inside the same
    // transaction and only while still `filing` (the hold flips the outcome
    // to `needs_human`, so a replay can never re-enter or duplicate it).
    return getDb().transaction(() => {
      updateOperatorRound(issueId, { filingAttempts: attempts });
      const fresh = getOperatorRoundForIssue(issueId);
      if (fresh?.outcome === "filing") {
        const followUpIds = listOperatorFollowUps(issueId)
          .filter((l) => l.findingKey !== OPERATOR_REPLACEMENT_KEY)
          .map((l) => l.childIssueId);
        if (operatorFindings.length > 0 || followUpIds.length > 0 || deferredToCi.length > 0) {
          appendWorkflowEvent({
            issueId,
            workflowInstanceId: instance.id,
            workerSessionId: null,
            type: "operator_round.follow_ups_filed",
            actorType: "system",
            stage: "repairing",
            round: getIssue(issueId)!.currentRound,
            payload: {
              followUpIds,
              operatorFindings,
              ...(deferredToCi.length > 0 ? { deferredToCi } : {}),
            },
          });
        }
      }
      const reason = `Operator round held: ${failure}.`;
      const held = holdOperatorRoundTx({
        issue: parent,
        workflowInstanceId: instance.id,
        reason,
        question: `${reason} Resume development, or close the issue?`,
        stage: "filing",
      });
      return { ...snapshot(issueId), humanActionId: held.humanActionId };
    })();
  }

  // NOT-1081: follow-ups are filed — now hold for operator verification of the
  // sandbox-unavailable commands instead of parking for merge.
  // NOT-1757 (repair): the operator-only finding handoff must persist BEFORE
  // this hold — the hold action names only the unavailable commands, and a
  // verified/waived resolution parks for merge without re-finalizing, so the
  // merge-park emission below would never run on this path. Emitting the same
  // follow_ups_filed event here, inside the hold transaction and only while
  // still `filing` (the hold flips the outcome to `needs_human`, so a replay
  // can never re-enter), records each finding exactly once.
  if (unavailableHold && decision.kind === "hold") {
    const holdDecision = decision;
    return getDb().transaction(() => {
      const current = getIssue(issueId)!;
      const fresh = getOperatorRoundForIssue(issueId)!;
      if (fresh.outcome === "filing") {
        const followUpIds = listOperatorFollowUps(issueId)
          .filter((l) => l.findingKey !== OPERATOR_REPLACEMENT_KEY)
          .map((l) => l.childIssueId);
        appendWorkflowEvent({
          issueId,
          workflowInstanceId: instance.id,
          workerSessionId: null,
          type: "operator_round.follow_ups_filed",
          actorType: "system",
          stage: "repairing",
          round: current.currentRound,
          payload: {
            followUpIds,
            operatorFindings,
            ...(deferredToCi.length > 0 ? { deferredToCi } : {}),
          },
        });
      }
      const held = holdOperatorRoundTx({
        issue: parent,
        workflowInstanceId: instance.id,
        reason: holdDecision.reason,
        question: holdDecision.question,
        unavailable: unavailableHold,
        stage: "handoff",
      });
      return { ...snapshot(issueId), humanActionId: held.humanActionId };
    })();
  }

  const parked = getDb().transaction((): { autoMerge: boolean; result: OperatorFinalizeResult } => {
    const current = getIssue(issueId)!;
    const fresh = getOperatorRoundForIssue(issueId)!;
    if (fresh.outcome !== "filing") return { autoMerge: false, result: snapshot(issueId) };
    const followUpIds = listOperatorFollowUps(issueId)
      .filter((l) => l.findingKey !== OPERATOR_REPLACEMENT_KEY)
      .map((l) => l.childIssueId);
    const emit = (type: Parameters<typeof appendWorkflowEvent>[0]["type"], stage: string, payload?: unknown) =>
      appendWorkflowEvent({
        issueId,
        workflowInstanceId: instance.id,
        workerSessionId: null,
        type,
        actorType: "system",
        stage,
        round: current.currentRound,
        payload,
      });
    emit("operator_round.follow_ups_filed", "repairing", {
      followUpIds,
      operatorFindings,
      ...(deferredToCi.length > 0 ? { deferredToCi } : {}),
    });
    const headSha = fresh.validatedHeadSha!;
    if (current.autoMerge) {
      // Existing guarded merge: the approval pins the exact validated, CI-green head.
      recordMergeApproval({
        issueId,
        workflowInstanceId: instance.id,
        headSha,
        source: "operator",
        stage: "final_review",
        round: current.currentRound,
      });
      transitionIssue(issueId, "final_review", { currentOwner: "system", currentIntent: AUTO_MERGE_INTENT });
      updateOperatorRound(issueId, { outcome: "awaiting_merge" });
      return { autoMerge: true, result: snapshot(issueId) };
    }
    // Auto-merge off: final review stays with the human, exactly as after an approval.
    transitionIssue(issueId, "final_review", {
      currentOwner: "human",
      currentIntent: "Awaiting final human review of the operator-validated head",
    });
    updateOperatorRound(issueId, { outcome: "final_review" });
    const action = createHumanAction({
      issueId,
      workflowInstanceId: instance.id,
      actionType: "final_review",
      reason: "Operator round validated the final head; auto-merge is off.",
      question: "Merge this work, send it back for another repair round, or close it?",
      evidence: { [OPERATOR_ROUND_EVIDENCE_KEY]: { validatedHeadSha: headSha, followUpIds } },
      responseOptions: [
        { choice: "merge", label: "Merge" },
        { choice: "repair", label: "Request repair" },
        { choice: "close", label: "Close" },
      ],
    });
    emit("final_review.requested", "final_review");
    emit("human_action.requested", "final_review", { actionType: "final_review", actionId: action.id });
    return { autoMerge: false, result: { ...snapshot(issueId), humanActionId: action.id } };
  })();

  if (!parked.autoMerge) return parked.result;
  return finalizeAutoMerge(issueId);
}

/** Issues whose operator round is still filing (crash or partial failure) — re-driven on recovery ticks. */
export async function recoverStrandedOperatorRounds(): Promise<{ finalized: string[]; errors: string[] }> {
  const finalized: string[] = [];
  const errors: string[] = [];
  for (const issue of listIssues("repairing")) {
    if (issue.currentIntent !== OPERATOR_FILING_INTENT || finalizeInflight.has(issue.id)) continue;
    try {
      await finalizeOperatorRound(issue.id);
      finalized.push(issue.id);
    } catch (err) {
      errors.push(`${issue.id}: ${String(err)}`);
      console.error("[coordinator] recoverStrandedOperatorRounds", issue.id, err);
    }
  }
  return { finalized, errors };
}

/**
 * Spec-exception resolution: propose the corrected replacement as a linked draft issue.
 * Runs BEFORE the close resolves (commands.ts) so a failed proposal keeps the action
 * open instead of closing without one. Idempotent (one per parent, keyed before filing).
 */
export async function fileOperatorReplacement(actionId: string): Promise<string | null> {
  const action = getHumanAction(actionId);
  if (!action?.issueId) return null;
  const hold = parseOperatorHoldEvidence(action.evidenceJson);
  if (!hold?.exception) return null;
  const existing = getOperatorFollowUp(action.issueId, OPERATOR_REPLACEMENT_KEY);
  if (existing) return existing;
  const parent = getIssue(action.issueId);
  if (!parent) return null;
  const proposal = hold.exception.replacement ?? {
    title: `Corrected spec: ${parent.title}`,
    description: `Open question from the operator round: ${hold.exception.question}`,
    acceptanceCriteria: "",
  };
  const idempotencyKey = reserveOperatorFollowUpKey(action.issueId, OPERATOR_REPLACEMENT_KEY);
  const child = await operatorIntake().file({
    parent,
    findingKey: OPERATOR_REPLACEMENT_KEY,
    idempotencyKey,
    proposal: redactProposal({
      title: proposal.title,
      description: proposal.description,
      acceptanceCriteria: proposal.acceptanceCriteria || `- [ ] ${hold.exception.question}`,
    }),
    evidence: redactSensitive(`${hold.reason} Question: ${hold.exception.question}`),
    kind: "replacement",
  });
  return linkOperatorFollowUp(action.issueId, OPERATOR_REPLACEMENT_KEY, child.issueId);
}

export type { OperatorRound };
