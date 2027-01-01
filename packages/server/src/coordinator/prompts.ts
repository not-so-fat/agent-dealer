// packages/server/src/coordinator/prompts.ts
//
// Developer/reviewer-round prompt building. Adapted from archive/not-57-full-p0-slice's
// coordinator/prompts.ts: `TaskSnapshot` now matches the artifact frozen at workflow
// start (commands.ts's `startWorkflowCore`) and Agent Deck guidance follows the profile
// snapshot's `playbookIds` list (NOT-60), not a single legacy `playbookId`.
//
// Runner reviewers read the pinned change with Git in their detached checkout.
// The coordinator supplies the expected shortstat and prior evidence.
import type { ExecutionContractV1, Finding, RedFirstProofArtifact, Runtime, SourceAttachmentRecord } from "@agent-dealer/shared";
import {
  sourceAttachmentsDeveloperSection,
  sourceAttachmentsReviewerSection,
} from "./source-attachments.js";
import { MUSE_SANDBOX_CAPABILITIES } from "../runners/muse-code-args.js";
import {
  checkMuseVisualQa,
  museVisualQaPromptSection,
  type MuseVisualQaStatus,
} from "../adapters/muse-visual-qa.js";
import {
  capableDeveloperVisualQaPromptSection,
  developerVisualQaPolicy,
  visualQaReviewerSection,
  type StagedVisualQaScreenshots,
  type VisualQaRecord,
} from "./visual-qa.js";
import {
  formatVerificationReceiptSection,
  type VerificationReceipt,
} from "./verification-receipt.js";
import {
  formatOperatorCriteria,
  hasCiTag,
  hasTrailingOperatorTag,
  type OperatorAttestation,
  type OperatorCriterion,
} from "./operator-criteria.js";
import type { ReviewerVisualEvidenceInput, TackVisualPromptInput } from "./reviewer-visual-evidence.js";
import { redactCoordinatorLocalPaths } from "./coordinator-local-paths.js";
import type { BlockingTraceContext, FrozenBlocker } from "./reviewer-result.js";
import { REVIEW_READ_CHUNK_LINES } from "./review-scope.js";

export interface TaskSnapshot {
  title: string;
  description: string;
  acceptanceCriteria: string;
  repo: string;
  baseBranch: string;
  /** NOT-306: frozen execution contract compiled from the ticket. Absent/null
   * for legacy issues — prompts then render exactly what they always did. */
  executionContract?: ExecutionContractV1 | null;
  /** NOT-364: frozen Linear source-attachment manifest. Absent/empty renders
   * nothing so attachment-free prompts stay byte-for-byte. */
  sourceAttachments?: SourceAttachmentRecord[];
}

/**
 * NOT-306: render the frozen execution contract as dedicated sections. These
 * are the ticket's own execution semantics — the worker follows them as
 * written and never goes back to the ticket (or anywhere else) to rediscover
 * them. Empty/absent renders nothing so legacy prompts stay byte-for-byte.
 */
function executionContractSection(contract: ExecutionContractV1 | null | undefined): string[] {
  if (!contract) return [];
  const lines = [
    `## Execution contract (frozen ${contract.version} — follow as written, do not rediscover)`,
    `These execution semantics come from the Planner-authored ticket and are frozen for this workflow. Do not re-derive them, do not renegotiate scope, and do not ask the operator to restate them.`,
    ``,
    `### Execution mode`,
    contract.executionMode,
    ``,
    `### Non-goals (out of scope — do not build these)`,
    ...contract.nonGoals.map((goal) => `- ${goal}`),
    ``,
    `### Exit predicate (you are done only when this observably holds)`,
    contract.exitPredicate,
    ``,
    `### One-PR stopping point (stop here even if more work suggests itself)`,
    contract.onePrStoppingPoint,
    ``,
    `### Per-criterion evidence (verify each criterion exactly this way)`,
  ];
  for (const criterion of contract.acceptanceCriteria) {
    lines.push(`- ${criterion.text}`);
    if (criterion.evidence) lines.push(`  Evidence: ${criterion.evidence}`);
  }
  lines.push(``);
  return lines;
}

export interface DeveloperPromptInput {
  taskSnapshot: TaskSnapshot;
  round: number;
  findings?: Finding[];
  /** Set when this session is a bounded infra retry of the SAME round (the prior attempt
   * crashed, timed out, produced no PR, failed checks, or hit a git/gh adapter error) —
   * the branch/worktree may already carry that attempt's partial work, so the opening
   * instruction must say so instead of claiming a fresh start. */
  retryReason?: string;
  /** Prior session's implementation conclusion when this is an infra retry — the agent
   * otherwise only sees a short failure string and re-discovers state via git. */
  priorConclusion?: string;
  /** NOT-130: prior session's SHA-scoped verification receipt when HEAD is unchanged —
   * evidence that the suite already passed on this tip; never an instruction to skip. */
  priorVerificationReceipt?: VerificationReceipt;
  /** The generated worktree the agent is actually running in — binding must target this, not the original repo checkout. */
  worktreePath?: string;
  deckId?: string | null;
  /** NOT-278: a Muse Code developer session gets the standard deck bootstrap above plus the
   * Muse-specific `cron_*` prohibition (Muse cannot hide those tools; use is detected
   * post-run as `muse_cron_used`). */
  museDeveloper?: boolean;
  /** NOT-303: resolved screenshot path for a Muse developer session. Defaults to the
   * coordinator-side `checkMuseVisualQa()` preflight when `museDeveloper` is set;
   * tests inject a fixed status. Ignored for non-Muse developers. */
  museVisualQa?: MuseVisualQaStatus;
  /** NOT-381: the developer session's runtime. `muse_code` (or legacy
   * `museDeveloper`) takes the Muse preflight above; every other runtime gets
   * the capable-runtime in-session visual-QA section. */
  runtime?: Runtime | string | null;
  /** Human guidance markdown added since this issue's previous worker session (design
   * doc "Guidance semantics") — a one-shot CLI process never inherits a running session,
   * so this is how guidance actually reaches the next developer/reviewer input. */
  guidance?: string[];
  /** NOT-272: the human's note from resolving a `product_scope_decision` — carried on
   * this round's work-item payload (never read from the DB), so exactly the very next
   * developer round sees it. Rendered verbatim under its own heading. */
  scopeDecisionNote?: string;
  /** NOT-310: merge-conflict repair directive — carried on this round's work-item
   * payload (never read from the DB), so exactly the queued conflict-repair round
   * sees it. Renders the base branch, the conflicting files, and the merge-first
   * instruction under its own heading. */
  conflictRepair?: ConflictRepairDirective;
  /** NOT-961: set only on the issue's one automatic operator round — the last allowed
   * review ended without approval. Carries every last-review finding verbatim. */
  operatorRound?: {
    trigger: "changes_requested" | "bare_escalation";
    findings: Array<{
      fingerprint: string;
      severity: string;
      title: string;
      rationale: string;
      file?: string | null;
      line?: number | null;
    }>;
    /**
     * NOT-1008: set only on the one corrected-report re-ask turn. `error` is the
     * payload-free validation error from the rejected report (type/field names
     * only — never report payload values).
     */
    reask?: { error: string };
  };
  /** NOT-314: the frozen snapshot's `[operator]` criteria, parsed by the
   * coordinator (never re-derived by the worker). Renders the do-not-attempt
   * section; empty/absent renders nothing. */
  operatorCriteria?: OperatorCriterion[];
  /** NOT-314: the human's note from resolving an `operator_verification` with
   * `repair` — carried on this round's work-item payload (never read from the
   * DB), so exactly the very next developer round sees it. */
  operatorRepairNote?: string;
}

/**
 * NOT-310: what the conflict-repair developer round must resolve before anything
 * else. `files` holds the conflicting paths observed when the coordinator's own
 * base merge failed; empty when the conflict was only ever seen via `gh` (the
 * agent then discovers the files from its own merge output).
 * NOT-1889: the coordinator aborts its conflicted merge without committing
 * it, so no merge commit is pinned here — the worker starts on its untouched
 * branch tip and merges the base itself.
 */
export interface ConflictRepairDirective {
  baseBranch: string;
  branch: string;
  files: string[];
  /** NOT-1534: present when this round repairs terminally failed checks on the
   * coordinator-synced merged head instead of a textual conflict. */
  failedHeadSha?: string;
  syncedHeadSha?: string;
  failureDetails?: string;
}

function guidanceSection(guidance: string[] | undefined): string[] {
  if (!guidance?.length) return [];
  return [
    `## Guidance from the team (added since your last session)`,
    `Apply this unless it would require changing the frozen acceptance criteria, scope, or round limits — if it would, say so in your conclusion instead of deviating.`,
    ``,
    // Carried from an earlier session: neutralize coordinator-local paths so
    // a self-contained retry is not rejected by the prompt guard for them.
    ...guidance.flatMap((g) => [redactCoordinatorLocalPaths(g.trim()), ``]),
  ];
}

/** NOT-310: the merge-conflict repair directive. Empty/absent renders nothing so
 * ordinary rounds produce byte-for-byte the prompt they always did. */
function conflictRepairSection(directive: ConflictRepairDirective | undefined, offline = false): string[] {
  const base = directive?.baseBranch?.trim() ? redactCoordinatorLocalPaths(directive.baseBranch.trim()) : undefined;
  const branch = directive?.branch?.trim() ? redactCoordinatorLocalPaths(directive.branch.trim()) : undefined;
  if (!base || !branch) return [];
  const files = (directive?.files ?? []).map((f) => redactCoordinatorLocalPaths(f.trim())).filter((f) => f.length > 0);
  // NOT-1534: post-sync CI failure — the base already merged cleanly and was
  // pushed; required checks on that exact merged head failed terminally.
  if (directive?.failedHeadSha?.trim()) {
    const failedHeadSha = directive.failedHeadSha.trim();
    const lines = [
      `## Checks failed on the synced head — repair them first`,
      `Dealer synced ${base} into this PR's branch \`${branch}\` and pushed the merged head \`${failedHeadSha}\`; required checks on that exact SHA failed. Do this before any other work in this round:`,
      ``,
      `1. Reproduce the failing checks on the current head and fix them, preserving both this PR's intent and the merged base work.`,
    ];
    if (directive.failureDetails?.trim()) {
      lines.push(`2. Failure details from CI:`, ``, redactCoordinatorLocalPaths(directive.failureDetails.trim()), ``);
    }
    lines.push(
      `3. Run the full verification suite on the repaired tree, then commit the fix.`,
      `4. Never rebase this published branch and never force-push — the coordinator publishes your tip with a plain push.`,
      ``
    );
    return lines;
  }
  const lines = [
    `## Merge conflict with ${base} — resolve it first`,
    `This PR's branch \`${branch}\` cannot merge into \`${base}\`: the base moved and merging it conflicts. Do this before any other work in this round:`,
    ``,
  ];
  // NOT-1889: the coordinator aborts its conflicted merge without committing
  // it, so the worker starts on its untouched branch tip and merges the base
  // itself — it is never handed a commit carrying conflict markers.
  // NOT-1889 repair round 2: a Muse worker runs with network `none`
  // (muse-code-args.ts), so it cannot run the fetch below. The pre-launch
  // worktree setup already fetched `origin/<base>` and materialized its
  // objects for exactly this offline merge (git-worktree.ts
  // `planRetryBaseRefresh` under the "integrate" policy), so the Muse
  // rendering forbids the fetch and merges the local ref directly.
  lines.push(
    offline
      ? `1. In your worktree: do NOT run \`git fetch\` — this sandbox has no network. Dealer already fetched \`${base}\` before launch and materialized its objects for an offline merge, so merge the local ref directly: \`git merge origin/${base}\`. If \`origin/${base}\` does not resolve, stop and report instead of retrying a fetch.`
      : `1. In your worktree: \`git fetch origin ${base}\` and \`git merge origin/${base}\`.`,
    `2. Resolve every conflict preserving both sides' intent — the base side carries other tickets' merged work, never discard it to keep your side.`,
    files.length > 0
      ? `   Files seen conflicting at merge time: ${files.map((f) => `\`${f}\``).join(", ")}.`
      : `   The conflicting files are unknown — your own merge output lists them; resolve all of them.`,
    `3. Run the full verification suite on the resolved tree, then commit the resolution.`,
    `4. Never rebase this published branch and never force-push — the coordinator publishes your tip with a plain push.`
  );
  lines.push(``);
  return lines;
}

/** NOT-314: the frozen snapshot's `[operator]` criteria for the developer.
 * Empty/absent renders nothing so operator-free tasks produce byte-for-byte
 * the prompt they always did. */
function operatorDeveloperSection(criteria: OperatorCriterion[] | undefined): string[] {
  if (!criteria?.length) return [];
  return [
    `## Operator verification required ([operator] criteria)`,
    `These acceptance criteria can only be proven by a human operator with real credentials, a real login, or a paid session — Dealer blocks the merge until the operator records the result, so do not work around the gate. Do not attempt these; ship the ready-to-run probe and a doc, put the exact command in the PR body:`,
    ``,
    ...formatOperatorCriteria(criteria),
    ``,
  ];
}

/** NOT-314: an operator_verification `repair` note, verbatim. Empty/absent
 * renders nothing so ordinary rounds produce byte-for-byte the prompt they always did. */
function operatorRepairSection(note: string | undefined): string[] {
  if (!note?.trim()) return [];
  return [
    `## Operator verification feedback`,
    `A human reviewed the operator-gated criteria and sent the work back instead of verifying. Address this before anything else, and do not ask the operator to re-verify the same head without fixing it:`,
    ``,
    redactCoordinatorLocalPaths(note.trim()),
    ``,
  ];
}

/** NOT-314: the frozen snapshot's `[operator]` criteria for the reviewer.
 * Missing operator evidence is NOT a defect (Dealer gates the merge itself) —
 * but the probe and the doc must exist. Empty/absent renders nothing. */
