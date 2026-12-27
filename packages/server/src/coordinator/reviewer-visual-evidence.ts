// packages/server/src/coordinator/reviewer-visual-evidence.ts
//
// NOT-384: SHA-bound CI visual artifacts for reviewers.
//
// NOT-380's split is a trusted job capturing screenshots and the read-only
// reviewer judging them. The trusted job is the CI `Visual` workflow (NOT-383),
// which uploads `ui-screenshots` (head captures), `ui-baseline` (base captures),
// and `ui-diff` (per-route/viewport pixel diffs plus a SUMMARY.md naming head
// and base SHAs) at the required 1440x900 and 390x800 viewports. This module is
// the reviewer-side consumer Dealer was missing:
//
//  1. `isUiAffectingChange` — a pure classifier over the head's changed files,
//     driven by the same path set as the `paths` filter in
//     `.github/workflows/visual.yml` (`VISUAL_WORKFLOW_PATHS`, defined once
//     here; a unit test pins it against the workflow file).
//  2. `classifyVisualEvidence` — a pure evidence classifier over a faked or
//     real workflow run plus the downloaded artifact names. A run for any
//     other SHA never counts.
//  3. `resolveReviewerVisualEvidence` — the async orchestration the reviewer
//     effect runs after CI is green: look up the Visual run for exactly the
//     head SHA through the `GithubAdapter`, download the three artifacts into
//     Dealer's issue-artifact storage, stage a read-only copy inside the
//     reviewer's worktree (outside tracked paths, ignored by `isWorktreeClean`),
//     and record one `visual_evidence` artifact row. It never throws: every
//     failure mode resolves to `missing` with a reason — except a lookup 404
//     proving the repository has no `visual.yml`, which resolves to
//     `not_applicable` (nothing to capture) — and a missing or failed capture
//     never counts as a visual pass.
//  4. `readVisualEvidenceHold` — the merge-gate reader (auto-merge.ts): a
//     UI-affecting head whose recorded evidence is `missing` or `failed` holds
//     for `operator_verification` instead of merging or queuing a repair round.
//
// NOT-1404: the gate holds only when BOTH conditions hold — the head changes
// UI files AND the repository has a Visual workflow. A head touching no UI
// files, or any head in a repository whose `visual.yml` lookup 404s, resolves
// to `not_applicable` and never holds, even when the NOT-1087 review
// requirement (front-end path or screenshots mention) marks it required.
//
// Reviewers gain no browser, shell, or write grant — they judge staged PNGs
// and the SUMMARY.md with the file tools they already have.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { REVIEWER_VISUAL_STAGING_DIR_NAME } from "../adapters/git-worktree.js";
import type { GithubAdapter, WorkflowRunInfo } from "../adapters/github.js";
import { getVisualEvidenceDir } from "../paths.js";
import { createIssueArtifact, latestIssueArtifact } from "../repository/artifacts.js";
import { listArtifactsForIssueByKind } from "../repository/artifacts-for-issue.js";
import type { StagedVisualQaScreenshots, VisualQaRecord } from "./visual-qa.js";
import {
  classifyVisualReviewChangedPath,
  reviewerVisualReviewRequirement,
  type ReviewerVisualReviewRequirement,
} from "./prompts.js";

/**
 * The path set that makes a head UI-affecting — the same list as the `paths`
 * filter in `.github/workflows/visual.yml` (both `pull_request` and `push`
 * blocks). Defined once here; `isUiAffectingChange` and the pinning unit test
 * both reference this constant, so a workflow edit without a classifier edit
 * (or vice versa) fails loudly.
 */
export const VISUAL_WORKFLOW_PATHS = [
  "apps/web/**",
  "packages/shared/**",
  "ui-screenshots.json",
  "scripts/ci-visual/**",
  ".github/workflows/visual.yml",
] as const;

/** The workflow file name as `gh run list --workflow` accepts it. */
export const VISUAL_WORKFLOW_FILE = "visual.yml";

/** The three artifacts NOT-383's `Visual` job uploads for every UI run. */
export const VISUAL_ARTIFACT_NAMES = ["ui-screenshots", "ui-baseline", "ui-diff"] as const;

export type VisualArtifactName = (typeof VISUAL_ARTIFACT_NAMES)[number];

/** Issue-artifact kind holding one recorded `VisualEvidenceRecord` per review. */
export const VISUAL_EVIDENCE_ARTIFACT_KIND = "visual_evidence";

/** Max SUMMARY.md characters embedded in the reviewer prompt. */
export const VISUAL_SUMMARY_MAX_CHARS = 4000;

/** Max staged file names listed per artifact in the reviewer prompt. */
export const VISUAL_FILE_LISTING_MAX_PER_ARTIFACT = 20;

/** The `visual QA: not run` evidence-assessment pattern, named once here so
 * the reviewer effect and the rendered-UI evidence-only switch classify a
 * reviewer's recorded not-run judgment identically. */
export const VISUAL_QA_NOT_RUN_RE = /visual qa:\s*not run/i;

/** True when an evidence assessment explicitly records `visual QA: not run`. */
export function evidenceAssessmentRecordsVisualNotRun(text: string | null | undefined): boolean {
  return VISUAL_QA_NOT_RUN_RE.test(text ?? "");
}

function normalizeChangedPath(file: string): string {
  let out = file.trim();
  while (out.startsWith("./")) out = out.slice(2);
  return out;
}

/** GitHub `paths`-filter semantics for this module's small pattern set:
 * `dir/**` matches the dir itself and everything under it; anything else is
 * an exact repo-relative path. */
function visualPathMatches(pattern: string, file: string): boolean {
  if (pattern.endsWith("/**")) {
    const dir = pattern.slice(0, -3);
    return file === dir || file.startsWith(`${dir}/`);
  }
  return file === pattern;
}

/**
 * True when any changed file falls under `VISUAL_WORKFLOW_PATHS` — i.e. the
 * head is one the CI `Visual` workflow would capture. Pure.
 */
/**
 * NOT-1087 repair round 3: the desktop/375 pair a required visual review
 * must actually have. Widths are read from capture file names
 * (`issues-home-1440x900.png`, `1-mobile-375x812.png`) and viewport labels
 * (`1440x900`, `375px`) — the 390px CI shot parses as width 390 and therefore
 * never satisfies the exactly-375px half. Pure.
 */
export interface VisualViewportPair {
  hasDesktop: boolean;
  has375: boolean;
  widths: number[];
}

export function visualPairFromNames(names: readonly string[]): VisualViewportPair {
  const widths = new Set<number>();
  for (const name of names) {
    for (const m of name.matchAll(/(\d{3,4})x(\d{3,4})/g)) widths.add(Number(m[1]));
    for (const m of name.matchAll(/(\d{3,4})px/g)) widths.add(Number(m[1]));
  }
  const sorted = [...widths].sort((a, b) => a - b);
  return {
    hasDesktop: sorted.some((w) => w >= 1440),
    has375: widths.has(375),
    widths: sorted,
  };
}

export function isUiAffectingChange(changedFiles: readonly string[]): boolean {
  for (const raw of changedFiles) {
    const file = normalizeChangedPath(raw);
    if (!file) continue;
    for (const pattern of VISUAL_WORKFLOW_PATHS) {
      if (visualPathMatches(pattern, file)) return true;
    }
  }
  return false;
}

/** Root-relative front-end build/framework config basenames. These are plain
 * scripts the path classifier does not treat as front-end on their own, so
 * they are checked by name. */
const WEB_SURFACE_CONFIG_BASENAMES = new Set([
  "angular.json",
  ...["vite", "next", "nuxt", "svelte", "astro", "webpack", "remix", "electron.vite", "rollup", "parcel"].flatMap(
    (name) => ["js", "mjs", "cjs", "ts", "mts"].map((ext) => `${name}.config.${ext}`)
  ),
]);

/** `package.json` dependencies that mark a front-end/web package. */
const WEB_SURFACE_DEPENDENCIES = [
  "react-dom", "react-native-web", "vue", "svelte", "@sveltejs/kit", "@angular/core", "solid-js",
  "preact", "next", "nuxt", "astro", "vite", "electron", "@remix-run/react", "lit",
] as const;

/** Upper bound on the repository file listing read by `repositoryHasWebSurface`. */
const WEB_SURFACE_LISTING_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Whether the checked-out repository at `root` may have a web/visual surface,
 * so a conventional entry file (`src/index.js`) may be front-end code.
 *
 * Exemption requires POSITIVE evidence of a backend-only repository, not mere
 * absence from an allowlist: the complete repository file listing
 * (`git ls-files` — tracked plus untracked, non-ignored files) is inspected,
 * and the repository reads backend-only (false) only when NO file in it is
 * front-end on its own by the reviewer path classifier
 * (`classifyVisualReviewChangedPath(...) === "visual"`: any HTML/template,
 * stylesheet, JSX/TSX, Vue/Svelte/Astro file, or a script under a front-end
 * tree such as `web/`, `public/`, `client/`, `components/`), no file matches
 * the Visual workflow paths (`apps/web/**`, `visual.yml`, …), no front-end
 * build config (`vite.config.ts`, `angular.json`, …) exists, and no
 * `package.json` declares a front-end dependency. So `public/app.html` or
 * `web/index.html` beside `src/index.js` keeps the entry-file requirement
 * regardless of which framework (if any) the repository uses.
 *
 * Fails conservative: a missing/unreadable root or a failed/oversized listing
 * reads true (current behaviour).
 */
export function repositoryHasWebSurface(root: string): boolean {
  try {
    if (!fs.statSync(root).isDirectory()) return true;
  } catch {
    return true;
  }
  const listing = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: WEB_SURFACE_LISTING_MAX_BYTES,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (listing.error || listing.status !== 0 || typeof listing.stdout !== "string") return true;
  const files = listing.stdout.split("\0").filter((f) => f.length > 0);
  if (isUiAffectingChange(files)) return true;
  for (const file of files) {
    if (classifyVisualReviewChangedPath(file) === "visual") return true;
    const base = path.posix.basename(file).toLowerCase();
    if (WEB_SURFACE_CONFIG_BASENAMES.has(base)) return true;
    if (base === "package.json" && packageJsonDeclaresWebDependency(path.join(root, file))) return true;
  }
  return false;
}

function packageJsonDeclaresWebDependency(file: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof pkg.browser === "string" || (pkg.browser && typeof pkg.browser === "object")) return true;
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      const deps = pkg[field];
      if (deps && typeof deps === "object" && WEB_SURFACE_DEPENDENCIES.some((d) => d in deps)) return true;
    }
  } catch {
    // Unreadable or unparsable package.json (e.g. listed but deleted): no
    // dependency signal from this file.
  }
  return false;
}

export type VisualEvidenceState = "available" | "missing" | "failed" | "not_applicable";

/**
 * Conclusions where the run completed and its captures are trustworthy.
 * NOT-967: `skipped` is deliberately absent — a skipped draft run (Visual
 * skips drafts by design) never authorizes a merge, even when it shares the
 * head SHA. Skipped reads as `missing` below.
 */
const SUCCESS_CONCLUSIONS = new Set(["success", "neutral"]);

