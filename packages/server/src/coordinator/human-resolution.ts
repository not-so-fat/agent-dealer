import type { HumanActionType } from "@agent-dealer/shared";

// NOT-368: auth-park evidence + resolve-time re-probe gate live in runtime-auth-park.ts;
// re-exported here so the park/resume contract stays discoverable next to NOT-93's
// deck_interaction_required resume (same roundKind: infra, no review-round spend).
export {
  AUTH_TRANSIENT_RETRY_PAYLOAD_KEY,
  MAX_CONSECUTIVE_AUTH_PARKS,
  RUNTIME_AUTH_PARK_EVIDENCE_KEY,
  authProbeConfirmsFailure,
  gateRuntimeAuthParkResume,
  isRuntimeAuthParkAction,
  parseRuntimeAuthParkEvidence,
  remediationFromProbe,
  type AuthParkResolveGate,
  type RuntimeAuthParkEvidence,
} from "./runtime-auth-park.js";

export type HumanResolution =
  | { actionType: "final_review"; choice: "complete" | "merge" | "repair" | "close" }
  | { actionType: "attempts_exhausted"; choice: "retry" | "close" }
  // NOT-194: a merge failure after approval is a policy_escalation whose evidence carries
  // `mergeFailure: true`. It offers retry_merge/repair/close (never resume — the work is
  // approved, nothing needs developing). Legacy merge-failure actions created before NOT-194
  // carry no such evidence and still resolve through resume.
  // NOT-221: a diverged-branch push rejection is a policy_escalation whose evidence
  // carries `pushDivergence` (relationship "diverged"). It offers
  // push_with_lease/resume/close — the lease-pinned push publishes the already-finished
  // commits without a new developer round. Behind-only rejections keep resume/close.
  | {
      actionType: "policy_escalation";
      choice: "resume" | "retry_merge" | "repair" | "close" | "push_with_lease" | "sync_base";
    }
  | { actionType: "product_scope_decision"; choice: "resume"; note?: string }
  | { actionType: "deck_interaction_required"; choice: "resume" | "close" }
  // NOT-314: an `[operator]` gate resolution. `verified` / `waive` park for
  // undraft+merge (same finalize as final_review:merge — the gate re-checks the
  // recorded result before merging); `repair` queues another developer round
  // with the note threaded to its prompt. The note is always required — an
  // empty result/waiver/repair note is a caller error, never stored.
  | { actionType: "operator_verification"; choice: "verified" | "waive" | "repair"; note: string };

/**
 * NOT-194: the stored response options for a merge-failure policy_escalation. Shared by
 * auto-merge.ts (which raises it) and commands.ts's responseOptionsFor merge-failure
 * variant so the two can never drift apart.
 */
export const MERGE_FAILURE_RESPONSE_OPTIONS: Array<{ choice: string; label: string }> = [
  { choice: "retry_merge", label: "Retry merge" },
  { choice: "repair", label: "Another repair round" },
  { choice: "close", label: "Close" },
];

/** Evidence key marking a policy_escalation as a NOT-194 merge failure. */
export const MERGE_FAILURE_EVIDENCE_KEY = "mergeFailure";

/**
 * NOT-1465: the stored response options for a `blocked_by_closed_blocker` action. Both
 * choices only record which recovery the operator took outside Dealer (re-run the
 * blocker so a fresh pass can merge, or drop the `blocks` relation in Linear) — Dealer
 * removes no Linear relations and reopens nothing itself (ticket non-goals), and
 * resolving never starts the dependent: the next admission pass re-reads the world.
 * Shared by admission.ts (which raises the action) and commands.ts's
 * responseOptionsFor so the two can never drift apart.
 */
export const DEAD_BLOCKER_RESPONSE_OPTIONS: Array<{ choice: string; label: string }> = [
  { choice: "rerun_blocker", label: "I re-ran the blocker" },
  { choice: "drop_blocks_relation", label: "I dropped the blocks relation in Linear" },
];

/**
 * NOT-310: conflicting file paths (string[]) carried on a merge-failure
 * policy_escalation's evidence once the automatic sync + conflict-repair round are
 * spent. Read by operators, not by routing — choice narrowing still keys off
 * `MERGE_FAILURE_EVIDENCE_KEY` alone.
 */
export const MERGE_CONFLICT_FILES_EVIDENCE_KEY = "conflictingFiles";