function operatorReviewerSection(criteria: OperatorCriterion[] | undefined): string[] {
  if (!criteria?.length) return [];
  return [
    `## Operator-gated criteria ([operator]) — not yours to verify`,
    `Missing operator evidence is NOT a defect: Dealer blocks the merge until a human operator records the result, so never raise a blocking finding and never escalate for an unverified [operator] criterion. What you MUST check instead is that the probe and doc exist: the diff must ship the ready-to-run probe for each criterion below, the doc must name the exact command, and the PR body must carry it. A missing probe or doc IS a blocking finding.`,
    ``,
    ...formatOperatorCriteria(criteria),
    ``,
  ];
}

/**
 * NOT-316: the Muse developer sandbox limits, rendered from
 * `MUSE_SANDBOX_CAPABILITIES` (which is tied by test to the real
 * `--sandbox-network` launch flag) instead of hand-written prose, so the
 * prompt cannot drift from what the sandbox actually does. Muse developers
 * only — returns [] otherwise, so non-Muse prompts are byte-for-byte
 * unchanged.
 */
function museEnvironmentLimitsSection(): string[] {
  const caps = MUSE_SANDBOX_CAPABILITIES;
  return [
    `## Environment limits (sandbox network: ${caps.sandboxNetwork})`,
    `This session runs inside the Muse sandbox with network \`${caps.network}\` — these limits come from the launch flags and cannot be worked around:`,
    ``,
    `- Network: ${caps.network} (no DNS — the npm registry and GitHub API are unreachable).`,
    `- Loopback listeners: ${caps.loopbackListen ? "yes" : "no"} — \`listen()\` fails with EPERM, so do not start servers.`,
    `- Browser: ${caps.browser ? "yes" : "no"}.`,
    `- Credentials/Keychain: ${caps.credentialsKeychain ? "yes" : "no"}.`,
    `After one failed attempt at something the environment cannot do (install, listen, browser, credentials), stop and hand off; do not work around the sandbox.`,
    ``,
  ];
}

function acceptanceCriteriaHasTag(acceptanceCriteria: string, tag: "[agent]" | "[ci]" | "[operator]"): boolean {
  return acceptanceCriteria.includes(tag);
}

/**
 * NOT-316: what `[agent]` / `[ci]` tags on acceptance criteria mean for a Muse
 * developer. Rendered only when the AC text carries the tag (per-tag lines)
 * and only for Muse developers — otherwise returns [] so untagged and
 * non-Muse prompts are byte-for-byte what they always were. `[operator]`
 * criteria are owned by the operator-gate section (`operatorDeveloperSection`)
 * and deliberately not duplicated here.
 */
function tagSemanticsDeveloperSection(acceptanceCriteria: string): string[] {
  const lines: string[] = [];
  if (acceptanceCriteriaHasTag(acceptanceCriteria, "[agent]")) {
    lines.push(
      `- \`[agent]\`: verify yourself — prove the criterion with your own in-session runs (targeted tests); your verification is the evidence.`
    );
  }
  if (acceptanceCriteriaHasTag(acceptanceCriteria, "[ci]")) {
    lines.push(
      `- \`[ci]\`: implement or extend the named CI job/test and push — CI is the evidence, do not reproduce it locally.`
    );
  }
  if (!lines.length) return [];
  return [`## Acceptance-criterion tags ([agent] / [ci])`, ...lines, ``];
}

/**
 * NOT-316: how the reviewer judges tagged criteria. Rendered only when the AC
 * text carries the tag (per-tag lines) — untagged reviewer prompts are
 * byte-for-byte what they always were. `[ci]` is judged by the PR check
 * status in the evidence, never by local runs; an `[operator]` criterion is
 * gated by Dealer and missing operator evidence is never a defect (the
 * probe/doc existence check lives in `operatorReviewerSection` and is not
 * duplicated here).
 */
function tagSemanticsReviewerSection(acceptanceCriteria: string): string[] {
  const lines: string[] = [];
  if (acceptanceCriteriaHasTag(acceptanceCriteria, "[ci]")) {
    lines.push(
      `- Judge \`[ci]\` criteria by the PR check status in the evidence (the CI checks section), not by local runs.`
    );
  }
  if (acceptanceCriteriaHasTag(acceptanceCriteria, "[operator]")) {
    lines.push(
      `- Do not mark an \`[operator]\` criterion as a defect — it is gated by Dealer.`
    );
  }
  if (!lines.length) return [];
  return [`## Criterion tags ([ci] / [operator]) — how to judge`, ...lines, ``];
}

/** NOT-272: a resolved product_scope_decision's human note, verbatim. Empty/absent
 * renders nothing so noteless resolves produce byte-for-byte the prompt they always did. */
function scopeDecisionSection(note: string | undefined): string[] {
  if (!note?.trim()) return [];
  return [
    `## Human decision`,
    `A human resolved the product-scope question that was holding this work. This is the decision — follow it. Do not re-derive it, do not re-escalate the same question, and do not write this decision into source comments; it is recorded on the human action.`,
    ``,
    redactCoordinatorLocalPaths(note.trim()),
    ``,
  ];
}

/**
 * NOT-1392: an agent with a deckId is launched with that deck already equipped in its
 * MCP session — the Runner passes the assigned deck (the profile's `deckId`, the only
 * Deck input) directly via the launch headers that fix deck + worktree. There is no
 * per-attempt grant mint, preflight, or MCP config on the developer Runner path, and no
 * `bind_workspace`: the worker *asserts* the fixed binding in-session by calling the
 * approved `get_bound_deck` first and checking the returned ID against the assigned
 * deck — mirroring the reviewer gate (NOT-1145). A wrong or missing ID, or any failed
 * required read, stops the bootstrap before any task work. Worktrees are Dealer-managed
 * checkouts (NOT-149); Deck authority comes from the profile's fixed Deck header via
 * launch selection — no repository-local `.agent-deck/use.json`.
 *
 * Linear (and other deck MCPs) must go through Agent Deck (`list_service_tools` /
 * `call_service_tool`) — never a raw Linear URL / web fetch. When Task/AC only point at
 * a ticket id, that deck fetch *is* the brief, not optional enrichment.
 *
 * Workers never start without a deckId (fail-closed at admission/effect).
 */
/**
 * NOT-278: Muse cannot mechanically disable `cron_*`, so its developer prompt carries this
 * prohibition on top of the standard deck bootstrap. A session that calls one is failed as
 * `muse_cron_used` and escalated to the operator.
 */
function museCronProhibitionSection(): string[] {
  return [
    `Never call \`cron_create\`, \`cron_list\` or \`cron_delete\` and never schedule anything: a session that does is failed and escalated to the operator.`,
    ``,
  ];
}

/**
 * NOT-728: one sentence in both worker prompts — the session runs with a
 * per-session `$TMPDIR` that Dealer deletes when the session ends, so scratch
 * (test output, temp checkouts, downloads) goes there while everything the PR
 * must carry stays in the worktree.
 */
export const SESSION_SCRATCH_PROMPT_LINE =
  "Use `$TMPDIR` for scratch (it is deleted when the session ends) and keep deliverables in the worktree.";

/**
 * 2026-12-03-gha-budget: every developer session end publishes one head and
 * every published head costs a full CI run (NOT-726 pushed PR 50 twice → two
 * CI runs). Rendered in the Required section of both first and repair rounds.
 */
export const CI_BUDGET_PROMPT_LINES: readonly string[] = [
  `Each session end publishes exactly one head and starts CI on it, so before your final commit run the repo-local tests for the change (and \`actionlint\` when you touch \`.github/workflows\`) on that exact tree and record the commands and results in your conclusion — never hand off a head you have not tested locally.`,
  `In a repair round, batch every fix for the findings into this one session's commits so they ship as a single push; do not hand off a partial repair expecting another push.`,
  `Never trigger GitHub Actions yourself: no \`gh run rerun\`, \`gh workflow run\`, workflow_dispatch, empty commits, re-pushed or re-created tags, or any retry loop to restart CI or a release. If CI or Actions cannot start or fails for infrastructure reasons, leave it visible: report it in your conclusion with your local results instead of retrying.`,
];

function agentDeckSection(
  worktreePath: string | undefined,
  deckId: string | null | undefined
): string[] {
  if (!deckId || !worktreePath) {
    return [
      `This session is misconfigured: Agent Deck is required but missing. Stop and report the bootstrap failure — do not improvise without the deck.`,
    ];
  }
  // NOT-1392: mirror the reviewer get_bound_deck assertion (NOT-1145) for
  // developers. The Runner passes the assigned deck (profile deckId — the
  // only Deck input) directly; the session is launched with deck + worktree
  // already fixed, so there is no bind_workspace step. The worker asserts
  // the fixed binding in-session: get_bound_deck first, ID checked against
  // the assigned deck, then every required playbook — all before inspecting
  // or changing the task. A wrong or missing ID stops the bootstrap.
  return [
    `This session was already launched with a fixed deck and worktree — deckId "${deckId}", workspace "this checkout" — via the launch headers that fix both. Skip bind_workspace: do not call bind_workspace for this session, and do not bind a different deck or workspace.`,
    `When Agent Deck MCP tools are present, call the approved get_bound_deck first, before inspecting or changing the task. Verify the ID it returns equals the assigned deck ID "${deckId}" exactly.`,
    `Only after that match, fetch every required playbook via get_playbook before inspecting or changing the task — every required playbook, not only the first one.`,
    `Then list_service_tools / call_service_tool as needed. Ticket detail (Linear, etc.) is only available through Agent Deck service tools — do not web-fetch Linear URLs. If Task/Acceptance criteria only reference a ticket id, fetch that ticket via Agent Deck before implementing; otherwise treat the Task/Acceptance criteria above as authoritative and use Linear only to enrich.`,
    `This bootstrap is a hard gate. Stop before inspecting or changing the task on a wrong or missing ID or on any failed required read, including a failed get_bound_deck lookup or a failed get_playbook read — report the bootstrap failure instead, naming the failed call and why it failed, so the coordinator retries the same round once as infrastructure. Do not inspect or change the task, and do not improvise without the deck.`,
  ];
}

/**
 * NOT-964: reviewer-only Deck bootstrap. Production reviewers always carry a
 * deckId (reviewer-effect fails closed without one), but `deck.connected`
 * only proves the coordinator reached Deck — not that this read-only review
 * session was actually equipped with Agent Deck MCP tools. When the tools
 * are absent and the supplied brief is complete, the reviewer skips bootstrap
 * and judges the diff and test evidence directly; configured failures,
 * incomplete briefs, and required playbooks keep the hard gate. Developers
 * keep the unconditional assertion section above (`agentDeckSection`) — this
 * exception is scoped to review only. NOT-1145: a reviewer launched with a fixed deck+worktree
 * additionally skips the redundant `bind_workspace` (the launch headers
 * already fixed both) and verifies the session via `get_bound_deck` first.
 * NOT-1392: developers mirror that same skip-and-assert gate.
 */
function agentDeckReviewerSection(
  worktreePath: string | undefined,
  deckId: string | null | undefined
): string[] {
  const exception =
    `If Agent Deck MCP tools are absent in this read-only review and the supplied task and acceptance criteria are complete, skip Deck bootstrap and review the diff and test evidence directly. This exception takes precedence over the bind-first requirement in this section.`;
  if (!deckId || !worktreePath) {
    // Deckless reviews name no bind tool (the prompt omits the bind
    // instruction entirely) — the gate retained here is the incomplete-brief
    // / required-playbook case, not a configured-tool failure.
    return [
      `Agent Deck is not configured for this read-only review session.`,
      exception,
      `If the task and acceptance criteria only reference a ticket id or otherwise require Deck context or playbooks, the bootstrap gate still applies — stop and report the missing context instead of improvising.`,
    ];
  }
  // NOT-1145: a reviewer launched with a fixed deck and worktree is already
  // equipped via the launch headers (`agent-deck-bind.ts` verifies the same
  // pairing coordinator-side before spawn). The old prompt then demanded a
  // redundant `bind_workspace` — a second RPC that twice never returned and
  // stalled the review round. The reviewer now verifies the fixed session
  // with the approved `get_bound_deck` read instead: first call, ID checked
  // against the assigned deck, then every required playbook, all before any
  // review work. Developers mirror the same gate since NOT-1392.
  const gateStillApplies =
    `If the tools are present but get_bound_deck or any required get_playbook call fails, or the returned ID is wrong or missing, or if the task and acceptance criteria only reference a ticket id or otherwise require Deck context or playbooks, the bootstrap gate still applies — stop before reviewing and report the bootstrap failure instead of improvising.`;
  return [
    `This read-only review session was already launched with a fixed deck and worktree — deckId "${deckId}", workspace "this checkout" — via the launch headers that fix both. Skip bind_workspace: do not call bind_workspace for this review, and do not bind a different deck or workspace.`,
    `When Agent Deck MCP tools are present, call the approved get_bound_deck first, before reviewing. Verify the ID it returns equals the assigned deck ID "${deckId}" exactly.`,
    `Only after that match, fetch every required playbook via get_playbook before review — every required playbook, not only the first one.`,
    `Then list_service_tools / call_service_tool as needed. Ticket detail (Linear, etc.) is only available through Agent Deck service tools — do not web-fetch Linear URLs. If Task/Acceptance criteria only reference a ticket id, fetch that ticket via Agent Deck before reviewing; otherwise treat the Task/Acceptance criteria above as authoritative and use Linear only to enrich.`,
    `Stop before reviewing on a wrong or missing ID or on any failed required read, including a failed get_bound_deck lookup or a failed get_playbook read. Do not review, approve, or raise a product-scope question for a bootstrap failure — report the bootstrap failure instead, naming the failed call and why it failed, so the coordinator retries the same review round once as infrastructure. State it explicitly in your verdict assessments, e.g. "not reviewed: bootstrap failure — <failed call> failed because <reason>", with no findings, so the coordinator can tell a failed bootstrap from a completed review.`,
    exception,
    gateStillApplies,
  ];
}