/** Conclusions where the run reached a verdict and its captures are unusable. */
const FAILED_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
]);

/**
 * Classifies CI visual evidence for exactly `headSha`. Pure — the run and the
 * artifact names are inputs, so tests fake them.
 *
 * - `not_applicable`: the head is not UI-affecting (nothing to capture).
 * - `missing`: no run for this head, the run targets another SHA, the run has
 *   not completed, the run concluded `skipped` (a draft skip shares the SHA
 *   but captured nothing), or a completed-successful run lacks any of the
 *   three artifacts. A stale-SHA run is never evidence, however green.
 * - `failed`: the run for this head completed with a failure conclusion.
 * - `available`: a completed-successful run for this head with all three
 *   artifacts present.
 */
export function classifyVisualEvidence(opts: {
  uiAffecting: boolean;
  headSha: string;
  run: WorkflowRunInfo | null;
  artifactNames: readonly string[];
}): VisualEvidenceState {
  if (!opts.uiAffecting) return "not_applicable";
  const run = opts.run;
  if (!run) return "missing";
  if (run.headSha !== opts.headSha) return "missing";
  const status = (run.status ?? "").toLowerCase();
  if (status !== "completed") return "missing";
  const conclusion = (run.conclusion ?? "").toLowerCase();
  if (FAILED_CONCLUSIONS.has(conclusion)) return "failed";
  if (!SUCCESS_CONCLUSIONS.has(conclusion)) return "missing";
  const present = new Set(opts.artifactNames);
  return VISUAL_ARTIFACT_NAMES.every((name) => present.has(name)) ? "available" : "missing";
}

/**
 * The GitHub surface `resolveReviewerVisualEvidence` needs. Production builds
 * one from the `GithubAdapter` (`githubVisualEvidenceFetcher`); tests inject a
 * fake that writes fixture files instead of shelling out to `gh`.
 */
export interface VisualEvidenceFetcher {
  /** The newest usable Visual run for exactly `headSha`, or null when the
   * workflow never ran for it. Must only ever return an exact-SHA run, and
   * must never return a `skipped` draft run (NOT-967). */
  findRunForHead(opts: { cwd: string; headSha: string }): Promise<WorkflowRunInfo | null>;
  /** NOT-1578: same exact-SHA/non-skipped lookup for an arbitrary workflow
   * file (Tack's `ci.yml`), optionally scoped to one `owner/repo`. Optional
   * so legacy fakes keep compiling; the Tack resolver treats its absence as
   * lookup-unavailable, never as a found run. */
  findRunForHeadForWorkflow?(opts: {
    cwd: string;
    workflow: string;
    headSha: string;
    repo?: string;
  }): Promise<WorkflowRunInfo | null>;
  /** Downloads one artifact into `destDir` (files land directly inside it).
   * Throws when the artifact is absent or the download fails. */
  downloadArtifact(opts: { cwd: string; runId: number; name: string; destDir: string }): Promise<void>;
}

/**
 * Wraps the coordinator's existing GitHub access (`gh` via `GithubAdapter`).
 * Null when the adapter predates the NOT-384 methods — the caller records
 * `missing` (lookup unavailable), never "no run".
 */
export function githubVisualEvidenceFetcher(github: GithubAdapter): VisualEvidenceFetcher | null {
  const list = github.listWorkflowRunsForCommit?.bind(github);
  const download = github.downloadRunArtifact?.bind(github);
  if (!list || !download) return null;
  return {
    async findRunForHead({ cwd, headSha }) {
      const runs = await list({ cwd, workflow: VISUAL_WORKFLOW_FILE, commitSha: headSha });
      // `--commit` already filters server-side; re-verify client-side so a run
      // for any other SHA can never slip through. NOT-967: skipped draft runs
      // share the head SHA but captured nothing, so they never count — pick
      // the newest non-skipped run for the head.
      return (
        runs.find(
          (run) => run.headSha === headSha && (run.conclusion ?? "").toLowerCase() !== "skipped"
        ) ?? null
      );
    },
    async findRunForHeadForWorkflow({ cwd, workflow, headSha, repo }) {
      const runs = await list({ cwd, workflow, commitSha: headSha, ...(repo ? { repo } : {}) });
      return (
        runs.find(
          (run) => run.headSha === headSha && (run.conclusion ?? "").toLowerCase() !== "skipped"
        ) ?? null
      );
    },
    async downloadArtifact({ cwd, runId, name, destDir }) {
      await download({ cwd, runId, name, destDir });
    },
  };
}

/** Dealer-owned bytes for one head's downloaded artifacts. */
export function visualEvidenceStoreDir(issueId: string, headSha: string): string {
  for (const part of [issueId, headSha]) {
    if (!part || part.includes("/") || part.includes("\\") || part === "." || part === "..") {
      throw new Error(`refusing to store visual evidence under unsafe path part: ${JSON.stringify(part)}`);
    }
  }
  const dir = path.join(getVisualEvidenceDir(), issueId, headSha);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The staging directory inside the reviewer worktree (see
 * `REVIEWER_VISUAL_STAGING_DIR_NAME`). */
export function reviewerVisualStagingDir(worktreePath: string): string {
  return path.join(worktreePath, REVIEWER_VISUAL_STAGING_DIR_NAME);
}

/** True when `dir` holds at least one regular file anywhere under it. Bounded
 * so a pathological tree cannot hang the check. */
function dirHasFiles(dir: string, budget = 5000): boolean {
  let remaining = budget;
  const stack: string[] = [dir];
  while (stack.length > 0) {
    if (remaining-- <= 0) return true;
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile()) return true;
      if (entry.isDirectory()) stack.push(path.join(current, entry.name));
    }
  }
  return false;
}

/**
 * Canonical downloaded layout: `gh run download --name` extracts directly
 * into `destDir`, but if a nested `<destDir>/<name>/` directory holds files
 * instead (older `gh` layouts nest single artifacts), move them up so staging
 * and SUMMARY.md lookup see one shape.
 */
function normalizeDownloadedLayout(destDir: string, name: string): void {
  const nested = path.join(destDir, name);
  let nestedStat: fs.Stats;
  try {
    nestedStat = fs.statSync(nested);
  } catch {
    return;
  }
  if (!nestedStat.isDirectory()) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(nested, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const target = path.join(destDir, entry.name);
    if (fs.existsSync(target)) continue;
    fs.renameSync(path.join(nested, entry.name), target);
  }
  try {
    fs.rmdirSync(nested);
  } catch {
    // a leftover nested dir is harmless — the files already moved up
  }
}

/** Sorted top-level file names under `dir` (bounded; "" when unreadable). */
function listTopLevelFiles(dir: string, limit: number): { files: string[]; total: number } {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { files: [], total: 0 };
  }
  const files = entries
    .filter((entry) => !entry.isSymbolicLink() && entry.isFile())
    .map((entry) => entry.name)
    .sort();
  return { files: files.slice(0, limit), total: files.length };
}

/**
 * Copies one downloaded artifact into the staging tree: directories 0755,
 * files 0444 (a read-only copy — the reviewer must judge it, never edit it).
 * Symlinks are never followed or recreated. Every destination is built from
 * `readdir` entry names, so nothing can escape `destRoot`.
 */
function copyTreeReadOnly(srcRoot: string, destRoot: string): void {
  fs.mkdirSync(destRoot, { recursive: true, mode: 0o755 });
  const stack: Array<{ src: string; dest: string }> = [{ src: srcRoot, dest: destRoot }];
  while (stack.length > 0) {
    const { src, dest } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(src, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true, mode: 0o755 });
        stack.push({ src: srcPath, dest: destPath });
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
        fs.chmodSync(destPath, 0o444);
      }
    }
  }
}

export interface StagedVisualPaths {
  stagedDir: string;
  screenshotsDir: string;
  baselineDir: string;
  diffDir: string;
  /** Staged `SUMMARY.md` path, or null when the diff artifact lacks one. */
  summaryPath: string | null;
}

/**
 * Stages the three downloaded artifacts as a read-only copy under
 * `<worktree>/.agent-dealer-visual/` (outside tracked paths, ignored by
 * `isWorktreeClean`). Idempotent — an existing staging dir is replaced.
 */
export function stageVisualArtifacts(opts: { worktreePath: string; storeDir: string }): StagedVisualPaths {
  const stagedDir = reviewerVisualStagingDir(opts.worktreePath);
  fs.rmSync(stagedDir, { recursive: true, force: true });
  fs.mkdirSync(stagedDir, { recursive: true, mode: 0o755 });
  const screenshotsDir = path.join(stagedDir, "ui-screenshots");
  const baselineDir = path.join(stagedDir, "ui-baseline");
  const diffDir = path.join(stagedDir, "ui-diff");
  copyTreeReadOnly(path.join(opts.storeDir, "ui-screenshots"), screenshotsDir);
  copyTreeReadOnly(path.join(opts.storeDir, "ui-baseline"), baselineDir);
  copyTreeReadOnly(path.join(opts.storeDir, "ui-diff"), diffDir);
  const summaryPath = path.join(diffDir, "SUMMARY.md");
  return {
    stagedDir,
    screenshotsDir,
    baselineDir,
    diffDir,
    summaryPath: fs.existsSync(summaryPath) ? summaryPath : null,
  };
}

/** Removes the staging directory (best-effort; absent is fine). Called before
 * worktree removal so no residue survives the attempt even if that fails. */
export function cleanupStagedVisualArtifacts(worktreePath: string): void {
  fs.rmSync(reviewerVisualStagingDir(worktreePath), { recursive: true, force: true });
}

/** NOT-1087: subdir of the reviewer staging tree holding developer screenshots. */
export const DEVELOPER_SCREENSHOTS_STAGING_SUBDIR = "developer-screenshots";

/**
 * NOT-1087: stages read-only copies of a verified, head-bound developer
 * visual-QA receipt's archived screenshots inside the reviewer worktree, so
 * the reviewer can open the actual images (the Dealer blobs and any PR-body
 * links are unreachable from the sandbox). Only `verified` receipts whose
 * SHA equals the pinned head stage anything — stale, rejected, unavailable,
 * and not-required records stage nothing. Copies land under the existing
 * `.agent-dealer-visual/` staging tree (ignored by `isWorktreeClean`, removed
 * by `cleanupStagedVisualArtifacts`) with destinations built from sanitized
 * basenames, symlinks never followed, files chmodded 0444; the prompt names
 * only the staged in-worktree paths, never Dealer storage paths. A blob whose
 * bytes no longer match the receipt's pinned SHA-256/size is skipped as
 * mismatched evidence (NOT-1533); originals are only read, never mutated. Best-effort:
 * unreadable blobs are skipped individually and any failure degrades to null
 * (partial copies already staged still count) — never throws.
 */
