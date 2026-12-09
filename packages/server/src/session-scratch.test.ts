// packages/server/src/session-scratch.test.ts
//
// NOT-728: per-session scratch roots — creation, safe removal, keep-flag, startup sweep.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  SESSION_SCRATCH_KEEP_ENV,
  SESSION_SCRATCH_PREFIX,
  ensureSessionScratchDir,
  removeSessionScratchDir,
  sessionScratchDir,
  sweepSessionScratchDirs,
} from "./session-scratch.js";

function makeTmpRoot(t: { after: (fn: () => void) => void }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-scratch-root-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function withEnv(t: { after: (fn: () => void) => void }, key: string, value: string | undefined): void {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

test("ensureSessionScratchDir creates <tmp>/agent-dealer-session-<id> with mode 0700", (t) => {
  const root = makeTmpRoot(t);
  const dir = ensureSessionScratchDir("session-1", root);
  assert.equal(dir, path.join(root, `${SESSION_SCRATCH_PREFIX}session-1`));
  assert.ok(fs.statSync(dir).isDirectory());
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  // Idempotent — a resume or repair attempt reuses the same dir.
  assert.equal(ensureSessionScratchDir("session-1", root), dir);
});

test("ensureSessionScratchDir replaces a symlink at the path instead of following it", (t) => {
  const root = makeTmpRoot(t);
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
  fs.symlinkSync(outside, path.join(root, `${SESSION_SCRATCH_PREFIX}linked`));
  const dir = ensureSessionScratchDir("linked", root);
  assert.ok(fs.lstatSync(dir).isDirectory() && !fs.lstatSync(dir).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "keep");
});

test("ensureSessionScratchDir refuses a preexisting lax dir instead of chmodding and reusing it", (t) => {
  const root = makeTmpRoot(t);
  const dir = path.join(root, `${SESSION_SCRATCH_PREFIX}lax`);
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o777);
  fs.writeFileSync(path.join(dir, "planted.txt"), "planted while writable");
  assert.throws(() => ensureSessionScratchDir("lax", root), /non-private/);
  // Refused, never laundered: the mode and the planted entry are untouched.
  assert.equal(fs.statSync(dir).mode & 0o777, 0o777);
  assert.equal(fs.readFileSync(path.join(dir, "planted.txt"), "utf8"), "planted while writable");
});

test("ensureSessionScratchDir refuses a path occupied by a regular file", (t) => {
  const root = makeTmpRoot(t);
  const file = path.join(root, `${SESSION_SCRATCH_PREFIX}file`);
  fs.writeFileSync(file, "not a dir");
  assert.throws(() => ensureSessionScratchDir("file", root), /non-directory/);
  assert.equal(fs.readFileSync(file, "utf8"), "not a dir");
});

test("ensureSessionScratchDir replaces a symlink to an outside dir without chmodding the target", (t) => {
  const root = makeTmpRoot(t);
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.chmodSync(outside, 0o755);
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
  fs.symlinkSync(outside, path.join(root, `${SESSION_SCRATCH_PREFIX}linked-dir`));
  const dir = ensureSessionScratchDir("linked-dir", root);
  assert.ok(fs.lstatSync(dir).isDirectory() && !fs.lstatSync(dir).isSymbolicLink());
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(outside).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "keep");
});

test("ensureSessionScratchDir survives a symlink swapped in between mkdir and chmod", (t) => {
  const root = makeTmpRoot(t);
  const target = path.join(root, `${SESSION_SCRATCH_PREFIX}swapped`);
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.chmodSync(outside, 0o755);
  // Deterministic stand-in for a same-user swap in the mkdir→chmod window: the
  // first mkdir succeeds, then the fresh dir is replaced by a symlink to an
  // outside dir before ensure's open runs. A path-based chmod would follow the
  // link and change the outside target; the descriptor-based setup must unlink
  // the link, re-create the dir, and leave the target untouched.
  const realMkdir = fs.mkdirSync;
  let swapped = false;
  const swapImpl = ((p: fs.PathLike, o?: fs.MakeDirectoryOptions) => {
    const created = (realMkdir as (p: fs.PathLike, o?: fs.MakeDirectoryOptions) => string | undefined)(p, o);
    if (!swapped && String(p) === target) {
      swapped = true;
      fs.rmdirSync(target);
      fs.symlinkSync(outside, target);
    }
    return created;
  }) as unknown as typeof fs.mkdirSync;
  t.mock.method(fs, "mkdirSync", swapImpl);
  const dir = ensureSessionScratchDir("swapped", root);
  assert.equal(swapped, true);
  assert.ok(fs.lstatSync(dir).isDirectory() && !fs.lstatSync(dir).isSymbolicLink());
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(outside).mode & 0o777, 0o755, "the outside target is never chmodded");
});

