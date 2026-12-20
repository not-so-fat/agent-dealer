import { z } from "zod";
import { LinearAttachment, LinearRepoResolution } from "./linear-intake.js";
import { Runtime } from "./runtime.js";
import { AgentWithHealth } from "./agents.js";
import { PhaseBudget, RunBudget } from "./budget.js";

export * from "./runtime.js";
export * from "./agents.js";
export * from "./runtime-auth-health.js";
export * from "./budget.js";
export * from "./execution.js";
export * from "./outbound-draft.js";
export * from "./playbook-reflect.js";
export * from "./issues.js";
export * from "./github-repo.js";
export * from "./linear-intake.js";
export * from "./worker-sessions.js";
export * from "./failure-cause.js";
export * from "./attempt-waste.js";
export * from "./profile-snapshot.js";
export * from "./workflow.js";
export * from "./operator-round.js";
export * from "./red-first.js";
export * from "./human-actions.js";
export * from "./action-presentation.js";
export * from "./findings.js";
export * from "./usage-events.js";
export * from "./runtime-availability.js";
export * from "./runtime-capacity.js";
export * from "./execution-contract.js";
export * from "./red-first-proof.js";
export * from "./queue-entries.js";
export * from "./execution-analysis.js";
export * from "./execution-report.js";

export const RunStatus = z.enum([
  "queued",
  "plan_pending",
  "plan_approved",
  "running",
  "review",
  "done",
  "failed",
  "cancelled",
]);
export type RunStatus = z.infer<typeof RunStatus>;

export const TaskCategory = z.enum([
  "code",
  "communication",
  "email",
  "research",
  "content",
  "other",
]);
export type TaskCategory = z.infer<typeof TaskCategory>;

export const ArtifactKind = z.enum([
  "task_snapshot",
  "draft_plan",
  "approved_plan",
  "plan_triage",
  "plan_answers",
  "acceptance_criteria",
  "transcript",
  "stream_trace",
  "usage",
  "agent_session",
  "execution_result",
  "diff",
  "pr",
  "email_draft",
  "slack_draft",
  "service_draft",
  "document",
  "research_brief",
  "deliverable",
  "feedback",
  "playbook_patch",
  "playbook_use_receipt",
  "deck_feedback_signal",
  "reflect_status",
  "linear_sync",
  "send_receipt",
  "result_qa",
]);
export type ArtifactKind = z.infer<typeof ArtifactKind>;

export const RunPhase = z.enum(["plan", "execute", "reflect", "qa"]);
export type RunPhase = z.infer<typeof RunPhase>;

export const PlaybookPatchTrigger = z.enum(["retry", "approve"]);
export type PlaybookPatchTrigger = z.infer<typeof PlaybookPatchTrigger>;

/** Slim ref after reflect posts to Agent Deck proposal queue (review in deck dashboard). */
export const PlaybookPatchContent = z.object({
  patchId: z.string(),
  playbookId: z.string().optional(),
  playbookTitle: z.string().optional(),
  rationale: z.string().optional(),
  status: z.literal("proposed"),
  trigger: PlaybookPatchTrigger,
  dashboardUrl: z.string().optional(),
});
export type PlaybookPatchContent = z.infer<typeof PlaybookPatchContent>;

export const ReflectStatusContent = z.object({
  status: z.enum(["pending", "completed", "failed", "skipped"]),
  trigger: PlaybookPatchTrigger,
  error: z.string().optional(),
});
export type ReflectStatusContent = z.infer<typeof ReflectStatusContent>;

/** Human-readable timeline derived from NDJSON (thinking, tools, assistant text). */
export const StreamTraceEntry = z.object({
  type: z.enum(["system", "human", "context", "thinking", "assistant", "tool", "rate_limit", "result"]),
  text: z.string(),
  toolName: z.string().optional(),
});
export type StreamTraceEntry = z.infer<typeof StreamTraceEntry>;

export const StreamTraceContent = z.object({
  phase: RunPhase,
  runtime: Runtime,
  entries: z.array(StreamTraceEntry),
});
export type StreamTraceContent = z.infer<typeof StreamTraceContent>;

export const UsageContent = z.object({
  phase: RunPhase,
  runtime: Runtime,
  totalCostUsd: z.number().optional(),
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
  durationMs: z.number().optional(),
  model: z.string().optional(),
  numTurns: z.number().optional(),
  /** Resolved --max-turns cap enforced when this phase ran (snapshot at persist time). */
  maxTurns: z.number().optional(),
  /** Resolved --max-budget-usd cap enforced when this phase ran (snapshot at persist time). */
  maxBudgetUsd: z.number().optional(),
});
export type UsageContent = z.infer<typeof UsageContent>;

