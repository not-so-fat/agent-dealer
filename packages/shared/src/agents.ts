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
    "deck_unauthorized",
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
  /** Exactly one Agent Deck — required; workers never start in no-Deck/degraded mode. */
  deckId: z.string().uuid(),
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
