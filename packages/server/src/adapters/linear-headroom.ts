// packages/server/src/adapters/linear-headroom.ts
//
// NOT-1562: before Dealer files a Linear issue (the operator follow-up path in
// operator-intake.ts), keep at least `minFree` slots free under the workspace's
// unarchived-issue cap by archiving the oldest completed/canceled issues that
// closed more than `minAgeDays` ago. If Linear still answers
// USAGE_LIMIT_EXCEEDED, the caller runs one more archive pass and retries the
// create exactly once (see withLinearHeadroom).
//
// Safety invariants:
// - Only state types `completed`/`canceled` are ever archived — never open
//   issues (backlog, unstarted, started, triage) under any condition.
// - A candidate with an unarchived child is skipped (archiving a parent would
//   archive its children with it).
// - Each candidate is re-read just before archiving and skipped if its state
//   changed in the meantime.
// - The API key is never logged; each pass emits one journal line with the
//   unarchived count before/after and the archived identifiers.

import { linearGraphqlRequest, type LinearGraphqlRequestOpts } from "./linear-graphql.js";

export type LinearGraphqlFn = (opts: LinearGraphqlRequestOpts) => Promise<unknown>;

export interface LinearHeadroomConfig {
  /** Per-workspace unarchived-issue cap on the Free plan. */
  cap: number;
  /** Slots to keep free below the cap before filing. */
  minFree: number;
  /** Minimum age (days) of completedAt/canceledAt for an archive candidate. */
  minAgeDays: number;
}

export const DEFAULT_LINEAR_HEADROOM_CONFIG: LinearHeadroomConfig = {
  cap: 250,
  minFree: 20,
  minAgeDays: 3,
};

function envInt(raw: string | undefined, fallback: number, min: number): number {
  if (raw == null || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

/** Config from AGENT_DEALER_LINEAR_{ISSUE_CAP,MIN_FREE,ARCHIVE_MIN_AGE_DAYS} (defaults 250/20/3). */
export function linearHeadroomConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): LinearHeadroomConfig {
  return {
    cap: envInt(env.AGENT_DEALER_LINEAR_ISSUE_CAP, DEFAULT_LINEAR_HEADROOM_CONFIG.cap, 1),
    minFree: envInt(env.AGENT_DEALER_LINEAR_MIN_FREE, DEFAULT_LINEAR_HEADROOM_CONFIG.minFree, 0),
    minAgeDays: envInt(
      env.AGENT_DEALER_LINEAR_ARCHIVE_MIN_AGE_DAYS,
      DEFAULT_LINEAR_HEADROOM_CONFIG.minAgeDays,
      0
    ),
  };
}

export interface HeadroomIssueNode {
  id: string;
  identifier: string;
  archivedAt?: string | null;
  completedAt?: string | null;
  canceledAt?: string | null;
  state?: { name?: string; type?: string } | null;
  children?: { nodes?: Array<{ id: string; archivedAt?: string | null }> } | null;
}

/** True when a Linear GraphQL failure is the Free-plan usage limit, however it surfaced. */
export function isUsageLimitExceededError(err: unknown): boolean {
  const texts: string[] = [];
  if (err instanceof Error) texts.push(err.message);
  else if (err != null) texts.push(String(err));
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    if (typeof e.bodySnippet === "string") texts.push(e.bodySnippet);
    if (typeof e.code === "string") texts.push(e.code);
    const ext = e.extensions;
    if (ext && typeof ext === "object" && typeof (ext as Record<string, unknown>).code === "string") {
      texts.push((ext as Record<string, unknown>).code as string);
    }
    try {
      const json = JSON.stringify(err);
      // Error objects often stringify to {} — their message is already covered above.
      if (json && json !== "{}") texts.push(json);
    } catch {
      // circular error object: message/bodySnippet checks above still apply
    }
  }
  return texts.some((t) => /USAGE_LIMIT_EXCEEDED/i.test(t));
}