export const UsageLineItem = z.object({
  label: z.string(),
  usage: UsageContent,
  /** From usage artifact snapshot; falls back to current resolve for legacy rows. */
  maxTurns: z.number().optional(),
  maxBudgetUsd: z.number().optional(),
});
export type UsageLineItem = z.infer<typeof UsageLineItem>;

export const UsageSummary = z.object({
  lines: z.array(UsageLineItem),
  total: z.object({
    totalCostUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    durationMs: z.number(),
    numTurns: z.number(),
  }),
});
export type UsageSummary = z.infer<typeof UsageSummary>;

export const AgentSessionContent = z.object({
  phase: RunPhase,
  runtime: Runtime,
  sessionId: z.string(),
});
export type AgentSessionContent = z.infer<typeof AgentSessionContent>;

export const ExecutionResultContent = z.object({
  phase: RunPhase,
  exitCode: z.number(),
  resultText: z.string().optional(),
  isError: z.boolean().optional(),
  blocker: z.object({ summary: z.string().optional() }).optional(),
});
export type ExecutionResultContent = z.infer<typeof ExecutionResultContent>;

export const DocumentContent = z.object({
  path: z.string(),
  title: z.string(),
  markdown: z.string(),
});
export type DocumentContent = z.infer<typeof DocumentContent>;

export const PlanContent = z.object({
  markdown: z.string(),
  sessionId: z.string().optional(),
});
export type PlanContent = z.infer<typeof PlanContent>;

export const RunSource = z.enum(["manual", "linear"]);
export type RunSource = z.infer<typeof RunSource>;

export const IssueSnapshot = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().optional(),
  url: z.string().optional(),
});
export type IssueSnapshot = z.infer<typeof IssueSnapshot>;

export const Run = z.object({
  id: z.string().uuid(),
  source: RunSource,
  externalId: z.string().nullable(),
  /** Human-readable external id, e.g. ENG-123 for Linear */
  externalLabel: z.string().nullable(),
  taskCategory: TaskCategory,
  title: z.string(),
  description: z.string().nullable(),
  repo: z.string().nullable(),
  artifactWorkspace: z.string().nullable(),
  agentId: z.string().uuid().nullable(),
  agentName: z.string().nullable(),
  deckId: z.string().nullable(),
  deckName: z.string().nullable(),
  playbookId: z.string().nullable(),
  runtime: Runtime.nullable(),
  /** Task override for planning; null = agent default */
  planModel: z.string().nullable(),
  /** Task override for execution; null = agent default */
  executeModel: z.string().nullable(),
  status: RunStatus,
  lineageId: z.string().uuid().nullable(),
  acceptanceCriteria: z.string().nullable(),
  approvalGatesJson: z.string().nullable(),
  budgetJson: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Run = z.infer<typeof Run>;

export const Artifact = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  kind: ArtifactKind,
  contentJson: z.string().nullable(),
  blobPath: z.string().nullable(),
  author: z.enum(["human", "agent", "system"]),
  createdAt: z.string(),
});
export type Artifact = z.infer<typeof Artifact>;

export const RunEvent = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  type: z.string(),
  payloadJson: z.string().nullable(),
  ts: z.string(),
});
export type RunEvent = z.infer<typeof RunEvent>;

export const CreateRunInput = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  taskCategory: TaskCategory.default("other"),
  repo: z.string().optional(),
  artifactWorkspace: z.string().optional(),
  acceptanceCriteria: z.string().optional(),
  status: z.enum(["queued", "plan_pending", "plan_approved"]).default("plan_pending"),
  /** Saved agent profile — runtime/deck/playbook resolved from agent record. */
  agentId: z.string().uuid(),
  planModel: z.string().nullable().optional(),
  executeModel: z.string().nullable().optional(),
  budget: RunBudget.optional(),
});
export type CreateRunInput = z.infer<typeof CreateRunInput>;

export const AgentConfigInput = z.object({
  runtime: Runtime,
  deckId: z.string().uuid().optional(),
  playbookId: z.string().optional(),
  planModel: z.string().nullable().optional(),
  executeModel: z.string().nullable().optional(),
  budget: RunBudget.optional(),
});
export type AgentConfigInput = z.infer<typeof AgentConfigInput>;

