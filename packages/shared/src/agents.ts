import { z } from "zod";
import { PhaseBudget, parsePhaseBudget, serializePhaseBudget } from "./budget.js";
import { Runtime } from "./runtime.js";
import { PermissionPolicyOverride, ReasoningEffort } from "./profile-snapshot.js";

/** Built-in agent IDs — stable across installs. */
export const BUILTIN_AGENT_CLAUDE_ID = "00000000-0000-4000-a000-000000000001";
export const BUILTIN_AGENT_CURSOR_ID = "00000000-0000-4000-a000-000000000002";
export const BUILTIN_AGENT_CODEX_ID = "00000000-0000-4000-a000-000000000003";

/** Cursor CLI model id for Auto + Composer subscription pool (not IDE default). */
export const CURSOR_DEFAULT_MODEL = "auto";

/** Cursor models that draw from the Auto + Composer pool on individual Pro plans. */
export const CURSOR_SUBSCRIPTION_MODEL_IDS = ["auto", "composer-2.5", "composer-2.5-fast"] as const;

/**
 * Pinned Muse Code contributor-tier model (NOT-177). Muse accepts unknown `--model` ids
 * silently, so the profile always names this one explicitly.
 */
export const MUSE_CODE_CONTRIBUTOR_MODEL = "muse-spark-1.3-contributor";

/** NOT-919: Ember, selectable for the Muse developer role only (reversible one-ticket pilot). */
export const MUSE_CODE_EMBER_MODEL = "muse-ember-1.1";

/**
 * NOT-919: the closed set of models a Muse Code developer profile may select. Spark stays the
 * default for unset profiles; anything else is rejected before save and before launch. The
 * launch guard in server runners/muse-config-core.ts keeps an identical list (it is loaded
 * standalone in tests) and a test pins the two equal.
 */
export const MUSE_CODE_DEVELOPER_MODELS = [MUSE_CODE_CONTRIBUTOR_MODEL, MUSE_CODE_EMBER_MODEL] as const;
export type MuseCodeDeveloperModel = (typeof MUSE_CODE_DEVELOPER_MODELS)[number];

export function isMuseCodeDeveloperModel(id: unknown): id is MuseCodeDeveloperModel {
  return typeof id === "string" && (MUSE_CODE_DEVELOPER_MODELS as readonly string[]).includes(id);
}

/**
 * NOT-1256: Ember Dev — Claude Code (`runtime: claude_code`) driving Meta's `muse-ember-1.1`
 * through Meta's Anthropic-compatible API instead of the operator's Anthropic subscription.
 * Stable id so the one-shot seed migration can tell "already seeded" from "operator deleted it".
 * Never the default developer (Muse Dev stays default).
 */
export const BUILTIN_AGENT_EMBER_DEV_ID = "00000000-0000-4000-a000-000000000004";
export const EMBER_DEV_AGENT_NAME = "Ember Dev";

/**
 * NOT-1256: Claude Code models that are served by Meta's Anthropic-compatible endpoint, not by
 * Anthropic. A `claude_code` session whose frozen model is one of these runs with the Meta env
 * overlay (base URL + Meta token + isolated CLAUDE_CONFIG_DIR), is priced at Meta list rates,
 * and is capacity-tracked under {@link EMBER_DEV_CAPACITY_KEY}. The model — not the profile
 * name or id — is the switch, so a copied/renamed profile behaves identically.
 */
export const META_CLAUDE_CODE_MODELS = [MUSE_CODE_EMBER_MODEL] as const;

export function isMetaClaudeCodeSession(runtime: Runtime, model: string | null | undefined): boolean {
  return (
    runtime === "claude_code" &&
    typeof model === "string" &&
    (META_CLAUDE_CODE_MODELS as readonly string[]).includes(model)
  );
}

