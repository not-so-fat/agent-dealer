// packages/server/src/coordinator/operator-intake.ts
//
// NOT-961: files one operator-round follow-up (or a spec-exception replacement) as a
// linked, actionable Dealer issue. A Linear-sourced parent is product work, so its
// child goes through Linear first (a sub-issue of the parent ticket) and is then
// imported as a Linear-backed Dealer issue; any other parent gets a Dealer-native
// child. Lineage (repo, base branch, agents, parent link) always comes from the parent.
// Children are created as drafts outside the admission queue — a follow-up never
// blocks or holds the parent.
import type { Issue, OperatorFollowUpProposal } from "@agent-dealer/shared";
import { createIssue, getIssue } from "../repository/issues.js";
import { linearGraphqlRequest } from "../adapters/linear-graphql.js";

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

/** Dealer-native child (draft — never enqueued). Idempotent: its id is the request's key. */
function createDealerChild(
  req: OperatorIntakeRequest,
  linear?: { id: string; identifier: string; url: string }
): Issue {
  const existing = getIssue(req.idempotencyKey);
  if (existing) return existing;
  const p = req.parent;
  if (!p.developerAgentId || !p.reviewerAgentId) {
    throw new Error("parent issue has no developer/reviewer agent to inherit");
  }
  return createIssue({
    title: req.proposal.title,
    description: childDescription(req),
    acceptanceCriteria: childAcceptanceCriteria(req),
    repo: p.repo,
    baseBranch: p.baseBranch,
    developerAgentId: p.developerAgentId,
    reviewerAgentId: p.reviewerAgentId,
    maxReviewRounds: p.maxReviewRounds,
    maxInfraAttempts: p.maxInfraAttempts,
    autoMerge: p.autoMerge,
    source: linear ? "linear" : "agent",
    ...(linear ? { externalId: linear.id, externalLabel: linear.identifier, externalUrl: linear.url } : {}),
  }, { id: req.idempotencyKey });
}

type LinearChild = { id: string; identifier: string; url: string };

/** The Linear issue created by an earlier attempt with this key (null when none exists yet). */
async function findLinearChild(id: string): Promise<LinearChild | null> {
  try {
    const data = (await linearGraphqlRequest({
      operation: "operatorFollowUpLookup",
      query: `query Existing($id: String!) { issue(id: $id) { id identifier url } }`,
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

async function createLinearChild(req: OperatorIntakeRequest): Promise<LinearChild> {
  // Replay after a crash between issueCreate and the Dealer child: reuse, never re-create.
  const prior = await findLinearChild(req.idempotencyKey);
  if (prior) return prior;
  const parentRef = req.parent.externalId!;
  const parentData = (await linearGraphqlRequest({
    operation: "operatorFollowUpParent",
    query: `query Parent($id: String!) { issue(id: $id) { id team { id } } }`,
    variables: { id: parentRef },
    timeoutMs: 15_000,
  })) as { issue?: { id: string; team?: { id: string } | null } | null };
  const parent = parentData?.issue;
  if (!parent?.team?.id) throw new Error(`Linear parent ${parentRef} not found`);
  const created = (await linearGraphqlRequest({
    operation: "operatorFollowUpCreate",
    query: `mutation Create($input: IssueCreateInput!) {
      issueCreate(input: $input) { success issue { id identifier url } }
    }`,
    variables: {
      input: {
        // Client-chosen id = the persisted idempotency key (Linear accepts a UUID v4 here).
        id: req.idempotencyKey,
        teamId: parent.team.id,
        parentId: parent.id,
        title: req.proposal.title,
        description: `${childDescription(req)}\n\nAcceptance criteria:\n${childAcceptanceCriteria(req)}`,
      },
    },
    timeoutMs: 15_000,
  })) as { issueCreate?: { success: boolean; issue?: { id: string; identifier: string; url: string } | null } };
  const issue = created?.issueCreate?.issue;
  if (!created?.issueCreate?.success || !issue) throw new Error("Linear issueCreate did not return an issue");
  return issue;
}

export const realOperatorIntake: OperatorIntake = {
  async file(req) {
    const existing = getIssue(req.idempotencyKey);
    if (existing) return { issueId: existing.id };
    if (req.parent.source === "linear" && req.parent.externalId) {
      const linear = await createLinearChild(req);
      return { issueId: createDealerChild(req, linear).id };
    }
    return { issueId: createDealerChild(req).id };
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