export function stageDeveloperVisualQaScreenshots(opts: {
  worktreePath: string;
  record: VisualQaRecord | null;
  pinnedHeadSha: string;
}): StagedVisualQaScreenshots | null {
  try {
    const record = opts.record;
    if (!record || record.kind !== "receipt" || record.content.status !== "verified") return null;
    const bound = record.content.headSha?.trim().toLowerCase();
    if (!bound || bound !== opts.pinnedHeadSha.trim().toLowerCase()) return null;
    if (record.content.screenshots.length === 0) return null;
    const stagedDir = path.join(reviewerVisualStagingDir(opts.worktreePath), DEVELOPER_SCREENSHOTS_STAGING_SUBDIR);
    fs.rmSync(stagedDir, { recursive: true, force: true });
    fs.mkdirSync(stagedDir, { recursive: true, mode: 0o755 });
    const files: string[] = [];
    const used = new Set<string>();
    record.content.screenshots.forEach((ref, i) => {
      try {
        if (!ref.blobPath) return;
        const stat = fs.lstatSync(ref.blobPath);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) return;
        // NOT-1533: the pinned receipt digest is the contract — a blob whose
        // bytes (or declared size) no longer match it is mismatched evidence
        // and never stages as verified. Refs without a recorded digest keep
        // the legacy copy behaviour. The original blob is only read.
        const bytes = fs.readFileSync(ref.blobPath);
        if (ref.sizeBytes != null && ref.sizeBytes > 0 && bytes.byteLength !== ref.sizeBytes) return;
        if (ref.sha256) {
          const digest = createHash("sha256").update(bytes).digest("hex");
          if (digest !== ref.sha256.trim().toLowerCase()) return;
        }
        const rawName = path.posix.basename((ref.fileName || ref.blobPath).replace(/\\/g, "/"));
        let name = rawName.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120);
        if (!name || name === "." || name === "..") name = `screenshot-${i}.png`;
        if (used.has(name)) name = `${i}-${name}`;
        const dest = path.join(stagedDir, name);
        fs.writeFileSync(dest, bytes);
        fs.chmodSync(dest, 0o444);
        used.add(name);
        files.push(name);
      } catch {
        // Skip this blob; the remaining copies (if any) still stage.
      }
    });
    if (files.length === 0) return null;
    return { stagedDir, files };
  } catch {
    return null;
  }
}

/** One staged visual file carried to a reviewer job as a Runner inputFile:
 * `path` is repo-relative inside the reviewer's own checkout (the exact path
 * the self-contained prompt names); `storedPath` is the coordinator-local
 * staged bytes handed to Runner at submit and never rides the wire job. */
export interface StagedVisualInputFile {
  path: string;
  sha256: string;
  sizeBytes: number;
  storedPath: string;
}

/** Runner contract limits for inputFiles (contract/job.schema.json). */
const VISUAL_INPUT_FILE_MAX_BYTES = 100 * 1024 * 1024;
const VISUAL_INPUT_FILES_MAX_TOTAL_BYTES = 250 * 1024 * 1024;
const VISUAL_INPUT_FILES_MAX_COUNT = 1000;

function isSafeInputFilePath(relPosix: string): boolean {
  if (!relPosix || relPosix.startsWith("/") || relPosix.startsWith(".git/") || relPosix === ".git") return false;
  return relPosix
    .split("/")
    .every((seg) => seg.length > 0 && seg !== "." && seg !== ".." && /^[A-Za-z0-9._-]+$/.test(seg));
}

function listFilesRecursive(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  return out.sort();
}

/**
 * Collects the staged CI/developer visual files as Runner job inputFiles for
 * a self-contained reviewer: the reviewer node materializes each at its
 * repo-relative `path` under its own checkout, so the prompt can name those
 * relative paths instead of coordinator-local absolute ones (NOT-1452 guard).
 * Judged images come first (CI screenshots, then developer screenshots, then
 * diffs/summary, then baseline) so the contract size/count budgets keep the
 * shots a reviewer must open. Symlinks, empty files, oversize files, unsafe
 * paths, and unreadable files are skipped individually; never throws.
 */
export function collectStagedVisualInputFiles(opts: {
  worktreePath: string;
  staged?: StagedVisualPaths | null;
  developerScreenshots?: StagedVisualQaScreenshots | null;
  /** NOT-1578: staged Tack ci.yml bundle (supplemental; travels right after
   * the legacy CI screenshots so size/count budgets keep judged images). */
  tackVisual?: StagedTackVisualPaths | null;
}): StagedVisualInputFile[] {
  const roots: string[] = [];
  if (opts.staged) roots.push(opts.staged.screenshotsDir);
  if (opts.tackVisual) roots.push(opts.tackVisual.stagedDir);
  if (opts.developerScreenshots && opts.developerScreenshots.files.length > 0) {
    roots.push(opts.developerScreenshots.stagedDir);
  }
  if (opts.staged) roots.push(opts.staged.diffDir, opts.staged.baselineDir);
  const files: StagedVisualInputFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  // NOT-1533 containment: every collected file's real location must sit
  // inside the real worktree (a symlinked staged subdir pointing outside
  // resolves there and is refused), and its repo-relative path must stay
  // under the reviewer staging root the prompt names — an escaping input
  // is skipped, never delivered as verified evidence.
  let worktreeReal: string;
  try {
    worktreeReal = fs.realpathSync(opts.worktreePath);
  } catch {
    worktreeReal = path.resolve(opts.worktreePath);
  }
  const stagingPrefix = `${REVIEWER_VISUAL_STAGING_DIR_NAME}/`;
  for (const root of roots) {
    for (const storedPath of listFilesRecursive(root)) {
      if (files.length >= VISUAL_INPUT_FILES_MAX_COUNT) return files;
      if (seen.has(storedPath)) continue;
      seen.add(storedPath);
      try {
        const stat = fs.lstatSync(storedPath);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        if (stat.size <= 0 || stat.size > VISUAL_INPUT_FILE_MAX_BYTES) continue;
        if (totalBytes + stat.size > VISUAL_INPUT_FILES_MAX_TOTAL_BYTES) continue;
        const rel = path.relative(opts.worktreePath, storedPath).split(path.sep).join("/");
        if (!isSafeInputFilePath(rel)) continue;
        if (!rel.startsWith(stagingPrefix)) continue;
        const real = fs.realpathSync(storedPath);
        if (real !== worktreeReal && !real.startsWith(worktreeReal + path.sep)) continue;
        const bytes = fs.readFileSync(storedPath);
        if (bytes.byteLength === 0) continue;
        files.push({
          path: rel,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          sizeBytes: bytes.byteLength,
          storedPath,
        });
        totalBytes += bytes.byteLength;
      } catch {
        // Skip this file; the remaining staged copies still travel.
      }
    }
  }
  return files;
}

/** Bounded `SUMMARY.md` text, or null when the file is absent/unreadable. */
export function readVisualDiffSummary(
  stagedDiffDir: string,
  maxChars: number = VISUAL_SUMMARY_MAX_CHARS
): string | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(stagedDiffDir, "SUMMARY.md"), "utf8");
  } catch {
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}\n… (truncated, full file in the staged ui-diff directory)`;
}

/** The stored `visual_evidence` artifact content for one reviewed head. */
export interface VisualEvidenceRecord {
  headSha: string;
  baseSha: string;
  uiAffecting: boolean;
  state: VisualEvidenceState;
  runId: number | null;
  artifactNames: string[];
  stagedDir: string | null;
  summaryChars: number | null;
  reason: string | null;
  /** NOT-1087 repair round 3: this review required desktop+375px judgment
   * (template/CSS/front-end script path, or a screenshots mention in the
   * acceptance criteria). Absent on records written before the pair gate —
   * the merge-gate reader treats absent as not required (legacy behavior). */
  visualReviewRequired?: boolean;
  /** Whether a current-head capture at desktop width (1440px or wider) was
   * actually available (CI staged shots and/or verified developer shots). */
  hasDesktopScreenshot?: boolean;
  /** Whether a current-head capture at exactly 375px was actually available.
   * The existing 390px CI shot never sets this. */
  has375Screenshot?: boolean;
  /** False only on the post-verdict hold record: the reviewer approved
   * without a recorded judgment of the pair (pair unavailable, or the
   * evidence assessment explicitly records `visual QA: not run`). */
  visualReviewJudged?: boolean;
}

export interface ResolvedReviewerVisualEvidence extends VisualEvidenceRecord {
  /** Staged artifact paths (only when `state` is `available`). */
  staged: StagedVisualPaths | null;
  /** Bounded SUMMARY.md text (only when `available` and the file staged). */
  summary: string | null;
  /** Sorted top-level file names per staged artifact (only when `available`). */
  files: Record<VisualArtifactName, { files: string[]; total: number }> | null;
}

function truncateReason(text: string, maxChars = 300): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars).trimEnd()}…` : oneLine;
}

/**
 * NOT-538: true when a Visual run lookup failure means the repository's
 * default branch has no `visual.yml` (`gh run list --workflow visual.yml`
 * answers HTTP 404: "workflow visual.yml not found on the default branch"),
 * rather than a transient or auth failure. Deliberately narrow — all three
 * markers must be present — so auth, network, 5xx, and rate-limit failures
 * keep failing closed to `missing`.
 */
export function isVisualWorkflowNotFoundError(message: string): boolean {
  const text = message.toLowerCase();
  return text.includes("404") && text.includes("visual.yml") && text.includes("not found");
}

/**
 * NOT-538: the recorded reason when the lookup proves the repository has no
 * Visual workflow. The head still matches the UI paths (`uiAffecting: true`),
 * but there is nothing to capture, so the merge gate must not hold.
 */
export const VISUAL_WORKFLOW_ABSENT_REASON =
  "repository has no Visual workflow (workflow visual.yml not found on the default branch) — nothing to capture";

function noEvidence(uiAffecting: boolean, base: Omit<VisualEvidenceRecord, "uiAffecting" | "state" | "runId" | "artifactNames" | "stagedDir" | "summaryChars" | "reason">, reason: string): ResolvedReviewerVisualEvidence {
  return {
    ...base,
    uiAffecting,
    state: "missing",
    runId: null,
    artifactNames: [],
    stagedDir: null,
    summaryChars: null,
    reason,
    staged: null,
    summary: null,
    files: null,
  };
}

/**
 * Resolves CI visual evidence for one reviewer attempt (runs after CI is
 * green): classify the head, look up the Visual run for exactly the head SHA,
 * download the artifacts into Dealer storage, stage them read-only in the
 * worktree when usable, and record one `visual_evidence` artifact row.
 *
 * Never throws and never returns usable evidence it does not have: unknown
 * changed files fail closed to UI-affecting + `missing`, and every lookup,
 * download, stage, or record failure degrades to `missing` with a reason —
 * except a lookup 404 proving the repository has no Visual workflow, which
 * records `not_applicable` instead (NOT-538).
 */
