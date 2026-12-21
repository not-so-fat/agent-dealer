// packages/server/src/coordinator/verification-receipt.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  extractVerificationReceiptFromLog,
  formatVerificationReceiptSection,
  isVerificationCommand,
  parseVerificationReceipt,
  receiptForCurrentHead,
  receiptSupersededByFailedChecks,
  shouldCarryVerificationReceipt,
} from "./verification-receipt.js";

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function writeLog(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-receipt-"));
  const logPath = path.join(dir, "session.ndjson");
  fs.writeFileSync(logPath, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return logPath;
}

test("extracts a Claude Bash green suite and pins it to headShaHint", () => {
  const logPath = writeLog([
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "Bash",
            input: { command: "npm run test:unit" },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            is_error: false,
            content: "711/711 tests passed\n",
          },
        ],
      },
    },
  ]);
  const receipt = extractVerificationReceiptFromLog(logPath, { headShaHint: SHA, now: () => "2026-09-17T00:00:00.000Z" });
  assert.ok(receipt);
  assert.equal(receipt!.headSha, SHA);
  assert.equal(receipt!.commands.length, 1);
  assert.equal(receipt!.commands[0]!.outcome, "passed");
  assert.equal(receipt!.commands[0]!.detail, "711/711");
  assert.match(receipt!.commands[0]!.command, /npm run test:unit/);
});

test("extracts Cursor shellToolCall completed with exitCode 0", () => {
  const logPath = writeLog([
    {
      type: "tool_call",
      subtype: "completed",
      tool_call: {
        shellToolCall: {
          args: { command: "npm run typecheck" },
          result: { exitCode: 0, stdout: "ok\n" },
        },
      },
    },
  ]);
  const receipt = extractVerificationReceiptFromLog(logPath, { headShaHint: SHA });
  assert.ok(receipt);
  assert.equal(receipt!.commands[0]!.outcome, "passed");
  assert.match(receipt!.commands[0]!.command, /typecheck/);
});

test("a commit after a green suite invalidates the receipt", () => {
  const logPath = writeLog([
    {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "ok" }],
      },
    },
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "t2",
            name: "Bash",
            input: { command: "git commit -m 'wip'" },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t2", is_error: false, content: "[main abc] wip" }],
      },
    },
  ]);
  assert.equal(extractVerificationReceiptFromLog(logPath, { headShaHint: SHA }), null);
});

test("git -c user.* commit after a green suite invalidates the receipt", () => {
  const logPath = writeLog([
    {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "ok" }],
      },
    },
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "t2",
            name: "Bash",
            input: {
              command: "git -c user.email=agent@test -c user.name=Agent commit -q -m 'wip'",
            },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t2", is_error: false, content: "[main abc] wip" }],
      },
    },
  ]);
  assert.equal(extractVerificationReceiptFromLog(logPath, { headShaHint: SHA }), null);
});

test("git-yubikey-commit after a green suite invalidates the receipt", () => {
  const logPath = writeLog([
    {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm run test:unit" } }],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "# pass 10\n" }],
      },
    },
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "t2",
            name: "Bash",
            input: { command: "git-yubikey-commit -F /tmp/msg.txt" },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t2", is_error: false, content: "[main abc] signed" }],
      },
    },
  ]);
  assert.equal(extractVerificationReceiptFromLog(logPath, { headShaHint: SHA }), null);
});

test("batched parallel tool_use records every verification command and invalidates on batched commit", () => {
  const logPath = writeLog([
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm run typecheck" } },
          { type: "tool_use", id: "t2", name: "Bash", input: { command: "npm run test:unit" } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t1", is_error: false, content: "ok" },
          { type: "tool_result", tool_use_id: "t2", is_error: false, content: "# pass 836\n# fail 0\n" },
        ],
      },
    },
  ]);
  const receipt = extractVerificationReceiptFromLog(logPath, { headShaHint: SHA });
  assert.ok(receipt);
  assert.equal(receipt!.commands.length, 2);
  assert.ok(receipt!.commands.some((c) => /typecheck/.test(c.command)));
  assert.ok(receipt!.commands.some((c) => /test:unit/.test(c.command) && c.detail === "836 passed"));

  const withCommit = writeLog([
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm run test:unit" } },
          {
            type: "tool_use",
            id: "t2",
            name: "Bash",
            input: { command: "git -C . commit -m 'wip'" },
          },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t1", is_error: false, content: "ok" },
          { type: "tool_result", tool_use_id: "t2", is_error: false, content: "[main abc] wip" },
        ],
      },
    },
  ]);
  assert.equal(extractVerificationReceiptFromLog(withCommit, { headShaHint: SHA }), null);
});

test("observed rev-parse SHA that disagrees with tip drops the receipt", () => {
  const logPath = writeLog([
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "t0", name: "Bash", input: { command: "git rev-parse HEAD" } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t0", is_error: false, content: `${SHA}\n` }],
      },
    },
    {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "ok" }],
      },
    },
  ]);
  assert.equal(extractVerificationReceiptFromLog(logPath, { headShaHint: SHA2 }), null);
});

test("failed-only suites are not persisted as skip evidence", () => {
  const logPath = writeLog([
    {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "failed" }],
      },
    },
  ]);
  assert.equal(extractVerificationReceiptFromLog(logPath, { headShaHint: SHA }), null);
});