export const UpdatePlanInput = z.object({
  planMarkdown: z.string(),
  approve: z.boolean().default(false),
  planModel: z.string().nullable().optional(),
  executeModel: z.string().nullable().optional(),
  planBudget: PhaseBudget.nullable().optional(),
  executeBudget: PhaseBudget.nullable().optional(),
});
export type UpdatePlanInput = z.infer<typeof UpdatePlanInput>;

export const KickRunInput = z.object({
  /** Uses run record when omitted at kick time. */
  runtime: Runtime.optional(),
  deckId: z.string().uuid().optional(),
  playbookId: z.string().optional(),
  executeModel: z.string().nullable().optional(),
  executeBudget: PhaseBudget.nullable().optional(),
});
export type KickRunInput = z.infer<typeof KickRunInput>;

export const RetryRunInput = z.object({
  feedback: z.string().min(1),
  /** @deprecated execution retry uses executeModel */
  planModel: z.string().nullable().optional(),
  executeModel: z.string().nullable().optional(),
  executeBudget: PhaseBudget.nullable().optional(),
});
export type RetryRunInput = z.infer<typeof RetryRunInput>;

export const ApproveRunInput = z.object({
  /** Human-edited message body before send (synced into toolCall on approve). */
  outboundBody: z.string().min(1).max(4000).optional(),
});
export type ApproveRunInput = z.infer<typeof ApproveRunInput>;

export const LinearCandidate = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  description: z.string().optional(),
  url: z.string(),
  state: z.string().optional(),
  labels: z.array(z.string()).optional(),
  teamId: z.string().optional(),
  /**
   * NOT-362: Linear's own suggested branch name for the issue. Intake persists
   * it as the Dealer issue's branch so Linear's GitHub integration can link
   * the PR on repositories it covers.
   */
  branchName: z.string().optional(),
  /**
   * NOT-242: server-resolved repository hint read from explicit `repo:` labels.
   * Raw labels stay on the candidate; this is the deterministic read of them.
   */
  repoResolution: LinearRepoResolution.optional(),
  /**
   * NOT-364: the issue's own file/link attachments (never comment uploads).
   * Hosted files are snapshotted at import/reload; links stay metadata only.
   */
  attachments: z.array(LinearAttachment).optional(),
});
export type LinearCandidate = z.infer<typeof LinearCandidate>;

// NOT-71: defaultAgentId and routingRules (label -> agent `autoAgent` routing) are gone
// with intake/agent-routing.ts and the promote endpoint that consumed them. The persisted
// `linear.defaultAgentId` / `linear.routingRules` rows are left in intake_settings — this
// ticket removes no user data — but nothing reads them into the config any more.
export const LinearIntakeConfig = z.object({
  stateFilter: z.array(z.string()),
  teamId: z.string().nullable(),
  assigneeMe: z.boolean(),
  syncEnabled: z.boolean(),
});
export type LinearIntakeConfig = z.infer<typeof LinearIntakeConfig>;

/**
 * NOT-361: picker-facing Linear intake filters (Team / Assignee / Status).
 * Narrower than `LinearIntakeConfig` — no sync toggle, no deleted routing fields.
 */
export const LinearIntakePickerConfig = z.object({
  stateFilter: z.array(z.string().min(1)).min(1),
  teamId: z.string().nullable(),
  assigneeMe: z.boolean(),
});
export type LinearIntakePickerConfig = z.infer<typeof LinearIntakePickerConfig>;

/** GET /api/intake/linear/config — effective picker filters plus persistence / env hints. */
export const LinearIntakeConfigView = LinearIntakePickerConfig.extend({
  persisted: LinearIntakePickerConfig,
  envOverrides: z.object({
    stateFilter: z.boolean(),
    teamId: z.boolean(),
  }),
});
export type LinearIntakeConfigView = z.infer<typeof LinearIntakeConfigView>;

/** PATCH /api/intake/linear/config — partial update of picker fields only. */
export const LinearIntakeConfigPatch = LinearIntakePickerConfig.partial();
export type LinearIntakeConfigPatch = z.infer<typeof LinearIntakeConfigPatch>;

export const LinearTeamOption = z.object({
  id: z.string(),
  name: z.string(),
  key: z.string().optional(),
});
export type LinearTeamOption = z.infer<typeof LinearTeamOption>;

export const LinearWorkflowStateOption = z.object({
  name: z.string(),
  type: z.string().optional(),
  /** Present when the state is tied to a specific team (for team-scoped UI filtering). */
  teamId: z.string().optional(),
});
export type LinearWorkflowStateOption = z.infer<typeof LinearWorkflowStateOption>;