export async function resolveReviewerVisualEvidence(opts: {
  issueId: string;
  workerSessionId?: string | null;
  worktreePath: string;
  baseSha: string;
  headSha: string;
  /** Null when the changed-file list itself could not be computed. */
  changedFiles: readonly string[] | null;
  github: GithubAdapter;
  /** Test seam — defaults to the `GithubAdapter`-backed fetcher. */
  fetcher?: VisualEvidenceFetcher | null;
  /** NOT-1087 repair round 3: whether this review requires desktop+375px
   * judgment. When omitted, computed from `changedFiles` (the prompts.ts
   * front-end classifier) and `acceptanceCriteria` (screenshots mention) —
   * the two independent NOT-1087 triggers. The reviewer effect passes its
   * own computed requirement (it also unions the diff paths). */
  visualReviewRequired?: boolean;
  /** Acceptance-criteria text for the screenshots-mention trigger when
   * `visualReviewRequired` is omitted. */
  acceptanceCriteria?: string;
  /** Whether the repository has a web/visual surface, used when
   * `visualReviewRequired` is omitted. Absent inspects `worktreePath` via
   * `repositoryHasWebSurface` (conservative true when unreadable). */
  repoHasWebSurface?: boolean;
  /** NOT-1087 repair round 3: extra current-head screenshot names/viewports
   * (the verified developer receipt's file names and declared viewports)
   * whose widths count toward the desktop/375 pair alongside CI captures. */
  additionalScreenshotNames?: readonly string[];
}): Promise<ResolvedReviewerVisualEvidence> {
  const base = { headSha: opts.headSha, baseSha: opts.baseSha };
  const extraNames = opts.additionalScreenshotNames ?? [];
  const resolvedRepoHasWebSurface =
    opts.repoHasWebSurface ?? repositoryHasWebSurface(opts.worktreePath);
  const pathRequirement = reviewerVisualReviewRequirement({
    acceptanceCriteria: opts.acceptanceCriteria ?? "",
    changedFiles: opts.changedFiles,
    repoHasWebSurface: resolvedRepoHasWebSurface,
  });
  const required = opts.visualReviewRequired ?? pathRequirement.required;
  const record = (content: VisualEvidenceRecord, blobPath: string | null): void => {
    try {
      // NOT-1087 repair round 3: every record this resolution writes carries
      // the pair fields, so the merge-gate reader can hold a required review
      // whose desktop/375 pair was not actually available — including when
      // the legacy CI state is `available` (1440px+390px) or `not_applicable`
      // (criteria-only / non-workflow-path triggers).
      const mutable = content as VisualEvidenceRecord & {
        files?: Record<VisualArtifactName, { files: string[]; total: number }> | null;
      };
      mutable.visualReviewRequired ??= required;
      if (mutable.hasDesktopScreenshot === undefined || mutable.has375Screenshot === undefined) {
        const pair = visualPairFromNames([
          ...(mutable.files?.["ui-screenshots"]?.files ?? []),
          ...extraNames,
        ]);
        mutable.hasDesktopScreenshot ??= pair.hasDesktop;
        mutable.has375Screenshot ??= pair.has375;
      }
      createIssueArtifact({
        issueId: opts.issueId,
        workerSessionId: opts.workerSessionId ?? null,
        kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
        content,
        blobPath,
        author: "system",
      });
    } catch (err) {
      console.error("[coordinator] visual evidence record failed", { issueId: opts.issueId, err });
    }
  };
  try {
    const legacyUiAffecting =
      opts.changedFiles === null ? true : isUiAffectingChange(opts.changedFiles);
    // NOT-1404: the merge gate holds only when BOTH conditions hold — the
    // head actually changes UI files AND the repository has a Visual
    // workflow. UI files means a Visual-workflow path or a front-end visual
    // path (`visualChangedPaths`); a screenshots mention in the criteria
    // alone, or a caller-computed `required` from that mention alone, is
    // not a UI change and never makes the head UI-affecting for the gate.
    // (Unknown changed files keep failing closed to UI-affecting.)
    const touchesUiFiles =
      opts.changedFiles === null
        ? true
        : legacyUiAffecting || pathRequirement.visualChangedPaths.length > 0;
    const uiAffecting = touchesUiFiles;
    if (!uiAffecting) {
      const resolved: ResolvedReviewerVisualEvidence = {
        ...base,
        uiAffecting,
        state: "not_applicable",
        runId: null,
        artifactNames: [],
        stagedDir: null,
        summaryChars: null,
        reason: "head touches no UI files",
        visualReviewRequired: false,
        staged: null,
        summary: null,
        files: null,
      };
      record(resolved, null);
      return resolved;
    }
    if (opts.changedFiles === null) {
      const resolved = noEvidence(
        true,
        base,
        "changed-file list unavailable — treating the head as UI-affecting without evidence"
      );
      record(resolved, null);
      return resolved;
    }
    const fetcher = opts.fetcher ?? githubVisualEvidenceFetcher(opts.github);
    if (!fetcher) {
      const resolved = noEvidence(
        true,
        base,
        "Visual run lookup is unavailable through the configured GitHub access"
      );
      record(resolved, null);
      return resolved;
    }
    let run: WorkflowRunInfo | null;
    try {
      run = await fetcher.findRunForHead({ cwd: opts.worktreePath, headSha: opts.headSha });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isVisualWorkflowNotFoundError(message)) {
        // NOT-538 + NOT-1404: no Visual workflow means nothing for CI to
        // capture, so the head records `not_applicable` and the merge gate
        // never holds — even when the NOT-1087 requirement marks this review
        // required (backend-only `src/*.js` heads on repositories like
        // agent-runner, which have no Visual workflow to capture shots).
        // `visualReviewRequired` is recorded false so the pair rules in the
        // gate reader cannot resurrect a hold from this record.
        const resolved: ResolvedReviewerVisualEvidence = {
          ...base,
          uiAffecting: true,
          state: "not_applicable",
          runId: null,
          artifactNames: [],
          stagedDir: null,
          summaryChars: null,
          reason: VISUAL_WORKFLOW_ABSENT_REASON,
          visualReviewRequired: false,
          staged: null,
          summary: null,
          files: null,
        };
        record(resolved, null);
        return resolved;
      }
      const resolved = noEvidence(
        true,
        base,
        `Visual run lookup failed: ${truncateReason(message)}`
      );
      record(resolved, null);
      return resolved;
    }
    if (!run || run.headSha !== opts.headSha) {
      const resolved = noEvidence(
        true,
        base,
        run
          ? `newest Visual run targets ${run.headSha.slice(0, 8)} instead of this head — a run for another SHA never counts`
          : `no Visual workflow run found for head ${opts.headSha.slice(0, 8)} (the workflow may not have run for this push)`
      );
      resolved.runId = run?.databaseId ?? null;
      record(resolved, null);
      return resolved;
    }
    const status = (run.status ?? "").toLowerCase();
    const conclusion = (run.conclusion ?? "").toLowerCase();
    if (status !== "completed" || !SUCCESS_CONCLUSIONS.has(conclusion)) {
      const state: VisualEvidenceState =
        status === "completed" && FAILED_CONCLUSIONS.has(conclusion) ? "failed" : "missing";
      const reason =
        state === "failed"
          ? `Visual run ${run.databaseId} for this head concluded ${conclusion || "without a conclusion"} — its captures are unusable`
          : status !== "completed"
            ? `Visual run ${run.databaseId} for this head has not completed (status ${status || "unknown"})`
            : `Visual run ${run.databaseId} for this head concluded ${conclusion || "without a conclusion"} — not a usable success`;
      const resolved: ResolvedReviewerVisualEvidence = {
        ...base,
        uiAffecting: true,
        state,
        runId: run.databaseId,
        artifactNames: [],
        stagedDir: null,
        summaryChars: null,
        reason,
        staged: null,
        summary: null,
        files: null,
      };
      record(resolved, null);
      return resolved;
    }
    // Completed + successful: the downloads themselves are the artifact
    // presence check (a missing artifact fails its download).
    const storeDir = visualEvidenceStoreDir(opts.issueId, opts.headSha);
    const downloaded: string[] = [];
    for (const name of VISUAL_ARTIFACT_NAMES) {
      const destDir = path.join(storeDir, name);
      try {
        fs.rmSync(destDir, { recursive: true, force: true });
        fs.mkdirSync(destDir, { recursive: true });
        await fetcher.downloadArtifact({ cwd: opts.worktreePath, runId: run.databaseId, name, destDir });
        normalizeDownloadedLayout(destDir, name);
        if (dirHasFiles(destDir)) downloaded.push(name);
      } catch {
        // per-artifact failure only marks that artifact absent
      }
    }
    const state = classifyVisualEvidence({
      uiAffecting: true,
      headSha: opts.headSha,
      run,
      artifactNames: downloaded,
    });
    if (state !== "available") {
      const absent = VISUAL_ARTIFACT_NAMES.filter((name) => !downloaded.includes(name));
      const resolved: ResolvedReviewerVisualEvidence = {
        ...base,
        uiAffecting: true,
        state,
        runId: run.databaseId,
        artifactNames: downloaded,
        stagedDir: null,
        summaryChars: null,
        reason: `Visual run ${run.databaseId} for this head is missing usable artifacts: ${absent.join(", ")}`,
        staged: null,
        summary: null,
        files: null,
      };
      record(resolved, storeDir);
      return resolved;
    }
    let staged: StagedVisualPaths;
    try {
      staged = stageVisualArtifacts({ worktreePath: opts.worktreePath, storeDir });
    } catch (err) {
      const resolved: ResolvedReviewerVisualEvidence = {
        ...base,
        uiAffecting: true,
        state: "missing",
        runId: run.databaseId,
        artifactNames: downloaded,
        stagedDir: null,
        summaryChars: null,
        reason: `Visual run ${run.databaseId} artifacts downloaded but could not be staged for the reviewer: ${truncateReason(err instanceof Error ? err.message : String(err))}`,
        staged: null,
        summary: null,
        files: null,
      };
      record(resolved, storeDir);
      return resolved;
    }
    const summary = readVisualDiffSummary(staged.diffDir);
    const files: Record<VisualArtifactName, { files: string[]; total: number }> = {
      "ui-screenshots": listTopLevelFiles(staged.screenshotsDir, VISUAL_FILE_LISTING_MAX_PER_ARTIFACT),
      "ui-baseline": listTopLevelFiles(staged.baselineDir, VISUAL_FILE_LISTING_MAX_PER_ARTIFACT),
      "ui-diff": listTopLevelFiles(staged.diffDir, VISUAL_FILE_LISTING_MAX_PER_ARTIFACT),
    };
    // NOT-1087 repair round 3: legacy `available` means the 1440px+390px CI
    // captures downloaded — it does NOT mean the required desktop/375 pair
    // exists. When this review requires the pair and the staged widths (CI
    // shots plus any verified developer shots) lack desktop or exactly-375,
    // downgrade to `missing` so the merge gate holds for the operator. The
    // staged partial captures stay staged and named in the prompt.
    const pair = visualPairFromNames([...files["ui-screenshots"].files, ...extraNames]);
    if (required && !(pair.hasDesktop && pair.has375)) {
      const missing: string[] = [];
      if (!pair.hasDesktop) missing.push("desktop (1440px or wider)");
      if (!pair.has375) missing.push("exactly-375px");
      const resolved: ResolvedReviewerVisualEvidence = {
        ...base,
        uiAffecting: true,
        state: "missing",
        runId: run.databaseId,
        artifactNames: downloaded,
        stagedDir: staged.stagedDir,
        summaryChars: summary?.length ?? null,
        reason:
          `Visual run ${run.databaseId} for this head lacks the required ${missing.join(" and ")} ` +
          `screenshot(s) (available widths: ${pair.widths.join(", ") || "none"} — the 390px shot never counts as 375px)`,
        visualReviewRequired: true,
        hasDesktopScreenshot: pair.hasDesktop,
        has375Screenshot: pair.has375,
        staged,
        summary,
        files,
      };
      record(resolved, storeDir);
      return resolved;
    }
    const resolved: ResolvedReviewerVisualEvidence = {
      ...base,
      uiAffecting: true,
      state: "available",
      runId: run.databaseId,
      artifactNames: downloaded,
      stagedDir: staged.stagedDir,
      summaryChars: summary?.length ?? null,
      reason: null,
      visualReviewRequired: required,
      hasDesktopScreenshot: pair.hasDesktop,
      has375Screenshot: pair.has375,
      staged,
      summary,
      files,
    };
    record(resolved, storeDir);
    return resolved;
  } catch (err) {
    // Truly unexpected (store dir, record shape) — still `missing`, never a pass.
    const resolved = noEvidence(
      true,
      base,
      `visual evidence resolution failed: ${truncateReason(err instanceof Error ? err.message : String(err))}`
    );
    record(resolved, null);
    return resolved;
  }
}

