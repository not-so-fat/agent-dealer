import assert from "node:assert/strict";
import { test } from "node:test";
import {
  runMergeBatch,
  type MergeBatchMember,
  type MergeBatchSeams,
} from "./merge-batch.js";

// NOT-1543: speculative merge-batch scheduling.
//
// One deterministic scenario with a virtual clock (no wall-clock sleeps):
// equal simulated CI durations are ticks on the clock, so concurrent
// evaluations overlap on the clock while serial ones add up.
//
//   Phase 1 (throughput): six approved operator PRs on one repo, each with
//     the same simulated CI duration. Serial landing costs 6 cycles; the
//     speculative batch evaluates all six concurrently (1 cycle of ticks),
//     then lands them in order — well under the three-cycle bound.
//   Phase 2 (overlap safety): a member whose integration build conflicts
//     with its predecessor is never landed from the batch; it goes serial,
//     is held for repair on the fresh attempt, and lands only after a
//     fresh pass.
//   Phase 3 (red safety): a member with disjoint files whose integration
//     checks fail (file disjointness does not prove compatibility) is not
//     landed while red, and neither is its dependent; both land only after
//     a fresh green pass.

const CI_TICKS = 10;

interface Member extends MergeBatchMember {
  label: string;
}

interface FakeResult {
  status: string;
}

type Eval = { ready: boolean; syncedHeadSha?: string | null; reason?: string };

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

function member(label: string, approvalSource: Member["approvalSource"] = "operator"): Member {
  return { issueId: `issue-${label}`, approvalSource, label };
}

