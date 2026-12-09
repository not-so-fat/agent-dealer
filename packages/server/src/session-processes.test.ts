// packages/server/src/session-processes.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSessionProcesses, terminateSessionProcesses } from "./session-processes.js";
import { retireSessionScratch, drainSessionScratchRetirements, ensureSessionScratchDir } from "./session-scratch.js";

const DIR = "/tmp/agent-dealer-session-s1";

function fakeProc(
  t: { after: (fn: () => void) => void },
  procs: Array<{ pid: number; ppid: number; env?: Record<string, string>; state?: string; comm?: string }>
): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-fakeproc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "self"));
  for (const p of procs) {
    const dir = path.join(root, String(p.pid));
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, "stat"),
      `${p.pid} (${p.comm ?? "sh"}) ${p.state ?? "S"} ${p.ppid} ${p.pid} ${p.pid} 0 -1`
    );
    const env = Object.entries(p.env ?? { PATH: "/usr/bin" })
      .map(([k, v]) => `${k}=${v}\0`)
      .join("");
    fs.writeFileSync(path.join(dir, "environ"), env);
  }
  return root;
}

test("listSessionProcesses finds TMPDIR holders, nested TMPDIRs and their descendants only", (t) => {
  const procRoot = fakeProc(t, [
    { pid: 1, ppid: 0, env: { TMPDIR: DIR } }, // init is never a target
    { pid: 100, ppid: 1 }, // Dealer server (self)
    { pid: 200, ppid: 100, env: { TMPDIR: DIR } }, // worker CLI
    { pid: 201, ppid: 200, env: { TMPDIR: "/elsewhere" } }, // child that overrode TMPDIR
    { pid: 300, ppid: 1, env: { TMPDIR: DIR }, comm: "tmux: server" }, // daemonized tmux server
    { pid: 301, ppid: 300, env: { TMP: `${DIR}/nested` } }, // pane, nested TMP
    { pid: 400, ppid: 1, env: { TMPDIR: `${DIR}-other` } }, // sibling session: never
    { pid: 500, ppid: 1, env: { TMPDIR: "/tmp" } }, // leaders: never
    { pid: 501, ppid: 500, env: { TMPDIR: DIR }, state: "Z" }, // zombie: already gone
  ]);
  assert.deepEqual(listSessionProcesses(DIR, { procRoot, uid: null, selfPid: 100 }), [200, 201, 300, 301]);
});

test("listSessionProcesses never returns the server itself or its ancestors", (t) => {
  const procRoot = fakeProc(t, [
    { pid: 10, ppid: 1, env: { TMPDIR: DIR } }, // ancestor of self holding the TMPDIR
    { pid: 11, ppid: 10, env: { TMPDIR: DIR } }, // self
    { pid: 12, ppid: 11, env: { TMPDIR: DIR } }, // a real worker child
  ]);
  assert.deepEqual(listSessionProcesses(DIR, { procRoot, uid: null, selfPid: 11 }), [12]);
});

test("listSessionProcesses returns [] when /proc is unavailable", () => {
  assert.deepEqual(listSessionProcesses(DIR, { procRoot: "/nonexistent-proc-root" }), []);
});

test("terminateSessionProcesses SIGTERMs, then SIGKILLs survivors, and reports what remains", async () => {
  const alive = new Set([1, 2, 3]);
  const sent: string[] = [];
  const result = await terminateSessionProcesses(DIR, {
    graceMs: 30,
    killWaitMs: 30,
    pollMs: 5,
    list: () => [...alive],
    kill: (pid, sig) => {
      sent.push(`${sig}:${pid}`);
      if (sig === "SIGTERM" && pid !== 3) alive.delete(pid); // 3 ignores SIGTERM
      if (sig === "SIGKILL") alive.delete(pid);
    },
  });
  assert.deepEqual(result.remaining, []);
  assert.ok(sent.includes("SIGTERM:3") && sent.includes("SIGKILL:3"));
  assert.ok(!sent.includes("SIGKILL:1") && !sent.includes("SIGKILL:2"));
});

test("retireSessionScratch keeps the dir while a process survives SIGKILL", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-retire-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = ensureSessionScratchDir("stuck", root);
  const order: string[] = [];
  retireSessionScratch("stuck", {
    tmpRoot: root,
    list: () => [4242],
    terminate: async () => {
      order.push("terminate");
      return { signalled: [4242], remaining: [4242] };
    },
  });
  assert.ok(fs.existsSync(dir), "nothing is removed synchronously while processes are live");
  await drainSessionScratchRetirements();
  assert.deepEqual(order, ["terminate"]);
  assert.ok(fs.existsSync(dir), "a SIGKILL survivor keeps the dir for the startup sweep");
});

test("retireSessionScratch removes the dir only after the tree is gone, and only once terminal", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-retire-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = ensureSessionScratchDir("ordered", root);
  let live = [77];
  let dirExistedAtTerminate = false;
  retireSessionScratch("ordered", {
    tmpRoot: root,
    list: () => live,
    terminate: async () => {
      dirExistedAtTerminate = fs.existsSync(dir);
      live = [];
      return { signalled: [77], remaining: [] };
    },
  });
  await drainSessionScratchRetirements();
  assert.equal(dirExistedAtTerminate, true);
  assert.equal(fs.existsSync(dir), false);

  // A rolled-back terminal transition (isTerminal false at teardown time) touches nothing.
  const dir2 = ensureSessionScratchDir("rolled-back", root);
  let terminated = false;
  retireSessionScratch("rolled-back", {
    tmpRoot: root,
    isTerminal: () => false,
    list: () => [88],
    terminate: async () => {
      terminated = true;
      return { signalled: [], remaining: [] };
    },
  });
  await drainSessionScratchRetirements();
  assert.equal(terminated, false);
  assert.ok(fs.existsSync(dir2));
});
