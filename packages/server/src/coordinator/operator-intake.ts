// packages/server/src/coordinator/operator-intake.ts
//
// NOT-961: files one operator-round follow-up (or a spec-exception replacement) as a
// linked, actionable Dealer issue. A Linear-sourced parent is product work, so its
// child goes through Linear first (a sub-issue of the parent ticket) and is then
// imported as a Linear-backed Dealer issue; any other parent gets a Dealer-native
// child. Lineage (repo, base branch, agents, parent link) always comes from the parent,
// except that a Muse Code developer moves to a healthy Ember Dev (Ember first, Muse fallback).
// Children are created as drafts outside the admission queue — a follow-up never
// blocks or holds the parent.
import { BUILTIN_AGENT_EMBER_DEV_ID, type Issue, type OperatorFollowUpProposal } from "@agent-dealer/shared";
import { getAgent } from "../repository/agents.js";
import { createIssue, getIssue } from "../repository/issues.js";
import { linearGraphqlRequest } from "../adapters/linear-graphql.js";
import {
  withLinearHeadroom,
  type LinearGraphqlFn,
  type LinearHeadroomConfig,
} from "../adapters/linear-headroom.js";

export interface OperatorIntakeRequest {
  parent: Issue;
  /** Stable key (finding fingerprint, or the replacement key) — part of the child's evidence. */
  findingKey: string;
  proposal: OperatorFollowUpProposal;
  /** Plain evidence for the child: the finding title/rationale and the operator's disposition rationale. */
  evidence: string;
  kind: "follow_up" | "replacement";
  /**
   * Persisted before this call and identical on every replay (reserveOperatorFollowUpKey).
   * An intake MUST be idempotent per key: the Dealer child is created with this id and the
   * Linear sub-issue with it as its Linear id, so a replay returns the child it already made.
   */
  idempotencyKey: string;
}

export interface OperatorIntake {
  file(req: OperatorIntakeRequest): Promise<{ issueId: string }>;
}

function parentLabel(parent: Issue): string {
  return parent.externalLabel ? `${parent.externalLabel} (${parent.title})` : parent.title;
}

function childDescription(req: OperatorIntakeRequest): string {
  const lead =
    req.kind === "follow_up"
      ? `Follow-up filed by the Dealer operator round of ${parentLabel(req.parent)}.`
      : `Corrected replacement proposed by the Dealer operator round of ${parentLabel(req.parent)}, whose frozen criteria could not be built as written. The original issue was closed unchanged.`;
  const parts = [lead, "", `Parent Dealer issue: ${req.parent.id}`];
  if (req.parent.externalUrl) parts.push(`Parent ticket: ${req.parent.externalUrl}`);
  if (req.parent.prUrl) parts.push(`Parent PR: ${req.parent.prUrl}`);
  parts.push(`Finding: ${req.findingKey}`, "", `Evidence: ${req.evidence}`);
  if (req.proposal.description.trim()) parts.push("", req.proposal.description.trim());
  return parts.join("\n");
}

function childAcceptanceCriteria(req: OperatorIntakeRequest): string {
  const ac = req.proposal.acceptanceCriteria.trim();
  return ac || `- [ ] ${req.proposal.title}`;
}

/** True when the Ember Dev profile exists and GET /api/agents would report it healthy. */
export type EmberDevHealthy = () => Promise<boolean>;

async function realEmberDevHealthy(): Promise<boolean> {
  const ember = getAgent(BUILTIN_AGENT_EMBER_DEV_ID);
  if (!ember) return false;
  // Dynamic import: the health adapter is heavy and only needed on this path.
  const { listAgentsWithHealth } = await import("../adapters/agent-health.js");
  const [withHealth] = await listAgentsWithHealth([ember]);
  return withHealth?.healthy === true;
}

/**
 * Ember Dev is the default developer and Muse Dev only its fallback, so a child
 * whose parent ran on a Muse Code developer moves to a healthy Ember Dev. Any
 * other parent developer (an explicit Claude/Codex/Cursor/Ember choice) is
 * inherited unchanged, as is Muse when Ember is absent or unhealthy.
 */