/** The reviewer-prompt shape. `not_applicable` maps to `undefined` (no section). */
export interface ReviewerVisualEvidenceInput {
  state: "available" | "missing" | "failed";
  headSha: string;
  baseSha: string;
  runId: number | null;
  staged: StagedVisualPaths | null;
  summary: string | null;
  files: Record<VisualArtifactName, { files: string[]; total: number }> | null;
  reason: string | null;
}

export function toReviewerVisualEvidenceInput(
  resolved: ResolvedReviewerVisualEvidence
): ReviewerVisualEvidenceInput | undefined {
  if (resolved.state === "not_applicable") return undefined;
  return {
    state: resolved.state,
    headSha: resolved.headSha,
    baseSha: resolved.baseSha,
    runId: resolved.runId,
    staged: resolved.staged,
    summary: resolved.summary,
    files: resolved.files,
    reason: resolved.reason,
  };
}

/**
 * NOT-1404 repair round 2: the one visual-review requirement every decision
 * point must share — the raw NOT-1087 requirement (`reviewerVisualReview-
 * Requirement`: front-end path or screenshots mention) gated by the evidence
 * resolution's applicability result. A `not_applicable` resolution (the head
 * touches no UI files, or the repository has no Visual workflow — the 404
 * branch, which also records `visualReviewRequired: false`) releases the
 * obligation entirely: the reviewer prompt renders no mandatory desktop/375
 * judgment and no Visual-review verdict gate, and the post-verdict
 * reconciliation persists no hold for an approval on such a head. Any other
 * resolution (UI files changed in a repository with a Visual workflow —
 * available, missing, or failed evidence) keeps the raw requirement exactly
 * as before, so a UI-affecting head with missing/failed evidence still
 * prompts for the judgment and still holds at the merge gate.
 */
export function effectiveReviewerVisualReviewRequirement(
  requirement: ReviewerVisualReviewRequirement,
  resolved: ResolvedReviewerVisualEvidence
): ReviewerVisualReviewRequirement {
  if (resolved.state === "not_applicable" || resolved.visualReviewRequired === false) {
    return { ...requirement, required: false };
  }
  return requirement;
}

/** What the merge gate holds on: a UI-affecting head without usable evidence. */
export interface VisualEvidenceHold {
  state: "missing" | "failed";
  headSha: string;
  reason: string;
  runId: number | null;
  /** Artifact names with no usable captures (named in the operator action). */
  missingArtifacts: string[];
}

interface StoredVisualEvidenceRecord {
  headSha?: unknown;
  baseSha?: unknown;
  uiAffecting?: unknown;
  state?: unknown;
  reason?: unknown;
  runId?: unknown;
  artifactNames?: unknown;
  visualReviewRequired?: unknown;
  hasDesktopScreenshot?: unknown;
  has375Screenshot?: unknown;
  visualReviewJudged?: unknown;
}

/**
 * NOT-1087 repair round 3: persists the post-verdict operator hold for a
 * required review that approved without its desktop/375 pair being both
 * available and judged. Written as the latest `visual_evidence` record
 * (`state: "missing"`, `visualReviewJudged: false`) so
 * `readVisualEvidenceHold` — and through it the `operator_verification`
 * merge gate — holds the head until a human operator supplies, verifies, or
 * waives the missing screenshots. Best-effort like every record write here:
 * a failed write is logged, never thrown into the review outcome.
 */
function writeVisualReviewVerdictRecord(opts: {
  issueId: string;
  workerSessionId?: string | null;
  headSha: string;
  baseSha: string;
  runId: number | null;
  artifactNames: readonly string[];
  hasDesktopScreenshot: boolean;
  has375Screenshot: boolean;
  judged: boolean;
  state: VisualEvidenceState;
  reason: string | null;
}): void {
  try {
    const content: VisualEvidenceRecord = {
      headSha: opts.headSha,
      baseSha: opts.baseSha,
      uiAffecting: true,
      state: opts.state,
      runId: opts.runId,
      artifactNames: [...opts.artifactNames],
      stagedDir: null,
      summaryChars: null,
      reason: opts.reason,
      visualReviewRequired: true,
      hasDesktopScreenshot: opts.hasDesktopScreenshot,
      has375Screenshot: opts.has375Screenshot,
      visualReviewJudged: opts.judged,
    };
    createIssueArtifact({
      issueId: opts.issueId,
      workerSessionId: opts.workerSessionId ?? null,
      kind: VISUAL_EVIDENCE_ARTIFACT_KIND,
      content,
      blobPath: null,
      author: "system",
    });
  } catch (err) {
    console.error("[coordinator] visual review verdict record failed", { issueId: opts.issueId, err });
  }
}

export function persistVisualReviewHold(opts: {
  issueId: string;
  workerSessionId?: string | null;
  headSha: string;
  baseSha: string;
  runId: number | null;
  artifactNames: readonly string[];
  hasDesktopScreenshot: boolean;
  has375Screenshot: boolean;
  reason: string;
}): void {
  writeVisualReviewVerdictRecord({ ...opts, judged: false, state: "missing" });
}

/**
 * Operator round: the clean counterpart of `persistVisualReviewHold` — the
 * authoritative publisher approved a required review whose desktop/375 pair
 * was available and judged, so this record (latest `visual_evidence` row,
 * `visualReviewJudged: true`) is what `readVisualEvidenceHold` releases on.
 * Written alongside the hold so a losing attempt's own resolution record can
 * never be the latest word on either outcome.
 */
export function persistVisualReviewJudged(opts: {
  issueId: string;
  workerSessionId?: string | null;
  headSha: string;
  baseSha: string;
  runId: number | null;
  artifactNames: readonly string[];
  hasDesktopScreenshot: boolean;
  has375Screenshot: boolean;
}): void {
  writeVisualReviewVerdictRecord({ ...opts, judged: true, state: "available", reason: null });
}

/**
 * Operator round: re-persist the newest post-verdict record
 * (`visualReviewJudged` defined) for `headSha` so it becomes the latest
 * `visual_evidence` row again. A losing concurrent attempt returns the
 * winner's published result, but its own pre-spawn resolution record may
 * already have overwritten the winner's hold/judged record as latest —
 * `readVisualEvidenceHold` reads only the latest row, so without this the
 * authoritative approval could merge unjudged. Returns false when no
 * post-verdict record exists (legacy winner published before these records;
 * its resolution record stands). Best-effort like every record write here.
 */
export function republishAuthoritativeVisualReviewRecord(opts: {
  issueId: string;
  headSha: string;
  workerSessionId?: string | null;
}): boolean {
  try {
    for (const artifact of listArtifactsForIssueByKind(opts.issueId, VISUAL_EVIDENCE_ARTIFACT_KIND)) {
      if (!artifact.contentJson) continue;
      let stored: StoredVisualEvidenceRecord;
      try {
        stored = JSON.parse(artifact.contentJson) as StoredVisualEvidenceRecord;
      } catch {
        continue;
      }
      if (stored.headSha !== opts.headSha) continue;
      if (typeof stored.visualReviewJudged !== "boolean") continue;
      writeVisualReviewVerdictRecord({
        issueId: opts.issueId,
        workerSessionId: opts.workerSessionId ?? artifact.workerSessionId ?? null,
        headSha: opts.headSha,
        baseSha: typeof stored.baseSha === "string" ? stored.baseSha : "",
        runId: typeof stored.runId === "number" ? stored.runId : null,
        artifactNames: Array.isArray(stored.artifactNames)
          ? stored.artifactNames.filter((n): n is string => typeof n === "string")
          : [],
        hasDesktopScreenshot: stored.hasDesktopScreenshot === true,
        has375Screenshot: stored.has375Screenshot === true,
        judged: stored.visualReviewJudged,
        state: stored.visualReviewJudged ? "available" : "missing",
        reason: typeof stored.reason === "string" ? stored.reason : null,
      });
      return true;
    }
  } catch (err) {
    console.error("[coordinator] visual review authoritative record republish failed", { issueId: opts.issueId, err });
  }
  return false;
}

/**
 * Reads the latest recorded evidence for `headSha`: non-null exactly when the
 * head is UI-affecting and its recorded state is `missing` or `failed`. A
 * record for any other head, an unreadable record, or no record at all means
 * no hold (reviewer sessions always record before a verdict can approve, so a
 * missing record means no review ran — not missing evidence).
 *
 * NOT-1087 repair round 3: a record marked `visualReviewRequired` also holds
 * when its desktop/375 pair was not actually available (`has375Screenshot`
 * false — the 390px CI shot never counts) or was not judged
 * (`visualReviewJudged: false`, the post-verdict hold), even when the legacy
 * state reads `available`. Conversely a required record
 * whose pair WAS available (CI and/or verified developer shots) releases a
 * legacy `missing` CI state. Records written before the pair fields carry
 * none of them and keep exactly the legacy behavior above.
 *
 * NOT-1404: the gate holds only when both conditions hold — the head
 * changes UI files AND the repository has a Visual workflow. A
 * `not_applicable` record (no UI files touched, or a workflow-absent 404)
 * therefore never holds, whatever its pair/required fields say, and a
 * workflow-absent reason releases even a pre-fix `missing` record that
 * carried `visualReviewRequired: true`.
 */