test("ensureSessionScratchDir refuses a dir owned by another user", (t) => {
  if (typeof process.getuid !== "function") {
    t.skip("uid ownership is unavailable on this platform");
    return;
  }
  const root = makeTmpRoot(t);
  const dir = path.join(root, `${SESSION_SCRATCH_PREFIX}owned`);
  fs.mkdirSync(dir);
  // Our own dir, but the server is suddenly someone else — reuse must fail.
  // (Manual stub: `getuid` is optional on the Process type, so `t.mock.method`
  // cannot target it.)
  const realUid = process.getuid();
  const realGetuid = process.getuid;
  process.getuid = () => realUid + 1;
  t.after(() => {
    process.getuid = realGetuid;
  });
  assert.throws(() => ensureSessionScratchDir("owned", root), /owned by uid/);
  assert.ok(fs.statSync(dir).isDirectory());
});

test("sessionScratchDir rejects ids that could escape the tmp root", () => {
  for (const bad of ["", "..", ".", "a/b", "a\\b", "../x", "a\0b"]) {
    assert.throws(() => sessionScratchDir(bad, os.tmpdir()), /unsafe session scratch id/);
  }
});

test("removeSessionScratchDir removes the dir, unlinks an inner symlink without touching its target, and leaves siblings alone", (t) => {
  const root = makeTmpRoot(t);
  const dir = ensureSessionScratchDir("gone", root);
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "target.txt"), "target");
  fs.symlinkSync(path.join(outside, "target.txt"), path.join(dir, "link.txt"));
  fs.mkdirSync(path.join(dir, "nested"));
  fs.writeFileSync(path.join(dir, "nested", "file.txt"), "x");
  const sibling = path.join(root, "sibling-worktree");
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, "deliverable.txt"), "ship");

  assert.equal(removeSessionScratchDir("gone", root), true);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readFileSync(path.join(outside, "target.txt"), "utf8"), "target");
  assert.equal(fs.readFileSync(path.join(sibling, "deliverable.txt"), "utf8"), "ship");
});

test("removeSessionScratchDir never throws and never touches non-matching paths", (t) => {
  const root = makeTmpRoot(t);
  assert.equal(removeSessionScratchDir("missing", root), false);
  assert.equal(removeSessionScratchDir("../escape", root), false);
  // A file (not a dir) carrying the prefix is left alone.
  const file = path.join(root, `${SESSION_SCRATCH_PREFIX}file`);
  fs.writeFileSync(file, "x");
  assert.equal(removeSessionScratchDir("file", root), false);
  assert.equal(fs.readFileSync(file, "utf8"), "x");
  // A symlink root is left alone.
  const target = path.join(root, "target");
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(root, `${SESSION_SCRATCH_PREFIX}sym`));
  assert.equal(removeSessionScratchDir("sym", root), false);
  assert.ok(fs.lstatSync(path.join(root, `${SESSION_SCRATCH_PREFIX}sym`)).isSymbolicLink());
});

test("AGENT_DEALER_KEEP_SESSION_SCRATCH=1 keeps the dir on remove", (t) => {
  const root = makeTmpRoot(t);
  withEnv(t, SESSION_SCRATCH_KEEP_ENV, "1");
  const dir = ensureSessionScratchDir("kept", root);
  assert.equal(removeSessionScratchDir("kept", root), false);
  assert.ok(fs.existsSync(dir));
});

function makeAgedDir(root: string, name: string, ageMs: number): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(dir, when, when);
  return dir;
}

const HOUR = 60 * 60 * 1000;