export function buildDeveloperPrompt(input: DeveloperPromptInput): string {
  // NOT-1008 repair round 3: the corrected-report re-ask turn is report-only.
  // Every work-directing section below (retry continuation, conflict repair,
  // scope/operator-repair notes, guidance, visual-QA attempts, tag semantics,
  // and the generic Required commit/conclusion block) is suppressed for it, so
  // nothing in the full prompt instructs this session to edit, validate, or
  // commit — only to resubmit the corrected operator-round block.
  const isReportReask = Boolean(input.operatorRound?.reask);
  const opening = isReportReask
    ? `This is the one corrected-report re-ask turn of the issue's operator round. The operator's work already stands on this branch at the current PR head; this turn only resubmits a corrected operator-round report on that same head. Make no new edits in this turn.`
    : input.operatorRound
    ? `This is the issue's one automatic operator round: the last allowed review ended without approval (${
        input.operatorRound.trigger === "bare_escalation" ? "the reviewer escalated without a product question" : "changes requested"
      }). You are on the same branch at the current PR head. No further review runs after this round.`
    : input.retryReason
    ? `This is a retry of round ${input.round} (same review round — prior attempt did not hand off cleanly).`
    : input.round === 1
      ? `You are already on this issue's dedicated branch (already checked out for you by Dealer off ${input.taskSnapshot.baseBranch}). Commit your work there.`
      : `This is repair round ${input.round}. Address every blocking finding below, then commit your changes.`;
  const parts = [
    opening,
    ``,
  ];

  if (input.retryReason && !isReportReask) {
    // Carried text from the earlier attempt: neutralize coordinator-local
    // paths (home directory, Dealer data directory) so a self-contained
    // retry is not rejected by the NOT-1452 prompt guard for naming paths
    // only this coordinator can resolve. The task text below is NOT
    // redacted — that still fails the guard as intended.
    parts.push(
      `## Previous attempt`,
      `- **Last failure:** ${redactCoordinatorLocalPaths(input.retryReason)}`,
      `- Check \`git status\` / \`git log\` on the branch off ${input.taskSnapshot.baseBranch}. Commits from that attempt may already be there — **continue; do not re-implement from scratch**.`,
      `- If the failure was only coordinator GitHub verification (PR create / checks) after work was already committed or pushed, verify acceptance criteria on the existing commits, fix only gaps, commit if needed, then end. Do not open a PR yourself.`,
      ``
    );
    if (input.priorConclusion?.trim()) {
      parts.push(`### Prior implementation conclusion`, redactCoordinatorLocalPaths(input.priorConclusion.trim()), ``);
    }
    if (input.priorVerificationReceipt) {
      parts.push(...formatVerificationReceiptSection(input.priorVerificationReceipt));
    }
  }

  // NOT-310: the conflict repair leads — it is this round's purpose, read before the task.
  // NOT-1008 repair: none of these work directives render on a report-only re-ask.
  if (!isReportReask) {
    parts.push(...conflictRepairSection(input.conflictRepair, Boolean(input.museDeveloper || input.runtime === "muse_code")));
    // NOT-272: the scope decision leads — the developer reads it before the task itself.
    parts.push(...scopeDecisionSection(input.scopeDecisionNote));
    // NOT-314: operator repair feedback leads for the same reason.
    parts.push(...operatorRepairSection(input.operatorRepairNote));
  }

  parts.push(
    `## Task`,
    input.taskSnapshot.title,
    input.taskSnapshot.description,
    ``,
    `## Acceptance criteria`,
    input.taskSnapshot.acceptanceCriteria,
    ``,
    // NOT-314: operator criteria render separately right after the criteria —
    // the worker must not attempt them, only ship the probe + doc.
    ...(isReportReask ? [] : operatorDeveloperSection(input.operatorCriteria)),
    // NOT-316: tag semantics render only for Muse developers whose AC text
    // carries the tags — otherwise nothing, so untagged and non-Muse prompts
    // stay byte-for-byte.
    ...(input.museDeveloper && !isReportReask
      ? tagSemanticsDeveloperSection(input.taskSnapshot.acceptanceCriteria)
      : []),
    ...executionContractSection(input.taskSnapshot.executionContract),
    // NOT-364: frozen source-attachment manifest — local file paths plus
    // external-link metadata and the trust boundary. Empty/absent renders
    // nothing so attachment-free prompts stay byte-for-byte.
    ...sourceAttachmentsDeveloperSection(input.taskSnapshot.sourceAttachments),
  );

  parts.push(...operatorRoundSection(input.operatorRound));

  if (input.findings?.length && !isReportReask) {
    parts.push(`## Findings to address`);
    for (const f of input.findings) {
      const loc = f.file ? ` (${redactCoordinatorLocalPaths(f.file)}${f.line ? `:${f.line}` : ""})` : "";
      parts.push(`- [${f.severity}] ${redactCoordinatorLocalPaths(f.title)}${loc}: ${redactCoordinatorLocalPaths(f.rationale)}`);
    }
    parts.push(``);
  }

  if (!isReportReask) parts.push(...guidanceSection(input.guidance));
  parts.push(...agentDeckSection(input.worktreePath, input.deckId));
  if (input.museDeveloper) parts.push(...museCronProhibitionSection());
  // NOT-316: sandbox limits rendered from MUSE_SANDBOX_CAPABILITIES — Muse
  // developers only, so non-Muse prompts are untouched.
  if (input.museDeveloper) parts.push(...museEnvironmentLimitsSection());
  // NOT-303: the screenshot-path preflight verdict is embedded before the session
  // starts, so the worker reads it instead of discovering the Chrome.app abort
  // mid-session. NOT-381: non-Muse runtimes get the capable-runtime in-session
  // attempt instead of the old blanket no-browser assumption.
  const visualQaPolicy = input.museDeveloper ? "muse" : developerVisualQaPolicy(input.runtime);
  if (!isReportReask) {
    if (visualQaPolicy === "muse") {
      parts.push(...museVisualQaPromptSection(input.museVisualQa ?? checkMuseVisualQa()));
    } else {
      // Reuse the installed headless-shell resolver: when node browser tools
      // are absent, the prompt names the binary as a worker-usable fallback.
      const shell = input.museVisualQa ?? checkMuseVisualQa();
      parts.push(...capableDeveloperVisualQaPromptSection(shell.usable ? shell : undefined));
    }
  }

  // NOT-1008 repair: a report-only re-ask ends with only the corrected
  // operator-round block — none of the generic commit/conclusion requirements.
  if (isReportReask) {
    parts.push(
      `## Required (report-only re-ask)`,
      `Do not edit files, do not run tests or validation, and do not commit anything in this turn.`,
      `Stay on this branch at the current head. End with only the corrected operator-round block described above.`
    );
    return parts.join("\n");
  }

  parts.push(
    `## Required`,
    // NOT-728: the session's scratch root — deleted when the session ends.
    SESSION_SCRATCH_PROMPT_LINE,
    // NOT-315: the coordinator provisions dependencies before the session spawns —
    // the sandbox has no network, so an in-session install can never work.
    `Dependencies are installed; do not run npm install (no network).`,
    // NOT-115: encourage incremental commits so a mid-session death leaves less
    // uncommitted work for dirty_worktree escalation — soft mitigation only.
    // NOT-146: timed-spawn handoff bar is commits + targeted tests for the change.
    // Full suite / Lens run on a separate verify/review budget (NOT-74) — they do not
    // gate developer clean_handoff; the coordinator does not block on full-suite alone.
    `Run targeted tests for the change. A clean handoff is valid with commits plus those targeted tests — full suite / Lens checks are not required inside this timed developer spawn (they run on a separate review/verify budget). Make incremental commits with \`git\` at coherent slice boundaries (for example after the tests for that slice pass) — do not leave all work uncommitted until the very end. A final commit of any remaining changes and the **implementation conclusion** remain required before you exit.`,
    `Commit any remaining changes with \`git\` — do NOT push and do NOT open a pull request; the coordinator pushes your branch and opens/updates the draft PR after this session ends.`,
    ...CI_BUDGET_PROMPT_LINES,
    `Every round, end your reply with a short **implementation conclusion**: what changed, why, any deviations from the acceptance criteria, and known follow-ups. After it, include exactly one block fenced by four backticks whose info string is \`pr-description\` (\`\`\`\`pr-description\`). The block must contain the full PR description for the branch as it now stands, not only this round's change. If the repository contains \`.github/pull_request_template.md\`, \`.github/PULL_REQUEST_TEMPLATE.md\`, \`PULL_REQUEST_TEMPLATE.md\`, or \`docs/pull_request_template.md\`, read it from this worktree, keep every heading, and fill it in. Four-backtick fencing lets triple-backtick code fences survive inside the description.`,
    // NOT-1250: recorded red-first proof for every test added or changed to
    // prove a criterion — the same command red before the fix, green at head.
    // Ordinary rounds only: the report-only re-ask returns above and never
    // renders this block.
    `Red-first proof: for every test you add or change to prove an acceptance criterion, run that exact test command twice. The first run uses your head's test files with every non-test change reverted to the issue base (for example \`git stash\` or \`git checkout <base> -- <non-test paths>\`, followed by restoring them) — that run must fail. The second run, at your final head, must pass. A criterion that no new or changed test proves (docs, \`[ci]\`, \`[operator]\`, pure refactor) gets an \`exempt\` entry instead. Each round repeats every still-valid entry.`,
    `After the \`pr-description\` block, end with exactly one block fenced by four backticks whose info string is \`red-first\`, containing only this JSON:`,
    `\`\`\`\`red-first`,
    `{"entries":[{"criterion":"<first 80 chars of the AC bullet>","test":"<file>::<test name>","command":"<exact command>","preFix":{"result":"fail","excerpt":"<failing assertion, max 600 chars>"},"head":{"result":"pass"}}],"exempt":[{"criterion":"...","reason":"..."}]}`,
    `\`\`\`\``
  );

  return parts.join("\n");
}

/** NOT-961: the operator round's rules and its required structured report. */
const followUpRouting = "Use top-level - [ ] checkboxes for followUp.acceptanceCriteria. End each operator-only criterion with [operator]. If only host proof (such as a real sidebar screenshot), live access verification (such as authenticated GitHub access), or other operator evidence remains, tag every criterion [operator] so Dealer records the finding on the parent issue for an operator — no coding follow-up is filed for it. Leave coding, test and documentation work untagged for developer intake.";