export function readVisualEvidenceHold(issueId: string, headSha: string): VisualEvidenceHold | null {
  if (!headSha) return null;
  const artifact = latestIssueArtifact(issueId, VISUAL_EVIDENCE_ARTIFACT_KIND);
  if (!artifact?.contentJson) return null;
  let stored: StoredVisualEvidenceRecord;
  try {
    stored = JSON.parse(artifact.contentJson) as StoredVisualEvidenceRecord;
  } catch {
    return null;
  }
  if (stored.headSha !== headSha) return null;
  const required = stored.visualReviewRequired === true;
  const hasDesktop = stored.hasDesktopScreenshot === true;
  const has375 = stored.has375Screenshot === true;
  const pairComplete = hasDesktop && has375;
  const judged = stored.visualReviewJudged;
  const storedReason =
    typeof stored.reason === "string" && stored.reason ? stored.reason : null;
  const runId = typeof stored.runId === "number" ? stored.runId : null;
  // NOT-1404: no UI files, or no Visual workflow in the repository — the
  // gate does not apply. The absent-reason check also releases records
  // written before NOT-1404 (`missing` + required pair unavailable).
  if (storedReason !== null && storedReason.startsWith(VISUAL_WORKFLOW_ABSENT_REASON)) return null;
  if (stored.state === "not_applicable") return null;
  // Unjudged required review: hold regardless of which widths existed.
  if (required && judged === false) {
    return {
      state: "missing",
      headSha,
      reason:
        storedReason ??
        "required desktop/375 visual review was approved without a recorded judgment of both widths",
      runId,
      missingArtifacts: pairMissingArtifacts(hasDesktop, has375),
    };
  }
  // Required review whose pair was not actually available: hold even when
  // the legacy state is `available` (1440px+390px).
  if (required && !pairComplete) {
    return {
      state: stored.state === "failed" ? "failed" : "missing",
      headSha,
      reason:
        storedReason ??
        "required desktop (1440px+) and exactly-375px current-head screenshots are unavailable",
      runId,
      missingArtifacts: pairMissingArtifacts(hasDesktop, has375),
    };
  }
  if (stored.uiAffecting !== true && !required) return null;
  if (stored.state !== "missing" && stored.state !== "failed") return null;
  // Pair actually available (e.g. verified developer shots) releases a
  // legacy CI `missing` — the reviewer judged the staged developer images.
  if (required && pairComplete) return null;
  const present = new Set(Array.isArray(stored.artifactNames) ? stored.artifactNames.filter((n): n is string => typeof n === "string") : []);
  const missingArtifacts =
    stored.state === "failed"
      ? [...VISUAL_ARTIFACT_NAMES]
      : VISUAL_ARTIFACT_NAMES.filter((name) => !present.has(name));
  return {
    state: stored.state,
    headSha,
    reason: storedReason ?? "no usable CI visual captures",
    runId,
    missingArtifacts: missingArtifacts.length > 0 ? missingArtifacts : [...VISUAL_ARTIFACT_NAMES],
  };
}

function pairMissingArtifacts(hasDesktop: boolean, has375: boolean): string[] {
  const missing: string[] = [];
  if (!hasDesktop) missing.push("desktop-1440px-screenshots");
  if (!has375) missing.push("375px-screenshots");
  return missing.length > 0 ? missing : [...VISUAL_ARTIFACT_NAMES];
}

// ---------------------------------------------------------------------------
// NOT-1578: Tack's exact-head `ci.yml` visual-shell bundle (supplemental).
//
// Tack has no `visual.yml`: it renders HTML server-side (`src/web/pages.ts`)
// and its `ci.yml` "visual shell screenshots" job uploads one archive per
// head, `v5-shell-screenshots-<full head SHA>`, holding 1440x900 desktop and
// 390x844 phone captures, mock reference images, a `comparison.md` naming the
// head, and a manifest pinning the head SHA. This resolver is deliberately
// SEPARATE from the legacy Visual gate above: it never sets
// `has375Screenshot` (390x844 is not 375px), never counts references as
// captures, never records a `visual_evidence` row, and never holds or
// releases the merge gate. It only stages validated, read-only, exact-head
// images for the reviewer (worktree staging + self-contained inputFiles) and
// records its own `tack_visual_evidence` artifact. Every fault — wrong repo,
// stale/merge SHA, failed/skipped run, mismatched manifest or comparison,
// expired/incomplete/unsafe archive — resolves to `unavailable` with a
// factual reason and stages nothing (prior staging for the head is removed
// first, so a stale bundle can never be reused).
// ---------------------------------------------------------------------------

export const TACK_VISUAL_WORKFLOW_FILE = "ci.yml";
export const TACK_VISUAL_ARTIFACT_PREFIX = "v5-shell-screenshots-";
export const TACK_VISUAL_STAGING_SUBDIR = "tack-visual";
export const TACK_VISUAL_EVIDENCE_ARTIFACT_KIND = "tack_visual_evidence";

/** Bounds for a staged Tack bundle (the Runner inputFiles contract caps are
 * the outer limit; the bundle itself must stay well inside them). */
const TACK_BUNDLE_MAX_FILES = 200;
const TACK_BUNDLE_MAX_BYTES = 64 * 1024 * 1024;
const TACK_COMPARISON_MAX_CHARS = 1500;

export function tackVisualArtifactName(headSha: string): string {
  return `${TACK_VISUAL_ARTIFACT_PREFIX}${headSha}`;
}

export interface StagedTackVisualPaths {
  stagedDir: string;
}

export type TackVisualEvidenceState = "available" | "unavailable" | "not_applicable";

export interface ResolvedTackVisualEvidence {
  state: TackVisualEvidenceState;
  headSha: string;
  baseSha: string;
  runId: number | null;
  artifactName: string;
  repo: string | null;
  reason: string | null;
  staged: StagedTackVisualPaths | null;
  captures: { desktop: string[]; phone390x844: string[] };
  references: string[];
  comparisonPath: string | null;
  manifestPath: string | null;
  comparisonText: string | null;
  files: string[];
}

export interface TackVisualPromptInput {
  state: "available" | "unavailable";
  headSha: string;
  baseSha: string;
  runId: number | null;
  artifactName: string;
  repo: string | null;
  reason: string | null;
  staged: StagedTackVisualPaths | null;
  captures: { desktop: string[]; phone390x844: string[] };
  references: string[];
  comparisonPath: string | null;
  manifestPath: string | null;
  comparisonText: string | null;
  files: string[];
}

export function toTackVisualPromptInput(
  resolved: ResolvedTackVisualEvidence
): TackVisualPromptInput | undefined {
  if (resolved.state === "not_applicable") return undefined;
  const { state, headSha, baseSha, runId, artifactName, repo, reason, staged, captures, references, comparisonPath, manifestPath, comparisonText, files } = resolved;
  return { state, headSha, baseSha, runId, artifactName, repo, reason, staged, captures, references, comparisonPath, manifestPath, comparisonText, files };
}

/** `owner/repo` slug from a slug, https/ssh git URL, or null for local paths. */
export function parseRepoSlug(value: string | null | undefined): string | null {
  if (!value) return null;
  const text = value.trim().replace(/\.git$/, "");
  const plain = text.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (plain && !text.startsWith("/")) return `${plain[1]}/${plain[2]}`.toLowerCase();
  const url = text.match(/github\.com[/:]([\w.-]+)\/([\w.-]+)$/i);
  if (url) return `${url[1]}/${url[2]}`.toLowerCase();
  return null;
}