/**
 * NOT-1167: marks a merge-failure policy_escalation as a pure stale-base hold
 * (approved head behind the current base; no conflicting files). Evidence-backed
 * so a replacement escalation raised after a failed operator base sync keeps its
 * narrowed options even when the new reason text no longer carries the
 * "(stale base)" marker — classification must not depend on reason wording alone.
 */
export const STALE_BASE_EVIDENCE_KEY = "staleBase";

/**
 * NOT-221: divergence facts stored on a diverged `unpushed_commit` policy_escalation's
 * evidence. `remoteSha` is the lease pin a push_with_lease resolution must use — it is
 * never refreshed in place (a refreshed pin would publish over newer remote commits the
 * operator never reviewed); a failed lease records the freshly observed tip separately.
 */
export interface PushDivergenceEvidence {
  branch: string;
  localSha: string;
  remoteSha: string;
  ahead: number;
  behind: number;
  relationship: "diverged" | "behind";
  /** Preserved checkout holding the local commits, when the push ran from a worktree. */
  worktreePath?: string | null;
  /** Latest origin/<branch> tip observed by a failed lease attempt — informational only. */
  observedRemoteSha?: string;
  /** Raw git reason from the latest failed lease attempt. */
  lastLeaseError?: string;
}

/** Evidence key marking a policy_escalation as a NOT-221 diverged-push escalation. */
export const PUSH_DIVERGENCE_EVIDENCE_KEY = "pushDivergence";

/** NOT-280: evidence key holding a worktree blocker's `{ fingerprint }` for action dedupe. */
export const WORKTREE_BLOCKER_EVIDENCE_KEY = "worktreeBlocker";

/**
 * NOT-221: the stored response options for a diverged-push policy_escalation. The label
 * names the recovery so the dashboard button is self-explanatory next to the SHAs the
 * question and context lines show.
 */
export const PUSH_DIVERGENCE_RESPONSE_OPTIONS: Array<{ choice: string; label: string }> = [
  { choice: "push_with_lease", label: "Push with lease" },
  { choice: "resume", label: "Resume development" },
  { choice: "close", label: "Close" },
];

/**
 * NOT-272: cap for the optional human note on a `product_scope_decision` resolution.
 * Introduced here (no route-level text cap convention exists to mirror) — long enough
 * for a real scope decision, short enough to fit verbatim in the next round's prompt.
 */
export const PRODUCT_SCOPE_NOTE_MAX_CHARS = 4000;

/**
 * NOT-272: normalizes the raw `note` body field of POST /api/human-actions/:id/resolve.
 * Absent/blank is "no note" (today's behavior); a present non-string or an over-long
 * string is a caller error. Scoping to `product_scope_decision` happens in
 * `parseHumanResolution` / the resolve path — this only validates the shape.
 */
export function normalizeResolutionNote(note: unknown): { ok: true; note?: string } | { ok: false; error: string } {
  if (note === undefined || note === null) return { ok: true };
  if (typeof note !== "string") return { ok: false, error: "note must be a string" };
  const trimmed = note.trim();
  if (!trimmed) return { ok: true };
  if (trimmed.length > PRODUCT_SCOPE_NOTE_MAX_CHARS) {
    return { ok: false, error: `note must be at most ${PRODUCT_SCOPE_NOTE_MAX_CHARS} characters` };
  }
  return { ok: true, note: trimmed };
}

export interface HumanResolutionResult {
  issueStatus: "done" | "repairing" | "closed" | "developing";
  workflowOutcome?: "done" | "closed";
  startNewRound?: boolean;
  /**
   * Which budget resuming spends, when startNewRound is set:
   * "review" bumps current_round only (final_review:repair — a genuine repair cycle);
   * "review_grant" bumps current_round by one AND grows max_review_rounds by the
   * issue's full configured allowance (attempts_exhausted:retry — NOT-1720: a
   * retry grants a fresh budget, not a single round that the very next
   * changes_requested would re-exhaust);
   * "infra" resets infra_attempts (and, NOT-313, ci_attempts) to 0, no round change
   * (policy_escalation:resume — an infra hiccup or an exhausted CI-repair loop,
   * neither a review-round spend);
   * "none" touches neither (product_scope_decision — just unblocks a paused workflow).
   */
  roundKind?: "review" | "review_grant" | "infra" | "none";
  triggerReflect?: boolean;
}