export async function resolveChildDeveloperAgentId(
  parent: Issue,
  emberDevHealthy: EmberDevHealthy = realEmberDevHealthy
): Promise<string | null> {
  const inherited = parent.developerAgentId;
  if (!inherited || inherited === BUILTIN_AGENT_EMBER_DEV_ID) return inherited;
  if (getAgent(inherited)?.runtime !== "muse_code") return inherited;
  try {
    return (await emberDevHealthy()) ? BUILTIN_AGENT_EMBER_DEV_ID : inherited;
  } catch {
    return inherited; // a failed health read keeps the parent's developer
  }
}

/** Dealer-native child (draft — never enqueued). Idempotent: its id is the request's key. */
function createDealerChild(
  req: OperatorIntakeRequest,
  linear?: { id: string; identifier: string; url: string; title?: string },
  developerAgentId?: string | null
): Issue {
  const existing = getIssue(req.idempotencyKey);
  if (existing) return existing;
  const p = req.parent;
  if (!p.developerAgentId || !p.reviewerAgentId) {
    throw new Error("parent issue has no developer/reviewer agent to inherit");
  }
  return createIssue({
    title: linear?.title ?? req.proposal.title,
    description: childDescription(req),
    acceptanceCriteria: childAcceptanceCriteria(req),
    repo: p.repo,
    baseBranch: p.baseBranch,
    developerAgentId: developerAgentId ?? p.developerAgentId,
    reviewerAgentId: p.reviewerAgentId,
    maxReviewRounds: p.maxReviewRounds,
    maxInfraAttempts: p.maxInfraAttempts,
    autoMerge: p.autoMerge,
    source: linear ? "linear" : "agent",
    ...(linear ? { externalId: linear.id, externalLabel: linear.identifier, externalUrl: linear.url } : {}),
  }, { id: req.idempotencyKey });
}

type LinearChild = { id: string; identifier: string; url: string; parent: { identifier: string } | null };

function followUpSubject(title: string, parentId: string): string {
  // Operator proposals sometimes already include the parent as a prefix or suffix.
  const reference = /[(\[]?(?:follow[- ]?up(?: of| for| to)?[: ]+)?\b([a-z][a-z0-9]*-\d+)\b[)\]]?/gi;
  const subject = title
    .replace(reference, (match, id: string) => id.toUpperCase() === parentId.toUpperCase() ? " " : match)
    .replace(/^[\s,:–—-]+|[\s,:–—-]+$/g, "")
    .replace(/\s{2,}/g, " ");
  return subject || "Follow-up";
}

// Linear allocates the identifier on create. Repeat this assignment on recovery
// before saving the Dealer draft so a failed rename never requires another child.
async function assignFollowUpTitle(req: OperatorIntakeRequest, child: LinearChild): Promise<string> {
  const parentId = child.parent?.identifier ?? req.parent.externalLabel;
  if (!parentId) throw new Error("Linear follow-up has no parent identifier");
  const title = `${child.identifier}: ${followUpSubject(req.proposal.title, parentId)} (follow-up of ${parentId})`;
  const data = (await linearGraphqlRequest({
    operation: "operatorFollowUpTitle",
    query: `mutation Title($id: String!, $title: String!) {
      issueUpdate(id: $id, input: { title: $title }) { success }
    }`,
    variables: { id: child.id, title },
    timeoutMs: 15_000,
  })) as { issueUpdate?: { success: boolean } };
  if (!data?.issueUpdate?.success) throw new Error("Linear issueUpdate failed to set follow-up title");
  return title;
}

/** The Linear issue created by an earlier attempt with this key (null when none exists yet). */
async function findLinearChild(
  id: string,
  graphql: LinearGraphqlFn = linearGraphqlRequest
): Promise<LinearChild | null> {
  try {
    const data = (await graphql({
      operation: "operatorFollowUpLookup",
      query: `query Existing($id: String!) { issue(id: $id) { id identifier url parent { identifier } } }`,
      variables: { id },
      timeoutMs: 15_000,
    })) as { issue?: LinearChild | null };
    return data?.issue ?? null;
  } catch (err) {
    // Linear answers an unknown id with an "Entity not found" error — that is "none yet".
    if (/not found/i.test(String(err))) return null;
    throw err;
  }
}

