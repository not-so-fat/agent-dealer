// packages/server/src/coordinator/reviewer-visual-evidence.test.ts
//
// NOT-384: the UI-affecting classifier (pinned against visual.yml), the pure
// evidence classifier, worktree staging + clean-check exclusion + cleanup, the
// resolve orchestration with a faked fetcher, and the merge-gate reader.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { VisualEvidenceFetcher } from "./reviewer-visual-evidence.js";

process.env.AGENT_DEALER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not384-"));

const { migrate, getDb } = await import("../db/index.js");
const { BUILTIN_AGENT_CLAUDE_ID, BUILTIN_AGENT_CURSOR_ID } = await import("@agent-dealer/shared");
const { createIssue } = await import("../repository/issues.js");
const { createIssueArtifact } = await import("../repository/artifacts.js");
const { listArtifactsForIssueByKind } = await import("../repository/artifacts-for-issue.js");
const { isWorktreeClean, REVIEWER_VISUAL_STAGING_DIR_NAME } = await import(
  "../adapters/git-worktree.js"
);
const {
  VISUAL_WORKFLOW_PATHS,
  VISUAL_ARTIFACT_NAMES,
  VISUAL_EVIDENCE_ARTIFACT_KIND,
  VISUAL_WORKFLOW_ABSENT_REASON,
  isUiAffectingChange,
  classifyVisualEvidence,
  githubVisualEvidenceFetcher,
  resolveReviewerVisualEvidence,
  stageVisualArtifacts,
  cleanupStagedVisualArtifacts,
  readVisualDiffSummary,
  reviewerVisualStagingDir,
  toReviewerVisualEvidenceInput,
  readVisualEvidenceHold,
  visualPairFromNames,
  persistVisualReviewHold,
  repositoryHasWebSurface,
  stageDeveloperVisualQaScreenshots,
  collectStagedVisualInputFiles,
  resolveTackVisualEvidence,
  tackVisualArtifactName,
  toTackVisualPromptInput,
  TACK_VISUAL_STAGING_SUBDIR,
} = await import("./reviewer-visual-evidence.js");

before(() => migrate());
beforeEach(() => {
  getDb().exec(`
    DELETE FROM work_items;
    DELETE FROM human_actions;
    DELETE FROM workflow_events;
    DELETE FROM findings;
    DELETE FROM review_publications;
    DELETE FROM worker_sessions;
    DELETE FROM artifacts;
    DELETE FROM usage_events;
    DELETE FROM workflow_instances;
    DELETE FROM issues;
  `);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeIssue(): string {
  return createIssue({
    title: "UI work",
    description: "d",
    acceptanceCriteria: "It renders",
    repo: "acme/app",
    developerAgentId: BUILTIN_AGENT_CLAUDE_ID,
    reviewerAgentId: BUILTIN_AGENT_CURSOR_ID,
    baseBranch: "main",
    maxReviewRounds: 3,
    maxInfraAttempts: 3,
    source: "manual",
    autoMerge: true,
  }).id;
}

// The classifier answers true for one representative path per pattern in the
// shared path set — each entry proven, not just the set as a whole.
test("NOT-384: classifier returns true for each path in the shared path set", () => {
  const representative: Record<string, string> = {
    "apps/web/**": "apps/web/src/routes/issues.tsx",
    "packages/shared/**": "packages/shared/src/types.ts",
    "ui-screenshots.json": "ui-screenshots.json",
    "scripts/ci-visual/**": "scripts/ci-visual/capture.mts",
    ".github/workflows/visual.yml": ".github/workflows/visual.yml",
  };
  assert.deepEqual(Object.keys(representative).sort(), [...VISUAL_WORKFLOW_PATHS].sort());
  for (const [pattern, file] of Object.entries(representative)) {
    assert.equal(isUiAffectingChange([file]), true, `${pattern} must match ${file}`);
  }
});

test("NOT-384: classifier returns false for docs-only and server-only changes", () => {
  assert.equal(isUiAffectingChange(["docs/guide.md", "README.md", "CHANGELOG.md"]), false);
  assert.equal(
    isUiAffectingChange(["packages/server/src/coordinator/routing.ts", "packages/server/package.json"]),
    false
  );
  assert.equal(isUiAffectingChange([]), false);
  assert.equal(isUiAffectingChange(["", "   "]), false);
});

test("NOT-384: classifier matches directories, ./ prefixes, and mixed lists", () => {
  assert.equal(isUiAffectingChange(["apps/web"]), true);
  assert.equal(isUiAffectingChange(["./packages/shared/src/x.ts"]), true);
  assert.equal(isUiAffectingChange(["docs/a.md", "apps/web/dist/app.js"]), true);
  // Near misses stay non-UI: a differently-named workflow, a nested config.
  assert.equal(isUiAffectingChange([".github/workflows/ci.yml"]), false);
  assert.equal(isUiAffectingChange(["apps/web-ui/x.ts"]), false);
  assert.equal(isUiAffectingChange(["nested/ui-screenshots.json"]), false);
});

// The shared path set equals the `paths` list in visual.yml — both trigger
// blocks, in order. A workflow edit without a classifier edit (or vice versa)
// fails here instead of silently desyncing what CI captures and what Dealer
// treats as UI-affecting.
test("NOT-384: shared path set equals the paths list in visual.yml", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const workflowPath = path.resolve(testDir, "..", "..", "..", "..", ".github", "workflows", "visual.yml");
  const lines = fs.readFileSync(workflowPath, "utf8").split("\n");
  const blocks: string[][] = [];
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i]!.match(/^(\s*)paths:\s*$/);
    if (!header) continue;
    const indent = header[1]!.length;
    const block: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const item = lines[j]!.match(/^\s+-\s*["']([^"']+)["']\s*(?:#.*)?$/);
      if (item && lines[j]!.search(/\S/) > indent) {
        block.push(item[1]!);
        continue;
      }
      if (/^\s*$/.test(lines[j]!)) continue;
      break;
    }
    if (block.length > 0) blocks.push(block);
  }
  assert.equal(blocks.length, 2, `expected pull_request + push paths blocks, found ${blocks.length}`);
  for (const block of blocks) {
    assert.deepEqual(block, [...VISUAL_WORKFLOW_PATHS]);
  }
});

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);

test("NOT-384: evidence classification — available", () => {
  assert.equal(
    classifyVisualEvidence({
      uiAffecting: true,
      headSha: HEAD,
      run: { databaseId: 7, headSha: HEAD, conclusion: "success", status: "completed" },
      artifactNames: ["ui-screenshots", "ui-baseline", "ui-diff"],
    }),
    "available"
  );
  // Extra artifacts and success-adjacent conclusions still count.
  assert.equal(
    classifyVisualEvidence({
      uiAffecting: true,
      headSha: HEAD,
      run: { databaseId: 7, headSha: HEAD, conclusion: "neutral", status: "completed" },
      artifactNames: ["ui-screenshots", "ui-baseline", "ui-diff", "extra"],
    }),
    "available"
  );
});

test("NOT-384: evidence classification — missing", () => {
  const base = { uiAffecting: true, headSha: HEAD } as const;
  // No run at all (the NOT-380 case: Visual did not even run).
  assert.equal(classifyVisualEvidence({ ...base, run: null, artifactNames: [] }), "missing");
  // A run for a different SHA is never available, however green.
  assert.equal(
    classifyVisualEvidence({
      ...base,
      run: { databaseId: 7, headSha: OTHER, conclusion: "success", status: "completed" },
      artifactNames: ["ui-screenshots", "ui-baseline", "ui-diff"],
    }),
    "missing"
  );
  // Successful run but an artifact short.
  assert.equal(
    classifyVisualEvidence({
      ...base,
      run: { databaseId: 7, headSha: HEAD, conclusion: "success", status: "completed" },
      artifactNames: ["ui-screenshots", "ui-baseline"],
    }),
    "missing"
  );
  // Still running: no usable captures yet.
  assert.equal(
    classifyVisualEvidence({
      ...base,
      run: { databaseId: 7, headSha: HEAD, conclusion: null, status: "in_progress" },
      artifactNames: [],
    }),
    "missing"
  );
  // Completed with an unrecognized conclusion: not proven failed, not usable.
  assert.equal(
    classifyVisualEvidence({
      ...base,
      run: { databaseId: 7, headSha: HEAD, conclusion: "stale", status: "completed" },
      artifactNames: ["ui-screenshots", "ui-baseline", "ui-diff"],
    }),
    "missing"
  );
});

test("NOT-384: evidence classification — failed", () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "startup_failure"]) {
    assert.equal(
      classifyVisualEvidence({
        uiAffecting: true,
        headSha: HEAD,
        run: { databaseId: 7, headSha: HEAD, conclusion, status: "completed" },
        artifactNames: ["ui-screenshots", "ui-baseline", "ui-diff"],
      }),
      "failed",
      `conclusion ${conclusion} must read as failed`
    );
  }
});

test("NOT-967: evidence classification — a skipped draft run is missing, even with artifacts", () => {
  // Visual skips drafts by design; the skipped run shares the head SHA but
  // captured nothing, so it can never authorize the merge.
  assert.equal(
    classifyVisualEvidence({
      uiAffecting: true,
      headSha: HEAD,
      run: { databaseId: 7, headSha: HEAD, conclusion: "skipped", status: "completed" },
      artifactNames: ["ui-screenshots", "ui-baseline", "ui-diff"],
    }),
    "missing"
  );
  assert.equal(
    classifyVisualEvidence({
      uiAffecting: true,
      headSha: HEAD,
      run: { databaseId: 7, headSha: HEAD, conclusion: "SKIPPED", status: "completed" },
      artifactNames: [],
    }),
    "missing"
  );
});

test("NOT-384: evidence classification — not_applicable", () => {
  assert.equal(
    classifyVisualEvidence({ uiAffecting: false, headSha: HEAD, run: null, artifactNames: [] }),
    "not_applicable"
  );
  // Non-UI heads stay not_applicable even when a failed run exists.
  assert.equal(
    classifyVisualEvidence({
      uiAffecting: false,
      headSha: HEAD,
      run: { databaseId: 7, headSha: HEAD, conclusion: "failure", status: "completed" },
      artifactNames: [],
    }),
    "not_applicable"
  );
});