/**
 * NOT-1256: capacity / usage-cap account key for Claude Code on Meta (Ember Dev). Stored in the
 * `runtime` column of `runtime_availability` instead of `claude_code`, so an Anthropic
 * subscription cap observed by Claude Dev never blocks Ember Dev admission, and a Meta 429 seen
 * by Ember Dev never parks Claude Dev. Not a {@link Runtime}: the CLI, args and stream parsing
 * stay `claude_code`; only capacity bookkeeping uses this key.
 */
export const EMBER_DEV_CAPACITY_KEY = "claude_code_meta" as const;

/** Account a runtime cap row belongs to: a {@link Runtime}, or the Meta-backed Claude Code key. */
export type CapacityAccountKey = Runtime | typeof EMBER_DEV_CAPACITY_KEY;

/** The capacity account a session/profile draws from (runtime unless Claude Code on Meta). */
export function capacityAccountKey(runtime: Runtime, model: string | null | undefined): CapacityAccountKey {
  return isMetaClaudeCodeSession(runtime, model) ? EMBER_DEV_CAPACITY_KEY : runtime;
}

export const AgentHealthIssue = z.object({
  code: z.enum([
    "cli_missing",
    "runtime_auth",
    /**
     * The runtime probe failed in a way no capture explains (not a missing CLI, not a
     * classified auth failure). Reported as unknown rather than guessed at (NOT-178).
     */
    "runtime_unknown",
    /**
     * The runtime's reported version changed and its developer capability (Muse Code: shell/write
     * access) is missing, not yet verified, or could not be verified on the new binary (NOT-277).
     * The message names the old and new versions and the capability.
     */
    "runtime_capability",
    /**
     * Cursor macOS keychain stuck (errSecDuplicateItem / exit 45) — sessions die mid-run
     * even when status briefly looked logged-in (NOT-114 / NOT-103).
     */
    "cursor_keychain",
    "usage_capped",
    /**
     * Live capacity could not be verified yet (probe unknown past an expired wait).
     * Distinct from `usage_capped` — no verified provider quota exhaustion (NOT-789).
     */
    "capacity_recheck",
    "deck_offline",
    /**
     * NOT-1442: the most recent Runner job for this agent's current deck was refused by
     * Runner (`deck_bind_failed` / `deck_key_missing`). Replaces `deck_unauthorized`,
     * which came from reading Deck's deck list — Dealer no longer does that.
     */
    "deck_refused",
    /** @deprecated NOT-149 — no longer emitted; workspace is not an Agent concept. */
    "workspace_missing",
    /** Agent has no Deck — Dealer workers are fail-closed without one (NOT-149). */
    "deck_missing",
    "mcp_not_registered",
    /** GitHub CLI missing — issue workflows need `gh` to open/update draft PRs. */
    "github_cli_missing",
    /** `gh auth status` failed / token invalid — PR create will burn a developer round. */
    "github_auth",
    /**
     * `gh` cannot reach GitHub (spawn timeout, ETIMEDOUT, or output naming a
     * timeout / TLS / DNS / connection failure, e.g. the keyring-login timeout
     * when the VPN is down). Transient — deferred and retried, never read as a
     * missing CLI or a logged-out account (NOT-195).
     */
    "github_unreachable",
    /**
     * NOT-1548: this reviewer profile ended consecutive turns without a
     * parseable JSON verdict (after the one bounded verdict follow-up), so
     * reviews are routed away from it until it returns a verdict again.
     */
    "reviewer_no_verdict",
  ]),
  message: z.string(),
  /**
   * NOT-733: sanitized account identity the `usage_capped` observation belongs
   * to (masked email or truncated opaque id; never credentials). Null/omitted
   * renders as "unknown". Only set on `usage_capped` issues.
   */
  capAccount: z.string().nullable().optional(),
  /** NOT-733: when the `usage_capped` observation was recorded (ISO-8601). */
  capObservedAt: z.string().optional(),
  /** NOT-733 round 4: allowlisted cap category (+ reset); never raw provider text. */
  providerMessage: z.string().nullable().optional(),
  /** Provider-reported reset when the stored cap carried one (ISO-8601). */
  capProviderResetAt: z.string().nullable().optional(),
  /** Dealer retry deadline while re-checking after an unknown probe (ISO-8601). */
  capRetryUntil: z.string().optional(),
  /** Sanitized capacity observation source (e.g. muse-serve:usage/read). */
  capObservationSource: z.string().nullable().optional(),
  /** IANA timezone name used when formatting retry/reset times in the UI. */
  capDisplayTimezone: z.string().optional(),
  /** Latest live-probe diagnostic; separate from allowlisted provider messages. */
  probeDiagnostic: z.string().nullable().optional(),
});
export type AgentHealthIssue = z.infer<typeof AgentHealthIssue>;