export function operatorRoundSection(op: DeveloperPromptInput["operatorRound"]): string[] {
  if (!op) return [];
  const lines = [
    `## Operator round (one session, no further review)`,
    `The acceptance criteria and execution contract above are frozen — do not rewrite or reinterpret them.`,
    `Last review's findings (classify EVERY one, by fingerprint):`,
  ];
  if (op.findings.length === 0) lines.push(`- (the reviewer reported no findings)`);
  for (const f of op.findings) {
    const loc = f.file ? ` (${redactCoordinatorLocalPaths(f.file)}${f.line ? `:${f.line}` : ""})` : "";
    lines.push(`- \`${f.fingerprint}\` [${f.severity}] ${redactCoordinatorLocalPaths(f.title)}${loc}: ${redactCoordinatorLocalPaths(f.rationale)}`);
  }
  // NOT-1008: the one re-ask turn. The work from the first turn already stands on
  // this branch/head — this turn only resubmits a corrected report block.
  // Repair round 3: the re-ask renders ONLY the report shape below. The work
  // rules that follow for an ordinary operator turn (fix defects, validate,
  // commit) are deliberately absent here, so nothing in this section can
  // send the re-ask session back to editing.
  if (op.reask) {
    lines.push(
      ``,
      `## Operator-round report re-ask — corrected report only`,
      `Your previous operator-round report was rejected: ${op.reask.error}.`,
      `Carried fingerprints (classify each exactly once, with a disposition):`,
      ...(op.findings.length === 0
        ? [`- (the reviewer reported no findings)`]
        : op.findings.map((f) => `- \`${f.fingerprint}\``)),
      `Make no new edits and no new commits in this re-ask: stay on the same branch at the current head and end with only a corrected operator-round block that fixes the validation error above.`,
      ``,
      `End with exactly one block fenced by four backticks whose info string is \`operator-round\`, containing only this JSON:`,
      `\`\`\`\`operator-round`,
      `{"findings":[{"fingerprint":"...","disposition":"fixed"|"follow_up"|"rejected","blocking":true|false,"rationale":"...","followUp":{"title":"...","description":"...","acceptanceCriteria":"- [ ] ..."}}],"validation":{"commands":[{"command":"...","result":"pass"|"fail"|"expected_fail"|"unavailable","summary":"...","setup":{"baseSha":"...","revertedPaths":["..."],"description":"..."}}],"passed":true|false},"finalSha":"<full sha>","exception":null}`,
      `\`\`\`\``,
      followUpRouting,
      `The \`followUp\` field belongs only to \`follow_up\` findings: for \`fixed\` and \`rejected\` findings omit \`followUp\` entirely — never send \`"followUp": null\`. (Dealer accepts an explicit null on a fixed finding as omitted, but every \`follow_up\` finding must carry a \`followUp\` proposal object — a missing, null or malformed proposal on a \`follow_up\` finding holds the round.)`,
      `For an exception use \`"exception":{"kind":"wrong_spec"|"contradictory_spec"|"unbuildable_spec"|"needs_production_data"|"needs_secrets","question":"...","replacement":{"title":"...","description":"...","acceptanceCriteria":"..."}}\`.`,
      `Report the current \`git rev-parse HEAD\` as \`finalSha\` and repeat the validation results already recorded for this head.`,
      `Record only commands run at the final head: use \`"expected_fail"\` for a before-fix reproduction paired with a passing final-head run of the same test command after any leading setup steps (e.g. a red \`git checkout <sha> -- <files> && <cmd>\` pairs with a passing \`<cmd>\`), and \`"unavailable"\` (with a \`summary\` saying why) for a command the sandbox cannot run — never record either as \`"fail"\`. Keep \`command\` to the executable test command only (its path, selector and arguments) — never append reproduction setup as trailing prose or a parenthetical annotation to it; record reproduction setup separately in \`setup\` metadata (\`baseSha\`, \`revertedPaths\`, \`description\`); pairing compares \`command\` and its test target independently of \`setup\`.`,
      ``
    );
    return lines;
  }
  lines.push(
    ``,
    `Rules:`,
    `1. First decide whether the frozen spec is wrong, contradictory or unbuildable, or whether a repair needs production data or secrets. If so, STOP before any edit: commit nothing and report an \`exception\` with exactly one plain question (never include secret values) and, when you can, a corrected replacement proposal (title, description, acceptance criteria) — the frozen issue is closed, never rewritten.`,
    `2. Otherwise classify each finding with a rationale: \`blocking: true\` only for a defect you can reproduce against the frozen contract. Fix every blocking defect once (disposition \`fixed\`) with the smallest change; do not touch anything else.`,
    `3. Every non-blocking finding gets disposition \`follow_up\` (with a \`followUp\` title, description and acceptance criteria) or \`rejected\` (not a defect against the contract, with why). Do not implement follow-ups here.`,
    `4. Validate locally even when nothing needed fixing: run the targeted tests for the change and record only commands run at the final head with their result. Commit your fixes, then report the final \`git rev-parse HEAD\` as \`finalSha\`. Use result \`"expected_fail"\` only for a before-fix reproduction run — pair it with a \`pass\` entry for the same test command run at the final head after any leading setup steps — an expected-fail \`git checkout <sha> -- <files> && <cmd>\` pairs with a passing \`<cmd>\`. Use result \`"unavailable"\` (with a \`summary\` saying why) for a command the sandbox cannot run (no network, Postgres, browser or listening sockets) — an operator is asked to run it and paste the output. Never record a before-fix reproduction or a sandbox-unavailable command as \`fail\`. A command that ran at the final head and failed means \`passed: false\` — never report a failed validation or an unfixed blocker as passed. Keep \`command\` to the executable test command only (its path, selector and arguments) — never append reproduction setup as trailing prose or a parenthetical annotation to it; record reproduction setup separately in \`setup\` metadata (\`baseSha\`, \`revertedPaths\`, \`description\`) on the \`expected_fail\` entry (e.g. the base SHA fix files were reverted to, the reverted paths, with tests at head), never inside \`command\`; pairing compares \`command\` and its test target independently of \`setup\`.`,
    ``,
    `After the pr-description block, end with exactly one block fenced by four backticks whose info string is \`operator-round\`, containing only this JSON:`,
    `\`\`\`\`operator-round`,
    `{"findings":[{"fingerprint":"...","disposition":"fixed"|"follow_up"|"rejected","blocking":true|false,"rationale":"...","followUp":{"title":"...","description":"...","acceptanceCriteria":"- [ ] ..."}}],"validation":{"commands":[{"command":"...","result":"pass"|"fail"|"expected_fail"|"unavailable","summary":"...","setup":{"baseSha":"...","revertedPaths":["..."],"description":"..."}}],"passed":true|false},"finalSha":"<full sha>","exception":null}`,
    `\`\`\`\``,
    `For an exception use \`"exception":{"kind":"wrong_spec"|"contradictory_spec"|"unbuildable_spec"|"needs_production_data"|"needs_secrets","question":"...","replacement":{"title":"...","description":"...","acceptanceCriteria":"..."}}\`.`,
    // NOT-991: the example shape above carries `followUp` on every finding, and
    // sessions copied it as `"followUp": null` for fixed findings — rejected by the
    // schema. Say plainly that the field is omitted, not nulled, off follow_up.
    followUpRouting,
    `The \`followUp\` field belongs only to \`follow_up\` findings: for \`fixed\` and \`rejected\` findings omit \`followUp\` entirely — never send \`"followUp": null\`. (Dealer accepts an explicit null on a fixed finding as omitted, but every \`follow_up\` finding must carry a \`followUp\` proposal object — a missing, null or malformed proposal on a \`follow_up\` finding holds the round.)`,
    ``
  );
  return lines;
}

export interface ReviewerPromptInput {
  taskSnapshot: TaskSnapshot;
  round: number;
  baseSha: string;
  headSha: string;
  /** Trimmed git diff --shortstat for the pinned pair, empty for identical trees. */
  shortstat: string;
  implementationConclusion?: string | null;
  /** The developer round's checks_evidence artifact, rendered as text. */
  checksSummary?: string | null;
  findings?: Finding[];
  /** The generated worktree the agent is actually running in — binding must target this, not the original repo checkout. */
  worktreePath?: string;
  deckId?: string | null;
  /** See DeveloperPromptInput.guidance. */
  guidance?: string[];
  /** NOT-314: the frozen snapshot's `[operator]` criteria, parsed by the
   * coordinator. Renders the not-a-defect section; empty/absent renders nothing. */
  operatorCriteria?: OperatorCriterion[];
  /** NOT-384: SHA-bound CI visual evidence for this head. Absent (or a
   * `not_applicable` head, which the coordinator maps to absent) renders
   * nothing so non-UI prompts stay byte-for-byte. */
  visualEvidence?: ReviewerVisualEvidenceInput;
  /** NOT-1578: supplemental exact-head Tack ci.yml visual-shell bundle
   * (1440x900 + 390x844 captures, mock references, comparison, manifest).
   * Separate from the legacy 375px gate: it never satisfies or creates it.
   * Absent (or not_applicable) renders nothing. */
  tackVisualEvidence?: TackVisualPromptInput;
  /** NOT-381: the latest coordinator-validated visual-QA record for the issue
   * (or the latest loud rejection), SHA-checked against the pinned head inside
   * the section. Absent renders nothing so receipt-free reviews stay
   * byte-for-byte. */
  visualQa?: { record: VisualQaRecord; pinnedHeadSha: string } | null;
  /** NOT-575: the PR's live body, fetched by the coordinator at review time
   * (the sandbox cannot read it). Blank/absent renders nothing so
   * body-free prompts stay byte-for-byte. */
  prBody?: string | null;
  /** NOT-575: recorded operator attestations (verified results and waivers)
   * for the issue, oldest first. Empty/absent renders nothing. */
  operatorAttestations?: OperatorAttestation[];
  /** Name-status paths for the pinned change, including both sides of renames. */
  changedFiles: readonly string[];
  /** NOT-1404 repair round 2: the coordinator-derived effective visual-review
   * requirement, already gated on the same applicability result evidence
   * resolution and the merge hold use (the head changes UI files AND the
   * repository has a Visual workflow, via
   * `effectiveReviewerVisualReviewRequirement`). When supplied it is
   * authoritative — the builder does not recompute the raw NOT-1087 trigger
   * (front-end path or screenshots mention), which alone would re-impose the
   * mandatory desktop/375 judgment on heads the gate released. Absent keeps
   * the raw recomputation below, for callers that never resolved evidence. */
  visualReviewRequirement?: ReviewerVisualReviewRequirement;
  /** Whether the reviewed repository has a web/visual surface; `false` stops
   * conventional entry names alone (`src/index.js`) from requiring visual
   * review. Absent keeps the conservative default (`true`). */
  repoHasWebSurface?: boolean;
  /** NOT-1087: read-only staged copies of the head-bound developer visual-QA
   * screenshots inside the reviewer worktree. Absent renders no staged
   * developer screenshots (the visual-review obligation still applies). */
  developerVisualScreenshots?: StagedVisualQaScreenshots | null;
  /** Self-contained Runner reviewer: the staged visual copies travel with the
   * job as inputFiles and materialize under the reviewer's own checkout, so
   * the prompt names their repo-relative paths (valid on any node) instead of
   * coordinator-local absolute paths the NOT-1452 guard rejects. Absent/false
   * keeps the absolute staged paths byte-for-byte (coordinator-local reviews). */
  visualStagedPathsRelative?: boolean;
  /** NOT-1251: the developer's recorded red-first proof for this issue (the
   * latest `red_first_proof` artifact, read by the coordinator with NOT-1250's
   * `readRedFirstProof`). Rendered — and gated on — only for `feature` /
   * `bug fix` execution contracts; every other review ignores it so its
   * prompt stays byte-for-byte unchanged. */
  redFirstProof?: RedFirstProofArtifact | null;
  /** NOT-1251: files changed between the proof's recorded head SHA and the
   * reviewed head, computed by the coordinator (`listChangedFiles` in
   * reviewer-effect). The list includes BOTH sides of renames and deletions
   * (`git diff --name-status` old+new paths), so a listed test file's
   * absence really does mean it is unchanged in both trees — a plain
   * `--name-only` list (destination only) could rename a listed file away
   * invisibly. Judge staleness from the coordinator's
   * rendered evidence alone. `null` means the coordinator attempted the diff
   * and could not compute it (recorded SHA unavailable); absent means no
   * evidence was supplied. Both render as unverifiable — never acceptable. */
  redFirstProofChangedSinceRecorded?: readonly string[] | null;
  /** NOT-1548: the reviewer session's runtime. `cursor_local` renders the
   * no-plan instruction (Cursor reviewers in ask mode must not call
   * plan-creation tools and must end with the JSON verdict); every other
   * runtime — and absent — keeps the prompt byte-for-byte. */
  runtime?: Runtime | string | null;
  /** NOT-1901: the frozen first-blocking set recovered from persisted reviews
   * of this pass. When non-empty, the prompt shows every frozen blocker and
   * requires an explicit disposition + evidence per blocker. Absent/empty
   * renders no frozen section. */
  frozenBlockers?: readonly FrozenBlocker[] | null;
  /** NOT-1901: head SHA of the most recent valid review before this one. */
  lastReviewedSha?: string | null;
  /** NOT-1901: this attempt is the one corrected-verdict request after a
   * contradictory verdict; the prompt says so and repeats the same rules. */
  correctedVerdict?: boolean;
}

/** NOT-1251: the red-first approval gate applies only to feature and
 * bug-fix contracts. `refactor`, `investigation`, `split child`, and
 * contract-free reviews never see the proof section or the gate. */
export function redFirstGateApplies(
  contract: ExecutionContractV1 | null | undefined
): boolean {
  return contract?.executionMode === "feature" || contract?.executionMode === "bug fix";
}

/**
 * NOT-1939: the frozen criterion texts a blocking finding may cite in
 * `criterionRef` — the structured contract's criteria when the snapshot
 * carries one (authoritative), else the top-level checkbox lines of the
 * frozen acceptance-criteria text, tags included. One home for the parsing:
 * the prompt trace list, the verdict follow-up, and the coordinator's
 * trace context all read the same frozen list.
 */
export function frozenCriterionTexts(snapshot: {
  acceptanceCriteria: string;
  executionContract?: ExecutionContractV1 | null;
}): string[] {
  const contractCriteria = snapshot.executionContract?.acceptanceCriteria ?? [];
  if (contractCriteria.length > 0) {
    return contractCriteria.map((criterion) => criterion.text.trim()).filter(Boolean);
  }
  const texts: string[] = [];
  for (const line of snapshot.acceptanceCriteria.split("\n")) {
    const match = line.match(/^[-*]\s*\[[ xX]?\]\s*(.*)$/);
    const text = match?.[1]?.trim();
    if (text) texts.push(text);
  }
  return texts;
}

/**
 * NOT-1939: the coordinator's trace context for one issue, from the frozen
 * snapshot plus caller-known gate facts. `ciGateRequired` is true only when
 * the snapshot carries `[ci]` criteria; the visual flag stays unset here —
 * only the reviewer effect knows the effective requirement for the head.
 */
export function blockingTraceContextForSnapshot(
  snapshot: {
    acceptanceCriteria: string;
    executionContract?: ExecutionContractV1 | null;
  },
  opts: { visualReviewRequired?: boolean } = {}
): BlockingTraceContext {
  const criteria = frozenCriterionTexts(snapshot);
  return {
    criteria,
    ...(opts.visualReviewRequired !== undefined ? { visualReviewRequired: opts.visualReviewRequired } : {}),
    redFirstGateApplies: redFirstGateApplies(snapshot.executionContract),
    ciGateRequired: criteria.some((text) => hasCiTag(text)),
  };
}

/**
 * NOT-1939: the trace rules rendered identically in the initial reviewer
 * prompt, the retry prompt (round > 1), and the verdict follow-up: a
 * blocking finding must cite a frozen `[agent]` criterion by its exact
 * text (`criterionRef`), demonstrate a regression, or name an applicable
 * Dealer gate. Evidence the frozen criteria do not require — and evidence
 * behind `[operator]`/`[ci]` criteria, which Dealer's gates own — is
 * advice (`non_blocking`), and when visual review is not required missing
 * rendered evidence is `visual QA: not run` advice, never a blocker.
 */