test("NOT-384: github fetcher resolves only exact-SHA runs", async () => {
  const fetcher = githubVisualEvidenceFetcher({
    listWorkflowRunsForCommit: async () => [
      { databaseId: 9, headSha: OTHER, conclusion: "success", status: "completed" },
      { databaseId: 8, headSha: HEAD, conclusion: "success", status: "completed" },
    ],
    downloadRunArtifact: async () => {},
  } as never);
  assert.ok(fetcher);
  const run = await fetcher!.findRunForHead({ cwd: "/repo", headSha: HEAD });
  assert.equal(run?.databaseId, 8);
  // Stale-only listing: no run for this head.
  const staleOnly = githubVisualEvidenceFetcher({
    listWorkflowRunsForCommit: async () => [
      { databaseId: 9, headSha: OTHER, conclusion: "success", status: "completed" },
    ],
    downloadRunArtifact: async () => {},
  } as never);
  assert.equal(await staleOnly!.findRunForHead({ cwd: "/repo", headSha: HEAD }), null);
});

test("NOT-967: github fetcher ignores skipped draft runs sharing the head SHA", async () => {
  // Newest-first listing: a skipped draft run for the head sits above the
  // ready-head green run for the same SHA — the green one must win.
  const fetcher = githubVisualEvidenceFetcher({
    listWorkflowRunsForCommit: async () => [
      { databaseId: 11, headSha: HEAD, conclusion: "skipped", status: "completed" },
      { databaseId: 10, headSha: HEAD, conclusion: "success", status: "completed" },
    ],
    downloadRunArtifact: async () => {},
  } as never);
  assert.ok(fetcher);
  assert.equal((await fetcher!.findRunForHead({ cwd: "/repo", headSha: HEAD }))?.databaseId, 10);
  // Only skipped runs for the head: no usable run.
  const skippedOnly = githubVisualEvidenceFetcher({
    listWorkflowRunsForCommit: async () => [
      { databaseId: 11, headSha: HEAD, conclusion: "skipped", status: "completed" },
    ],
    downloadRunArtifact: async () => {},
  } as never);
  assert.equal(await skippedOnly!.findRunForHead({ cwd: "/repo", headSha: HEAD }), null);
});

test("NOT-384: github fetcher is null when the adapter predates the lookup methods", () => {
  assert.equal(githubVisualEvidenceFetcher({} as never), null);
  assert.equal(
    githubVisualEvidenceFetcher({ listWorkflowRunsForCommit: async () => [] } as never),
    null
  );
});

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not384-wt-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

const SUMMARY = "## UI diff (base vs head, report-only)\n\nhead: `aaa`\n\nbase: `bbb`\n";

function writeFixtureStore(storeDir: string): void {
  for (const name of VISUAL_ARTIFACT_NAMES) {
    const dir = path.join(storeDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "issues-home-1440x900.png"), `fake-png-${name}`);
    fs.writeFileSync(path.join(dir, "issues-home-390x800.png"), `fake-png-${name}`);
  }
  fs.writeFileSync(path.join(storeDir, "ui-diff", "SUMMARY.md"), SUMMARY);
}