/**
 * The only choices resolveHumanActionOutcome accepts per action type — the stored "response
 * options." `reflection_interaction_required` and `outbound_delivery_interaction_required`
 * are listed here only so this map stays total over `HumanActionType`; neither is ever
 * routed through `resolveHumanActionOutcome` (NOT-94's reflect-trigger.ts and NOT-95's
 * `resolveOutboundDeliveryAction` resolve them directly — the former runs after the issue is
 * already `done`, the latter is Run-scoped with no issue/workflow at all; both must never
 * reopen an issue or enqueue developer/reviewer work).
 */
const VALID_CHOICES: Record<HumanActionType, readonly string[]> = {
  // "complete" kept as a synonym for "merge" so older open actions / CLI callers still resolve.
  final_review: ["merge", "complete", "repair", "close"],
  attempts_exhausted: ["retry", "close"],
  // "resume" stays valid so pre-NOT-194 open merge-failure actions still resolve;
  // commands.ts narrows per-action (merge-failure evidence → retry_merge/repair/close only,
  // diverged-push evidence → push_with_lease/resume/close only,
  // everything else → resume/close only).
  policy_escalation: ["resume", "retry_merge", "repair", "close", "push_with_lease", "sync_base"],
  product_scope_decision: ["resume"],
  deck_interaction_required: ["resume", "close"],
  reflection_interaction_required: ["retry", "dismiss"],
  outbound_delivery_interaction_required: ["retry_send", "reject"],
  // NOT-308: listed only so the map stays total over HumanActionType — parse rejects it
  // below and the only legal resolver is commands.ts's dedicated muse_capability branch
  // (acknowledge records a per-version override; there is no workflow outcome to map).
  muse_capability: ["acknowledge"],
  // NOT-1465: listed only so the map stays total over `HumanActionType` — parse rejects
  // it below and the only legal resolver is commands.ts's dedicated blocked_by_closed_blocker
  // branch (recording the operator's recovery; there is no workflow outcome to map).
  blocked_by_closed_blocker: ["rerun_blocker", "drop_blocks_relation"],
  operator_verification: ["verified", "waive", "repair"],
};

/**
 * Validates a raw (actionType, choice) pair against that action type's allowed response
 * options before it's ever treated as a typed HumanResolution. Returns null for anything
 * not in the allowed set — callers must reject the request rather than guess at intent.
 *
 * `reflection_interaction_required` is deliberately rejected here even though
 * `VALID_CHOICES` lists it (PR #21 review): it has no corresponding `HumanResolution`
 * variant, so casting it through would be a type lie, and its only legal resolver is
 * `resolveReflectionInteractionAction` (reflect-trigger.ts), never `resolveHumanActionOutcome`.
 * `outbound_delivery_interaction_required` is rejected for the same reason (NOT-95): it is
 * Run-scoped, has no Issue/workflow_instance to advance, and its only legal resolver is
 * `resolveOutboundDeliveryAction` (queue/approve-deliver.ts).
 * `muse_capability` is rejected the same way (NOT-308): acknowledging it records a
 * per-version capability override, not a workflow outcome, and its only legal resolver
 * is commands.ts's dedicated branch. `blocked_by_closed_blocker` (NOT-1465) is rejected
 * the same way: its choices record the operator's out-of-Dealer recovery, and its only
 * legal resolver is commands.ts's dedicated branch.
 */
export function parseHumanResolution(actionType: string, choice: string, note?: string): HumanResolution | null {
  if (
    actionType === "reflection_interaction_required" ||
    actionType === "outbound_delivery_interaction_required" ||
    actionType === "muse_capability" ||
    actionType === "blocked_by_closed_blocker"
  ) {
    return null;
  }
  if (!(actionType in VALID_CHOICES)) return null;
  if (!VALID_CHOICES[actionType as HumanActionType].includes(choice)) return null;
  // NOT-272: `note` is declared only on the product_scope_decision variant — a note
  // arriving with any other action type is dropped here, never stored or threaded.
  if (actionType === "product_scope_decision" && note) {
    return { actionType, choice, note } as HumanResolution;
  }
  // NOT-314: operator_verification always carries a required non-empty note (the
  // recorded result, the waiver reason, or the repair instruction). A missing or
  // blank note is a caller error — resolveHumanActionAndAdvance 400s, never stores.
  if (actionType === "operator_verification") {
    if (!VALID_CHOICES.operator_verification.includes(choice)) return null;
    if (!note || !note.trim()) return null;
    return { actionType, choice, note: note.trim() } as HumanResolution;
  }
  return { actionType, choice } as HumanResolution;
}

