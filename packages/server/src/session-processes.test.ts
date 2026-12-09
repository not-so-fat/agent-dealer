// packages/server/src/session-processes.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSessionProcesses, readProcessStartTime, terminateSessionProcesses } from "./session-processes.js";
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
    startTimeOf: (pid) => (alive.has(pid) ? "100" : null),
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

test("terminateSessionProcesses still SIGKILLs a known descendant that dropped out of the scan", async () => {
  // 10 = worker CLI (TMPDIR matches), 11 = its child that overrode TMPDIR and ignores
  // SIGTERM. Once 10 exits, 11 is reparented and the env/parent scan no longer finds it.
  const alive = new Set([10, 11]);
  const sent: string[] = [];
  const list = () => (alive.has(10) ? [...alive] : []);
  const result = await terminateSessionProcesses(DIR, {
    graceMs: 30,
    killWaitMs: 30,
    pollMs: 5,
    list,
    startTimeOf: (pid) => (alive.has(pid) ? `start-${pid}` : null),
    kill: (pid, sig) => {
      sent.push(`${sig}:${pid}`);
      if (pid === 10 || sig === "SIGKILL") alive.delete(pid);
    },
  });
  assert.ok(sent.includes("SIGKILL:11"), `the reparented descendant must be SIGKILLed (sent ${sent.join(",")})`);
  assert.deepEqual(result.remaining, []);
  assert.equal(alive.has(11), false);
});

test("terminateSessionProcesses reports a known survivor as remaining, so the dir is kept", async () => {
  const alive = new Set([10, 11]);
  const result = await terminateSessionProcesses(DIR, {
    graceMs: 20,
    killWaitMs: 20,
    pollMs: 5,
    list: () => (alive.has(10) ? [...alive] : []),
    startTimeOf: (pid) => (alive.has(pid) ? `start-${pid}` : null),
    kill: (pid) => {
      if (pid === 10) alive.delete(pid); // 11 survives even SIGKILL (e.g. D state)
    },
  });
  assert.deepEqual(result.remaining, [11]);
});

test("terminateSessionProcesses never signals a remembered pid that was reused", async () => {
  // 20 is discovered, then exits; the kernel hands pid 20 to an unrelated process
  // (different start time) that is not in the session scan.
  let startOf20 = "old";
  let listed = [20];
  const sent: string[] = [];
  const result = await terminateSessionProcesses(DIR, {
    graceMs: 30,
    killWaitMs: 30,
    pollMs: 5,
    list: () => listed,
    startTimeOf: (pid) => (pid === 20 ? startOf20 : null),
    kill: (pid, sig) => {
      sent.push(`${sig}:${pid}`);
      if (sig === "SIGTERM") {
        listed = [];
        startOf20 = "new"; // exited and the pid was reused by a stranger
      }
    },
  });
  assert.deepEqual(sent, ["SIGTERM:20"]);
  assert.deepEqual(result.remaining, []);
});

test("terminateSessionProcesses never signals a listed pid whose identity is unreadable", async () => {
  // The scan lists 40, but its /proc identity cannot be read (it exited between the
  // scan and the read, and the pid may already belong to a stranger).
  const sent: string[] = [];
  const result = await terminateSessionProcesses(DIR, {
    graceMs: 20,
    killWaitMs: 20,
    pollMs: 5,
    list: () => [40],
    startTimeOf: () => null,
    kill: (pid, sig) => {
      sent.push(`${sig}:${pid}`);
    },
  });
  assert.deepEqual(sent, [], "kill is never called without a captured identity");
  assert.deepEqual(result.signalled, []);
  assert.deepEqual(result.remaining, [40], "a still-listed unidentified pid keeps the dir");
});

test("terminateSessionProcesses drops an unidentified pid once the scan no longer lists it", async () => {
  let listed = [41, 42];
  const alive = new Set([42]);
  const sent: string[] = [];
  const result = await terminateSessionProcesses(DIR, {
    graceMs: 20,
    killWaitMs: 20,
    pollMs: 5,
    list: () => listed,
    startTimeOf: (pid) => (alive.has(pid) ? `s${pid}` : null),
    kill: (pid, sig) => {
      sent.push(`${sig}:${pid}`);
      alive.delete(pid);
      listed = [];
    },
  });
  assert.deepEqual(sent, ["SIGTERM:42"]);
  assert.deepEqual(result.remaining, []);
});

test("terminateSessionProcesses honors identities seeded by the caller", async () => {
  const alive = new Set([30]);
  const sent: string[] = [];
  const result = await terminateSessionProcesses(DIR, {
    graceMs: 10,
    killWaitMs: 20,
    pollMs: 5,
    list: () => [], // already invisible to the scan by the time teardown runs
    known: [{ pid: 30, startTime: "s30" }, { pid: 31, startTime: null }],
    startTimeOf: (pid) => (alive.has(pid) ? `s${pid}` : null),
    kill: (pid, sig) => {
      sent.push(`${sig}:${pid}`);
      if (sig === "SIGKILL") alive.delete(pid);
    },
  });
  assert.deepEqual(sent, ["SIGTERM:30", "SIGKILL:30"]);
  assert.deepEqual(result.remaining, []);
});

test("readProcessStartTime reads field 22 and treats zombies and missing pids as gone", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-fakestat-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fields = (state: string) =>
    [state, ...Array.from({ length: 18 }, (_, i) => String(i + 4)), "987654", "0", "0"].join(" ");
  fs.mkdirSync(path.join(root, "7"));
  fs.writeFileSync(path.join(root, "7", "stat"), `7 (we ird) name) ${fields("S")}`);
  fs.mkdirSync(path.join(root, "8"));
  fs.writeFileSync(path.join(root, "8", "stat"), `8 (z) ${fields("Z")}`);
  assert.equal(readProcessStartTime(7, root), "987654");
  assert.equal(readProcessStartTime(8, root), null);
  assert.equal(readProcessStartTime(9, root), null);
  if (fs.existsSync("/proc/self/stat")) {
    assert.match(readProcessStartTime(process.pid) ?? "", /^\d+$/);
  }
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