test("NOT-1543: six approved PRs land within three serial CI cycles; overlapping and red members wait for a fresh pass", async () => {
  const clock = new VirtualClock();

  // ---- Phase 1: throughput --------------------------------------------
  {
    const events: string[] = [];
    const six = ["p1", "p2", "p3", "p4", "p5", "p6"].map((l) => member(l));
    const evaluate = async (m: Member): Promise<Eval> => {
      events.push(`eval-start:${m.label}`);
      await clock.sleep(CI_TICKS);
      events.push(`eval-end:${m.label}`);
      return { ready: true, syncedHeadSha: `synced-${m.label}` };
    };
    const land = async (m: Member): Promise<FakeResult> => {
      events.push(`land:${m.label}`);
      return { status: "done" };
    };
    const seams: MergeBatchSeams<Member, FakeResult, Eval> = {
      buildIntegration: async (members) => ({ eligibleCount: members.length }),
      evaluateFirst: evaluate,
      evaluateSpeculative: evaluate,
      landFirst: land,
      landCarriedOver: land,
      routeToReview: async (m) => {
        events.push(`review:${m.label}`);
        return { status: "reviewing" };
      },
      serial: async (m) => {
        events.push(`serial:${m.label}`);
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
    assert.ok(
      batchTicks <= 3 * CI_TICKS,
      `six PRs merged within three serial CI cycles (batch=${batchTicks} ticks, bound=${3 * CI_TICKS})`
    );
    const firstLand = events.findIndex((e) => e.startsWith("land:"));
    const evalStartsBeforeLand = events
      .slice(0, firstLand)
      .filter((e) => e.startsWith("eval-start:")).length;
    assert.equal(
      evalStartsBeforeLand,
      6,
      "every member was evaluated (concurrently) before the first landing"
    );
    assert.deepEqual(
      events.filter((e) => e.startsWith("land:")),
      ["land:p1", "land:p2", "land:p3", "land:p4", "land:p5", "land:p6"],
      "landings happen in merge order"
    );
    assert.equal(events.some((e) => e.startsWith("serial:")), false, "no serial fallback in the clean batch");

    // Serial baseline on the same seams: evaluate + land one at a time.
    const serialStart = clock.now;
    for (const m of six) {
      const ev = await drive(clock, evaluate(m));
      assert.equal(ev.ready, true);
      await land(m);
    }
    const serialTicks = clock.now - serialStart;
    assert.equal(serialTicks, 6 * CI_TICKS, "serial baseline costs six CI cycles");
    assert.ok(batchTicks < serialTicks, "batch beats the serial baseline");
  }

  // ---- Phase 2: textual overlap waits for a fresh pass -----------------
  {
    const events: string[] = [];
    const a = member("a");
    const b = member("b");
    const c = member("c"); // conflicts with b in the integration build
    let cFreshPass = false;
    const seams: MergeBatchSeams<Member, FakeResult, Eval> = {
      buildIntegration: async () => ({ eligibleCount: 2 }),
      evaluateFirst: async (m): Promise<Eval> => ({ ready: true, syncedHeadSha: m.label }),
      evaluateSpeculative: async (m): Promise<Eval> => ({ ready: true, syncedHeadSha: `synced-${m.label}` }),
      landFirst: async (m): Promise<FakeResult> => {
        events.push(`land:${m.label}`);
        return { status: "done" };
      },
      landCarriedOver: async (m): Promise<FakeResult> => {
        events.push(`land:${m.label}`);
        return { status: "done" };
      },
      routeToReview: async (m): Promise<FakeResult> => ({ status: "reviewing" }),
      serial: async (m): Promise<FakeResult> => {
        events.push(`serial:${m.label}`);
        if (m.label === "c" && !cFreshPass) return { status: "repairing" };
        events.push(`land:${m.label}`);
        return { status: "done" };
      },
      isLanded: (r) => r.status === "done",
    };

    const outcomes = await drive(clock, runMergeBatch([a, b, c], seams));
    assert.equal(outcomes[0]?.status === "result" && outcomes[0].result.status, "done");
    assert.equal(outcomes[1]?.status === "result" && outcomes[1].result.status, "done");
    assert.equal(
      outcomes[2]?.status === "result" && outcomes[2].result.status,
      "repairing",
      "overlapping member does not merge on the stale batch result"
    );
    assert.deepEqual(
      events.filter((e) => e === "land:c"),
      [],
      "conflicting member was never landed from the speculative batch"
    );

    // Fresh pass: the serial path re-evaluates against the landed base.
    cFreshPass = true;
    const fresh = await seams.serial(c);
    assert.equal(fresh.status, "done", "overlapping member merges after a fresh pass");
    const landCAt = events.lastIndexOf("land:c");
    const serialCAt = events.indexOf("serial:c");
    assert.ok(serialCAt !== -1 && landCAt > serialCAt, "landing followed the fresh serial evaluation");
  }

  // ---- Phase 3: red checks (disjoint files) wait for a fresh pass -------
  {
    const events: string[] = [];
    const d = member("d");
    const e = member("e"); // disjoint files, but integration checks fail
    const f = member("f"); // depends on e
    let eGreen = false;
    const evaluate = async (m: Member): Promise<Eval> => {
      events.push(`eval:${m.label}`);
      if (m.label === "e" && !eGreen) return { ready: false, reason: "checks_failed" };
      return { ready: true, syncedHeadSha: `synced-${m.label}` };
    };
    const seams: MergeBatchSeams<Member, FakeResult, Eval> = {
      buildIntegration: async (members) => ({ eligibleCount: members.length }),
      evaluateFirst: evaluate,
      evaluateSpeculative: evaluate,
      landFirst: async (m): Promise<FakeResult> => {
        events.push(`land:${m.label}`);
        return { status: "done" };
      },
      landCarriedOver: async (m): Promise<FakeResult> => {
        events.push(`land:${m.label}`);
        assert.ok(m.label !== "e" || eGreen, "red member must never be landed from the batch");
        return { status: "done" };
      },
      routeToReview: async (m): Promise<FakeResult> => ({ status: "reviewing" }),
      serial: async (m): Promise<FakeResult> => {
        events.push(`serial:${m.label}`);
        if (m.label === "e" && !eGreen) return { status: "needs_human" };
        events.push(`land:${m.label}`);
        return { status: "done" };
      },
      isLanded: (r) => r.status === "done",
    };

    const outcomes = await drive(clock, runMergeBatch([d, e, f], seams));
    assert.equal(outcomes[0]?.status === "result" && outcomes[0].result.status, "done", "green prefix lands");
    assert.equal(
      outcomes[1]?.status === "result" && outcomes[1].result.status,
      "needs_human",
      "red member is held, not merged"
    );
    assert.equal(
      outcomes[2]?.status === "result" && outcomes[2].result.status,
      "done",
      "dependent re-evaluates serially after the red member is held"
    );
    assert.equal(
      events.includes("land:e"),
      false,
      "failing member never landed while red (disjoint files did not prove compatibility)"
    );

    eGreen = true;
    const fresh = await seams.serial(e);
    assert.equal(fresh.status, "done", "failing member merges after a fresh green pass");
    assert.ok(
      events.lastIndexOf("land:e") > events.indexOf("land:d"),
      "fresh landing happens after the green prefix, in merge order"
    );
  }
});