test("sweep removes old terminal/unknown orphans and keeps recent, running, and live-pid dirs", (t) => {
  const root = makeTmpRoot(t);
  const oldUnknown = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}unknown-id`, HOUR + 5_000);
  const oldTerminal = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}terminal-id`, HOUR + 5_000);
  const oldDeadPid = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}dead-pid-id`, HOUR + 5_000);
  const recent = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}recent-id`, 60_000);
  const running = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}running-id`, HOUR + 5_000);
  const livePid = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}live-pid-id`, HOUR + 5_000);
  const other = makeAgedDir(root, "unrelated-dir", HOUR + 5_000);

  const result = sweepSessionScratchDirs({
    tmpDir: root,
    now: Date.now(),
    recentMs: HOUR,
    isPidAlive: (pid) => pid === process.pid,
    getSession: (id) => {
      switch (id) {
        case "terminal-id":
          return { status: "done", processPid: null };
        case "dead-pid-id":
          return { status: "failed", processPid: 2 ** 30 };
        case "running-id":
          return { status: "running", processPid: null };
        case "live-pid-id":
          return { status: "failed", processPid: process.pid };
        case "recent-id":
          return { status: "done", processPid: null };
        default:
          return null;
      }
    },
  });

  assert.deepEqual(result.removed.sort(), [oldDeadPid, oldTerminal, oldUnknown].sort());
  assert.ok(result.skipped.includes(recent));
  assert.ok(result.skipped.includes(running));
  assert.ok(result.skipped.includes(livePid));
  assert.equal(fs.existsSync(oldUnknown), false);
  assert.equal(fs.existsSync(oldTerminal), false);
  assert.equal(fs.existsSync(oldDeadPid), false);
  assert.ok(fs.existsSync(recent));
  assert.ok(fs.existsSync(running));
  assert.ok(fs.existsSync(livePid));
  assert.ok(fs.existsSync(other));
});

test("sweep keeps everything under AGENT_DEALER_KEEP_SESSION_SCRATCH=1", (t) => {
  const root = makeTmpRoot(t);
  withEnv(t, SESSION_SCRATCH_KEEP_ENV, "1");
  const orphan = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}orphan`, HOUR + 5_000);
  const result = sweepSessionScratchDirs({ tmpDir: root, now: Date.now(), recentMs: HOUR });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.skipped, [orphan]);
  assert.ok(fs.existsSync(orphan));
});

test("sweep skips non-directories", (t) => {
  const root = makeTmpRoot(t);
  const file = path.join(root, `${SESSION_SCRATCH_PREFIX}not-a-dir`);
  fs.writeFileSync(file, "x");
  const orphan = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}orphan`, HOUR + 5_000);
  const result = sweepSessionScratchDirs({ tmpDir: root, now: Date.now(), recentMs: HOUR });
  assert.deepEqual(result.removed, [orphan]);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.readFileSync(file, "utf8"), "x");
});

test("sweep fails closed when the session lookup throws: the dir is kept, not treated as unknown", (t) => {
  const root = makeTmpRoot(t);
  const orphan = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}orphan`, HOUR + 5_000);
  fs.writeFileSync(path.join(orphan, "evidence.txt"), "keep me");
  const result = sweepSessionScratchDirs({
    tmpDir: root,
    now: Date.now(),
    recentMs: HOUR,
    getSession: () => {
      throw new Error("db gone");
    },
  });
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.skipped, [orphan]);
  assert.equal(fs.readFileSync(path.join(orphan, "evidence.txt"), "utf8"), "keep me");
});

test("NOT-787: sweep keeps an orphan dir that a live process still has as TMPDIR", (t) => {
  const root = makeTmpRoot(t);
  const held = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}held`, HOUR + 5_000);
  const free = makeAgedDir(root, `${SESSION_SCRATCH_PREFIX}free`, HOUR + 5_000);
  const result = sweepSessionScratchDirs({
    tmpDir: root,
    now: Date.now(),
    recentMs: HOUR,
    hasLiveProcesses: (dir) => dir === held,
  });
  assert.deepEqual(result.removed, [free]);
  assert.deepEqual(result.skipped, [held]);
  assert.ok(fs.existsSync(held));
});
