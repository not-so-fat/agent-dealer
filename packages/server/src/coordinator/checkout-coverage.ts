// packages/server/src/coordinator/checkout-coverage.ts
//
// NOT-1779: bounded full-file coverage for large pinned checkout reviews.
//
// A reviewer cannot fit a 30,779-line change (or a single 7,257-line script)
// into one tool result, and a capped/truncated single-pass read silently
// leaves the tail unseen — yet the old self-report retry treated an
// empty-findings verdict as complete. This module is the coverage ledger
// the reviewer prompt now mandates:
//
// - reads are planned in bounded ranges (<= REVIEW_READ_CHUNK_LINES lines),
// - only lines actually returned count (a truncated response counts through
//   its last returned line, never the whole requested range),
// - a diff alone never counts as full-file coverage,
// - the ledger pins base/head SHAs and serializes to JSON so findings and
//   covered ranges survive a context boundary (compaction) mid-review,
// - changing the head invalidates prior coverage wholesale,
// - generated, lock and vendored paths keep the existing skim exemption.
//
// Pure and dependency-free so prompts, the verdict parser and tests share
// one definition of "complete".

/** Max lines per bounded file read — safely under typical tool-output caps. */
export const REVIEW_READ_CHUNK_LINES = 200;

export interface RequiredCoverageFile {
  path: string;
  /**
   * Line count at the required side: the pinned head normally, the pinned
   * base for a modified or deleted path (its base content is the reviewable evidence —
   * a truncated deletion diff can never substitute for bounded base reads).
   */
  headLines: number;
  /** Which side's content the ranges refer to. Defaults to "head". */
  side?: "head" | "base";
  /** True when the path is absent at the head (deleted / renamed away). */
  deleted?: boolean;
  /**
   * The line count at the required side could not be computed (the read at
   * the pinned ref failed for a path that exists there). Retained as an
   * explicit uncovered path — never collapsed to a droppable zero — so the
   * review fails closed instead of approving sight-unseen.
   */
  unreadable?: boolean;
}

export interface CoverageRange {
  start: number;
  end: number;
}

export interface CoverageGap {
  path: string;
  side?: "head" | "base";
  ranges: CoverageRange[];
}

export interface PlannedRead {
  path: string;
  side?: "head" | "base";
  range: CoverageRange;
}

export interface CoverageFindingNote {
  fingerprint: string;
  file: string;
  line: number;
}

export interface CheckoutCoverageSnapshot {
  baseSha: string;
  headSha: string;
  complete: boolean;
  files: Array<{ path: string; ranges: CoverageRange[]; side?: "head" | "base" }>;
  gaps: Array<{ path: string; side?: "head" | "base"; start: number; end: number }>;
}

const LOCK_BASENAMES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock",
  "cargo.lock", "go.sum", "poetry.lock", "pdm.lock", "pipfile.lock",
  "composer.lock", "gemfile.lock", "flake.lock",
]);
const EXEMPT_SEGMENTS = new Set([
  "vendor", "vendored", "node_modules", "third_party", "third-party",
  "dist", "build", "generated", "__generated__",
]);

/**
 * Existing exceptions preserved: generated, lock and vendored files may be
 * skimmed by stat instead of read in full. Pure.
 */
export function isCoverageExemptPath(path: string): boolean {
  const normalized = path.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  if (!normalized) return true;
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  const base = segments[segments.length - 1] ?? "";
  if (LOCK_BASENAMES.has(base)) return true;
  if (segments.some((s) => EXEMPT_SEGMENTS.has(s))) return true;
  if (/\.(generated|min)\.[a-z0-9]+$/.test(base)) return true;
  if (base.endsWith(".generated.ts") || base.endsWith(".generated.js")) return true;
  return false;
}

/**
 * The files that must be read in full: every changed text file except the
 * generated/lock/vendored exemptions. Existing paths are read at the head;
 * deleted paths (absent at the head, `baseLines` > 0) are read at the base
 * — a truncated per-path deletion diff has no head ranges to fall back on,
 * so base-side coverage is the only bounded recovery. A path whose line
 * count could not be computed (`unreadable`) is retained explicitly so it
 * stays a visible, fail-closed gap instead of vanishing from coverage.
 */