/** GET /api/intake/linear/metadata — display names for the inline filter editor. */
export const LinearIntakeMetadata = z.object({
  teams: z.array(LinearTeamOption),
  workflowStates: z.array(LinearWorkflowStateOption),
  viewer: z
    .object({
      id: z.string(),
      name: z.string(),
      email: z.string().optional(),
    })
    .nullable(),
});
export type LinearIntakeMetadata = z.infer<typeof LinearIntakeMetadata>;

/** GET /api/intake/linear — bounded candidate page (≤50, most recently updated). */
export const LinearCandidatesPage = z.object({
  candidates: z.array(LinearCandidate),
  hasMore: z.boolean(),
});
export type LinearCandidatesPage = z.infer<typeof LinearCandidatesPage>;

export const AgentDeckConfig = z.object({
  host: z.string(),
  port: z.number().int().min(1).max(65535),
  envOverride: z.boolean(),
});
export type AgentDeckConfig = z.infer<typeof AgentDeckConfig>;

/** Typed outcomes for deck-metadata discovery — never collapse to an empty list. */
export const DeckAccessErrorCode = z.enum([
  "UNAUTHORIZED",
  "DECK_UNAVAILABLE",
]);
export type DeckAccessErrorCode = z.infer<typeof DeckAccessErrorCode>;

export const AgentDeckStatus = z.object({
  connected: z.boolean(),
  apiUrl: z.string(),
  mcpUrl: z.string(),
  deckCount: z.number().optional(),
  envOverride: z.boolean(),
  error: z.string().optional(),
  deckAccessError: DeckAccessErrorCode.optional(),
  deckAccessErrorMessage: z.string().optional(),
});
export type AgentDeckStatus = z.infer<typeof AgentDeckStatus>;

export const PromoteLinearInput = z
  .object({
    agentId: z.string().uuid().optional(),
    autoAgent: z.boolean().optional(),
    planModel: z.string().nullable().optional(),
  })
  .refine((v) => v.agentId !== undefined || v.autoAgent === true, {
    message: "Provide agentId or autoAgent: true",
  });
export type PromoteLinearInput = z.infer<typeof PromoteLinearInput>;

export const DraftPlanInput = z.object({
  planModel: z.string().nullable().optional(),
  planBudget: PhaseBudget.nullable().optional(),
  /** Human comments for the agent to revise the plan. */
  feedback: z.string().optional(),
  /** Human-edited plan markdown — agent refines from these edits. */
  editedMarkdown: z.string().optional(),
});
export type DraftPlanInput = z.infer<typeof DraftPlanInput>;

export const RuntimeModelOption = z.object({
  id: z.string(),
  label: z.string(),
});
export type RuntimeModelOption = z.infer<typeof RuntimeModelOption>;

export const RuntimeModelsResponse = z.object({
  runtime: Runtime,
  models: z.array(RuntimeModelOption),
  source: z.enum(["live", "fallback"]),
});
export type RuntimeModelsResponse = z.infer<typeof RuntimeModelsResponse>;

export const QueueSnapshot = z.object({
  planReviewCount: z.number(),
  resultReviewCount: z.number(),
  maxConcurrent: z.number(),
  planningActiveRuns: z.array(Run),
  planningQueuedRuns: z.array(Run),
  runningRuns: z.array(Run),
  waitingExecution: z.array(Run),
  resultReviewRuns: z.array(Run),
  recentDone: z.array(Run),
  awaitingPlanReview: z.array(Run),
  awaitingAnswerRuns: z.array(Run),
  openQuestionCounts: z.record(z.string(), z.number()),
  pendingSendCounts: z.record(z.string(), z.number()),
  sentRunIds: z.array(z.string()).optional(),
  autoApprovedRunIds: z.array(z.string()),
  runs: z.array(Run),
  agentDeckOnline: z.boolean(),
  agents: z.array(AgentWithHealth),
  agentIssueCount: z.number(),
});
export type QueueSnapshot = z.infer<typeof QueueSnapshot>;

export const VALID_TRANSITIONS: Record<RunStatus, RunStatus[]> = {
  queued: ["plan_pending", "cancelled"],
  plan_pending: ["plan_approved", "queued", "cancelled"],
  plan_approved: ["running", "plan_pending", "cancelled"],
  running: ["review", "failed", "cancelled"],
  review: ["done", "plan_pending", "failed", "cancelled"],
  done: [],
  failed: ["plan_pending", "cancelled"],
  cancelled: [],
};

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return VALID_TRANSITIONS[from].includes(to);
}