export function blockingTraceLines(
  visualReviewRequired: boolean | undefined,
  criteria: readonly string[] | undefined
): string[] {
  const lines: string[] = [];
  if (criteria?.length) {
    lines.push(`Frozen criteria a blocking finding may cite in "criterionRef" (exact text, copied verbatim):`);
    for (const criterion of criteria) {
      const owner = hasTrailingOperatorTag(criterion)
        ? "an [operator] criterion — the operator_verification gate owns its evidence, so a request for it is advice only"
        : hasCiTag(criterion)
          ? "a [ci] criterion — the CI gate owns its evidence, so a request for it is advice only"
          : "a Builder-satisfiable criterion — a blocking finding may cite it";
      lines.push(`- \`${redactCoordinatorLocalPaths(criterion)}\` — ${owner}`);
    }
  }
  lines.push(
    `- A "blocking" finding must trace to exactly one of: (1) a frozen acceptance criterion the Builder can satisfy ([agent]), cited by setting "criterionRef" to that criterion's exact text; (2) a demonstrated regression ("basis":"regression" with "diffEvidence" and "failedBehavior"); or (3) an unmet Dealer mandatory gate ("basis":"mandatory_gate" with "contractGate" naming the gate exactly: "red-first", "required-visual-review", or "required-ci-checks"). A blocking finding tracing to none of these — including a request for evidence the frozen criteria do not require, and evidence behind an [operator] or [ci] criterion (Dealer's operator_verification and CI gates own those) — is advice: keep it visible as "non_blocking", never "blocking".`
  );
  if (visualReviewRequired === false) {
    lines.push(
      `- Dealer visual review is NOT required for this head: missing rendered/screenshot evidence is advice only — record \`visual QA: not run\` in "evidenceAssessment" and add NO "blocking" finding for it; keep any such request "non_blocking".`
    );
  } else if (visualReviewRequired === undefined) {
    lines.push(
      `- When Dealer visual review is not required for this head, missing rendered evidence is reported as \`visual QA: not run\` in "evidenceAssessment" with no blocking finding — it is advice ("non_blocking"), never a blocker.`
    );
  }
  return lines;
}

/** NOT-1251: the test file an entry proves — canonical entries record
 * `<test file>::<test name>`; a bare name without `::` is its own file part. */
function redFirstTestFile(test: string): string {
  const sep = test.indexOf("::");
  return (sep >= 0 ? test.slice(0, sep) : test).trim();
}

/**
 * NOT-1251: the recorded red-first proof — NOT-1250's canonical artifact
 * (`RedFirstProofArtifact`): each entry's criterion, test, command, pre-fix
 * excerpt and head result, each exemption (`exempt`) with its reason, and
 * the recorded head SHA beside the reviewed head SHA. A missing or malformed
 * state renders with its error so the reviewer can name it. When the
 * recorded SHA differs from the reviewed head, the section renders the
 * coordinator-computed recorded..reviewed changed-files evidence (both
 * sides of renames/deletions — see `redFirstProofChangedSinceRecorded`):
 * use this evidence alone to judge staleness. Rendered only
 * under the feature/bug-fix gate; anything else renders nothing so those
 * prompts stay byte-for-byte.
 */
function redFirstProofSection(
  contract: ExecutionContractV1 | null | undefined,
  input: RedFirstProofArtifact | null | undefined,
  reviewedHeadSha: string,
  changedSinceRecorded: readonly string[] | null | undefined
): string[] {
  if (!redFirstGateApplies(contract)) return [];
  if (!input || input.state !== "present") {
    const state = input?.state ?? "missing";
    const error =
      input?.error ||
      (state === "missing"
        ? input
          ? "no red-first block was recorded for this round"
          : "no red_first_proof artifact recorded for this issue"
        : `red-first proof state: ${state}`);
    return [
      `## Red-first proof`,
      `Red-first proof state: ${state} — ${error}. No test was recorded as failing on the pre-fix code for this head. Approval requires convincing red-first proof (see the verdict rules below): name this state as a "blocking" finding with fingerprint "red-first-proof-missing" — never "escalated", and never set "productScopeQuestion" for it.`,
      ``,
    ];
  }
  const proof = input.proof ?? { entries: [], exempt: [] };
  const recordedSha = input.headSha;
  const lines = [
    `## Red-first proof`,
    `Recorded head: \`${recordedSha ?? "(none recorded)"}\` · Reviewed head: \`${reviewedHeadSha}\``,
  ];
  const sameHead =
    recordedSha !== null &&
    recordedSha.trim().toLowerCase() === reviewedHeadSha.trim().toLowerCase();
  if (sameHead) {
    lines.push(`The recorded head SHA equals the reviewed head SHA.`);
  } else if (Array.isArray(changedSinceRecorded)) {
    const changed = [...new Set(changedSinceRecorded.map((p) => p.trim()).filter(Boolean))];
    lines.push(
      `The recorded head SHA differs from the reviewed head SHA. Coordinator-verified files changed between the recorded head and the reviewed head (\`git diff --name-status\` recorded..reviewed, computed by the coordinator — both sides of renames and deletions are listed, so a listed test file absent here is unchanged in both trees):`
    );
    if (changed.length === 0) {
      lines.push(`- (none — no files changed between the recorded head and the reviewed head)`);
    } else {
      const shown = changed.slice(0, 30);
      for (const file of shown) lines.push(`- \`${file}\``);
      if (changed.length > shown.length) {
        lines.push(`- (+${changed.length - shown.length} more)`);
      }
    }
    const listedTestFiles = [
      ...new Set(proof.entries.map((entry) => redFirstTestFile(entry.test)).filter(Boolean)),
    ];
    if (listedTestFiles.length > 0) {
      // Sound only because `changed` lists BOTH sides of renames/deletions
      // (see `redFirstProofChangedSinceRecorded`): a renamed-away listed
      // file appears here under its old path, so absence means unchanged.
      const changedSet = new Set(changed);
      const changedListed = listedTestFiles.filter((file) => changedSet.has(file));
      if (changedListed.length === 0) {
        lines.push(
          `Coordinator-verified: every listed test file is unchanged since the recorded head (${listedTestFiles.map((f) => `\`${redactCoordinatorLocalPaths(f)}\``).join(", ")}).`
        );
      } else {
        lines.push(
          `Coordinator-verified: listed test file(s) CHANGED since the recorded head (${changedListed.map((f) => `\`${redactCoordinatorLocalPaths(f)}\``).join(", ")}) — the proof is stale for those entries.`
        );
      }
    }
  } else {
    lines.push(
      `The recorded head SHA differs from the reviewed head SHA, and the coordinator could not verify which files changed since the recorded head — treat this proof as stale. Rely only on coordinator-rendered evidence.`
    );
  }
  lines.push(``);
  if (proof.entries.length === 0) {
    lines.push(`Entries: (none recorded — no test was recorded as failing on the pre-fix code)`);
  } else {
    lines.push(`Entries (each test failed on the pre-fix code and passes at head, as recorded):`);
    for (const entry of proof.entries) {
      lines.push(
        `- Criterion: ${redactCoordinatorLocalPaths(entry.criterion)}`,
        `  Test: ${redactCoordinatorLocalPaths(entry.test)}`,
        `  Command: \`${redactCoordinatorLocalPaths(entry.command)}\``,
        `  Pre-fix failure excerpt:`,
        "```",
        redactCoordinatorLocalPaths(entry.preFix.excerpt),
        "```",
        `  Head result: ${entry.head.result}`
      );
    }
  }
  lines.push(``);
  if (proof.exempt.length === 0) {
    lines.push(`Exemptions: (none recorded)`);
  } else {
    lines.push(`Exemptions:`);
    for (const exemption of proof.exempt) {
      lines.push(`- Criterion: ${redactCoordinatorLocalPaths(exemption.criterion)} — reason: ${redactCoordinatorLocalPaths(exemption.reason)}`);
    }
  }
  lines.push(``);
  return lines;
}

/**
 * NOT-1901: the one JSON verdict schema, reused verbatim in the initial
 * reviewer prompt, infra retries, verdict follow-ups, and corrected-verdict
 * requests — every turn asks for exactly the same shape.
 */
export const REVIEWER_VERDICT_SCHEMA =
  '{"verdict":"approved"|"changes_requested"|"escalated","baseSha":"...","headSha":"...","acceptanceCriteriaAssessment":"...","evidenceAssessment":"...","exitPredicateAssessment":"...","findings":[{"fingerprint":"stable-slug","severity":"blocking"|"non_blocking","title":"...","rationale":"...","file":"...","line":0,"basis":"regression"|"mandatory_gate","diffEvidence":"...","failedBehavior":"...","contractGate":"...","criterionRef":"..."}],"frozenDispositions":[{"fingerprint":"...","disposition":"resolved"|"unresolved","evidence":"...","failedBehavior":"..."}],"risks":["..."],"productScopeQuestion":"..."}';

const REVIEWER_RESULT_SHAPE = REVIEWER_VERDICT_SCHEMA;

/**
 * NOT-1901: the frozen first-blocking set, rendered identically in initial,
 * retry, follow-up, and corrected-verdict prompts. The set comes from the
 * coordinator's persisted reviews — never from this session — so it is the
 * same after a restart or a reviewer change.
 */
export function frozenBlockersSection(
  frozen: readonly FrozenBlocker[] | null | undefined,
  lastReviewedSha: string | null | undefined
): string[] {
  if (!frozen?.length) return [];
  const lines = [
    `## Frozen blocking findings (first valid review of this pass — the repair target does not move)`,
    `These blockers were frozen from the first valid substantive review of this pass and recovered from the coordinator's persisted reviews. They are the repair target: do not replace them with new requests.`,
  ];
  if (lastReviewedSha) lines.push(`Last reviewed SHA: ${lastReviewedSha}`);
  lines.push(``);
  for (const b of frozen) {
    const loc = b.file ? ` (${redactCoordinatorLocalPaths(b.file)}${b.line ? `:${b.line}` : ""})` : "";
    lines.push(
      `- \`${b.fingerprint}\` [blocking] ${redactCoordinatorLocalPaths(b.title)}${loc} (first reviewed at ${b.firstHeadSha}): ${redactCoordinatorLocalPaths(b.rationale)}`
    );
  }
  lines.push(
    ``,
    `For EVERY frozen blocker above, set exactly one entry in "frozenDispositions" with a non-empty "evidence": "resolved" only when this head demonstrably fixes it (cite the behavior/test you checked), or "unresolved" with "failedBehavior" naming the behavior that still fails at this head. A repeated slug alone proves nothing — re-listing a frozen fingerprint without that evidence is not a blocker.`,
    `A new blocking finding may block only when it is a demonstrated regression introduced by the repair ("basis":"regression" with "diffEvidence" citing the repair diff and "failedBehavior" naming what now fails), a frozen [agent] criterion cited by its exact text in "criterionRef", or an unmet mandatory Dealer gate ("basis":"mandatory_gate" with "contractGate" naming "red-first", "required-visual-review", or "required-ci-checks"). Any other late suggestion — including a request to undo a frozen fix without that regression evidence, evidence the frozen criteria do not require, or evidence behind an [operator]/[ci] criterion — is advisory: keep it visible as a "non_blocking" finding, never "blocking".`,
    `Approve only with explicit valid approval on the current base/head: every frozen blocker dispositioned "resolved" with evidence and no blocking finding.`,
    ``
  );
  return lines;
}