function gitRemoteOriginUrl(worktreePath: string): string | null {
  try {
    const listing = spawnSync("git", ["remote", "get-url", "origin"], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (listing.error || listing.status !== 0 || typeof listing.stdout !== "string") return null;
    return listing.stdout.trim() || null;
  } catch {
    return null;
  }
}

/** A wrong-repository reason, or null when the checkout's origin agrees with
 * the expected PR repo (slug-vs-slug, or local-path-vs-local-path). */
function tackRepoMismatchReason(worktreePath: string, expectedRepo: string | null | undefined): string | null {
  const expected = (expectedRepo ?? "").trim();
  if (!expected) return null;
  const remote = gitRemoteOriginUrl(worktreePath);
  if (!remote) return null;
  const expectedSlug = parseRepoSlug(expected);
  const remoteSlug = parseRepoSlug(remote);
  if (expectedSlug && remoteSlug) {
    return expectedSlug === remoteSlug
      ? null
      : `wrong repository: this checkout's origin is ${remoteSlug}, not the PR repository ${expectedSlug} — a run from another repository never counts`;
  }
  // Local-path checkouts (managed clones whose origin is a filesystem path,
  // never a slug) carry no slug to contradict: the lookup runs in this
  // checkout and, for slug expectations, is scoped with `--repo` instead.
  return null;
}

/** Recognition: a Tack-style server-rendered page change, or a ci.yml that
 * publishes the `v5-shell-screenshots` archive. Bounded read; unreadable
 * workflow files simply do not recognize. */
export function isTackVisualShellChange(opts: {
  worktreePath: string;
  changedFiles: readonly string[] | null;
}): boolean {
  const normalized = (opts.changedFiles ?? []).map((f) => normalizeChangedPath(f));
  if (normalized.includes("src/web/pages.ts")) return true;
  try {
    const ciPath = path.join(opts.worktreePath, ".github", "workflows", "ci.yml");
    const stat = fs.lstatSync(ciPath);
    if (!stat.isFile() || stat.size > 512 * 1024) return false;
    return fs.readFileSync(ciPath, "utf8").includes(TACK_VISUAL_ARTIFACT_PREFIX);
  } catch {
    return false;
  }
}

function tackStagingDir(worktreePath: string): string {
  return path.join(reviewerVisualStagingDir(worktreePath), TACK_VISUAL_STAGING_SUBDIR);
}

const TACK_REFERENCE_RE = /(^|[/_-])(references?|mocks?|expected|design)([/_-]|$)/i;
const TACK_DESKTOP_RE = /1440\s*[x×]\s*900/i;
const TACK_PHONE_RE = /390\s*[x×]\s*844/i;
/** Any image extension a bundle might (wrongly) carry — detected so a
 * JPEG/WebP capture is rejected as not-a-readable-PNG, never counted. */
const TACK_IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const TACK_PNG_RE = /\.png$/i;
const PNG_MAGIC_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const TACK_DESKTOP_DIMS = { width: 1440, height: 900 } as const;
const TACK_PHONE_DIMS = { width: 390, height: 844 } as const;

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

type PngInspection =
  | { ok: true; width: number; height: number }
  | { ok: false; reason: string };

/**
 * NOT-1578 repair: a readable PNG is *decodable* PNG — signature alone is
 * not enough (a corrupt signature-plus-text file must never be marked
 * available). Verifies chunk framing + CRCs, a valid IHDR (dimensions,
 * bit-depth/colour-type combination), at least one IDAT that inflates to
 * exactly the expected scanline bytes with every scanline filter byte in
 * 0–4 (the Adam7 seven-pass layout when interlaced), a PLTE before IDAT
 * for palette images, and a terminating IEND. A stream whose inflated
 * length matches but whose filter bytes are invalid cannot be rendered
 * by a PNG decoder and must never stage as evidence.
 */
function inspectPng(filePath: string): PngInspection {
  const fail = (reason: string): PngInspection => ({ ok: false, reason });
  let data: Buffer;
  try {
    data = fs.readFileSync(filePath);
  } catch {
    return fail("unreadable");
  }
  if (data.length < 8 || !PNG_MAGIC_BYTES.every((b, i) => data[i] === b)) {
    return fail("bad PNG signature");
  }
  const channelsByColorType: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let sawIhdr = false;
  let sawPlte = false;
  let sawIend = false;
  const idatParts: Buffer[] = [];
  let offset = 8;
  let firstChunk = true;
  while (offset < data.length) {
    if (offset + 12 > data.length) return fail("truncated chunk");
    const length = data.readUInt32BE(offset);
    const type = data.toString("ascii", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail(`invalid chunk type ${JSON.stringify(type)}`);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > data.length) return fail(`truncated ${type} chunk`);
    const storedCrc = data.readUInt32BE(dataEnd);
    if (pngCrc32(data.subarray(offset + 4, dataEnd)) !== storedCrc) {
      return fail(`${type} chunk CRC mismatch`);
    }
    if (firstChunk && type !== "IHDR") return fail("first chunk is not IHDR");
    firstChunk = false;
    if (type === "IHDR") {
      if (sawIhdr) return fail("duplicate IHDR");
      if (length !== 13) return fail("IHDR length is not 13");
      sawIhdr = true;
      width = data.readUInt32BE(dataStart);
      height = data.readUInt32BE(dataStart + 4);
      bitDepth = data[dataStart + 8]!;
      colorType = data[dataStart + 9]!;
      const compression = data[dataStart + 10]!;
      const filter = data[dataStart + 11]!;
      interlace = data[dataStart + 12]!;
      if (width === 0 || height === 0 || width > 16384 || height > 16384) {
        return fail(`implausible dimensions ${width}x${height}`);
      }
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        return fail("unsupported IHDR compression/filter/interlace method");
      }
      const validDepths: Record<number, number[]> = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      };
      const depths = validDepths[colorType];
      if (!depths || !depths.includes(bitDepth)) {
        return fail(`invalid bit depth ${bitDepth} for colour type ${colorType}`);
      }
    } else if (type === "PLTE") {
      sawPlte = true;
    } else if (type === "IDAT") {
      if (colorType === 3 && !sawPlte) return fail("palette image has no PLTE before IDAT");
      idatParts.push(data.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      if (length !== 0) return fail("IEND length is not 0");
      sawIend = true;
      offset = crcEnd;
      break;
    }
    offset = crcEnd;
  }
  if (!sawIhdr) return fail("missing IHDR");
  if (idatParts.length === 0) return fail("missing IDAT");
  if (!sawIend) return fail("missing IEND (truncated file)");
  let inflated: Buffer;
  try {
    const joined = Buffer.concat(idatParts);
    const channels = channelsByColorType[colorType]!;
    const rowBytesFor = (pixelWidth: number) => Math.ceil((pixelWidth * channels * bitDepth) / 8);
    if (interlace === 0) {
      const rowBytes = rowBytesFor(width);
      const expected = height * (1 + rowBytes);
      inflated = inflateSync(joined, { maxOutputLength: expected + 1 });
      if (inflated.length !== expected) {
        return fail(`IDAT inflates to ${inflated.length} bytes, expected ${expected} for ${width}x${height}`);
      }
      const stride = 1 + rowBytes;
      for (let y = 0; y < height; y++) {
        const filter = inflated[y * stride]!;
        if (filter > 4) {
          return fail(`invalid PNG scanline filter ${filter} on row ${y} (valid filter types are 0-4) — pixel stream is not decodable`);
        }
      }
    } else {
      // Adam7: seven passes, each with its own sub-image dimensions and
      // scanlines. Compute the exact expected layout, require an exact
      // inflate, and validate every pass scanline's filter byte.
      // Passes are [xStart, yStart, xStep, yStep] per the PNG spec:
      // (0,0,8,8) (4,0,8,8) (0,4,4,8) (2,0,4,4) (0,2,2,4) (1,0,2,2) (0,1,1,2).
      const passes: Array<[number, number, number, number]> = [
        [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
      ];
      const layout = passes.map(([xStart, yStart, xStep, yStep]) => {
        const pw = width > xStart ? Math.ceil((width - xStart) / xStep) : 0;
        const ph = height > yStart ? Math.ceil((height - yStart) / yStep) : 0;
        const rowBytes = pw === 0 || ph === 0 ? 0 : rowBytesFor(pw);
        return { pw, ph, rowBytes, stride: 1 + rowBytes, bytes: pw === 0 || ph === 0 ? 0 : ph * (1 + rowBytes) };
      });
      const expected = layout.reduce((sum, p) => sum + p.bytes, 0);
      if (expected === 0) return fail("Adam7 IDAT layout is empty for these dimensions");
      inflated = inflateSync(joined, { maxOutputLength: expected + 1 });
      if (inflated.length !== expected) {
        return fail(`IDAT inflates to ${inflated.length} bytes, expected ${expected} for Adam7 ${width}x${height} (undersized or oversized interlaced pixel stream)`);
      }
      let offset = 0;
      for (let passIdx = 0; passIdx < layout.length; passIdx++) {
        const p = layout[passIdx]!;
        for (let r = 0; r < p.ph; r++) {
          const filter = inflated[offset]!;
          if (filter > 4) {
            return fail(`invalid PNG scanline filter ${filter} in Adam7 pass ${passIdx + 1} row ${r} (valid filter types are 0-4) — pixel stream is not decodable`);
          }
          offset += p.stride;
        }
      }
      if (offset !== inflated.length) {
        return fail(`Adam7 scanline layout consumed ${offset} bytes, expected ${inflated.length}`);
      }
    }
  } catch (err) {
    // inflateSync throws on corrupt/truncated streams and on maxOutputLength.
    return fail(`IDAT does not inflate (${err instanceof Error ? err.message : String(err)})`);
  }
  return { ok: true, width, height };
}

type TackBundleValidation =
  | {
      ok: true;
      bundleRoot: string;
      files: string[];
      desktop: string[];
      phone: string[];
      references: string[];
      comparison: string;
      manifest: string;
      comparisonText: string;
    }
  | { ok: false; reason: string };

function collectManifestFacts(value: unknown, shaFields: Set<string>, expiries: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectManifestFacts(item, shaFields, expiries);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (["headsha", "head_sha", "sha", "commitsha", "commit_sha", "commit", "head", "revision"].includes(lower) && typeof entry === "string" && /^[0-9a-f]{40}$/i.test(entry.trim())) {
      shaFields.add(entry.trim().toLowerCase());
    } else if (["expiresat", "expires_at", "expiry", "expires"].includes(lower) && (typeof entry === "string" || typeof entry === "number")) {
      expiries.push(String(entry));
    }
    collectManifestFacts(entry, shaFields, expiries);
  }
}

/**
 * Validates one downloaded Tack bundle against the reviewed head. Pure over
 * the filesystem (tests fake the download). Any symlink, oversize bundle,
 * non-PNG capture, missing viewport/reference/comparison/manifest, or
 * SHA-mismatched manifest/comparison rejects the whole bundle.
 */
export function validateTackVisualBundle(opts: {
  destDir: string;
  headSha: string;
}): TackBundleValidation {
  const head = opts.headSha.trim().toLowerCase();
  const fail = (reason: string): TackBundleValidation => ({ ok: false, reason });
  // Walk with lstat: symlinks anywhere make the archive unsafe (rejected,
  // never followed), as do oversize file counts/bytes.
  const relFiles: string[] = [];
  let totalBytes = 0;
  const walk = (dir: string, prefix: string): string | null => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return `Tack visual archive is unreadable at ${prefix || "."}`;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) return `Tack visual archive is unsafe: it contains a symlink (${rel})`;
      if (entry.isDirectory()) {
        const err = walk(full, rel);
        if (err) return err;
      } else if (entry.isFile()) {
        let size: number;
        try {
          size = fs.lstatSync(full).size;
        } catch {
          return `Tack visual archive is unreadable at ${rel}`;
        }
        totalBytes += size;
        relFiles.push(rel);
        if (relFiles.length > TACK_BUNDLE_MAX_FILES) return `Tack visual archive is unsafe: too many files (>${TACK_BUNDLE_MAX_FILES})`;
        if (totalBytes > TACK_BUNDLE_MAX_BYTES) return `Tack visual archive is unsafe: oversize (>${TACK_BUNDLE_MAX_BYTES} bytes)`;
      } else {
        return `Tack visual archive is unsafe: non-regular entry (${rel})`;
      }
    }
    return null;
  };
  const walkError = walk(opts.destDir, "");
  if (walkError) return fail(walkError);
  if (relFiles.length === 0) return fail("Tack visual archive is incomplete: it contains no files");

  // A single top-level directory wraps the bundle (upload-artifact of a dir).
  let bundleRoot = opts.destDir;
  let files = relFiles;
  const topLevelDirs = new Set(relFiles.map((f) => f.split("/")[0]!));
  const hasTopLevelFile = relFiles.some((f) => !f.includes("/"));
  if (!hasTopLevelFile && topLevelDirs.size === 1) {
    const only = [...topLevelDirs][0]!;
    bundleRoot = path.join(opts.destDir, only);
    files = relFiles.map((f) => f.slice(only.length + 1));
  }

  const abs = (rel: string) => path.join(bundleRoot, ...rel.split("/"));
  const isReference = (rel: string) => TACK_REFERENCE_RE.test(rel);
  // PNGs only: a JPEG/WebP capture or reference never counts toward the
  // bundle (the contract requires readable PNGs), so any non-PNG image in
  // the archive rejects it outright rather than being silently counted.
  const images = files.filter((f) => TACK_IMAGE_RE.test(f));
  for (const rel of images) {
    if (!TACK_PNG_RE.test(rel)) {
      return fail(`Tack visual archive is incomplete: ${rel} is not a readable PNG — captures and references must be PNG (JPEG/WebP never counts)`);
    }
  }
  // Every PNG must be decodable and its IHDR dimensions must agree with any
  // viewport its name advertises (1440x900 / 390x844).
  const pngDims = new Map<string, { width: number; height: number }>();
  for (const rel of images) {
    const inspected = inspectPng(abs(rel));
    if (!inspected.ok) {
      return fail(`Tack visual archive is incomplete: ${rel} is not a readable PNG (${inspected.reason})`);
    }
    pngDims.set(rel, { width: inspected.width, height: inspected.height });
    const advertised = TACK_DESKTOP_RE.test(rel)
      ? TACK_DESKTOP_DIMS
      : TACK_PHONE_RE.test(rel)
        ? TACK_PHONE_DIMS
        : null;
    if (advertised && (inspected.width !== advertised.width || inspected.height !== advertised.height)) {
      return fail(
        `Tack visual archive is incomplete: ${rel} advertises ${advertised.width}x${advertised.height} but is actually ${inspected.width}x${inspected.height} — dimension mismatch`
      );
    }
  }
  const hasDims = (rel: string, dims: { width: number; height: number }) => {
    const d = pngDims.get(rel);
    return d?.width === dims.width && d?.height === dims.height;
  };
  const captures = images.filter((f) => !isReference(f));
  const desktop = captures.filter((f) => hasDims(f, TACK_DESKTOP_DIMS));
  const phone = captures.filter((f) => hasDims(f, TACK_PHONE_DIMS));
  const references = images.filter((f) => isReference(f));
  // A desktop AND phone reference pair is required — a single (e.g.
  // phone-only) reference bundle is incomplete.
  const referenceDesktop = references.filter((f) => hasDims(f, TACK_DESKTOP_DIMS));
  const referencePhone = references.filter((f) => hasDims(f, TACK_PHONE_DIMS));
  const missing: string[] = [];
  if (desktop.length === 0) missing.push("1440x900 desktop capture");
  if (phone.length === 0) missing.push("390x844 phone capture");
  if (referenceDesktop.length === 0) missing.push("1440x900 mock reference image");
  if (referencePhone.length === 0) missing.push("390x844 mock reference image");
  if (missing.length > 0) return fail(`Tack visual archive is incomplete: missing ${missing.join(", ")}`);

  const byBasename = (name: string) =>
    files
      .filter((f) => f.split("/").pop()!.toLowerCase() === name)
      .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
  const comparison = byBasename("comparison.md");
  if (!comparison) return fail("Tack visual archive is incomplete: missing comparison.md");
  let comparisonRaw: string;
  try {
    comparisonRaw = fs.readFileSync(abs(comparison), "utf8").slice(0, 128 * 1024);
  } catch {
    return fail("Tack visual archive is incomplete: comparison.md is unreadable");
  }
  if (!comparisonRaw.toLowerCase().includes(head)) {
    return fail(`Tack visual comparison.md does not name this head (${opts.headSha.slice(0, 8)}) — a comparison for another SHA never counts`);
  }

  const manifestCandidates = files
    .filter((f) => f.split("/").pop()!.toLowerCase().startsWith("manifest"))
    .sort((a, b) => Number(!a.toLowerCase().endsWith(".json")) - Number(!b.toLowerCase().endsWith(".json")) || a.split("/").length - b.split("/").length || a.localeCompare(b));
  const manifest = manifestCandidates[0];
  if (!manifest) return fail("Tack visual archive is incomplete: missing manifest");
  let manifestRaw: string;
  try {
    manifestRaw = fs.readFileSync(abs(manifest), "utf8").slice(0, 256 * 1024);
  } catch {
    return fail("Tack visual archive is incomplete: manifest is unreadable");
  }
  if (manifest.toLowerCase().endsWith(".json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifestRaw);
    } catch {
      return fail("Tack visual manifest is mismatched: manifest.json is not valid JSON");
    }
    const shaFields = new Set<string>();
    const expiries: string[] = [];
    collectManifestFacts(parsed, shaFields, expiries);
    const mismatched = [...shaFields].filter((s) => s !== head);
    if (mismatched.length > 0 || !shaFields.has(head)) {
      return fail(
        `Tack visual manifest is mismatched: it pins ${[...shaFields].map((s) => s.slice(0, 8)).join(", ") || "no head SHA"} instead of this head (${opts.headSha.slice(0, 8)}) — a manifest for another SHA never counts`
      );
    }
    for (const expiry of expiries) {
      const at = Date.parse(expiry);
      if (Number.isFinite(at) && at <= Date.now()) {
        return fail(`Tack visual archive is expired (manifest expiry ${expiry} has passed) — route this infrastructure gap to CI or the operator`);
      }
    }
  } else if (!manifestRaw.toLowerCase().includes(head)) {
    return fail(`Tack visual manifest is mismatched: it does not name this head (${opts.headSha.slice(0, 8)})`);
  }

  return {
    ok: true,
    bundleRoot,
    files,
    desktop,
    phone,
    references,
    comparison,
    manifest,
    comparisonText: comparisonRaw.trim().slice(0, TACK_COMPARISON_MAX_CHARS),
  };
}

