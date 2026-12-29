import { z } from "zod";

/**
 * NOT-961: the one automatic operator round Dealer runs when the last allowed review
 * still ends without approval (exhausted changes_requested, or a bare escalation that
 * carries no product-scope question). It replaces the old `attempts_exhausted` park:
 * a fresh developer session classifies every last-review finding, fixes only the
 * reproducible blocking defects once, validates, files the rest as linked follow-ups,
 * and the validated head goes through the existing guarded merge policy.
 */

/** Lifecycle of the persisted round. Only `merged` proves a confirmed merge. */
export const OperatorRoundOutcome = z.enum([
  /** The operator developer session is queued or running. */
  "running",
  /** Report accepted; follow-ups are being filed (resumable on restart). */
  "filing",
  /** Follow-ups filed; the validated head is parked for the guarded auto-merge. */
  "awaiting_merge",
  /** Auto-merge policy is off — the validated head waits in final review. */
  "final_review",
  /** Merge confirmed by GitHub. */
  "merged",
  /** Stopped safely; one needs_human action explains why. */
  "needs_human",
]);
export type OperatorRoundOutcome = z.infer<typeof OperatorRoundOutcome>;

export const OperatorFindingDisposition = z.enum([
  /** Reproducible blocking defect against the contract — fixed in this round. */
  "fixed",
  /** Non-blocking — filed once as a linked follow-up issue. */
  "follow_up",
  /** Not a defect against the frozen contract — no change, rationale recorded. */
  "rejected",
]);
export type OperatorFindingDisposition = z.infer<typeof OperatorFindingDisposition>;

export const OperatorFollowUpProposal = z.object({
  title: z.string().min(1),
  description: z.string().default(""),
  acceptanceCriteria: z.string().default(""),
});
export type OperatorFollowUpProposal = z.infer<typeof OperatorFollowUpProposal>;

export const OperatorFindingResult = z.preprocess(
  (value: unknown) => {
    // NOT-991: sessions routinely emit `"followUp": null` on a fixed finding (the
    // prompt's example shape carries the field for every finding). An explicit null
    // on a `fixed` finding means exactly what omission means — no follow-up is
    // filed for it — so normalize it away here, at the one schema every report
    // boundary parses through. A missing or null proposal on a `follow_up` finding
    // is NOT normalized: it fails at `followUp` below and holds the round.
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (record.disposition === "fixed" && record.followUp === null) {
        const copy = { ...record };
        delete copy.followUp;
        return copy;
      }
    }
    return value;
  },
  z
    .object({
      fingerprint: z.string().min(1),
      disposition: OperatorFindingDisposition,
      /** The operator's classification: a reproducible blocking defect against the frozen
       * contract. A blocking finding must be `fixed` — anything else holds the round. */
      blocking: z.boolean(),
      rationale: z.string().min(1),
      followUp: OperatorFollowUpProposal.optional(),
    })
    .superRefine((finding, ctx) => {
      // A `follow_up` finding is filed from its proposal, so the proposal is
      // required there (missing fails here; null already fails the object schema).
      // `fixed`/`rejected` findings carry no proposal. The issue names only the
      // field path and expected/received types — never a payload value.
      if (finding.disposition === "follow_up" && finding.followUp === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.invalid_type,
          expected: "object",
          received: "undefined",
          path: ["followUp"],
          message: "follow_up findings require a followUp proposal object",
        });
      }
    })
);
export type OperatorFindingResult = z.infer<typeof OperatorFindingResult>;

/**
 * NOT-1700: how a before-fix reproduction was set up, recorded separately from
 * the executable `command`. `command` stays the bare test command (its path,
 * selector and arguments) so it pairs with the passing final-head run of the
 * same test target; the revert that produced the failure lives here instead —
 * e.g. `baseSha: "b382e8d"`, `revertedPaths: ["linux/user-profile.sh"]`,
 * `description: "linux/user-profile.sh reverted to pre-fix b382e8d, tests at head"`.
 */
export const OperatorValidationSetup = z.object({
  /** The pre-fix base SHA the reproduction reverted to, when it reverted files. */
  baseSha: z.string().min(1).optional(),
  /** Paths reverted to `baseSha` (or otherwise set back) for the reproduction. */
  revertedPaths: z.array(z.string().min(1)).default([]),
  /** Free-text account of the setup (what was reverted, what stayed at head). */
  description: z.string().min(1).optional(),
});
export type OperatorValidationSetup = z.infer<typeof OperatorValidationSetup>;

export const OperatorValidationCommand = z
  .object({
    command: z.string().min(1),
    // NOT-1081: `pass`/`fail` are commands run at the final head. `expected_fail` is a
    // before-fix reproduction that must be paired with a passing run of the same
    // test command at the final head — any leading setup steps are ignored, so
    // `git checkout <sha> -- <files> && <cmd>` pairs with a passing `<cmd>`
    // (NOT-1407); `unavailable` is a command the sandbox cannot run
    // (no network, Postgres, browser or listening sockets) and requires a summary.
    // NOT-1700: reproduction setup (reverting fix files to a base SHA with tests
    // at head) is recorded in `setup` metadata, NEVER appended to `command` as
    // trailing prose — `command` stays the executable test command so the pair
    // matches on the test target independently of setup.
    result: z.enum(["pass", "fail", "expected_fail", "unavailable"]),
    summary: z.string().optional(),
    setup: OperatorValidationSetup.optional(),
  })
  .superRefine((command, ctx) => {
    if (command.result === "unavailable" && !(command.summary && command.summary.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["summary"],
        message: "unavailable commands require a summary saying why the sandbox cannot run them",
      });
    }
  });
export type OperatorValidationCommand = z.infer<typeof OperatorValidationCommand>;

/** Exceptions that stop the round before any unsafe edit. */
export const OperatorExceptionKind = z.enum([
  "wrong_spec",
  "contradictory_spec",
  "unbuildable_spec",
  "needs_production_data",
  "needs_secrets",
]);
export type OperatorExceptionKind = z.infer<typeof OperatorExceptionKind>;

export const OperatorException = z.object({
  kind: OperatorExceptionKind,
  /** One plain question for the human. Never carries secret values. */
  question: z.string().min(1),
  /** Corrected linked replacement proposed on resolution — never a rewrite of the frozen criteria. */
  replacement: OperatorFollowUpProposal.optional(),
});
export type OperatorException = z.infer<typeof OperatorException>;

/** The structured block the operator session ends with (````operator-round). */
export const OperatorRoundReport = z.object({
  findings: z.array(OperatorFindingResult).default([]),
  validation: z
    .object({
      commands: z.array(OperatorValidationCommand).default([]),
      passed: z.boolean(),
    })
    .optional(),
  finalSha: z.string().optional(),
  exception: OperatorException.nullable().optional(),
});
export type OperatorRoundReport = z.infer<typeof OperatorRoundReport>;

/** API shape: `GET /api/issues/:id` → `issue.operatorRound` (null when no round ran). */
export const OperatorRoundSummary = z.object({
  id: z.string(),
  trigger: z.enum(["changes_requested", "bare_escalation"]),
  outcome: OperatorRoundOutcome,
  /** Dealer issue UUIDs of the linked follow-ups (possibly empty). */
  followUpIds: z.array(z.string()),
  /** The coordinator-verified head the round validated (null until reported). */
  validatedHeadSha: z.string().nullable(),
  /** Plain reason the round stopped on (null unless outcome is needs_human). */
  holdReason: z.string().nullable(),
  report: OperatorRoundReport.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type OperatorRoundSummary = z.infer<typeof OperatorRoundSummary>;