function reviewerContractSection(baseSha: string, headSha: string, visualReviewRequired: boolean | undefined = false, redFirstGate = false, frozen: readonly FrozenBlocker[] | null | undefined = undefined, criteria: readonly string[] | undefined = undefined): string[] {
  // Verdict table matches docs/PRD_ISSUE_COORDINATION.md §6.4 / design NOT-150 — do not drift.
  return [
    `## Required final JSON block`,
    `End your reply with exactly one fenced \`\`\`json block shaped like:`,
    REVIEWER_RESULT_SHAPE,
    `Rules (verdict contract):`,
    `- Set "baseSha" to exactly "${baseSha}" and "headSha" to exactly "${headSha}" — these are the coordinator-verified SHAs you were checked out at, not values you compute.`,
    `- "fingerprint" must be a short, stable slug for the finding (e.g. "missing-null-check-args-ts") so the same issue re-found next round is recognized as recurring, not duplicated.`,
    `- "findings" holds every blocking AND non-blocking observation; "risks" is uncertainties that are not findings tied to a location.`,
    // NOT-306: the execution contract (when the task carries one) is judged,
    // not just the prose criteria — the exit predicate and each criterion's
    // stated evidence get their own assessments on top of the AC verdict.
    `- "acceptanceCriteriaAssessment" judges the acceptance criteria; "evidenceAssessment" must judge EACH criterion's stated evidence (where to look, action/command, expected result) one by one — never a blanket "evidence looks good".`,
    `- When the task carries an execution contract, set "exitPredicateAssessment" to whether the frozen exit predicate observably holds at this tip, and "approved" additionally requires the exit predicate to hold (AC met alone is not enough). Tasks without a contract omit "exitPredicateAssessment".`,
    `- "approved": AC met for this tip and no finding is "blocking" (non_blocking nits allowed).`,
    // NOT-1901: frozen-set rules ride with the verdict contract on every
    // review after the freeze (initial, retry, and corrected alike).
    ...(frozen?.length
      ? [
          `- Frozen blockers (see "## Frozen blocking findings" above): disposition EVERY frozen fingerprint exactly once in "frozenDispositions" with evidence; "unresolved" requires "failedBehavior". A repeated slug alone proves nothing.`,
          `- New blockers block only as "basis":"regression" (with "diffEvidence" + "failedBehavior"), a frozen [agent] criterion cited in "criterionRef", or "basis":"mandatory_gate" (with "contractGate" naming "red-first", "required-visual-review", or "required-ci-checks"); every other late suggestion stays visible as advisory "non_blocking".`,
        ]
      : []),
    // NOT-1939: the trace every blocking finding must cite, on the initial,
    // retry, and follow-up prompts alike.
    ...blockingTraceLines(visualReviewRequired, criteria),
    `- "changes_requested": any "blocking" finding a coding pass can address.`,
    `- "escalated": only when acceptance criteria / product scope are ambiguous, contradictory, or need a human product call — not ordinary code defects, not "diff too large". You MUST set non-empty "productScopeQuestion"; omit the field otherwise.`,
    // NOT-1087: the UI visual-review gate rides with the verdict rules. Only
    // rendered for UI-affecting reviews (see `reviewerVisualReviewRequirement`)
    // so backend-only prompts keep exactly the rules above.
    ...(visualReviewRequired
      ? [
          `- Visual-review gate: "approved" additionally requires the visual review above — the actual current-head screenshots for each changed screen opened and judged at BOTH desktop width (1440px or wider) and exactly 375px, recorded in "evidenceAssessment" (image, width, observations per screen/width), with no visual blocking finding — or, when a required image is unavailable, the exact gap recorded as \`visual QA: not run (<screen>, <width needed>, <what was available or stale>)\` with no visual pass claimed. Passing functional criteria alone never records a visual pass for a UI-affecting change.`,
          `- Visual defects and missing evidence: a fixable defect at either width is a "blocking" finding (use "changes_requested" even when every functional requirement passes); a defect the ticket/acceptance criteria literally mandate is a blocking conflict — "escalated" with a specific "productScopeQuestion" naming the mandated defect. Missing evidence is operator evidence, not product scope and not a defect: never escalate it or set "productScopeQuestion" for it, add NO blocking finding solely for unavailable evidence, and judge the code alone — Dealer's operator_verification gate holds the merge until a human operator supplies, verifies, or waives the missing screenshots, so no coding round starts solely for unavailable evidence.`,
        ]
      : []),
    // NOT-1251: the red-first gate rides with the verdict rules, only for
    // feature / bug-fix contracts (see `redFirstGateApplies`) — every other
    // review keeps exactly the rules above.
    ...(redFirstGate
      ? [
          `- Red-first gate: "approved" additionally requires convincing red-first proof for this feature or bug fix contract (see "## Red-first proof" above). Every acceptance criterion not tagged [ci] or [operator] must either have a red-first entry whose test appears in the diff, or an exemption whose reason you accept. Judge each entry's pre-fix excerpt: it must show the defect the criterion describes, not an unrelated error such as an import failure or a syntax error. The proof's recorded head SHA must equal the reviewed head, or the coordinator-verified changed-files evidence rendered in "## Red-first proof" must show the listed test files unchanged since the recorded head. A mismatched SHA without that rendered evidence (or with a listed test file changed) is stale. Name the red-first status for each criterion in "evidenceAssessment". A missing, malformed, stale or unconvincing proof is a "blocking" finding with fingerprint "red-first-proof-missing" (absent or unusable proof, or a criterion with neither an entry nor an accepted exemption) or "red-first-proof-weak" (the excerpt shows an unrelated error, the entry's test is not in the diff, or the recorded head is stale without coordinator-verified unchanged test files). Missing red-first proof is a code-round finding: never "escalated", and never set "productScopeQuestion" for it.`,
        ]
      : []),
    // NOT-303: a missing screenshot is never a pass. Some runtimes (Muse Code: the
    // Chrome.app headless abort) cannot do visual QA in-session and say so in the
    // conclusion — echo that as "visual QA not run" in "evidenceAssessment".
    `- A missing screenshot or DOM capture is never verification: if the change has UI-visible effects and no visual evidence is in the diff, the conclusion, or the checks, state "visual QA not run" in "evidenceAssessment" — do not read the absence as a pass.`,
    `- You cannot edit files, push, or publish anything — you only return this JSON. The coordinator publishes it to GitHub on your behalf.`,
  ];
}

/**
 * NOT-384: SHA-bound CI visual evidence for this head. `available` names the
 * staged paths, both SHAs, and the diff summary, and instructs the reviewer to
 * judge the screenshots and the base-vs-head diff at both viewports. `missing`
 * and `failed` name the state and forbid a visual pass — and forbid a blocking
 * finding about the missing evidence itself, since Dealer holds the head for a
 * human operator automatically (a repair round must never start solely for
 * missing visual evidence). Absent renders nothing.
 */
/**
 * Display form of a staged visual path. Repo-relative mode (self-contained
 * reviewer whose staged copies arrive as inputFiles under its own checkout)
 * strips the coordinator worktree prefix — falling back to the
 * `.agent-dealer-visual/` segment — so no coordinator-local path is named.
 * Absolute mode returns the path unchanged, byte-for-byte.
 */
function displayStagedPath(
  p: string,
  worktreePath: string | undefined,
  relative: boolean | undefined
): string {
  if (!relative) return p;
  if (worktreePath) {
    const prefix = worktreePath.endsWith("/") ? worktreePath : `${worktreePath}/`;
    if (p.startsWith(prefix)) return p.slice(prefix.length);
  }
  const idx = p.indexOf("/.agent-dealer-visual/");
  if (idx >= 0) return p.slice(idx + 1);
  return p;
}

function visualEvidenceSection(
  evidence: ReviewerVisualEvidenceInput | undefined,
  worktreePath?: string,
  stagedPathsRelative?: boolean
): string[] {
  if (!evidence) return [];
  const head8 = evidence.headSha.slice(0, 8);
  if (evidence.state === "available") {
    const staged = evidence.staged;
    const lines = [
      `## Visual evidence (CI-captured at ${head8})`,
      `The \`Visual\` CI workflow captured this exact head (\`${evidence.headSha}\`, base \`${evidence.baseSha}\`${evidence.runId != null ? `, run ${evidence.runId}` : ""}) at the required viewports (1440x900 and 390x800), running each route's interaction steps before the screenshot. Judge the screenshots and the base-vs-head diff at both viewports — a nonzero pixel diff is evidence, never an automatic failure; decide whether the rendered changes match the task. A genuine rendered defect IS a coding finding; captures you cannot judge are a risk, never a pass.`,
      ``,
    ];
    if (staged) {
      lines.push(
        `- Head captures: \`${displayStagedPath(staged.screenshotsDir, worktreePath, stagedPathsRelative)}/\``,
        `- Baseline captures: \`${displayStagedPath(staged.baselineDir, worktreePath, stagedPathsRelative)}/\``,
        `- Diffs and summary: \`${displayStagedPath(staged.diffDir, worktreePath, stagedPathsRelative)}/\``,
        ``
      );
    }
    if (evidence.files) {
      for (const name of ["ui-screenshots", "ui-baseline", "ui-diff"] as const) {
        const listing = evidence.files[name];
        const extra =
          listing.total > listing.files.length ? ` (+${listing.total - listing.files.length} more)` : "";
        lines.push(
          `\`${name}/\` (${listing.total} files${extra}): ${listing.files.map((f) => `\`${f}\``).join(", ") || "(empty)"}`
        );
      }
      lines.push(``);
    }
    lines.push(
      `### Diff summary (\`SUMMARY.md\`${staged?.summaryPath ? ` at \`${displayStagedPath(staged.summaryPath, worktreePath, stagedPathsRelative)}\`` : ""})`,
      evidence.summary ? redactCoordinatorLocalPaths(evidence.summary) : evidence.summary ?? "(the staged ui-diff directory has no SUMMARY.md — judge the diff PNGs directly)",
      ``,
      `Read the PNGs with your file tools — every path above is inside your read-only checkout. Record \`visual QA: verified (<n> shots at ${head8})\` in \`evidenceAssessment\`, naming the shots you judged.`,
      ``
    );
    return lines;
  }
  const reason = evidence.reason ?? "no usable CI visual captures";
  const lines = [
    `## Visual evidence: ${evidence.state} — no usable CI captures for this head`,
    `The \`Visual\` CI workflow produced no usable screenshots for this exact head (\`${evidence.headSha}\`, base \`${evidence.baseSha}\`): ${reason}.`,
    ``,
  ];
  // NOT-1087 repair round 3: a downgraded capture set (desktop present, the
  // exactly-375px shot missing) still stages the shots that do exist — name
  // them as partial evidence without letting them satisfy the missing width.
  if (evidence.staged) {
    lines.push(
      `Partial staged captures exist at \`${displayStagedPath(evidence.staged.screenshotsDir, worktreePath, stagedPathsRelative)}/\` — judge only the widths actually present there; a present shot never substitutes for a missing required width.`,
      ``
    );
  }
  lines.push(
    `Do NOT report a visual pass: write \`visual QA: not run (${evidence.state})\` in \`evidenceAssessment\`. Do not raise a blocking finding about the missing evidence itself — Dealer holds this head for a human operator automatically, and a repair round must never start solely for missing visual evidence. Judge only the code in the diff.`,
    ``,
  );
  return lines;
}

/**
 * NOT-1578: the supplemental Tack ci.yml bundle section. Available renders
 * provenance (repo, ci.yml run, artifact, full head) and the actual staged
 * paths for captures (labelled by viewport), mock references (labelled as
 * references, never captures), comparison.md and the manifest, so the
 * reviewer compares the app images against the mock references. Unavailable
 * explains the infrastructure gap and routes it to CI/the operator — never
 * a speculative code change. This evidence is separate from the legacy
 * 375px gate: 390x844 never counts as 375px.
 */
function tackVisualEvidenceSection(
  evidence: TackVisualPromptInput | undefined,
  worktreePath?: string,
  stagedPathsRelative?: boolean
): string[] {
  if (!evidence) return [];
  const head8 = evidence.headSha.slice(0, 8);
  const provenance = [
    evidence.repo ? `repo \`${evidence.repo}\`` : null,
    evidence.runId != null ? `ci.yml run ${evidence.runId}` : null,
    `artifact \`${evidence.artifactName}\``,
  ].filter(Boolean).join(", ");
  if (evidence.state === "available" && evidence.staged) {
    const stagedDir = displayStagedPath(evidence.staged.stagedDir, worktreePath, stagedPathsRelative);
    const lines = [
      `## Tack visual-shell screenshots (supplemental, CI-captured at ${head8})`,
      `Tack's \`ci.yml\` visual shell screenshots job captured this exact head (\`${evidence.headSha}\`, base \`${evidence.baseSha}\`; ${provenance}). These are supplemental screenshots for server-rendered pages: compare the app captures against the mock reference images below at each viewport. A genuine rendered defect IS a coding finding; captures you cannot judge are a risk, never a pass. This supplemental evidence is separate from the legacy desktop/375px gate — the 390x844 phone capture never counts as 375px, and reference images never count as captures.`,
      ``,
      `- Staged bundle (read-only copies): \`${stagedDir}/\``,
    ];
    for (const rel of evidence.captures.desktop) lines.push(`- App capture — desktop 1440x900: \`${stagedDir}/${rel}\``);
    for (const rel of evidence.captures.phone390x844) lines.push(`- App capture — phone 390x844: \`${stagedDir}/${rel}\``);
    for (const rel of evidence.references) lines.push(`- Mock reference (not a capture): \`${stagedDir}/${rel}\``);
    if (evidence.comparisonPath) lines.push(`- Comparison: \`${stagedDir}/${evidence.comparisonPath}\``);
    if (evidence.manifestPath) lines.push(`- Manifest: \`${stagedDir}/${evidence.manifestPath}\``);
    lines.push(
      ``,
      `### Comparison (\`comparison.md\`, validated against this head)`,
      evidence.comparisonText ? redactCoordinatorLocalPaths(evidence.comparisonText) : "(comparison.md staged in the bundle above)",
      ``,
      `Open the PNGs with your file tools and judge each app capture against its mock reference. In \`evidenceAssessment\`, record the supplemental Tack judgment per viewport (1440x900 and 390x844 at ${head8}, with the run and artifact above) — without claiming a 375px judgment from the 390x844 shot.`,
      ``
    );
    return lines;
  }
  return [
    `## Tack visual-shell screenshots: unavailable — no usable exact-head bundle`,
    `No usable Tack ci.yml visual-shell bundle exists for this exact head (\`${evidence.headSha}\`, base \`${evidence.baseSha}\`; ${provenance}): ${evidence.reason ?? "no exact-head bundle"}.`,
    ``,
    `This is an infrastructure gap, not a code defect: route it to CI or the operator (Dealer surfaces it automatically). Do not request a speculative code change and do not raise a blocking finding solely for the missing bundle, do not record a supplemental visual pass, and never treat a stale or another-repository bundle as this head's screenshots. Judge only the code in the diff.`,
    ``,
  ];
}

/** NOT-575: cap for the live PR body embedded as reviewer evidence — a body
 * can carry a full ticket description plus pasted output. */
export const PR_BODY_EVIDENCE_MAX_CHARS = 8000;

/** NOT-575: at most this many attestations render (the most recent win). */
export const OPERATOR_ATTESTATIONS_MAX_COUNT = 5;

/** NOT-575: per-attestation note cap — pasted probe output can be long. */
export const OPERATOR_ATTESTATION_NOTE_MAX_CHARS = 2000;

function capText(text: string, maxChars: number, what: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}\n\n... [${what} truncated to ${maxChars} characters]`;
}

/**
 * NOT-575: the PR's live body as reviewer evidence. The reviewer's sandbox
 * has no network and no `gh`, so ticket evidence that says to paste output,
 * commands, or verification notes in the PR body is invisible to it unless
 * the coordinator embeds the body here. Pasted output that matches the
 * criterion IS the evidence — never escalate only because it lives in the PR
 * body instead of the diff. Blank/absent renders nothing. Coordinator roots
 * naming this host's home/data directories are redacted before truncation
 * (NOT-1533): the live PR body is carried text, and a literal home/data path
 * pasted into it must not fail the self-contained prompt guard — the
 * original PR is never modified, only this embedded copy is neutralized.
 */
export function prBodyEvidenceSection(prBody: string | null | undefined): string[] {
  if (!prBody?.trim()) return [];
  return [
    `## PR body (live — evidence pasted there counts)`,
    `Your sandbox cannot read the PR body, so the coordinator fetched it live for this review. When a criterion's stated evidence says to paste output, a command, or verification notes in the PR body, that pasted text IS the evidence — judge it like any other evidence and never escalate only because it lives here instead of in the diff.`,
    ``,
    capText(redactCoordinatorLocalPaths(prBody), PR_BODY_EVIDENCE_MAX_CHARS, "PR body"),
    ``,
  ];
}