test("NOT-384: staged artifacts land under the reviewer worktree, stay clean, and clean up", async () => {
  const worktree = initRepo();
  try {
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not384-store-"));
    writeFixtureStore(storeDir);
    const staged = stageVisualArtifacts({ worktreePath: worktree, storeDir });
    try {
      assert.equal(staged.stagedDir, reviewerVisualStagingDir(worktree));
      assert.ok(staged.stagedDir.startsWith(worktree + path.sep));
      assert.ok(staged.screenshotsDir.startsWith(staged.stagedDir + path.sep));
      assert.ok(staged.baselineDir.startsWith(staged.stagedDir + path.sep));
      assert.ok(staged.diffDir.startsWith(staged.stagedDir + path.sep));
      assert.equal(
        fs.readFileSync(path.join(staged.screenshotsDir, "issues-home-1440x900.png"), "utf8"),
        "fake-png-ui-screenshots"
      );
      assert.equal(staged.summaryPath, path.join(staged.diffDir, "SUMMARY.md"));
      // Read-only copy: no write bit on staged files.
      for (const name of VISUAL_ARTIFACT_NAMES) {
        const mode = fs.statSync(path.join(staged.stagedDir, name, "issues-home-1440x900.png")).mode;
        assert.equal(mode & 0o222, 0, `${name} capture must be read-only`);
      }
      // The worktree still reports clean with staged evidence present.
      assert.equal(await isWorktreeClean(worktree), true);
      // Controls: the exclusion is narrow — other untracked files and real
      // modifications still read as dirty.
      fs.writeFileSync(path.join(worktree, "scratch.txt"), "x\n");
      assert.equal(await isWorktreeClean(worktree), false);
      fs.rmSync(path.join(worktree, "scratch.txt"));
      fs.writeFileSync(path.join(worktree, "README.md"), "changed\n");
      assert.equal(await isWorktreeClean(worktree), false);
      git(worktree, "checkout", "--", "README.md");
      assert.equal(await isWorktreeClean(worktree), true);
    } finally {
      cleanupStagedVisualArtifacts(worktree);
    }
    assert.equal(fs.existsSync(path.join(worktree, REVIEWER_VISUAL_STAGING_DIR_NAME)), false);
    assert.equal(await isWorktreeClean(worktree), true);
    // Cleanup is idempotent.
    cleanupStagedVisualArtifacts(worktree);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test("NOT-384: diff summary reads bounded, and null when absent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not384-summary-"));
  try {
    assert.equal(readVisualDiffSummary(dir), null);
    fs.writeFileSync(path.join(dir, "SUMMARY.md"), SUMMARY);
    assert.equal(readVisualDiffSummary(dir), SUMMARY.trim());
    assert.equal(readVisualDiffSummary(dir, 10)?.length, 10 + "\n… (truncated, full file in the staged ui-diff directory)".length);
    assert.match(readVisualDiffSummary(dir, 10)!, /truncated/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fixtureFetcher(opts: {
  run?: { databaseId: number; headSha: string; conclusion: string | null; status: string | null } | null;
  failDownload?: string[];
  failLookup?: boolean;
  /** NOT-538: fail the lookup with this exact error message. */
  failLookupError?: string;
}): VisualEvidenceFetcher & { calls: { downloads: string[] } } {
  const calls = { downloads: [] as string[] };
  return {
    calls,
    async findRunForHead() {
      if (opts.failLookupError !== undefined) throw new Error(opts.failLookupError);
      if (opts.failLookup) throw new Error("gh exploded");
      return opts.run === undefined
        ? { databaseId: 42, headSha: HEAD, conclusion: "success", status: "completed" }
        : opts.run;
    },
    async downloadArtifact({ name, destDir }) {
      calls.downloads.push(name);
      if (opts.failDownload?.includes(name)) throw new Error(`no such artifact ${name}`);
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, "issues-home-1440x900.png"), `fake-png-${name}`);
      fs.writeFileSync(path.join(destDir, "issues-home-390x800.png"), `fake-png-${name}`);
      // NOT-1087 repair round 3: required reviews need the exactly-375px
      // shot too — the legacy 1440+390 pair alone now downgrades to missing.
      fs.writeFileSync(path.join(destDir, "issues-home-375x812.png"), `fake-png-${name}`);
      if (name === "ui-diff") fs.writeFileSync(path.join(destDir, "SUMMARY.md"), SUMMARY);
    },
  };
}

test("NOT-384: resolve records not_applicable for non-UI heads without touching GitHub", async () => {
  const issueId = makeIssue();
  const worktree = initRepo();
  try {
    const fetcher = fixtureFetcher({});
    const resolved = await resolveReviewerVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["packages/server/src/x.ts"],
      github: {} as never,
      fetcher,
    });
    assert.equal(resolved.state, "not_applicable");
    assert.equal(resolved.uiAffecting, false);
    assert.equal(resolved.staged, null);
    assert.deepEqual(fetcher.calls.downloads, []);
    assert.equal(toReviewerVisualEvidenceInput(resolved), undefined);
    const rows = listArtifactsForIssueByKind(issueId, VISUAL_EVIDENCE_ARTIFACT_KIND);
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0]!.contentJson!).state, "not_applicable");
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test("NOT-384: resolve stages available evidence and records the run", async () => {
  const issueId = makeIssue();
  const worktree = initRepo();
  try {
    const resolved = await resolveReviewerVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["apps/web/src/app.tsx"],
      github: {} as never,
      fetcher: fixtureFetcher({}),
    });
    assert.equal(resolved.state, "available");
    assert.equal(resolved.runId, 42);
    assert.deepEqual(resolved.artifactNames, ["ui-screenshots", "ui-baseline", "ui-diff"]);
    assert.ok(resolved.staged);
    assert.ok(resolved.staged!.stagedDir.startsWith(worktree + path.sep));
    assert.equal(resolved.summary, SUMMARY.trim());
    assert.equal(resolved.files!["ui-diff"].total, 4);
    assert.equal(await isWorktreeClean(worktree), true);
    const input = toReviewerVisualEvidenceInput(resolved)!;
    assert.equal(input.state, "available");
    assert.equal(input.staged, resolved.staged);
    const rows = listArtifactsForIssueByKind(issueId, VISUAL_EVIDENCE_ARTIFACT_KIND);
    assert.equal(rows.length, 1);
    const content = JSON.parse(rows[0]!.contentJson!);
    assert.equal(content.state, "available");
    assert.equal(content.headSha, HEAD);
    assert.ok(rows[0]!.blobPath, "Dealer storage path is recorded");
    assert.ok(fs.existsSync(path.join(rows[0]!.blobPath!, "ui-diff", "SUMMARY.md")));
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test("NOT-384: resolve maps every failure to missing or failed, never throws", async () => {
  const worktree = initRepo();
  try {
    // No run for the head.
    const noRun = await resolveReviewerVisualEvidence({
      issueId: makeIssue(),
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["apps/web/src/app.tsx"],
      github: {} as never,
      fetcher: fixtureFetcher({ run: null }),
    });
    assert.equal(noRun.state, "missing");
    assert.equal(noRun.staged, null);
    assert.match(noRun.reason!, /no Visual workflow run/);
    // Failed run: no downloads attempted, nothing staged.
    const failing = fixtureFetcher({
      run: { databaseId: 43, headSha: HEAD, conclusion: "failure", status: "completed" },
    });
    const failed = await resolveReviewerVisualEvidence({
      issueId: makeIssue(),
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["apps/web/src/app.tsx"],
      github: {} as never,
      fetcher: failing,
    });
    assert.equal(failed.state, "failed");
    assert.equal(failed.runId, 43);
    assert.deepEqual(failing.calls.downloads, []);
    assert.match(failed.reason!, /concluded failure/);
    // Partial artifacts: missing, naming the absent one.
    const partial = await resolveReviewerVisualEvidence({
      issueId: makeIssue(),
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["apps/web/src/app.tsx"],
      github: {} as never,
      fetcher: fixtureFetcher({ failDownload: ["ui-diff"] }),
    });
    assert.equal(partial.state, "missing");
    assert.match(partial.reason!, /ui-diff/);
    // Lookup error and unavailable lookup both degrade to missing.
    const lookupError = await resolveReviewerVisualEvidence({
      issueId: makeIssue(),
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["apps/web/src/app.tsx"],
      github: {} as never,
      fetcher: fixtureFetcher({ failLookup: true }),
    });
    assert.equal(lookupError.state, "missing");
    assert.match(lookupError.reason!, /lookup failed/);
    const unavailable = await resolveReviewerVisualEvidence({
      issueId: makeIssue(),
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["apps/web/src/app.tsx"],
      github: {} as never,
    });
    assert.equal(unavailable.state, "missing");
    assert.match(unavailable.reason!, /unavailable/);
    // Unknown changed files fail closed: UI-affecting + missing.
    const unknown = await resolveReviewerVisualEvidence({
      issueId: makeIssue(),
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: null,
      github: {} as never,
      fetcher: fixtureFetcher({}),
    });
    assert.equal(unknown.uiAffecting, true);
    assert.equal(unknown.state, "missing");
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test("NOT-967: resolve treats a completed-skipped run as missing with an actionable reason", async () => {
  const worktree = initRepo();
  try {
    const skipped = await resolveReviewerVisualEvidence({
      issueId: makeIssue(),
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["apps/web/src/app.tsx"],
      github: {} as never,
      fetcher: fixtureFetcher({
        run: { databaseId: 44, headSha: HEAD, conclusion: "skipped", status: "completed" },
      }),
    });
    assert.equal(skipped.state, "missing");
    assert.equal(skipped.runId, 44);
    assert.equal(skipped.staged, null);
    assert.match(skipped.reason!, /44/);
    assert.match(skipped.reason!, /skipped/);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test("NOT-384: gate reader holds only UI heads with missing/failed evidence at this head", () => {
  const issueId = makeIssue();
  assert.equal(readVisualEvidenceHold(issueId, HEAD), null);
  createIssueArtifact({
    issueId,
    kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
    content: { headSha: HEAD, uiAffecting: true, state: "missing", reason: "no run", runId: null, artifactNames: ["ui-screenshots"] },
    author: "system",
  });
  const hold = readVisualEvidenceHold(issueId, HEAD)!;
  assert.equal(hold.state, "missing");
  assert.equal(hold.headSha, HEAD);
  assert.deepEqual(hold.missingArtifacts, ["ui-baseline", "ui-diff"]);
  assert.equal(readVisualEvidenceHold(issueId, OTHER), null);
  // A newer available record for a new head releases the old hold.
  createIssueArtifact({
    issueId,
    kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
    content: { headSha: OTHER, uiAffecting: true, state: "available", runId: 1, artifactNames: [...VISUAL_ARTIFACT_NAMES] },
    author: "system",
  });
  assert.equal(readVisualEvidenceHold(issueId, OTHER), null);
  // Failed names every artifact as unusable.
  const failedIssue = makeIssue();
  createIssueArtifact({
    issueId: failedIssue,
    kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
    content: { headSha: HEAD, uiAffecting: true, state: "failed", reason: "boom", runId: 9, artifactNames: [] },
    author: "system",
  });
  assert.deepEqual(readVisualEvidenceHold(failedIssue, HEAD)!.missingArtifacts, [...VISUAL_ARTIFACT_NAMES]);
  // Unreadable and non-UI records never hold.
  const weirdIssue = makeIssue();
  createIssueArtifact({ issueId: weirdIssue, kind: VISUAL_EVIDENCE_ARTIFACT_KIND, author: "system" });
  assert.equal(readVisualEvidenceHold(weirdIssue, HEAD), null);
  const nonUiIssue = makeIssue();
  createIssueArtifact({
    issueId: nonUiIssue,
    kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
    content: { headSha: HEAD, uiAffecting: false, state: "missing" },
    author: "system",
  });
  assert.equal(readVisualEvidenceHold(nonUiIssue, HEAD), null);
});

// NOT-538: a repository whose default branch has no visual.yml has nothing to
// capture — the lookup's "workflow not found" 404 resolves to not_applicable
// (the head still matches the UI paths) instead of holding the PR.
test("NOT-538: workflow-not-found 404 records not_applicable, never missing", async () => {
  const issueId = makeIssue();
  const worktree = initRepo();
  try {
    const resolved = await resolveReviewerVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["packages/shared/src/types.ts"],
      github: {} as never,
      fetcher: fixtureFetcher({
        failLookupError:
          "gh run list failed: HTTP 404: workflow visual.yml not found on the default branch",
      }),
    });
    assert.equal(resolved.state, "not_applicable");
    assert.equal(resolved.uiAffecting, true);
    assert.equal(resolved.runId, null);
    assert.equal(resolved.staged, null);
    assert.equal(resolved.reason, VISUAL_WORKFLOW_ABSENT_REASON);
    assert.match(resolved.reason!, /repository has no Visual workflow/);
    assert.equal(toReviewerVisualEvidenceInput(resolved), undefined);
    const rows = listArtifactsForIssueByKind(issueId, VISUAL_EVIDENCE_ARTIFACT_KIND);
    assert.equal(rows.length, 1);
    const content = JSON.parse(rows[0]!.contentJson!);
    assert.equal(content.state, "not_applicable");
    assert.equal(content.uiAffecting, true);
    // The recorded workflow-absent record releases the merge gate.
    assert.equal(readVisualEvidenceHold(issueId, HEAD), null);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

// NOT-538: every other lookup failure still fails closed to missing with the
// existing reason — only the workflow-not-found 404 skips the gate.
test("NOT-538: auth, network, 5xx, and rate-limit lookup failures still record missing", async () => {
  const worktree = initRepo();
  try {
    const failures: Record<string, string> = {
      auth: "gh run list failed: HTTP 401: Bad credentials",
      network: "gh run list failed: Could not resolve host: api.github.com",
      server: "gh run list failed: HTTP 502: Bad Gateway",
      rateLimit: "gh run list failed: HTTP 403: API rate limit exceeded for user ID 123",
    };
    for (const [kind, message] of Object.entries(failures)) {
      const resolved = await resolveReviewerVisualEvidence({
        issueId: makeIssue(),
        worktreePath: worktree,
        baseSha: "c".repeat(40),
        headSha: HEAD,
        changedFiles: ["packages/shared/src/types.ts"],
        github: {} as never,
        fetcher: fixtureFetcher({ failLookupError: message }),
      });
      assert.equal(resolved.state, "missing", `${kind} failure must stay missing`);
      assert.equal(resolved.uiAffecting, true);
      assert.match(
        resolved.reason!,
        /^Visual run lookup failed: /,
        `${kind} failure keeps the lookup-failed reason`
      );
    }
    // Near-miss 404s that do not name the missing workflow also stay missing.
    for (const message of [
      "gh run list failed: HTTP 404: Not Found",
      "gh run list failed: HTTP 404: repository not found",
    ]) {
      const resolved = await resolveReviewerVisualEvidence({
        issueId: makeIssue(),
        worktreePath: worktree,
        baseSha: "c".repeat(40),
        headSha: HEAD,
        changedFiles: ["packages/shared/src/types.ts"],
        github: {} as never,
        fetcher: fixtureFetcher({ failLookupError: message }),
      });
      assert.equal(resolved.state, "missing", `${message} must stay missing`);
    }
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

// NOT-538: the gate reader releases a UI-affecting head whose record is
// not_applicable because the repository has no Visual workflow, and still
// holds missing and failed.
test("NOT-538: gate reader releases workflow-absent not_applicable, holds missing and failed", () => {
  const absentIssue = makeIssue();
  createIssueArtifact({
    issueId: absentIssue,
    kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
    content: {
      headSha: HEAD,
      uiAffecting: true,
      state: "not_applicable",
      reason: VISUAL_WORKFLOW_ABSENT_REASON,
      runId: null,
      artifactNames: [],
    },
    author: "system",
  });
  assert.equal(readVisualEvidenceHold(absentIssue, HEAD), null);
  const missingIssue = makeIssue();
  createIssueArtifact({
    issueId: missingIssue,
    kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
    content: {
      headSha: HEAD,
      uiAffecting: true,
      state: "missing",
      reason: "Visual run lookup failed: HTTP 502: Bad Gateway",
      runId: null,
      artifactNames: [],
    },
    author: "system",
  });
  assert.equal(readVisualEvidenceHold(missingIssue, HEAD)!.state, "missing");
  const failedIssue = makeIssue();
  createIssueArtifact({
    issueId: failedIssue,
    kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
    content: { headSha: HEAD, uiAffecting: true, state: "failed", reason: "boom", runId: 9, artifactNames: [] },
    author: "system",
  });
  assert.equal(readVisualEvidenceHold(failedIssue, HEAD)!.state, "failed");
});

// NOT-1404: a head that touches no UI files is never held for visual
// evidence — even when the acceptance criteria mention screenshots (the
// NOT-1087 criteria-only trigger) and even in a repository that does have a
// Visual workflow. The gate needs BOTH UI files changed and a Visual
// workflow; the criteria mention alone satisfies neither.
test("NOT-1404: criteria-only screenshots mention with no UI files records not_applicable and never holds", async () => {
  const issueId = makeIssue();
  const worktree = initRepo();
  try {
    const resolved = await resolveReviewerVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["packages/server/src/api.ts"],
      acceptanceCriteria: "Attach SCREENSHOTS of the result at desktop and mobile widths.",
      github: {} as never,
      fetcher: fixtureFetcher({ run: null }),
    });
    assert.equal(resolved.state, "not_applicable");
    assert.equal(resolved.uiAffecting, false);
    assert.equal(resolved.visualReviewRequired, false);
    assert.equal(readVisualEvidenceHold(issueId, HEAD), null);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

// NOT-1404: a repository with no Visual workflow (lookup 404) resolves to
// `not_applicable` and never holds — even when the NOT-1087 requirement
// marks the review required (entry-file change in a repo reported as having
// a web surface, as on agent-runner #68). The merge-gate reader agrees,
// including for records written before this fix (`missing` with the
// workflow-absent reason and `visualReviewRequired: true`).
test("NOT-1404: workflow-not-found 404 resolves not_applicable and releases the gate even when required", async () => {
  const issueId = makeIssue();
  const worktree = initRepo();
  try {
    const resolved = await resolveReviewerVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["src/index.js", "src/retry.js"],
      acceptanceCriteria: "Runner retries on 429; attach screenshots if the UI changes.",
      repoHasWebSurface: true,
      github: {} as never,
      fetcher: fixtureFetcher({
        failLookupError:
          "gh run list failed: HTTP 404: workflow visual.yml not found on the default branch",
      }),
    });
    assert.equal(resolved.state, "not_applicable");
    assert.equal(resolved.reason, VISUAL_WORKFLOW_ABSENT_REASON);
    assert.equal(resolved.visualReviewRequired, false);
    assert.equal(toReviewerVisualEvidenceInput(resolved), undefined);
    const content = JSON.parse(listArtifactsForIssueByKind(issueId, VISUAL_EVIDENCE_ARTIFACT_KIND)[0]!.contentJson!);
    assert.equal(content.state, "not_applicable");
    assert.equal(content.visualReviewRequired, false);
    assert.equal(readVisualEvidenceHold(issueId, HEAD), null);
    // A pre-fix record for the same shape (required, pair unavailable,
    // workflow-absent reason) must also release the gate.
    const legacyIssue = makeIssue();
    createIssueArtifact({
      issueId: legacyIssue,
      kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
      content: {
        headSha: HEAD,
        uiAffecting: true,
        state: "missing",
        reason: `${VISUAL_WORKFLOW_ABSENT_REASON}; required desktop/375 pair unavailable — no current-head screenshots to judge`,
        runId: null,
        artifactNames: [],
        visualReviewRequired: true,
        hasDesktopScreenshot: false,
        has375Screenshot: false,
      },
      author: "system",
    });
    assert.equal(readVisualEvidenceHold(legacyIssue, HEAD), null);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

// NOT-1087 repair round 3: a front-end script path outside the Visual
// workflow paths (`assets/js/…`) is likewise required and holds.
test("NOT-1087: assets/js change records missing and holds when no pair is available", async () => {
  const issueId = makeIssue();
  const worktree = initRepo();
  try {
    const resolved = await resolveReviewerVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["assets/js/app.js"],
      github: {} as never,
      fetcher: fixtureFetcher({ run: null }),
    });
    assert.equal(resolved.state, "missing");
    assert.equal(resolved.visualReviewRequired, true);
    assert.ok(readVisualEvidenceHold(issueId, HEAD));
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

// Visual false positive (agent-runner PRs 12/14): a change whose only
// classifier match is a conventional entry file (`src/index.js`) requires the
// desktop/375 pair only when the repository has a web surface. A backend-only
// repository — positively inspected: no file in it is front-end on its own,
// no Visual workflow path, no framework config/dependency — records
// `not_applicable` and never holds; any web signal (including an unlisted
// framework's `public/app.html` / `web/index.html`) keeps the hold.
test("entry-only change: backend-only repo is not_applicable, web repo still holds for desktop/375", async () => {
  const resolveEntryChange = async (
    worktree: string,
    fetcher: VisualEvidenceFetcher,
    extra: { repoHasWebSurface?: boolean } = {}
  ) => {
    const issueId = makeIssue();
    const resolved = await resolveReviewerVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["src/index.js", "src/retry.js", "package.json"],
      acceptanceCriteria: "Runner retries on 429.",
      github: {} as never,
      fetcher,
      ...extra,
    });
    return { issueId, resolved };
  };
  const backendOnly = (dir: string) => {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "test"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "index.js"), "export {};\n");
    fs.writeFileSync(path.join(dir, "src", "retry.js"), "export {};\n");
    fs.writeFileSync(path.join(dir, "test", "retry.test.js"), "\n");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "runner", dependencies: { commander: "^12.0.0" }, devDependencies: { typescript: "^5" } })
    );
    // Ignored build output never counts as a web surface.
    fs.writeFileSync(path.join(dir, ".gitignore"), "coverage/\n");
    fs.mkdirSync(path.join(dir, "coverage"), { recursive: true });
    fs.writeFileSync(path.join(dir, "coverage", "index.html"), "<html></html>\n");
  };

  // Backend-only repository: both the no-run lookup and the Visual-workflow
  // 404 lookup resolve not_applicable with no desktop/375 requirement.
  {
    const worktree = initRepo();
    try {
      backendOnly(worktree);
      assert.equal(repositoryHasWebSurface(worktree), false);
      for (const fetcher of [
        fixtureFetcher({ run: null }),
        fixtureFetcher({ failLookupError: "gh run list failed: HTTP 404: workflow visual.yml not found on the default branch" }),
      ]) {
        const { issueId, resolved } = await resolveEntryChange(worktree, fetcher);
        assert.equal(resolved.state, "not_applicable");
        assert.equal(resolved.uiAffecting, false);
        assert.equal(resolved.visualReviewRequired, false);
        const content = JSON.parse(listArtifactsForIssueByKind(issueId, VISUAL_EVIDENCE_ARTIFACT_KIND)[0]!.contentJson!);
        assert.equal(content.visualReviewRequired, false);
        assert.equal(readVisualEvidenceHold(issueId, HEAD), null);
      }
      // An explicit web-surface signal from the caller still wins.
      const { resolved } = await resolveEntryChange(worktree, fixtureFetcher({ run: null }), { repoHasWebSurface: true });
      assert.equal(resolved.visualReviewRequired, true);
      assert.equal(resolved.state, "missing");
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  }

  // Web repositories (any one signal beside the same backend files): the
  // entry file still requires the pair, records missing, and holds.
  const write = (rel: string, body = "\n") => (dir: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  };
  for (const webSignal of [
    write("apps/web/package.json", "{}"),
    write(".github/workflows/visual.yml", "name: Visual\n"),
    write("index.html", "<!doctype html>\n"),
    write("public/app.html", "<!doctype html>\n"),
    write("web/index.html", "<!doctype html>\n"),
    write("src/styles/site.css", "body{}\n"),
    write("vite.config.ts", "export default {};\n"),
    write("package.json", JSON.stringify({ dependencies: { "react-dom": "^19" } })),
  ]) {
    const worktree = initRepo();
    try {
      backendOnly(worktree);
      webSignal(worktree);
      assert.equal(repositoryHasWebSurface(worktree), true);
      const { issueId, resolved } = await resolveEntryChange(worktree, fixtureFetcher({ run: null }));
      assert.equal(resolved.state, "missing");
      assert.equal(resolved.visualReviewRequired, true);
      const hold = readVisualEvidenceHold(issueId, HEAD);
      assert.ok(hold, "web-repo entry change must hold for the operator");
      assert.ok(hold!.missingArtifacts.includes("375px-screenshots"));
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  }

  // Fails conservative: an unreadable root or a non-git directory is never
  // treated as backend-only.
  assert.equal(repositoryHasWebSurface(path.join(os.tmpdir(), "dealer-no-such-worktree-xyz")), true);
  const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-not-git-"));
  try {
    assert.equal(repositoryHasWebSurface(plainDir), true);
  } finally {
    fs.rmSync(plainDir, { recursive: true, force: true });
  }
});

function legacy390OnlyFetcher(): VisualEvidenceFetcher {
  return {
    async findRunForHead() {
      return { databaseId: 42, headSha: HEAD, conclusion: "success", status: "completed" };
    },
    async downloadArtifact({ name, destDir }) {
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, "issues-home-1440x900.png"), `fake-png-${name}`);
      fs.writeFileSync(path.join(destDir, "issues-home-390x800.png"), `fake-png-${name}`);
      if (name === "ui-diff") fs.writeFileSync(path.join(destDir, "SUMMARY.md"), SUMMARY);
    },
  };
}

// NOT-1087 repair round 3: the existing apps/web 1440px+390px CI capture set
// is legacy `available` but is NOT the desktop/375 pair — for a required
// review it downgrades to `missing` (partial shots stay staged) and holds.
test("NOT-1087: 1440+390 CI captures downgrade to missing for a required review (390 never counts as 375)", async () => {
  const issueId = makeIssue();
  const worktree = initRepo();
  try {
    const resolved = await resolveReviewerVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["apps/web/src/app.tsx"],
      github: {} as never,
      fetcher: legacy390OnlyFetcher(),
    });
    assert.equal(resolved.state, "missing");
    assert.equal(resolved.hasDesktopScreenshot, true);
    assert.equal(resolved.has375Screenshot, false);
    assert.ok(resolved.staged, "partial captures stay staged for the widths that exist");
    assert.match(resolved.reason!, /375/);
    assert.match(resolved.reason!, /390px shot never counts as 375px/);
    const hold = readVisualEvidenceHold(issueId, HEAD);
    assert.ok(hold, "390-only evidence must hold for the operator");
    assert.deepEqual(hold!.missingArtifacts, ["375px-screenshots"]);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

// NOT-1087 repair round 3: verified developer shots completing the pair
// release the hold even when CI only produced 1440+390.
test("NOT-1087: developer 375px shot completing the pair releases the hold", async () => {
  const issueId = makeIssue();
  const worktree = initRepo();
  try {
    const resolved = await resolveReviewerVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["apps/web/src/app.tsx"],
      github: {} as never,
      fetcher: legacy390OnlyFetcher(),
      additionalScreenshotNames: ["1-mobile-375x812.png"],
    });
    assert.equal(resolved.state, "available");
    assert.equal(resolved.hasDesktopScreenshot, true);
    assert.equal(resolved.has375Screenshot, true);
    assert.equal(readVisualEvidenceHold(issueId, HEAD), null);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

// NOT-1087 repair round 3: width parsing plus the gate reader's pair rules —
// an `available` record without an actual 375px shot still holds, a complete
// pair releases a legacy CI missing, and the post-verdict unjudged hold
// (`visualReviewJudged: false`) holds even with both widths present.
test("NOT-1087: pair parsing and gate reader hold/release rules", () => {
  assert.deepEqual(visualPairFromNames(["a-1440x900.png", "a-390x800.png"]), {
    hasDesktop: true,
    has375: false,
    widths: [390, 1440],
  });
  assert.equal(visualPairFromNames(["0-desktop-1440x900.png", "375x812"]).has375, true);

  const availableNo375 = makeIssue();
  createIssueArtifact({
    issueId: availableNo375,
    kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
    content: {
      headSha: HEAD, uiAffecting: true, state: "available", runId: 1,
      artifactNames: [...VISUAL_ARTIFACT_NAMES], reason: null,
      visualReviewRequired: true, hasDesktopScreenshot: true, has375Screenshot: false,
    },
    author: "system",
  });
  assert.ok(readVisualEvidenceHold(availableNo375, HEAD), "available without 375px must hold");

  const pairReleases = makeIssue();
  createIssueArtifact({
    issueId: pairReleases,
    kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
    content: {
      headSha: HEAD, uiAffecting: true, state: "missing", runId: null,
      artifactNames: [], reason: "no Visual run",
      visualReviewRequired: true, hasDesktopScreenshot: true, has375Screenshot: true,
    },
    author: "system",
  });
  assert.equal(readVisualEvidenceHold(pairReleases, HEAD), null, "complete pair releases legacy missing");

  const unjudged = makeIssue();
  persistVisualReviewHold({
    issueId: unjudged,
    headSha: HEAD,
    baseSha: "c".repeat(40),
    runId: null,
    artifactNames: [],
    hasDesktopScreenshot: true,
    has375Screenshot: true,
    reason: "approved without recorded judgment",
  });
  const hold = readVisualEvidenceHold(unjudged, HEAD);
  assert.ok(hold, "unjudged pair must hold even when both widths exist");
  assert.equal(hold!.state, "missing");
});

// The Visual CI head capture now writes exactly-375px mobile shots
// (`*-375x800.png`, alongside `*-1440x900.png`); those artifact names must
// satisfy the merge gate's desktop/375 pair with no missing artifact.
test("Visual CI 375x800 head captures give a complete desktop/375 pair", () => {
  const pair = visualPairFromNames(["issues-home-1440x900.png", "issues-home-375x800.png"]);
  assert.equal(pair.has375, true);
  assert.equal(pair.hasDesktop, true);
  assert.deepEqual(pair.widths, [375, 1440]);
});

// Self-contained reviewer (NOT-1452) + staged visual evidence (NOT-384/NOT-1087):
// the real reviewer prompt built from evidence staged under a home-dir worktree
// must pass the prompt guard, and the staged files must be collectable as job
// inputFiles that materialize at the repo-relative paths the prompt names.
test("self-contained reviewer prompt names no coordinator home path and staged shots arrive as inputFiles", async () => {
  const { buildReviewerPrompt } = await import("./prompts.js");
  const { assertSelfContainedPrompt } = await import("./runner-spawn.js");
  const { createHash } = await import("node:crypto");
  const issueId = makeIssue();
  const worktree = fs.mkdtempSync(path.join(os.homedir(), "dealer-visual-selfcontained-"));
  const targetCheckout = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-reviewer-checkout-"));
  try {
    const resolved = await resolveReviewerVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["apps/web/src/app.tsx"],
      github: {} as never,
      fetcher: fixtureFetcher({}),
    });
    assert.equal(resolved.state, "available");
    assert.ok(resolved.staged!.stagedDir.startsWith(worktree + path.sep));

    const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-dev-shot-"));
    const blobPath = path.join(blobDir, "1-mobile-375x812.png");
    fs.writeFileSync(blobPath, "fake-dev-375-png");
    const developerVisualScreenshots = stageDeveloperVisualQaScreenshots({
      worktreePath: worktree,
      pinnedHeadSha: HEAD,
      record: {
        kind: "receipt",
        createdAt: "2026-12-15T00:00:00.000Z",
        content: {
          status: "verified",
          headSha: HEAD,
          realApp: "real (no mocks)",
          scenario: "/widgets/new",
          viewports: ["1440x900", "375x812"],
          commands: "npm run dev; capture",
          capability: null,
          note: null,
          recordedAt: "2026-12-15T00:00:00.000Z",
          screenshots: [
            {
              fileName: "1-mobile-375x812.png",
              blobPath,
              sizeBytes: fs.statSync(blobPath).size,
              sha256: createHash("sha256").update(fs.readFileSync(blobPath)).digest("hex"),
            },
          ],
        },
      } as never,
    });
    assert.ok(developerVisualScreenshots);

    const basePromptInput = {
      taskSnapshot: {
        title: "UI widget",
        description: "Build the widget.",
        acceptanceCriteria: "Widget renders at desktop and mobile widths; attach screenshots.",
        repo: "acme/app",
        baseBranch: "main",
      },
      round: 1,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      shortstat: "1 file changed",
      worktreePath: worktree,
      deckId: "11111111-2222-3333-4444-555555555555",
      changedFiles: ["apps/web/src/app.tsx"],
      visualEvidence: toReviewerVisualEvidenceInput(resolved),
      developerVisualScreenshots,
      visualQa: {
        pinnedHeadSha: HEAD,
        record: {
          kind: "receipt" as const,
          createdAt: "2026-12-15T00:00:00.000Z",
          content: {
            status: "verified" as const,
            headSha: HEAD,
            realApp: "real (no mocks)",
            scenario: "/widgets/new",
            viewports: ["1440x900", "375x812"],
            commands: "npm run dev; capture",
            capability: null,
            note: null,
            recordedAt: "2026-12-15T00:00:00.000Z",
            screenshots: [
              {
                fileName: "1-mobile-375x812.png",
                blobPath,
                sizeBytes: fs.statSync(blobPath).size,
                sha256: createHash("sha256").update(fs.readFileSync(blobPath)).digest("hex"),
              },
            ],
          },
        },
      },
    };

    // AC1: the self-contained reviewer prompt passes the NOT-1452 guard.
    const prompt = buildReviewerPrompt({ ...basePromptInput, visualStagedPathsRelative: true });
    assert.doesNotThrow(() =>
      assertSelfContainedPrompt(
        { role: "reviewer", repo: "acme/app", baseSha: HEAD, runtime: "claude_code", prompt },
        { homeDir: os.homedir(), dataDir: path.join(os.homedir(), ".agent-dealer") }
      )
    );
    assert.equal(prompt.includes(worktree), false, "prompt must not name the coordinator worktree");
    for (const rel of [
      ".agent-dealer-visual/ui-screenshots/",
      ".agent-dealer-visual/ui-baseline/",
      ".agent-dealer-visual/ui-diff/",
      ".agent-dealer-visual/ui-diff/SUMMARY.md",
      ".agent-dealer-visual/developer-screenshots/",
    ]) {
      assert.ok(prompt.includes("`" + rel + "`") || prompt.includes("`" + rel), `prompt names ${rel}`);
    }

    // AC3 (coordinator-local): without the relative flag the prompt keeps the
    // absolute staged paths it has always named.
    const localPrompt = buildReviewerPrompt(basePromptInput);
    assert.ok(localPrompt.includes(worktree + path.sep + ".agent-dealer-visual" + path.sep + "ui-screenshots"));

    // AC2: every staged file is collectable as a job inputFile and materializes
    // under the reviewer's own checkout at the paths the prompt names.
    const inputFiles = collectStagedVisualInputFiles({
      worktreePath: worktree,
      staged: resolved.staged,
      developerScreenshots: developerVisualScreenshots,
    });
    const byPath = new Map(inputFiles.map((f) => [f.path, f]));
    for (const rel of [
      ".agent-dealer-visual/ui-screenshots/issues-home-1440x900.png",
      ".agent-dealer-visual/ui-screenshots/issues-home-375x812.png",
      ".agent-dealer-visual/ui-diff/SUMMARY.md",
      ".agent-dealer-visual/developer-screenshots/1-mobile-375x812.png",
    ]) {
      assert.ok(byPath.has(rel), `inputFiles carry ${rel}`);
    }
    for (const f of inputFiles) {
      assert.ok(f.path.startsWith(".agent-dealer-visual/"), `${f.path} is repo-relative`);
      assert.ok(!f.path.includes(worktree), `${f.path} names no coordinator path`);
      const bytes = fs.readFileSync(f.storedPath);
      assert.equal(f.sizeBytes, bytes.byteLength, `${f.path} sizeBytes matches stored bytes`);
      assert.equal(f.sha256, createHash("sha256").update(bytes).digest("hex"), `${f.path} sha256 matches`);
      const dest = path.join(targetCheckout, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(f.storedPath, dest);
    }
    for (const rel of [
      ".agent-dealer-visual/ui-screenshots/issues-home-1440x900.png",
      ".agent-dealer-visual/ui-screenshots/issues-home-375x812.png",
      ".agent-dealer-visual/developer-screenshots/1-mobile-375x812.png",
      ".agent-dealer-visual/ui-diff/SUMMARY.md",
    ]) {
      assert.ok(fs.existsSync(path.join(targetCheckout, rel)), `materialized ${rel} resolves in reviewer checkout`);
    }
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
    fs.rmSync(targetCheckout, { recursive: true, force: true });
  }
});

// NOT-1533: developer captures stage only when their bytes match the pinned
// receipt digest (originals intact), and staged input collection never
// delivers missing or escaping (symlinked-out) files as verified inputs.
test("developer screenshots with a mismatched digest never stage; escaping staged dirs never collect", async () => {
  const { createHash } = await import("node:crypto");
  const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visual-integrity-"));
  const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visual-blobs-"));
  try {
    const goodBytes = "good-dev-png-bytes";
    const badBytes = "tampered-dev-png-bytes";
    const goodBlob = path.join(blobDir, "0-good-1440x900.png");
    const badBlob = path.join(blobDir, "1-bad-375x812.png");
    fs.writeFileSync(goodBlob, goodBytes);
    fs.writeFileSync(badBlob, badBytes);
    const record: any = {
      kind: "receipt",
      createdAt: "2026-12-15T00:00:00.000Z",
      content: {
        status: "verified",
        headSha: HEAD,
        realApp: "real (no mocks)",
        scenario: "/widgets/new",
        viewports: ["1440x900", "375x812"],
        commands: "npm run dev; capture",
        capability: null,
        note: null,
        recordedAt: "2026-12-15T00:00:00.000Z",
        screenshots: [
          { fileName: "good-1440x900.png", blobPath: goodBlob, sizeBytes: goodBytes.length, sha256: sha(goodBytes) },
          // Pinned digest is for different bytes: the stored blob mismatches.
          { fileName: "bad-375x812.png", blobPath: badBlob, sizeBytes: badBytes.length, sha256: sha("pinned-other-bytes") },
        ],
      },
    };
    const staged = stageDeveloperVisualQaScreenshots({ worktreePath: worktree, record, pinnedHeadSha: HEAD });
    assert.ok(staged, "the matching capture still stages");
    assert.deepEqual(staged.files, ["good-1440x900.png"], "the mismatched capture is not staged");
    assert.equal(fs.readFileSync(goodBlob, "utf8"), goodBytes, "the original blob is intact");
    assert.equal(fs.readFileSync(badBlob, "utf8"), badBytes, "the mismatched original blob is intact");
    const stagedBytes = fs.readFileSync(path.join(staged.stagedDir, "good-1440x900.png"), "utf8");
    assert.equal(sha(stagedBytes), sha(goodBytes), "staged copy matches the pinned digest");

    // Escaping collection: the staged screenshots dir is a symlink out of the
    // worktree — its files must never be collected as reviewer inputs.
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-visual-outside-"));
    try {
      fs.writeFileSync(path.join(outsideDir, "escape-1440x900.png"), "outside-bytes");
      const stagingRoot = reviewerVisualStagingDir(worktree);
      fs.mkdirSync(stagingRoot, { recursive: true });
      const shotsLink = path.join(stagingRoot, "ui-screenshots");
      fs.symlinkSync(outsideDir, shotsLink, "dir");
      const emptyDir = path.join(stagingRoot, "ui-baseline");
      fs.mkdirSync(emptyDir, { recursive: true });
      const diffDir = path.join(stagingRoot, "ui-diff");
      fs.mkdirSync(diffDir, { recursive: true });
      // A missing staged file (named but deleted) likewise never collects.
      fs.writeFileSync(path.join(diffDir, "SUMMARY.md"), "summary");
      const inputFiles = collectStagedVisualInputFiles({
        worktreePath: worktree,
        staged: {
          stagedDir: stagingRoot,
          screenshotsDir: shotsLink,
          baselineDir: emptyDir,
          diffDir,
          summaryPath: path.join(diffDir, "SUMMARY.md"),
        },
        developerScreenshots: staged,
      });
      const paths = inputFiles.map((f) => f.path);
      assert.ok(!paths.some((p) => p.includes("escape-1440x900")), "escaping symlink-dir file is not collected");
      assert.ok(
        paths.includes(".agent-dealer-visual/developer-screenshots/good-1440x900.png"),
        "the verified developer capture still collects repo-relative"
      );
      assert.ok(
        paths.includes(".agent-dealer-visual/ui-diff/SUMMARY.md"),
        "contained staged files still collect"
      );
      for (const f of inputFiles) {
        assert.ok(f.path.startsWith(".agent-dealer-visual/"), `${f.path} stays inside the staging root`);
        const bytes = fs.readFileSync(f.storedPath);
        assert.equal(f.sha256, createHash("sha256").update(bytes).digest("hex"), `${f.path} digest matches bytes`);
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
    fs.rmSync(blobDir, { recursive: true, force: true });
  }
});

// NOT-1578: Tack (no visual.yml) renders HTML in src/web/pages.ts and publishes
// `v5-shell-screenshots-<full head SHA>` from its ci.yml `visual shell
// screenshots` job. Reviewers must get that exact-head bundle — desktop
// 1440x900 + phone 390x844 captures, mock references, comparison.md and a
// manifest — staged read-only for BOTH reviewer modes, as supplemental
// evidence separate from the legacy 375px gate (390x844 never counts as 375px
// and references never count as captures).

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TACK_HEAD_B = "d".repeat(40);
const TACK_MERGE = "e".repeat(40);

/** CRC-32 (IEEE) for PNG chunk framing in test fixtures. */
const PNG_CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function pngCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = PNG_CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}
/**
 * A real, decodable PNG (IHDR + inflated IDAT scanlines + IEND, valid CRCs)
 * at the given dimensions — signature-plus-text bytes must never again pass
 * as a capture fixture.
 */
function validPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type RGB
  const row = Buffer.alloc(1 + width * 3, 0); // filter byte 0 + black RGB
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    PNG_MAGIC,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
/** PNG with correct framing/CRCs/dimensions but an invalid scanline filter byte (5). A decoder cannot render it. */
function pngWithInvalidFilter(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3, 0);
  row[0] = 5; // invalid PNG filter type (valid: 0-4)
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([PNG_MAGIC, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}
/**
 * Adam7 pass membership derived directly from the PNG spec pixel patterns
 * (pass 1: x%8==0,y%8==0; 2: x%8==4,y%8==0; 3: x%4==0,y%8==4; 4: x%4==2,y%4==0;
 * 5: x%2==0,y%4==2; 6: x%2==1,y%2==0; 7: y odd). The fixture scans pixel
 * coordinates and counts membership per pass/row — deliberately NOT the
 * production [xStart,yStart,xStep,yStep] + ceil() table, so a transposed
 * production table cannot silently agree with its own fixture.
 */
function adam7PassOf(x: number, y: number): number {
  if (x % 8 === 0 && y % 8 === 0) return 0;
  if (x % 8 === 4 && y % 8 === 0) return 1;
  if (x % 4 === 0 && y % 8 === 4) return 2;
  if (x % 4 === 2 && y % 4 === 0) return 3;
  if (x % 2 === 0 && y % 4 === 2) return 4;
  if (x % 2 === 1 && y % 2 === 0) return 5;
  return 6; // y odd
}
/** Adam7-interlaced RGB PNG. `undersized` truncates the pass stream; `invalidFilter` sets a bad filter byte in pass 1; `transposed` encodes the pre-fix non-standard layout (x/y starts swapped in passes 2–7, exactly what the buggy validator accepted). */
function adam7Png(width: number, height: number, opts: { undersized?: boolean; invalidFilter?: boolean; transposed?: boolean } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[12] = 1; // Adam7 interlace
  const parts: Buffer[] = [];
  if (opts.transposed) {
    // Regression negative only: the transposed [xStart,yStart,xStep,yStep]
    // table the old production validator used. Never a valid PNG layout.
    const transposedPasses: Array<[number, number, number, number]> = [
      [0, 0, 8, 8], [0, 4, 8, 8], [4, 0, 4, 8], [0, 2, 4, 4], [2, 0, 2, 4], [0, 1, 2, 2], [1, 0, 1, 2],
    ];
    transposedPasses.forEach(([xStart, yStart, xStep, yStep], passIdx) => {
      const pw = width > xStart ? Math.ceil((width - xStart) / xStep) : 0;
      const ph = height > yStart ? Math.ceil((height - yStart) / yStep) : 0;
      if (pw === 0 || ph === 0) return;
      for (let r = 0; r < ph; r++) {
        const row = Buffer.alloc(1 + pw * 3, 0);
        if (passIdx === 0 && r === 0 && opts.invalidFilter) row[0] = 9;
        parts.push(row);
      }
    });
  } else {
    // Count pixels per (pass, row) by scanning every coordinate; pixel bytes
    // are all zero, so counts fully determine each pass row.
    const counts: number[][] = Array.from({ length: 7 }, () => new Array<number>(height).fill(0));
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        counts[adam7PassOf(x, y)]![y]!++;
      }
    }
    counts.forEach((rows, passIdx) => {
      rows.forEach((pw, r) => {
        if (pw === 0) return;
        const row = Buffer.alloc(1 + pw * 3, 0);
        if (passIdx === 0 && r === 0 && opts.invalidFilter) row[0] = 9;
        parts.push(row);
      });
    });
  }
  let raw = Buffer.concat(parts);
  if (opts.undersized) raw = raw.subarray(0, Math.floor(raw.length / 2));
  return Buffer.concat([PNG_MAGIC, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}
/** Signature-plus-text bytes: NOT a decodable PNG (the old corrupt fixture). */
function pngBytes(label: string): Buffer {
  return Buffer.concat([PNG_MAGIC, Buffer.from(label, "utf8")]);
}
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);

function writeTackBundle(dir: string, sha: string, opts: { manifestSha?: string; comparisonSha?: string; omitPhone?: boolean; expired?: boolean; corruptDesktop?: boolean; jpegPhone?: boolean; wrongDesktopDims?: boolean; omitDesktopReference?: boolean; truncatedPhone?: boolean; invalidFilterDesktop?: boolean; undersizedAdam7Desktop?: boolean; validAdam7Desktop?: boolean; transposedAdam7Desktop?: boolean } = {}): void {
  fs.mkdirSync(path.join(dir, "captures"), { recursive: true });
  fs.mkdirSync(path.join(dir, "references"), { recursive: true });
  const desktopBytes = opts.corruptDesktop
    ? pngBytes("tack-desktop-capture-not-a-png")
    : opts.invalidFilterDesktop
      ? pngWithInvalidFilter(1440, 900)
      : opts.undersizedAdam7Desktop
        ? adam7Png(1440, 900, { undersized: true })
        : opts.validAdam7Desktop
          ? adam7Png(1440, 900)
          : opts.transposedAdam7Desktop
            ? adam7Png(1440, 900, { transposed: true })
          : validPng(opts.wrongDesktopDims ? 800 : 1440, opts.wrongDesktopDims ? 600 : 900);
  fs.writeFileSync(path.join(dir, "captures", "shell-desktop-1440x900.png"), desktopBytes);
  if (opts.jpegPhone) {
    fs.writeFileSync(path.join(dir, "captures", "shell-phone-390x844.jpg"), JPEG_BYTES);
  } else if (!opts.omitPhone) {
    const phone = validPng(390, 844);
    fs.writeFileSync(path.join(dir, "captures", "shell-phone-390x844.png"), opts.truncatedPhone ? phone.subarray(0, Math.floor(phone.length / 2)) : phone);
  }
  // References carry viewport labels too — they must never count as captures.
  // Both a desktop and a phone reference are required (a pair, not one image).
  if (!opts.omitDesktopReference) {
    fs.writeFileSync(path.join(dir, "references", "mock-desktop-1440x900.png"), validPng(1440, 900));
  }
  fs.writeFileSync(path.join(dir, "references", "mock-phone-390x844.png"), validPng(390, 844));
  fs.writeFileSync(
    path.join(dir, "comparison.md"),
    `# Shell comparison\n\nhead: \`${opts.comparisonSha ?? sha}\`\ncaptures vs mocks judged side by side\n`
  );
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({
      headSha: opts.manifestSha ?? sha,
      artifact: tackVisualArtifactName(sha),
      ...(opts.expired ? { expiresAt: "2000-01-01T00:00:00.000Z" } : {}),
      captures: ["captures/shell-desktop-1440x900.png", "captures/shell-phone-390x844.png"],
      references: ["references/mock-desktop-1440x900.png", "references/mock-phone-390x844.png"],
    })
  );
}

function tackRepo(): string {
  const worktree = initRepo();
  const ciPath = path.join(worktree, ".github", "workflows", "ci.yml");
  fs.mkdirSync(path.dirname(ciPath), { recursive: true });
  fs.writeFileSync(
    ciPath,
    "on: [pull_request]\njobs:\n  visual-shell-screenshots:\n    steps:\n      - uses: actions/upload-artifact@v4\n        with:\n          name: v5-shell-screenshots-${{ github.sha }}\n"
  );
  git(worktree, "remote", "add", "origin", "https://github.com/acme/tack.git");
  return worktree;
}

function tackFetcher(opts: {
  sha?: string;
  runSha?: string;
  conclusion?: string | null;
  status?: string | null;
  bundle?: (dir: string, sha: string) => void;
  failDownload?: boolean;
  calls?: { workflows: string[]; downloads: string[]; repos: Array<string | undefined> };
}): VisualEvidenceFetcher {
  const sha = opts.sha ?? HEAD;
  return {
    async findRunForHead() {
      throw new Error("gh run list failed: HTTP 404: workflow visual.yml not found on the default branch");
    },
    async findRunForHeadForWorkflow({ workflow, repo }) {
      opts.calls?.workflows.push(workflow);
      opts.calls?.repos.push(repo);
      return {
        databaseId: 777,
        headSha: opts.runSha ?? sha,
        conclusion: opts.conclusion === undefined ? "success" : opts.conclusion,
        status: opts.status === undefined ? "completed" : opts.status,
      };
    },
    async downloadArtifact({ name, destDir }) {
      opts.calls?.downloads.push(name);
      if (opts.failDownload) throw new Error("artifact expired or not found");
      fs.mkdirSync(destDir, { recursive: true });
      (opts.bundle ?? ((d: string, s: string) => writeTackBundle(d, s)))(destDir, sha);
      void name;
    },
  } as VisualEvidenceFetcher;
}

test("NOT-1578: exact-head Tack ci.yml bundle stages for both reviewer modes with PNG bytes at advertised paths", async () => {
  const { buildReviewerPrompt } = await import("./prompts.js");
  const { assertSelfContainedPrompt } = await import("./runner-spawn.js");
  const { createHash: ch } = await import("node:crypto");
  const issueId = makeIssue();
  const worktree = tackRepo();
  const targetCheckout = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-tack-checkout-"));
  try {
    const calls = { workflows: [] as string[], downloads: [] as string[], repos: [] as Array<string | undefined> };
    const resolved = await resolveTackVisualEvidence({
      issueId,
      worktreePath: worktree,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      changedFiles: ["src/web/pages.ts"],
      expectedRepo: "acme/tack",
      github: {} as never,
      fetcher: tackFetcher({ calls }),
    });
    assert.equal(resolved.state, "available", resolved.reason ?? "");
    assert.equal(resolved.runId, 777);
    assert.equal(resolved.artifactName, `v5-shell-screenshots-${HEAD}`);
    assert.equal(tackVisualArtifactName(HEAD), resolved.artifactName);
    assert.deepEqual(calls.workflows, ["ci.yml"]);
    assert.deepEqual(calls.repos, ["acme/tack"]);
    assert.deepEqual(calls.downloads, [`v5-shell-screenshots-${HEAD}`]);
    assert.ok(resolved.staged);
    assert.ok(resolved.staged!.stagedDir.startsWith(path.join(worktree, ".agent-dealer-visual") + path.sep));
    assert.deepEqual(resolved.captures.desktop, ["captures/shell-desktop-1440x900.png"]);
    assert.deepEqual(resolved.captures.phone390x844, ["captures/shell-phone-390x844.png"]);
    assert.equal(resolved.references.length, 2);
    // Mixed-width regression: 390x844 phone + references never satisfy 375px,
    // and references with viewport names never count as captures.
    const pair = visualPairFromNames([...resolved.captures.desktop, ...resolved.captures.phone390x844]);
    assert.equal(pair.hasDesktop, true);
    assert.equal(pair.has375, false);
    const promptInput = toTackVisualPromptInput(resolved)!;
    assert.ok(promptInput);
    const basePrompt = {
      taskSnapshot: { title: "Tack shell", description: "Server-rendered shell.", acceptanceCriteria: "Shell matches mocks.", repo: "acme/tack", baseBranch: "main" },
      round: 1,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      shortstat: "1 file changed",
      worktreePath: worktree,
      deckId: "11111111-2222-3333-4444-555555555555",
      changedFiles: ["src/web/pages.ts"],
      tackVisualEvidence: promptInput,
    };
    // Coordinator-local mode: absolute staged paths.
    const localPrompt = buildReviewerPrompt(basePrompt as never);
    assert.ok(localPrompt.includes(resolved.staged!.stagedDir), "local prompt names staged dir");
    for (const needle of ["777", `v5-shell-screenshots-${HEAD}`, "1440x900", "390x844", "comparison.md", "manifest.json", "acme/tack"]) {
      assert.ok(localPrompt.includes(needle), `local prompt names ${needle}`);
    }
    assert.match(localPrompt, /never counts as (the )?375px|never count as 375px|not.*375px/i);
    assert.match(localPrompt, /reference/i);
    // Self-contained mode: repo-relative paths, guard passes, inputFiles carry PNG bytes.
    const relPrompt = buildReviewerPrompt({ ...basePrompt, visualStagedPathsRelative: true } as never);
    assert.doesNotThrow(() =>
      assertSelfContainedPrompt(
        { role: "reviewer", repo: "acme/tack", baseSha: HEAD, runtime: "claude_code", prompt: relPrompt },
        { homeDir: os.homedir(), dataDir: path.join(os.homedir(), ".agent-dealer") }
      )
    );
    assert.equal(relPrompt.includes(worktree), false, "self-contained prompt names no coordinator worktree");
    const inputFiles = collectStagedVisualInputFiles({ worktreePath: worktree, staged: null, tackVisual: resolved.staged });
    const byPath = new Map(inputFiles.map((f) => [f.path, f]));
    for (const rel of Object.keys(Object.fromEntries([
      `.agent-dealer-visual/${TACK_VISUAL_STAGING_SUBDIR}/captures/shell-desktop-1440x900.png`,
      `.agent-dealer-visual/${TACK_VISUAL_STAGING_SUBDIR}/captures/shell-phone-390x844.png`,
      `.agent-dealer-visual/${TACK_VISUAL_STAGING_SUBDIR}/references/mock-desktop-1440x900.png`,
      `.agent-dealer-visual/${TACK_VISUAL_STAGING_SUBDIR}/comparison.md`,
      `.agent-dealer-visual/${TACK_VISUAL_STAGING_SUBDIR}/manifest.json`,
    ].map((p) => [p, true])))) {
      assert.ok(byPath.has(rel), `inputFiles carry ${rel}`);
      assert.ok(relPrompt.includes(rel), `relative prompt names ${rel}`);
    }
    for (const f of inputFiles) {
      const bytes = fs.readFileSync(f.storedPath);
      assert.equal(f.sha256, ch("sha256").update(bytes).digest("hex"));
      const dest = path.join(targetCheckout, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(f.storedPath, dest);
    }
    // PNG bytes at the advertised materialized paths — decodable PNGs whose
    // IHDR dimensions are exactly the advertised viewports.
    const desktop = fs.readFileSync(path.join(targetCheckout, `.agent-dealer-visual/${TACK_VISUAL_STAGING_SUBDIR}/captures/shell-desktop-1440x900.png`));
    assert.deepEqual([...desktop.subarray(0, 8)], [...PNG_MAGIC]);
    assert.equal(desktop.readUInt32BE(16), 1440, "desktop IHDR width");
    assert.equal(desktop.readUInt32BE(20), 900, "desktop IHDR height");
    const phone = fs.readFileSync(path.join(targetCheckout, `.agent-dealer-visual/${TACK_VISUAL_STAGING_SUBDIR}/captures/shell-phone-390x844.png`));
    assert.deepEqual([...phone.subarray(0, 8)], [...PNG_MAGIC]);
    assert.equal(phone.readUInt32BE(16), 390, "phone IHDR width");
    assert.equal(phone.readUInt32BE(20), 844, "phone IHDR height");
    // Read-only staged copies; existing cleanup removes the tack evidence too.
    assert.equal(fs.statSync(path.join(targetCheckout, `.agent-dealer-visual/${TACK_VISUAL_STAGING_SUBDIR}/comparison.md`)).size > 0, true);
    cleanupStagedVisualArtifacts(worktree);
    assert.equal(fs.existsSync(path.join(worktree, ".agent-dealer-visual")), false);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
    fs.rmSync(targetCheckout, { recursive: true, force: true });
  }
});

test("NOT-1578: every Tack bundle fault is unavailable (never staged/reused), then a valid head stages", async () => {
  const faults: Array<{ name: string; fetcher: (sha: string) => VisualEvidenceFetcher; reason: RegExp; repo?: string; wrongRemote?: boolean }> = [
    { name: "stale run SHA", fetcher: (sha) => tackFetcher({ sha, runSha: OTHER }), reason: /another SHA|stale|merge/i },
    { name: "merge SHA run", fetcher: (sha) => tackFetcher({ sha, runSha: TACK_MERGE }), reason: /merge|another SHA/i },
    { name: "failed run", fetcher: (sha) => tackFetcher({ sha, conclusion: "failure" }), reason: /concluded failure|unusable/i },
    { name: "skipped run", fetcher: (sha) => tackFetcher({ sha, conclusion: "skipped" }), reason: /skipped/i },
    { name: "incomplete run", fetcher: (sha) => tackFetcher({ sha, status: "in_progress", conclusion: null }), reason: /not completed/i },
    { name: "mismatched manifest", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { manifestSha: OTHER }) }), reason: /manifest/i },
    { name: "mismatched comparison", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { comparisonSha: OTHER }) }), reason: /comparison/i },
    { name: "expired manifest", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { expired: true }) }), reason: /expired/i },
    { name: "expired artifact download", fetcher: (sha) => tackFetcher({ sha, failDownload: true }), reason: /download|expired|unavailable/i },
    { name: "incomplete bundle (no phone capture)", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { omitPhone: true }) }), reason: /390x844|incomplete/i },
    { name: "corrupt signature-only desktop PNG", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { corruptDesktop: true }) }), reason: /not a readable PNG/i },
    { name: "truncated phone PNG", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { truncatedPhone: true }) }), reason: /not a readable PNG|incomplete/i },
    { name: "desktop PNG with invalid scanline filter byte", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { invalidFilterDesktop: true }) }), reason: /not a readable PNG.*filter|filter.*not a readable PNG/i },
    { name: "undersized Adam7 desktop PNG", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { undersizedAdam7Desktop: true }) }), reason: /not a readable PNG|IDAT inflates|Adam7/i },
    { name: "transposed Adam7 desktop PNG (non-standard pass layout)", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { transposedAdam7Desktop: true }) }), reason: /not a readable PNG|IDAT inflates|Adam7/i },
    { name: "JPEG phone capture (PNGs required)", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { jpegPhone: true }) }), reason: /not a readable PNG|must be PNG/i },
    { name: "desktop PNG with wrong IHDR dimensions", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { wrongDesktopDims: true }) }), reason: /dimension mismatch|advertises/i },
    { name: "phone-only reference bundle (no desktop reference)", fetcher: (sha) => tackFetcher({ sha, bundle: (d, s) => writeTackBundle(d, s, { omitDesktopReference: true }) }), reason: /1440x900 mock reference|incomplete/i },
    {
      name: "unsafe archive (symlink)",
      fetcher: (sha) => tackFetcher({
        sha,
        bundle: (d, s) => {
          writeTackBundle(d, s);
          const outside = path.join(os.tmpdir(), `dealer-tack-escape-${process.pid}.png`);
          fs.writeFileSync(outside, pngBytes("escape"));
          fs.symlinkSync(outside, path.join(d, "captures", "escape-1440x900.png"));
        },
      }),
      reason: /unsafe|symlink/i,
    },
    { name: "wrong repo", fetcher: (sha) => tackFetcher({ sha }), reason: /wrong repository|repo/i, repo: "other/repo", wrongRemote: true },
  ];
  for (const fault of faults) {
    const issueId = makeIssue();
    const worktree = fault.wrongRemote ? tackRepo() : tackRepo();
    try {
      // Seed prior valid evidence at this head: a faulting resolve must remove
      // it, never reuse it.
      const seeded = await resolveTackVisualEvidence({
        issueId, worktreePath: worktree, baseSha: "c".repeat(40), headSha: HEAD,
        changedFiles: ["src/web/pages.ts"], expectedRepo: "acme/tack", github: {} as never,
        fetcher: tackFetcher({}),
      });
      assert.equal(seeded.state, "available", `${fault.name}: seed valid resolve`);
      const stagedDir = seeded.staged!.stagedDir;
      assert.equal(fs.existsSync(stagedDir), true);
      const resolved = await resolveTackVisualEvidence({
        issueId, worktreePath: worktree, baseSha: "c".repeat(40), headSha: HEAD,
        changedFiles: ["src/web/pages.ts"], expectedRepo: fault.repo ?? "acme/tack", github: {} as never,
        fetcher: fault.fetcher(HEAD),
      });
      assert.equal(resolved.state, "unavailable", `${fault.name} must be unavailable, got ${resolved.state}`);
      assert.equal(resolved.staged, null, `${fault.name} stages nothing`);
      assert.match(resolved.reason ?? "", fault.reason, `${fault.name} reason`);
      assert.equal(fs.existsSync(stagedDir), false, `${fault.name} never reuses prior files`);
      assert.equal(toTackVisualPromptInput(resolved)?.state, "unavailable");
      // The prompt explains the infra gap without requesting a speculative code change.
      const { buildReviewerPrompt } = await import("./prompts.js");
      const prompt = buildReviewerPrompt({
        taskSnapshot: { title: "Tack shell", description: "d", acceptanceCriteria: "shell matches", repo: "acme/tack", baseBranch: "main" },
        round: 1, baseSha: "c".repeat(40), headSha: HEAD, shortstat: "1 file",
        worktreePath: worktree, deckId: "11111111-2222-3333-4444-555555555555",
        changedFiles: ["src/web/pages.ts"], tackVisualEvidence: toTackVisualPromptInput(resolved),
      } as never);
      assert.match(prompt, /operator|CI/i);
      assert.match(prompt, /do not.*(speculative|code change|finding).*missing|never.*solely for missing|no coding round/i);
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  }
  // Subsequent valid head: only its own bundle stages.
  const issueId = makeIssue();
  const worktree = tackRepo();
  try {
    const resolved = await resolveTackVisualEvidence({
      issueId, worktreePath: worktree, baseSha: "c".repeat(40), headSha: TACK_HEAD_B,
      changedFiles: ["src/web/pages.ts"], expectedRepo: "acme/tack", github: {} as never,
      fetcher: tackFetcher({ sha: TACK_HEAD_B }),
    });
    assert.equal(resolved.state, "available", resolved.reason ?? "");
    assert.equal(resolved.artifactName, `v5-shell-screenshots-${TACK_HEAD_B}`);
    assert.equal(resolved.headSha, TACK_HEAD_B);
    const comparison = fs.readFileSync(path.join(resolved.staged!.stagedDir, "comparison.md"), "utf8");
    assert.ok(comparison.includes(TACK_HEAD_B));
    // A correctly-sized, valid-filter Adam7 capture is genuinely decodable
    // and must still stage (guards against over-rejecting interlaced PNGs).
    const adam7 = await resolveTackVisualEvidence({
      issueId, worktreePath: worktree, baseSha: "c".repeat(40), headSha: HEAD,
      changedFiles: ["src/web/pages.ts"], expectedRepo: "acme/tack", github: {} as never,
      fetcher: tackFetcher({ sha: HEAD, bundle: (d, s) => writeTackBundle(d, s, { validAdam7Desktop: true }) }),
    });
    assert.equal(adam7.state, "available", adam7.reason ?? "valid Adam7 desktop must stage");
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test("NOT-1578: non-Tack / non-UI heads are not_applicable for the supplemental resolver", async () => {
  const worktree = initRepo();
  try {
    const resolved = await resolveTackVisualEvidence({
      issueId: makeIssue(), worktreePath: worktree, baseSha: "c".repeat(40), headSha: HEAD,
      changedFiles: ["packages/server/src/x.ts"], expectedRepo: "acme/tack", github: {} as never,
      fetcher: tackFetcher({}),
    });
    assert.equal(resolved.state, "not_applicable");
    assert.equal(toTackVisualPromptInput(resolved), undefined);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

// NOT-1578 repair (base-compatible behavioral seam): this test drives ONLY
// pre-existing reviewer seams — `buildReviewerPrompt` and
// `collectStagedVisualInputFiles` (both present before NOT-1578) — with a
// manually staged exact-head bundle. On the pre-fix code the prompt carries
// no Tack section and inputFiles carry no Tack files, so it fails on the
// original reviewer behavior (Tack UI changes reaching reviewers without
// screenshots), not on a missing new function. It also pins the mixed-width
// rule: 390x844 + references never count as the legacy 375px capture.
test("NOT-1578: reviewer prompt and inputFiles seams deliver staged Tack bundle, 390x844 never counts as 375px", async () => {
  const { buildReviewerPrompt } = await import("./prompts.js");
  const worktree = initRepo();
  try {
    const stagedDir = path.join(reviewerVisualStagingDir(worktree), "tack-visual");
    fs.mkdirSync(path.join(stagedDir, "captures"), { recursive: true });
    fs.mkdirSync(path.join(stagedDir, "references"), { recursive: true });
    fs.writeFileSync(path.join(stagedDir, "captures", "shell-desktop-1440x900.png"), validPng(1440, 900));
    fs.writeFileSync(path.join(stagedDir, "captures", "shell-phone-390x844.png"), validPng(390, 844));
    fs.writeFileSync(path.join(stagedDir, "references", "mock-desktop-1440x900.png"), validPng(1440, 900));
    fs.writeFileSync(path.join(stagedDir, "references", "mock-phone-390x844.png"), validPng(390, 844));
    fs.writeFileSync(path.join(stagedDir, "comparison.md"), `# Shell comparison\nhead: \`${HEAD}\`\n`);
    fs.writeFileSync(path.join(stagedDir, "manifest.json"), JSON.stringify({ headSha: HEAD }));
    const tackVisualEvidence = {
      state: "available",
      headSha: HEAD,
      baseSha: "c".repeat(40),
      runId: 777,
      artifactName: `v5-shell-screenshots-${HEAD}`,
      repo: "acme/tack",
      reason: null,
      staged: { stagedDir },
      captures: { desktop: ["captures/shell-desktop-1440x900.png"], phone390x844: ["captures/shell-phone-390x844.png"] },
      references: ["references/mock-desktop-1440x900.png", "references/mock-phone-390x844.png"],
      comparisonPath: "comparison.md",
      manifestPath: "manifest.json",
      comparisonText: `head: ${HEAD}`,
      files: [],
    };
    const prompt = buildReviewerPrompt({
      taskSnapshot: { title: "Tack shell", description: "Server-rendered shell.", acceptanceCriteria: "Shell matches mocks.", repo: "acme/tack", baseBranch: "main" },
      round: 1,
      baseSha: "c".repeat(40),
      headSha: HEAD,
      shortstat: "1 file changed",
      worktreePath: worktree,
      deckId: "11111111-2222-3333-4444-555555555555",
      changedFiles: ["src/web/pages.ts"],
      tackVisualEvidence,
    } as never);
    for (const needle of [stagedDir, "777", `v5-shell-screenshots-${HEAD}`, "1440x900", "390x844", "comparison.md", "manifest.json", "captures/shell-desktop-1440x900.png", "captures/shell-phone-390x844.png"]) {
      assert.ok(prompt.includes(needle), `reviewer prompt names ${needle} (pre-fix reviewer reached review without exact-head Tack screenshots)`);
    }
    assert.match(prompt, /390x844.*never counts as 375px|never count as 375px/i, "prompt states 390x844 never counts as 375px");
    // Mixed-width regression at the name-pair seam (pre-existing): the
    // 390x844 phone capture and both references never satisfy 375px.
    const pair = visualPairFromNames([
      "captures/shell-desktop-1440x900.png",
      "captures/shell-phone-390x844.png",
      "references/mock-desktop-1440x900.png",
      "references/mock-phone-390x844.png",
    ]);
    assert.equal(pair.hasDesktop, true);
    assert.equal(pair.has375, false, "390x844 captures/references never count as 375px");
    // Self-contained handoff seam (pre-existing collectStagedVisualInputFiles):
    // the Tack staged root must contribute its PNGs with bytes intact.
    const inputFiles = collectStagedVisualInputFiles({ worktreePath: worktree, staged: null, tackVisual: { stagedDir } } as never);
    const paths = inputFiles.map((f) => f.path);
    assert.ok(paths.includes(`.agent-dealer-visual/tack-visual/captures/shell-desktop-1440x900.png`), "inputFiles carry desktop capture");
    assert.ok(paths.includes(`.agent-dealer-visual/tack-visual/captures/shell-phone-390x844.png`), "inputFiles carry phone capture");
    const desktopFile = inputFiles.find((f) => f.path.endsWith("shell-desktop-1440x900.png"))!;
    const desktopBytes = fs.readFileSync(desktopFile.storedPath);
    assert.deepEqual([...desktopBytes.subarray(0, 8)], [...PNG_MAGIC]);
    assert.equal(desktopBytes.readUInt32BE(16), 1440);
    assert.equal(desktopBytes.readUInt32BE(20), 900);
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});
