import assert from "node:assert/strict";
import { test } from "node:test";
import {
  runMergeBatch,
  type MergeBatchMember,
  type MergeBatchSeams,
  type StackEvaluation,
} from "./merge-batch.js";

// NOT-1543: speculative merge-batch scheduling (scratch-stack design).
//
// One deterministic scenario with a virtual clock (no wall-clock sleeps):
// a simulated CI cycle is a fixed number of ticks on the clock, so one
// stack evaluation costs one cycle however many members it stacks,
// while serial finalizes add up.
//
//   Phase 1 (throughput): six approved PRs on one repo. The batch runs
//     exactly ONE stack evaluation (one CI cycle) and lands all six in
//     order — within the three-cycle bound, versus six serial cycles.
//   Phase 2 (overlap safety): a member that textually conflicts with
//     its predecessor makes every stack containing both fail the build;
//     bisect isolates it, it alone goes serial (held for repair on the
//     fresh attempt), and the rebuilt stack without it lands. It merges
//     only after a fresh pass.
//   Phase 3 (red safety): a member with disjoint files whose stack
//     checks fail (disjointness does not prove compatibility) is
//     isolated by bisect, never landed while red, while the rebuilt
//     stack without it lands; it merges only after a fresh green pass.
//
// The production-wiring counterpart (real git integration build, real
// ready gate + landing-tree checks, real finalize) is the NOT-1543
// test in auto-merge.integration.test.ts; this file pins the scheduler
// arithmetic deterministically.

const CI_TICKS = 10;

interface Member extends MergeBatchMember {
  label: string;
}

interface FakeResult {
  status: string;
}

/** Deterministic virtual clock: sleepers wake only when the test drives time. */
class VirtualClock {
  now = 0;
  waiters: Array<{ at: number; res: () => void }> = [];

  sleep(ticks: number): Promise<void> {
    return new Promise((res) => this.waiters.push({ at: this.now + ticks, res }));
  }
}

async function flushTurns(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
}

async function drive<T>(clock: VirtualClock, p: Promise<T>): Promise<T> {
  let settled = false;
  let value: T | undefined;
  let error: unknown;
  void p.then(
    (v) => {
      settled = true;
      value = v;
    },
    (e) => {
      settled = true;
      error = e;
    }
  );
  for (let guard = 0; guard < 10_000 && !settled; guard++) {
    if (clock.waiters.length === 0) {
      await flushTurns();
      continue;
    }
    const at = Math.min(...clock.waiters.map((w) => w.at));
    clock.now = Math.max(clock.now, at);
    const due = clock.waiters.filter((w) => w.at <= clock.now);
    clock.waiters = clock.waiters.filter((w) => w.at > clock.now);
    for (const w of due) w.res();
    await flushTurns();
  }
  assert.ok(settled, "virtual-clock drive settled the batch promise");
  if (error) throw error;
  return value as T;
}

function member(label: string): Member {
  return { issueId: `issue-${label}`, label };
}

const labels = (ms: readonly Member[]): string => ms.map((m) => m.label).join(",");