/**
 * Implements PRD §6.3's human pass-the-ball outcomes: continue, repair, complete, or close.
 * v1 (open decision #2 in the spec) treats every "resume/retry/repair" choice as starting
 * another round rather than distinguishing a true resume from a fresh repair round.
 *
 * Every branch is explicit — an unrecognized choice throws rather than silently falling
 * through to "close" (the previous shape's `? X : close` ternaries meant any typo or bad
 * input silently closed the issue). Callers should validate with parseHumanResolution
 * first, making these throws unreachable in practice; they exist as defense in depth.
 */
export function resolveHumanActionOutcome(resolution: HumanResolution): HumanResolutionResult {
  switch (resolution.actionType) {
    case "final_review":
      // Merge (and legacy "complete") undraft+merge via commands.ts, then mark done.
      if (resolution.choice === "merge" || resolution.choice === "complete") {
        return { issueStatus: "done", workflowOutcome: "done", triggerReflect: true };
      }
      if (resolution.choice === "repair") return { issueStatus: "repairing", startNewRound: true, roundKind: "review" };
      if (resolution.choice === "close") return { issueStatus: "closed", workflowOutcome: "closed" };
      throw new Error(`Unrecognized final_review choice: ${resolution.choice}`);
    case "attempts_exhausted":
      // A "retry" must grant a full fresh budget (the configured allowance), not
      // just re-spend the exhausted round — otherwise the very next
      // changes_requested re-creates attempts_exhausted immediately.
      if (resolution.choice === "retry") return { issueStatus: "repairing", startNewRound: true, roundKind: "review_grant" };
      if (resolution.choice === "close") return { issueStatus: "closed", workflowOutcome: "closed" };
      throw new Error(`Unrecognized attempts_exhausted choice: ${resolution.choice}`);
    case "policy_escalation":
      // An infra escalation resuming is not a review-round spend — reset the infra budget instead.
      if (resolution.choice === "resume") return { issueStatus: "developing", startNewRound: true, roundKind: "infra" };
      // NOT-194: same outcome shape as final_review:repair — a genuine repair cycle that
      // spends a review round and queues a developer round in commands.ts's generic path.
      if (resolution.choice === "repair") return { issueStatus: "repairing", startNewRound: true, roundKind: "review" };
      if (resolution.choice === "close") return { issueStatus: "closed", workflowOutcome: "closed" };
      // retry_merge never reaches here: commands.ts parks it for undraft+merge (same
      // finalize as final_review:merge) before consulting this outcome map.
      // sync_base never reaches here: the async resolver runs post-approval base sync
      // before consulting this outcome map (NOT-1167 stale-base holds).
      // push_with_lease never reaches here either: the async resolver runs the lease
      // push first and only then finalizes through commands.ts's dedicated publish-only
      // path (the action must stay open when the lease fails, which this map cannot do).
      throw new Error(`Unrecognized policy_escalation choice: ${resolution.choice}`);
    case "product_scope_decision":
      return { issueStatus: "developing", startNewRound: true, roundKind: "none" };
    case "operator_verification":
      // NOT-314: `repair` is a genuine repair cycle (same shape as
      // final_review:repair). `verified` / `waive` never reach here — the sync
      // core parks them for undraft+merge before consulting this outcome map
      // (same as policy_escalation:retry_merge).
      if (resolution.choice === "repair") return { issueStatus: "repairing", startNewRound: true, roundKind: "review" };
      throw new Error(`Unrecognized operator_verification choice: ${resolution.choice}`);
    case "deck_interaction_required":
      // Same semantics as policy_escalation:resume — an authority/control-plane hiccup is
      // not a review-round spend; a fresh attempt mints its own new authority when it runs.
      if (resolution.choice === "resume") return { issueStatus: "developing", startNewRound: true, roundKind: "infra" };
      if (resolution.choice === "close") return { issueStatus: "closed", workflowOutcome: "closed" };
      throw new Error(`Unrecognized deck_interaction_required choice: ${resolution.choice}`);
  }
}