/**
 * NOT-575: recorded operator attestations as reviewer evidence. A `verified`
 * result's note carries the operator's pasted output; a `waive` carries the
 * waiver reason. Either counts as the evidence for the criteria it names —
 * never escalate for evidence an attestation already provides. A result
 * pinned to a different head does not release this head's gate (Dealer
 * handles that itself), but its pasted output is still evidence you can
 * judge. Empty/absent renders nothing.
 */
export function operatorAttestationsSection(
  attestations: OperatorAttestation[] | undefined,
  pinnedHeadSha: string
): string[] {
  if (!attestations?.length) return [];
  const shown = attestations.slice(-OPERATOR_ATTESTATIONS_MAX_COUNT);
  const lines = [
    `## Operator attestations (recorded results count as evidence)`,
    `A human operator already recorded these results on this issue. A recorded result counts as the evidence for the criteria it names — never escalate for evidence an attestation below already provides. Only a result pinned to this exact head (\`${pinnedHeadSha.slice(0, 8)}\`) releases this head's merge gate; other heads' output below is still evidence you can judge.`,
    ``,
  ];
  for (const attestation of shown) {
    const head8 = attestation.headSha.slice(0, 8);
    const pinned = attestation.headSha === pinnedHeadSha ? "this head" : `head \`${head8}\``;
    const by = attestation.by ? ` by ${attestation.by}` : "";
    const at = attestation.at ? ` at ${attestation.at}` : "";
    lines.push(`### ${attestation.kind === "verified" ? "Verified" : "Waived"} (${pinned}${by}${at})`);
    if (attestation.criteria.length > 0) {
      for (const criterion of attestation.criteria) lines.push(`- Criterion: ${criterion}`);
    }
    lines.push(
      attestation.note.trim()
        ? capText(redactCoordinatorLocalPaths(attestation.note), OPERATOR_ATTESTATION_NOTE_MAX_CHARS, "attestation note")
        : "(no note recorded)",
      ``
    );
  }
  if (attestations.length > shown.length) {
    lines.push(`... [${attestations.length - shown.length} older attestation(s) omitted]`, ``);
  }
  return lines;
}

/**
 * NOT-1087: changed-path classification for the reviewer visual-review gate.
 * A path triggers visual review when it is a template, a stylesheet, or
 * front-end JS/TSX — JSX/TSX anywhere (they render UI), templates and styles
 * anywhere, and plain script extensions at a front-end location: a known
 * front-end directory segment (`web`, `dashboard`, `routes`, `assets/js`,
 * `renderer`, …) or a hyphen-delimited front-end token inside a longer
 * segment (`web-client` in `packages/web-client/src/store.ts`), a
 * `.client.`/`.browser.`/`.web.` filename marker, a conventional entry file
 * under `src/` or at the repo root, so common front-end trees
 * (`apps/dashboard/src/main.ts`, `app/routes/…`, `src/routes/…`) are covered.
 * A bare `app`/`apps` segment is NOT such a signal — `apps/payments/…` is a
 * conventional back-end application tree — so under `apps/<name>/…` a
 * front-end segment, token, or route/page/layout stem downstream must carry
 * the classification. Clearly backend locations veto first — a
 * `server`/`backend` segment, a top-level `api`/`scripts`/`tools`/`cli`/
 * `services`/`worker` directory, a `.server.`/`.node.` marker or a `server`
 * entry stem, and plain-script test files — so a backend-only `.ts` change
 * still does not trigger it. Pure.
 */
const VISUAL_TEMPLATE_EXTENSIONS = new Set([
  ".html", ".htm", ".hbs", ".handlebars", ".ejs", ".erb", ".jinja", ".jinja2",
  ".j2", ".njk", ".liquid", ".mustache", ".twig", ".astro", ".vue", ".svelte",
  ".razor", ".cshtml", ".mdx", ".pug", ".haml", ".slim", ".jsp", ".gsp",
  ".asp", ".aspx", ".ascx", ".tpl", ".ftl", ".volt", ".latte",
]);
const VISUAL_STYLE_EXTENSIONS = new Set([".css", ".scss", ".sass", ".less", ".styl", ".stylus"]);
const VISUAL_JSX_EXTENSIONS = new Set([".jsx", ".tsx"]);
const VISUAL_SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);
const FRONT_END_PATH_SEGMENTS = new Set([
  "web", "frontend", "front-end", "client", "ui", "public", "static",
  "component", "components", "page", "pages", "view", "views",
  "template", "templates", "style", "styles",
  "js", "javascript", "renderer", "assets", "browser",
  // NOT-1087 repair round 3: conventional app trees that hold plain
  // front-end scripts (`apps/dashboard/src/main.ts`, `app/routes/index.ts`,
  // `src/routes/home.ts`) — the earlier list missed every one of them. The
  // bare `app`/`apps` segments deliberately stay OUT of this set (operator
  // round): `apps/payments/src/processor.ts` is a back-end application, so
  // an `apps/<name>` tree needs a downstream front-end signal (below)
  // instead of the generic segment rescuing every app.
  "dashboard", "routes", "route", "router", "routing",
  "screens", "screen", "layouts", "layout", "hooks", "hook",
  "spa", "site", "webapp", "web-app", "electron",
]);
/** Top-level directories that are backend/tooling trees, never a front-end
 * entry tree — a plain script under one is not visual-reviewable UI code.
 * (`api`/`services` count only at the top level: `src/api/…` and
 * `src/services/…` inside a front-end tree stay front-end via the segment
 * or entry rules below.) */
const BACK_END_TOP_LEVEL_SEGMENTS = new Set([
  "server", "backend", "back-end", "api", "apis", "services", "service",
  "scripts", "script", "tools", "tooling", "cli", "worker", "workers",
]);
/** Backend application names under `apps/<name>/…` (`apps/api/…`,
 * `apps/worker/…`) — the front-end `apps` segment must not rescue them. */
const BACK_END_APP_SEGMENTS = new Set(["server", "backend", "back-end", "api", "apis", "worker", "workers", "cli"]);
/** Conventional front-end entry stems. */
const ENTRY_STEMS = new Set(["main", "index", "app", "client", "frontend", "web", "home", "root"]);
/** Hyphen/underscore-delimited front-end tokens inside a longer segment or
 * stem (`web-client`). Exact token match only, so `webhooks` never reads as
 * `web`. */
const FRONT_END_TOKENS = new Set([
  "web", "frontend", "client", "ui", "browser", "renderer", "spa", "webapp", "electron",
]);
/** Front-end file stems (route/page/layout definitions) — a stronger signal
 * than a generic entry stem (`index`/`main`) under a neutral tree. */
const FRONT_END_STEMS = new Set([
  "routes", "route", "router", "routing", "page", "pages", "layout", "layouts",
  "screen", "screens", "component", "components", "view", "views",
  "template", "templates", "hook", "hooks",
]);

function hasFrontEndToken(value: string): boolean {
  const normalized = value.replace(/_/g, "-");
  if (FRONT_END_PATH_SEGMENTS.has(normalized)) return true;
  return normalized.split("-").some((part) => FRONT_END_TOKENS.has(part));
}

/**
 * NOT-1323 follow-up (visual false positive): how a changed path triggers
 * visual review. `"visual"` is a path that is front-end on its own (template,
 * stylesheet, JSX, front-end segment/stem/marker). `"entry"` is a plain script
 * matched ONLY by a conventional entry name (`src/index.js`, `main.ts`) —
 * that name is front-end in a web repo but routine in a backend-only Node
 * package, so it counts only when the repository has a web surface (see
 * `reviewerVisualReviewRequirement`). `null` never triggers.
 */
export type VisualReviewPathKind = "visual" | "entry" | null;

export function isVisualReviewChangedPath(file: string): boolean {
  return classifyVisualReviewChangedPath(file) !== null;
}

export function classifyVisualReviewChangedPath(file: string): VisualReviewPathKind {
  const normalized = file.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  if (!normalized) return null;
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  const base = segments[segments.length - 1] ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot) : "";
  const stem = dot > 0 ? base.slice(0, dot) : base;
  // Compound template names (`layout.blade.php`) end in a script extension,
  // so check the full basename before falling through to script handling.
  if (/\.(blade|html)\.php$/.test(base)) return "visual";
  if (VISUAL_TEMPLATE_EXTENSIONS.has(ext) || VISUAL_STYLE_EXTENSIONS.has(ext) || VISUAL_JSX_EXTENSIONS.has(ext)) {
    return "visual";
  }
  if (VISUAL_SCRIPT_EXTENSIONS.has(ext)) {
    if (/\.(client|browser|web)\./.test(base)) return "visual";
    // Clearly server-side or non-UI code: filename markers, a `server`
    // entry stem (`src/server.ts`), and plain-script test files.
    if (/\.(server|backend|node)\./.test(base) || stem === "server" || stem === "backend") return null;
    if (/\.(test|spec)\.(js|mjs|cjs|ts|mts|cts)$/.test(base)) return null;
    // Backend application trees veto before any front-end segment can
    // rescue them (`packages/server/src/…`, `apps/api/src/…`, `server/…`).
    if (segments.some((s) => s === "server" || s === "backend" || s === "back-end")) return null;
    if (segments[0] && BACK_END_TOP_LEVEL_SEGMENTS.has(segments[0])) return null;
    if (segments[0] === "apps" && segments[1] && BACK_END_APP_SEGMENTS.has(segments[1])) return null;
    if (segments.some((s) => hasFrontEndToken(s))) return "visual";
    const inAppsTree = segments[0] === "apps" && segments.length > 1;
    const inAppTree = segments[0] === "app";
    const inSourceTree = segments.includes("src") || inAppTree || inAppsTree;
    if (inSourceTree && hasFrontEndToken(stem)) return "visual";
    // Front-end stems count in app/src trees (`apps/admin/src/routes.ts`,
    // `src/routes.ts`); a generic entry stem alone does not rescue a neutral
    // `apps/<name>` tree (`apps/payments/src/index.ts`) — the app name says
    // nothing about front-end vs back-end, so downstream evidence must.
    if (inSourceTree && FRONT_END_STEMS.has(stem)) return "visual";
    // Conventional entries: a root-level entry file, or an entry stem
    // anywhere under a `src/` tree (`src/main.ts`, `src/App.ts`).
    // These match on the name alone, so they are `"entry"` — a weaker signal
    // that requires a repository web surface (a backend-only package's
    // `src/index.js` is not UI code).
    if (segments.length === 1 && ENTRY_STEMS.has(stem)) return "entry";
    if (segments.includes("src") && ENTRY_STEMS.has(stem) && !inAppsTree && !inAppTree) return "entry";
    return null;
  }
  return null;
}

/** Case-insensitive "screenshots" mention in acceptance-criteria text. */
export function acceptanceCriteriaMentionScreenshots(acceptanceCriteria: string): boolean {
  return /screenshot/i.test(acceptanceCriteria ?? "");
}

export interface ReviewerVisualReviewRequirement {
  required: boolean;
  visualChangedPaths: string[];
  screenshotMention: boolean;
}

/**
 * NOT-1087: visual review is required when ANY changed path is a template,
 * stylesheet, or front-end JS/TSX-equivalent, OR the acceptance criteria
 * mention screenshots (case-insensitively). The two triggers are independent:
 * criteria alone (even with no CI visual evidence) and paths alone (even
 * when no criterion mentions screenshots) each require it. A backend-only
 * change whose criteria never mention screenshots has no new obligation.
 */
export function reviewerVisualReviewRequirement(opts: {
  acceptanceCriteria: string;
  changedFiles?: readonly string[] | null;
  /** Whether the repository has a web/visual surface (see
   * `repositoryHasWebSurface`). `false` drops paths matched only by a
   * conventional entry name (`src/index.js`) unless another changed path is
   * front-end on its own. Absent keeps the conservative default (`true`). */
  repoHasWebSurface?: boolean;
}): ReviewerVisualReviewRequirement {
  const candidates = opts.changedFiles ?? [];
  const classified = [
    ...new Set(candidates.map((p) => p.trim()).filter((p) => p.length > 0)),
  ].map((p) => ({ path: p, kind: classifyVisualReviewChangedPath(p) }));
  const hasStrongVisualPath = classified.some((c) => c.kind === "visual");
  const countEntries = opts.repoHasWebSurface !== false || hasStrongVisualPath;
  const visualChangedPaths = classified
    .filter((c) => c.kind === "visual" || (c.kind === "entry" && countEntries))
    .map((c) => c.path);
  const screenshotMention = acceptanceCriteriaMentionScreenshots(opts.acceptanceCriteria);
  return {
    required: visualChangedPaths.length > 0 || screenshotMention,
    visualChangedPaths,
    screenshotMention,
  };
}

/**
 * NOT-1087: the UI visual-review obligation, rendered in the common reviewer
 * path (every round, alongside the verdict rules) whenever
 * `reviewerVisualReviewRequirement` fires — independent of optional CI visual
 * evidence, visual-QA receipts, PR-body evidence, and Deck availability. The
 * pb_ui_principle rubric is restated self-containedly (the reviewer sandbox
 * cannot fetch the playbook); images come only from read-only staged copies
 * named in the prompt. Not required renders nothing, so backend-only prompts
 * keep exactly their existing rules.
 */