function closedAtMs(node: HeadroomIssueNode): number | null {
  const type = node.state?.type;
  const raw =
    type === "completed"
      ? node.completedAt
      : type === "canceled"
        ? node.canceledAt
        : (node.completedAt ?? node.canceledAt);
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function hasUnarchivedChild(node: HeadroomIssueNode): boolean {
  const children = node.children?.nodes ?? [];
  return children.some((c) => c && !c.archivedAt);
}

/**
 * An archive candidate: completed/canceled, unarchived, closed strictly more
 * than `minAgeDays` ago, and with no unarchived child.
 */
export function isLinearArchiveCandidate(
  node: HeadroomIssueNode,
  nowMs: number,
  minAgeDays: number
): boolean {
  if (!node?.id || node.archivedAt) return false;
  const type = node.state?.type;
  if (type !== "completed" && type !== "canceled") return false;
  const closedMs = closedAtMs(node);
  if (closedMs == null) return false;
  if (!(closedMs < nowMs - minAgeDays * 86_400_000)) return false;
  return !hasUnarchivedChild(node);
}

const HEADROOM_FIELDS = `
  id identifier archivedAt completedAt canceledAt
  state { name type }
  children(first: 50) { nodes { id archivedAt } }
`;

const PAGE_SIZE = 100;

/** Every unarchived issue in the workspace, paginated (the Free cap is per workspace). */
async function listUnarchivedIssues(graphql: LinearGraphqlFn): Promise<HeadroomIssueNode[]> {
  const out: HeadroomIssueNode[] = [];
  let after: string | null = null;
  for (;;) {
    const data = (await graphql({
      operation: "linearHeadroomIssues",
      query: `query HeadroomIssues($first: Int!, $after: String) {
        issues(first: $first, after: $after, includeArchived: false) {
          nodes { ${HEADROOM_FIELDS} }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      variables: { first: PAGE_SIZE, after },
      timeoutMs: 15_000,
    })) as {
      issues?: {
        nodes?: HeadroomIssueNode[];
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
      };
    };
    const nodes = (data?.issues?.nodes ?? []).filter((n) => n && n.id && !n.archivedAt);
    out.push(...nodes);
    const pageInfo = data?.issues?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor || pageInfo.endCursor === after) break;
    after = pageInfo.endCursor;
  }
  return out;
}

async function rereadIssue(graphql: LinearGraphqlFn, id: string): Promise<HeadroomIssueNode | null> {
  const data = (await graphql({
    operation: "linearHeadroomIssue",
    query: `query HeadroomIssue($id: String!) { issue(id: $id) { ${HEADROOM_FIELDS} } }`,
    variables: { id },
    timeoutMs: 15_000,
  })) as { issue?: HeadroomIssueNode | null };
  return data?.issue ?? null;
}

export interface LinearHeadroomPassResult {
  countBefore: number;
  countAfter: number;
  cap: number;
  minFree: number;
  archivedCount: number;
  archivedIdentifiers: string[];
}

export interface EnsureLinearHeadroomOpts {
  graphql?: LinearGraphqlFn;
  nowMs?: number;
  config?: Partial<LinearHeadroomConfig>;
  /** Journal sink for the one line per pass; defaults to console.error. */
  log?: (line: string) => void;
}

/**
 * One archive pass: if fewer than `minFree` slots are free under `cap`, archive
 * candidates oldest-closed first until `minFree` slots are free or candidates
 * run out. Always emits exactly one journal line. Never archives open issues.
 */
export async function ensureLinearHeadroom(
  opts: EnsureLinearHeadroomOpts = {}
): Promise<LinearHeadroomPassResult> {
  const graphql = opts.graphql ?? linearGraphqlRequest;
  const nowMs = opts.nowMs ?? Date.now();
  const config: LinearHeadroomConfig = { ...linearHeadroomConfigFromEnv(), ...opts.config };
  const log = opts.log ?? ((line: string) => console.error(line));

  const issues = await listUnarchivedIssues(graphql);
  const countBefore = issues.length;
  const needed = Math.max(0, config.minFree - (config.cap - countBefore));

  const archivedIdentifiers: string[] = [];
  if (needed > 0) {
    const candidates = issues
      .filter((n) => isLinearArchiveCandidate(n, nowMs, config.minAgeDays))
      .sort((a, b) => (closedAtMs(a) ?? 0) - (closedAtMs(b) ?? 0) || a.identifier.localeCompare(b.identifier));

    for (const candidate of candidates) {
      if (archivedIdentifiers.length >= needed) break;
      // Re-read just before archiving: skip if the state changed (e.g. reopened),
      // it gained an unarchived child, or it was already archived.
      let fresh: HeadroomIssueNode | null;
      try {
        fresh = await rereadIssue(graphql, candidate.id);
      } catch {
        continue;
      }
      if (!fresh || !isLinearArchiveCandidate(fresh, nowMs, config.minAgeDays)) continue;
      try {
        const data = (await graphql({
          operation: "linearHeadroomArchive",
          query: `mutation HeadroomArchive($id: String!) {
            issueArchive(id: $id) { success issue { id identifier } }
          }`,
          variables: { id: fresh.id },
          timeoutMs: 15_000,
        })) as { issueArchive?: { success?: boolean } };
        if (data?.issueArchive?.success === false) continue;
      } catch {
        continue; // one failed archive must not stop the pass (or the create)
      }
      archivedIdentifiers.push(fresh.identifier || candidate.identifier);
    }
  }

  const countAfter = countBefore - archivedIdentifiers.length;
  const result: LinearHeadroomPassResult = {
    countBefore,
    countAfter,
    cap: config.cap,
    minFree: config.minFree,
    archivedCount: archivedIdentifiers.length,
    archivedIdentifiers,
  };
  log(
    `[linear-headroom] countBefore=${countBefore} countAfter=${countAfter} cap=${config.cap} ` +
      `minFree=${config.minFree} archived=${archivedIdentifiers.length} ` +
      `identifiers=${archivedIdentifiers.join(",") || "(none)"}`
  );
  return result;
}

export interface WithLinearHeadroomOpts extends EnsureLinearHeadroomOpts {}

/**
 * Run `create` with a headroom pass before it. On USAGE_LIMIT_EXCEEDED, run one
 * more archive pass and retry the create exactly once; a second usage-limit
 * failure is thrown with the count, cap and total archived in the message (so
 * the caller's escalation reason carries them). Other errors pass through.
 * A headroom pass that itself fails is logged and skipped — the create is
 * always attempted (fail-open), so a broken count query never blocks filing.
 */
export async function withLinearHeadroom<T>(
  create: () => Promise<T>,
  opts: WithLinearHeadroomOpts = {}
): Promise<T> {
  const fallbackCap = { ...linearHeadroomConfigFromEnv(), ...opts.config }.cap;
  const log = opts.log ?? ((line: string) => console.error(line));
  // A failed headroom check (e.g. the count query itself errors) must never
  // block filing: proceed to the create, which surfaces any real failure.
  // The retry pass after USAGE_LIMIT_EXCEEDED gets the same fail-open
  // treatment so the create is still retried exactly once.
  const passOrNull = async (): Promise<LinearHeadroomPassResult | null> => {
    try {
      return await ensureLinearHeadroom(opts);
    } catch {
      log(`[linear-headroom] check failed; proceeding to create anyway`);
      return null;
    }
  };
  let totalArchived = 0;
  let lastCountAfter: number | null = null;
  const first = await passOrNull();
  if (first) {
    totalArchived += first.archivedCount;
    lastCountAfter = first.countAfter;
  }
  try {
    return await create();
  } catch (err) {
    if (!isUsageLimitExceededError(err)) throw err;
  }
  const second = await passOrNull();
  if (second) {
    totalArchived += second.archivedCount;
    lastCountAfter = second.countAfter;
  }
  try {
    return await create();
  } catch (err) {
    if (!isUsageLimitExceededError(err)) throw err;
    const original = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Linear issueCreate failed with USAGE_LIMIT_EXCEEDED after archiving: ` +
        `count=${lastCountAfter ?? "unknown"} cap=${second?.cap ?? fallbackCap} archived=${totalArchived} ` +
        `countBefore=${first?.countBefore ?? "unknown"} (${original})`
    );
  }
}
