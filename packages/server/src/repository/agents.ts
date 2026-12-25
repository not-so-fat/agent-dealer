import type { AgentProfile, CreateAgentInput, ReasoningEffort, Runtime, UpdateAgentInput } from "@agent-dealer/shared";
import {
  MUSE_CODE_CONTRIBUTOR_MODEL,
  MUSE_CODE_DEVELOPER_MODELS,
  isMuseCodeDeveloperModel,
  ReasoningEffort as ReasoningEffortSchema,
  resolveProfileBudgetJson,
  resolveProfileModel,
  reviewerIneligibilityReason,
  serializePermissionPolicyOverride,
  serializePhaseBudget,
} from "@agent-dealer/shared";
import { v4 as uuid } from "uuid";
import { getDb } from "../db/index.js";

interface AgentRow {
  id: string;
  name: string;
  runtime: string;
  deck_id: string | null;
  deck_name: string | null;
  playbook_id: string | null;
  workspace_root: string | null;
  default_plan_model: string | null;
  default_execute_model: string | null;
  default_plan_budget_json: string | null;
  default_execute_budget_json: string | null;
  default_model: string | null;
  default_effort: string | null;
  default_budget_json: string | null;
  purpose: string | null;
  playbook_ids_json: string | null;
  external_memory_refs_json: string | null;
  permission_policy_json: string | null;
  is_builtin: number;
  created_at: string;
  updated_at: string;
}