export function requiredCoverageFiles(
  changed: Array<{
    path: string;
    headLines: number;
    baseLines?: number;
    deleted?: boolean;
    side?: "head" | "base";
    unreadable?: boolean;
  }>
): RequiredCoverageFile[] {
  const required: RequiredCoverageFile[] = [];
  for (const f of changed) {
    if (isCoverageExemptPath(f.path)) continue;
    if (f.unreadable) {
      required.push({ path: f.path, headLines: 0, unreadable: true });
      continue;
    }
    // Reading both versions guarantees recovery of removed lines even
    // when the reviewer cannot tell which diff hunks were truncated.
    const deleted = f.deleted || f.side === "base";
    if (!deleted && f.headLines > 0) required.push({ path: f.path, headLines: f.headLines });
    if (f.baseLines && f.baseLines > 0) {
      required.push({ path: f.path, headLines: f.baseLines, side: "base", ...(deleted ? { deleted: true } : {}) });
    }
  }
  return required;
}

/** Bounded read plan: consecutive ranges of at most `chunkLines` per file. */
export function planBoundedReads(
  files: readonly RequiredCoverageFile[],
  chunkLines: number = REVIEW_READ_CHUNK_LINES
): PlannedRead[] {
  const chunk = Math.max(1, Math.floor(chunkLines));
  const plan: PlannedRead[] = [];
  for (const file of files) {
    for (let start = 1; start <= file.headLines; start += chunk) {
      plan.push({ path: file.path, side: file.side, range: { start, end: Math.min(file.headLines, start + chunk - 1) } });
    }
  }
  return plan;
}

