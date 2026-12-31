import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Issue } from "@agent-dealer/shared";
import { GH_MERGE_TIMEOUT_MS, resolveAutoMergeCwd } from "./auto-merge.js";
import { developerBranchName } from "./branch-progress.js";

export interface RecoveryRemotePr {
  number: number;
  /** Raw `gh` state: OPEN | MERGED | CLOSED. */
  state: string;
  headRefName: string | null;
  headRefOid: string | null;
  baseRefName?: string;
  isCrossRepository?: boolean;
  mergedAt?: string | null;
  url?: string;
}

/** GitHub reads the reconciliation needs. Throwing means "unknown" — never a guess. */
export interface RecoveryRemote {
  viewPr(issue: Issue, number: number): Promise<RecoveryRemotePr>;
  listBranchPrs(issue: Issue, branch: string): Promise<RecoveryRemotePr[]>;
}

const runGh = promisify(execFile);

function ghCwd(issue: Issue): string {
  const resolved = resolveAutoMergeCwd(issue.repo);
  if (!resolved.ok) throw new Error(resolved.reason);
  return resolved.cwd;
}

const PR_FIELDS = "number,state,headRefName,headRefOid,baseRefName,isCrossRepository,mergedAt,url";

const realRecoveryRemote: RecoveryRemote = {
  async viewPr(issue, number) {
    const { stdout } = await runGh("gh", ["pr", "view", String(number), "--json", PR_FIELDS], {
      cwd: ghCwd(issue),
      encoding: "utf8",
      timeout: GH_MERGE_TIMEOUT_MS,
    });
    return JSON.parse(stdout) as RecoveryRemotePr;
  },
  async listBranchPrs(issue, branch) {
    const { stdout } = await runGh(
      "gh",
      ["pr", "list", "--head", branch, "--state", "all", "--json", PR_FIELDS],
      { cwd: ghCwd(issue), encoding: "utf8", timeout: GH_MERGE_TIMEOUT_MS }
    );
    return JSON.parse(stdout) as RecoveryRemotePr[];
  },
};

let recoveryRemote: RecoveryRemote = realRecoveryRemote;

/** Test hook — inject a fake GitHub so tests never shell out to `gh`. */
export function setRecoveryRemoteForTests(fake: RecoveryRemote | null): void {
  recoveryRemote = fake ?? realRecoveryRemote;
}

type RemoteRead = { kind: "pr"; pr: RecoveryRemotePr } | { kind: "none" } | { kind: "unknown"; reason: string };

/**
 * What GitHub says about the issue's PR. With a persisted PR number it reads that PR;
 * without one (a branch pushed before the PR was persisted) it lists PRs for the issue's
 * own branch — more than one is ambiguous, surfaced by the caller.
 */
export async function readRemote(issue: Issue): Promise<RemoteRead | { kind: "ambiguous"; prs: RecoveryRemotePr[] }> {
  try {
    if (issue.prNumber != null) {
      return { kind: "pr", pr: await recoveryRemote.viewPr(issue, issue.prNumber) };
    }
    const prs = await recoveryRemote.listBranchPrs(issue, developerBranchName(issue));
    if (prs.length === 0) return { kind: "none" };
    if (prs.length > 1) return { kind: "ambiguous", prs };
    return { kind: "pr", pr: prs[0] };
  } catch (err) {
    return { kind: "unknown", reason: err instanceof Error ? err.message : String(err) };
  }
}