test("exploration commands that merely mention a script name are not verification", () => {
  assert.equal(isVerificationCommand("rg -n typecheck package.json"), false);
  assert.equal(isVerificationCommand("grep -r test:unit ."), false);
  assert.equal(isVerificationCommand("cat scripts/test:ci.sh"), false);
  assert.equal(isVerificationCommand("npm run test:unit"), true);
  assert.equal(isVerificationCommand("cd packages/server && npm run typecheck"), true);

  const logPath = writeLog([
    {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "Bash", input: { command: "rg -n typecheck package.json" } },
        ],
      },
    },
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "t1", is_error: false, content: "ok" }],
      },
    },
  ]);
  assert.equal(extractVerificationReceiptFromLog(logPath, { headShaHint: SHA }), null);
});

test("detailFromOutput prefers runner-shaped counts over bare n/m", () => {
  const logPath = writeLog([
    {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm run test:unit" } }],
      },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            is_error: false,
            content: "coverage 9/15\n# pass 836\n# fail 0\n",
          },
        ],
      },
    },
  ]);
  const receipt = extractVerificationReceiptFromLog(logPath, { headShaHint: SHA });
  assert.ok(receipt);
  assert.equal(receipt!.commands[0]!.detail, "836 passed");
});

test("receiptForCurrentHead drops when HEAD moved", () => {
  const receipt = parseVerificationReceipt({
    headSha: SHA,
    commands: [{ command: "npm test", outcome: "passed" }],
    recordedAt: "2026-09-17T00:00:00.000Z",
  });
  assert.ok(receipt);
  assert.equal(receiptForCurrentHead(receipt, SHA), receipt);
  assert.equal(receiptForCurrentHead(receipt, SHA2), null);
});

test("shouldCarryVerificationReceipt excludes checks_failed retries", () => {
  assert.equal(shouldCarryVerificationReceipt("Developer session failed or crashed."), true);
  assert.equal(shouldCarryVerificationReceipt("Developer session timed out."), true);
  assert.equal(shouldCarryVerificationReceipt("Developer's PR checks failed."), false);
  assert.equal(shouldCarryVerificationReceipt(undefined), false);
});

test("receiptSupersededByFailedChecks matches CI failure at the same tip SHA", () => {
  const receipt = parseVerificationReceipt({
    headSha: SHA,
    commands: [{ command: "npm test", outcome: "passed" }],
    recordedAt: "2026-09-17T00:00:00.000Z",
  })!;
  assert.equal(
    receiptSupersededByFailedChecks(receipt, { snapshot: "failure", headSha: SHA }),
    true
  );
  assert.equal(
    receiptSupersededByFailedChecks(receipt, { snapshot: "failure", headSha: SHA2 }),
    false
  );
  assert.equal(
    receiptSupersededByFailedChecks(receipt, { snapshot: "success", headSha: SHA }),
    false
  );
});

test("formatVerificationReceiptSection names the tip and keeps skip optional", () => {
  const section = formatVerificationReceiptSection({
    headSha: SHA,
    commands: [{ command: "npm run test:unit", outcome: "passed", detail: "711/711" }],
    recordedAt: "2026-09-17T00:00:00.000Z",
  }).join("\n");
  assert.match(section, /Prior verification receipt/);
  assert.match(section, /aaaaaaaa/);
  assert.match(section, /npm run test:unit.*passed \(711\/711\)/);
  assert.match(section, /HEAD is unchanged/);
  assert.match(section, /evidence, not an instruction to skip/i);
  assert.match(section, /Do not re-run an unchanged green suite by default/);
});

// NOT-1303: offloaded verification shapes are declared locally (not imported
// from ./verification-runner.js) so this fixture still compiles against the
// pre-feature base — there it fails on the behavioral assertions below
// (no Runner offload exists, receipts carry no runner cursor/artifacts),
// not on a missing-module import error.
type VRunnerStatus = "queued" | "running" | "succeeded" | "failed" | "timed_out" | "lost" | "cancelled";
interface VJob {
  version: 1;
  jobId: string;
  issueId: string;
  sessionId: string;
  // Shared NOT-1302 RunnerJobV1 fields a verification submission must carry
  // (declared optionally so this fixture still compiles pre-fix, where the
  // bespoke verification-only job shape lacks them — the assertions on them
  // below are what fail there).
  attemptId?: string;
  role: string;
  repo: string;
  baseSha?: string | null;
  ref?: string;
  expectedSha: string;
  commands: string[];
  weight: number;
  runtime?: string | null;
  permissionPolicy?: { worktreeWrite: boolean; publishReview: boolean; outboundMutation: boolean; resolveHumanAction: boolean };
  deckGrantProfile?: string;
  prompt?: string;
  timeoutMs: number;
}
interface VCommandOutcome {
  command: string;
  outcome: "passed" | "failed" | "unknown";
  detail?: string;
  artifacts?: string[];
}
interface VJobResult {
  headSha: string;
  commands: VCommandOutcome[];
  artifacts: string[];
  exitCode: number;
}
interface VJobView {
  jobId: string;
  status: VRunnerStatus;
  cursor: number;
  events: { seq: number; chunk: string }[];
  result: VJobResult | null;
  error: string | null;
}
interface VRunnerClient {
  submit(job: VJob): Promise<VJobView>;
  get(jobId: string, cursor: number): Promise<VJobView>;
  cancel(jobId: string): Promise<void>;
}
/** Scripted Runner double: queued -> running (events) -> scripted terminal. */
class FakeVerificationRunner implements VRunnerClient {
  submits: VJob[] = [];
  gets: { jobId: string; cursor: number }[] = [];
  cancels: string[] = [];
  steps = new Map<string, number>();
  submitHook: (() => void) | null = null;
  constructor(
    private settle: (job: VJob) => { status: VRunnerStatus; result: VJobResult | null; error: string | null }
  ) {}
  async submit(job: VJob): Promise<VJobView> {
    this.submitHook?.();
    this.submits.push(job);
    this.steps.set(job.jobId, 0);
    return { jobId: job.jobId, status: "queued", cursor: 0, events: [], result: null, error: null };
  }
  async get(jobId: string, cursor: number): Promise<VJobView> {
    this.gets.push({ jobId, cursor });
    const job = this.submits.find((j) => j.jobId === jobId)!;
    const step = (this.steps.get(jobId) ?? 0) + 1;
    this.steps.set(jobId, step);
    const events = step === 1 ? [{ seq: 1, chunk: "typecheck ok\n" }] : step === 2 ? [{ seq: 2, chunk: "tests ok\n" }] : [];
    const fresh = events.filter((e) => e.seq > cursor);
    if (step <= 2) {
      return { jobId, status: "running", cursor: fresh.length ? fresh[fresh.length - 1]!.seq : cursor, events: fresh, result: null, error: null };
    }
    const terminal = this.settle(job);
    return { jobId, status: terminal.status, cursor: 2, events: [], result: terminal.result, error: terminal.error };
  }
  async cancel(jobId: string): Promise<void> {
    this.cancels.push(jobId);
  }
}