/** Merge overlapping/adjacent 1-based inclusive ranges. */
export function mergeRanges(ranges: readonly CoverageRange[]): CoverageRange[] {
  const sorted = ranges
    .filter((r) => r.end >= r.start && r.start >= 1)
    .map((r) => ({ start: r.start, end: r.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: CoverageRange[] = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  return merged;
}

/** Ranges of [1..total] not covered by `covered` (already merged or not). */
export function uncoveredRanges(total: number, covered: readonly CoverageRange[]): CoverageRange[] {
  if (total <= 0) return [];
  const gaps: CoverageRange[] = [];
  let cursor = 1;
  for (const r of mergeRanges(covered)) {
    if (r.start > cursor) gaps.push({ start: cursor, end: Math.min(r.start - 1, total) });
    cursor = Math.max(cursor, r.end + 1);
    if (cursor > total) break;
  }
  if (cursor <= total) gaps.push({ start: cursor, end: total });
  return gaps;
}

export interface RecordReadOptions {
  side?: "head" | "base";
  /** The tool reported its output was truncated/capped. */
  truncated?: boolean;
  /** Last line actually returned to the reviewer (truncated reads). */
  returnedThroughLine?: number;
  /** Head the read was taken at; a mismatch never counts. */
  headSha?: string;
}

export class CheckoutCoverageTracker {
  readonly baseSha: string;
  readonly headSha: string;
  private readonly files: RequiredCoverageFile[];
  private readonly covered = new Map<RequiredCoverageFile, CoverageRange[]>();
  /** Findings noted during the read — retained across context boundaries. */
  readonly findings: CoverageFindingNote[] = [];

  constructor(input: { baseSha: string; headSha: string; files: readonly RequiredCoverageFile[] }) {
    this.baseSha = input.baseSha;
    this.headSha = input.headSha;
    this.files = input.files.filter(
      (f) => (f.headLines > 0 || f.unreadable === true) && !isCoverageExemptPath(f.path)
    );
  }

  /**
   * Record one bounded file read. Only lines actually returned count: a
   * truncated response counts through `returnedThroughLine` (or nothing,
   * when the cap position is unknown), and a read taken at another head
   * never counts against this pinned head.
   */
  recordFileRead(path: string, range: CoverageRange, options: RecordReadOptions = {}): void {
    if (options.headSha !== undefined && options.headSha !== this.headSha) return;
    const file = this.files.find((f) => f.path === path && (f.side ?? "head") === (options.side ?? "head"));
    if (!file || file.unreadable) return;
    let end = Math.min(range.end, file.headLines);
    if (options.truncated) {
      const through = options.returnedThroughLine;
      if (through === undefined) return;
      end = Math.min(end, through);
    }
    if (end < range.start || range.start < 1) return;
    const ranges = this.covered.get(file) ?? [];
    ranges.push({ start: range.start, end });
    this.covered.set(file, ranges);
  }

  /** A diff read never advances full-file coverage — by design. */
  recordDiff(_path: string): void {
    // Intentionally a no-op for coverage: diffs show changes, not the file.
  }

  noteFinding(note: CoverageFindingNote): void {
    if (!this.findings.some((f) => f.fingerprint === note.fingerprint && f.file === note.file && f.line === note.line)) {
      this.findings.push({ ...note });
    }
  }

  gaps(): CoverageGap[] {
    return this.files
      .map((f) =>
        f.unreadable
          ? // Unknown total: the whole file stays an explicit gap; no
            // claimed range can shrink it (see incompleteReason).
            { path: f.path, ranges: [{ start: 1, end: 1 }] }
          : { path: f.path, ...(f.side ? { side: f.side } : {}), ranges: uncoveredRanges(f.headLines, this.covered.get(f) ?? []) }
      )
      .filter((g) => g.ranges.length > 0);
  }

  isComplete(): boolean {
    return this.gaps().length === 0;
  }

  coveredRanges(file: RequiredCoverageFile): CoverageRange[] {
    return mergeRanges(this.covered.get(file) ?? []);
  }

  /**
   * The fail-closed incomplete-review reason naming the first gap's path
   * and remaining range — shaped to match `incompleteReviewReason`'s
   * "not reviewed: incomplete review" contract. Undefined when complete.
   */
  incompleteReason(): string | undefined {
    const [first] = this.gaps();
    if (!first) return undefined;
    const file = this.files.find((f) => f.path === first.path && f.side === first.side);
    if (file?.unreadable) {
      return `not reviewed: incomplete review — coverage gap: ${first.path} unreadable at head ${this.headSha} (line count could not be computed)`;
    }
    const range = first.ranges[0]!;
    const sideText = file?.side === "base" ? ` at base ${this.baseSha}` : ` at head ${this.headSha}`;
    return `not reviewed: incomplete review — coverage gap: ${first.path} lines ${range.start}-${range.end}${sideText}`;
  }

  /** Human-readable per-path coverage lines for `evidenceAssessment`. */
  evidence(): string {
    return this.files
      .map((f) => {
        if (f.unreadable) return `${f.path} (unreadable — line count could not be computed)`;
        const ranges = this.coveredRanges(f);
        const coveredText = ranges.length
          ? ranges.map((r) => (r.start === r.end ? `${r.start}` : `${r.start}-${r.end}`)).join(",")
          : "(none)";
        const sideText = f.side === "base" ? " at base" : "";
        return `${f.path} ${coveredText} of 1-${f.headLines}${sideText}`;
      })
      .join("; ");
  }

  /** The verdict-contract coverage object for the pinned base/head. */
  coverage(): CheckoutCoverageSnapshot {
    return {
      baseSha: this.baseSha,
      headSha: this.headSha,
      complete: this.isComplete(),
      files: this.files.map((f) => ({
        path: f.path,
        ranges: this.coveredRanges(f),
        ...(f.side === "base" ? { side: "base" as const } : {}),
      })),
      gaps: this.gaps().flatMap((g) => g.ranges.map((r) => ({ path: g.path, side: g.side, start: r.start, end: r.end }))),
    };
  }

  /** Changing the head invalidates all prior coverage and findings notes. */
  withHeadSha(newHeadSha: string, files?: readonly RequiredCoverageFile[]): CheckoutCoverageTracker {
    return new CheckoutCoverageTracker({
      baseSha: this.baseSha,
      headSha: newHeadSha,
      files: files ?? this.files,
    });
  }

  toJSON(): {
    baseSha: string;
    headSha: string;
    files: RequiredCoverageFile[];
    covered: CheckoutCoverageSnapshot["files"];
    findings: CoverageFindingNote[];
  } {
    return {
      baseSha: this.baseSha,
      headSha: this.headSha,
      files: this.files.map((f) => ({ ...f })),
      covered: this.coverage().files,
      findings: this.findings.map((f) => ({ ...f })),
    };
  }

  /** Restore a ledger serialized before a context boundary, then resume. */
  static fromJSON(snapshot: ReturnType<CheckoutCoverageTracker["toJSON"]>): CheckoutCoverageTracker {
    const tracker = new CheckoutCoverageTracker(snapshot);
    for (const { path, side, ranges } of snapshot.covered) {
      for (const range of ranges) tracker.recordFileRead(path, range, { side, headSha: snapshot.headSha });
    }
    for (const finding of snapshot.findings ?? []) tracker.noteFinding(finding);
    return tracker;
  }
}