/**
 * NOT-1578: resolves Tack's exact-head ci.yml visual bundle for one reviewer
 * attempt. Supplemental only — see the section header above. Recognized only
 * for UI work (a `src/web/pages.ts` change or a ci.yml publishing the
 * v5-shell archive); anything else is `not_applicable` and records nothing.
 * Never throws; every fault resolves to `unavailable` with a factual reason
 * and stages nothing.
 */
export async function resolveTackVisualEvidence(opts: {
  issueId: string;
  workerSessionId?: string | null;
  worktreePath: string;
  baseSha: string;
  headSha: string;
  changedFiles: readonly string[] | null;
  /** The PR repository (`owner/repo` slug or checkout path): the ci.yml run
   * is resolved in exactly this repository. */
  expectedRepo?: string | null;
  github: GithubAdapter;
  fetcher?: VisualEvidenceFetcher | null;
}): Promise<ResolvedTackVisualEvidence> {
  const base = { headSha: opts.headSha, baseSha: opts.baseSha };
  const artifactName = tackVisualArtifactName(opts.headSha);
  const expectedSlug = parseRepoSlug(opts.expectedRepo);
  const repoLabel = expectedSlug ?? (opts.expectedRepo?.trim() || null);
  const notApplicable = (): ResolvedTackVisualEvidence => ({
    ...base, state: "not_applicable", runId: null, artifactName, repo: repoLabel,
    reason: null, staged: null, captures: { desktop: [], phone390x844: [] },
    references: [], comparisonPath: null, manifestPath: null, comparisonText: null, files: [],
  });
  const unavailable = (reason: string, runId: number | null = null): ResolvedTackVisualEvidence => ({
    ...base, state: "unavailable", runId, artifactName, repo: repoLabel,
    reason, staged: null, captures: { desktop: [], phone390x844: [] },
    references: [], comparisonPath: null, manifestPath: null, comparisonText: null, files: [],
  });
  const record = (resolved: ResolvedTackVisualEvidence): void => {
    try {
      createIssueArtifact({
        issueId: opts.issueId,
        workerSessionId: opts.workerSessionId ?? null,
        kind: TACK_VISUAL_EVIDENCE_ARTIFACT_KIND,
        content: {
          headSha: resolved.headSha, baseSha: resolved.baseSha, state: resolved.state,
          runId: resolved.runId, artifactName: resolved.artifactName, repo: resolved.repo,
          reason: resolved.reason, files: resolved.files,
          captures: resolved.captures, references: resolved.references,
          comparisonPath: resolved.comparisonPath, manifestPath: resolved.manifestPath,
        },
        blobPath: null,
        author: "system",
      });
    } catch (err) {
      console.error("[coordinator] tack visual evidence record failed", { issueId: opts.issueId, err });
    }
  };
  try {
    if (opts.changedFiles === null) return notApplicable();
    const recognized = isTackVisualShellChange({ worktreePath: opts.worktreePath, changedFiles: opts.changedFiles });
    if (!recognized) return notApplicable();
    const requirement = reviewerVisualReviewRequirement({
      acceptanceCriteria: "",
      changedFiles: opts.changedFiles,
      repoHasWebSurface: true,
    });
    const touchesUi =
      isUiAffectingChange(opts.changedFiles) ||
      requirement.visualChangedPaths.length > 0 ||
      opts.changedFiles.some((f) => normalizeChangedPath(f) === "src/web/pages.ts");
    if (!touchesUi) return notApplicable();

    // Never reuse prior files: any earlier Tack staging for this worktree is
    // removed before this attempt resolves, whatever the outcome below.
    fs.rmSync(tackStagingDir(opts.worktreePath), { recursive: true, force: true });

    const done = (resolved: ResolvedTackVisualEvidence): ResolvedTackVisualEvidence => {
      record(resolved);
      return resolved;
    };

    if (!/^[0-9a-f]{40}$/i.test(opts.headSha.trim())) {
      return done(unavailable(`reviewed head ${JSON.stringify(opts.headSha)} is not a full 40-hex SHA — no exact-head Tack bundle can be resolved for it`));
    }
    const mismatch = tackRepoMismatchReason(opts.worktreePath, opts.expectedRepo);
    if (mismatch) return done(unavailable(mismatch));

    const fetcher = opts.fetcher ?? githubVisualEvidenceFetcher(opts.github);
    const findRun = fetcher?.findRunForHeadForWorkflow;
    if (!fetcher || !findRun) {
      return done(unavailable("Tack ci.yml run lookup is unavailable through the configured GitHub access"));
    }
    let run: WorkflowRunInfo | null;
    try {
      run = await findRun.call(fetcher, {
        cwd: opts.worktreePath,
        workflow: TACK_VISUAL_WORKFLOW_FILE,
        headSha: opts.headSha,
        ...(expectedSlug ? { repo: expectedSlug } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return done(unavailable(`Tack ci.yml run lookup failed: ${truncateReason(message)}`));
    }
    if (!run) {
      return done(unavailable(`no successful ci.yml run found for head ${opts.headSha.slice(0, 8)}${expectedSlug ? ` in ${expectedSlug}` : ""} — the visual shell screenshots job may not have run for this push`));
    }
    if (run.headSha !== opts.headSha) {
      return done(
        unavailable(
          `newest ci.yml run targets ${run.headSha.slice(0, 8)} instead of this head — a stale or merge SHA run never counts as exact-head evidence`,
          run.databaseId
        )
      );
    }
    const status = (run.status ?? "").toLowerCase();
    const conclusion = (run.conclusion ?? "").toLowerCase();
    if (status !== "completed") {
      return done(unavailable(`ci.yml run ${run.databaseId} for this head has not completed (status ${status || "unknown"})`, run.databaseId));
    }
    if (conclusion === "skipped") {
      return done(unavailable(`ci.yml run ${run.databaseId} for this head was skipped — it captured no screenshots`, run.databaseId));
    }
    if (!SUCCESS_CONCLUSIONS.has(conclusion)) {
      return done(
        unavailable(
          FAILED_CONCLUSIONS.has(conclusion)
            ? `ci.yml run ${run.databaseId} for this head concluded ${conclusion} — its screenshots are unusable`
            : `ci.yml run ${run.databaseId} for this head concluded ${conclusion || "without a conclusion"} — not a usable success`,
          run.databaseId
        )
      );
    }

    const storeDir = visualEvidenceStoreDir(opts.issueId, opts.headSha);
    const destDir = path.join(storeDir, "tack-ci-download");
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });
    try {
      await fetcher.downloadArtifact({ cwd: opts.worktreePath, runId: run.databaseId, name: artifactName, destDir });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return done(unavailable(`could not download ${artifactName} from ci.yml run ${run.databaseId} (${truncateReason(message)}) — the archive may have expired`, run.databaseId));
    }
    normalizeDownloadedLayout(destDir, artifactName);
    const validation = validateTackVisualBundle({ destDir, headSha: opts.headSha });
    if (!validation.ok) return done(unavailable(validation.reason, run.databaseId));

    const stagedDir = tackStagingDir(opts.worktreePath);
    try {
      copyTreeReadOnly(validation.bundleRoot, stagedDir);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return done(unavailable(`ci.yml run ${run.databaseId} bundle downloaded but could not be staged for the reviewer: ${truncateReason(message)}`, run.databaseId));
    }
    return done({
      ...base,
      state: "available",
      runId: run.databaseId,
      artifactName,
      repo: repoLabel,
      reason: null,
      staged: { stagedDir },
      captures: { desktop: validation.desktop, phone390x844: validation.phone },
      references: validation.references,
      comparisonPath: validation.comparison,
      manifestPath: validation.manifest,
      comparisonText: validation.comparisonText || null,
      files: validation.files,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const resolved = unavailable(`Tack visual evidence resolution failed: ${truncateReason(message)}`);
    record(resolved);
    return resolved;
  }
}