test("formatVerificationReceiptSection scopes skip guidance when outcomes are mixed", () => {
  const section = formatVerificationReceiptSection({
    headSha: SHA,
    commands: [
      { command: "npm run typecheck", outcome: "passed" },
      { command: "npm run test:unit", outcome: "failed" },
    ],
    recordedAt: "2026-09-17T00:00:00.000Z",
  }).join("\n");
  assert.doesNotMatch(section, /Do not re-run an unchanged green suite by default/);
  assert.match(section, /Treat only commands marked passed as already green/);
});

// NOT-1303 golden (+1 logical scenario): coordinator verification commands run
// as isolated weighted Runner jobs pinned to the expected SHA — never as a
// local build spawn — and the returned command/status/cursor/artifacts land
// on the verification receipt. A matching successful receipt advances
// verification exactly once; wrong SHA, a failed command, a missing result,
// or a stale receipt never advances and keeps its diagnostics.
test("NOT-1303: verification offloads to a weighted Runner job pinned to SHA; matching receipt advances once, wrong/failed/missing/stale never advance", async () => {
  const specifier = "./verification-runner.js";
  const mod = (await import(specifier).catch(() => null)) as unknown as {
    runVerificationCommands?: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
    evaluateVerificationReceipt?: (
      receipt: unknown,
      expectedSha: string,
      opts?: { now?: string; maxAgeMs?: number }
    ) => { ok: boolean; code: string; reason: string; diagnostics?: Record<string, unknown> };
    advanceVerificationOnce?: (opts: {
      previousKey: string | null;
      receipt: unknown;
      expectedSha: string;
      now?: string;
      maxAgeMs?: number;
      expectedCommands?: string[];
    }) => { advance: boolean; code: string; reason: string; key: string | null };
    isVerificationRunnerEnabled?: (env?: NodeJS.ProcessEnv) => boolean;
    buildVerificationJob?: (opts: Record<string, unknown>) => Record<string, unknown>;
    parseVerificationJobWire?: (raw: unknown) => Record<string, unknown> | null;
    executeVerificationJob?: (
      job: Record<string, unknown>,
      deps: Record<string, unknown>
    ) => Promise<Record<string, unknown>>;
    createIsolatedVerificationRunnerClient?: (deps: Record<string, unknown>) => unknown;
    getVerificationRunnerClient?: (repoPath?: string | null) => unknown;
    httpVerificationRunnerClient?: unknown;
    WeightedVerificationScheduler?: new (capacity?: number) => {
      acquire: (weight: number) => Promise<() => void>;
      snapshot: () => { capacity: number; activeWeight: number; queued: number };
    };
  } | null;
  // Red-first probes, grouped per acceptance criterion so each
  // criterion's pre-fix defect is demonstrated distinctly (a single
  // shared failure cannot prove both):
  //  - criterion 1 (no local build spawn; matching receipt advances
  //    once): pre-fix there is no offload at all — commands can only run
  //    as a local build spawn, receipts carry no job/cursor evidence,
  //    and no Runner-side executor exists to run a pinned job.
  //  - criterion 2 (wrong SHA / failed / missing / stale never advance,
  //    diagnostics preserved): pre-fix there is no receipt gate, so
  //    nothing rejects a bad receipt before PR advancement.
  const c1Defects: string[] = [];
  const c2Defects: string[] = [];
  const parsedRunner = (
    parseVerificationReceipt({
      headSha: SHA,
      commands: [{ command: "npm test", outcome: "passed" }],
      recordedAt: "2026-12-20T00:00:00.000Z",
      runner: { jobId: "dealer-verify:probe", cursor: 3, weight: 1, artifacts: ["artifact://probe"] },
    }) as unknown as { runner?: { jobId?: string; cursor?: number; artifacts?: string[] } } | null
  )?.runner;
  if (parsedRunner?.jobId !== "dealer-verify:probe" || parsedRunner?.cursor !== 3) {
    c1Defects.push("verification receipts carry no Runner job/cursor evidence, so an offloaded run cannot be audited or resumed");
  }
  if (!mod?.runVerificationCommands) {
    c1Defects.push("no verification Runner offload exists: coordinator build/test commands can only run as a local build spawn, never as isolated weighted jobs pinned to the expected SHA");
  }
  if (!mod?.parseVerificationJobWire || !mod?.executeVerificationJob || !mod?.createIsolatedVerificationRunnerClient) {
    c1Defects.push("no Runner-side verification executor exists (wire parser / weighted scheduler / disposable-checkout executor / result producer), so the client-side job shape cannot prove production compatibility");
  }
  if (!mod?.evaluateVerificationReceipt || !mod?.advanceVerificationOnce) {
    c2Defects.push("no verification receipt gate exists: a wrong-SHA, failed-command, missing, or stale receipt has nothing to reject it before PR advancement");
  }
  assert.deepEqual(
    { criterion1: c1Defects, criterion2: c2Defects },
    { criterion1: [], criterion2: [] },
    `NOT-1303 pre-fix defects — criterion 1 (no local spawn, matching receipt advances once): ${c1Defects.join("; ") || "(none)"} | criterion 2 (wrong/failed/missing/stale rejection): ${c2Defects.join("; ") || "(none)"}`
  );
  const runVerificationCommands = mod!.runVerificationCommands!;
  const evaluateVerificationReceipt = mod!.evaluateVerificationReceipt!;
  const advanceVerificationOnce = mod!.advanceVerificationOnce!;
  assert.equal(mod!.isVerificationRunnerEnabled!({}), false, "verification offload stays off by default (no remote access by default)");
  assert.equal(mod!.isVerificationRunnerEnabled!({ AGENT_DEALER_VERIFICATION_RUNNER_ENABLED: "1" }), true);
  // Production transport: the default verification client is the shared
  // HTTP Runner client — never an in-process executor that spawns build
  // commands on the coordinator — and one shared client serves every
  // worktree (never a per-worktree client with its own scheduler).
  const defaultClientA = mod!.getVerificationRunnerClient!("/tmp/dealer-wt-a");
  const defaultClientB = mod!.getVerificationRunnerClient!("/tmp/dealer-wt-b");
  assert.equal(
    defaultClientA,
    mod!.httpVerificationRunnerClient,
    "production verification transport is the shared HTTP Runner client, never an in-process local executor"
  );
  assert.equal(
    defaultClientA,
    defaultClientB,
    "all worktrees share one verification Runner client (one weighted capacity), never per-worktree clients"
  );

  const NOW = "2026-12-20T00:00:00.000Z";
  const COMMANDS = ["npm run typecheck", "npm test -w packages/server -- coordinator/verification-receipt.test.ts"];
  const localBuildCalls: string[][] = [];
  const localBuild = async (commands: string[]) => {
    localBuildCalls.push([...commands]);
    return { commands: commands.map((command) => ({ command, outcome: "passed" as const })), artifacts: [] as string[] };
  };
  // Virtual time: the injected poll scheduler resolves immediately and records
  // every requested delay — the fixture never waits on a real timer.
  const virtualSleeps: number[] = [];
  const runOpts = (client: VRunnerClient, extra: Record<string, unknown> = {}) => ({
    client: client as unknown as never,
    localBuild: localBuild as unknown as never,
    placement: "runner",
    issueId: "issue-1303",
    sessionId: "session-1303",
    repo: "acme/app",
    expectedSha: SHA,
    commands: COMMANDS,
    cwd: "/tmp/dealer-not1303",
    pollIntervalMs: 250,
    pollSleep: async (ms: number) => {
      virtualSleeps.push(ms);
    },
    timeoutMs: 60_000,
    now: () => NOW,
    ...extra,
  });

  // Matching success: pinned, weighted, cursor-resumed, artifacts returned.
  const okRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: {
      headSha: job.expectedSha,
      commands: job.commands.map((command) => ({ command, outcome: "passed" as const, artifacts: ["artifact://runner-log-1"] })),
      artifacts: ["artifact://runner-log-1"],
      exitCode: 0,
    },
    error: null,
  }));
  const okOutcome = (await runVerificationCommands(runOpts(okRunner))) as unknown as {
    ok: boolean;
    receipt?: { headSha: string; commands: VCommandOutcome[]; recordedAt: string; runner?: { jobId: string; cursor: number; weight: number; artifacts: string[] } };
  };
  assert.equal(localBuildCalls.length, 0, "recording adapter shows no local build spawn for an offloaded verification");
  assert.equal(okRunner.submits.length, 1);
  const job = okRunner.submits[0]!;
  assert.equal(job.role, "verification");
  assert.equal(job.expectedSha, SHA, "verification job is pinned to the expected SHA");
  assert.deepEqual(job.commands, COMMANDS);
  assert.equal(job.weight, COMMANDS.length, "verification job carries its scheduling weight");
  // The submission is the shared NOT-1302 RunnerJobV1 contract (role extended
  // to verification), not a bespoke shape the production Runner cannot run:
  // attempt fence + temp ref + pinned base + no-runtime/no-write policy.
  assert.equal(job.attemptId, "session-1303", "verification job carries the shared contract's attempt fence");
  assert.match(job.ref ?? "", /^refs\/heads\/runner\/issue-1303\//, "verification job carries the shared temp-ref fence");
  assert.equal(job.baseSha, SHA, "verification job's base is the pinned SHA");
  assert.equal(job.runtime, null, "verification runs commands directly — no agent runtime");
  assert.deepEqual(
    job.permissionPolicy,
    { worktreeWrite: false, publishReview: false, outboundMutation: false, resolveHumanAction: false },
    "verification job cannot write the worktree or publish"
  );
  assert.equal(job.deckGrantProfile, "readonly");
  assert.match(job.prompt ?? "", /verification/, "verification job prompt names its job");
  assert.ok(virtualSleeps.length > 0 && virtualSleeps.every((ms) => ms === 250), "polling waits go through the injected virtual scheduler, never real timers");
  assert.deepEqual(okRunner.gets.map((g) => g.cursor), [0, 1, 2], "stream resumes from the event cursor without refetching delivered events");
  assert.equal(okOutcome.ok, true);
  const receipt = okOutcome.receipt!;
  assert.equal(receipt.headSha, SHA);
  assert.ok(receipt.commands.every((c) => c.outcome === "passed"));
  assert.equal(receipt.recordedAt, NOW);
  assert.equal(receipt.runner?.jobId, job.jobId);
  assert.equal(receipt.runner?.cursor, 2, "receipt returns the final event cursor");
  assert.equal(receipt.runner?.weight, COMMANDS.length);
  assert.deepEqual(receipt.runner?.artifacts, ["artifact://runner-log-1"], "receipt returns the job artifacts");

  const evaluation = evaluateVerificationReceipt(receipt, SHA, { now: NOW });
  assert.equal(evaluation.ok, true);
  assert.equal(evaluation.code, "ok");
  const firstAdvance = advanceVerificationOnce({ previousKey: null, receipt, expectedSha: SHA, now: NOW });
  assert.equal(firstAdvance.advance, true, "matching successful receipt advances verification");
  assert.ok(firstAdvance.key);
  const secondAdvance = advanceVerificationOnce({ previousKey: firstAdvance.key, receipt, expectedSha: SHA, now: NOW });
  assert.equal(secondAdvance.advance, false, "the same receipt never advances verification twice");
  assert.equal(secondAdvance.code, "already_advanced");

  // Wrong SHA: never advances; diagnostics (job, cursor, reported head) survive.
  const wrongRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: { headSha: SHA2, commands: job.commands.map((command) => ({ command, outcome: "passed" as const })), artifacts: [], exitCode: 0 },
    error: null,
  }));
  const wrongOutcome = (await runVerificationCommands(runOpts(wrongRunner))) as unknown as {
    ok: boolean;
    code: string;
    diagnostics?: Record<string, unknown>;
    receipt?: unknown;
  };
  assert.equal(wrongOutcome.ok, false);
  assert.equal(wrongOutcome.code, "wrong_sha");
  assert.equal(wrongOutcome.diagnostics?.resultHeadSha, SHA2);
  assert.equal(wrongOutcome.diagnostics?.jobId, wrongRunner.submits[0]!.jobId);
  assert.equal(wrongOutcome.diagnostics?.cursor, 2);
  assert.equal(advanceVerificationOnce({ previousKey: null, receipt: wrongOutcome.receipt ?? null, expectedSha: SHA, now: NOW }).advance, false);
  assert.equal(localBuildCalls.length, 0, "a rejected offload never falls back to a local build spawn");

  // Failed command: never advances; the failed receipt rides along as diagnostics.
  const failedRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: {
      headSha: job.expectedSha,
      commands: job.commands.map((command, i) => ({ command, outcome: i === 0 ? ("passed" as const) : ("failed" as const) })),
      artifacts: ["artifact://runner-log-2"],
      exitCode: 1,
    },
    error: null,
  }));
  const failedOutcome = (await runVerificationCommands(runOpts(failedRunner))) as unknown as {
    ok: boolean;
    code: string;
    diagnostics?: Record<string, unknown>;
    receipt?: { commands: VCommandOutcome[] } | null;
  };
  assert.equal(failedOutcome.ok, false);
  assert.equal(failedOutcome.code, "failed_command");
  assert.equal(failedOutcome.receipt?.commands.some((c) => c.outcome === "failed"), true, "failed-command diagnostics are preserved on the receipt");
  assert.equal(advanceVerificationOnce({ previousKey: null, receipt: failedOutcome.receipt ?? null, expectedSha: SHA, now: NOW }).advance, false);

  // Missing result (job failed): never advances; the Runner error survives.
  const missingRunner = new FakeVerificationRunner(() => ({ status: "failed", result: null, error: "runner exploded" }));
  const missingOutcome = (await runVerificationCommands(runOpts(missingRunner))) as unknown as {
    ok: boolean;
    code: string;
    diagnostics?: Record<string, unknown>;
    receipt?: unknown;
  };
  assert.equal(missingOutcome.ok, false);
  assert.equal(missingOutcome.code, "job_failed");
  assert.equal(missingOutcome.diagnostics?.error, "runner exploded");
  assert.equal(missingOutcome.diagnostics?.jobId, missingRunner.submits[0]!.jobId);
  assert.equal(advanceVerificationOnce({ previousKey: null, receipt: null, expectedSha: SHA, now: NOW }).code, "missing");

  // Partial result: a Runner that omits a requested command can never pass —
  // the result must correspond exactly to the submitted commands.
  const partialRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: {
      headSha: job.expectedSha,
      commands: [{ command: job.commands[0]!, outcome: "passed" as const }],
      artifacts: [],
      exitCode: 0,
    },
    error: null,
  }));
  const partialOutcome = (await runVerificationCommands(runOpts(partialRunner))) as unknown as {
    ok: boolean;
    code: string;
    diagnostics?: Record<string, unknown>;
    receipt?: { commands: VCommandOutcome[] } | null;
  };
  assert.equal(partialOutcome.ok, false, "a partial Runner result never passes verification");
  assert.equal(partialOutcome.code, "incomplete_result");
  assert.equal(partialOutcome.diagnostics?.jobId, partialRunner.submits[0]!.jobId);
  assert.equal(advanceVerificationOnce({ previousKey: null, receipt: partialOutcome.receipt ?? null, expectedSha: SHA, now: NOW, expectedCommands: COMMANDS }).advance, false, "the partial receipt itself never advances, even fed straight to the gate");

  // Exit-code lie: every command claims passed but the job exit code is 1.
  const exitLieRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: {
      headSha: job.expectedSha,
      commands: job.commands.map((command) => ({ command, outcome: "passed" as const })),
      artifacts: [],
      exitCode: 1,
    },
    error: null,
  }));
  const exitLieOutcome = (await runVerificationCommands(runOpts(exitLieRunner))) as unknown as {
    ok: boolean;
    code: string;
    receipt?: { commands: VCommandOutcome[] } | null;
  };
  assert.equal(exitLieOutcome.ok, false, "a nonzero Runner exit code never passes verification");
  assert.equal(exitLieOutcome.code, "failed_command");
  assert.equal(advanceVerificationOnce({ previousKey: null, receipt: exitLieOutcome.receipt ?? null, expectedSha: SHA, now: NOW }).advance, false);

  // Unrecognized outcome ("skipped") with a zero exit code: the wire
  // value is not "passed", so it can never advance — only an explicit
  // proven pass counts.
  const skippedRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: {
      headSha: job.expectedSha,
      commands: job.commands.map((command) => ({ command, outcome: "skipped" })),
      artifacts: [],
      exitCode: 0,
    } as unknown as VJobResult,
    error: null,
  }));
  const skippedOutcome = (await runVerificationCommands(runOpts(skippedRunner))) as unknown as {
    ok: boolean;
    code: string;
    diagnostics?: Record<string, unknown>;
    receipt?: unknown;
  };
  assert.equal(skippedOutcome.ok, false, "an unrecognized (skipped) outcome never passes verification, even with exit code 0");
  assert.equal(skippedOutcome.code, "unknown_outcome");
  assert.equal(skippedOutcome.diagnostics?.jobId, skippedRunner.submits[0]!.jobId, "skipped-outcome diagnostics are preserved");
  assert.equal(advanceVerificationOnce({ previousKey: null, receipt: skippedOutcome.receipt ?? null, expectedSha: SHA, now: NOW }).advance, false);

  // Missing outcome on the wire: a malformed result is rejected before
  // any receipt is constructed from it.
  const missingOutcomeRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: {
      headSha: job.expectedSha,
      commands: job.commands.map((command) => ({ command })),
      artifacts: [],
      exitCode: 0,
    } as unknown as VJobResult,
    error: null,
  }));
  const missingOutcomeOutcome = (await runVerificationCommands(runOpts(missingOutcomeRunner))) as unknown as {
    ok: boolean;
    code: string;
    diagnostics?: Record<string, unknown>;
  };
  assert.equal(missingOutcomeOutcome.ok, false, "a result command without an outcome never passes verification");
  assert.equal(missingOutcomeOutcome.code, "incomplete_result");
  assert.match(String(missingOutcomeOutcome.diagnostics?.error ?? ""), /outcome/, "the malformed-outcome diagnostic is preserved");

  // Missing exit code on the wire: however green the outcomes claim to
  // be, a job that reports no finite exit code proves nothing.
  const missingExitRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: {
      headSha: job.expectedSha,
      commands: job.commands.map((command) => ({ command, outcome: "passed" })),
      artifacts: [],
    } as unknown as VJobResult,
    error: null,
  }));
  const missingExitOutcome = (await runVerificationCommands(runOpts(missingExitRunner))) as unknown as {
    ok: boolean;
    code: string;
    diagnostics?: Record<string, unknown>;
  };
  assert.equal(missingExitOutcome.ok, false, "a result without a finite exit code never passes verification");
  assert.equal(missingExitOutcome.code, "incomplete_result");
  assert.match(String(missingExitOutcome.diagnostics?.error ?? ""), /exitCode/, "the missing-exit-code diagnostic is preserved");

  // Receipt-level strictness: a "cancelled" outcome, or a runner block
  // whose exit code was dropped, never advances when fed straight to
  // the gate (receipts are plain JSON; the declared union is not trusted).
  const cancelledEval = evaluateVerificationReceipt(
    { ...receipt, commands: receipt.commands.map((c) => ({ ...c, outcome: "cancelled" })) } as never,
    SHA,
    { now: NOW }
  );
  assert.equal(cancelledEval.ok, false);
  assert.equal(cancelledEval.code, "unknown_outcome");
  const noExitReceipt = JSON.parse(JSON.stringify(receipt)) as { runner: Record<string, unknown> };
  delete noExitReceipt.runner.exitCode;
  const noExitEval = evaluateVerificationReceipt(noExitReceipt as never, SHA, { now: NOW });
  assert.equal(noExitEval.ok, false);
  assert.equal(noExitEval.code, "failed_command", "a runner receipt without a finite zero exit code never advances");

  // Pin publish: the expected SHA is exported to the job's temp ref
  // before submission (verification precedes the real-branch push, so
  // an unexported local tip would be unfetchable); a publish failure
  // blocks submission entirely, diagnostics preserved.
  const order: string[] = [];
  const publishedPins: Array<{ expectedSha?: string; ref?: string }> = [];
  const pinRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: { headSha: job.expectedSha, commands: job.commands.map((command) => ({ command, outcome: "passed" as const })), artifacts: [], exitCode: 0 },
    error: null,
  }));
  pinRunner.submitHook = () => order.push("submit");
  const pinOutcome = (await runVerificationCommands(
    runOpts(pinRunner, {
      publishPin: async (job: { expectedSha?: string; ref: string }) => {
        order.push("publish");
        publishedPins.push({ expectedSha: job.expectedSha, ref: job.ref });
      },
      cleanupPin: async () => {
        order.push("cleanup");
      },
    })
  )) as unknown as { ok: boolean };
  assert.equal(pinOutcome.ok, true);
  assert.deepEqual(order, ["publish", "submit", "cleanup"], "the pinned SHA is exported before submit and its temp ref is cleaned up exactly once afterward");
  assert.equal(publishedPins[0]!.expectedSha, SHA);
  assert.match(publishedPins[0]!.ref ?? "", /^refs\/heads\/runner\/issue-1303\//);

  const pinFailRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: { headSha: job.expectedSha, commands: job.commands.map((command) => ({ command, outcome: "passed" as const })), artifacts: [], exitCode: 0 },
    error: null,
  }));
  let pinFailCleanups = 0;
  const pinFailOutcome = (await runVerificationCommands(
    runOpts(pinFailRunner, {
      publishPin: async () => {
        throw new Error("origin unreachable");
      },
      cleanupPin: async () => {
        pinFailCleanups += 1;
      },
    })
  )) as unknown as { ok: boolean; code: string; diagnostics?: Record<string, unknown> };
  assert.equal(pinFailCleanups, 1, "a failed pin publish still cleans up its temp ref exactly once");
  assert.equal(pinFailOutcome.ok, false, "a failed pin publish never submits the job");
  assert.equal(pinFailOutcome.code, "job_failed");
  assert.equal(pinFailRunner.submits.length, 0, "no job is submitted against an unfetchable SHA");
  assert.match(String(pinFailOutcome.diagnostics?.error ?? ""), /origin unreachable/, "the publish failure is preserved as diagnostics");

  // Cancellation: aborting the attempt while a verification job is
  // queued/running forwards a Runner cancel instead of polling forever.
  const abortController = new AbortController();
  let abortSleeps = 0;
  const abortRunner = new FakeVerificationRunner((job) => ({
    status: "succeeded",
    result: { headSha: job.expectedSha, commands: job.commands.map((command) => ({ command, outcome: "passed" as const })), artifacts: [], exitCode: 0 },
    error: null,
  }));
  let abortCleanups = 0;
  const abortOutcome = (await runVerificationCommands(
    runOpts(abortRunner, {
      signal: abortController.signal,
      publishPin: async () => {},
      cleanupPin: async () => {
        abortCleanups += 1;
      },
      pollSleep: async () => {
        abortSleeps += 1;
        if (abortSleeps >= 2) abortController.abort();
      },
    })
  )) as unknown as { ok: boolean; code: string };
  assert.equal(abortCleanups, 1, "a cancelled verification still cleans up its pin ref exactly once");
  assert.equal(abortOutcome.ok, false, "an aborted verification never advances");
  assert.deepEqual(abortRunner.cancels, [abortRunner.submits[0]!.jobId], "coordinator cancellation reaches the Runner cancel endpoint");

  // Runner-side production path over the exact wire shape: a real temp
  // repo, the runtime parser, the weighted scheduler, and the
  // disposable-checkout executor behind the isolated client — no
  // scripted outcomes, no local build spawn.
  const execGit = promisify(execFile);
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealer-verify-exec-"));
  try {
    await execGit("git", ["init", "-q"], { cwd: repoDir });
    await execGit("git", ["config", "user.email", "agent@test"], { cwd: repoDir });
    await execGit("git", ["config", "user.name", "Agent"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "marker.txt"), "seed\n");
    await execGit("git", ["add", "marker.txt"], { cwd: repoDir });
    await execGit("git", ["commit", "-q", "-m", "seed"], { cwd: repoDir });
    const realSha = (await execGit("git", ["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim().toLowerCase();
    assert.match(realSha, /^[0-9a-f]{40}$/);

    const buildVerificationJob = mod!.buildVerificationJob!;
    const parseVerificationJobWire = mod!.parseVerificationJobWire!;
    const executeVerificationJob = mod!.executeVerificationJob!;
    const wireJob = buildVerificationJob({
      issueId: "issue-1303",
      sessionId: "session-exec",
      repo: "acme/app",
      expectedSha: realSha,
      commands: ["true", "test -f marker.txt"],
    });
    const wire = JSON.parse(JSON.stringify(wireJob)) as Record<string, unknown>;
    const parsed = parseVerificationJobWire(wire);
    assert.ok(parsed, "the Runner-side parser accepts the exact wire shape the client submits");
    assert.equal(parsed!.role, "verification");
    assert.equal(parsed!.expectedSha, realSha);
    assert.equal(parseVerificationJobWire({ ...wire, role: "developer" }), null, "an attempt job is not a verification job");
    assert.equal(parseVerificationJobWire({ ...wire, runtime: "Muse" }), null, "a verification job carries no agent runtime");
    assert.equal(parseVerificationJobWire({ ...wire, weight: 0 }), null, "a zero-weight job is malformed");
    assert.equal(parseVerificationJobWire({ ...wire, commands: [] }), null, "an empty command list is malformed");
    assert.equal(parseVerificationJobWire({ ...wire, expectedSha: SHA }), null, "expectedSha must match the pinned baseSha");

    const scheduler = new mod!.WeightedVerificationScheduler!(2);
    const releaseFirst = await scheduler.acquire(2);
    let secondAdmitted = false;
    const secondPromise = scheduler.acquire(1).then((release) => {
      secondAdmitted = true;
      return release;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(secondAdmitted, false, "weighted admission waits when capacity is exhausted");
    assert.equal(scheduler.snapshot().queued, 1);
    releaseFirst();
    const releaseSecond = await secondPromise;
    assert.equal(secondAdmitted, true, "weighted admission proceeds once capacity frees");
    releaseSecond();

    const execResult = (await executeVerificationJob(parsed!, { repoPath: repoDir })) as unknown as {
      headSha: string;
      exitCode: number;
      commands: Array<{ command: string; outcome: string }>;
      artifacts: string[];
    };
    assert.equal(execResult.headSha, realSha, "the executor reports the pinned SHA it checked out");
    assert.equal(execResult.exitCode, 0);
    assert.deepEqual(execResult.commands.map((c) => c.outcome), ["passed", "passed"]);
    assert.ok(execResult.artifacts.length >= 1 && fs.existsSync(execResult.artifacts[0]!), "the executor returns its log artifact");

    const failJob = buildVerificationJob({
      issueId: "issue-1303",
      sessionId: "session-exec",
      repo: "acme/app",
      expectedSha: realSha,
      commands: ["false"],
    });
    const failResult = (await executeVerificationJob(failJob as never, { repoPath: repoDir })) as unknown as {
      exitCode: number;
      commands: Array<{ outcome: string }>;
    };
    assert.equal(failResult.exitCode, 1);
    assert.deepEqual(failResult.commands.map((c) => c.outcome), ["failed"], "a failing command is reported as a failed outcome, not thrown");

    const isolatedClient = mod!.createIsolatedVerificationRunnerClient!({ repoPath: repoDir });
    // Virtual-time poll driver: records each requested delay and yields
    // one deterministic event-loop turn (setImmediate — no wall-clock
    // timer) so the executor's child processes can progress between polls.
    const isolatedPolls: number[] = [];
    const isolatedOutcome = (await runVerificationCommands({
      client: isolatedClient as never,
      localBuild: localBuild as unknown as never,
      placement: "runner",
      issueId: "issue-1303",
      sessionId: "session-exec2",
      repo: "acme/app",
      expectedSha: realSha,
      commands: ["true", "test -f marker.txt"],
      cwd: repoDir,
      pollIntervalMs: 5,
      pollSleep: async (ms: number) => {
        isolatedPolls.push(ms);
        if (isolatedPolls.length > 5_000) throw new Error("virtual poll driver exceeded its bound");
        await new Promise((resolve) => setImmediate(resolve));
      },
      timeoutMs: 60_000,
      now: () => NOW,
    })) as unknown as {
      ok: boolean;
      receipt?: { headSha: string; runner?: { jobId: string; cursor: number; artifacts: string[] } };
    };
    assert.equal(isolatedOutcome.ok, true, "the production isolated Runner path produces an advancing receipt");
    assert.equal(isolatedOutcome.receipt!.headSha, realSha);
    assert.ok((isolatedOutcome.receipt!.runner?.cursor ?? 0) > 0, "the receipt returns the executor's final event cursor");
    assert.ok((isolatedOutcome.receipt!.runner?.artifacts.length ?? 0) >= 1, "the receipt returns the executor's artifacts");
    const isolatedAdvance = advanceVerificationOnce({ previousKey: null, receipt: isolatedOutcome.receipt ?? null, expectedSha: realSha, now: NOW });
    assert.equal(isolatedAdvance.advance, true);
    assert.equal(
      advanceVerificationOnce({ previousKey: isolatedAdvance.key, receipt: isolatedOutcome.receipt ?? null, expectedSha: realSha, now: NOW }).advance,
      false,
      "the executor-produced receipt advances exactly once"
    );
    assert.equal(localBuildCalls.length, 0, "the Runner-side executor path never spawns a local build");
    assert.ok(isolatedPolls.length > 0 && isolatedPolls.every((ms) => ms === 5), "isolated polling runs on the injected driver, never a real timer");
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }

  // Stale: a once-green receipt older than the freshness bound never advances.
  const stale = evaluateVerificationReceipt(receipt, SHA, { now: "2026-12-20T02:00:00.000Z", maxAgeMs: 3_600_000 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "stale");
  assert.equal(localBuildCalls.length, 0, "no boundary case spawned a local build");
});