test("NOT-1543: six approved PRs land on one stack CI cycle; overlapping and red members wait for a fresh pass", async () => {
  const clock = new VirtualClock();

  // ---- Phase 1: throughput --------------------------------------------
  {
    const events: string[] = [];
    const six = ["p1", "p2", "p3", "p4", "p5", "p6"].map(member);
    const stackCalls: string[] = [];
    const seams: MergeBatchSeams<Member, FakeResult> = {
      evaluateStack: async (ms): Promise<StackEvaluation> => {
        stackCalls.push(labels(ms));
        events.push(`eval-start:${labels(ms)}`);
        await clock.sleep(CI_TICKS);
        events.push(`eval-end:${labels(ms)}`);
        return { verdict: "pass", scratchHeadSha: "scratch-p1..p6" };
      },
      finalize: async (m, mode): Promise<FakeResult> => {
        events.push(`${mode}:${m.label}`);
        return { status: "done" };
      },
      isLanded: (r) => r.status === "done",
    };

    const start = clock.now;
    const outcomes = await drive(clock, runMergeBatch(six, seams));
    const batchTicks = clock.now - start;

    assert.deepEqual(
      outcomes.map((o) => (o.status === "result" ? o.result.status : "error")),
      ["done", "done", "done", "done", "done", "done"],
      "all six approved PRs merged"
    );
    assert.deepEqual(
      stackCalls,
      ["p1,p2,p3,p4,p5,p6"],
      "exactly one stack CI evaluation for the whole batch (never a per-PR push)"
    );
    assert.ok(
      batchTicks <= 3 * CI_TICKS,
      `six PRs merged within three serial CI cycles (batch=${batchTicks} ticks, bound=${3 * CI_TICKS})`
    );
    assert.equal(batchTicks, CI_TICKS, "the batch spends one CI cycle of wall time");
    assert.deepEqual(
      events.filter((e) => e.startsWith("batch:")),
      ["batch:p1", "batch:p2", "batch:p3", "batch:p4", "batch:p5", "batch:p6"],
      "landings happen in merge order on the stack proof"
    );
    assert.equal(events.some((e) => e.startsWith("serial:")), false, "no serial fallback in the clean batch");

    // Serial baseline on the same clock: one CI cycle per PR.
    const serialStart = clock.now;
    for (const m of six) {
      await drive(clock, seams.evaluateStack([m]));
      await seams.finalize(m, "serial");
    }
    const serialTicks = clock.now - serialStart;
    assert.equal(serialTicks, 6 * CI_TICKS, "serial baseline costs six CI cycles");
    assert.ok(batchTicks < serialTicks, "batch beats the serial baseline");
  }

  // ---- Phase 2: textual overlap is isolated, then fresh pass ---------
  {
    const events: string[] = [];
    const a = member("a");
    const b = member("b");
    const c = member("c"); // conflicts with b: any stack containing both fails to build
    let cFreshPass = false;
    const seams: MergeBatchSeams<Member, FakeResult> = {
      evaluateStack: async (ms): Promise<StackEvaluation> => {
        const ls = ms.map((m) => m.label);
        events.push(`eval:${ls.join(",")}`);
        if (ls.includes("b") && ls.includes("c")) {
          return { verdict: "fail", reason: "integration does not build (conflict)" };
        }
        return { verdict: "pass", scratchHeadSha: `scratch-${ls.join("+")}` };
      },
      finalize: async (m, mode): Promise<FakeResult> => {
        events.push(`${mode}:${m.label}`);
        if (mode === "serial" && m.label === "c" && !cFreshPass) return { status: "repairing" };
        return { status: "done" };
      },
      isLanded: (r) => r.status === "done",
    };

    const outcomes = await drive(clock, runMergeBatch([a, b, c], seams));
    assert.deepEqual(
      outcomes.map((o) => (o.status === "result" ? o.result.status : "error")),
      ["done", "done", "repairing"],
      "conflicting member does not merge on the failed stack result"
    );
    assert.deepEqual(
      events.filter((e) => e === "batch:c"),
      [],
      "conflicting member was never landed from the speculative batch"
    );
    assert.ok(
      events.includes("eval:a,b"),
      "the rebuilt stack without the conflicting member was re-evaluated before landing"
    );
    assert.ok(
      events.indexOf("batch:b") > events.lastIndexOf("eval:a,b"),
      "the rest landed only on the rebuilt stack's fresh pass"
    );

    // Fresh pass: the serial path re-evaluates against the landed base.
    cFreshPass = true;
    const fresh = await seams.finalize(c, "serial");
    assert.equal(fresh.status, "done", "overlapping member merges after a fresh pass");
  }

  // ---- Phase 3: red checks (disjoint files) are isolated -------------
  {
    const events: string[] = [];
    const d = member("d");
    const e = member("e"); // disjoint files, but stack checks fail while !eGreen
    const f = member("f"); // depends on e in the original stack
    let eGreen = false;
    const seams: MergeBatchSeams<Member, FakeResult> = {
      evaluateStack: async (ms): Promise<StackEvaluation> => {
        const ls = ms.map((m) => m.label);
        events.push(`eval:${ls.join(",")}`);
        if (ls.includes("e") && !eGreen) {
          return { verdict: "fail", reason: "stack checks failed" };
        }
        return { verdict: "pass", scratchHeadSha: `scratch-${ls.join("+")}` };
      },
      finalize: async (m, mode): Promise<FakeResult> => {
        events.push(`${mode}:${m.label}`);
        if (mode === "batch") {
          assert.ok(!(m.label === "e" && !eGreen), "red member must never be batch-landed");
          return { status: "done" };
        }
        if (m.label === "e" && !eGreen) return { status: "repairing" };
        return { status: "done" };
      },
      isLanded: (r) => r.status === "done",
    };

    const outcomes = await drive(clock, runMergeBatch([d, e, f], seams));
    assert.deepEqual(
      outcomes.map((o) => (o.status === "result" ? o.result.status : "error")),
      ["done", "repairing", "done"],
      "green prefix and dependent land on the rebuilt stack; the red member is held for its own repair"
    );
    assert.equal(events.includes("batch:e"), false, "failing member never landed while red (disjoint files did not prove compatibility)");
    assert.ok(
      events.indexOf("batch:f") > events.indexOf("eval:d,f"),
      "dependent landed only after the rebuilt (e-free) stack passed"
    );
    assert.ok(
      events.indexOf("serial:e") > events.indexOf("batch:f"),
      "the isolated member's own serial/repair path ran after the rest merged"
    );

    eGreen = true;
    const fresh = await seams.finalize(e, "serial");
    assert.equal(fresh.status, "done", "failing member merges after a fresh green pass");
  }
});