function visualReviewRequiredSection(
  requirement: ReviewerVisualReviewRequirement,
  input: Pick<ReviewerPromptInput, "visualEvidence" | "developerVisualScreenshots" | "visualStagedPathsRelative" | "worktreePath">
): string[] {
  if (!requirement.required) return [];
  const triggers: string[] = [];
  if (requirement.visualChangedPaths.length > 0) {
    const shown = requirement.visualChangedPaths.slice(0, 20);
    const extra =
      requirement.visualChangedPaths.length > shown.length
        ? ` (+${requirement.visualChangedPaths.length - shown.length} more)`
        : "";
    triggers.push(
      `changed template/CSS/front-end paths (${shown.map((p) => `\`${p}\``).join(", ")}${extra})`
    );
  }
  if (requirement.screenshotMention) {
    triggers.push("the acceptance criteria mention screenshots");
  }
  const lines = [
    `## Visual review required — judge desktop (1440px+) and 375px screenshots against pb_ui_principle`,
    `This is a UI-affecting review (${triggers.join("; ")}). Before any approval, open and inspect the PR's actual current-head screenshots for EACH changed screen at desktop width (1440px or wider) AND at exactly 375px width, using the read-only staged image copies named in this prompt. In "evidenceAssessment", record per screen and width: the image you opened, its width, and your observations. Judging one width, or only some changed screens, is incomplete and cannot support approval.`,
    ``,
  ];
  let namedStagedCopies = false;
  // NOT-1087 repair round 3: partial captures (state downgraded to missing
  // for a missing width) still stage the widths that exist — name them so
  // the reviewer can judge those widths while recording the gap for the rest.
  if (input.visualEvidence?.staged) {
    lines.push(
      `- CI screenshots (read-only staged copies): \`${displayStagedPath(input.visualEvidence.staged.screenshotsDir, input.worktreePath, input.visualStagedPathsRelative)}/\``
    );
    namedStagedCopies = true;
  }
  if (input.developerVisualScreenshots && input.developerVisualScreenshots.files.length > 0) {
    lines.push(
      `- Developer screenshots (read-only staged copies): \`${displayStagedPath(input.developerVisualScreenshots.stagedDir, input.worktreePath, input.visualStagedPathsRelative)}/\` — ${input.developerVisualScreenshots.files.map((f) => `\`${f}\``).join(", ")}`
    );
    namedStagedCopies = true;
  }
  if (namedStagedCopies) lines.push(``);
  lines.push(
    `Links in the PR body (your sandbox cannot open them), visual-QA or CI receipts, DOM text or DOM captures, and the existing 390px CI shot cannot substitute for opening the images — the 390px shot never counts as the 375px judgment. Receipts may identify shots and viewports; they are not your judgment.`,
    ``,
    `Apply the pb_ui_principle Gotchas and Checklist at BOTH widths (each width judged on its own; a defect at either width is a violation even when every functional requirement passes):`,
    `- Size content and spacing by complexity and importance — hierarchy and space proportional to what each element does; oversized treatment of minor controls is a defect.`,
    `- Eliminate wasted space — dead gaps, bloated containers, and padding that serves no content.`,
    `- Do not repeat headings — no duplicated or redundant heading/label restating the same title.`,
    `- Keep small-cell controls compact and unwrapped — badges, pills, chips, tags, and buttons inside dense cells sized to their content on a single line; oversized or wrapping pills are defects.`,
    `- Align controls and links consistently — one alignment, spacing, and grouping pattern; scattered links or controls are defects.`,
    `- Show configuration first, details on demand — primary configuration visible immediately, with secondary detail behind disclosure/expansion instead of competing up front.`,
    ``,
    `Verdicts for this visual review:`,
    `- Clean desktop + 375px pair with every other gate met: "approved" is allowed only after both widths are judged and recorded above, with no visual blocking finding.`,
    `- Fixable visual defect at either width: record a "blocking" finding (stable fingerprint, e.g. "visual-ui-principle-<slug>") and use "changes_requested" — even when all functional requirements pass.`,
    `- The ticket/acceptance criteria literally mandate the defect: record the blocking conflict and use "escalated" with a specific non-empty "productScopeQuestion" naming the mandated defect and the product call needed.`,
    `- Missing, stale (another commit's shot), wrong-width, or unreadable required viewport: never record a visual pass and never count the evidence you do have as the missing width's judgment. Name the exact gap in "evidenceAssessment" as \`visual QA: not run (<screen>, <width needed>, <what was available or stale>)\`, add NO blocking finding solely for unavailable evidence, and do not escalate it: missing evidence is operator evidence, not product scope, so never use "escalated" or set "productScopeQuestion" for it. Judge the code on the diff alone and let the verdict follow the code findings ("approved" when no code finding blocks, "changes_requested" only for genuine code defects); Dealer's existing operator_verification gate then holds the merge until a human operator supplies, verifies, or waives the missing screenshots — no coding round starts solely for unavailable evidence, and the merge never proceeds on missing evidence.`,
    ``
  );
  return lines;
}

export function buildReviewerPrompt(input: ReviewerPromptInput): string {
  const parts = [
    input.round === 1
      ? `Review this PR against the task below. You are checked out at the exact head commit, detached, read-only.`
      : `This is review round ${input.round}, after a repair. Re-check every previously blocking finding was actually addressed, then re-review the rest.`,
    ``,
    `## Task`,
    input.taskSnapshot.title,
    input.taskSnapshot.description,
    ``,
    `## Acceptance criteria`,
    input.taskSnapshot.acceptanceCriteria,
    ``,
    // NOT-314: missing operator evidence is NOT a defect — but the probe and
    // doc must exist. Only rendered when the snapshot carries operator criteria.
    ...operatorReviewerSection(input.operatorCriteria),
    // NOT-316: tagged-criterion judging lines — only when the AC text carries
    // the tags, so untagged reviewer prompts stay byte-for-byte.
    ...tagSemanticsReviewerSection(input.taskSnapshot.acceptanceCriteria),
    ...executionContractSection(input.taskSnapshot.executionContract),
    // NOT-364: supply the immutable manifest as metadata only.
    ...sourceAttachmentsReviewerSection(input.taskSnapshot.sourceAttachments),
    `## The change (read it from your checkout)`,
    `baseSha ${input.baseSha}`,
    `headSha ${input.headSha}`,
    `Coordinator shortstat (trimmed): "${input.shortstat}"`,
    `Use only read-only Git commands and file reads in the shell. Never fetch, push, checkout, commit or write files.`,
    `Step 0 (mandatory after any required Deck bootstrap): verify the checkout before reviewing.`,
    `- git rev-parse HEAD must equal ${input.headSha}`,
    `- git cat-file -e ${input.baseSha}^{commit} must succeed.`,
    `- git diff --shortstat ${input.baseSha} ${input.headSha} must match the coordinator shortstat after trimming whitespace.`,
    `If any check fails or differs, stop. Return the JSON verdict with the supplied SHAs, "changes_requested", empty findings, no productScopeQuestion and "not reviewed: checkout failure — <check> showed <value>" in both assessments. This is an infrastructure retry.`,
    `Plan with git diff --stat ${input.baseSha} ${input.headSha}`,
    `Read git diff --no-ext-diff --no-textconv -M ${input.baseSha} ${input.headSha} (append -- <path> to page by file).`,
    // NOT-1779 follow-up (1.11.1): the unit of review is the changed hunk
    // plus the surrounding code the reviewer opens on demand — not every
    // changed file in full at both revisions. Read coverage is not gated.
    `Review every changed hunk, plus the surrounding code you need to judge it: open the enclosing function or class, and callers or callees a hunk affects, on demand. Read new files in full. You do not need to read unchanged parts of a modified file beyond that context. Only generated, lock and vendored files may be skimmed by stat.`,
    `Page large output in bounded slices of at most ${REVIEW_READ_CHUNK_LINES} lines so tool output is never cut off (e.g. pipe a per-path diff, or git show ${input.headSha}:<path>, through sed -n '<start>,<end>p'). A truncated slice shows only the lines actually returned — re-read the rest in smaller slices.`,
    `In evidenceAssessment, cite the paths you reviewed and any code you opened beyond the diff.`,
    `For binary-marked paths other than images or assets, and whenever .gitattributes changed, also run git diff --text --no-ext-diff --no-textconv -M ${input.baseSha} ${input.headSha} -- <path> for affected paths.`,
    `If you cannot finish reading the change, use the same empty-findings response with "not reviewed: incomplete review — <reason>".`,
    ``,
  ];

  if (input.implementationConclusion) {
    parts.push(`## Developer's implementation conclusion`, redactCoordinatorLocalPaths(input.implementationConclusion), ``);
  }
  if (input.checksSummary) {
    parts.push(`## CI checks`, redactCoordinatorLocalPaths(input.checksSummary), ``);
  }
  // NOT-1251: the recorded red-first proof, right after the implementation
  // conclusion and CI checks — feature/bug-fix contracts only (the section
  // itself returns nothing for every other mode, so those prompts stay
  // byte-for-byte).
  parts.push(...redFirstProofSection(input.taskSnapshot.executionContract, input.redFirstProof, input.headSha, input.redFirstProofChangedSinceRecorded));
  // NOT-384: SHA-bound CI captures for this head (or the missing/failed
  // notice) — rendered only when the coordinator resolved visual evidence.
  parts.push(...visualEvidenceSection(input.visualEvidence, input.worktreePath, input.visualStagedPathsRelative));
  // NOT-1578: supplemental Tack ci.yml exact-head bundle (separate from the
  // legacy 375px gate above). Absent renders nothing.
  parts.push(...tackVisualEvidenceSection(input.tackVisualEvidence, input.worktreePath, input.visualStagedPathsRelative));
  // NOT-381: the coordinator-validated visual receipt (or loud rejection),
  // SHA-bound to the pinned head — the raw conclusion line above is unverified.
  // NOT-1087: staged read-only developer screenshot copies (when the
  // coordinator staged them) let the reviewer judge the images directly.
  parts.push(...visualQaReviewerSection(
    input.visualQa?.record ?? null,
    input.visualQa?.pinnedHeadSha ?? input.headSha,
    input.developerVisualScreenshots && input.visualStagedPathsRelative
      ? { ...input.developerVisualScreenshots, stagedDir: displayStagedPath(input.developerVisualScreenshots.stagedDir, input.worktreePath, true) }
      : input.developerVisualScreenshots ?? null
  ));
  // NOT-575: the live PR body and recorded operator attestations — evidence
  // the sandbox cannot fetch itself. Absent renders nothing.
  parts.push(...prBodyEvidenceSection(input.prBody));
  parts.push(...operatorAttestationsSection(input.operatorAttestations, input.headSha));

  // NOT-1901: the frozen set leads the prior-findings list — it is the
  // repair target for this pass, recovered from persisted reviews.
  parts.push(...frozenBlockersSection(input.frozenBlockers, input.lastReviewedSha));
  if (input.correctedVerdict) {
    parts.push(
      `## Corrected verdict request`,
      `Your previous verdict on this same head was contradictory against the frozen findings above (missing dispositions, a stale SHA, or an unsupported blocker). This is the one corrected-verdict request on the same head: keep every late suggestion advisory unless it traces to a frozen [agent] criterion ("criterionRef"), carries regression evidence, or names an applicable mandatory Dealer gate, and return one valid verdict in the exact schema below.`,
      ``
    );
  }

  if (input.findings?.length) {
    parts.push(`## Findings from prior rounds (verify each is actually resolved)`);
    for (const f of input.findings) {
      const loc = f.file ? ` (${redactCoordinatorLocalPaths(f.file)}${f.line ? `:${f.line}` : ""})` : "";
      parts.push(`- [${f.status}/${f.severity}] ${redactCoordinatorLocalPaths(f.title)}${loc}: ${redactCoordinatorLocalPaths(f.rationale)}`);
    }
    parts.push(``);
  }

  parts.push(...guidanceSection(input.guidance));
  // NOT-964: reviewer-only Deck section — self-contained reviews skip
  // bootstrap when the MCP tools are absent; developers keep the hard gate.
  parts.push(...agentDeckReviewerSection(input.worktreePath, input.deckId));
  // NOT-1087: the UI visual-review obligation in the common path, rendered
  // every round alongside the verdict rules and independent of optional CI
  // evidence, receipts, PR-body evidence, and Deck availability.
  // NOT-1404 repair round 2: the coordinator's effective requirement (already
  // gated on UI files changed AND a Visual workflow in the repository) wins
  // when supplied; the raw NOT-1087 recomputation is only the fallback for
  // callers that never resolved evidence.
  const visualReview =
    input.visualReviewRequirement ??
    reviewerVisualReviewRequirement({
      acceptanceCriteria: input.taskSnapshot.acceptanceCriteria,
      changedFiles: input.changedFiles,
      repoHasWebSurface: input.repoHasWebSurface,
    });
  parts.push(...visualReviewRequiredSection(visualReview, input));
  // NOT-728: same session scratch root as the developer lane.
  parts.push(SESSION_SCRATCH_PROMPT_LINE);
  // NOT-1548 (NOT-1545): Cursor reviewers launched with `--mode ask` kept
  // calling createPlanRequestQuery and ending their turn with prose and no
  // JSON verdict. The installed cursor-agent offers no no-plan launch flag
  // (its modes are plan/ask, and ask stays), so the instruction rides the
  // reviewer prompt for cursor_local only — every other runtime's prompt is
  // unchanged byte-for-byte.
  if (input.runtime === "cursor_local") {
    parts.push(
      ``,
      `## Cursor reviewer constraints`,
      `Do not create a plan: never call plan-creation tools (for example createPlanRequestQuery) or switch to a planning mode. Review read-only in ask mode.`,
      `End your turn with the JSON verdict described below — prose alone is not a verdict and the coordinator will ask once for the missing verdict.`
    );
  }
  parts.push(``, ...reviewerContractSection(input.baseSha, input.headSha, visualReview.required, redFirstGateApplies(input.taskSnapshot.executionContract), input.frozenBlockers, frozenCriterionTexts(input.taskSnapshot)));

  return parts.join("\n");
}