function parseStoredEffort(raw: string | null | undefined): ReasoningEffort | null {
  if (!raw) return null;
  const parsed = ReasoningEffortSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function rowToAgent(row: AgentRow): AgentProfile {
  return {
    id: row.id,
    name: row.name,
    runtime: row.runtime as Runtime,
    workspaceRoot: row.workspace_root,
    deckId: row.deck_id,
    deckName: row.deck_name,
    playbookId: row.playbook_id,
    // Read-only legacy compatibility (NOT-71): no write path sets these any more, but
    // profile-snapshot.ts falls back to them for profiles saved before default_model /
    // default_budget_json existed, so dropping them here would silently change the model
    // and caps those sessions run under.
    defaultPlanModel: row.default_plan_model,
    defaultExecuteModel: row.default_execute_model,
    defaultPlanBudgetJson: row.default_plan_budget_json,
    defaultExecuteBudgetJson: row.default_execute_budget_json,
    defaultModel: row.default_model,
    defaultEffort: parseStoredEffort(row.default_effort),
    defaultBudgetJson: row.default_budget_json,
    purpose: row.purpose,
    playbookIdsJson: row.playbook_ids_json,
    externalMemoryRefsJson: row.external_memory_refs_json,
    permissionPolicyJson: row.permission_policy_json,
    isBuiltin: row.is_builtin === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listAgents(): AgentProfile[] {
  const rows = getDb()
    .prepare("SELECT * FROM agents ORDER BY name ASC")
    .all() as AgentRow[];
  return rows.map(rowToAgent);
}

export function getAgent(id: string): AgentProfile | null {
  const row = getDb().prepare("SELECT * FROM agents WHERE id = ?").get(id) as AgentRow | undefined;
  return row ? rowToAgent(row) : null;
}

/**
 * Validates a reviewer assignment for issue create/update: the profile must
 * exist and its runtime must be able to review. Returns the 400 error text —
 * naming the agent and why it cannot review — or null when allowed.
 */
export function reviewerAssignmentError(agentId: string): string | null {
  const agent = getAgent(agentId);
  if (!agent) return `Unknown agent profile: ${agentId}`;
  const reason = reviewerIneligibilityReason(agent);
  if (reason) return `Cannot assign agent "${agent.name}" (${agent.id}) as reviewer: ${reason}`;
  return null;
}

/**
 * NOT-919: the save-time error for an explicitly requested Muse model, or null when allowed.
 * Muse accepts an unknown `--model` silently (NOT-177), so only the closed developer list
 * (`MUSE_CODE_DEVELOPER_MODELS`: Spark, Ember) may be stored. Null/empty means "default" (Spark).
 */
export function museModelSelectionError(runtime: Runtime, model: string | null | undefined): string | null {
  if (runtime !== "muse_code" || model === undefined || model === null || model === "") return null;
  if (isMuseCodeDeveloperModel(model)) return null;
  return `Unsupported Muse Code model "${model}": choose one of ${MUSE_CODE_DEVELOPER_MODELS.join(", ")}`;
}

/** Thrown by createAgent/updateAgent for a Muse model outside the allowed list. */
export class AgentModelSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentModelSelectionError";
  }
}

/**
 * A Muse profile always stores an explicit allowed model, never null: when none is passed Muse
 * picks its own profile (NOT-177). `requested` is what the caller sent this write (undefined =
 * not sent); `carried` is what the row already resolved to. An explicit unsupported request is
 * refused (NOT-919); an absent or null one keeps a carried Spark/Ember selection and otherwise
 * — unset, or another runtime's model left behind — falls back to Spark.
 */
function pinnedModel(
  runtime: Runtime,
  requested: string | null | undefined,
  carried: string | null = null
): string | null {
  if (runtime !== "muse_code") return requested !== undefined ? requested : carried;
  const error = museModelSelectionError(runtime, requested);
  if (error) throw new AgentModelSelectionError(error);
  if (isMuseCodeDeveloperModel(requested)) return requested;
  if (requested === undefined && isMuseCodeDeveloperModel(carried)) return carried;
  return MUSE_CODE_CONTRIBUTOR_MODEL;
}

export function createAgent(input: CreateAgentInput, deckName?: string | null): AgentProfile {
  const db = getDb();
  const now = new Date().toISOString();
  const id = uuid();
  db.prepare(`
    INSERT INTO agents (
      id, name, runtime, deck_id, deck_name, playbook_id, workspace_root,
      default_model, default_effort, default_budget_json, purpose, playbook_ids_json, external_memory_refs_json, permission_policy_json,
      is_builtin, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
  `).run(
    id,
    input.name.trim(),
    input.runtime,
    input.deckId ?? null,
    // NOT-1442: the deck name is caller-supplied (box setup), stored exactly as
    // sent — never looked up from Agent Deck. The explicit parameter wins when
    // the caller passes one; otherwise the input's `deckName`.
    deckName ?? input.deckName ?? null,
    null, // playbook_id — dead legacy (NOT-149)
    null, // workspace_root — dead legacy (NOT-149)
    pinnedModel(input.runtime, input.defaultModel),
    input.defaultEffort ?? null,
    serializePhaseBudget(input.defaultBudget),
    input.purpose?.trim() || null,
    null, // playbook_ids_json — dead legacy
    null, // external_memory_refs_json — dead legacy
    serializePermissionPolicyOverride(input.permissionPolicy),
    now,
    now
  );
  return getAgent(id)!;
}

export function updateAgent(id: string, input: UpdateAgentInput, deckName?: string | null): AgentProfile | null {
  const existing = getAgent(id);
  if (!existing) return null;

  const now = new Date().toISOString();
  const name = input.name?.trim() ?? existing.name;
  const runtime = input.runtime ?? existing.runtime;
  // workspace / playbook / external-memory columns are dead legacy (NOT-149) — leave
  // whatever was stored so in-flight migration stays recoverable; never rewrite from API.
  const workspaceRoot = existing.workspaceRoot;
  const deckId = input.deckId !== undefined ? input.deckId : existing.deckId;
  const playbookId = existing.playbookId;
  // Collapse the pre-NOT-71 plan/execute columns into the role-neutral one on every write,
  // and clear them below. Reading them back (resolveProfile*) is deliberate compatibility for
  // rows written before the migration; continuing to *keep* them is not. Without this, editing
  // a legacy profile saved a null role-neutral model while the legacy column kept winning the
  // fallback — so the form showed blank while the session still ran the hidden value, and
  // switching runtime carried the old runtime's model into the new one's snapshot.
  const defaultModel = pinnedModel(runtime, input.defaultModel, resolveProfileModel(existing));
  const defaultEffort =
    input.defaultEffort !== undefined ? input.defaultEffort : existing.defaultEffort;
  const defaultBudgetJson =
    input.defaultBudget !== undefined
      ? serializePhaseBudget(input.defaultBudget)
      : resolveProfileBudgetJson(existing);
  const purpose =
    input.purpose !== undefined ? input.purpose?.trim() || null : existing.purpose;
  const playbookIdsJson = existing.playbookIdsJson;
  const externalMemoryRefsJson = existing.externalMemoryRefsJson;
  const permissionPolicyJson =
    input.permissionPolicy !== undefined
      ? serializePermissionPolicyOverride(input.permissionPolicy)
      : existing.permissionPolicyJson;
  // NOT-1442: `deckName` is caller-supplied and stored exactly as sent. An
  // explicit `deckName` (input first, then the parameter) always wins; changing
  // `deckId` without one clears the stored name; leaving `deckId` alone (or
  // re-sending the same id) keeps the existing name.
  const resolvedDeckName =
    input.deckName !== undefined
      ? input.deckName
      : deckName !== undefined
        ? deckName
        : input.deckId !== undefined && input.deckId !== existing.deckId
          ? null
          : existing.deckName;

  getDb()
    .prepare(`
      UPDATE agents SET name = ?, runtime = ?, deck_id = ?, deck_name = ?, playbook_id = ?, workspace_root = ?,
        default_model = ?, default_effort = ?, default_budget_json = ?, purpose = ?, playbook_ids_json = ?, external_memory_refs_json = ?, permission_policy_json = ?,
        default_plan_model = NULL, default_execute_model = NULL,
        default_plan_budget_json = NULL, default_execute_budget_json = NULL,
        updated_at = ?
      WHERE id = ?
    `)
    .run(
      name,
      runtime,
      deckId,
      resolvedDeckName,
      playbookId,
      workspaceRoot,
      defaultModel,
      defaultEffort,
      defaultBudgetJson,
      purpose,
      playbookIdsJson,
      externalMemoryRefsJson,
      permissionPolicyJson,
      now,
      id
    );

  return getAgent(id);
}

export function deleteAgent(id: string): boolean {
  const agent = getAgent(id);
  if (!agent) return false;
  getDb().prepare("DELETE FROM agents WHERE id = ?").run(id);
  return true;
}

export type ResolvedAgent = {
  agentId: string;
  agentName: string;
  runtime: Runtime;
  deckId?: string;
  deckName?: string | null;
};

export function resolveAgent(agentId: string): ResolvedAgent {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Agent not found: ${agentId}`);
  return {
    agentId: agent.id,
    agentName: agent.name,
    runtime: agent.runtime,
    deckId: agent.deckId ?? undefined,
    deckName: agent.deckName,
  };
}