export interface CreateLinearChildOpts {
  /** Test seam: defaults to the real Linear GraphQL transport. */
  graphql?: LinearGraphqlFn;
  nowMs?: number;
  headroom?: Partial<LinearHeadroomConfig>;
  log?: (line: string) => void;
}

export async function createLinearChild(
  req: OperatorIntakeRequest,
  opts: CreateLinearChildOpts = {}
): Promise<LinearChild> {
  const graphql = opts.graphql ?? linearGraphqlRequest;
  // Replay after a crash between issueCreate and the Dealer child: reuse, never re-create.
  const prior = await findLinearChild(req.idempotencyKey, graphql);
  if (prior) return prior;
  const parentRef = req.parent.externalId!;
  const parentData = (await graphql({
    operation: "operatorFollowUpParent",
    query: `query Parent($id: String!) { issue(id: $id) { id identifier team { id } } }`,
    variables: { id: parentRef },
    timeoutMs: 15_000,
  })) as { issue?: { id: string; identifier: string; team?: { id: string } | null } | null };
  const parent = parentData?.issue;
  if (!parent?.team?.id) throw new Error(`Linear parent ${parentRef} not found`);
  const doCreate = async (): Promise<LinearChild> => {
    const created = (await graphql({
      operation: "operatorFollowUpCreate",
      query: `mutation Create($input: IssueCreateInput!) {
        issueCreate(input: $input) { success issue { id identifier url parent { identifier } } }
      }`,
      variables: {
        input: {
          // Client-chosen id = the persisted idempotency key (Linear accepts a UUID v4 here).
          id: req.idempotencyKey,
          teamId: parent.team!.id,
          parentId: parent.id,
          title: req.kind === "follow_up" ? followUpSubject(req.proposal.title, parent.identifier) : req.proposal.title,
          description: `${childDescription(req)}\n\nAcceptance criteria:\n${childAcceptanceCriteria(req)}`,
        },
      },
      timeoutMs: 15_000,
    })) as { issueCreate?: { success: boolean; issue?: LinearChild | null } };
    const issue = created?.issueCreate?.issue;
    if (!created?.issueCreate?.success || !issue) throw new Error("Linear issueCreate did not return an issue");
    return issue;
  };
  // NOT-1562: keep >= minFree Linear slots free before filing (archiving the
  // oldest eligible Done/Canceled issues), and on USAGE_LIMIT_EXCEEDED run one
  // more archive pass and retry the create exactly once, inside withLinearHeadroom.
  return withLinearHeadroom(doCreate, {
    graphql,
    ...(opts.nowMs != null ? { nowMs: opts.nowMs } : {}),
    ...(opts.headroom ? { config: opts.headroom } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  });
}

export const realOperatorIntake: OperatorIntake = {
  async file(req) {
    const existing = getIssue(req.idempotencyKey);
    if (existing) return { issueId: existing.id };
    const developerAgentId = await resolveChildDeveloperAgentId(req.parent);
    if (req.parent.source === "linear" && req.parent.externalId) {
      const linear = await createLinearChild(req);
      const title = req.kind === "follow_up" ? await assignFollowUpTitle(req, linear) : req.proposal.title;
      return { issueId: createDealerChild(req, { ...linear, title }, developerAgentId).id };
    }
    return { issueId: createDealerChild(req, undefined, developerAgentId).id };
  },
};

let intakeOverride: OperatorIntake | null = null;

export function setOperatorIntakeForTests(intake: OperatorIntake | null): void {
  intakeOverride = intake;
}

export function operatorIntake(): OperatorIntake {
  return intakeOverride ?? realOperatorIntake;
}

/** Exposed so a test fake can create a real Dealer child with the same lineage. */
export { createDealerChild as createOperatorDealerChild };