export const AgentProfile = z.object({
  id: z.string().uuid(),
  name: z.string(),
  runtime: Runtime,
  /**
   * Dead legacy storage (NOT-149). Retained so existing rows migrate safely; never shown
   * in UI, never required by health/admission, and never copied into new profile snapshots.
   */
  workspaceRoot: z.string().nullable(),
  /** Required for any Agent used for execution — Dealer never starts without a Deck. */
  deckId: z.string().uuid().nullable(),
  deckName: z.string().nullable(),
  /** Dead legacy storage (NOT-149) — playbooks are chosen dynamically inside the Deck. */
  playbookId: z.string().nullable(),
  /**
   * Legacy phase defaults, read-only since NOT-71: nothing writes these any more, but
   * profile-snapshot.ts still falls back to them so profiles saved before `defaultModel` /
   * `defaultBudgetJson` existed keep their configured model and caps.
   */
  defaultPlanModel: z.string().nullable(),
  defaultExecuteModel: z.string().nullable(),
  defaultPlanBudgetJson: z.string().nullable(),
  defaultExecuteBudgetJson: z.string().nullable(),
  /** Role-neutral CLI model id for issue-centric developer/reviewer sessions; null = runtime default. */
  defaultModel: z.string().nullable(),
  /**
   * Default reasoning effort (NOT-81). Null = runtime default. Applied only for runtimes
   * that expose a CLI-level effort control (Codex / Claude Code); Cursor ignores it.
   */
  defaultEffort: ReasoningEffort.nullable(),
  /** Serialized PhaseBudget for issue-centric sessions; null = runtime default. */
  defaultBudgetJson: z.string().nullable(),
  /** Free-text description of what this profile is for (shown in the picker, snapshotted). */
  purpose: z.string().nullable(),
  /** Dead legacy storage (NOT-149). */
  playbookIdsJson: z.string().nullable(),
  /** Dead legacy storage (NOT-149). */
  externalMemoryRefsJson: z.string().nullable(),
  /** Serialized PermissionPolicyOverride — may only tighten the role's capabilities. */
  permissionPolicyJson: z.string().nullable(),
  isBuiltin: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentProfile = z.infer<typeof AgentProfile>;

export const AgentWithHealth = AgentProfile.extend({
  healthy: z.boolean(),
  issues: z.array(AgentHealthIssue),
});
export type AgentWithHealth = z.infer<typeof AgentWithHealth>;

export const CreateAgentInput = z.object({
  name: z.string().min(1),
  runtime: Runtime,
  /**
   * Exactly one Agent Deck for execution — but nullable at creation (repair
   * round 2): the deck is set by box setup and read-only in the web UI, so a
   * deck-less agent must still be creatable/editable there. Health reports
   * `deck_missing` and workers never start until a deck is set. UUID
   * validated when present.
   */
  deckId: z.string().uuid().nullable().optional(),
  /**
   * NOT-1442: display label for `deckId`, set by the caller (an admin, via box setup).
   * Dealer never looks the name up from Agent Deck; stored exactly as sent.
   */
  deckName: z.string().nullable().optional(),
  defaultModel: z.string().nullable().optional(),
  defaultEffort: ReasoningEffort.nullable().optional(),
  defaultBudget: PhaseBudget.nullable().optional(),
  purpose: z.string().nullable().optional(),
  permissionPolicy: PermissionPolicyOverride.nullable().optional(),
});
export type CreateAgentInput = z.infer<typeof CreateAgentInput>;

export const UpdateAgentInput = z.object({
  name: z.string().min(1).optional(),
  runtime: Runtime.optional(),
  /** Null clears the deck (unhealthy until set again); omit leaves unchanged. */
  deckId: z.string().uuid().nullable().optional(),
  /**
   * NOT-1442: display label for `deckId`, stored exactly as sent. Omitting it while
   * changing `deckId` clears the stored name; omitting both leaves the name unchanged.
   */
  deckName: z.string().nullable().optional(),
  defaultModel: z.string().nullable().optional(),
  defaultEffort: ReasoningEffort.nullable().optional(),
  defaultBudget: PhaseBudget.nullable().optional(),
  purpose: z.string().nullable().optional(),
  permissionPolicy: PermissionPolicyOverride.nullable().optional(),
});
export type UpdateAgentInput = z.infer<typeof UpdateAgentInput>;

export const AgentsSnapshot = z.object({
  agents: z.array(AgentWithHealth),
  issueCount: z.number(),
});
export type AgentsSnapshot = z.infer<typeof AgentsSnapshot>;

/** NOT-733: live capacity probe verdict — never guesses from auth or cache. */
export const LiveCapacityProbeStatus = z.enum(["available", "capped", "unknown"]);
export type LiveCapacityProbeStatus = z.infer<typeof LiveCapacityProbeStatus>;

/** NOT-733: `POST /api/agents/:id/recheck-capacity` response. */
export const RecheckCapacityResult = z.object({
  agent: AgentWithHealth,
  probe: z.object({
    status: LiveCapacityProbeStatus,
    /** Masked display label the probe ran under (null = unknown). */
    accountId: z.string().nullable(),
    observedAt: z.string(),
    /** Fresh provider reset when the probe established one. */
    resetAt: z.string().nullable(),
    providerMessage: z.string().nullable(),
  }),
});
export type RecheckCapacityResult = z.infer<typeof RecheckCapacityResult>;

// The effective execution defaults for a profile.
//
// NOT-71 collapsed the plan/execute pair into one role-neutral column, but profiles
// persisted before that still carry values only in the legacy columns. This is the
// narrow read-compatibility path for those rows: it is the single definition of
// "what this profile actually runs with", shared by the snapshot builder and the
// agent edit form so the UI can never show blank while a hidden legacy value is in
// force. updateAgent() normalizes the legacy columns away on the next write, so a
// profile only takes this fallback until it is next edited.

/**
 * Reviewer eligibility: the single definition of which agent runtimes may be an
 * issue's reviewer, shared by admission health and the issue create/update
 * validation so the two cannot drift. Muse Code is a developer-only trial
 * runtime — the reviewer stays Codex/Claude/Cursor. Returns the human-readable
 * reason when `agent` cannot review, null when it can.
 */
export function reviewerIneligibilityReason(agent: Pick<AgentProfile, "runtime">): string | null {
  if (agent.runtime === "muse_code") {
    return "Muse Code cannot be a reviewer (developer role only)";
  }
  return null;
}

/** Role-neutral model, falling back through the legacy phase columns (execute → plan). */
export function resolveProfileModel(agent: AgentProfile): string | null {
  return agent.defaultModel ?? agent.defaultExecuteModel ?? agent.defaultPlanModel ?? null;
}

/** Role-neutral budget JSON, same fallback order as the model. */
export function resolveProfileBudgetJson(agent: AgentProfile): string | null {
  const budget =
    parsePhaseBudget(agent.defaultBudgetJson) ??
    parsePhaseBudget(agent.defaultExecuteBudgetJson) ??
    parsePhaseBudget(agent.defaultPlanBudgetJson);
  return serializePhaseBudget(budget);
}
